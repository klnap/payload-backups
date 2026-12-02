import { describe, expect, test } from "bun:test";
import { defineBackupTriggerProvider } from "../src/core/scheduler.js";
import { githubActionsBackupTrigger, localCronBackupTrigger } from "../src/scheduler/providers.js";

describe("native trigger providers", () => {
  test("local provider renders cron without mutating crontab and safely quotes command arguments", () => {
    const result = localCronBackupTrigger().generate({
      cron: "17 3 * * *",
      namespace: "acme/prod",
      command: ["/usr/local/bin/payload-backups", "create", "a b", "'quoted'", "100%", "a\\%b"],
    });
    expect(result.configuration).toContain("17 3 * * *");
    expect(result.configuration).toContain("'a b'");
    expect(result.configuration).toContain(`''${"\\".repeat(2)}''quoted'${"\\".repeat(2)}'''`);
    expect(result.configuration).toContain("100\\%");
    expect(result.configuration).toContain(`a${"\\".repeat(3)}%b`);
    expect(result.configuration).toContain("--occurrence-key");
    expect(result.instructions.join(" ")).toContain("crontab -e");
  });

  test("rejects newline injection in cron expressions and command arguments", () => {
    const provider = localCronBackupTrigger();
    expect(() =>
      provider.generate({ cron: "* * * * *\n* * * * *", namespace: "acme/prod", command: ["run"] }),
    ).toThrow("single line");
    expect(() =>
      provider.generate({
        cron: "* * * * *",
        namespace: "acme/prod",
        command: ["run\n* * * * * evil"],
      }),
    ).toThrow("non-empty execution command");
  });

  test("normalizes whitespace in generated cron configuration", () => {
    const local = localCronBackupTrigger().generate({
      cron: "  17\t3   * * *  ",
      namespace: "acme/prod",
      command: ["run"],
    });
    expect(local.configuration.startsWith("17 3 * * * ")).toBe(true);
  });

  test("GitHub provider keeps native schedule and manual trigger configuration", () => {
    const result = githubActionsBackupTrigger().generate({
      cron: "0 */6 * * *",
      namespace: "acme/prod",
      command: ["payload-backups", "create"],
    });
    expect(result.configuration).toContain("cron: '0 */6 * * *'");
    expect(result.configuration).toContain("workflow_dispatch");
    expect(() =>
      githubActionsBackupTrigger().generate({
        cron: "17 3 * * *\n  workflow_dispatch: false",
        namespace: "acme/prod",
        command: ["run"],
      }),
    ).toThrow("single line");
  });

  test("custom provider names and capability values remain open", () => {
    const provider = defineBackupTriggerProvider<
      import("../src/core/scheduler.js").BackupTriggerProvider
    >({
      name: "vendor.trigger.v1",
      capabilities: ["recurring", "custom-capability"],
      generate: () => ({ configuration: "custom", instructions: [] }),
    });
    expect(
      provider.generate({ cron: "* * * * *", namespace: "acme/prod", command: ["run"] })
        .configuration,
    ).toBe("custom");
  });
});
