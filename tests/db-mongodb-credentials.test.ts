import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mongoAdapter } from "../src/adapters/database/mongodb.js";

/**
 * Proves the credential path with a real child process: a fake `mongodump` on PATH records its
 * argv and the permissions and content of the config file it is given. Nothing here reaches a
 * MongoDB server. The archive it writes is intentionally invalid, so the dump fails after the
 * tool call, which is the point at which the credential check has already been observed.
 */
describe("MongoDB credentials stay out of process arguments", () => {
  let dir: string;
  const password = "s3cret-Pw-For-Test-9f2";
  const uri = `mongodb://app:${password}@db.example.test:27017/app_db?authSource=admin`;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "pb-mongo-cred-"));
    const bin = join(dir, "bin");
    await Bun.$`mkdir -p ${bin}`;
    const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "mongodump version: 100.0.0-fake"; exit 0; fi
printf '%s\\n' "$@" > "${dir}/argv.txt"
cfg=""; prev=""; out=""
for a in "$@"; do
  if [ "$prev" = "--config" ]; then cfg="$a"; fi
  case "$a" in --archive=*) out="\${a#--archive=}";; esac
  prev="$a"
done
stat -c %a "$cfg" > "${dir}/mode.txt"
cp "$cfg" "${dir}/config-copy.yaml"
printf 'not-a-gzip-archive' > "$out"
exit 0
`;
    await writeFile(join(bin, "mongodump"), script, { mode: 0o755 });
    process.env.PATH = `${bin}:${process.env.PATH}`;
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("the URI and password are passed through a 0600 config file, never in argv", async () => {
    const adapter = mongoAdapter();
    await expect(
      adapter.dump({ connectionString: uri }, join(dir, "out.archive.gz"), {
        acknowledgeImpact: "requires-quiesced-writes",
      }),
    ).rejects.toThrow();

    const argv = await readFile(join(dir, "argv.txt"), "utf8");
    expect(argv).toContain("--config");
    expect(argv).not.toContain(password);
    expect(argv).not.toContain("mongodb://");

    expect((await readFile(join(dir, "mode.txt"), "utf8")).trim()).toBe("600");
    const config = await readFile(join(dir, "config-copy.yaml"), "utf8");
    expect(config).toContain(password);
    expect(config).toContain("uri:");
  });

  test("the config file is removed after the tool exits, including on failure", async () => {
    const configPath = (await readFile(join(dir, "argv.txt"), "utf8"))
      .split("\n")
      .find((line) => line.endsWith("connection.yaml"));
    const recorded = (await readFile(join(dir, "argv.txt"), "utf8")).split("\n");
    const cfgIndex = recorded.indexOf("--config");
    const cfgPath = recorded[cfgIndex + 1] ?? configPath;
    expect(cfgPath).toBeDefined();
    await expect(stat(cfgPath!)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("errors never echo the connection string", async () => {
    const adapter = mongoAdapter();
    const error = await adapter
      .dump({ connectionString: uri }, join(dir, "out2.archive.gz"), {
        acknowledgeImpact: "requires-quiesced-writes",
      })
      .then(
        () => "",
        (e: unknown) => (e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e)),
      );
    expect(error).not.toContain(password);
  });

  test("a config directory orphaned by a killed run is swept; a recent one is kept", async () => {
    const stale = await mkdtemp(join(tmpdir(), "payload-backups-mongo-"));
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    await utimes(stale, old, old);
    const recent = await mkdtemp(join(tmpdir(), "payload-backups-mongo-"));
    try {
      await mongoAdapter()
        .dump({ connectionString: uri }, join(dir, "sweep.archive.gz"), {
          acknowledgeImpact: "requires-quiesced-writes",
        })
        .catch(() => undefined);
      await expect(stat(stale)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(recent)).isDirectory()).toBe(true);
    } finally {
      await rm(stale, { recursive: true, force: true });
      await rm(recent, { recursive: true, force: true });
    }
  });
});
