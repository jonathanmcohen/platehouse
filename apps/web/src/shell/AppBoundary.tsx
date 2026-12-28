// The app's error boundary (#492). It catches an error thrown while rendering
// anything below it, and shows a fallback in its place instead of a blank
// window: a sentence saying something went wrong, a hint that a reload loads
// a new version, a Reload button and a plain link to the library. The error's
// own text is never shown.
//
// It does not catch errors in event handlers, in promises, or in import()
// calls made from effects: React only sees errors thrown while rendering. A
// lazy() component whose chunk cannot be fetched is caught, because it throws
// while rendering.
//
// It logs nothing more itself (no componentDidCatch): React's own console
// report, with the component stack and this boundary's name, is kept, and
// nothing is sent to the server.
//
// With resetKey, a later change of that key shows the children again: the
// page boundary passes the location's key, which every link followed in the
// app changes, so choosing a page in the sidebar, the same one included,
// tries again. It resets only once the fallback is on screen, so a change of
// key in the same render that fails (a link into a page that always throws)
// does not loop.
// LoadBoundary stays separate: it never resets, and its fallback is its own.
//
// The fallback takes focus when it appears only if focus was lost (the
// focused control went away with the page). Otherwise focus stays where it
// is: in an open dialog, or where the shell puts it after a change of page.
import { Component, type ReactNode, useEffect, useRef } from "react";
import { useI18n } from "../i18n/I18n";
import { focusLost } from "../settings/focus";

export interface AppBoundaryProps {
  children: ReactNode;
  /** A change of this key after a failure shows the children again. */
  resetKey?: string;
  /** What Reload does; reloads the page when left out. */
  reload?: () => void;
  /**
   * Wraps the fallback in the main landmark, for a boundary whose fallback
   * replaces the shell (and with it the shell's main).
   */
  landmark?: boolean;
}

export class AppBoundary extends Component<AppBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidUpdate(prevProps: AppBoundaryProps, prevState: { failed: boolean }): void {
    if (prevState.failed && this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    const failed = <Failed reload={this.props.reload ?? (() => window.location.reload())} />;
    return this.props.landmark === true ? (
      <main id="ph-content" tabIndex={-1}>
        {failed}
      </main>
    ) : (
      failed
    );
  }
}

function Failed({ reload }: { reload: () => void }) {
  const { t } = useI18n();
  const block = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focusLost()) block.current?.focus();
  }, []);

  return (
    <div role="alert" tabIndex={-1} ref={block} className="studio-alert studio-alert-alert">
      <h1>{t("shell.failed.text")}</h1>
      <p>{t("shell.failed.hint")}</p>
      <button type="button" className="studio-button" onClick={reload}>
        {t("shell.failed.reload")}
      </button>{" "}
      <a href="/">{t("shell.failed.home")}</a>
    </div>
  );
}
