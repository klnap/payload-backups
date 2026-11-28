import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { type ConsoleMessage, expect, type Page, test } from "@playwright/test";

/** Browser checks against the running fixture. The admin is created by scripts/seed.ts. */

const ADMIN = { email: "admin@fixture.test", password: "fixture-admin-password-1" };
const EDITOR = { email: "editor@fixture.test", password: "fixture-editor-password-1" };
const RECIPIENT = "ops@fixture.test";

test.describe.configure({ mode: "serial" });
// Payload shows the navigation as an open sidebar only from a wide viewport.
test.use({ viewport: { width: 1600, height: 1000 } });

let consoleErrors: string[] = [];
/** Browsers log every failed request. Denied requests are expected in the editor test and counted there. */
let deniedRequests = 0;
const DENIED = /status of 403 \(Forbidden\)/;

test.beforeEach(async ({ page }) => {
  consoleErrors = [];
  deniedRequests = 0;
  page.on("console", (message: ConsoleMessage) => {
    if (message.type() !== "error") return;
    if (DENIED.test(message.text())) deniedRequests += 1;
    else consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(`pageerror: ${error.message}`));
});

test.afterEach(() => {
  expect(consoleErrors, "console errors during the test").toEqual([]);
});

const signIn = async (page: Page, user: typeof ADMIN) => {
  await page.goto("/admin/login");
  await page.locator("#field-email").fill(user.email);
  await page.locator("#field-password").fill(user.password);
  await page.getByRole("button", { name: /login/i }).click();
  await page.waitForURL((url) => !url.pathname.endsWith("/login"));
};

const setTheme = async (page: Page, theme: "light" | "dark") => {
  await page.addInitScript((value) => window.localStorage.setItem("payload-theme", value), theme);
};

const openBackups = async (page: Page) => {
  await page.goto("/admin/backups");
  await expect(page.getByRole("heading", { level: 1, name: "Backups" })).toBeVisible();
};

test("the Backups navigation link opens the view", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await page.goto("/admin");
  await page.getByRole("link", { name: "Backups", exact: true }).first().click();
  await expect(page).toHaveURL(/\/admin\/backups$/);
  await expect(page.getByRole("heading", { level: 1, name: "Backups" })).toBeVisible();
});

test("the health section and status fields are rendered", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  await expect(page.getByRole("heading", { level: 2, name: "Health" })).toBeVisible();
  await expect(page.getByText("Unknown", { exact: true })).toBeVisible();
  for (const label of [
    "Last successful snapshot",
    "Last attempt",
    "Next scheduled run",
    "Storage provider",
    "Database engine",
    "Usage",
    "Remaining capacity",
    "Retention policy",
    "Scheduler",
    "Runner",
    "Encryption",
  ]) {
    await expect(page.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(page.getByText("not configured", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("No budget configured", { exact: false }).first()).toBeVisible();
});

test("create backup queues a job and a snapshot appears", async ({ page }) => {
  test.setTimeout(240_000);
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  await page.getByRole("button", { name: "Create backup" }).click();
  await expect(page.getByText("Backup queued", { exact: false })).toBeVisible();
  await expect(page.getByText(/queued|processing|completed/).first()).toBeVisible();

  const rows = page.locator("tbody tr");
  await expect(rows.first()).toBeVisible({ timeout: 180_000 });
  await expect(page.getByText("committed snapshot(s), newest first")).toBeVisible();
});

test("download, verify, pin and unpin act on the snapshot", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  const row = page.locator("tbody tr").first();
  await expect(row).toBeVisible();

  const download = page.waitForEvent("download");
  await row.getByRole("link", { name: /^Download / }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/\.dump$/);

  await row.getByRole("button", { name: "Verify" }).click();
  await expect(page.getByText("verified.", { exact: false })).toBeVisible();

  await row.getByRole("button", { name: "Pin" }).click();
  await expect(page.getByText("Snapshot pinned.")).toBeVisible();
  await expect(
    page.locator("tbody tr").first().getByRole("button", { name: "Unpin" }),
  ).toBeVisible();

  await page.locator("tbody tr").first().getByRole("button", { name: "Unpin" }).click();
  await expect(page.getByText("Snapshot unpinned.")).toBeVisible();
  await expect(page.locator("tbody tr").first().getByRole("button", { name: "Pin" })).toBeVisible();
});

test("preview cleanup shows the planned removals and bytes reclaimed", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  await page.getByRole("button", { name: "Preview cleanup" }).click();
  await expect(
    page.getByText(/Retention would remove \d+ snapshot\(s\), reclaiming/),
  ).toBeVisible();
});

test("notification settings save and send a rate-limited test email to the spy transport", async ({
  page,
}) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  // Settings load from the server. Wait for the network to settle so that a late load cannot overwrite the input.
  await expect(page.getByRole("button", { name: "Save notification settings" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  const recipients = page.getByLabel("Recipients (one email per line)");
  await recipients.fill(RECIPIENT);
  await page.getByLabel("backup-completed").check();
  await page.getByRole("button", { name: "Save notification settings" }).click();
  await expect(page.getByText("Notification settings saved.")).toBeVisible();

  await page.getByRole("button", { name: "Send test email" }).click();
  await expect(page.getByText("Test email sent.")).toBeVisible();
  const mailLog = process.env.MAIL_LOG;
  if (mailLog) {
    expect(readFileSync(mailLog, "utf8")).toContain(RECIPIENT);
  }

  await page.getByRole("button", { name: "Send test email" }).click();
  await expect(page.getByText("A test email was sent recently", { exact: false })).toBeVisible();
});

test("keyboard users reach and operate the main controls", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  const create = page.getByRole("button", { name: "Create backup" });
  await expect(create).toBeEnabled();
  await create.focus();
  await expect(create).toBeFocused();
  await page.keyboard.press("Tab");
  const focusedTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
  expect(focusedTag).not.toBe("BODY");

  await page.getByRole("button", { name: "Preview cleanup" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Retention would remove/)).toBeVisible();
});

test("the view renders in dark and light themes without errors", async ({ page }) => {
  await signIn(page, ADMIN);
  const backgrounds: Record<string, string> = {};
  for (const theme of ["dark", "light"] as const) {
    // Payload reads the theme from a cookie during server rendering and from localStorage on the client.
    await page
      .context()
      .addCookies([{ name: "payload-theme", value: theme, url: "http://localhost:3100" }]);
    await page.evaluate((value) => window.localStorage.setItem("payload-theme", value), theme);
    await openBackups(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.getByRole("heading", { level: 2, name: "Health" })).toBeVisible();
    // Payload's theme variables change with the theme. The page background is transparent.
    backgrounds[theme] = await page.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--theme-bg").trim(),
    );
  }
  expect(backgrounds.dark).toBeTruthy();
  expect(backgrounds.dark).not.toEqual(backgrounds.light);
});

test.describe("snapshot history and delete", () => {
  // Newest first. The real backup from the create test is newest; these 25 are older (October 2026).
  let seeded: string[] = [];
  const PAGE_ONE_SEEDS = 9;
  const PINNED_ID_INDEX = 12;

  test.beforeAll(() => {
    const out = execFileSync("bun", ["e2e/seed-snapshots.ts"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: process.env,
    });
    seeded = (JSON.parse(out) as { ids: string[] }).ids;
  });

  const rowIds = async (page: Page) => page.locator("tbody tr code").allTextContents();
  const row = (page: Page, id: string) => page.locator("tbody tr").filter({ hasText: id });

  test("the history pages forward and back with ordered, complete pages", async ({ page }) => {
    await setTheme(page, "light");
    await signIn(page, ADMIN);
    await openBackups(page);
    await expect(page.getByText("26 committed snapshot(s), newest first")).toBeVisible();
    await expect(page.getByText("Page 1 of 3")).toBeVisible();
    const pageOne = await rowIds(page);
    expect(pageOne).toHaveLength(10);
    expect(pageOne.slice(1)).toEqual(seeded.slice(0, PAGE_ONE_SEEDS));

    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByText("Page 2 of 3")).toBeVisible();
    await expect
      .poll(() => rowIds(page))
      .toEqual(seeded.slice(PAGE_ONE_SEEDS, PAGE_ONE_SEEDS + 10));

    await page.getByRole("button", { name: "Previous page" }).click();
    await expect(page.getByText("Page 1 of 3")).toBeVisible();
    await expect.poll(() => rowIds(page)).toEqual(pageOne);

    await page.getByRole("button", { name: "Next page" }).click();
    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByText("Page 3 of 3")).toBeVisible();
    await expect.poll(() => rowIds(page)).toEqual(seeded.slice(PAGE_ONE_SEEDS + 10));
    await expect(page.getByRole("button", { name: "Next page" })).toBeDisabled();
  });

  test("a pinned snapshot shows its refusal, and the Delete action is disabled", async ({
    page,
  }) => {
    await setTheme(page, "light");
    await signIn(page, ADMIN);
    await openBackups(page);
    await page.getByRole("button", { name: "Next page" }).click();
    const pinned = row(page, seeded[PINNED_ID_INDEX]);
    await expect(pinned.getByText("Pinned. Unpin the snapshot before deleting it.")).toBeVisible();
    await expect(pinned.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
  });

  test("the newest three snapshots show the retention reason and no enabled Delete", async ({
    page,
  }) => {
    await setTheme(page, "light");
    await signIn(page, ADMIN);
    await openBackups(page);
    const second = row(page, seeded[0]);
    await expect(
      second.getByText("One of the 3 newest snapshots. Retention always keeps it."),
    ).toBeVisible();
    await expect(second.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();
  });

  test("Escape cancels the confirmation, which opens with Cancel focused", async ({ page }) => {
    await setTheme(page, "light");
    await signIn(page, ADMIN);
    await openBackups(page);
    await page.getByRole("button", { name: "Next page" }).click();
    await page.getByRole("button", { name: "Next page" }).click();
    const oldest = seeded[seeded.length - 1];
    const target = row(page, oldest);
    await target.getByRole("button", { name: "Pin", exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(target.getByRole("button", { name: "Delete", exact: true })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Delete snapshot?" })).toBeVisible();
    const dialog = page.locator(".confirmation-modal");
    await expect(dialog).toContainText(`Snapshot: ${oldest}`);
    await expect(dialog).toContainText("Namespace: fixture/admin");
    await expect(dialog).toContainText("Created:");
    await expect(dialog).toContainText("Size:");
    await expect(dialog).toContainText("This action is irreversible.");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "Delete snapshot?" })).toBeHidden();
    await expect(page.locator("tbody tr")).toHaveCount(6);
  });

  test("the keyboard alone deletes the oldest unpinned snapshot and refreshes the list", async ({
    page,
  }) => {
    await setTheme(page, "light");
    await signIn(page, ADMIN);
    await openBackups(page);
    await page.getByRole("button", { name: "Next page" }).click();
    await page.getByRole("button", { name: "Next page" }).click();
    const oldest = seeded[seeded.length - 1];
    const target = row(page, oldest);
    await target.getByRole("button", { name: "Pin", exact: true }).focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(page.getByText(`Snapshot ${oldest} deleted.`)).toBeVisible();
    await expect(page.getByText("25 committed snapshot(s), newest first")).toBeVisible();
    await expect(page.getByText("Page 3 of 3")).toBeVisible();
    expect(await rowIds(page)).not.toContain(oldest);
    await expect(page.locator("tbody tr")).toHaveCount(5);
  });
});

test("an editor sees a denial in the view and at the API", async ({ page, request }) => {
  await setTheme(page, "light");
  await signIn(page, EDITOR);
  await page.goto("/admin/backups");
  await expect(
    page
      .getByText("Access denied. Your account lacks the backup permission.", { exact: false })
      .first(),
  ).toBeVisible();
  expect(deniedRequests).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Create backup" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);

  const login = await request.post("/api/users/login", { data: EDITOR });
  const token = ((await login.json()) as { token: string }).token;
  const status = await request.get("/api/payload-backups/status", {
    headers: { Authorization: `JWT ${token}` },
  });
  expect(status.status()).toBe(403);
});
