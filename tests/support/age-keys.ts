import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type TestIdentity = { identity: string; recipient: string };

/** True when age-keygen can generate post-quantum keys (age 1.3 or later); PQ is the default from 1.4. */
export const ageSupportsPostQuantum = async (): Promise<boolean> => {
  const { stdout, stderr } = await run("age-keygen", ["--help"]).catch(
    (error: { stdout?: string; stderr?: string }) => ({
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? "",
    }),
  );
  return `${stdout}${stderr}`.includes("-pq");
};

/**
 * Generates an age identity with the reference age-keygen binary. `identity` is the secret file
 * text. The key is classic X25519 unless `postQuantum` is set, whatever the age version's default.
 */
export const generateIdentity = async (
  dir: string,
  name: string,
  options: { postQuantum?: boolean } = {},
): Promise<TestIdentity> => {
  const file = join(dir, `${name}.txt`);
  const modern = await ageSupportsPostQuantum();
  const flags = modern ? [options.postQuantum ? "-pq" : "-pq=false"] : [];
  if (options.postQuantum && !modern) throw new Error("age-keygen does not support -pq.");
  await run("age-keygen", [...flags, "-o", file]);
  const identity = await readFile(file, "utf8");
  const recipient = /^# public key: (age1\S+)$/m.exec(identity)?.[1];
  if (!recipient) throw new Error("age-keygen output has no public key line.");
  return { identity, recipient };
};
