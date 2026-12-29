// The upload dialog keeps Tab and Shift+Tab inside it (#487). The page
// behind the open dialog is inert, but inert alone does not keep focus in:
// Tab from the dialog's last control would go on to the browser's own
// controls, out of the dialog. This walks a real browser's Tab order, which
// jsdom cannot show (it does not move focus on Tab, so the unit tests can
// only check the dialog's own key handling). Tab is pressed more times than
// the dialog has stops, and focus must be inside the dialog after every
// press; Shift+Tab on Choose files, the first stop, goes to Upload, the last.
import { expect, test } from "@playwright/test";
import { ALL_PAGES, openPage } from "../support/pages.js";

const LIBRARY = ALL_PAGES[0];

test("the upload dialog keeps Tab and Shift+Tab inside it", async ({ page }) => {
  if (LIBRARY === undefined) throw new Error("no library page");
  await openPage(page, LIBRARY);
  await page.locator("header").getByRole("button", { name: "Add", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add files" });
  await expect(dialog).toBeVisible();

  for (let press = 1; press <= 12; press += 1) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(
      () => (document.activeElement?.closest('[role="dialog"]') ?? null) !== null,
    );
    expect(inside, `focus is inside the dialog after Tab ${press}`).toBe(true);
  }

  await dialog.getByRole("button", { name: "Choose files" }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: /^Upload/ })).toBeFocused();
});
