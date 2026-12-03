import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { generateGitHubActionsWorkflow } from "../src/github/generator.js";

type EventContext = {
  eventName: string;
  scheduleEnabled?: string;
  ref?: string;
  defaultBranch?: string;
};

const workflowCondition = (workflow: string) => {
  const match = workflow.match(/^ {4}if: (.+)$/m);
  if (!match) throw new Error("Generated backup job is missing its condition.");
  return match[1];
};

const evaluateCondition = (condition: string, context: EventContext) =>
  runInNewContext(condition, {
    github: {
      event_name: context.eventName,
      ref: context.ref ?? "refs/heads/main",
      event: { repository: { default_branch: context.defaultBranch ?? "main" } },
    },
    // GitHub's vars context resolves an unset variable to the empty string.
    vars: { PAYLOAD_BACKUPS_GITHUB_SCHEDULE: context.scheduleEnabled ?? "" },
    format: (template: string, ...values: string[]) =>
      template.replace(/\{(\d+)\}/g, (_match, index: string) => values[Number(index)] ?? ""),
  });

describe("generated GitHub schedule execution condition", () => {
  test("evaluates real event contexts and keeps schedule/manual execution on one backup path", async () => {
    const root = await mkdtemp(join(tmpdir(), "pb-github-schedule-context-"));
    try {
      await mkdir(root, { recursive: true });
      await writeFile(join(root, "package.json"), '{"name":"schedule-context-fixture"}\n');
      await writeFile(join(root, "bun.lock"), '{"lockfileVersion":1,"workspaces":{}}\n');
      await Bun.spawn(["git", "-C", root, "init"], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;

      const generated = await generateGitHubActionsWorkflow({ repositoryRoot: root });
      const workflow = await readFile(generated.path, "utf8");
      const condition = workflowCondition(workflow);

      expect(
        evaluateCondition(condition, { eventName: "schedule", scheduleEnabled: "enabled" }),
      ).toBe(true);
      expect(
        evaluateCondition(condition, { eventName: "schedule", scheduleEnabled: "disabled" }),
      ).toBe(false);
      expect(evaluateCondition(condition, { eventName: "schedule" })).toBe(false);
      expect(evaluateCondition(condition, { eventName: "workflow_dispatch" })).toBe(true);
      // Payload dispatch is workflow_dispatch on the configured default branch too.
      expect(evaluateCondition(condition, { eventName: "workflow_dispatch" })).toBe(true);
      expect(
        evaluateCondition(condition, {
          eventName: "workflow_dispatch",
          ref: "refs/heads/untrusted-branch",
        }),
      ).toBe(false);

      expect(workflow).toContain("workflow_dispatch:");
      expect(workflow).toContain("cron: '17 3 * * *'");
      expect(workflow).toContain(
        'run: bun run payload-backups create --occurrence-key "$BACKUP_REQUEST_ID"',
      );
      for (const name of [
        "PAYLOAD_BACKUPS_DATABASE_URL",
        "PAYLOAD_BACKUPS_R2_ACCOUNT_ID",
        "PAYLOAD_BACKUPS_R2_BUCKET",
        "PAYLOAD_BACKUPS_R2_ACCESS_KEY_ID",
        "PAYLOAD_BACKUPS_R2_SECRET_ACCESS_KEY",
        "PAYLOAD_BACKUPS_NAMESPACE",
        "PAYLOAD_BACKUPS_RETENTION",
        "PAYLOAD_BACKUPS_ENCRYPTION_RECIPIENTS",
        "PAYLOAD_BACKUPS_MANIFEST_PUBLIC_KEY",
        "PAYLOAD_BACKUPS_MANIFEST_PRIVATE_KEY",
      ]) {
        expect(workflow).toContain(`${name}:`);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
