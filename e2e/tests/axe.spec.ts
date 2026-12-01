// Accessibility (WCAG AA contrast in both palettes, and every page usable): axe-core finds zero violations
// on the library, model, settings, trash and Activity pages in the dark and
// the light theme. Each page is loaded fresh with the theme's cookie, so the palette
// is the one the server writes into the first paint, and checked once it has
// settled. Every rule axe enables by default runs; nothing is excluded.
//
// The page fallback (shell/AppBoundary.tsx) is checked the same way in both
// themes. No seeded page fails, so the trash list is answered with models
// that are not a list, which makes the trash page throw while rendering.
// The fallback shows inside the shell and takes focus, which was on the body.
//
// The upload dialog is checked open over the library in both themes, with
// the page behind it inert.
//
// A clean axe run is required, but it is not proof of accessibility on its
// own: axe cannot see whether a page works by keyboard, so keyboard.spec.ts
// walks the keyboard path.
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { ORIGIN } from "../support/env.js";
import { AXE_PAGES, openPage } from "../support/pages.js";

for (const theme of ["dark", "light"] as const) {
  for (const target of AXE_PAGES) {
    test(`axe: ${target.name} in ${theme} has no violations`, async ({ page, context }) => {
      await context.addCookies([{ name: "ph_theme", value: theme, url: ORIGIN }]);
      await openPage(page, target);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      const results = await new AxeBuilder({ page }).analyze();
      const found = results.violations.map((v) => ({
        rule: v.id,
        impact: v.impact,
        help: v.help,
        nodes: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
      }));
      expect(found, JSON.stringify(found, null, 2)).toEqual([]);
    });
  }
}

for (const theme of ["dark", "light"] as const) {
  test(`axe: page fallback in ${theme} has no violations`, async ({ page, context }) => {
    await context.addCookies([{ name: "ph_theme", value: theme, url: ORIGIN }]);
    await page.route(
      (url) => url.pathname === "/app/api/trash",
      (r) =>
        r.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ models: "not a list" }),
        }),
    );
    await page.goto("/trash");
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("Something went wrong showing this page.");
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(
      page.locator("header").getByRole("button", { name: "Add", exact: true }),
    ).toBeVisible();
    await expect(alert).toBeFocused();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const results = await new AxeBuilder({ page }).analyze();
    const found = results.violations.map((v) => ({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
    }));
    expect(found, JSON.stringify(found, null, 2)).toEqual([]);
  });
}

for (const theme of ["dark", "light"] as const) {
  test(`axe: upload dialog in ${theme} has no violations`, async ({ page, context }) => {
    const library = AXE_PAGES[0];
    if (library === undefined) throw new Error("no library page");
    await context.addCookies([{ name: "ph_theme", value: theme, url: ORIGIN }]);
    await openPage(page, library);
    await page.locator("header").getByRole("button", { name: "Add", exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Add files" })).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const results = await new AxeBuilder({ page }).analyze();
    const found = results.violations.map((v) => ({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 5).map((n) => n.target.join(" ")),
    }));
    expect(found, JSON.stringify(found, null, 2)).toEqual([]);
  });
}
