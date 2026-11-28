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

test("delete is shown as unavailable with its reason", async ({ page }) => {
  await setTheme(page, "light");
  await signIn(page, ADMIN);
  await openBackups(page);
  const del = page.locator("tbody tr").first().getByRole("button", { name: "Delete" });
  await expect(del).toBeDisabled();
  await expect(page.getByText("Delete is unavailable", { exact: false })).toBeVisible();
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

  const login = await request.post("/api/users/login", { data: EDITOR });
  const token = ((await login.json()) as { token: string }).token;
  const status = await request.get("/api/payload-backups/status", {
    headers: { Authorization: `JWT ${token}` },
  });
  expect(status.status()).toBe(403);
});
