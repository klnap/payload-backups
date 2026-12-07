import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withWorkDir } from "../../src/core/workspace.js";

/**
 * An independent process that owns a workspace until its stdin closes or sends a line.
 * Prints the workspace path once the plaintext file exists.
 */
await withWorkDir(async (dir) => {
  await writeFile(join(dir, "database.dump"), "plaintext");
  console.log(dir);
  for await (const _ of console) break;
});
