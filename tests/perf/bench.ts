import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { cpus, freemem, hostname, platform, release, totalmem } from "node:os";
import { join } from "node:path";

// Opt-in performance workload. Not part of `bun test`. Usage (repository root):
//   PERF_ADMIN_URL=postgresql://postgres@localhost:54329/postgres \
//   PERF_CLI=<installed payload-backups bin> PERF_NODE=<node >=26.13.1 binary> \
//   PERF_SCRATCH=<scratch dir> bun tests/perf/bench.ts <small|medium> <trials> [seconds]
// Each trial runs the Payload fixture (tests/perf-fixture/server.ts) under the same fixed-concurrency
// load. Conditions are baseline, native pg_dump, and package-managed CLI backup. Each trial then
// verifies/restores its produced archive into an empty database. Conditions rotate between trials.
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
if (!/^[a-z0-9]+$/.test(label)) throw new Error("label must be lowercase alphanumeric");
const WARMUP_MS = 5_000;
const BACKUP_AT_MS = 15_000;
const CONCURRENCY = 8;
const PORT = 3300;
const repo = join(import.meta.dir, "..", "..");
const pgContainer = process.env.PERF_PG_CONTAINER;
const templateDatabase = `e_perf_${label}`;
const databaseUrl = (name: string) => {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
};
const bulkRows = async (name: string) => {
  const sql = new Bun.SQL(databaseUrl(name));
  try {
    return Number((await sql`select count(*) as count from perf_bulk`)[0].count);
  } finally {
    await sql.close();
  }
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
/** Container CPU percentage is available when PostgreSQL runs in an isolated Docker container. */
const containerCpuPercent = async () => {
  if (!pgContainer) return undefined;
  const proc = Bun.spawn(
    ["docker", "stats", "--no-stream", "--format", "{{.CPUPerc}}", pgContainer],
    {
      stdout: "pipe",
      stderr: "ignore",
    },
  );
  const output = (await new Response(proc.stdout).text()).trim();
  if ((await proc.exited) !== 0) return undefined;
  const value = Number.parseFloat(output.replace("%", ""));
  return Number.isFinite(value) ? value : undefined;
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
    // The backup CLI removes private temp trees as soon as it exits. Treat a path
    // disappearing between readdir and stat as already-cleaned, not a failed run.
    total += entry.isDirectory()
      ? await treeBytes(path)
      : (await stat(path).catch(() => ({ size: 0 }))).size;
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

const processTree = async (rootPid: number) => {
  const pending = [rootPid];
  const seen = new Set<number>();
  let cpuTicks = 0;
  let rssBytes = 0;
  while (pending.length) {
    const pid = pending.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const statText = await readFile(`/proc/${pid}/stat`, "utf8");
      const fields = statText.slice(statText.lastIndexOf(")") + 2).split(" ");
      cpuTicks += Number(fields[11]) + Number(fields[12]);
      rssBytes +=
        Number((await readFile(`/proc/${pid}/status`, "utf8")).match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) *
        1024;
      const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "");
      pending.push(...children.trim().split(/\s+/).filter(Boolean).map(Number));
    } catch {
      // Short-lived child processes can exit between samples.
    }
  }
  return { cpuTicks, rssBytes };
};

const runMeasured = async (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  tmpDir: string,
) => {
  const started = clock();
  const proc = Bun.spawn([command, ...args], { env, stdout: "pipe", stderr: "pipe" });
  const out = new Response(proc.stdout).text();
  const err = new Response(proc.stderr).text();
  let firstTicks: number | undefined;
  let maximumTicks = 0;
  let peakRssBytes = 0;
  let peakTmpBytes = 0;
  let exited = false;
  const exit = proc.exited.then((code) => {
    exited = true;
    return code;
  });
  while (!exited) {
    const usage = await processTree(proc.pid);
    firstTicks ??= usage.cpuTicks;
    maximumTicks = Math.max(maximumTicks, usage.cpuTicks);
    peakRssBytes = Math.max(peakRssBytes, usage.rssBytes);
    peakTmpBytes = Math.max(peakTmpBytes, await treeBytes(tmpDir));
    await Bun.sleep(100);
  }
  const code = await exit;
  const finalUsage = await processTree(proc.pid);
  maximumTicks = Math.max(maximumTicks, finalUsage.cpuTicks);
  peakRssBytes = Math.max(peakRssBytes, finalUsage.rssBytes);
  return {
    code,
    seconds: (clock() - started) / 1000,
    out: await out,
    err: await err,
    processCpuSecondsSampled: Math.max(0, maximumTicks - (firstTicks ?? maximumTicks)) / 100,
    processRssPeakMiB: peakRssBytes / (1024 * 1024),
    tmpPeakBytes: peakTmpBytes,
  };
};

const runCli = (args: string[], env: Record<string, string>) =>
  runMeasured(
    node,
    [cli, ...args],
    { ...process.env, ...env, TMPDIR: join(scratch, "tmp") },
    join(scratch, "tmp"),
  );

const runTrial = async (
  condition: "baseline" | "native-pgdump" | "package-backup",
  trial: number,
) => {
  const database = `e_perf_${label}_${condition.replaceAll("-", "_")}_${trial}`;
  await admin.unsafe(`drop database if exists ${database} with (force)`);
  await admin.unsafe(`create database ${database} template ${templateDatabase}`);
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
  let pgCpuContainerSeconds = 0;
  let lastContainerSampleAt: number | undefined;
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
      if (!pgContainer) {
        for (const pid of row.pids as number[]) pgCpu += await cpuSeconds(pid);
      }
      if (!snapped && clock() >= measureFrom) {
        snapped = true;
        serverCpu0 = await cpuSeconds(server.pid);
        pgCpu0 = pgCpu;
      }
      pgCpu1 = pgCpu;
      if (pgContainer) {
        const sampledAt = clock();
        const percent = await containerCpuPercent();
        if (
          percent !== undefined &&
          lastContainerSampleAt !== undefined &&
          sampledAt >= measureFrom
        ) {
          const intervalStart = Math.max(lastContainerSampleAt, measureFrom);
          pgCpuContainerSeconds += (percent / 100) * ((sampledAt - intervalStart) / 1000);
        }
        lastContainerSampleAt = sampledAt;
      }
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

  let operation: Record<string, unknown> | undefined;
  const operationRun = (async () => {
    if (condition === "baseline") return;
    await Bun.sleep(BACKUP_AT_MS);
    if (condition === "native-pgdump") {
      const dumpPath = join(tmpDir, `native-${label}-${trial}.dump`);
      const dump = await runMeasured(
        "pg_dump",
        [
          "--format=custom",
          "--no-password",
          "--lock-wait-timeout=30s",
          "--file",
          dumpPath,
          databaseUrl(database),
        ],
        process.env,
        tmpDir,
      );
      operation = {
        dumpCode: dump.code,
        dumpSeconds: dump.seconds,
        dumpCpuSecondsSampled: dump.processCpuSecondsSampled,
        dumpProcessRssPeakMiB: dump.processRssPeakMiB,
        tmpPeakBytes: Math.max(
          dump.tmpPeakBytes,
          (await stat(dumpPath).catch(() => ({ size: 0 }))).size,
        ),
        artifactBytes: (await stat(dumpPath).catch(() => ({ size: 0 }))).size,
        error: dump.err.slice(0, 300),
        dumpPath,
      };
      return;
    }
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
    operation = {
      createCode: create.code,
      createSeconds: create.seconds,
      processCpuSecondsSampled: create.processCpuSecondsSampled,
      processRssPeakMiB: create.processRssPeakMiB,
      tmpPeakBytes: tmpPeak,
      artifactBytes,
      id,
      createErr: create.err.slice(0, 300),
    };
  })();

  await Promise.all([...Array.from({ length: CONCURRENCY }, worker), sampler, operationRun]);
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
    pgCpuSeconds: pgContainer ? pgCpuContainerSeconds : pgCpu1 - pgCpu0,
  };
  if (condition === "package-backup" && operation) {
    const id = operation.id as string | undefined;
    if (id && operation.createCode === 0) {
      const restoreName = `e_perf_restore_${label}_${condition.replaceAll("-", "_")}_${trial}`;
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
      const sourceRows = await bulkRows(database);
      const restoredRows = restore.code === 0 ? await bulkRows(restoreName) : undefined;
      await admin.unsafe(`drop database if exists ${restoreName} with (force)`);
      Object.assign(operation, {
        verifyCode: verify.code,
        verifySeconds: verify.seconds,
        restoreCode: restore.code,
        restoreSeconds: restore.seconds,
        restoreRowsMatch: restoredRows === sourceRows,
        sourceBulkRows: sourceRows,
        restoredBulkRows: restoredRows,
      });
    }
    result.backup = operation;
    const artifacts = await treeBytes(storageDir);
    result.storageBytes = artifacts;
  } else if (condition === "native-pgdump" && operation) {
    const dumpPath = operation.dumpPath as string;
    let restoreCode: number | undefined;
    let restoreSeconds: number | undefined;
    if (operation.dumpCode === 0) {
      const restoreName = `e_perf_restore_${label}_${condition.replaceAll("-", "_")}_${trial}`;
      await admin.unsafe(`drop database if exists ${restoreName} with (force)`);
      await admin.unsafe(`create database ${restoreName}`);
      const restore = await runMeasured(
        "pg_restore",
        [
          "--no-password",
          "--exit-on-error",
          "--no-owner",
          "--no-acl",
          "--dbname",
          databaseUrl(restoreName),
          dumpPath,
        ],
        process.env,
        tmpDir,
      );
      restoreCode = restore.code;
      restoreSeconds = restore.seconds;
      const sourceRows = await bulkRows(database);
      const restoredRows = restore.code === 0 ? await bulkRows(restoreName) : undefined;
      Object.assign(operation, {
        restoreRowsMatch: restoredRows === sourceRows,
        sourceBulkRows: sourceRows,
        restoredBulkRows: restoredRows,
      });
      await admin.unsafe(`drop database if exists ${restoreName} with (force)`);
    }
    delete operation.dumpPath;
    Object.assign(operation, { restoreCode, restoreSeconds });
    result.operation = operation;
    await rm(dumpPath, { force: true });
  } else if (operation) {
    result.operation = operation;
  }
  await admin.unsafe(`drop database if exists ${database} with (force)`);
  return result;
};

const out = process.env.PERF_OUT ?? join(scratch, "results.jsonl");
const host = {
  hostname: hostname(),
  platform: platform(),
  release: release(),
  cpuModel: cpus()[0]?.model,
  logicalCpus: cpus().length,
  totalMemoryBytes: totalmem(),
  freeMemoryAtStartBytes: freemem(),
  nodeVersion: process.version,
  bunVersion: Bun.version,
  postgresContainer: pgContainer,
};
const previous = await Bun.file(out)
  .text()
  .catch(() => "");
await Bun.write(out, `${previous}${JSON.stringify({ host })}\n`);
for (let trial = 1; trial <= trials; trial += 1) {
  const conditions = ["baseline", "native-pgdump", "package-backup"] as const;
  const offset = (trial - 1) % conditions.length;
  for (const condition of [...conditions.slice(offset), ...conditions.slice(0, offset)]) {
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
