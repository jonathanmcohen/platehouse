// A whole import into the Platehouse stub: what lands in Platehouse, re-runs
// that make no duplicates, the trash, sizes that must match Manyfold's, the
// report and the exit codes.
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { PRESENT_UNCHECKED } from "../src/report.js";
import {
  ENV,
  FAKE_BEARER,
  MANYFOLD,
  manyfoldCalls,
  PLATEHOUSE,
  seen,
  server,
  setup,
  useServer,
} from "./support/harness.js";
import { library, sha256 } from "./support/library.js";
import { bytesOf, type StubData, type StubFile } from "./support/manyfold-stub.js";

useServer();

const PH_VAR = ["PLATEHOUSE", "TOKEN"].join("_");

const byRef = (s: ReturnType<typeof setup>, id: string) => {
  const found = s.platehouse.byRef(`manyfold:${id}`);
  expect(found).toHaveLength(1);
  const model = found[0];
  if (model === undefined) throw new Error("unreachable");
  return model;
};

const fileNames = (s: ReturnType<typeof setup>, id: string) =>
  s.platehouse
    .filesOf(byRef(s, id).id)
    .map((f) => f.originalName)
    .sort();

const platehouseCalls = () =>
  seen
    .filter((r) => r.url.startsWith(PLATEHOUSE))
    .map((r) => `${r.method} ${new URL(r.url).pathname}`);

/** Code points that would move a terminal's cursor, ring it or reorder text. */
function controlCharacters(text: string): number[] {
  return [...text]
    .map((c) => c.codePointAt(0) ?? 0)
    .filter(
      (cp) =>
        (cp < 0x20 && cp !== 0x0a) ||
        (cp >= 0x7f && cp <= 0x9f) ||
        (cp >= 0x202a && cp <= 0x202e) ||
        (cp >= 0x2066 && cp <= 0x2069),
    );
}

describe("an --apply run", () => {
  it("makes one Platehouse model per Manyfold model, with its details, tags and collections", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(s.platehouse.models.size).toBe(3);
    const m1 = byRef(s, "m1");
    expect(m1).toMatchObject({
      name: "Benchy Stand",
      caption: "A stand for a benchy",
      description: "Print it **flat**.",
      creator: "Maker One",
      license: "CC-BY-4.0",
      externalRef: "manyfold:m1",
    });
    expect([...m1.tags].sort()).toEqual(["boat", "calibration"]);
    expect([...m1.collections].sort()).toEqual(["Calibration", "Gifts"]);
    const m2 = byRef(s, "m2");
    expect(m2).toMatchObject({ creator: null, caption: null, description: null, license: null });
    expect(m2.tags).toEqual([]);
    expect(m2.collections).toEqual(["Calibration"]);
    expect(byRef(s, "m3")).toMatchObject({ creator: "Second Maker", tags: ["filament"] });
  });

  it("uploads every file Platehouse takes, byte for byte", async () => {
    const s = setup(library());
    await s.run(["--apply"]);
    for (const model of library().models) {
      const stored = s.platehouse.filesOf(byRef(s, model.id).id);
      const wanted = model.files.filter((f) => !f.filename.endsWith(".png"));
      expect(stored.map((f) => f.originalName).sort()).toEqual(
        wanted.map((f) => f.filename).sort(),
      );
      for (const f of wanted) {
        const got = stored.find((x) => x.originalName === f.filename);
        expect(got?.size).toBe(f.bytes.length);
        expect(got?.sha256).toBe(sha256(f.bytes));
      }
    }
  });

  it("skips a file type Platehouse does not take, with the reason, and still imports its model", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"]);
    const m2 = r.report?.models.find((m) => m.manyfoldId === "m2");
    expect(m2?.outcome).toBe("imported");
    const photo = m2?.files.find((f) => f.name === "photo.png");
    expect(photo?.status).toBe("skipped");
    expect(photo?.reason).toMatch(/png/);
    expect(s.manyfold.objectRequests.some((x) => x.url.includes("/f4?"))).toBe(false);
    expect(fileNames(s, "m2")).toEqual(["clip.3mf"]);
  });

  it("makes a model that has no files at all", async () => {
    const lib = library();
    lib.models.push({ id: "m4", name: "Empty Model", files: [] });
    const s = setup(lib);
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(byRef(s, "m4").name).toBe("Empty Model");
  });
});

describe("a dry run", () => {
  it("is the default, plans every model and writes nothing to Platehouse", async () => {
    const s = setup(library());
    const r = await s.run([]);
    expect(r.code).toBe(0);
    expect(r.report?.mode).toBe("dry run");
    expect(s.platehouse.models.size).toBe(0);
    expect(s.platehouse.uploads.size).toBe(0);
    expect(platehouseCalls().length).toBeGreaterThan(0);
    expect(platehouseCalls().every((c) => c.startsWith("GET "))).toBe(true);
    expect(r.report?.models.map((m) => [m.manyfoldId, m.outcome, m.newModel])).toEqual([
      ["m1", "imported", true],
      ["m2", "imported", true],
      ["m3", "imported", true],
    ]);
    const rows = r.report?.models.flatMap((m) => m.files) ?? [];
    expect(rows.filter((f) => f.status === "would import")).toHaveLength(4);
  });

  it("downloads nothing", async () => {
    const s = setup(library());
    await s.run([]);
    expect(s.manyfold.objectRequests).toHaveLength(0);
  });
});

describe("Manyfold is only read", () => {
  it("gets nothing but GET requests and one token POST per run, over an import and a re-run", async () => {
    const s = setup(library());
    await s.run(["--apply"]);
    await s.run(["--apply"]);
    const calls = manyfoldCalls();
    expect(calls.length).toBeGreaterThan(2);
    const notGet = calls.filter((c) => !c.startsWith("GET "));
    expect(notGet).toEqual(["POST /oauth/token", "POST /oauth/token"]);
    expect(s.manyfold.writes).toEqual([]);
  });
});

describe("re-running", () => {
  it("plans zero new models after a full run", async () => {
    const s = setup(library());
    expect((await s.run(["--apply"])).code).toBe(0);
    const again = await s.run([]);
    expect(again.code).toBe(0);
    const models = again.report?.models ?? [];
    expect(models).toHaveLength(3);
    expect(models.filter((m) => m.newModel)).toHaveLength(0);
    const planned = models.flatMap((m) => m.files).filter((f) => f.status === "would import");
    expect(planned).toHaveLength(0);
    expect(models.every((m) => m.outcome === "skipped")).toBe(true);
    expect(models[0]?.reason).toMatch(/already in Platehouse/);
  });

  it("marks each file already in Platehouse as matched by size, not content-checked", async () => {
    const s = setup(library());
    expect((await s.run(["--apply"])).code).toBe(0);
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const present = (again.report?.models ?? [])
      .flatMap((m) => m.files)
      .filter((f) => f.status === "already in Platehouse");
    expect(present).toHaveLength(4);
    for (const f of present) expect(f.reason).toBe(PRESENT_UNCHECKED);
    const out = again.stdout.join("\n");
    expect(out).toContain(`already in Platehouse - ${PRESENT_UNCHECKED}`);
    expect(out).toMatch(/matched by name and size only; their SHA-256 is not checked again/);
  });

  it("with --apply again creates no duplicate model or file", async () => {
    const s = setup(library());
    await s.run(["--apply"]);
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    expect(s.platehouse.models.size).toBe(3);
    expect(s.platehouse.files.size).toBe(4);
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/uploads")).toHaveLength(4);
  });

  it("after an interrupted run imports only what is missing and creates no duplicates", async () => {
    const s = setup(library());
    // The first run loses Platehouse after two files have gone up.
    let uploads = 0;
    server.use(
      http.post(`${PLATEHOUSE}/api/v1/uploads`, () => {
        uploads += 1;
        return uploads > 2 ? HttpResponse.error() : undefined;
      }),
    );
    const first = await s.run(["--apply"]);
    expect(first.code).toBe(1);
    expect(s.platehouse.files.size).toBe(2);

    server.resetHandlers(...s.manyfold.handlers, ...s.platehouse.handlers);
    seen.length = 0;
    const second = await s.run(["--apply"]);
    expect(second.code).toBe(0);
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/uploads")).toHaveLength(2);
    expect(s.platehouse.models.size).toBe(3);
    expect(s.platehouse.files.size).toBe(4);
    expect(fileNames(s, "m1")).toEqual(["benchy.3mf", "stand.stl"]);
    expect(fileNames(s, "m2")).toEqual(["clip.3mf"]);
    expect(fileNames(s, "m3")).toEqual(["air-dry.3mf"]);
  });

  it("finishes a model whose answer to the create was lost, in the same run", async () => {
    const s = setup(library());
    // Platehouse makes the model, but the answer never arrives.
    server.use(
      http.post(
        `${PLATEHOUSE}/api/v1/models`,
        async ({ request }) => {
          s.platehouse.createModel((await request.json()) as Record<string, unknown>);
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(s.platehouse.models.size).toBe(3);
    expect(fileNames(s, "m1")).toEqual(["benchy.3mf", "stand.stl"]);
  });

  it("treats a live model a run beside it made as existing, and uploads only the files it lacks", async () => {
    const lib = library();
    const s = setup(lib);
    const benchy = lib.models[0]?.files[0];
    if (benchy === undefined) throw new Error("unreachable");
    // Another run makes m1 and uploads benchy.3mf just before this run's
    // create, so Platehouse answers this run's POST with 409, not trashed.
    server.use(
      http.post(
        `${PLATEHOUSE}/api/v1/models`,
        async ({ request }) => {
          const body = (await request.clone().json()) as Record<string, unknown>;
          if (body.externalRef !== "manyfold:m1") return undefined;
          s.platehouse.createModel(body);
          const model = byRef(s, "m1");
          s.platehouse.files.set("other-run-file", {
            id: "other-run-file",
            modelId: model.id,
            name: "benchy.3mf",
            originalName: "benchy.3mf",
            kind: "3mf",
            size: benchy.bytes.length,
            sha256: sha256(benchy.bytes),
            createdAt: model.createdAt,
            updatedAt: model.createdAt,
          });
          return undefined;
        },
        { once: true },
      ),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(fileNames(s, "m1")).toEqual(["benchy.3mf", "stand.stl"]);
    const m1 = r.report?.models.find((m) => m.manyfoldId === "m1");
    expect(m1?.newModel).toBe(false);
    expect(m1?.files.map((f) => [f.name, f.status])).toEqual([
      ["benchy.3mf", "already in Platehouse"],
      ["stand.stl", "imported"],
    ]);
    // Three uploads in all: stand.stl for m1, and one file each for m2 and m3.
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/uploads")).toHaveLength(3);
  });

  it("skips a model the user trashed in Platehouse, with the reason, and makes no new copy", async () => {
    const s = setup(library());
    await s.run(["--apply"]);
    s.platehouse.trash(byRef(s, "m1").id);
    seen.length = 0;
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const m1 = again.report?.models.find((m) => m.manyfoldId === "m1");
    expect(m1?.outcome).toBe("skipped");
    expect(m1?.reason).toMatch(/trash/);
    expect(s.platehouse.byRef("manyfold:m1")).toHaveLength(1);
    expect(s.platehouse.files.size).toBe(4);
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/uploads")).toHaveLength(0);
    expect(again.stdout.join("\n")).toMatch(/Benchy Stand.*trash/);
  });

  it("adds a tag or collection Manyfold gained since, and uploads nothing again", async () => {
    const lib = library();
    const s = setup(lib);
    await s.run(["--apply"]);
    const m3 = lib.models[2];
    if (m3 === undefined) throw new Error("unreachable");
    m3.keywords = ["filament", "storage"];
    m3.collectionIds = ["col2"];
    seen.length = 0;
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const stored = byRef(s, "m3");
    expect([...stored.tags].sort()).toEqual(["filament", "storage"]);
    expect(stored.collections).toEqual(["Gifts"]);
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/uploads")).toHaveLength(0);
  });
});

describe("tags and collections on a re-run", () => {
  it("are compared trimmed, as Platehouse stores them, so a padded label is not sent again", async () => {
    const lib = library();
    const m3 = lib.models[2];
    const gifts = lib.collections[1];
    if (m3 === undefined || gifts === undefined) throw new Error("unreachable");
    m3.keywords = ["filament ", " storage"];
    m3.collectionIds = ["col2"];
    gifts.name = "Gifts ";
    const s = setup(lib);
    const first = await s.run(["--apply"]);
    expect(first.code).toBe(0);
    expect([...byRef(s, "m3").tags].sort()).toEqual(["filament", "storage"]);
    expect(byRef(s, "m3").collections).toEqual(["Gifts"]);
    seen.length = 0;
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const m3Again = again.report?.models.find((m) => m.manyfoldId === "m3");
    expect(m3Again?.outcome).toBe("skipped");
    expect(m3Again?.reason).toBe("already in Platehouse, nothing missing");
    expect(platehouseCalls().filter((c) => c.startsWith("PUT "))).toEqual([]);
  });

  it("leave out a . or .. label an existing model lacks, and send no PUT to another route", async () => {
    const lib = library();
    const s = setup(lib);
    await s.run(["--apply"]);
    const m3 = lib.models[2];
    if (m3 === undefined) throw new Error("unreachable");
    m3.keywords = ["filament", "..", "."];
    seen.length = 0;
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const m3Again = again.report?.models.find((m) => m.manyfoldId === "m3");
    expect(m3Again?.outcome).toBe("skipped");
    expect(m3Again?.leftOut).toEqual([
      'tag .. left out: a URL path cannot carry "." or ".." as a name',
      'tag . left out: a URL path cannot carry "." or ".." as a name',
    ]);
    expect(platehouseCalls().filter((c) => c.startsWith("PUT "))).toEqual([]);
  });
});

describe("sizes", () => {
  it("a download whose size is not contentSize is reported and not counted imported", async () => {
    const lib = library();
    const stand = lib.models[0]?.files[1];
    if (stand === undefined) throw new Error("unreachable");
    stand.contentSize = 1300;
    const s = setup(lib);
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    const m1 = r.report?.models.find((m) => m.manyfoldId === "m1");
    expect(m1?.outcome).toBe("failed");
    const row = m1?.files.find((f) => f.name === "stand.stl");
    expect(row).toMatchObject({ status: "failed", manyfoldSize: 1300, storedSize: null });
    expect(row?.reason).toMatch(/1200/);
    expect(fileNames(s, "m1")).toEqual(["benchy.3mf"]);
    expect(r.stdout.join("\n")).toMatch(/size mismatch/i);
  });

  it("a stored size that is not contentSize is reported and not counted imported", async () => {
    const s = setup(library(), {
      platehouse: {
        mangle: (name, bytes) =>
          name === "clip.3mf" ? bytes.subarray(0, bytes.length - 1) : bytes,
      },
    });
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    const m2 = r.report?.models.find((m) => m.manyfoldId === "m2");
    expect(m2?.outcome).toBe("failed");
    const clip = m2?.files.find((f) => f.name === "clip.3mf");
    expect(clip).toMatchObject({ status: "failed", manyfoldSize: 800, storedSize: 799 });
    expect(clip?.reason).toMatch(/^size mismatch: Platehouse stored 799 bytes/);
    expect(r.stdout.join("\n")).toMatch(/size mismatches 1/);
  });

  it("stored bytes of the right size whose SHA-256 differs are reported and not counted imported", async () => {
    const s = setup(library(), {
      platehouse: {
        mangle: (name, bytes) => {
          if (name !== "clip.3mf") return bytes;
          const changed = Buffer.from(bytes);
          changed[0] = (changed[0] ?? 0) ^ 0xff;
          return changed;
        },
      },
    });
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    const clip = r.report?.models
      .find((m) => m.manyfoldId === "m2")
      ?.files.find((f) => f.name === "clip.3mf");
    expect(clip).toMatchObject({ status: "failed", manyfoldSize: 800, storedSize: 800 });
    expect(clip?.reason).toMatch(/SHA-256/);
  });
});

describe("the report", () => {
  it("has one size row per file: Manyfold contentSize, stored size and SHA-256 prefix", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"]);
    const models = r.report?.models ?? [];
    expect(models.map((m) => m.files.length)).toEqual([2, 2, 1]);
    const benchy = library().models[0]?.files[0];
    if (benchy === undefined) throw new Error("unreachable");
    expect(models[0]?.files[0]).toMatchObject({
      name: "benchy.3mf",
      manyfoldSize: 3000,
      storedSize: 3000,
      sha256: sha256(benchy.bytes),
      status: "imported",
    });
    const line = r.stdout.find((l) => l.includes("benchy.3mf"));
    expect(line).toContain("3000");
    expect(line).toContain(sha256(benchy.bytes).slice(0, 12));
  });

  it("ends with models found, imported, skipped and failed", async () => {
    const s = setup(library());
    const first = await s.run(["--apply"]);
    expect(first.stdout.join("\n")).toMatch(/found 3, imported 3, skipped 0, failed 0/);
    const again = await s.run(["--apply"]);
    expect(again.stdout.join("\n")).toMatch(/found 3, imported 0, skipped 3, failed 0/);
  });

  it("a run stopped by the token lists the files it uploaded for that model", async () => {
    const files = ["q1", "q2", "q3", "q4"].map((id) => ({
      id,
      filename: `${id}.3mf`,
      bytes: bytesOf(id, 500),
    }));
    const data: StubData = {
      creators: [],
      collections: [],
      // A tag over the label limit, so the model's line has a left-out note.
      models: [{ id: "s1", name: "Stopped Model", files, keywords: ["k".repeat(101)] }],
    };
    // The clock jumps once the model's own record has been asked for, so a 401
    // is old enough to renew the token.
    const jumped = () =>
      Date.now() + (seen.some((x) => /\/models\/[^/?]+$/.test(x.url)) ? 120_000 : 0);
    const s = setup(data, { now: jumped });
    let asked = 0;
    server.use(
      http.post(`${MANYFOLD}/oauth/token`, () => {
        asked++;
        if (asked > 1) return new HttpResponse(null, { status: 503 });
        return HttpResponse.json({
          access_token: s.manyfold.accessToken,
          expires_in: 7200,
          scope: "read",
        });
      }),
      // Only the second, third and fourth file's download answers 401. The
      // handler leaves everything else to the stub.
      http.get(`${MANYFOLD}/models/s1/model_files/:name`, ({ params }) =>
        ["q2.3mf", "q3.3mf", "q4.3mf"].includes(String(params.name))
          ? new HttpResponse(null, { status: 401 })
          : undefined,
      ),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    expect(r.stdout.filter((l) => l.startsWith("stopped:"))).toHaveLength(1);
    const model = r.report?.models[0];
    expect(model?.newModel).toBe(true);
    expect(model?.outcome).toBe("failed");
    expect(model?.files.map((f) => f.status)).toEqual(["imported", "failed", "failed", "skipped"]);
    expect(model?.files[0]).toMatchObject({
      storedSize: 500,
      sha256: sha256(bytesOf("q1", 500)),
    });
    expect(model?.files[2]?.reason).toContain("the Manyfold token could not be renewed");
    expect(model?.files[3]?.reason).toBe("the run stopped before this file");
    // The stop comes first, and the notes the model's line already had stay.
    expect(model?.reason).toMatch(/^the Manyfold token could not be renewed/);
    expect(model?.reason).toContain("left out");
    expect(asked).toBe(3);
  });
});

describe("--model", () => {
  it("imports that one model only", async () => {
    const s = setup(library());
    const r = await s.run(["--apply", "--model", "m2"]);
    expect(r.code).toBe(0);
    expect(r.report?.found).toBe(1);
    expect([...s.platehouse.models.values()].map((m) => m.externalRef)).toEqual(["manyfold:m2"]);
    expect(manyfoldCalls()).not.toContain("GET /models");
  });

  it("reports an id Manyfold does not know as a failed model", async () => {
    const s = setup(library());
    const r = await s.run(["--apply", "--model", "nope"]);
    expect(r.code).toBe(1);
    expect(r.report?.models[0]?.outcome).toBe("failed");
  });
});

describe("exit code 2: the run could not start", () => {
  it("when a credential is missing, naming it and sending nothing", async () => {
    const s = setup(library());
    const env: Record<string, string | undefined> = { ...ENV };
    delete env.MANYFOLD_CLIENT_ID;
    const r = await s.run(["--apply"], env);
    expect(r.code).toBe(2);
    expect(r.stderr.join("\n")).toContain("MANYFOLD_CLIENT_ID");
    expect(seen).toHaveLength(0);
  });

  it("when a credential is set to only a space, naming it in a readable line", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"], { ...ENV, MANYFOLD_CLIENT_ID: " " });
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe("MANYFOLD_CLIENT_ID not set; set it in the environment.");
    expect(seen).toHaveLength(0);
  });

  it("names every missing credential in one line", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"], { ...ENV, MANYFOLD_CLIENT_ID: "", PLATEHOUSE_TOKEN: "" });
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe(
      "MANYFOLD_CLIENT_ID, PLATEHOUSE_TOKEN not set; set them in the environment.",
    );
  });

  it("on an unknown flag", async () => {
    const s = setup(library());
    const r = await s.run(["--force"]);
    expect(r.code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it("on a --model value that is not a Manyfold id", async () => {
    const s = setup(library());
    const r = await s.run(["--model", "../creators"]);
    expect(r.code).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it("when Manyfold refuses the token", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"], { ...ENV, MANYFOLD_CLIENT_ID: "someone-else" });
    expect(r.code).toBe(2);
    expect(r.stderr.join("\n")).toMatch(/token/);
    expect(s.platehouse.models.size).toBe(0);
  });

  it("when Platehouse refuses its token, before anything is read from Manyfold", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"], { ...ENV, [PH_VAR]: "not-the-real-one" });
    expect(r.code).toBe(2);
    expect(r.stderr.join("\n")).toMatch(/Platehouse/);
    expect(s.platehouse.models.size).toBe(0);
    // Not even the token request: Manyfold allows only 10 per 3 minutes.
    expect(manyfoldCalls()).toEqual([]);
  });

  it("when Manyfold's model list cannot be read", async () => {
    const s = setup(library());
    server.use(http.get(`${MANYFOLD}/models`, () => new HttpResponse(null, { status: 500 })));
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(2);
    expect(s.platehouse.models.size).toBe(0);
  });
});

describe("file names (issue #226)", () => {
  // One model whose files are given; the bytes are generated.
  const oneModel = (files: StubFile[]): StubData => ({
    creators: [],
    collections: [],
    models: [{ id: "m9", name: "Wall Mount", files }],
  });
  const file = (over: Partial<StubFile> & { id: string; filename: string }): StubFile => ({
    bytes: bytesOf(over.id, 700),
    ...over,
  });
  const rowsOf = (r: { report: { models: Array<{ files: unknown[] }> } | null }) =>
    r.report?.models[0]?.files;

  it("takes contentUrl's name when filename is missing", async () => {
    const s = setup(
      oneModel([
        file({ id: "f9", filename: "mount.3mf", sentFilename: null, contentUrlName: "mount.3mf" }),
      ]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(rowsOf(r)).toEqual([expect.objectContaining({ name: "mount.3mf", status: "imported" })]);
    expect(fileNames(s, "m9")).toEqual(["mount.3mf"]);
  });

  it("takes contentUrl's last part in the document's <id>.<extension> form when filename is missing", async () => {
    const s = setup(oneModel([file({ id: "f9", filename: "mount.stl", sentFilename: null })]));
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(fileNames(s, "m9")).toEqual(["f9.stl"]);
  });

  it("takes contentUrl's name when filename has no extension", async () => {
    const s = setup(
      oneModel([
        file({
          id: "f9",
          filename: "Wall Mount.3mf",
          sentFilename: "Wall Mount",
          contentUrlName: "Wall Mount.3mf",
        }),
      ]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(fileNames(s, "m9")).toEqual(["Wall Mount.3mf"]);
  });

  it("does not read a dot inside a display-style name as an extension", async () => {
    // A display name with a dot in it, such as "Bracket 2.5 mm", must not be
    // read as having the extension ".5 mm" and skipped as a type Platehouse
    // does not take.
    const name = "Bracket 2.5 mm Wide";
    const s = setup(
      oneModel([
        file({
          id: "f9",
          filename: `${name}.3mf`,
          sentFilename: name,
          contentUrlName: `${name}.3mf`,
        }),
      ]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(fileNames(s, "m9")).toEqual([`${name}.3mf`]);
  });

  it("prefers filename when it has an extension Platehouse takes", async () => {
    const s = setup(
      oneModel([file({ id: "f9", filename: "mount.3mf", contentUrlName: "other-name.stl" })]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(fileNames(s, "m9")).toEqual(["mount.3mf"]);
  });

  it("fails the file with the reason when neither has an extension, and never downloads it", async () => {
    const s = setup(
      oneModel([
        file({ id: "f8", filename: "keep.3mf" }),
        file({ id: "f9", filename: "mount.3mf", sentFilename: null, contentUrlName: "f9-content" }),
      ]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    const model = r.report?.models[0];
    expect(model?.outcome).toBe("failed");
    expect(model?.reason).toBe("1 of 2 files failed");
    const failed = model?.files.find((f) => f.status === "failed");
    expect(failed).toEqual(
      expect.objectContaining({
        name: "mount",
        reason:
          "no file name with an extension: Manyfold sends no filename, and the last part of " +
          'its contentUrl, "f9-content", has none; its file type cannot be told, so it is not imported',
      }),
    );
    expect(s.manyfold.objectRequests.some((x) => x.url.includes("/f9?"))).toBe(false);
    // The other file of the model still goes.
    expect(fileNames(s, "m9")).toEqual(["keep.3mf"]);
    expect(r.stdout.join("\n")).toMatch(/failed 1/);
  });

  it("fails the file, not a skip, in a dry run too, naming a filename that has no extension", async () => {
    const s = setup(
      oneModel([
        file({
          id: "f9",
          filename: "Wall Mount.3mf",
          sentFilename: "Wall Mount",
          contentUrlName: "f9-content",
        }),
      ]),
    );
    const r = await s.run([]);
    expect(r.code).toBe(1);
    expect(rowsOf(r)).toEqual([
      expect.objectContaining({
        name: "Wall Mount",
        status: "failed",
        reason:
          'no file name with an extension: the filename "Wall Mount" has none, and the last ' +
          'part of its contentUrl, "f9-content", has none; its file type cannot be told, so it is not imported',
      }),
    ]);
  });

  it("still skips a file of a type Platehouse does not take, named by contentUrl", async () => {
    const s = setup(
      oneModel([
        file({
          id: "f9",
          filename: "notes.pdf",
          sentFilename: null,
          contentUrlName: "notes.pdf",
          encodingFormat: "application/pdf",
        }),
      ]),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(rowsOf(r)).toEqual([
      expect.objectContaining({
        name: "notes.pdf",
        status: "skipped",
        reason: "Platehouse does not take .pdf files",
      }),
    ]);
  });
});

describe("the Manyfold and Platehouse addresses", () => {
  // Neither has a default, so the command never points at any one network.
  const without = (...keys: string[]) => {
    const env: Record<string, string | undefined> = { ...ENV };
    for (const key of keys) delete env[key];
    return env;
  };

  it("are refused when neither a flag nor the variable gives Manyfold's, naming both", async () => {
    const s = setup(library());
    const r = await s.run(["--apply"], without("MANYFOLD_BASE"));
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe(
      "no Manyfold address: give --manyfold <https address> or set MANYFOLD_BASE",
    );
    expect(seen).toHaveLength(0);
  });

  it("are refused when neither a flag nor the variable gives Platehouse's, naming both", async () => {
    const s = setup(library());
    const r = await s.run([], without("PLATEHOUSE_BASE"));
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe(
      "no Platehouse address: give --platehouse <https address> or set PLATEHOUSE_BASE",
    );
    expect(seen).toHaveLength(0);
  });

  it("name every missing address at once", async () => {
    const s = setup(library());
    const r = await s.run([], without("MANYFOLD_BASE", "PLATEHOUSE_BASE"));
    expect(r.code).toBe(2);
    expect(r.stderr.slice(0, 2)).toEqual([
      "no Manyfold address: give --manyfold <https address> or set MANYFOLD_BASE",
      "no Platehouse address: give --platehouse <https address> or set PLATEHOUSE_BASE",
    ]);
    expect(seen).toHaveLength(0);
  });

  it("an empty or blank variable counts as not set", async () => {
    const s = setup(library());
    const r = await s.run([], { ...ENV, MANYFOLD_BASE: "", PLATEHOUSE_BASE: " " });
    expect(r.code).toBe(2);
    expect(r.stderr.slice(0, 2)).toEqual([
      "no Manyfold address: give --manyfold <https address> or set MANYFOLD_BASE",
      "no Platehouse address: give --platehouse <https address> or set PLATEHOUSE_BASE",
    ]);
    expect(seen).toHaveLength(0);
  });

  it("can come from the flags alone", async () => {
    const s = setup(library());
    const argv = ["--apply", "--manyfold", MANYFOLD, "--platehouse", PLATEHOUSE];
    const r = await s.run(argv, without("MANYFOLD_BASE", "PLATEHOUSE_BASE"));
    expect(r.code).toBe(0);
    expect(r.stdout[0]).toMatch(/ platehouse-import apply: /);
    expect(r.stdout[0]?.endsWith(`${MANYFOLD} -> ${PLATEHOUSE}`)).toBe(true);
    expect(s.platehouse.models.size).toBe(3);
  });

  it("take the flag over the variable", async () => {
    const s = setup(library());
    // Requests to these hosts would be unhandled and fail the test.
    const env = {
      ...ENV,
      MANYFOLD_BASE: "https://manyfold-wrong.example.test",
      PLATEHOUSE_BASE: "https://platehouse-wrong.example.test",
    };
    const r = await s.run(["--manyfold", MANYFOLD, "--platehouse", PLATEHOUSE], env);
    expect(r.code).toBe(0);
    expect(r.report?.found).toBe(3);
  });

  it("drop a trailing slash", async () => {
    const s = setup(library());
    const r = await s.run(["--manyfold", `${MANYFOLD}/`, "--platehouse", `${PLATEHOUSE}/`]);
    expect(r.code).toBe(0);
    expect(r.stdout[0]?.endsWith(`${MANYFOLD} -> ${PLATEHOUSE}`)).toBe(true);
  });

  it.each([
    ["http://manyfold.example.test", "plain http"],
    ["manyfold.example.test", "no scheme"],
    ["https://manyfold.example.test/manyfold", "a path"],
    ["https://manyfold.example.test/?x=1", "a query"],
    ["https://manyfold.example.test/#top", "a fragment"],
    [["https://someone:", "pw-7f3a", "@manyfold.example.test"].join(""), "credentials"],
  ])("refuse %s (%s) from the flag, without echoing it", async (value) => {
    const s = setup(library());
    const r = await s.run(["--manyfold", value]);
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe(
      "--manyfold must be an https address with no path, query, fragment or credentials",
    );
    expect(r.output).not.toContain(value);
    expect(seen).toHaveLength(0);
  });

  it("refuse a bad variable, naming the variable", async () => {
    const s = setup(library());
    const r = await s.run([], { ...ENV, PLATEHOUSE_BASE: "http://platehouse.example.test" });
    expect(r.code).toBe(2);
    expect(r.stderr[0]).toBe(
      "PLATEHOUSE_BASE must be an https address with no path, query, fragment or credentials",
    );
    expect(seen).toHaveLength(0);
  });
});

describe("text from Manyfold", () => {
  it("is printed without control or bidi characters", async () => {
    const lib = library();
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    m1.name = `Evil\u001b[2J\u0007 Name${String.fromCodePoint(0x202e)}`;
    const s = setup(lib);
    const r = await s.run([]);
    expect(r.code).toBe(0);
    expect(r.output).toContain("Evil[2J Name");
    expect(controlCharacters(r.output)).toEqual([]);
  });

  it("or from a server's error body is printed without control characters too", async () => {
    const s = setup(library());
    server.use(
      http.get(
        `${PLATEHOUSE}/api/v1/models`,
        () => new HttpResponse("broken\u001b[2J\u0007 proxy", { status: 502 }),
      ),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(2);
    expect(r.stderr.join("\n")).toContain("broken[2J proxy");
    expect(controlCharacters(r.output)).toEqual([]);
  });

  it("or from an error body quoted in a retry line is printed without control characters", async () => {
    const s = setup(library());
    server.use(
      http.patch(
        `${PLATEHOUSE}/api/v1/uploads/:id`,
        () => new HttpResponse("busy\u001b[2J\u0007 now", { status: 503 }),
        { once: true },
      ),
    );
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect(r.stdout.join("\n")).toContain("busy[2J now");
    expect(controlCharacters(r.output)).toEqual([]);
  });
});

// POST /api/v1/models and the tag and collection PUTs refuse a value over the
// server's limits (apps/server/src/api/v1.ts NEW_MODEL and LABEL) with 400,
// and the PUTs a label over the router's maxParamLength with 414.
describe("Platehouse's limits", () => {
  const auth = { Authorization: `Bearer ${FAKE_BEARER}` };

  it("are enforced by the Platehouse stub as the server enforces them", async () => {
    const s = setup(library());
    const post = (body: Record<string, unknown>) =>
      fetch(`${PLATEHOUSE}/api/v1/models`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "ok", externalRef: "manyfold:x", ...body }),
      });
    const refused = [
      { name: "n".repeat(501) },
      { caption: "c".repeat(2001) },
      { description: "d".repeat(200_001) },
      { creator: "m".repeat(301) },
      { creator: " " },
      { license: "l".repeat(201) },
      { license: "" },
      { externalRef: "e".repeat(301) },
      { tags: ["t".repeat(101)] },
      { tags: [" "] },
      { collections: Array.from({ length: 101 }, (_, i) => `c${i}`) },
    ];
    for (const body of refused) expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    expect(s.platehouse.models.size).toBe(0);
    const made = await post({ tags: ["\u{1F6A2}".repeat(100)], caption: "c".repeat(2000) });
    expect(made.status).toBe(201);
    const id = byRef(s, "x").id;
    const put = (path: string) =>
      fetch(`${PLATEHOUSE}/api/v1${path}`, { method: "PUT", headers: auth });
    // A label in the path is measured by the router before LABEL is checked:
    // past 100 is the router's 414; a blank one within it is LABEL's 400.
    expect((await put(`/models/${id}/tags/${"t".repeat(101)}`)).status).toBe(414);
    expect((await put(`/collections/${"g".repeat(101)}/models/${id}`)).status).toBe(414);
    expect((await put(`/models/${id}/tags/%20`)).status).toBe(400);
    expect((await put(`/collections/%20/models/${id}`)).status).toBe(400);
    expect((await put(`/models/${id}/tags/${"t".repeat(100)}`)).status).toBe(204);
    // The router counts a decoded path parameter in UTF-16 units, not code points.
    const wide = encodeURIComponent("\u{1F6A2}".repeat(51));
    expect((await put(`/models/${id}/tags/${wide}`)).status).toBe(414);
    expect((await put(`/collections/${wide}/models/${id}`)).status).toBe(414);
    const fits = encodeURIComponent("\u{1F6A2}".repeat(50));
    expect((await put(`/models/${id}/tags/${fits}`)).status).toBe(204);
  });

  it("--apply gives a new model all of its 101 or more tags, and a second --apply skips it", async () => {
    const lib = library();
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    const many = Array.from({ length: 103 }, (_, i) => `k${i}`);
    m1.keywords = many;
    const s = setup(lib);
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    expect([...byRef(s, "m1").tags].sort()).toEqual([...many].sort());
    const first = r.report?.models.find((m) => m.manyfoldId === "m1");
    expect(first?.outcome).toBe("imported");
    expect(first?.leftOut).toBeUndefined();
    expect(r.stdout.join("\n")).not.toMatch(/values left out/);
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    const second = again.report?.models.find((m) => m.manyfoldId === "m1");
    expect(second).toMatchObject({
      outcome: "skipped",
      reason: "already in Platehouse, nothing missing",
    });
  });

  it("adds the tags past the first 100 to a model read back after a lost create answer", async () => {
    const lib = library();
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    const many = Array.from({ length: 101 }, (_, i) => `k${i}`);
    m1.keywords = many;
    const s = setup(lib);
    server.use(
      http.post(
        `${PLATEHOUSE}/api/v1/models`,
        async ({ request }) => {
          s.platehouse.createModel((await request.json()) as Record<string, unknown>);
          return HttpResponse.error();
        },
        { once: true },
      ),
    );
    expect((await s.run(["--apply"])).code).toBe(0);
    expect([...byRef(s, "m1").tags].sort()).toEqual([...many].sort());
    const again = await s.run(["--apply"]);
    const second = again.report?.models.find((m) => m.manyfoldId === "m1");
    expect(second?.outcome).toBe("skipped");
  });

  it("a re-run leaves out a tag too long for a URL path, rather than failing the model on a 414", async () => {
    const lib = library();
    const s = setup(lib);
    expect((await s.run(["--apply"])).code).toBe(0);
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    const wide = "\u{1F6A2}".repeat(51); // 51 code points, 102 UTF-16 units
    m1.keywords = ["boat", "calibration", "dock", wide];
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    expect([...byRef(s, "m1").tags].sort()).toEqual(["boat", "calibration", "dock"]);
    const result = again.report?.models.find((m) => m.manyfoldId === "m1");
    expect(result?.outcome).toBe("imported");
    expect(result?.reason).toMatch(/left out: 102 UTF-16 units in a URL path/);
    expect(
      platehouseCalls().filter((c) => c.startsWith("PUT") && c.includes("%F0%9F%9A%A2")),
    ).toEqual([]);
  });

  it("--apply makes a model without the values over them, keeps the rest and says what it left out", async () => {
    const lib = library();
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    m1.caption = "c".repeat(2001);
    m1.keywords = ["boat", "k".repeat(101)];
    const s = setup(lib);
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(0);
    const made = byRef(s, "m1");
    expect(made).toMatchObject({ caption: null, description: "Print it **flat**." });
    expect(made.tags).toEqual(["boat"]);
    expect(fileNames(s, "m1")).toEqual(["benchy.3mf", "stand.stl"]);
    const result = r.report?.models.find((m) => m.manyfoldId === "m1");
    expect(result?.outcome).toBe("imported");
    expect(result?.reason).toMatch(/caption left out: 2001 characters/);
    expect(result?.reason).toMatch(/tag k{40}\.\.\. left out: 101 characters/);
    expect(r.stdout.join("\n")).toMatch(/values left out 2/);
  });

  it("a re-run adds no tag over the limit to an existing model, and says so", async () => {
    const lib = library();
    const s = setup(lib);
    expect((await s.run(["--apply"])).code).toBe(0);
    const m1 = lib.models[0];
    if (m1 === undefined) throw new Error("unreachable");
    m1.keywords = ["boat", "calibration", "dock", "k".repeat(101)];
    const again = await s.run(["--apply"]);
    expect(again.code).toBe(0);
    expect([...byRef(s, "m1").tags].sort()).toEqual(["boat", "calibration", "dock"]);
    const result = again.report?.models.find((m) => m.manyfoldId === "m1");
    expect(result?.reason).toMatch(/tag k{40}\.\.\. left out/);
  });

  it("fails a model whose name is over 500 characters in a dry run and under --apply, and makes the rest", async () => {
    const lib = library();
    const m3 = lib.models[2];
    if (m3 === undefined) throw new Error("unreachable");
    m3.name = "n".repeat(501);
    const s = setup(lib);
    const dry = await s.run([]);
    expect(dry.code).toBe(1);
    const planned = dry.report?.models.find((m) => m.manyfoldId === "m3");
    expect(planned?.outcome).toBe("failed");
    expect(planned?.reason).toMatch(/name is 501 characters; Platehouse takes at most 500/);
    const r = await s.run(["--apply"]);
    expect(r.code).toBe(1);
    expect(s.platehouse.byRef("manyfold:m3")).toHaveLength(0);
    expect(s.platehouse.models.size).toBe(2);
    expect(platehouseCalls().filter((c) => c === "POST /api/v1/models")).toHaveLength(2);
  });
});
