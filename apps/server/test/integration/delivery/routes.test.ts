// The delivery routes behind the route-class gate,
// mounted the way the server mounts them (buildApp with deps.delivery), each
// in its class (the Route classes table): GET /files/:id/download and GET
// /blobs/:id are session-class, POST /app/api/files/:id/slicer-link is
// session-class and state-changing, so it needs Origin to be PUBLIC_ORIGIN,
// and GET /s/<token>/<name> is link-class: no session, the token alone, and
// a refusal is 403 with an empty body. Every route of the app is walked from
// app.printRoutes(), so a delivery route registered in the wrong class, or a
// new route nobody listed, fails here.
//
// Also here, against a library stub: bytes are streamed (the first chunk
// reaches the client before the store has sent the rest), a HEAD opens no
// stream, a store outage is 503 "This file is unavailable right now", an
// error from the database leaks nothing, and the link URL comes from
// PUBLIC_ORIGIN whatever Host the request carries. A refused link
// makes no library lookup at all (the MAC is checked first), an object
// whose size differs from the record is 503 before any header, and a
// stream that runs past, falls short of or fails before the recorded size
// reaches the client as an aborted response, never a clean end (PR #156
// security review). A stream that fails before its first byte is a 503 (or
// 500) with none of the file's content headers (PR #156 review). A single
// byte Range is a 206 on all three routes that send bytes, a range past the
// end a 416 with no file header and no store read, and a request refused
// for its session or link is refused the same way with a Range.
//
// No container: sessions are in memory and the issuer is the local mock.
// The DB and bucket tests are in delivery.test.ts. Every byte is synthetic.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import {
  contentDisposition,
  FILE_UNAVAILABLE_MESSAGE,
  type FileHead,
  readStored,
} from "../../../src/api/v1.js";
import { buildApp } from "../../../src/app.js";
import { patternClass, type RouteClass } from "../../../src/auth/gate.js";
import { SESSION_COOKIE } from "../../../src/auth/sessions.js";
import type { BlobKind } from "../../../src/db/types.js";
import {
  BLOB_CACHE_CONTROL,
  blobEtag,
  type DeliveryDeps,
  FILE_CACHE_CONTROL,
  type LinkFile,
  linkFileName,
  REVALIDATE_CACHE_CONTROL,
} from "../../../src/delivery/download.js";
import { LINK_LIFETIME_SECONDS, type SlicerLink } from "../../../src/delivery/links.js";
import type { PickRange } from "../../../src/delivery/range.js";
import { type BlobStore, reportObjectSize, StoreUnavailable } from "../../../src/storage/s3.js";
import { createUploads } from "../../../src/uploads/tus.js";
import {
  concretePath,
  registeredRoutes,
  TEST_ORIGIN,
  type TestAuth,
  testAuth,
} from "../support/oidc-issuer.js";

const FILE_A = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8e9f";
const FILE_B = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ea0";
const BLOB_T = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8eb1";
const STREAMED = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ec2";
const STREAMED_BLOB = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ed3";
const BLOB_SRC = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee4";
const BLOB_GLB = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee5";
const BLOB_STL = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee6";
const BLOB_PNG = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee7";
const BLOB_FUTURE = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee9";
const BLOB_TRASHED = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8ee8";

interface StubItem {
  name: string;
  originalName: string;
  kind: LinkFile["kind"];
  contentType: string;
  bytes: Buffer;
  /** The file's ETag: its current blob's id, quoted, as the API's library sets it. */
  etag: string;
}

/** The ETag of the STREAMED file. */
const STREAMED_ETAG = '"0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8f03"';

const files = new Map<string, StubItem>([
  [
    FILE_A,
    {
      name: "Cube A.3mf",
      originalName: "Cube A.3mf",
      kind: "3mf",
      contentType: "model/3mf",
      bytes: Buffer.from(`file A ${randomBytes(8).toString("hex")}`),
      etag: '"0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8f01"',
    },
  ],
  [
    FILE_B,
    {
      name: "Cube B.3mf",
      originalName: "Cube B.3mf",
      kind: "3mf",
      contentType: "model/3mf",
      bytes: Buffer.from(`file B ${randomBytes(8).toString("hex")}`),
      etag: '"0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8f02"',
    },
  ],
]);
const blobs = new Map<string, { contentType: string; bytes: Buffer; kind: BlobKind }>([
  [
    BLOB_T,
    { contentType: "image/png", bytes: Buffer.from("thumbnail png bytes"), kind: "thumbnail" },
  ],
  [BLOB_SRC, { contentType: "model/3mf", bytes: Buffer.from("source bytes"), kind: "source" }],
  [
    BLOB_GLB,
    { contentType: "model/gltf-binary", bytes: Buffer.from("glb bytes"), kind: "mesh_glb" },
  ],
  [BLOB_STL, { contentType: "model/stl", bytes: Buffer.from("stl bytes"), kind: "render_stl" }],
  // A kind added after this was written: it must default to revalidation.
  [
    BLOB_FUTURE,
    {
      contentType: "application/octet-stream",
      bytes: Buffer.from("future bytes"),
      kind: "some_future_kind" as BlobKind,
    },
  ],
  [BLOB_PNG, { contentType: "image/png", bytes: Buffer.from("png bytes"), kind: "render_png" }],
]);
/** Blobs of a trashed model: the library finds nothing, as the real one does. */
const trashedBlobs = new Set<string>([BLOB_TRASHED]);
/** How many blob heads the stubs confirmed with the store (a HeadObject on the real one). */
let blobHeads = 0;

/** How many streams the stubs opened (each one a GetObject on the real store). */
let opened = 0;
/**
 * How often each library call ran. A refused link must make none of them:
 * the token's MAC and expiry are checked before any lookup, so a forged
 * link never reaches the database or the store.
 */
const lookups = { linkFile: 0, openFile: 0, fileHead: 0 };
/** While set, the store reports this object size for every stream it opens. */
let storedSize: number | undefined;
/** The last stream the stubs handed out. */
let lastStream: Readable | undefined;
/** While set, every read of the store fails this way. */
let storeFails: Error | undefined;
/** While set, every database read fails this way. */
let dbFails: Error | undefined;
/**
 * Files that go between a link's live check and the read: linkFile still
 * finds them, fileHead and openFile do not.
 */
const vanishing = new Set<string>();
/** The stream the STREAMED file and blob hand out; the test writes into it. */
let gate: PassThrough | undefined;
/**
 * While set (and gate is not), the STREAMED file and blob hand out a new
 * stream from this each time they are opened, recorded at 16 bytes.
 */
let streamed: (() => Readable) | undefined;

function fileHead(item: StubItem): FileHead {
  return {
    name: linkFileName(item),
    contentType: item.contentType,
    size: item.bytes.length,
    etag: item.etag,
  };
}

function blobHead(id: string, item: { contentType: string; bytes: Buffer; kind: BlobKind }) {
  const etag = blobEtag(id, item.kind);
  const found: FileHead = { name: id, contentType: item.contentType, size: item.bytes.length };
  return etag === undefined ? found : { ...found, etag };
}

/**
 * A stub stream as the real store hands it out: with the object's total
 * size as the store reported it (storedSize while a test sets it, else the
 * whole object's), for a range as for the whole object.
 */
function stored(bytes: Buffer, total: number): Readable {
  const stream = reportObjectSize(Readable.from([bytes]), storedSize ?? total);
  lastStream = stream;
  return stream;
}

/**
 * The store the stubs read an object through (readStored, as the real
 * libraries do): the whole object, or the slice a range asks for, each read
 * counted in opened. The STREAMED object is the test's own stream, whole
 * whatever the range, and reports no object size, as a store that sends no
 * Content-Length would, so only the byte count guards it.
 */
function stubStore(bytes: Buffer | "streamed"): Pick<BlobStore, "getBlobStream" | "getBlobRange"> {
  function open(start: number, end: number): Readable {
    if (storeFails) throw storeFails;
    opened += 1;
    if (bytes === "streamed") return gate ?? (streamed as () => Readable)();
    return stored(bytes.subarray(start, end), bytes.length);
  }
  return {
    getBlobStream: async () => open(0, bytes === "streamed" ? 0 : bytes.length),
    getBlobRange: async (_key, start, end) => open(start, end),
  };
}

const STREAMED_FILE: FileHead = {
  name: "Streamed.3mf",
  contentType: "model/3mf",
  size: 16,
  etag: STREAMED_ETAG,
};

// The stub names a file as the API's library does since issue #164: with
// linkFileName, the stored name with its real extension, so every route
// that delivers it gets the same name from the content it reads.
const deliveryFiles: DeliveryDeps["files"] = {
  async fileHead(id) {
    lookups.fileHead += 1;
    if (dbFails) throw dbFails;
    if (vanishing.has(id)) return undefined;
    const item = files.get(id);
    if (item === undefined) return undefined;
    if (storeFails) throw storeFails;
    return fileHead(item);
  },
  async openFile(id, pickRange?: PickRange) {
    lookups.openFile += 1;
    if (dbFails) throw dbFails;
    if (vanishing.has(id)) return undefined;
    if (id === STREAMED && (gate || streamed)) {
      return readStored(stubStore("streamed"), id, STREAMED_FILE, pickRange);
    }
    const item = files.get(id);
    if (item === undefined) return undefined;
    return readStored(stubStore(item.bytes), id, fileHead(item), pickRange);
  },
};

const deliveryLibrary: DeliveryDeps["library"] = {
  async linkFile(id) {
    lookups.linkFile += 1;
    if (dbFails) throw dbFails;
    if (id === STREAMED) {
      return { id, name: "Streamed.3mf", originalName: "Streamed.3mf", kind: "3mf" };
    }
    const item = files.get(id);
    return item === undefined
      ? undefined
      : { id, name: item.name, originalName: item.originalName, kind: item.kind };
  },
  async blobKind(id) {
    if (dbFails) throw dbFails;
    if (trashedBlobs.has(id)) return undefined;
    if (id === STREAMED_BLOB) return "source";
    return blobs.get(id)?.kind;
  },
  async blobHead(id) {
    if (dbFails) throw dbFails;
    const item = blobs.get(id);
    if (item === undefined) return undefined;
    if (storeFails) throw storeFails;
    blobHeads += 1;
    return blobHead(id, item);
  },
  async openBlob(id, pickRange?: PickRange) {
    if (dbFails) throw dbFails;
    if (id === STREAMED_BLOB && (gate || streamed)) {
      const found = { contentType: "image/png", bytes: Buffer.alloc(16), kind: "source" as const };
      return readStored(stubStore("streamed"), id, blobHead(id, found), pickRange);
    }
    const item = blobs.get(id);
    if (item === undefined) return undefined;
    return readStored(stubStore(item.bytes), id, blobHead(id, item), pickRange);
  },
};

let t: TestAuth;
let app: FastifyInstance;
let dir: string;
let sessionCookie: string;
let base: string;
const RUN_SECRET = randomBytes(32).toString("hex");
/** Every line the app's request log wrote, as the server's stdout gets it. */
const logLines: string[] = [];

beforeAll(async () => {
  t = await testAuth();
  dir = await mkdtemp(join(tmpdir(), "platehouse-delivery-"));
  app = await buildApp({
    health: { database: async () => 1, queuesRunning: () => true },
    uploads: createUploads({
      tmpDir: dir,
      queue: { enqueue: async () => {}, result: async () => undefined },
      log: () => {},
    }),
    auth: t.auth,
    delivery: {
      files: deliveryFiles,
      library: deliveryLibrary,
      linkSecret: RUN_SECRET,
      now: () => t.clock.now,
    },
    logger: {
      write(line: string) {
        logLines.push(line);
      },
    },
  });
  await app.ready();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  base = `http://127.0.0.1:${address.port}`;
  sessionCookie = (await t.sessions.start("someone")).id;
});

afterAll(async () => {
  await app?.close();
  await t?.issuer.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

afterEach(() => {
  storeFails = undefined;
  dbFails = undefined;
  vanishing.clear();
  gate = undefined;
  streamed = undefined;
  storedSize = undefined;
  lastStream = undefined;
});

/** Checks that no library call ran since before was taken: 0 of each. */
function expectNoLookups(before: typeof lookups, label = "") {
  expect({ ...lookups }, label).toEqual(before);
}

/** Mints a link for a file through the route, as the UI does. */
async function mint(fileId: string, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method: "POST",
    url: `/app/api/files/${fileId}/slicer-link`,
    headers: { origin: TEST_ORIGIN, ...headers },
    cookies: { [SESSION_COOKIE]: sessionCookie },
  });
  return res;
}

async function linkFor(fileId: string): Promise<SlicerLink> {
  const res = await mint(fileId);
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as SlicerLink;
}

/** The path of a link URL, for inject. */
function pathOf(url: string): string {
  return new URL(url).pathname;
}

/**
 * The status of a GET sent to the listening app as written, request target
 * included (an absolute-form target, which inject would rewrite to a path).
 */
async function rawStatus(target: string): Promise<number> {
  const { port } = new URL(base);
  const socket = connect(Number(port), "127.0.0.1");
  socket.write(`GET ${target} HTTP/1.1\r\nHost: platehouse.test\r\nConnection: close\r\n\r\n`);
  const chunks: Buffer[] = [];
  for await (const chunk of socket) chunks.push(chunk as Buffer);
  const status = /^HTTP\/1\.1 (\d{3}) /.exec(Buffer.concat(chunks).toString("latin1"));
  if (status === null) throw new Error(`no status line for ${target}`);
  return Number(status[1]);
}

/** The delivery routes, as printRoutes lists them, with their methods and class. */
const DELIVERY: Array<[string, string, RouteClass]> = [
  ["/files/:id/download", "GET", "session"],
  ["/files/:id/download", "HEAD", "session"],
  ["/blobs/:id", "GET", "session"],
  ["/blobs/:id", "HEAD", "session"],
  ["/app/api/files/:id/slicer-link", "POST", "session"],
  ["/s/:token/*", "GET", "link"],
  ["/s/:token/*", "HEAD", "link"],
];

describe("every registered route, with delivery mounted", () => {
  test("the delivery routes are registered, each in the class the table gives it", () => {
    const listed = new Map(registeredRoutes(app).map((r) => [r.path, r.methods]));
    for (const [path, method, cls] of DELIVERY) {
      expect(listed.get(path), `${method} ${path}`).toContain(method);
      expect(patternClass(path), path).toBe(cls);
    }
  });

  test("each has a class and answers a request with no credentials as its class says", async () => {
    const routes = registeredRoutes(app);
    expect(routes.length).toBeGreaterThan(14);
    const seen = new Set<RouteClass>();
    const before = opened;
    const looked = { ...lookups };
    for (const route of routes) {
      const cls = patternClass(route.path);
      seen.add(cls);
      for (const method of route.methods) {
        const label = `${method} ${route.path} (${cls})`;
        const res = await app.inject({
          method: method as "GET",
          url: concretePath(route.path),
          headers: { accept: "application/json", origin: TEST_ORIGIN },
        });
        const location = String(res.headers.location ?? "");
        const toLogin =
          location === `${TEST_ORIGIN}/auth/login` ||
          location.startsWith(`${TEST_ORIGIN}/auth/login?`);
        switch (cls) {
          case "session":
          case "bearer":
            expect(res.statusCode, label).toBe(401);
            expect(toLogin, label).toBe(false);
            break;
          case "link":
            expect(res.statusCode, label).toBe(403);
            expect(res.body, label).toBe("");
            expect(opened, label).toBe(before);
            expectNoLookups(looked, label);
            break;
          case "public":
            expect(res.statusCode, label).not.toBe(401);
            expect(res.statusCode, label).not.toBe(403);
            break;
        }
      }
    }
    expect([...seen].sort()).toEqual(["bearer", "link", "public", "session"]);
  });

  test("a page request to a session delivery route without a session goes to login", async () => {
    for (const url of [`/files/${FILE_A}/download`, `/blobs/${BLOB_T}`]) {
      const res = await app.inject({ method: "GET", url, headers: { accept: "text/html" } });
      expect(res.statusCode, url).toBe(302);
      expect(res.headers.location, url).toBe(`${TEST_ORIGIN}/auth/login?next=${url}`);
    }
  });

  test("a session opens the session delivery routes and never a link route", async () => {
    const download = await app.inject({
      method: "GET",
      url: `/files/${FILE_A}/download`,
      cookies: { [SESSION_COOKIE]: sessionCookie },
    });
    expect(download.statusCode).toBe(200);
    const before = opened;
    const looked = { ...lookups };
    const link = await app.inject({
      method: "GET",
      url: "/s/not-a-token/Cube%20A.3mf",
      cookies: { [SESSION_COOKIE]: sessionCookie },
    });
    expect(link.statusCode).toBe(403);
    expect(link.body).toBe("");
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });
});

describe("POST /app/api/files/:id/slicer-link", () => {
  test("needs Origin to be PUBLIC_ORIGIN: another site or none is 403, nothing minted", async () => {
    for (const headers of [{ origin: "https://evil.example" }, {}, { origin: "null" }]) {
      const res = await app.inject({
        method: "POST",
        url: `/app/api/files/${FILE_A}/slicer-link`,
        headers,
        cookies: { [SESSION_COOKIE]: sessionCookie },
      });
      expect(res.statusCode, JSON.stringify(headers)).toBe(403);
      expect(res.body).not.toContain("/s/");
    }
  });

  test("needs a session: same-origin without one is 401", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/app/api/files/${FILE_A}/slicer-link`,
      headers: { origin: TEST_ORIGIN },
    });
    expect(res.statusCode).toBe(401);
  });

  test("answers {url, expiresAt, open} with no-store, the link ten minutes long", async () => {
    const res = await mint(FILE_A);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^application\/json/);
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.json() as SlicerLink;
    expect(Object.keys(body).sort()).toEqual(["expiresAt", "open", "url"]);
    expect(Object.keys(body.open).sort()).toEqual(["bambuMac", "bambuOther", "orca"]);
    expect(body.url).toMatch(/^https:\/\/platehouse\.test\/s\/[A-Za-z0-9_-]{48}\/Cube%20A\.3mf$/);
    const ms = new Date(body.expiresAt).getTime() - t.clock.now.getTime();
    expect(ms).toBeGreaterThanOrEqual(LINK_LIFETIME_SECONDS * 1000);
    expect(ms).toBeLessThanOrEqual(LINK_LIFETIME_SECONDS * 1000 + 1000);
  });

  test("the link is on PUBLIC_ORIGIN under a spoofed Host and X-Forwarded-Host", async () => {
    const res = await mint(FILE_A, {
      host: "evil.example",
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "http",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as SlicerLink;
    expect(new URL(body.url).origin).toBe(TEST_ORIGIN);
    expect(res.body).not.toContain("evil.example");
  });

  test("an unknown, trashed or malformed file id is 404", async () => {
    for (const id of ["0198f0c4-0000-7000-8000-000000000000", "not-a-uuid", "1"]) {
      const res = await mint(id);
      expect(res.statusCode, id).toBe(404);
      expect(res.body, id).not.toContain("/s/");
    }
  });

  test("a database error answers with no detail", async () => {
    dbFails = new Error("connect ECONNREFUSED 10.9.8.7:5432 db.internal");
    const res = await mint(FILE_A);
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.body).not.toContain("10.9.8.7");
    expect(res.body).not.toContain("db.internal");
  });
});

describe("GET /s/<token>/<name>", () => {
  test("works with no session and returns the file's bytes as an attachment", async () => {
    const link = await linkFor(FILE_A);
    const res = await app.inject({ method: "GET", url: pathOf(link.url) });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(files.get(FILE_A)?.bytes ?? Buffer.alloc(0))).toBe(true);
    expect(res.headers["content-type"]).toBe("model/3mf");
    expect(res.headers["content-length"]).toBe(String(files.get(FILE_A)?.bytes.length));
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="Cube A.3mf"; filename*=UTF-8''Cube%20A.3mf`,
    );
    expect(res.headers["cache-control"]).toBe(FILE_CACHE_CONTROL);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["set-cookie"]).toBeUndefined();
  });

  test("the name segment is never used for lookup", async () => {
    const link = await linkFor(FILE_A);
    const token = pathOf(link.url).split("/")[2];
    const res = await app.inject({ method: "GET", url: `/s/${token}/Cube%20B.3mf` });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(files.get(FILE_A)?.bytes ?? Buffer.alloc(0))).toBe(true);
  });

  test("works at 9:59 and is 403 with an empty body and no bytes at 10:01", async () => {
    const link = await linkFor(FILE_A);
    const start = t.clock.now;
    try {
      t.clock.advance(9 * 60_000 + 59_000);
      const live = await app.inject({ method: "GET", url: pathOf(link.url) });
      expect(live.statusCode).toBe(200);
      t.clock.advance(2_000);
      const before = opened;
      const looked = { ...lookups };
      for (const method of ["GET", "HEAD"] as const) {
        const dead = await app.inject({ method, url: pathOf(link.url) });
        expect(dead.statusCode, method).toBe(403);
        expect(dead.body, method).toBe("");
        expect(dead.headers["content-disposition"], method).toBeUndefined();
      }
      expect(opened).toBe(before);
      expectNoLookups(looked);
    } finally {
      t.clock.now = start;
    }
  });

  test("an altered token is 403 with an empty body and opens nothing", async () => {
    const link = await linkFor(FILE_A);
    const [, , token, name] = pathOf(link.url).split("/");
    const bytes = Buffer.from(token ?? "", "base64url");
    bytes[30] = (bytes[30] ?? 0) ^ 0x80;
    const before = opened;
    const looked = { ...lookups };
    for (const url of [
      `/s/${bytes.toString("base64url")}/${name}`,
      `/s/${token?.slice(0, -1)}/${name}`,
      `/s/${token}x/${name}`,
      `/s/${token}/${name}/extra`,
      `/s/${"A".repeat(48)}/${name}`,
    ]) {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({ method, url });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.body, `${method} ${url}`).toBe("");
        expect(res.headers["cache-control"], `${method} ${url}`).toBe("no-store");
      }
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });

  test("the token is read as sent: a percent-escaped one is refused before any lookup", async () => {
    // The router decodes the path, so %41 would read as "A"; the link
    // route reads the token from the raw path, where only a literal token
    // of 48 base64url characters can match.
    const link = await linkFor(FILE_A);
    const [, , token = "", name] = pathOf(link.url).split("/");
    const first = token.charCodeAt(0).toString(16).toUpperCase();
    const escaped = `%${first}${token.slice(1)}`;
    const looked = { ...lookups };
    const res = await app.inject({ method: "GET", url: `/s/${escaped}/${name}` });
    expect(res.statusCode).toBe(403);
    expect(res.body).toBe("");
    expectNoLookups(looked);
    // The same token as minted still opens the file.
    const live = await app.inject({ method: "GET", url: `/s/${token}/${name}` });
    expect(live.statusCode).toBe(200);
  });

  test("an empty name segment is refused before any lookup", async () => {
    const link = await linkFor(FILE_A);
    const [, , token = ""] = pathOf(link.url).split("/");
    const looked = { ...lookups };
    for (const url of [`/s/${token}/`, `/s/${token}/?x=1`]) {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({ method, url });
        expect(res.statusCode, `${method} ${url}`).toBe(403);
        expect(res.body, `${method} ${url}`).toBe("");
      }
    }
    expectNoLookups(looked);
  });

  test("an unmatched /s/ path is 403 with an empty body and no-store, never a 404", async () => {
    // No name segment (a link cut short), another method, or junk: the
    // not-found handler answers as a refused link, and echoes nothing.
    const link = await linkFor(FILE_A);
    const [, , token = "", name = ""] = pathOf(link.url).split("/");
    const looked = { ...lookups };
    const before = opened;
    const requests: Array<[string, string]> = [
      ["GET", `/s/${token}`],
      ["HEAD", `/s/${token}`],
      ["GET", "/s/"],
      ["GET", "/s/zzz"],
      ["POST", `/s/${token}/x.3mf`],
      ["OPTIONS", `/s/${token}/x.3mf`],
      ["PUT", `/s/${token}/x.3mf`],
      ["DELETE", `/s/${token}/x.3mf`],
      ["PATCH", "/s/zzz/y"],
    ];
    expect(name).toContain("%");
    for (const [method, url] of requests) {
      const res = await app.inject({
        method: method as "GET",
        url,
        headers: { accept: "application/json", origin: TEST_ORIGIN },
      });
      const label = `${method} ${url}`;
      expect(res.statusCode, label).toBe(403);
      expect(res.body, label).toBe("");
      expect(res.headers["cache-control"], label).toBe("no-store");
      if (method !== "HEAD") expect(res.headers["content-length"], label).toBe("0");
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });

  test("an unmatched /s/ path with a percent escape is a refused link: 403, empty, no-store", async () => {
    // Issue #169: the gate (auth/gate.ts) classed an unmatched path that is
    // not a plain route path (a percent escape, a dot segment) as session
    // before the not-found handler ran, so these got 401 (or, for a page, a
    // 302 to the login) instead of the link class's empty 403. Any raw path
    // under /s/ is link-class now, as #140 made any /api/v1/ path bearer.
    const link = await linkFor(FILE_A);
    const [, , token = "", name = ""] = pathOf(link.url).split("/");
    const looked = { ...lookups };
    const before = opened;
    const requests: Array<[string, string, Record<string, string>]> = [
      ["POST", `/s/${token}/${name}`, { accept: "application/json" }],
      ["PUT", `/s/${token}/${name}`, { accept: "application/json" }],
      ["OPTIONS", `/s/${token}/${name}`, { accept: "application/json" }],
      ["GET", `/s/${token}%2Fx.3mf`, { accept: "application/json" }],
      ["GET", `/s/${token}%2Fx.3mf`, { accept: "text/html" }],
    ];
    for (const [method, url, headers] of requests) {
      const label = `${method} ${url} (${headers.accept})`;
      for (const cookies of [{}, { [SESSION_COOKIE]: sessionCookie }]) {
        const res = await app.inject({
          method: method as "GET",
          url,
          headers: { ...headers, origin: TEST_ORIGIN },
          cookies,
        });
        expect(res.statusCode, label).toBe(403);
        expect(res.body, label).toBe("");
        expect(res.headers["cache-control"], label).toBe("no-store");
        expect(res.headers.location, label).toBeUndefined();
      }
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });

  test("a path that normalises to /s/ is a refused link too, even with a session (issue #169)", async () => {
    // A doubled slash, an escaped "s" with no name segment, or a dot segment
    // before /s/ matches no route, and as session-class a signed-in request
    // got the not-found handler's 404, whose message repeated the path, the
    // live token in it included.
    const link = await linkFor(FILE_A);
    const [, , token = "", name = ""] = pathOf(link.url).split("/");
    const looked = { ...lookups };
    // inject resolves dot segments and backslashes in its URL before the
    // app sees it, so those forms are pinned in routeClass's own cases.
    for (const url of [`//s/${token}/${name}`, `//s/${token}`, `/%73/${token}`]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: "application/json" },
        cookies: { [SESSION_COOKIE]: sessionCookie },
      });
      expect(res.statusCode, url).toBe(403);
      expect(res.body, url).toBe("");
      expect(res.headers["cache-control"], url).toBe("no-store");
    }
    expectNoLookups(looked);
  });

  test("a link path the router cannot decode or measure is 403, empty, no-store (PR #156)", async () => {
    // Fastify answers these before any route or hook runs (frameworkErrors
    // in app.ts): a bad percent escape is its 400 and a segment over the
    // router's maxParamLength (100 characters) its 414, each with a body
    // that repeated the path, the token in it included. Under /s/ they are
    // refused links like any other.
    const link = await linkFor(FILE_A);
    const [, , token = ""] = pathOf(link.url).split("/");
    const looked = { ...lookups };
    const before = opened;
    const urls: Array<[string, string]> = [
      ["a bad percent escape", `/s/${token}/x%zz.3mf`],
      ["a truncated UTF-8 escape", `/s/${token}/x%E0%A4%A.3mf`],
      ["an overlong UTF-8 encoding", `/s/${token}/x%C0%AF.3mf`],
      ["a bad escape in the token segment", `/s/${token.slice(0, -2)}%zz/x.3mf`],
      ["a token segment over 100 characters", `/s/${token}${"A".repeat(60)}/x.3mf`],
    ];
    for (const [label, url] of urls) {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({
          method,
          url,
          headers: { accept: "application/json", origin: TEST_ORIGIN },
        });
        const what = `${method} ${label}`;
        expect(res.statusCode, what).toBe(403);
        expect(res.body, what).toBe("");
        expect(res.headers["cache-control"], what).toBe("no-store");
        expect(res.headers["content-type"], what).toBeUndefined();
        if (method === "GET") expect(res.headers["content-length"], what).toBe("0");
      }
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });

  test("Fastify's own 400 and 414 off /s/ never repeat the path (issue #177)", async () => {
    // Only a /s/ path is a refused link. On any other path the framework
    // answer keeps its status and code, but not Fastify's message, which
    // repeated the request path (the maintainer, 2026-11-14, plan item 11).
    const marker = "Secretish-Path-Part";
    const cases: Array<[string, number, string]> = [
      [`/files/x%zz${marker}${FILE_A}/download`, 400, "FST_ERR_BAD_URL"],
      [`/files/${marker}${"9".repeat(101)}/download`, 414, "FST_ERR_MAX_PARAM_LENGTH"],
      [`/app/api/x%zz${marker}`, 400, "FST_ERR_BAD_URL"],
      [`/api/v1/models/x%zz${marker}`, 400, "FST_ERR_BAD_URL"],
      [`/x%zz${marker}`, 400, "FST_ERR_BAD_URL"],
    ];
    for (const [url, status, code] of cases) {
      const res = await app.inject({
        method: "GET",
        url,
        cookies: { [SESSION_COOKIE]: sessionCookie },
      });
      expect(res.statusCode, url).toBe(status);
      expect(res.json(), url).toEqual({
        error: status === 400 ? "Bad Request" : "URI Too Long",
        code,
        statusCode: status,
      });
      expect(res.body, url).not.toContain(marker);
      expect(res.body, url).not.toContain("/files/");
    }
  });

  test("the app's own 404 never repeats the method, path or query (issue #177)", async () => {
    // The not-found handler answered "Route <method>:<url> not found", url
    // and query included. Reachable with no session through a missing file
    // under /assets/ (@fastify/static hands it to the handler) and an
    // unknown /auth/ path, and with a session on any unknown session path.
    const marker = "Secretish-Path-Part";
    const query = "Secretish-Query-Part";
    const cases: Array<[string, Record<string, string>]> = [
      [`/assets/${marker}.js?${query}=1`, {}],
      [`/assets/${marker}?q=${query}`, {}],
      [`/auth/${marker}?q=${query}`, {}],
      [`/app/api/${marker}?q=${query}`, { [SESSION_COOKIE]: sessionCookie }],
    ];
    for (const [url, cookies] of cases) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: "application/json" },
        cookies,
      });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: "Not Found", statusCode: 404 });
      expect(res.body, url).not.toContain(marker);
      expect(res.body, url).not.toContain(query);
      expect(res.body, url).not.toContain("GET");
    }
  });

  test("a signed-in 404 for a /s/ shape the link class misses never repeats the token (issue #177)", async () => {
    // The security review of PR #211 found four path shapes isLinkPath does
    // not read as /s/: an upper-case S, an escaped upper-case S, an "s"
    // encoded four times and a path parameter after the s. As session-class
    // paths a signed-in request reached the not-found handler, whose message
    // repeated the path, the live token in it included.
    const link = await linkFor(FILE_A);
    const [, , token = ""] = pathOf(link.url).split("/");
    expect(token).not.toBe("");
    for (const url of [`/S/${token}/x`, `/%53/${token}`, `/%25252573/${token}`, `/s;x/${token}`]) {
      const res = await app.inject({
        method: "GET",
        url,
        headers: { accept: "application/json" },
        cookies: { [SESSION_COOKIE]: sessionCookie },
      });
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: "Not Found", statusCode: 404 });
      expect(res.body, url).not.toContain(token);
      expect(res.body, url).not.toContain(token.slice(0, 16));
    }
  });

  test("a link for file A cannot fetch file B", async () => {
    const a = await linkFor(FILE_A);
    const b = await linkFor(FILE_B);
    const tokenA = pathOf(a.url).split("/")[2] ?? "";
    const bytes = Buffer.from(tokenA, "base64url");
    Buffer.from(FILE_B.replaceAll("-", ""), "hex").copy(bytes, 0);
    const looked = { ...lookups };
    const swapped = await app.inject({
      method: "GET",
      url: `/s/${bytes.toString("base64url")}/Cube%20B.3mf`,
    });
    expect(swapped.statusCode).toBe(403);
    expect(swapped.body).toBe("");
    expectNoLookups(looked);
    const own = await app.inject({ method: "GET", url: pathOf(b.url) });
    expect(own.rawPayload.equals(files.get(FILE_B)?.bytes ?? Buffer.alloc(0))).toBe(true);
  });

  test("a name with slashes, dot-dot or escapes in it links with them replaced by _", async () => {
    // The segment replaces / \ % ? # ;, control characters and invisible
    // format characters (\p{Cf}, such as U+202E RIGHT-TO-LEFT OVERRIDE) with
    // _ (the maintainer, 2026-11-12), so nothing a proxy might decode or refuse is in
    // it and a decoded name never reads as another extension;
    // Content-Disposition still carries the stored name. A raw "/" after
    // the name segment is refused.
    const rlo = String.fromCodePoint(0x202e);
    const cases: Array<[string, string]> = [
      ["../../etc/passwd.3mf", ".._.._etc_passwd.3mf"],
      ["a/b/c.3mf", "a_b_c.3mf"],
      ["..\\x.3mf", ".._x.3mf"],
      ["%2F%00.3mf", "_2F_00.3mf"],
      ["q?h#s;.3mf", "q_h_s_.3mf"],
      [`rlo${rlo}exe.3mf`, "rlo_exe.3mf"],
    ];
    for (const [name, segment] of cases) {
      const id = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8efe";
      files.set(id, { ...(files.get(FILE_A) as StubItem), name, originalName: name });
      try {
        const link = await linkFor(id);
        const path = pathOf(link.url);
        expect(path.split("/"), name).toHaveLength(4);
        expect(path.split("/")[3], name).toBe(segment);
        const res = await app.inject({ method: "GET", url: path });
        expect(res.statusCode, name).toBe(200);
        expect(res.rawPayload.equals(files.get(FILE_A)?.bytes ?? Buffer.alloc(0)), name).toBe(true);
        expect(res.headers["content-disposition"], name).toBe(contentDisposition(name));
      } finally {
        files.delete(id);
      }
    }
  });

  test("a HEAD answers the headers and opens no stream", async () => {
    const link = await linkFor(FILE_A);
    const before = opened;
    const res = await app.inject({ method: "HEAD", url: pathOf(link.url) });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-length"]).toBe(String(files.get(FILE_A)?.bytes.length));
    expect(res.body).toBe("");
    expect(opened).toBe(before);
  });

  test("a link to a file that has since gone is 403", async () => {
    const id = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8eff";
    files.set(id, { ...(files.get(FILE_A) as StubItem), name: "Gone.3mf" });
    const link = await linkFor(id);
    files.delete(id);
    const looked = { ...lookups };
    const requests: Array<["GET" | "HEAD", Record<string, string>]> = [
      ["GET", {}],
      ["HEAD", {}],
      ["GET", { range: "bytes=0-9" }],
      ["GET", { range: "bytes=99999-" }],
    ];
    for (const [method, headers] of requests) {
      const what = `${method} ${headers.range ?? "with no Range"}`;
      const res = await app.inject({ method, url: pathOf(link.url), headers });
      expect(res.statusCode, what).toBe(403);
      expect(res.body, what).toBe("");
      expect(res.headers["content-range"], what).toBeUndefined();
      expect(res.headers["cache-control"], what).toBe("no-store");
    }
    // A valid MAC reaches the file lookup, and nothing past it.
    expect({ ...lookups }).toEqual({ ...looked, linkFile: looked.linkFile + requests.length });
  });

  test("a link whose file goes between the live check and the read is 403 and empty, for GET and HEAD", async () => {
    const link = await linkFor(FILE_A);
    vanishing.add(FILE_A);
    const before = opened;
    const looked = { ...lookups };
    for (const method of ["GET", "HEAD"] as const) {
      const res = await app.inject({ method, url: pathOf(link.url) });
      expect(res.statusCode, method).toBe(403);
      expect(res.body, method).toBe("");
      expect(res.headers["cache-control"], method).toBe("no-store");
      expect(res.headers["content-type"], method).toBeUndefined();
    }
    // Both passed the live check and were refused by the read itself.
    expect({ ...lookups }).toEqual({
      linkFile: looked.linkFile + 2,
      openFile: looked.openFile + 1,
      fileHead: looked.fileHead + 1,
    });
    expect(opened).toBe(before);
    // The download of the same file says it is not there: 404, with JSON.
    const download = await app.inject({
      method: "GET",
      url: `/files/${FILE_A}/download`,
      cookies: { [SESSION_COOKIE]: sessionCookie },
    });
    expect(download.statusCode).toBe(404);
    expect(download.json()).toEqual({ error: "not_found" });
  });

  test("with the store down it is 503 with the plain message, never a store detail", async () => {
    const link = await linkFor(FILE_A);
    storeFails = new StoreUnavailable("GetObject", "ECONNREFUSED");
    const res = await app.inject({ method: "GET", url: pathOf(link.url) });
    expect(res.statusCode).toBe(503);
    expect(res.body).toContain(FILE_UNAVAILABLE_MESSAGE);
    expect(res.body).not.toContain("ECONNREFUSED");
    expect(res.body).not.toContain("GetObject");
  });

  test("a database error answers with no detail", async () => {
    const link = await linkFor(FILE_A);
    dbFails = new Error("connect ECONNREFUSED 10.9.8.7:5432 db.internal");
    const res = await app.inject({ method: "GET", url: pathOf(link.url) });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.body).not.toContain("10.9.8.7");
    expect(res.body).not.toContain("db.internal");
  });
});

describe("the request log and slicer links", () => {
  test("never holds a link's token or file name, live, refused or unrouted", async () => {
    const link = await linkFor(FILE_A);
    const path = pathOf(link.url);
    const [, , token = "", name = ""] = path.split("/");
    expect(token).not.toBe("");
    expect(name).toBe("Cube%20A.3mf");
    const altered = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    const from = logLines.length;
    const requests: Array<[string, number]> = [
      [path, 200],
      [`/s/${altered}/${name}`, 403],
      [`/s/${token}/a/b`, 403],
      [`/s/${token}`, 403],
      // Fastify decodes %73 to "s" and routes this to the link route.
      [`/%73/${token}/${name}`, 200],
    ];
    for (const [url, status] of requests) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(status);
    }
    // Issue #169: paths that normalise to /s/ but do not start with it put
    // the live token in the log: a doubled slash, an escaped "s" with no
    // name segment, and absolute-form request targets (sent on a raw socket,
    // since inject rewrites the target to a path).
    for (const url of [`//s/${token}/${name}`, `/%73/${token}`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(403);
    }
    for (const target of [
      `http://platehouse.test/s/${token}`,
      `http://platehouse.test/s/${token}/a/b`,
    ]) {
      expect(await rawStatus(target), target).toBe(403);
    }
    const log = logLines.slice(from).join("");
    // Each request is logged, with the link's segments replaced.
    expect(log).toContain('"url":"/s/[link]/[name]"');
    expect(log).toContain('"url":"/s/[link]"');
    expect(log).not.toContain(token);
    expect(log).not.toContain(altered);
    expect(log).not.toContain(token.slice(0, 16));
    expect(log).not.toContain(name);
    expect(log).not.toContain("Cube A");
  });

  test("never holds a token from a /s/ shape the link class misses (issue #177)", async () => {
    // The four shapes the PR #211 security review found: an upper-case S, an
    // escaped upper-case S, an "s" encoded four times and a path parameter
    // after the s. Signed in or not, the token never reaches the log.
    const link = await linkFor(FILE_A);
    const [, , token = ""] = pathOf(link.url).split("/");
    expect(token).not.toBe("");
    const from = logLines.length;
    for (const url of [`/S/${token}/x`, `/%53/${token}`, `/%25252573/${token}`, `/s;x/${token}`]) {
      for (const cookies of [{}, { [SESSION_COOKIE]: sessionCookie }]) {
        await app.inject({ method: "GET", url, headers: { accept: "application/json" }, cookies });
      }
    }
    const log = logLines.slice(from).join("");
    // Every request was logged; only the token is kept out.
    expect(log.match(/"msg":"incoming request"/g)?.length).toBe(8);
    expect(log).not.toContain(token);
    expect(log).not.toContain(token.slice(0, 16));
  });
});

describe("GET /files/:id/download and GET /blobs/:id", () => {
  const cookies = () => ({ [SESSION_COOKIE]: sessionCookie });

  test("download streams the file as an attachment with no-store", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/files/${FILE_B}/download`,
      cookies: cookies(),
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(files.get(FILE_B)?.bytes ?? Buffer.alloc(0))).toBe(true);
    expect(res.headers["content-disposition"]).toBe(
      `attachment; filename="Cube B.3mf"; filename*=UTF-8''Cube%20B.3mf`,
    );
    expect(res.headers["cache-control"]).toBe(FILE_CACHE_CONTROL);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("a thumbnail is served with its content type and the immutable cache header", async () => {
    const res = await app.inject({ method: "GET", url: `/blobs/${BLOB_T}`, cookies: cookies() });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("thumbnail png bytes");
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toBe(BLOB_CACHE_CONTROL);
    expect(BLOB_CACHE_CONTROL).toBe("private, max-age=31536000, immutable");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  describe("blob caching", () => {
    const get = (id: string, headers: Record<string, string> = {}) =>
      app.inject({ method: "GET", url: `/blobs/${id}`, cookies: cookies(), headers });

    test("a blob answer never carries Clear-Site-Data", async () => {
      for (const id of [BLOB_SRC, BLOB_T]) {
        const res = await get(id);
        expect(res.headers["clear-site-data"], id).toBeUndefined();
      }
    });

    test("the revalidate value is private, no-cache", () => {
      expect(REVALIDATE_CACHE_CONTROL).toBe("private, no-cache");
    });

    test.each([
      ["source", BLOB_SRC],
      ["mesh_glb", BLOB_GLB],
      ["render_stl", BLOB_STL],
    ])("a %s blob is revalidated with its id as ETag", async (_kind, id) => {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({ method, url: `/blobs/${id}`, cookies: cookies() });
        expect(res.statusCode, method).toBe(200);
        expect(res.headers["cache-control"], method).toBe("private, no-cache");
        expect(res.headers.etag, method).toBe(`"${id}"`);
      }
    });

    test("a kind nobody listed is revalidated, never cached for a year", async () => {
      const res = await get(BLOB_FUTURE);
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-cache");
      expect(res.headers.etag).toBe(`"${BLOB_FUTURE}"`);
    });

    test.each([
      ["thumbnail", BLOB_T],
      ["render_png", BLOB_PNG],
    ])("a %s blob keeps the immutable header and sends no ETag", async (_kind, id) => {
      const res = await get(id);
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe(BLOB_CACHE_CONTROL);
      expect(res.headers.etag).toBeUndefined();
    });

    test("a matching If-None-Match is 304 with the headers, no body and no store read", async () => {
      const before = { opened, blobHeads };
      const res = await get(BLOB_SRC, { "if-none-match": `"${BLOB_SRC}"` });
      expect(res.statusCode).toBe(304);
      expect(res.headers.etag).toBe(`"${BLOB_SRC}"`);
      expect(res.headers["cache-control"]).toBe("private, no-cache");
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["content-length"]).toBeUndefined();
      expect(res.rawPayload.length).toBe(0);
      expect({ opened, blobHeads }).toEqual(before);
    });

    test("a matching If-None-Match is 304 even with a Range, with no Content-Range and no store read", async () => {
      const before = { opened, blobHeads };
      const res = await get(BLOB_SRC, { "if-none-match": `"${BLOB_SRC}"`, range: "bytes=0-3" });
      expect(res.statusCode).toBe(304);
      expect(res.headers.etag).toBe(`"${BLOB_SRC}"`);
      expect(res.headers["content-range"]).toBeUndefined();
      expect(res.rawPayload.length).toBe(0);
      expect({ opened, blobHeads }).toEqual(before);
    });

    test.each([
      ["a weak tag", `W/"${BLOB_SRC}"`],
      ["a star", "*"],
      ["a list holding it", `"other", W/"${BLOB_SRC}"`],
    ])("%s also matches", async (_name, value) => {
      const res = await get(BLOB_SRC, { "if-none-match": value });
      expect(res.statusCode).toBe(304);
    });

    test("another value answers 200 with the bytes", async () => {
      const res = await get(BLOB_SRC, { "if-none-match": `"${BLOB_GLB}"` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("source bytes");
    });

    test("a conditional request for a thumbnail is a plain 200", async () => {
      const res = await get(BLOB_T, { "if-none-match": `"${BLOB_T}"` });
      expect(res.statusCode).toBe(200);
    });

    test("a conditional request for a trashed model's blob is 404 and touches no store", async () => {
      const before = { opened, blobHeads };
      for (const value of [`"${BLOB_TRASHED}"`, "*"]) {
        const res = await get(BLOB_TRASHED, { "if-none-match": value });
        expect(res.statusCode, value).toBe(404);
        expect(res.headers["cache-control"], value).toBe("no-store");
      }
      expect({ opened, blobHeads }).toEqual(before);
    });

    test("an outage on a revalidated blob is 503 with no-store and no ETag", async () => {
      storeFails = new StoreUnavailable("GetObject", "ECONNREFUSED");
      try {
        const res = await get(BLOB_SRC);
        expect(res.statusCode).toBe(503);
        expect(res.headers["cache-control"]).toBe("no-store");
        expect(res.headers.etag).toBeUndefined();
      } finally {
        storeFails = undefined;
      }
    });
  });

  test("a file renamed without its extension downloads and links with the real one", async () => {
    // A browser saves a download under the Content-Disposition name, so a
    // name a rename left bare gets the file's real extension there too.
    const id = "0198f0c4-6a1b-7c2d-8e3f-4a5b6c7d8efd";
    files.set(id, {
      ...(files.get(FILE_A) as StubItem),
      name: "Renamed plate",
      originalName: "plate.3mf",
    });
    const expected = `attachment; filename="Renamed plate.3mf"; filename*=UTF-8''Renamed%20plate.3mf`;
    try {
      for (const method of ["GET", "HEAD"] as const) {
        const download = await app.inject({
          method,
          url: `/files/${id}/download`,
          cookies: cookies(),
        });
        expect(download.statusCode, method).toBe(200);
        expect(download.headers["content-disposition"], method).toBe(expected);

        const link = await linkFor(id);
        expect(link.url.endsWith("/Renamed%20plate.3mf")).toBe(true);
        const fetched = await app.inject({ method, url: pathOf(link.url) });
        expect(fetched.statusCode, method).toBe(200);
        expect(fetched.headers["content-disposition"], method).toBe(expected);
      }
    } finally {
      files.delete(id);
    }
  });

  test("a HEAD on either opens no stream", async () => {
    const before = opened;
    for (const url of [`/files/${FILE_A}/download`, `/blobs/${BLOB_T}`]) {
      const res = await app.inject({ method: "HEAD", url, cookies: cookies() });
      expect(res.statusCode, url).toBe(200);
      expect(Number(res.headers["content-length"]), url).toBeGreaterThan(0);
    }
    expect(opened).toBe(before);
  });

  test("an unknown or malformed id is 404", async () => {
    for (const url of [
      "/files/0198f0c4-0000-7000-8000-000000000000/download",
      "/files/nope/download",
      "/blobs/0198f0c4-0000-7000-8000-000000000000",
      "/blobs/nope",
    ]) {
      const res = await app.inject({ method: "GET", url, cookies: cookies() });
      expect(res.statusCode, url).toBe(404);
    }
  });

  test("store down: 503 with the plain message on both, nothing about the store", async () => {
    storeFails = new StoreUnavailable("GetObject", "ETIMEDOUT");
    for (const url of [`/files/${FILE_A}/download`, `/blobs/${BLOB_T}`]) {
      for (const method of ["GET", "HEAD"] as const) {
        const res = await app.inject({ method, url, cookies: cookies() });
        expect(res.statusCode, `${method} ${url}`).toBe(503);
        if (method === "GET") {
          expect(res.json(), url).toEqual({
            error: "unavailable",
            message: FILE_UNAVAILABLE_MESSAGE,
          });
        }
        expect(res.headers["cache-control"], url).toBe("no-store");
      }
    }
  });

  test("a database error answers with no detail", async () => {
    dbFails = new Error("connect ECONNREFUSED 10.9.8.7:5432 db.internal");
    for (const url of [`/files/${FILE_A}/download`, `/blobs/${BLOB_T}`]) {
      const res = await app.inject({ method: "GET", url, cookies: cookies() });
      expect(res.statusCode, url).toBeGreaterThanOrEqual(500);
      expect(res.body, url).not.toContain("10.9.8.7");
    }
  });
});

describe("Range", () => {
  // One byte range per request (delivery/range.ts), on the three routes that
  // send a file or a picture. A 206 carries the 200's headers plus
  // Content-Range and the range's Content-Length; a 416 is decided from the
  // record alone and carries none of the file's headers; anything the
  // parser cannot serve is the whole file with a 200.
  const cookies = () => ({ [SESSION_COOKIE]: sessionCookie });

  interface Target {
    /** The URL to ask; a link is minted afresh. */
    url(): Promise<string>;
    session: boolean;
    bytes: Buffer;
    etag: string;
    attachment: boolean;
  }

  const fileA = files.get(FILE_A) as StubItem;
  const targets: Record<string, Target> = {
    download: {
      url: async () => `/files/${FILE_A}/download`,
      session: true,
      bytes: fileA.bytes,
      etag: fileA.etag,
      attachment: true,
    },
    "source blob": {
      url: async () => `/blobs/${BLOB_SRC}`,
      session: true,
      bytes: blobs.get(BLOB_SRC)?.bytes ?? Buffer.alloc(0),
      etag: `"${BLOB_SRC}"`,
      attachment: false,
    },
    "slicer link": {
      url: async () => pathOf((await linkFor(FILE_A)).url),
      session: false,
      bytes: fileA.bytes,
      etag: fileA.etag,
      attachment: true,
    },
  };
  const names = Object.keys(targets);

  async function ask(
    name: string,
    headers: Record<string, string> = {},
    method: "GET" | "HEAD" = "GET",
  ) {
    const target = targets[name] as Target;
    return app.inject({
      method,
      url: await target.url(),
      headers,
      cookies: target.session ? cookies() : {},
    });
  }

  /** The headers a 206 must share with the 200. */
  const SHARED = ["content-type", "cache-control", "x-content-type-options", "content-disposition"];

  test("the 200 carries Accept-Ranges and the ETag on every route", async () => {
    for (const name of names) {
      const target = targets[name] as Target;
      for (const method of ["GET", "HEAD"] as const) {
        const res = await ask(name, {}, method);
        expect(res.statusCode, `${method} ${name}`).toBe(200);
        expect(res.headers["accept-ranges"], `${method} ${name}`).toBe("bytes");
        expect(res.headers.etag, `${method} ${name}`).toBe(target.etag);
        expect(res.headers["content-range"], `${method} ${name}`).toBeUndefined();
      }
    }
  });

  test.each(names)("%s: bytes=0-9 is 206 with the first ten bytes", async (name) => {
    const target = targets[name] as Target;
    const whole = await ask(name);
    const res = await ask(name, { range: "bytes=0-9" });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.equals(target.bytes.subarray(0, 10))).toBe(true);
    expect(res.headers["content-range"]).toBe(`bytes 0-9/${target.bytes.length}`);
    expect(res.headers["content-length"]).toBe("10");
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers.etag).toBe(target.etag);
    for (const header of SHARED) expect(res.headers[header], header).toBe(whole.headers[header]);
    expect(res.headers["content-disposition"] !== undefined).toBe(target.attachment);
  });

  test.each(names)("%s: a suffix, an open end and a last byte past the end", async (name) => {
    const target = targets[name] as Target;
    const n = target.bytes.length;
    for (const [range, start, end] of [
      ["bytes=-5", n - 5, n - 1],
      ["bytes=5-", 5, n - 1],
      ["bytes=5-99999", 5, n - 1],
    ] as const) {
      const res = await ask(name, { range });
      expect(res.statusCode, range).toBe(206);
      expect(res.rawPayload.equals(target.bytes.subarray(start, end + 1)), range).toBe(true);
      expect(res.headers["content-range"], range).toBe(`bytes ${start}-${end}/${n}`);
      expect(res.headers["content-length"], range).toBe(String(end - start + 1));
    }
  });

  test.each(names)("%s: a range from the size on is 416, no file header, no read", async (name) => {
    const target = targets[name] as Target;
    const n = target.bytes.length;
    const url = await target.url();
    const before = opened;
    const res = await app.inject({
      method: "GET",
      url,
      headers: { range: `bytes=${n}-` },
      cookies: target.session ? cookies() : {},
    });
    expect(res.statusCode).toBe(416);
    expect(res.headers["content-range"]).toBe(`bytes */${n}`);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.rawPayload.length).toBe(0);
    for (const header of ["content-type", "content-disposition", "accept-ranges", "etag"]) {
      expect(res.headers[header], header).toBeUndefined();
    }
    expect(opened).toBe(before);
  });

  test.each(names)(
    "%s: several ranges, another unit or a backwards range is the whole file",
    async (name) => {
      const target = targets[name] as Target;
      for (const range of ["bytes=0-1,5-6", "items=0-1", "bytes=9-2"]) {
        const res = await ask(name, { range });
        expect(res.statusCode, range).toBe(200);
        expect(res.rawPayload.equals(target.bytes), range).toBe(true);
        expect(res.headers["content-length"], range).toBe(String(target.bytes.length));
        expect(res.headers["accept-ranges"], range).toBe("bytes");
        expect(res.headers["content-range"], range).toBeUndefined();
      }
    },
  );

  test.each(names)(
    "%s: If-Range with the ETag is 206; anything else the whole file",
    async (name) => {
      const target = targets[name] as Target;
      const matched = await ask(name, { range: "bytes=0-9", "if-range": target.etag });
      expect(matched.statusCode).toBe(206);
      expect(matched.rawPayload.equals(target.bytes.subarray(0, 10))).toBe(true);
      for (const ifRange of [`W/${target.etag}`, `"${FILE_B}"`, "Wed, 21 Oct 2015 07:28:00 GMT"]) {
        const res = await ask(name, { range: "bytes=0-9", "if-range": ifRange });
        expect(res.statusCode, ifRange).toBe(200);
        expect(res.rawPayload.equals(target.bytes), ifRange).toBe(true);
        expect(res.headers["content-range"], ifRange).toBeUndefined();
      }
    },
  );

  test.each(names)(
    "%s: a HEAD ignores Range: 200 with the whole length and no body",
    async (name) => {
      const target = targets[name] as Target;
      const before = opened;
      const res = await ask(name, { range: "bytes=0-9" }, "HEAD");
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-length"]).toBe(String(target.bytes.length));
      expect(res.headers["accept-ranges"]).toBe("bytes");
      expect(res.headers.etag).toBe(target.etag);
      expect(res.headers["content-range"]).toBeUndefined();
      expect(res.rawPayload.length).toBe(0);
      expect(opened).toBe(before);
    },
  );

  test("a thumbnail range is 206 with the immutable header and no ETag; any If-Range is 200", async () => {
    const bytes = blobs.get(BLOB_T)?.bytes ?? Buffer.alloc(0);
    const get = (headers: Record<string, string>) =>
      app.inject({ method: "GET", url: `/blobs/${BLOB_T}`, cookies: cookies(), headers });
    const res = await get({ range: "bytes=0-9" });
    expect(res.statusCode).toBe(206);
    expect(res.rawPayload.equals(bytes.subarray(0, 10))).toBe(true);
    expect(res.headers["content-range"]).toBe(`bytes 0-9/${bytes.length}`);
    expect(res.headers["cache-control"]).toBe(BLOB_CACHE_CONTROL);
    expect(res.headers["accept-ranges"]).toBe("bytes");
    expect(res.headers.etag).toBeUndefined();
    for (const ifRange of [`"${BLOB_T}"`, "Wed, 21 Oct 2015 07:28:00 GMT"]) {
      const full = await get({ range: "bytes=0-9", "if-range": ifRange });
      expect(full.statusCode, ifRange).toBe(200);
      expect(full.rawPayload.equals(bytes), ifRange).toBe(true);
    }
  });

  test("with no session, a Range is answered as without one: 401 or the login redirect", async () => {
    const before = opened;
    const looked = { ...lookups };
    for (const url of [`/files/${FILE_A}/download`, `/blobs/${BLOB_SRC}`]) {
      for (const range of ["bytes=0-9", "bytes=99999-"]) {
        const api = await app.inject({
          method: "GET",
          url,
          headers: { accept: "application/json", range },
        });
        expect(api.statusCode, `${url} ${range}`).toBe(401);
        expect(api.headers["content-range"], `${url} ${range}`).toBeUndefined();
        expect(api.headers["accept-ranges"], `${url} ${range}`).toBeUndefined();
        const page = await app.inject({
          method: "GET",
          url,
          headers: { accept: "text/html", range },
        });
        expect(page.statusCode, `${url} ${range}`).toBe(302);
        expect(page.headers["content-range"], `${url} ${range}`).toBeUndefined();
      }
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });

  test("an expired or altered link with a Range is 403, empty, never 206 or 416", async () => {
    const link = pathOf((await linkFor(FILE_A)).url);
    const [, , token, name] = link.split("/");
    const altered = Buffer.from(token ?? "", "base64url");
    altered[30] = (altered[30] ?? 0) ^ 0x80;
    const start = t.clock.now;
    const before = opened;
    const looked = { ...lookups };
    try {
      for (const range of ["bytes=0-9", "bytes=99999-"]) {
        const bad = await app.inject({
          method: "GET",
          url: `/s/${altered.toString("base64url")}/${name}`,
          headers: { range },
        });
        expect(bad.statusCode, range).toBe(403);
        expect(bad.body, range).toBe("");
        expect(bad.headers["content-range"], range).toBeUndefined();
        expect(bad.headers["cache-control"], range).toBe("no-store");
      }
      t.clock.advance(LINK_LIFETIME_SECONDS * 1000 + 1000);
      for (const range of ["bytes=0-9", "bytes=99999-"]) {
        const expired = await app.inject({ method: "GET", url: link, headers: { range } });
        expect(expired.statusCode, range).toBe(403);
        expect(expired.body, range).toBe("");
        expect(expired.headers["content-range"], range).toBeUndefined();
        expect(expired.headers["cache-control"], range).toBe("no-store");
      }
    } finally {
      t.clock.now = start;
    }
    expect(opened).toBe(before);
    expectNoLookups(looked);
  });
});

describe("bytes are streamed, never buffered whole", () => {
  /**
   * Fetches url over real HTTP while the stub's stream has sent only its
   * first chunk, and checks that chunk reaches the client before the stream
   * ends; then ends it and reads the rest.
   */
  async function firstChunkArrivesEarly(url: string, headers: Record<string, string> = {}) {
    gate = new PassThrough();
    gate.write("first-chunk-");
    const res = await fetch(`${base}${url}`, { headers });
    expect(res.status, url).toBe(200);
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body");
    const first = await reader.read();
    expect(Buffer.from(first.value ?? []).toString(), url).toBe("first-chunk-");
    expect(gate.writableEnded, url).toBe(false);
    gate.end("rest");
    let rest = "";
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      rest += Buffer.from(next.value).toString();
    }
    expect(rest, url).toBe("rest");
  }

  const cookie = () => ({ cookie: `${SESSION_COOKIE}=${sessionCookie}` });

  test("download", async () => {
    await firstChunkArrivesEarly(`/files/${STREAMED}/download`, cookie());
  });

  test("blob", async () => {
    await firstChunkArrivesEarly(`/blobs/${STREAMED_BLOB}`, cookie());
  });

  test("slicer link", async () => {
    const link = await linkFor(STREAMED);
    await firstChunkArrivesEarly(pathOf(link.url));
  });
});

describe("an object whose size differs from the record (PR #156 security review)", () => {
  const cookies = () => ({ [SESSION_COOKIE]: sessionCookie });

  /** Each GET that streams a stored object, its recorded size and whether it needs a session. */
  async function targets(): Promise<Array<[string, number, boolean]>> {
    const link = await linkFor(FILE_A);
    const fileSize = files.get(FILE_A)?.bytes.length ?? 0;
    const blobSize = blobs.get(BLOB_T)?.bytes.length ?? 0;
    return [
      [`/files/${FILE_A}/download`, fileSize, true],
      [`/blobs/${BLOB_T}`, blobSize, true],
      [pathOf(link.url), fileSize, false],
    ];
  }

  test.each([
    ["longer", 5],
    ["shorter", -3],
  ])(
    "an object %s than the record is 503 before any header, its stream closed",
    async (_label, delta) => {
      for (const [url, size, session] of await targets()) {
        storedSize = size + delta;
        const res = await app.inject({ method: "GET", url, cookies: session ? cookies() : {} });
        expect(res.statusCode, url).toBe(503);
        expect(res.json(), url).toEqual({
          error: "unavailable",
          message: FILE_UNAVAILABLE_MESSAGE,
        });
        expect(res.headers["content-disposition"], url).toBeUndefined();
        expect(res.headers["cache-control"], url).toBe("no-store");
        expect(lastStream?.destroyed, url).toBe(true);
      }
    },
  );

  test("an object the size of the record is served whole", async () => {
    for (const [url, size, session] of await targets()) {
      storedSize = size;
      const res = await app.inject({ method: "GET", url, cookies: session ? cookies() : {} });
      expect(res.statusCode, url).toBe(200);
      expect(res.rawPayload.length, url).toBe(size);
    }
  });
});

describe("a stream that is not exactly the recorded size reaches the client aborted", () => {
  // The STREAMED file and blob are recorded at 16 bytes and their stream
  // reports no object size, so only the byte count stands between a wrong
  // object and the client: bytes past the record would go out on the
  // keep-alive socket as the start of the next answer, and a short body
  // would leave the client waiting, so either one destroys the response.
  const cookie = () => ({ cookie: `${SESSION_COOKIE}=${sessionCookie}` });

  /**
   * Fetches url over real HTTP while the stub's stream has sent its first
   * 12 bytes, reads them, lets feed() finish or break the stream, and reads
   * on: what arrived, and the error the body ended with, if any.
   */
  async function fetchWhile(
    url: string,
    headers: Record<string, string>,
    feed: (stream: PassThrough) => void,
  ): Promise<{ received: Buffer; error: unknown }> {
    const stream = new PassThrough();
    gate = stream;
    stream.write("first-chunk-");
    const res = await fetch(`${base}${url}`, { headers });
    expect(res.status, url).toBe(200);
    expect(res.headers.get("content-length"), url).toBe("16");
    const reader = res.body?.getReader();
    if (!reader) throw new Error("no body");
    const chunks: Buffer[] = [];
    const first = await reader.read();
    chunks.push(Buffer.from(first.value ?? []));
    feed(stream);
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return { received: Buffer.concat(chunks), error: undefined };
        chunks.push(Buffer.from(next.value));
      }
    } catch (error) {
      return { received: Buffer.concat(chunks), error };
    }
  }

  async function urls(): Promise<Array<[string, Record<string, string>]>> {
    const link = await linkFor(STREAMED);
    return [
      [`/files/${STREAMED}/download`, cookie()],
      [`/blobs/${STREAMED_BLOB}`, cookie()],
      [pathOf(link.url), {}],
    ];
  }

  test("a stream longer than the record is cut off before its end, never sent past it", async () => {
    for (const [url, headers] of await urls()) {
      const got = await fetchWhile(url, headers, (s) => s.end("rest-and-then-more"));
      expect(got.error, url).toBeDefined();
      expect(got.received.length, url).toBeLessThan(16);
      expect(got.received.toString(), url).not.toContain("more");
    }
  });

  test("a stream that reaches the record and then goes on is never seen as complete", async () => {
    // The last recorded byte is held until the source ends, so a client
    // never holds the whole Content-Length of an object that turns out
    // longer, and so never takes the cut-off answer for a whole file.
    for (const [url, headers] of await urls()) {
      const got = await fetchWhile(url, headers, (s) => {
        s.write("rest");
        setTimeout(() => s.end("more"), 50);
      });
      expect(got.error, url).toBeDefined();
      expect(got.received.length, url).toBeLessThan(16);
    }
  });

  test("a stream shorter than the record is aborted, not left hanging or ended", async () => {
    for (const [url, headers] of await urls()) {
      const got = await fetchWhile(url, headers, (s) => s.end("abc"));
      expect(got.error, url).toBeDefined();
      expect(got.received.toString(), url).toBe("first-chunk-abc");
    }
  });

  test("a store stream destroyed after its first chunk aborts the response", async () => {
    for (const [url, headers] of await urls()) {
      const got = await fetchWhile(url, headers, (s) =>
        s.destroy(new StoreUnavailable("GetObject", "ECONNRESET")),
      );
      expect(got.error, url).toBeDefined();
      expect(got.received.toString(), url).toBe("first-chunk-");
    }
  });

  test.each([
    ["runs past the range", "rest-and-more", "first-"],
    ["ends short of the range", "ab", "first-ab"],
  ])("a range whose stream %s is aborted, never a clean 206", async (_label, rest, received) => {
    // bytes=0-9 of the 16-byte record: the stream is held to the range's 10
    // bytes, not the record's 16.
    for (const [url, headers] of await urls()) {
      const stream = new PassThrough();
      gate = stream;
      stream.write("first-");
      const res = await fetch(`${base}${url}`, { headers: { ...headers, range: "bytes=0-9" } });
      expect(res.status, url).toBe(206);
      expect(res.headers.get("content-length"), url).toBe("10");
      expect(res.headers.get("content-range"), url).toBe("bytes 0-9/16");
      const reader = res.body?.getReader();
      if (!reader) throw new Error("no body");
      const chunks: Buffer[] = [];
      const first = await reader.read();
      chunks.push(Buffer.from(first.value ?? []));
      stream.end(rest);
      let error: unknown;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(Buffer.from(next.value));
        }
      } catch (caught) {
        error = caught;
      }
      expect(error, url).toBeDefined();
      expect(Buffer.concat(chunks).toString(), url).toBe(received);
    }
  });

  test("a stream of exactly the recorded size ends cleanly with every byte", async () => {
    for (const [url, headers] of await urls()) {
      const got = await fetchWhile(url, headers, (s) => s.end("rest"));
      expect(got.error, url).toBeUndefined();
      expect(got.received.toString(), url).toBe("first-chunk-rest");
    }
    // The server is still up after the aborted answers.
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });
});

describe("a stream that fails before its first byte is answered with no attachment header", () => {
  // Fastify copies the reply's headers onto the response before the first
  // chunk, so a stream that fails before it is answered through the scope's
  // error handler (fileRouteErrors). That answer is a JSON error, so it must
  // not keep the download's Content-Disposition, or a client that ignores
  // the status saves the error under the model's file name (PR #156 review).
  const cookies = () => ({ [SESSION_COOKIE]: sessionCookie });

  async function urls(): Promise<Array<[string, boolean]>> {
    const link = await linkFor(STREAMED);
    return [
      [`/files/${STREAMED}/download`, true],
      [`/blobs/${STREAMED_BLOB}`, true],
      [pathOf(link.url), false],
    ];
  }

  /** A stream that fails with error on its first read, before any byte. */
  function failsAtOnce(error: Error): () => Readable {
    return () =>
      new Readable({
        read() {
          this.destroy(error);
        },
      });
  }

  test.each<[string, () => Readable]>([
    [
      "the store fails on the first read",
      failsAtOnce(new StoreUnavailable("GetObject", "ETIMEDOUT")),
    ],
    ["the object is empty", () => Readable.from([])],
    ["the first chunk is already past the record", () => Readable.from([Buffer.alloc(20, 0x61)])],
  ])("%s: 503, no Content-Disposition", async (_label, open) => {
    for (const [url, session] of await urls()) {
      for (const headers of [{}, { range: "bytes=0-9" }]) {
        const label = `${url} ${JSON.stringify(headers)}`;
        streamed = open;
        const res = await app.inject({
          method: "GET",
          url,
          headers,
          cookies: session ? cookies() : {},
        });
        expect(res.statusCode, label).toBe(503);
        expect(res.json(), label).toEqual({
          error: "unavailable",
          message: FILE_UNAVAILABLE_MESSAGE,
        });
        expect(res.headers["content-disposition"], label).toBeUndefined();
        expect(res.headers.etag, label).toBeUndefined();
        expect(res.headers["content-range"], label).toBeUndefined();
        expect(res.headers["accept-ranges"], label).toBeUndefined();
        expect(res.headers["cache-control"], label).toBe("no-store");
      }
    }
  });

  test("any other failure before the first byte: 500, no Content-Disposition", async () => {
    for (const [url, session] of await urls()) {
      for (const headers of [{}, { range: "bytes=0-9" }]) {
        const label = `${url} ${JSON.stringify(headers)}`;
        streamed = failsAtOnce(new Error("synthetic stream failure"));
        const res = await app.inject({
          method: "GET",
          url,
          headers,
          cookies: session ? cookies() : {},
        });
        expect(res.statusCode, label).toBe(500);
        expect(res.json(), label).toEqual({ error: "internal" });
        expect(res.headers["content-disposition"], label).toBeUndefined();
        expect(res.headers.etag, label).toBeUndefined();
        expect(res.headers["content-range"], label).toBeUndefined();
        expect(res.headers["accept-ranges"], label).toBeUndefined();
        expect(res.headers["cache-control"], label).toBe("no-store");
      }
    }
  });
});

describe("contentDisposition (issue #164)", () => {
  // One header writer for every route that names a file: the download, the
  // slicer link and the public API's file content. Both names have / and \
  // replaced by _ as a link's name segment does, so no client sees a
  // directory part, whether it reads filename= or, as RFC 6266 has it
  // prefer, filename* (PR #211 review). filename* keeps the rest of the
  // stored name, except that control characters (\p{Cc}: TAB, CR, LF, NEL),
  // invisible format characters (\p{Cf}, such as U+202E RIGHT-TO-LEFT
  // OVERRIDE) and the line and paragraph separators (\p{Zl}, \p{Zp}) are
  // replaced by _ there too, so a browser or slicer never shows a reordered
  // or broken name (PR #211 security review).
  const rlo = String.fromCodePoint(0x202e);
  const zwsp = String.fromCodePoint(0x200b);
  const tab = String.fromCodePoint(0x09);
  const cr = String.fromCodePoint(0x0d);
  const lf = String.fromCodePoint(0x0a);
  const nel = String.fromCodePoint(0x85);
  const lsep = String.fromCodePoint(0x2028);
  const psep = String.fromCodePoint(0x2029);
  test.each([
    ["slashes", "../../etc/passwd.3mf", ".._.._etc_passwd.3mf", ".._.._etc_passwd.3mf"],
    ["backslashes", "..\\..\\boot.ini.3mf", ".._.._boot.ini.3mf", ".._.._boot.ini.3mf"],
    ["an accent and a slash", "caf\u00e9/menu.3mf", "caf__menu.3mf", "caf%C3%A9_menu.3mf"],
    ["a right-to-left override", `rlo${rlo}exe.3mf`, "rlo_exe.3mf", "rlo_exe.3mf"],
    ["a zero-width space", `zero${zwsp}width.stl`, "zero_width.stl", "zero_width.stl"],
    ["a tab", `tab${tab}name.3mf`, "tab_name.3mf", "tab_name.3mf"],
    ["CR and LF", `cr${cr}${lf}lf.3mf`, "cr__lf.3mf", "cr__lf.3mf"],
    ["a next line (U+0085)", `next${nel}line.3mf`, "next_line.3mf", "next_line.3mf"],
    ["a line separator (U+2028)", `line${lsep}sep.3mf`, "line_sep.3mf", "line_sep.3mf"],
    ["a paragraph separator (U+2029)", `para${psep}sep.3mf`, "para_sep.3mf", "para_sep.3mf"],
    ["quotes", 'say "hi".3mf', "say _hi_.3mf", "say%20%22hi%22.3mf"],
    ["a plain name", "Cube A.3mf", "Cube A.3mf", "Cube%20A.3mf"],
  ])("a name with %s", (_label, name, fallback, encoded) => {
    expect(contentDisposition(name)).toBe(
      `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`,
    );
  });
});
