/**
 * Password hashing with Argon2id (WASM, so it runs on Cloudflare Workers) and the new-password rules.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import setupWasm, { type computeHash } from "argon2id/lib/setup.js";

/**
 * Argon2id in WebAssembly, so the same code runs on Node and on Cloudflare Workers.
 *
 * Workers can't compile WebAssembly from bytes at run time; they only use modules bundled at build
 * time. The Worker entry (worker.ts) imports the two .wasm files and leaves the compiled modules on
 * `globalThis.__argon2Wasm`. Anywhere else (tests, `next dev`) they're compiled from the package files.
 */
// OWASP Password Storage Cheat Sheet minimum for Argon2id: m=19 MiB, t=2, p=1.
const PARAMS = { m: 19456, t: 2, p: 1 } as const;
const SALT_BYTES = 16;
const TAG_BYTES = 32;

type Wasm = { simd: WebAssembly.Module; noSimd: WebAssembly.Module };
declare global {
  var __argon2Wasm: Wasm | undefined;
}

async function wasmModules(): Promise<Wasm> {
  if (globalThis.__argon2Wasm) return globalThis.__argon2Wasm;
  const [{ readFile }, { createRequire }] = await Promise.all([import("node:fs/promises"), import("node:module")]);
  const req = createRequire(import.meta.url);
  const load = async (f: string) => new WebAssembly.Module(await readFile(req.resolve(`argon2id/dist/${f}`)));
  globalThis.__argon2Wasm = { simd: await load("simd.wasm"), noSimd: await load("no-simd.wasm") };
  return globalThis.__argon2Wasm;
}

/** A fresh instance per hash, so its 19 MiB of Wasm memory is freed afterwards (the library's advice). */
async function hasher(): Promise<computeHash> {
  const w = await wasmModules();
  const inst = (mod: WebAssembly.Module) => (imports: WebAssembly.Imports) =>
    WebAssembly.instantiate(mod, imports).then((instance) => ({ instance, module: mod }));
  return setupWasm(inst(w.simd), inst(w.noSimd));
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64").replace(/=+$/, "");
const unb64 = (s: string) => (/^[A-Za-z0-9+/]+$/.test(s) ? new Uint8Array(Buffer.from(s, "base64")) : null);
const utf8 = new TextEncoder();

/** The standard PHC string, as the earlier native library wrote it: $argon2id$v=19$m=…,t=…,p=…$salt$hash. */
export async function hashPassword(password: string): Promise<string> {
  const salt = new Uint8Array(randomBytes(SALT_BYTES));
  const tag = (await hasher())({ password: utf8.encode(password), salt, parallelism: PARAMS.p, passes: PARAMS.t, memorySize: PARAMS.m, tagLength: TAG_BYTES });
  return ["", "argon2id", "v=19", `m=${PARAMS.m},t=${PARAMS.t},p=${PARAMS.p}`, b64(salt), b64(tag)].join("$");
}

/** Checks a password against a stored Argon2id hash in constant time. False for any malformed hash. */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    const [empty, alg, ver, params, saltS, hashS, ...rest] = stored.split("$");
    if (empty !== "" || alg !== "argon2id" || ver !== "v=19" || rest.length || !saltS || !hashS) return false;
    const pm = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(params ?? "");
    if (!pm) return false;
    const [m, t, p] = [Number(pm[1]), Number(pm[2]), Number(pm[3])];
    // Only parameters this app could have written: a tampered row must not make the server allocate gigabytes.
    if (p < 1 || p > 4 || t < 1 || t > 10 || m < 8 * p || m > 65536) return false;
    const salt = unb64(saltS);
    const want = unb64(hashS);
    if (!salt || !want || salt.length < 8 || want.length < 16 || want.length > 64) return false;
    const got = (await hasher())({ password: utf8.encode(password), salt, parallelism: p, passes: t, memorySize: m, tagLength: want.length });
    return timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

/** Have I Been Pwned range API (k-anonymity): only the first 5 hex chars of the SHA-1 leave the server. */
export async function hibpBreached(password: string): Promise<boolean> {
  const sha1 = createHash("sha1").update(password).digest("hex").toUpperCase();
  const res = await fetch(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, {
    headers: { "Add-Padding": "true", "User-Agent": "proveandlaunch-password-check" },
    signal: AbortSignal.timeout(3000),
  });
  if (!res.ok) throw new Error(`HIBP ${res.status}`);
  const suffix = sha1.slice(5);
  return (await res.text()).split("\n").some((line) => {
    const [s, count] = line.trim().split(":");
    return s === suffix && Number(count) > 0;
  });
}

/** Shortest password we accept (ASVS L2 asks for at least 12). */
export const MIN_PASSWORD_LENGTH = 12;

/** Returns the problems with a new password; an empty list means it's fine. */
export async function validateNewPassword(
  password: string,
  opts: { breachCheck?: (pw: string) => Promise<boolean> } = {},
): Promise<string[]> {
  const errors: string[] = [];
  if (password.length < MIN_PASSWORD_LENGTH) errors.push(`Use at least ${MIN_PASSWORD_LENGTH} characters`);
  if (password.length > 256) errors.push("Use 256 characters or fewer");
  if (errors.length) return errors;
  const check = opts.breachCheck ?? (process.env.BREACHED_PASSWORD_CHECK === "false" ? async () => false : hibpBreached);
  try {
    if (await check(password)) errors.push("This password has appeared in a data breach. Choose another.");
  } catch (e) {
    // Fail open so an outage doesn't block sign-up; the gap is logged for monitoring.
    console.warn(JSON.stringify({ level: "warn", msg: "breach check unavailable", error: (e as Error).message.slice(0, 120) }));
  }
  return errors;
}
