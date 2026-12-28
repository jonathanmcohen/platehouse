// @vitest-environment jsdom
// The app-wide error boundaries (App.tsx, shell/AppBoundary.tsx, #492). A
// page that throws while rendering shows a fallback inside the shell, so the
// sidebar, the top bar and any upload dialog stay; choosing a page in the
// sidebar, the same one included, tries again. A throw in the shell itself
// shows the root fallback, which keeps a main landmark and a plain link to
// the library. The fallback says only that something went wrong: the error's
// own text never reaches the page.
//
// The pages are replaced by small stubs that throw when told to, through
// controls. The shell, the router and the upload dialog are the real ones.
import { type Messages, messagesOf } from "@platehouse/i18n";
import fr from "@platehouse/i18n/locales/fr.json";
import { act, lazy, Suspense, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";
import { AppRoot } from "../src/App";
import { ENGLISH } from "../src/i18n/catalogs";
import { I18nProvider } from "../src/i18n/I18n";
import { AppBoundary } from "../src/shell/AppBoundary";

const controls = vi.hoisted(() => ({
  /** Makes the library stub's next render throw, as its Break button does. */
  breakLibrary: null as (() => void) | null,
  /** While set, the creators stub throws on every render. */
  creatorsThrow: false,
  /** How many times the creators stub has rendered. */
  creatorsRenders: 0,
  /** While set, the top bar throws on every render. */
  topBarThrows: false,
}));

function LibraryStub({ onFiles }: { onFiles: (files: File[]) => void }) {
  const [broken, setBroken] = useState(false);
  controls.breakLibrary = () => setBroken(true);
  if (broken) throw new Error("secret-part-name.stl");
  return (
    <>
      <h1>Library stub</h1>
      <button type="button" onClick={() => setBroken(true)}>
        Break
      </button>
      <button type="button" onClick={() => onFiles([new File(["solid x"], "one.stl")])}>
        Drop
      </button>
    </>
  );
}

function CreatorsStub() {
  controls.creatorsRenders += 1;
  if (controls.creatorsThrow) throw new Error("creators failed");
  return <h1>Creators stub</h1>;
}

/** A lazy view whose chunk is gone, as in a tab opened before an update. */
const Stale = lazy(() =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module")),
);

function ActivityStub() {
  return (
    <Suspense fallback={null}>
      <Stale />
    </Suspense>
  );
}

function ModelStub() {
  return <h1>Model stub</h1>;
}

function CollectionsStub() {
  return <h1>Collections stub</h1>;
}

function TagsStub() {
  return <h1>Tags stub</h1>;
}

function TrashStub() {
  return <h1>Trash stub</h1>;
}

function SettingsStub() {
  return <h1>Settings stub</h1>;
}

/** A component that always throws, with text that must never reach the page. */
function Thrower(): never {
  throw new Error("secret-part-name.stl");
}

vi.mock("../src/library/LibraryPage", () => ({ LibraryPage: LibraryStub }));
vi.mock("../src/model/ModelPage", () => ({ ModelPage: ModelStub }));
vi.mock("../src/creators/CreatorsPage", () => ({ CreatorsPage: CreatorsStub }));
vi.mock("../src/collections/CollectionsPage", () => ({ CollectionsPage: CollectionsStub }));
vi.mock("../src/tags/TagsPage", () => ({ TagsPage: TagsStub }));
vi.mock("../src/trash/TrashPage", () => ({ TrashPage: TrashStub }));
vi.mock("../src/activity/ActivityPage", () => ({ ActivityPage: ActivityStub }));
vi.mock("../src/settings/SettingsPage", () => ({ SettingsPage: SettingsStub }));
vi.mock("../src/shell/TopBar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shell/TopBar")>();
  function TopBar(props: import("../src/shell/TopBar").TopBarProps) {
    if (controls.topBarThrows) throw new Error("top bar failed");
    return <actual.TopBar {...props} />;
  }
  return { ...actual, TopBar };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FAILED = "Something went wrong showing this page.";
const HINT = "If Platehouse was just updated, reloading loads the new version.";

let container: HTMLDivElement;
let root: Root;
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  controls.breakLibrary = null;
  controls.creatorsThrow = false;
  controls.creatorsRenders = 0;
  controls.topBarThrows = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  // React reports each error a boundary catches on console.error; caught()
  // reads those reports.
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  window.history.pushState({}, "", "/");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root.render(<AppRoot locale="en" messages={ENGLISH} />);
  });
  await settle();
}

async function renderBoundary(locale: string, messages: Messages, reload: () => void) {
  await act(async () => {
    root.render(
      <I18nProvider locale={locale} messages={messages}>
        <AppBoundary reload={reload}>
          <Thrower />
        </AppBoundary>
      </I18nProvider>,
    );
  });
}

/** Whether React reported an error caught by AppBoundary. */
function caught(): boolean {
  return consoleError.mock.calls.some((args) =>
    args.some((arg) => String(arg).includes("AppBoundary")),
  );
}

function buttonNamed(name: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  if (found === undefined) throw new Error(`no button named ${name}`);
  return found;
}

function sidebarLink(name: string): HTMLAnchorElement {
  const found = [...container.querySelectorAll<HTMLAnchorElement>("nav a")].find(
    (a) => a.textContent === name,
  );
  if (found === undefined) throw new Error(`no sidebar link named ${name}`);
  return found;
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
  await settle();
}

function pageAlert(): HTMLElement | null {
  return container.querySelector<HTMLElement>('main [role="alert"]');
}

function pageHeading(): string | undefined {
  return container.querySelector("main h1")?.textContent ?? undefined;
}

describe("the page boundary", () => {
  test("a page that throws shows the fallback inside the shell, with focus on it", async () => {
    await renderApp();
    const breakButton = buttonNamed("Break");
    breakButton.focus();
    await click(breakButton);

    const alert = pageAlert();
    expect(alert?.textContent).toContain(FAILED);
    expect(alert?.textContent).toContain(HINT);
    expect(container.querySelector("nav")).not.toBeNull();
    expect(document.activeElement).toBe(alert);
    expect(container.textContent).not.toContain("secret-part-name");
    expect(caught()).toBe(true);
  });

  test("choosing another page after a failure shows that page", async () => {
    await renderApp();
    await click(buttonNamed("Break"));
    expect(pageAlert()).not.toBeNull();

    await click(sidebarLink("Tags"));
    expect(pageHeading()).toBe("Tags stub");
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await click(sidebarLink("Library"));
    expect(pageHeading()).toBe("Library stub");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test("a route that throws on every render shows the fallback once, then another page recovers", async () => {
    await renderApp();
    controls.creatorsThrow = true;
    await click(sidebarLink("Creators"));
    await settle();

    expect(pageAlert()?.textContent).toContain(FAILED);
    const renders = controls.creatorsRenders;
    expect(renders).toBeLessThanOrEqual(4);
    await settle();
    expect(controls.creatorsRenders).toBe(renders);
    expect(document.activeElement?.id).toBe("ph-content");

    await click(sidebarLink("Tags"));
    expect(pageHeading()).toBe("Tags stub");
    expect(pageAlert()).toBeNull();
  });

  test("a page fails behind the open upload dialog; the dialog, its row and focus stay", async () => {
    await renderApp();
    await click(buttonNamed("Drop"));
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog?.querySelector('[data-upload="one.stl"]')).not.toBeNull();

    await act(async () => controls.breakLibrary?.());
    await settle();

    expect(pageAlert()?.textContent).toContain(FAILED);
    expect(container.querySelector('[role="dialog"]')).toBe(dialog);
    expect(dialog?.querySelector('[data-upload="one.stl"]')).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);
  });

  test("closing the upload dialog over a failed page puts focus on the main area", async () => {
    await renderApp();
    const drop = buttonNamed("Drop");
    drop.focus();
    await click(drop);
    await act(async () => controls.breakLibrary?.());
    await settle();

    await click(buttonNamed("Close"));
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement?.id).toBe("ph-content");
  });

  test("a lazy page whose chunk cannot be fetched shows the fallback", async () => {
    await renderApp();
    await click(sidebarLink("Activity"));
    await settle();

    expect(pageAlert()?.textContent).toContain(FAILED);
    expect(caught()).toBe(true);
  });

  test("choosing the failed page's own sidebar link tries it again", async () => {
    await renderApp();
    await click(buttonNamed("Break"));
    expect(pageAlert()).not.toBeNull();

    await click(sidebarLink("Library"));
    expect(pageHeading()).toBe("Library stub");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  test("a page that throws on every render, chosen twice, shows the fallback and stops rendering", async () => {
    await renderApp();
    controls.creatorsThrow = true;
    await click(sidebarLink("Creators"));
    await settle();
    const first = controls.creatorsRenders;
    await click(sidebarLink("Creators"));
    await settle();

    expect(pageAlert()?.textContent).toContain(FAILED);
    const renders = controls.creatorsRenders;
    expect(renders - first).toBeGreaterThanOrEqual(1);
    expect(renders - first).toBeLessThanOrEqual(4);
    await settle();
    expect(controls.creatorsRenders).toBe(renders);
  });

  test("choosing a working page's own sidebar link does not remount it", async () => {
    await renderApp();
    const before = container.querySelector("main h1");
    expect(before?.textContent).toBe("Library stub");

    await click(sidebarLink("Library"));
    expect(container.querySelector("main h1")).toBe(before);
  });

  test("a re-render on the same path keeps the fallback", async () => {
    await renderApp();
    await click(buttonNamed("Break"));
    expect(pageAlert()).not.toBeNull();

    await renderApp();
    expect(pageAlert()?.textContent).toContain(FAILED);
  });
});

describe("the root boundary", () => {
  test("a throw in the shell shows the root fallback", async () => {
    controls.topBarThrows = true;
    await renderApp();

    expect(container.querySelector("main")?.textContent).toContain(FAILED);
    expect(container.querySelector("nav")).toBeNull();
    expect(container.querySelector('a[href="/"]')?.textContent).toBe("Go to the library");
    expect(caught()).toBe(true);
  });
});

describe("the fallback", () => {
  test("Reload calls the reload function", async () => {
    const reload = vi.fn();
    await renderBoundary("en", ENGLISH, reload);

    await click(buttonNamed("Reload"));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  test("the fallback's words come from the catalog", async () => {
    await renderBoundary("fr", messagesOf(fr), () => {});

    expect(container.textContent).toContain(fr["shell.failed.text"]);
    expect(container.textContent).toContain(fr["shell.failed.reload"]);
    expect(container.textContent).not.toContain("Something went wrong");
  });
});
