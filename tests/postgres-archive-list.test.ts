import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { listPostgresArchive } from "../src/adapters/database/postgres.js";

const exec = promisify(execFile);

test("archive listing streams large pg_restore output without truncation", async () => {
  const work = await mkdtemp(join(tmpdir(), "payload-backups-archive-list-"));
  const executable = join(work, "pg_restore");
  const previousPath = process.env.PATH;
  try {
    await writeFile(
      executable,
      '#!/bin/sh\ni=0\nwhile [ "$i" -lt 25000 ]; do printf \' 1234; 0 0 TABLE DATA public entry_%s postgres\\n\' "$i"; i=$((i + 1)); done\n',
    );
    await chmod(executable, 0o755);
    process.env.PATH = `${work}${delimiter}${previousPath ?? ""}`;
    await expect(exec("pg_restore", ["--list", "synthetic.dump"])).rejects.toMatchObject({
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
    await expect(listPostgresArchive("synthetic.dump")).resolves.toBe(25_000);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await rm(work, { recursive: true, force: true });
  }
});
