import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type TestIdentity = { identity: string; recipient: string };

/** Generates an age identity with the reference age-keygen binary. `identity` is the secret file text. */
export const generateIdentity = async (dir: string, name: string): Promise<TestIdentity> => {
  const file = join(dir, `${name}.txt`);
  await run("age-keygen", ["-o", file]);
  const identity = await readFile(file, "utf8");
  const recipient = /^# public key: (age1\S+)$/m.exec(identity)?.[1];
  if (!recipient) throw new Error("age-keygen output has no public key line.");
  return { identity, recipient };
};
