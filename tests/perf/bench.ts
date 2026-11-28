import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";

// Opt-in performance workload. Not part of `bun test`. Usage (repository root):
//   PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres \
//   PERF_CLI=<installed payload-backups bin> PERF_NODE=<node >=26.13.1 binary> \
//   PERF_SCRATCH=<scratch dir> bun tests/perf/bench.ts <small|medium> <trials> [seconds]
// Each trial runs the Payload fixture (tests/perf-fixture/server.ts) under a fixed-concurrency load.
// Baseline trials run no backup. Backup trials run the installed CLI `create` during the load, then
// `verify` and `restore` into an empty database after the load. Results are appended as JSON lines.
const [label, trialsArg, secondsArg] = process.argv.slice(2);
const adminUrl = process.env.PERF_ADMIN_URL;
const cli = process.env.PERF_CLI;
const node = process.env.PERF_NODE;
const scratch = process.env.PERF_SCRATCH;
if (!label || !trialsArg || !adminUrl || !cli || !node || !scratch) {
  throw new Error(
    "usage: bench.ts <label> <trials> [seconds] (PERF_ADMIN_URL, PERF_CLI, PERF_NODE, PERF_SCRATCH)",
  );
}
const trials = Number(trialsArg);
const seconds = Number(secondsArg ?? 60);
const WARMUP_MS = 5_000;
const BACKUP_AT_MS = 15_000;
const CONCURRENCY = 8;
const PORT = 3300;
const repo = join(import.meta.dir, "..", "..");
const database = `e_perf_${label}`;
const databaseUrl = (name: string) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const admin = new Bun.SQL(adminUrl);
const clock = () => performance.now();
const percentile = (sorted: number[], p: number) =>
  sorted.length === 0
    ? NaN
    : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
const ticksToSeconds = (ticks: number) => ticks / 100;

/** utime + stime in seconds for a process, or 0 when it has exited. */
const cpuSeconds = async (pid: number) => {
  try {
    const fields = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1].split(" ");
    return ticksToSeconds(Number(fields[11]) + Number(fields[12]));
  } catch {
    return 0;
  }
};
/** VmRSS and VmHWM in MiB. */
const memoryMiB = async (pid: number) => {
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    const read = (key: string) =>
      Number(status.match(new RegExp(`${key}:\\s+(\\d+)`))?.[1] ?? 0) / 1024;
    return { rss: read("VmRSS"), hwm: read("VmHWM") };
  } catch {
    return { rss: 0, hwm: 0 };
  }
};
/** Bytes in a directory tree. */
const treeBytes = async (dir: string): Promise<number> => {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await treeBytes(path) : (await stat(path)).size;
  }
  return total;
};

const waitHealthy = async () => {
  for (let i = 0; i < 300; i += 1) {
    try {
      if ((await fetch(`http://localhost:${PORT}/health`)).ok) return;
    } catch {
      // not listening yet
    }
    await Bun.sleep(200);
  }
  throw new Error("server did not become healthy");
};

const runCli = async (args: string[], env: Record<string, string>) => {
  const started = clock();
  const proc = Bun.spawn([node, cli, ...args], {
    env: { ...process.env, ...env, TMPDIR: join(scratch, "tmp") },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, seconds: (clock() - started) / 1000, out, err };
};

const runTrial = async (condition: "baseline" | "backup", trial: number) => {
  const storageDir = join(scratch, `storage-${label}-${condition}-${trial}`);
  const tmpDir = join(scratch, "tmp");
  await mkdir(storageDir, { recursive: true });
  await mkdir(tmpDir, { recursive: true });
  const server = Bun.spawn(["bun", "tests/perf-fixture/server.ts"], {
    cwd: repo,
    env: {
      ...process.env,
      PERF_DATABASE_URL: databaseUrl(database),
      PERF_STORAGE_DIR: storageDir,
      PERF_NAMESPACE: "perf/app",
      PERF_PORT: String(PORT),
      TMPDIR: tmpDir,
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  await waitHealthy();

  const latencies: number[] = [];
  let errors = 0;
  let pgActiveMax = 0;
  let pgConnMax = 0;
  let serverRssPeak = 0;
  let tmpPeak = 0;
  // CPU is counted from the end of warmup. PostgreSQL CPU sums the backends seen in pg_stat_activity
  // at each sample, so a backend that exits between samples is not counted.
  let serverCpu0 = 0;
  let pgCpu0 = 0;
  let pgCpu1 = 0;
  const stopAt = clock() + (WARMUP_MS + seconds * 1000);
  const measureFrom = clock() + WARMUP_MS;

  const sampler = (async () => {
    let snapped = false;
    while (clock() < stopAt) {
      const [row] =
        await admin`select count(*)::int as conns, count(*) filter (where state = 'active')::int as active,
        coalesce(array_agg(pid), '{}') as pids from pg_stat_activity where datname = ${database}`;
      pgConnMax = Math.max(pgConnMax, row.conns);
      pgActiveMax = Math.max(pgActiveMax, row.active);
      let pgCpu = 0;
      for (const pid of row.pids as number[]) pgCpu += await cpuSeconds(pid);
      if (!snapped && clock() >= measureFrom) {
        snapped = true;
        serverCpu0 = await cpuSeconds(server.pid);
        pgCpu0 = pgCpu;
      }
      pgCpu1 = pgCpu;
      serverRssPeak = Math.max(serverRssPeak, (await memoryMiB(server.pid)).rss);
      await Bun.sleep(1000);
    }
  })();

  const worker = async () => {
    while (clock() < stopAt) {
      const write = Math.random() < 0.2;
      const started = clock();
      try {
        const response = await fetch(`http://localhost:${PORT}${write ? "/write" : "/read"}`, {
          method: write ? "POST" : "GET",
        });
        if (!response.ok) errors += 1;
        await response.arrayBuffer();
      } catch {
        errors += 1;
      }
      if (started >= measureFrom) latencies.push(clock() - started);
    }
  };

  let backup: Record<string, unknown> | undefined;
  const backupRun = (async () => {
    if (condition !== "backup") return;
    await Bun.sleep(BACKUP_AT_MS);
    const pending = runCli(["create", "--yes", "--json"], {
      PAYLOAD_BACKUPS_DATABASE_URL: databaseUrl(database),
      PAYLOAD_BACKUPS_STORAGE_DIR: storageDir,
      PAYLOAD_BACKUPS_NAMESPACE: "perf/app",
    });
    const poll = (async () => {
      while (true) {
        tmpPeak = Math.max(tmpPeak, await treeBytes(tmpDir));
        if (await Promise.race([pending.then(() => true), Bun.sleep(200).then(() => false)]))
          return;
      }
    })();
    const create = await pending;
    await poll;
    const id = (() => {
      try {
        return JSON.parse(create.out).id as string;
      } catch {
        return undefined;
      }
    })();
    const artifactBytes = (() => {
      try {
        return JSON.parse(create.out).bytes as number;
      } catch {
        return undefined;
      }
    })();
    backup = {
      createCode: create.code,
      createSeconds: create.seconds,
      tmpPeakBytes: tmpPeak,
      artifactBytes,
      id,
      createErr: create.err.slice(0, 300),
    };
  })();

  await Promise.all([...Array.from({ length: CONCURRENCY }, worker), sampler, backupRun]);
  const serverCpu1 = await cpuSeconds(server.pid);
  const memory = await memoryMiB(server.pid);
  server.kill();
  await server.exited;

  latencies.sort((a, b) => a - b);
  const result: Record<string, unknown> = {
    label,
    condition,
    trial,
    seconds,
    requests: latencies.length,
    errors,
    rps: latencies.length / seconds,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    serverCpuSeconds: serverCpu1 - serverCpu0,
    serverRssPeakMiB: Math.max(serverRssPeak, memory.rss),
    serverHwmMiB: memory.hwm,
    pgConnMax,
    pgActiveMax,
    pgCpuSeconds: pgCpu1 - pgCpu0,
  };
  if (backup) {
    const id = backup.id as string | undefined;
    if (id && backup.createCode === 0) {
      const restoreName = `e_perf_restore_${label}`;
      await admin.unsafe(`drop database if exists ${restoreName} with (force)`);
      await admin.unsafe(`create database ${restoreName}`);
      const env = {
        PAYLOAD_BACKUPS_STORAGE_DIR: storageDir,
        PAYLOAD_BACKUPS_NAMESPACE: "perf/app",
      };
      const verify = await runCli(["verify", id, "--json"], env);
      const restore = await runCli(
        ["restore", id, "--yes", "--confirm-target", restoreName, "--json"],
        {
          ...env,
          PAYLOAD_BACKUPS_TARGET_URL: databaseUrl(restoreName),
        },
      );
      const idleDump = join(tmpDir, `idle-${trial}.dump`);
      const dumpStarted = clock();
      const dump = Bun.spawn(
        ["pg_dump", "-Fc", "--no-password", "-f", idleDump, databaseUrl(database)],
        {
          stderr: "ignore",
        },
      );
      await dump.exited;
      const idleDumpSeconds = (clock() - dumpStarted) / 1000;
      await rm(idleDump, { force: true });
      await admin.unsafe(`drop database if exists ${restoreName} with (force)`);
      Object.assign(backup, {
        verifyCode: verify.code,
        verifySeconds: verify.seconds,
        restoreCode: restore.code,
        restoreSeconds: restore.seconds,
        idleDumpSeconds,
      });
    }
    result.backup = backup;
    const artifacts = await treeBytes(storageDir);
    result.storageBytes = artifacts;
  }
  return result;
};

const out = process.env.PERF_OUT ?? join(scratch, "results.jsonl");
for (let trial = 1; trial <= trials; trial += 1) {
  for (const condition of ["baseline", "backup"] as const) {
    const result = await runTrial(condition, trial);
    await Bun.write(
      out,
      `${await Bun.file(out)
        .text()
        .catch(() => "")}${JSON.stringify(result)}\n`,
    );
    console.log(JSON.stringify(result));
  }
}
await admin.close();
