import {
  defineBackupTriggerProvider,
  type BackupTriggerProvider,
  type ScheduleSpec,
} from "../core/scheduler.js";
import { assertNamespace } from "../core/storage.js";
import { normalizeCronExpression } from "./cron.js";

const validate = (spec: ScheduleSpec & { command: readonly string[] }) => {
  const cron = normalizeCronExpression(spec.cron);
  assertNamespace(spec.namespace);
  const hasControlCharacters = (value: string) => {
    for (const character of value) {
      const code = character.codePointAt(0);
      if (
        code !== undefined &&
        (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029)
      ) {
        return true;
      }
    }
    return false;
  };
  if (
    !spec.namespace ||
    spec.command.length === 0 ||
    spec.command.some((part) => !part || hasControlCharacters(part))
  ) {
    throw new TypeError("A trigger requires a namespace and a non-empty execution command.");
  }
  return cron;
};

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const cronEscape = (value: string) => value.replaceAll("\\", "\\\\").replaceAll("%", "\\%");

/** Generates a crontab entry; it never edits the current user's crontab. */
export const localCronBackupTrigger = (): BackupTriggerProvider =>
  defineBackupTriggerProvider<BackupTriggerProvider>({
    name: "local-cron",
    capabilities: ["recurring", "native-configuration"],
    generate(spec) {
      const cron = validate(spec);
      return {
        configuration: `${cron} ${cronEscape(spec.command.map(shellQuote).join(" "))} --occurrence-key "schedule:$(date -u +\\%Y\\%m\\%dT\\%H\\%M)"`,
        instructions: [
          "Review the generated line and add it to the service account's crontab with crontab -e.",
          "Run init local from the application root; the generated command uses that installation's absolute node_modules/.bin path and the current JavaScript runtime.",
          "Provide database and storage credentials through the service account's protected environment; do not put secrets in the crontab line.",
        ],
      };
    },
  });

/** A provider helper for GitHub Actions workflow generation and explicit composition. */
export const githubActionsBackupTrigger = (): BackupTriggerProvider =>
  defineBackupTriggerProvider<BackupTriggerProvider>({
    name: "github-actions",
    capabilities: ["recurring", "manual", "native-configuration"],
    generate(spec) {
      const cron = validate(spec);
      return {
        configuration: `on:\n  schedule:\n    - cron: '${cron}'\n  workflow_dispatch: {}`,
        instructions: [
          "Place this schedule under the workflow's on key and keep workflow_dispatch enabled.",
          "GitHub evaluates scheduled workflows in UTC on the default branch and may delay or drop runs during high load.",
        ],
      };
    },
  });
