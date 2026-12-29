// Empty trash deletes for everyone, so it needs a sign-in from the last
// TOKEN_SIGN_IN_WINDOW_MS (auth/fresh.ts), as making an API token does. An
// older session is refused before the database is read or anything is marked.
import fastifyCookie from "@fastify/cookie";
import Fastify from "fastify";
import { describe, expect, test } from "vitest";
import { registerOrganiseApi } from "../../src/app-api/organise.js";
import { SIGN_IN_REQUIRED_MESSAGE, TOKEN_SIGN_IN_WINDOW_MS } from "../../src/auth/fresh.js";
import { installGate } from "../../src/auth/gate.js";
import { SESSION_COOKIE, type Sessions } from "../../src/auth/sessions.js";

const ORIGIN = "https://platehouse.test";
const START = new Date("2026-12-29T12:00:00.000Z");
const COOKIE = "a".repeat(43);

/** The routes behind the gate, with one session signed in age ms ago. The trash and database count their use. */
async function emptyWithSignIn(age: number) {
  const used: string[] = [];
  const server = Fastify({ logger: false });
  const sessions = {
    find: async (cookie: string | undefined) =>
      cookie === COOKIE
        ? {
            id: "A".repeat(43),
            subject: "subject-a",
            displayName: null,
            createdAt: START,
            expiresAt: new Date(START.getTime() + 24 * 60 * 60_000),
            idleExpiresAt: new Date(START.getTime() + 24 * 60 * 60_000),
          }
        : undefined,
  } as unknown as Sessions;
  await server.register(fastifyCookie);
  installGate(server, { sessions, publicOrigin: ORIGIN, absoluteUrl: (p) => `${ORIGIN}${p}` });
  await registerOrganiseApi(server, {
    db: new Proxy(
      {},
      {
        get(_target, name) {
          used.push(`db.${String(name)}`);
          throw new Error("synthetic: the database was reached");
        },
      },
    ) as never,
    trash: {
      requestPurge: async () => {
        used.push("requestPurge");
        return 0;
      },
    } as never,
    boss: {} as never,
    now: () => new Date(START.getTime() + age),
  });
  await server.ready();
  try {
    const res = await server.inject({
      method: "POST",
      url: "/app/api/trash/empty",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      cookies: { [SESSION_COOKIE]: COOKIE },
      payload: JSON.stringify({ cutoff: "2026-12-29T11:59:00.000Z" }),
    });
    return { res, used };
  } finally {
    await server.close();
  }
}

describe("POST /app/api/trash/empty needs a recent sign-in", () => {
  test("a sign-in older than the window is refused, and nothing is read or marked", async () => {
    const { res, used } = await emptyWithSignIn(TOKEN_SIGN_IN_WINDOW_MS + 1);
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toEqual({
      error: "sign_in_required",
      message: SIGN_IN_REQUIRED_MESSAGE,
      code: "sign_in_required",
      signIn: "/auth/login?next=/trash",
    });
    expect(used).toEqual([]);
  });

  test("a sign-in at the edge of the window is let through to the database", async () => {
    const { res, used } = await emptyWithSignIn(TOKEN_SIGN_IN_WINDOW_MS);
    expect(res.statusCode).not.toBe(403);
    expect(used.length).toBeGreaterThan(0);
  });
});
