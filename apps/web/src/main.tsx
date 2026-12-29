// The web app's entry: it loads the shown language's messages and renders
// AppRoot (App.tsx), which holds the app: the shell, the routes, the upload
// dialogs and the error boundaries. React Router in library mode;
// the shell wraps every page. The library is the page at /, and
// the organising pages (creators, collections, tags, trash and settings) are
// routed at their sections; a section without a page would show its
// heading. The theme starts from what the server wrote into the html
// element, so the first paint is already right.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/studio.css";
import type { Messages } from "@platehouse/i18n";
import { AppRoot } from "./App";
import { ENGLISH, loadInitialMessages } from "./i18n/catalogs";
import { readLanguage } from "./i18n/language";

const root = document.getElementById("root");
if (root === null) throw new Error("index.html has no #root element");
const rootElement = root;

// The language is the one the server wrote into the html element's lang (the
// ph_lang cookie, else the browser's languages; apps/server/src/web/shell.ts).
// Its messages load before the first render, so no English flashes first; a
// language that cannot be loaded is shown in English. A built-in language
// renders from its bundled chunk without waiting on the server's language
// list, and a self-hoster's LOCALES_DIR changes to it are merged in when
// they arrive (PR 287 review).
const wanted = readLanguage(document);
loadInitialMessages(wanted).then(
  ({ messages, later }) => start(wanted, messages, later),
  () => start("en", ENGLISH),
);

function start(locale: string, messages: Messages, later?: Promise<Messages | undefined>) {
  document.documentElement.setAttribute("lang", locale);
  createRoot(rootElement).render(
    <StrictMode>
      <AppRoot locale={locale} messages={messages} {...(later === undefined ? {} : { later })} />
    </StrictMode>,
  );
}
