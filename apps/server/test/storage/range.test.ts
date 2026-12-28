// getBlobRange (#357): part of an object, for the description re-conversion,
// which reads a .3mf's MakerWorld text without downloading the whole file.
// Checked against the scripted fake endpoint, so it runs without Docker; the
// failure cases every operation shares are in store-errors.test.ts.
import { afterEach, describe, expect, it } from "vitest";
import type { Config } from "../../src/config.js";
import {
  BlobNotFound,
  createBlobStore,
  objectSize,
  StoreError,
  StoreUnavailable,
} from "../../src/storage/s3.js";
import {
  type Handler,
  s3Error,
  startBlackHole,
  startCutOffS3,
  startFakeS3,
  startHeldBodyS3,
} from "./support/fake-s3.js";

const KEY = "models/0190f5a8-3c2e-7a4b-9c1d-2e3f4a5b6c7d/0190f5a8-3c2f-7d10-a2b3-c4d5e6f70819";

function settings(endpoint: string): Config["s3"] {
  return {
    endpoint,
    region: "us-east-1",
    bucket: "platehouse-test",
    accessKeyId: ["SYNTH", "ACCESS", "ID"].join(""),
    secretAccessKey: ["synthetic", "range", "secret"].join("-"),
    forcePathStyle: true,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function fakeAt(handler: Handler) {
  const fake = await startFakeS3(handler);
  cleanups.push(() => fake.close());
  const store = createBlobStore(settings(fake.endpoint), { maxAttempts: 1 });
  cleanups.push(() => store.destroy());
  return { fake, store };
}

async function text(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** "closed" once the client gave the held body's connection up, "held" if it has not in 2 s. */
function released(held: { closed: Promise<void> }): Promise<unknown> {
  return Promise.race([
    held.closed.then(() => "closed"),
    new Promise((resolve) => setTimeout(() => resolve("held"), 2_000)),
  ]);
}

describe("getBlobRange", () => {
  it("asks for the bytes from start up to, not including, end, and returns them", async () => {
    const { fake, store } = await fakeAt(() => ({
      status: 206,
      headers: { "content-type": "application/octet-stream", "content-range": "bytes 10-14/100" },
      body: "hello",
    }));
    expect(await text(await store.getBlobRange(KEY, 10, 15))).toBe("hello");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.method).toBe("GET");
    expect(fake.requests[0]?.path).toBe(`/platehouse-test/${KEY}`);
    expect(fake.requests[0]?.headers.range).toBe("bytes=10-14");
  });

  it("reports the object's total size from Content-Range", async () => {
    const { store } = await fakeAt(() => ({
      status: 206,
      headers: { "content-type": "application/octet-stream", "content-range": "bytes 10-14/100" },
      body: "hello",
    }));
    expect(objectSize(await store.getBlobRange(KEY, 10, 15))).toBe(100);
  });

  // An answer that is not the range asked for, from a store that ignored the
  // Range, sent a malformed Content-Range, or stopped short although the
  // object goes on: that is about the store.
  it.each([
    ["a 200 with the whole body and no content-range", 200, undefined],
    ["another start", 206, "bytes 0-4/100"],
    ["a total of *", 206, "bytes 10-14/*"],
    ["a non-numeric total", 206, "bytes 10-14/abc"],
    ["an end beyond the one asked for", 206, "bytes 10-99/100"],
    ["a last byte before the first", 206, "bytes 10-5/100"],
    ["a total smaller than the last byte", 206, "bytes 10-14/12"],
    ["a last byte short of the one asked for", 206, "bytes 10-12/100"],
  ])("refuses %s as RangeIgnored", async (_why, status, contentRange) => {
    const { fake, store } = await fakeAt(() => ({
      status,
      headers: {
        "content-type": "application/octet-stream",
        ...(contentRange ? { "content-range": contentRange } : {}),
      },
      body: "hello",
    }));
    const err = await store.getBlobRange(KEY, 10, 15).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("RangeIgnored");
    expect((err as StoreError).operation).toBe("GetObject");
    expect(fake.requests).toHaveLength(1);
  });

  // A well-formed answer from the right start that stops at the object's last
  // byte, short of the end asked for: S3 cuts a range there, so the object is
  // shorter than the caller recorded. That is about the one object.
  it.each([
    ["the object ends inside the range", "bytes 10-11/12"],
    ["the object ends at the range's start", "bytes 10-10/11"],
  ])("refuses an answer where %s as SizeMismatch", async (_why, contentRange) => {
    const { fake, store } = await fakeAt(() => ({
      status: 206,
      headers: { "content-type": "application/octet-stream", "content-range": contentRange },
      body: "he",
    }));
    const err = await store.getBlobRange(KEY, 10, 15).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("SizeMismatch");
    expect((err as StoreError).operation).toBe("GetObject");
    expect(fake.requests).toHaveLength(1);
  });

  // The body of a refused answer is destroyed, so its connection is not held
  // open until the socket times out.
  it.each([
    ["RangeIgnored", 200, {}],
    ["RangeIgnored", 206, { "content-range": "bytes 0-4/100" }],
    ["SizeMismatch", 206, { "content-range": "bytes 10-11/12" }],
  ])("destroys the body of an answer it refuses as %s", async (code, status, headers) => {
    const held = await startHeldBodyS3({ status, headers, total: 4096, sent: 2 });
    cleanups.push(() => held.close());
    const store = createBlobStore(settings(held.endpoint), {
      maxAttempts: 1,
      socketTimeoutMs: 60_000,
    });
    cleanups.push(() => store.destroy());
    const err = await store.getBlobRange(KEY, 10, 15).catch((e: unknown) => e);
    expect((err as StoreError).code).toBe(code);
    expect(await released(held)).toBe("closed");
  });

  it("is BlobNotFound when the key does not exist", async () => {
    const { store } = await fakeAt(() => s3Error(404, "NoSuchKey"));
    await expect(store.getBlobRange(KEY, 0, 10)).rejects.toBeInstanceOf(BlobNotFound);
  });

  it("is a StoreError when the store refuses the range", async () => {
    const { store } = await fakeAt(() => s3Error(416, "InvalidRange"));
    await expect(store.getBlobRange(KEY, 0, 10)).rejects.toBeInstanceOf(StoreError);
  });

  it.each([
    ["a negative start", -1, 10],
    ["an end before the start", 10, 5],
    ["an empty range", 5, 5],
    ["a fraction", 0.5, 10],
  ])("refuses %s before it sends anything", async (_why, start, end) => {
    const { fake, store } = await fakeAt(() => ({ status: 206, body: "" }));
    await expect(store.getBlobRange(KEY, start, end)).rejects.toThrow(RangeError);
    expect(fake.requests).toHaveLength(0);
  });
});

// A read the description re-conversion makes is abandoned when the server
// stops (#381): the caller's signal ends it at once, as an AbortError, never
// as a store error that would read as an outage.
describe("getBlobRange with a signal", () => {
  it("ends a read the store has not answered with an AbortError when the signal aborts", async () => {
    const hole = await startBlackHole();
    cleanups.push(() => hole.close());
    const store = createBlobStore(settings(hole.endpoint), {
      maxAttempts: 1,
      socketTimeoutMs: 60_000,
    });
    cleanups.push(() => store.destroy());
    const controller = new AbortController();
    const started = Date.now();
    const read = store.getBlobRange(KEY, 0, 10, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const err = await read.catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe("AbortError");
    expect(err).not.toBeInstanceOf(StoreError);
    expect(err).not.toBeInstanceOf(StoreUnavailable);
  });

  it("does not send a read whose signal has already aborted", async () => {
    const { fake, store } = await fakeAt(() => ({ status: 206, body: "hello" }));
    const controller = new AbortController();
    controller.abort();
    const err = await store
      .getBlobRange(KEY, 0, 5, { signal: controller.signal })
      .catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(fake.requests).toHaveLength(0);
  });

  it("reads as usual with a signal that does not abort", async () => {
    const { store } = await fakeAt(() => ({
      status: 206,
      headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-4/100" },
      body: "hello",
    }));
    const controller = new AbortController();
    expect(await text(await store.getBlobRange(KEY, 0, 5, { signal: controller.signal }))).toBe(
      "hello",
    );
  });
});

// The Content-Range is only what the store says it sends. The bytes are
// counted as they are read, so a body that is not the length its header gives
// is refused as an answer that is not the range is: it is about the store. A
// connection that drops and a read that is stopped stay what they are.
describe("getBlobRange's body", () => {
  function rangeAnswer(contentRange: string, body: string | Buffer) {
    return fakeAt(() => ({
      status: 206,
      headers: { "content-type": "application/octet-stream", "content-range": contentRange },
      body,
    }));
  }

  it("a range whose connection drops partway is StoreUnavailable, never RangeIgnored", async () => {
    const fake = await startCutOffS3({
      total: 64 * 1024,
      sent: 1024,
      after: "reset",
      status: 206,
      headers: { "content-range": "bytes 0-65535/100000" },
    });
    cleanups.push(() => fake.close());
    const store = createBlobStore(settings(fake.endpoint), { maxAttempts: 1 });
    cleanups.push(() => store.destroy());
    const stream = await store.getBlobRange(KEY, 0, 65536);
    const err = await text(stream).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailable);
  });

  it("an abort partway through the body is an AbortError, and frees the connection", async () => {
    const held = await startHeldBodyS3({
      status: 206,
      headers: { "content-range": "bytes 0-65535/100000" },
      total: 65536,
      sent: 1024,
    });
    cleanups.push(() => held.close());
    const store = createBlobStore(settings(held.endpoint), {
      maxAttempts: 1,
      socketTimeoutMs: 60_000,
    });
    cleanups.push(() => store.destroy());
    const controller = new AbortController();
    const stream = await store.getBlobRange(KEY, 0, 65536, { signal: controller.signal });
    const chunks = stream[Symbol.asyncIterator]();
    expect((await chunks.next()).done).toBe(false);
    controller.abort();
    const err = await chunks.next().catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(err).not.toBeInstanceOf(StoreError);
    expect(await released(held)).toBe("closed");
  });

  it("a body of exactly the range still reads whole, with objectSize", async () => {
    const { store } = await rangeAnswer("bytes 10-14/100", "hello");
    const stream = await store.getBlobRange(KEY, 10, 15);
    expect(objectSize(stream)).toBe(100);
    expect(await text(stream)).toBe("hello");
  });

  it("refuses a body longer than its Content-Range as RangeIgnored while it is read", async () => {
    const { store } = await rangeAnswer("bytes 10-14/100", "hello world");
    const stream = await store.getBlobRange(KEY, 10, 15);
    const err = await text(stream).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("RangeIgnored");
    expect((err as StoreError).operation).toBe("GetObject");
  });

  it("refuses a body shorter than its Content-Range as RangeIgnored", async () => {
    const { store } = await rangeAnswer("bytes 10-14/100", "hel");
    const stream = await store.getBlobRange(KEY, 10, 15);
    const err = await text(stream).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("RangeIgnored");
    expect((err as StoreError).operation).toBe("GetObject");
  });

  it("passes no byte past the range to the reader", async () => {
    const { store } = await rangeAnswer("bytes 0-4/100000", Buffer.alloc(64 * 1024, 0x61));
    const stream = await store.getBlobRange(KEY, 0, 5);
    let got = 0;
    let err: unknown;
    try {
      for await (const chunk of stream) got += (chunk as Buffer).length;
    } catch (e) {
      err = e;
    }
    expect(got).toBeLessThanOrEqual(5);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("RangeIgnored");
  });

  it("a body longer than its range frees the connection once refused", async () => {
    const held = await startHeldBodyS3({
      status: 206,
      headers: { "content-range": "bytes 0-4/100000" },
      total: 65536,
      sent: 1024,
    });
    cleanups.push(() => held.close());
    const store = createBlobStore(settings(held.endpoint), {
      maxAttempts: 1,
      socketTimeoutMs: 60_000,
    });
    cleanups.push(() => store.destroy());
    const stream = await store.getBlobRange(KEY, 0, 5);
    const err = await text(stream).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreError);
    expect((err as StoreError).code).toBe("RangeIgnored");
    expect(await released(held)).toBe("closed");
  });
});
