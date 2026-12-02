import { execFile } from "node:child_process";
import { access, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { normalizeCronExpression } from "../scheduler/cron.js";

const exec = promisify(execFile);
const CHECKOUT_SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const BUN_SHA = "0c5077e51419868618aeaa5fe8019c62421857d6";
// Render Actions syntax literally without confusing it for JavaScript interpolation.
const actionsExpression = (expression: string): string => ["$", "{{ ", expression, " }}"].join("");

export type GenerateGitHubActionsWorkflowOptions = {
  repositoryRoot?: string;
  applicationDirectory?: string;
  workflowName?: string;
  workflowPath?: string;
  scheduleCron?: string;
  runner?: string;
};

export type GenerateGitHubActionsWorkflowResult = {
  path: string;
  applicationDirectory: string;
  unchanged: boolean;
};

const assertInside = (root: string, target: string, label: string) => {
  const path = resolve(root, target);
  const rel = relative(root, path);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error(label + " must stay inside the Git repository.");
  }
  return path;
};

const assertNoSymlink = async (root: string, target: string) => {
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch(() => undefined);
    if (info?.isSymbolicLink())
      throw new Error("Workflow path contains a symbolic link: " + current);
    if (info && current !== target && !info.isDirectory()) {
      throw new Error("Workflow path component is not a directory: " + current);
    }
  }
};

const gitRoot = async (start: string) => {
  try {
    const result = await exec("git", ["-C", start, "rev-parse", "--show-toplevel"]);
    return resolve(result.stdout.trim());
  } catch {
    throw new Error("Run init github-actions inside a Git repository, or pass --root.");
  }
};

const workflowContents = (
  appDirectory: string,
  installDirectory: string,
  scheduleCron: string,
  runner: "ubuntu-24.04" | "ubuntu-latest",
) => {
  const workdir = appDirectory === "." ? "." : "./" + appDirectory;
  const installDir = installDirectory === "." ? "." : "./" + installDirectory;
  return [
    "name: Payload database backup",
    `run-name: Payload backup ${actionsExpression("inputs.request_id || github.run_id")}`,
    "",
    "on:",
    "  schedule:",
    `    - cron: '${scheduleCron}'`,
    "  workflow_dispatch:",
    "    inputs:",
    "      request_id:",
    "        description: Stable request identifier; leave empty for a GitHub-generated identifier",
    "        required: false",
    "        type: string",
    "      retention:",
    "        description: Optional retention JSON supplied by a Payload-dispatched run",
    "        required: false",
    "        type: string",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  backup:",
    `    runs-on: ${runner}`,
    "    if: (github.event_name != 'schedule' || vars.PAYLOAD_BACKUPS_GITHUB_SCHEDULE == 'enabled') && (github.event_name == 'schedule' || github.ref == format('refs/heads/{0}', github.event.repository.default_branch))",
    "    steps:",
    "      - uses: actions/checkout@" + CHECKOUT_SHA + " # v7.0.1",
    "        with:",
    "          persist-credentials: false",
    "      - uses: oven-sh/setup-bun@" + BUN_SHA + " # v2.2.0",
    "        with:",
    "          bun-version: 1.4.5",
    "      - name: Install PostgreSQL 18 client",
    "        run: |",
    "          sudo apt-get update",
    "          sudo apt-get install --yes ca-certificates curl gnupg age",
    "          sudo install -d /usr/share/postgresql-common/pgdg",
    "          sudo curl --fail --silent --show-error --location https://www.postgresql.org/media/keys/ACCC4CF8.asc --output /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc",
    "          fingerprint=$(gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc | awk -F: '$1 == \"fpr\" { print $10; exit }')",
    '          test "$fingerprint" = B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8',
    "          sudo tee /etc/apt/sources.list.d/pgdg.sources >/dev/null <<'EOF'",
    "          Types: deb",
    "          URIs: https://apt.postgresql.org/pub/repos/apt",
    "          Suites: noble-pgdg",
    "          Architectures: amd64",
    "          Components: main",
    "          Signed-By: /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc",
    "          EOF",
    "          sudo apt-get update",
    "          sudo apt-get install --yes postgresql-client-18",
    '          echo "/usr/lib/postgresql/18/bin" >> "$GITHUB_PATH"',
    "      - name: Install application dependencies",
    "        run: bun install --frozen-lockfile",
    "        working-directory: " + JSON.stringify(installDir),
    "      - name: Create R2 backup",
    "        env:",
    `          PAYLOAD_BACKUPS_DATABASE_URL: ${actionsExpression("secrets.PAYLOAD_BACKUPS_DATABASE_URL")}`,
    `          PAYLOAD_BACKUPS_R2_ACCOUNT_ID: ${actionsExpression("secrets.PAYLOAD_BACKUPS_R2_ACCOUNT_ID")}`,
    `          PAYLOAD_BACKUPS_R2_BUCKET: ${actionsExpression("secrets.PAYLOAD_BACKUPS_R2_BUCKET")}`,
    `          PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID: ${actionsExpression("secrets.PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID")}`,
    `          PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY: ${actionsExpression("secrets.PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY")}`,
    `          PAYLOAD_BACKUPS_NAMESPACE: ${actionsExpression("vars.PAYLOAD_BACKUPS_NAMESPACE")}`,
    `          PAYLOAD_BACKUPS_RETENTION: ${actionsExpression("inputs.retention || vars.PAYLOAD_BACKUPS_RETENTION")}`,
    `          PAYLOAD_BACKUPS_MAX_BYTES: ${actionsExpression("vars.PAYLOAD_BACKUPS_MAX_BYTES")}`,
    `          PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS: ${actionsExpression("secrets.PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS")}`,
    `          PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY: ${actionsExpression("vars.PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY")}`,
    `          PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY: ${actionsExpression("secrets.PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY")}`,
    `          BACKUP_REQUEST_ID: ${actionsExpression("inputs.request_id || github.run_id")}`,
    '        run: bun run payload-backups create --occurrence-key "$BACKUP_REQUEST_ID"',
    "        working-directory: " + JSON.stringify(workdir),
    "",
  ].join("\n");
};

/** Writes a safe, pinned, non-destructive workflow scaffold under the consuming repository root. */
export const generateGitHubActionsWorkflow = async (
  options: GenerateGitHubActionsWorkflowOptions = {},
): Promise<GenerateGitHubActionsWorkflowResult> => {
  const start = resolve(options.repositoryRoot ?? process.cwd());
  const root = await gitRoot(start);
  const app = assertInside(root, options.applicationDirectory ?? ".", "Application directory");
  const appRelative = relative(root, app).split(sep).join("/") || ".";
  await assertNoSymlink(root, app);
  await access(app);
  await access(join(app, "package.json")).catch(() => {
    throw new Error("Application directory must contain package.json.");
  });
  const rootLock = await Promise.any([
    access(join(root, "bun.lock")),
    access(join(root, "bun.lockb")),
  ]).then(
    () => true,
    () => false,
  );
  const installDirectory = rootLock ? "." : relative(root, app).split(sep).join("/") || ".";
  if (!rootLock) {
    const appLock = await Promise.any([
      access(join(app, "bun.lock")),
      access(join(app, "bun.lockb")),
    ]).then(
      () => true,
      () => false,
    );
    if (!appLock) {
      throw new Error(
        "Commit bun.lock or bun.lockb at the repository root or application directory.",
      );
    }
  }

  const defaultName = options.workflowName ?? "payload-backups.yml";
  const name =
    defaultName.endsWith(".yaml") || defaultName.endsWith(".yml")
      ? defaultName
      : defaultName + ".yml";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(name)) {
    throw new Error("Workflow name must be a simple .yml or .yaml file name.");
  }
  const requested = options.workflowPath ?? join(".github", "workflows", name);
  const normalized = requested.split(sep).join("/");
  if (!/^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(normalized)) {
    throw new Error("Workflow path must name a file under .github/workflows/.");
  }
  const destination = assertInside(root, normalized, "Workflow path");
  await assertNoSymlink(root, destination);
  const scheduleCron = normalizeCronExpression(options.scheduleCron ?? "17 3 * * *");
  const runner = options.runner ?? "ubuntu-24.04";
  if (runner !== "ubuntu-24.04" && runner !== "ubuntu-latest") {
    throw new Error(
      "Runner must be ubuntu-24.04 or ubuntu-latest; ubuntu-slim cannot install the required PostgreSQL tools without elevated privileges.",
    );
  }
  const content = workflowContents(appRelative, installDirectory, scheduleCron, runner);
  await mkdir(dirname(destination), { recursive: true });
  try {
    await writeFile(destination, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
    return { path: destination, applicationDirectory: appRelative, unchanged: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = await readFile(destination, "utf8");
    if (existing === content) {
      return { path: destination, applicationDirectory: appRelative, unchanged: true };
    }
    throw new Error("Workflow already exists and was left unchanged: " + destination);
  }
};
