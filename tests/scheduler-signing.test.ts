import { describe, expect, test } from "bun:test";
import {
  SIGNATURE_HEADER,
  SIGNATURE_WINDOW_SECONDS,
  TIMESTAMP_HEADER,
  assertSecret,
  signRequest,
  timingSafeEqual,
  verifyRequest,
} from "../src/scheduler/signing.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const NOW = Date.UTC(2026, 10, 28, 12, 0, 0);
const BODY = JSON.stringify({ cron: "0 2 * * *", namespace: "site-a" });

const sign = async (
  overrides: Partial<{ secret: string; target: string; body: string; nowMs: number }> = {},
) =>
  new Headers(
    await signRequest({
      secret: SECRET,
      method: "POST",
      target: "/sync",
      body: BODY,
      nowMs: NOW,
      ...overrides,
    }),
  );

const verify = (
  headers: Headers,
  overrides: Partial<{
    secret: string;
    target: string;
    body: string;
    nowMs: number;
    method: string;
  }> = {},
) =>
  verifyRequest({
    secret: SECRET,
    method: "POST",
    target: "/sync",
    body: BODY,
    headers,
    nowMs: NOW,
    ...overrides,
  });

describe("request signing", () => {
  test("a valid signature verifies", async () => {
    expect(await verify(await sign())).toBe("ok");
  });

  test("a tampered body fails", async () => {
    expect(await verify(await sign(), { body: BODY.replace("site-a", "site-b") })).toBe("mismatch");
  });

  test("a tampered path or query fails", async () => {
    expect(await verify(await sign(), { target: "/health" })).toBe("mismatch");
    expect(await verify(await sign(), { target: "/sync?x=1" })).toBe("mismatch");
  });

  test("a changed method fails", async () => {
    expect(await verify(await sign(), { method: "GET" })).toBe("mismatch");
  });

  test("a stale or future timestamp fails", async () => {
    const stale = await sign({ nowMs: NOW - (SIGNATURE_WINDOW_SECONDS + 1) * 1000 });
    expect(await verify(stale)).toBe("stale");
    const future = await sign({ nowMs: NOW + (SIGNATURE_WINDOW_SECONDS + 1) * 1000 });
    expect(await verify(future)).toBe("stale");
  });

  test("a timestamp at the edge of the window is accepted", async () => {
    const edge = await sign({ nowMs: NOW - SIGNATURE_WINDOW_SECONDS * 1000 });
    expect(await verify(edge)).toBe("ok");
  });

  test("a wrong secret fails", async () => {
    const other = "ffffffffffffffffffffffffffffffff";
    expect(await verify(await sign({ secret: other }))).toBe("mismatch");
  });

  test("unsigned and malformed requests are rejected", async () => {
    expect(await verify(new Headers())).toBe("unsigned");
    const headers = await sign();
    headers.set(TIMESTAMP_HEADER, "12abc");
    expect(await verify(headers)).toBe("mismatch");
    const missingSignature = await sign();
    missingSignature.delete(SIGNATURE_HEADER);
    expect(await verify(missingSignature)).toBe("unsigned");
  });

  test("the signature is lowercase hex of 64 characters", async () => {
    const headers = await sign();
    expect(headers.get(SIGNATURE_HEADER)).toMatch(/^[0-9a-f]{64}$/);
  });

  test("secrets shorter than 32 bytes are refused", async () => {
    expect(() => assertSecret("short")).toThrow(/at least 32 bytes/);
    expect(() => assertSecret("x".repeat(31))).toThrow();
    expect(() => assertSecret("x".repeat(32))).not.toThrow();
    await expect(sign({ secret: "short" })).rejects.toThrow(/at least 32 bytes/);
  });
});

describe("timingSafeEqual", () => {
  test("returns true only for identical strings", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("", "")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "ab")).toBe(false);
    expect(timingSafeEqual("", "a")).toBe(false);
  });

  test("smoke: a difference at the first or last character is rejected the same way", () => {
    const value = "a".repeat(64);
    const first = `b${"a".repeat(63)}`;
    const last = `${"a".repeat(63)}b`;
    for (let run = 0; run < 2000; run++) {
      expect(timingSafeEqual(value, first)).toBe(false);
      expect(timingSafeEqual(value, last)).toBe(false);
      expect(timingSafeEqual(value, value)).toBe(true);
    }
  });
});
