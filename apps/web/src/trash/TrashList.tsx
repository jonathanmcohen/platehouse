// The trash, on its own page and on the settings page. Each trashed model
// shows the day after which the daily purge deletes it for good (30 days
// after it was trashed) and a Restore button, which brings it back with its
// files, tags and collections. Empty trash asks after a themed confirmation
// that says how many, never the browser's own dialog. It sends the time the
// server read the list (readAt), not the models' ids, so its body stays small
// however long the trash is, and the server marks only the models trashed at
// or before that time: a model another tab or browser trashed after the list
// was read is not deleted unseen. The server answers at once (202, how many
// it marked and its time after the marks committed) and deletes the models
// in a background job. A model that is marked cannot be restored, and says
// so. While the page follows the job it reads the listing again every few
// seconds, but not in a hidden tab, and the status line is written twice:
// once when the job is seen ("Emptying the trash"), once when it ends. When
// a restore or a page change makes the status line say something else
// meanwhile, a plain line under it says the trash is being emptied. That line
// is no live region, so it is not announced again. The page that sent
// Empty trash ends with how many were deleted. A page that only saw the
// job, such as one opened while it ran, cannot know how many went before
// it looked, so it ends with "Empty trash has finished.", and it takes no
// focus. Either adds, when some could not be deleted, how many stay for
// the next purge. A second Empty trash during the job adds the models it
// newly marks to the first one's count; during a job the page only saw, it
// adds no count. Only a listing read at or after the server's time in the
// 202 can end the job: one read before it can arrive after the answer, and
// would say no job is running. When the 202 has no usable time (the server
// leaves it out when it cannot read it), the first listing that shows no
// job ends it. That can be a listing read just before the answer, which
// ends it early, and a count can then show for a moment before it is true:
// a known limit. The page goes on reading while it follows the job, even
// when the read right after the answer fails. When Empty trash marked
// nothing (everything listed had left the trash meanwhile) the page says
// so, follows no job and reads the list once. After a click, focus goes to
// the status line rather than back to the button, which has nothing left
// to do. No button here takes the disabled attribute, which would push a
// focused button's focus to the page body: Empty trash with nothing in the
// trash, a Restore that is running and the Restore of a model whose purge
// has begun are marked aria-disabled and ignore a press. When a restored
// model leaves the list, focus goes to the next model's Restore, else the
// previous one's, else the status line (useRowFocus in ../settings/focus).
// The server pages the trash, 100 models to a page, newest first. The page
// lives in the address (?page= on /trash, ?trashPage= in Settings, beside its
// own ?view=), and the library's Pager shows when there is more than one.
// After a restore or Empty trash the same page is read again; a page past
// the end comes back as the last page; the pager follows the page served, and
// the address keeps the page asked for, which a reload clamps the same way.
// When the pager loads another page the list and the pager unmount, so focus
// would fall to the page body: it goes to the status line instead, which then
// says "Page N of M". When a page change fails, focus goes to the error,
// because the pager link has gone. When a read during the job then removes
// that error, or removes the pager link that has focus because the trash now
// has fewer pages, focus goes to the status line, unless it has moved
// elsewhere. A failed load or refresh is an alert, announced once however
// many reads in a row fail for the same reason; unless a page change failed,
// it moves no focus. Restoring the last model of the last page keeps its row
// until the read again answers, so the trash never shows as empty for a
// moment. Empty trash's count is the whole trash, not the page on screen,
// because the cutoff covers every page. Empty trash needs a recent sign-in:
// when the server refuses it with sign_in_required nothing is deleted, the
// dialog closes, focus goes back to the button, and an alert offers a sign-in
// that comes back to this page.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router";
import { ENGLISH_I18N, type I18n, useI18n } from "../i18n/I18n";
import { Pager } from "../library/Pager";
import { pageFrom } from "../library/paging";
import {
  appApi,
  needsSignIn,
  SIGN_IN_AGAIN_URL,
  segment,
  TRASH_SIGN_IN_AGAIN_URL,
  useAppApi,
  useErrorText,
} from "../settings/api";
import { ConfirmDialog } from "../settings/Dialog";
import { focusLost, useRowFocus } from "../settings/focus";
import { useWhileVisible } from "../visibility";

export interface TrashedModel {
  id: string;
  name: string;
  creator: string | null;
  trashedAt: string;
  purgeAt: string;
  purgeStarted: boolean;
}

function deletedSentence(purged: number, i18n: Pick<I18n, "t"> = ENGLISH_I18N): string {
  return i18n.t("trash.deleted", { count: purged });
}

/** GET /app/api/trash: the trash, and the server's time when it read it. */
interface TrashListing {
  models: TrashedModel[];
  readAt: string;
  /** The page served (a page past the end is the last page). */
  page: number;
  pageCount: number;
  /** Every model in the trash, whichever page it is on. */
  total: number;
  /** Whether an Empty trash job is queued, retrying or running. */
  emptying: boolean;
  /** Trashed models already marked for deletion, on every page. */
  purging: number;
}

/** How often the listing is read again while an Empty trash job runs. */
export const EMPTYING_POLL_MS = 3000;

/** The time in Empty trash's answer, or null when it is missing or not a time. */
function usableTime(at: unknown): string | null {
  return typeof at === "string" && Number.isFinite(Date.parse(at)) ? at : null;
}

/**
 * pageParam names the address parameter that holds the page: "page" on the
 * trash's own page, another where the page shares its address (Settings).
 */
export function TrashList({ pageParam = "page" }: { pageParam?: string }) {
  const errorText = useErrorText();
  const i18n = useI18n();
  const { t, rich } = i18n;
  const [params] = useSearchParams();
  const { pathname } = useLocation();
  const asked = pageFrom(params.get(pageParam));
  const trash = useAppApi<TrashListing>(asked > 1 ? `/trash?page=${asked}` : "/trash");
  const hrefFor = (page: number) => {
    const next = new URLSearchParams(params);
    if (page <= 1) next.delete(pageParam);
    else next.set(pageParam, String(page));
    const query = next.toString();
    return query === "" ? pathname : `${pathname}?${query}`;
  };
  /**
   * What Empty trash asks to delete, from when the dialog opened: how many
   * models the trash held, how many of them were not marked for deletion yet,
   * how many pages it spanned and the time the list was read; null when closed.
   */
  const [asking, setAsking] = useState<{
    count: number;
    unmarked: number;
    pageCount: number;
    cutoff: string;
  } | null>(null);
  const [status, setStatus] = useState("");
  /** Whether the status line now says the trash is being emptied. */
  const [statusSaysEmptying, setStatusSaysEmptying] = useState(false);
  /** The only way to write the status line, so statusSaysEmptying always matches it. */
  function writeStatus(text: string, emptyingLine = false) {
    setStatus(text);
    setStatusSaysEmptying(emptyingLine);
  }
  const [error, setError] = useState<string | undefined>(undefined);
  /** Whether Empty trash was refused for an older sign-in: the page offers Sign in again. */
  const [signInNeeded, setSignInNeeded] = useState(false);
  const emptyButton = useRef<HTMLButtonElement>(null);
  const statusLine = useRef<HTMLParagraphElement>(null);
  const errorLine = useRef<HTMLParagraphElement>(null);
  /** Where focus goes when the dialog closes: the button, or the result after a success. */
  const emptyReturn = useRef<HTMLElement | null>(null);
  /** The models whose Restore is running. */
  const [restoring, setRestoring] = useState<ReadonlySet<string>>(new Set());
  const models = trash.data?.models ?? [];
  // Each time new data arrives (not on a render that still holds the data of
  // the page just left).
  const arrived = trash.data;
  /**
   * The pager link or load error that took focus last in this panel, dialog
   * included; null once anything else in it does.
   */
  const mayLeave = useRef<HTMLElement | null>(null);
  // New data can remove it with the focus it holds: focus then goes to the
  // status line. Declared before useRowFocus, which would otherwise send that
  // focus to a row the user had already left. A dialog that closes in the same
  // render moves focus after this, so its own target wins.
  useLayoutEffect(() => {
    if (arrived === undefined || mayLeave.current?.isConnected !== false) return;
    mayLeave.current = null;
    if (focusLost()) statusLine.current?.focus();
  }, [arrived]);
  const focus = useRowFocus(
    models.map((m) => m.id),
    statusLine,
  );
  /** Set when the pager is followed: the next page that arrives takes focus. */
  const pagerFollowed = useRef(false);
  /**
   * The Empty trash job this page is following: how many models were marked
   * for it (start) and, after this page's own Empty trash, the server's time
   * after the marks committed (since), before which a listing cannot end
   * the job; since is null when that time is not known. own is true only
   * when this page's Empty trash started the job: only then is start the
   * whole count. An Empty trash during the job adds the models that were not
   * marked when its dialog opened, not the answer's queued, which counts every
   * marked model still in the trash, the first one's too. The server reads
   * total and purging separately, so that sum can be slightly off when a model
   * goes between the two reads: a known limit. A dialog opened on a list read
   * before since adds none: that list shows the first one's models as not
   * marked, and they would count twice. A model trashed between
   * the first dialog's list and that one is then left out, so the count is
   * low, not high. With since null the page cannot tell, and can still count them
   * twice. Both are known limits. Null when none is followed.
   */
  const [following, setFollowing] = useState<{
    start: number;
    since: string | null;
    own: boolean;
  } | null>(null);
  // Runs once per arrival of data; following and t are read as they are then.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per arrival of data.
  useEffect(() => {
    if (arrived === undefined) return;
    if (arrived.emptying && following === null) {
      // A page opened mid-job (or another tab's click): say so, and leave focus be.
      setFollowing({ start: arrived.purging, since: null, own: false });
      writeStatus(t("trash.emptying"), true);
    } else if (
      !arrived.emptying &&
      following !== null &&
      (following.since === null || Date.parse(arrived.readAt) >= Date.parse(following.since))
    ) {
      const left = arrived.purging;
      const ended = following.own
        ? deletedSentence(Math.max(0, following.start - left), i18n)
        : t("trash.emptyFinished");
      setFollowing(null);
      writeStatus(left > 0 ? `${ended} ${t("trash.incomplete", { count: left })}` : ended);
    }
    if (pagerFollowed.current) {
      pagerFollowed.current = false;
      writeStatus(t("trash.pageOf", { page: arrived.page, count: arrived.pageCount }));
      statusLine.current?.focus();
    }
  }, [arrived]);

  // A page change that failed: the pager has gone with the list, so focus
  // goes to the error rather than fall to the page body. A poll's failed
  // refresh moves nothing: the pager was not followed.
  const failed = trash.error;
  useEffect(() => {
    if (failed === undefined || !pagerFollowed.current) return;
    pagerFollowed.current = false;
    errorLine.current?.focus();
  }, [failed]);

  // While the job runs or the page follows it, read the listing again. Not
  // while the tab is hidden: one read when it is shown again, then on.
  const polling = trash.data?.emptying === true || following !== null;
  const reload = trash.reload;
  useWhileVisible(
    (resumed) => {
      if (!polling) return () => {};
      if (resumed) reload();
      const timer = setInterval(reload, EMPTYING_POLL_MS);
      return () => clearInterval(timer);
    },
    [polling, reload],
  );

  function marking(id: string, on: boolean) {
    setRestoring((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function restore(model: TrashedModel) {
    if (model.purgeStarted || restoring.has(model.id)) return;
    marking(model.id, true);
    setError(undefined);
    setSignInNeeded(false);
    writeStatus("");
    try {
      await appApi("POST", `/trash/${segment(model.id)}/restore`);
      const leave = () =>
        trash.set((prev) => ({
          ...prev,
          models: prev.models.filter((m) => m.id !== model.id),
          total: prev.total - 1,
        }));
      writeStatus(t("trash.restored"));
      if ((trash.data?.pageCount ?? 1) > 1) {
        // Another page's models move up into this one, and the last page may
        // go: keep the rows until the read answers, so the list never shows
        // empty meanwhile. If the read fails, the row still leaves.
        if (!(await trash.reload())) leave();
      } else {
        leave();
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      marking(model.id, false);
    }
  }

  async function emptyTrash() {
    if (asking === null) return;
    writeStatus("");
    setSignInNeeded(false);
    let answer: { queued: number; at?: unknown };
    try {
      answer = await appApi("POST", "/trash/empty", { cutoff: asking.cutoff });
    } catch (failure) {
      if (!needsSignIn(failure)) throw failure;
      setAsking(null);
      setSignInNeeded(true);
      return;
    }
    // The status line takes focus: Empty trash has nothing left to do.
    emptyReturn.current = statusLine.current;
    setAsking(null);
    if (answer.queued === 0) {
      // Nothing was marked, so no job was queued: nothing to follow.
      writeStatus(t("trash.nothingDeleted"));
    } else {
      // The server has marked the models and queued the job; the page follows it.
      // The job followed when the dialog opened may have ended meanwhile, so
      // this builds on what is followed now.
      const since = usableTime(answer.at);
      const { unmarked } = asking;
      setFollowing((now) =>
        now === null
          ? { start: answer.queued, since, own: true }
          : { start: now.start + unmarked, since, own: now.own },
      );
      writeStatus(t("trash.emptying"), true);
    }
    trash.reload();
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the panel only notes which control in it took focus; the controls do the work.
    <div
      className="studio-panel"
      onFocus={({ target }) => {
        const leaves = target === errorLine.current || target.closest(".ph-pager") !== null;
        mayLeave.current = leaves ? target : null;
      }}
    >
      <p className="studio-muted">{t("trash.intro")}</p>
      <div className="studio-actions">
        <button
          ref={emptyButton}
          type="button"
          className="studio-button ph-button-danger"
          aria-disabled={models.length === 0}
          onClick={() => {
            if (trash.data === undefined || models.length === 0) return;
            emptyReturn.current = emptyButton.current;
            const since = following?.since ?? null;
            const readBefore = since !== null && Date.parse(trash.data.readAt) < Date.parse(since);
            setAsking({
              count: trash.data.total,
              // A list read before the marks of the job followed cannot show them.
              unmarked: readBefore ? 0 : Math.max(0, trash.data.total - trash.data.purging),
              pageCount: trash.data.pageCount,
              cutoff: trash.data.readAt,
            });
          }}
        >
          {t("trash.empty")}
        </button>
      </div>
      <p ref={statusLine} role="status" tabIndex={-1}>
        {status}
      </p>
      {following !== null && !statusSaysEmptying ? (
        <p className="studio-muted" data-trash-emptying>
          {t("trash.emptying")}
        </p>
      ) : null}
      {error === undefined ? null : (
        <p role="alert" className="studio-alert studio-alert-alert">
          {error}
        </p>
      )}
      {signInNeeded ? (
        <p role="alert" className="studio-alert studio-alert-alert">
          {t("trash.signInRequired")}{" "}
          <a href={pathname === "/settings" ? SIGN_IN_AGAIN_URL : TRASH_SIGN_IN_AGAIN_URL}>
            {t("trash.signInAgain")}
          </a>
        </p>
      ) : null}
      {trash.error === undefined ? null : (
        <p ref={errorLine} role="alert" tabIndex={-1} className="studio-alert studio-alert-alert">
          {trash.error}
        </p>
      )}
      {trash.data === undefined && trash.error === undefined ? (
        <p className="studio-muted">{t("trash.loading")}</p>
      ) : null}
      {trash.data !== undefined && models.length === 0 ? (
        <p className="studio-empty">{t("trash.isEmpty")}</p>
      ) : null}
      {models.length > 0 ? (
        <ul className="studio-list">
          {models.map((model) => (
            <li key={model.id} className="studio-list-item" onFocus={focus.focusIn(model.id)}>
              <div className="studio-row">
                <strong>{model.name}</strong>
                <button
                  ref={focus.control(model.id)}
                  type="button"
                  className="studio-button ph-small"
                  aria-label={t("trash.restoreLabel", { name: model.name })}
                  aria-disabled={model.purgeStarted || restoring.has(model.id)}
                  aria-describedby={model.purgeStarted ? `trash-purging-${model.id}` : undefined}
                  onClick={() => restore(model)}
                >
                  {t("trash.restore")}
                </button>
              </div>
              <span className="studio-muted">
                {model.creator === null ? null : `${t("trash.by", { creator: model.creator })} `}
                {model.purgeStarted ? (
                  <span id={`trash-purging-${model.id}`}>{t("trash.purging")}</span>
                ) : (
                  rich(
                    "trash.purgeAfter",
                    { date: i18n.fmt.date(model.purgeAt) },
                    { time: (children) => <time dateTime={model.purgeAt}>{children}</time> },
                  )
                )}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {trash.data !== undefined && trash.data.pageCount > 1 ? (
        <Pager
          page={trash.data.page}
          pageCount={trash.data.pageCount}
          hrefFor={hrefFor}
          onNavigate={() => {
            pagerFollowed.current = true;
          }}
        />
      ) : null}
      {asking !== null ? (
        <ConfirmDialog
          title={t("trash.confirmTitle")}
          message={
            asking.pageCount > 1
              ? t("trash.confirmMessagePages", { count: asking.count })
              : t("trash.confirmMessage", { count: asking.count })
          }
          confirmLabel={t("trash.empty")}
          onConfirm={emptyTrash}
          onCancel={() => setAsking(null)}
          returnFocusTo={emptyReturn}
        />
      ) : null}
    </div>
  );
}
