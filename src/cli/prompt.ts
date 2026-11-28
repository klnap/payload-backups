import { createInterface } from "node:readline/promises";

/** Usage errors and refusals. The CLI exits with code 2 for these. */
export class UsageError extends Error {}

export const isInteractive = (): boolean => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const ask = async (question: string): Promise<string> => {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
};

/**
 * Gates a destructive action. Without a terminal, the action needs `--yes`. `--yes` skips only the
 * prompt. With `expected`, the operator must type that exact text. Without it, only "y" or "yes"
 * confirms, and an empty answer means No.
 */
export const confirmAction = async (options: {
  yes: boolean;
  question: string;
  expected?: string;
  interactive?: boolean;
  ask?: (question: string) => Promise<string>;
}): Promise<void> => {
  if (options.yes) return;
  if (!(options.interactive ?? isInteractive())) {
    throw new UsageError(
      "Confirmation required, but no terminal is attached. Run in a terminal, or pass --yes in scripts. Nothing changed.",
    );
  }
  const answer = (await (options.ask ?? ask)(options.question)).trim();
  const confirmed =
    options.expected !== undefined ? answer === options.expected : /^(y|yes)$/i.test(answer);
  if (!confirmed) throw new UsageError("Not confirmed. Nothing changed.");
};
