// The web app's calls to its own JSON API under /app/api, shared by the settings, trash and organising pages. Plain fetch: the
// browser sends the session cookie and, on every POST, PUT, PATCH and
// DELETE, the Origin header the server's gate checks, so nothing here adds
// a credential. An answer that is not a success becomes an AppApiError
// carrying one plain sentence for the page to show; no server detail is
// shown beyond the message the server wrote for the page. A .tsx module
// like the pages that use it: useAppApi is a React hook.

import { useCallback, useEffect, useRef, useState } from "react";
import { ENGLISH_I18N, type I18n, type MessageKey, useI18n } from "../i18n/I18n";
import { serverTextWith } from "../i18n/serverText";

/** Builds the sentences in a language; English when left out. */
type Words = Pick<I18n, "t" | "locale">;

export class AppApiError extends Error {
  readonly status: number;
  /** The answer's JSON body, or null; a page reads a route's own fields from it. */
  readonly body: unknown;

  /**
   * Whether message is appApi's own sentence for status and body, which
   * errorText says again in the shown language; false for an error a page
   * built with its own, already translated, words.
   */
  readonly fromServer: boolean;

  constructor(status: number, message: string, body: unknown = null, fromServer = false) {
    super(message);
    this.name = "AppApiError";
    this.status = status;
    this.body = body;
    this.fromServer = fromServer;
  }
}

/**
 * The login that comes back to Settings, for a fresh sign-in. Fixed here
 * rather than read from the refusal, so an answer can never send the browser
 * anywhere else.
 */
export const SIGN_IN_AGAIN_URL = "/auth/login?next=/settings";

/** The same from the Trash page, for Empty trash. */
export const TRASH_SIGN_IN_AGAIN_URL = "/auth/login?next=/trash";

/** True for the server's refusal of an act that needs a sign-in more recent than the session's. */
export function needsSignIn(failure: unknown): boolean {
  return (
    failure instanceof AppApiError &&
    failure.status === 403 &&
    (failure.body as { error?: unknown } | null)?.error === "sign_in_required"
  );
}

/**
 * The words for each refusal the app API names by code (its error, or a finer
 * code beside it). The English words are the server's own sentences, so an
 * English page reads exactly what the server wrote. rate_limited (the 429 of a
 * session over its limit) comes with no sentence, so every page shows its words.
 */
const CODE_KEYS: Readonly<Record<string, MessageKey>> = {
  unknown_printer: "api.unknownPrinter",
  printers_changed: "api.printersChanged",
  slicer_unavailable: "api.slicerUnavailable",
  purge_started: "api.purgeStarted",
  stale_trash: "api.staleTrash",
  token_name_length: "api.tokenNameLength",
  titles_not_previewed: "api.titlesNotPreviewed",
  plan_changed: "api.planChanged",
  rate_limited: "api.rateLimited",
};

/**
 * The sentence for a refused call, in a language. An English page shows the
 * server's own sentence for the page, word for word. Another language shows a
 * known code's words, else a line for the status: a server sentence is
 * English, so it never reaches a page in another language. At 5xx only a
 * known code's sentence is shown (such as slicer_unavailable's 503); any
 * other 5xx message stays behind the plain line for the status.
 */
export function sentenceFor(status: number, body: unknown, i18n: Words = ENGLISH_I18N): string {
  const { t } = i18n;
  if (status === 0) return t("api.unreachable");
  if (status === 401) return t("common.signedOut");
  const fields = (body ?? {}) as {
    error?: unknown;
    code?: unknown;
    message?: unknown;
    max?: unknown;
  };
  const message = fields.message;
  const key =
    (typeof fields.code === "string" ? CODE_KEYS[fields.code] : undefined) ??
    (typeof fields.error === "string" ? CODE_KEYS[fields.error] : undefined);
  const known = () =>
    key === undefined
      ? undefined
      : t(key, typeof fields.max === "number" ? { max: fields.max } : {});
  if ((status < 500 || key !== undefined) && typeof message === "string" && message !== "") {
    // The server's own sentence for the page (serverTextWith's rule); its
    // code's words, else a plain line, in another language.
    return serverTextWith(i18n, message, () => known() ?? t("api.refused"));
  }
  const words = known();
  if (words !== undefined) return words;
  if (status === 503) return t("api.unavailable");
  if (status === 404) return t("api.gone");
  return t("api.failed");
}

/** One call to /app/api; resolves with the JSON answer, or undefined for 204. */
export async function appApi<T = undefined>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  const init: RequestInit = { method, headers, credentials: "same-origin" };
  if (options.signal !== undefined) init.signal = options.signal;
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(`/app/api${path}`, init);
  } catch {
    throw new AppApiError(0, sentenceFor(0, null), null, true);
  }
  if (res.status === 204) return undefined as T;
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) throw new AppApiError(res.status, sentenceFor(res.status, data), data, true);
  return data as T;
}

/**
 * A path segment: an id, encoded. Never a tag or collection name: the URL
 * parser treats a segment of "." or ".." (and %2E or %2e) as a dot segment
 * and rewrites the path before the request goes out, and such names can be
 * stored through the public API v1. Those go in nameQuery instead.
 */
export function segment(value: string): string {
  return encodeURIComponent(value);
}

/** A tag or collection name as the query string ?name=<name>, encoded. */
export function nameQuery(name: string): string {
  return `?name=${encodeURIComponent(name)}`;
}

/** The sentence to show for a failed call, in a language; English when left out. */
export function errorText(error: unknown, i18n: Words = ENGLISH_I18N): string {
  if (!(error instanceof AppApiError)) return i18n.t("api.failed");
  return error.fromServer ? sentenceFor(error.status, error.body, i18n) : error.message;
}

/** errorText in the shown language, for a component. */
export function useErrorText(): (error: unknown) => string {
  const i18n = useI18n();
  return (error) => errorText(error, i18n);
}

export interface Loaded<T> {
  data: T | undefined;
  error: string | undefined;
  /**
   * Changes the data the page shows, after a change it made. Give it an
   * updater (prev => next) whenever the next value is built from the current
   * one: it gets the data as it is when the change lands, so two changes in
   * flight never undo each other. An updater given while the first answer is
   * still on its way is kept and applied to that answer when it lands, so a
   * change made meanwhile is merged in, not overwritten.
   */
  set(next: T | ((prev: T) => T)): void;
  /**
   * GETs path again and shows the answer, keeping the current data meanwhile.
   * Resolves true once that answer, or a newer one, is shown, and false when
   * the read failed or the path changed; it never rejects. An answer older
   * than the one on screen is dropped (#254): two reads of one path can
   * answer out of order, such as a poll sent before a save answering after
   * the read that follows the save. A failure sets the error only when it says
   * something new: one that lands while the first read is still on its way, or
   * from a read older than the answer or the error on screen, sets none.
   */
  reload(): Promise<boolean>;
}

/** GETs path when the component mounts (and when path changes). */
export function useAppApi<T>(path: string | null): Loaded<T> {
  const i18n = useI18n();
  const words = useRef<Words>(i18n);
  words.current = i18n;
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  /** The path now shown, so a reload's answer for an earlier path is dropped. */
  const current = useRef(path);
  /** Each GET's number, in the order sent. */
  const sent = useRef(0);
  /** The number of the GET whose answer is on screen. */
  const shown = useRef(0);
  /** The number of the GET whose failure is on screen; 0 when none is. */
  const failed = useRef(0);
  /** Whether an answer for the path is on screen. */
  const loaded = useRef(false);
  /** Updaters given before the first answer, applied to it when it lands. */
  const early = useRef<Array<(prev: T) => T>>([]);

  useEffect(() => {
    current.current = path;
    if (path === null) return;
    let live = true;
    const mine = ++sent.current;
    loaded.current = false;
    failed.current = 0;
    early.current = [];
    setData(undefined);
    setError(undefined);
    appApi<T>("GET", path).then(
      (value) => {
        if (!live || mine < shown.current) return;
        shown.current = mine;
        failed.current = 0;
        loaded.current = true;
        const merged = early.current.reduce((now, update) => update(now), value);
        early.current = [];
        setData(merged);
        setError(undefined);
      },
      (failure: unknown) => {
        // A newer answer is on screen: data and "could not load" never show together.
        if (!live || mine < shown.current) return;
        failed.current = mine;
        setError(errorText(failure, words.current));
      },
    );
    return () => {
      live = false;
    };
  }, [path]);

  const set = useCallback((next: T | ((prev: T) => T)) => {
    if (typeof next !== "function") {
      loaded.current = true;
      early.current = [];
      setData(next);
      return;
    }
    const update = next as (prev: T) => T;
    if (!loaded.current) {
      early.current.push(update);
      return;
    }
    setData((prev) => (prev === undefined ? prev : update(prev)));
  }, []);

  const reload = useCallback(async (): Promise<boolean> => {
    if (path === null) return false;
    const mine = ++sent.current;
    try {
      const value = (await appApi<T>("GET", path)) as T;
      if (current.current !== path) return false;
      // A newer answer is already on screen: it holds at least what this one would.
      if (mine < shown.current) return true;
      shown.current = mine;
      failed.current = 0;
      loaded.current = true;
      const merged = early.current.reduce((now, update) => update(now), value);
      early.current = [];
      setData(merged);
      setError(undefined);
      return true;
    } catch (failure) {
      if (current.current !== path) return false;
      // A read older than the answer or the error on screen says nothing new (#534).
      if (mine < shown.current || mine < failed.current) return false;
      // While the first read is on its way, it decides what the page says.
      if (!loaded.current && failed.current === 0) return false;
      failed.current = mine;
      // The last good data stays on a failed refresh: blanking a list because
      // one poll failed is worse than a list a moment old. So the words must
      // not claim nothing loaded: with data on screen they say the refresh
      // failed (and why); with none, the plain reason is the whole story.
      const reason = errorText(failure, words.current);
      setError(loaded.current ? words.current.t("api.refreshFailed", { reason }) : reason);
      return false;
    }
  }, [path]);

  return { data, error, set, reload };
}
