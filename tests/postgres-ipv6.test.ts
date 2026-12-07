import { expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";
import {
  isEmptyPostgresDatabase,
  libpqEnvironment,
  redactedTarget,
} from "../src/adapters/database/postgres.js";
import { missingPrerequisites, suiteWith } from "./support/prerequisites.js";

const run = promisify(execFile);

test("a bracketed IPv6 URI host becomes a bare libpq host", () => {
  expect(libpqEnvironment("postgres://u:p@[::1]:5433/db").PGHOST).toBe("::1");
  expect(libpqEnvironment("postgresql://[2001:db8::7]/db").PGHOST).toBe("2001:db8::7");
});

test("DNS names, IPv4 addresses and an absent host are unchanged", () => {
  expect(libpqEnvironment("postgres://u@db.example.com/db").PGHOST).toBe("db.example.com");
  expect(libpqEnvironment("postgres://u@127.0.0.1/db").PGHOST).toBe("127.0.0.1");
  expect(libpqEnvironment("postgres:///db").PGHOST).toBeUndefined();
});

test("the redacted target keeps an IPv6 address unambiguous and hides credentials", () => {
  expect(redactedTarget("postgres://user:secret@[::1]:5433/db")).toBe("[::1]:5433/db");
  expect(redactedTarget("postgres://user:secret@[2001:db8::7]/db")).toBe("[2001:db8::7]:5432/db");
  expect(redactedTarget("postgres://user:secret@db.example.com:6543/db")).toBe(
    "db.example.com:6543/db",
  );
  expect(redactedTarget("postgres://user:secret@127.0.0.1/db")).toBe("127.0.0.1:5432/db");
});

test("connection parameters that could redirect the host stay unsupported", () => {
  for (const key of ["host", "hostaddr", "port", "service"]) {
    expect(() => libpqEnvironment(`postgres://u@[::1]/db?${key}=other`)).toThrow(
      `parameter "${key}" is not supported`,
    );
  }
});

const ADMIN_URL = process.env.PAYLOAD_BACKUPS_TEST_POSTGRES_URL;
const suite = suiteWith(missingPrerequisites(["psql"], ["PAYLOAD_BACKUPS_TEST_POSTGRES_URL"]));

const reachable = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 2000 });
    socket.once("connect", () => (socket.destroy(), resolve(true)));
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => (socket.destroy(), resolve(false)));
  });

suite("PostgreSQL over IPv6 (real database)", () => {
  test("psql and the package reach a server through a bracketed IPv6 URL", async () => {
    const url = new URL(ADMIN_URL as string);
    const port = Number(url.port || 5432);
    if (!(await reachable("::1", port))) {
      console.warn(
        `payload-backups: IPv6 loopback ::1:${port} is not reachable; IPv6 check skipped.`,
      );
      return;
    }
    url.hostname = "[::1]";
    const ipv6Url = url.toString();

    expect(libpqEnvironment(ipv6Url).PGHOST).toBe("::1");
    const { stdout } = await run("psql", ["--no-password", "-tAX", "-c", "select 1"], {
      env: { ...process.env, ...libpqEnvironment(ipv6Url) },
    });
    expect(stdout.trim()).toBe("1");
    expect(await isEmptyPostgresDatabase({ connectionString: ipv6Url })).toBeTypeOf("boolean");
  });
});
