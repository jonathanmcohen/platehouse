// The app: the shell, the routes and the upload dialogs, under the language
// provider and the error boundaries. main.tsx loads the language and renders
// AppRoot.
//
// The upload dialog lives here, above the routes, so the top bar's
// Add opens it on every page, files dropped on the library open it with
// those files, and uploads keep going while it is hidden. When an upload
// round finishes, the library reloads.
//
// The model page is at /models/:id. Files dropped on it open a
// dialog aimed at that model (modelId), where the Combine switch is not
// shown (the maintainer, 2026-11-12), and so does the page's Add files button, with no
// files, which is how a hidden model dialog is opened again; Add and a drop
// on the library open the dialog for new models. There is one dialog per target, never one dialog whose target
// changes: the dialog for new models, and one for each model files were
// dropped on, each mounted from its first use for as long as the app runs.
// The dialog sends every unsent row to its target when Upload is pressed
// and keeps unsent rows while a round is still sending, so a shared dialog
// would send files dropped on a model, and left unsent, to new models after
// a drop on the library (and the reverse). With a dialog per target, a row
// goes where it was added, and uploads in a hidden dialog keep going. When
// an upload round finishes, the model page reloads too.
//
// Two error boundaries (#492). The root one, around the router, catches a
// throw in the shell itself and shows its fallback in place of the whole
// app. The page one wraps only the routes, inside the shell, so a page that
// fails leaves the sidebar, the top bar and the upload dialogs (its siblings)
// working. The page boundary resets after a failure when the location's key
// changes, and every link followed in the app changes it, the same page's own
// link included (#535). It is not done by a key on the boundary: that would
// remount a working page on every navigation.
import type { Messages } from "@platehouse/i18n";
import { type ReactNode, useState } from "react";
import { BrowserRouter, Route, Routes, useLocation } from "react-router";
import { ActivityPage } from "./activity/ActivityPage";
import { CollectionsPage } from "./collections/CollectionsPage";
import { CreatorsPage } from "./creators/CreatorsPage";
import { I18nProvider, useI18n } from "./i18n/I18n";
import { LibraryPage } from "./library/LibraryPage";
import { ModelPage } from "./model/ModelPage";
import { SettingsPage } from "./settings/SettingsPage";
import { AppBoundary } from "./shell/AppBoundary";
import { Shell } from "./shell/Shell";
import { SECTIONS } from "./shell/Sidebar";
import { readTheme } from "./shell/theme";
import { TagsPage } from "./tags/TagsPage";
import { TrashPage } from "./trash/TrashPage";
import { UploadDialog } from "./upload/UploadDialog";

function Section({ title }: { title: string }) {
  const { t } = useI18n();
  return (
    <>
      <h1>{title}</h1>
      <p className="studio-empty">{t("shell.nothingHere")}</p>
    </>
  );
}

/** The upload dialog for new models (Add and a library drop), by its key. */
const NEW_MODELS = "";

/** A dialog with nothing dropped for it yet. */
const NO_FILES: File[] = [];

/** The page at each section path other than / that has one. */
const PAGES: Readonly<Record<string, ReactNode>> = {
  "/creators": <CreatorsPage />,
  "/collections": <CollectionsPage />,
  "/tags": <TagsPage />,
  "/trash": <TrashPage />,
  "/activity": <ActivityPage />,
  "/settings": <SettingsPage />,
};

/**
 * The boundary around the routes. It resets after a failure when the location's
 * key changes, and every link followed in the app changes it, the same page's
 * own link included. Its own component, so a navigation re-renders the
 * boundary, not App and its dialogs.
 */
function PageBoundary({ children }: { children: ReactNode }) {
  const { key } = useLocation();
  return <AppBoundary resetKey={key}>{children}</AppBoundary>;
}

export function App() {
  const { t } = useI18n();
  /** The open dialog's key: NEW_MODELS or a model id; null when none is open. */
  const [openFor, setOpenFor] = useState<string | null>(null);
  /**
   * The files last dropped for each dialog, by its key (each new array is
   * added to that dialog once). A model id is here from its first drop, so
   * its dialog, with its rows and uploads, stays mounted.
   */
  const [dropped, setDropped] = useState<Readonly<Record<string, File[]>>>({});
  const [refreshKey, setRefreshKey] = useState(0);

  function openWith(files: File[], modelId?: string) {
    const key = modelId ?? NEW_MODELS;
    setDropped((all) => ({ ...all, [key]: files }));
    setOpenFor(key);
  }

  const targets = [NEW_MODELS, ...Object.keys(dropped).filter((key) => key !== NEW_MODELS)];

  return (
    <Shell initialTheme={readTheme(document)} onAdd={() => openWith([])}>
      <PageBoundary>
        <Routes>
          <Route
            path="/"
            element={<LibraryPage onFiles={(files) => openWith(files)} refreshKey={refreshKey} />}
          />
          <Route
            path="/models/:id"
            element={<ModelPage onFiles={openWith} refreshKey={refreshKey} />}
          />
          {SECTIONS.filter(({ to }) => to !== "/").map(({ key, to }) => (
            <Route key={to} path={to} element={PAGES[to] ?? <Section title={t(key)} />} />
          ))}
          <Route path="*" element={<Section title={t("shell.notFound")} />} />
        </Routes>
      </PageBoundary>
      {targets.map((key) => (
        <UploadDialog
          key={key === NEW_MODELS ? "new" : `model:${key}`}
          open={openFor === key}
          files={dropped[key] ?? NO_FILES}
          {...(key === NEW_MODELS ? {} : { modelId: key })}
          onClose={() => setOpenFor(null)}
          onUploaded={() => setRefreshKey((n) => n + 1)}
        />
      ))}
    </Shell>
  );
}

/** The app under the language provider and the root boundary, with the router. */
export function AppRoot({
  locale,
  messages,
  later,
}: {
  locale: string;
  messages: Messages;
  later?: Promise<Messages | undefined>;
}) {
  return (
    <I18nProvider locale={locale} messages={messages} {...(later === undefined ? {} : { later })}>
      <AppBoundary landmark>
        <BrowserRouter>
          <App />
        </BrowserRouter>
      </AppBoundary>
    </I18nProvider>
  );
}
