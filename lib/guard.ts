// Abuse protection for the public API routes (edge runtime, no extra Cloudflare resource).
//
// Layers, cheapest first:
//   1. same-origin check      — other websites cannot drive our visitors' browsers
//   2. body size + shape caps — see readJson and each route
//   3. signed form token      — short-lived, from GET /api/form-token (header x-form-token)
//   4. rate limits            — per IP, per token, per recipient, and overall
//
// The rate limits are BEST EFFORT: counters live in the Cloudflare cache of ONE data
// centre (plus the memory of one worker), are not atomic and are not shared worldwide.
// They stop loops and casual abuse, not a large distributed attack. A Cloudflare WAF
// rate-limiting rule on /api/* would be the stronger complement.

import { NextRequest, NextResponse } from "next/server";

const enc = new TextEncoder();
export const CONTACT = "olivier@gershonconsulting.com";
export const TOKEN_TTL_S = 2 * 3600;

function hex(b: ArrayBuffer): string {
  return Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function hmac(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export function fail(status: number, code: string, error: string, headers?: Record<string, string>) {
  return NextResponse.json({ error, code }, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

// ------------------------------------------------------------- 1. same origin
export function isSameOrigin(req: NextRequest, requireOrigin = true): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  const from = req.headers.get("origin") || req.headers.get("referer");
  if (!from) return !requireOrigin;
  try {
    const host = new URL(from).host;
    return host === new URL(req.url).host || host === req.headers.get("host");
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 2. body cap
/** Parses a JSON object without ever buffering more than maxBytes. */
export async function readJson(req: NextRequest, maxBytes: number): Promise<{ body?: any; error?: NextResponse }> {
  const tooBig = () => ({ error: fail(413, "too_large", `That is too large to send. Please shorten it, or email it to ${CONTACT}.`) });
  if (Number(req.headers.get("content-length") || 0) > maxBytes) return tooBig();
  const reader = req.body?.getReader();
  if (!reader) return { error: fail(400, "invalid", "invalid JSON body") };
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return tooBig();
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  try {
    const body = JSON.parse(parts.join("") + decoder.decode());
    if (body && typeof body === "object" && !Array.isArray(body)) return { body };
  } catch { /* below */ }
  return { error: fail(400, "invalid", "invalid JSON body") };
}

// --------------------------------------------------------------- 3. form token
// Derived one-way with a domain label, so a token says nothing about the key behind it.
async function tokenSecret(): Promise<string | null> {
  if (process.env.FORM_TOKEN_SECRET) return process.env.FORM_TOKEN_SECRET;
  const base = process.env.ANTHROPIC_API_KEY || process.env.RESEND_API_KEY || process.env.AIRTABLE_PAT;
  return base ? hmac(base, "gershon-form/form-token/v1") : null;
}

export async function issueToken(now = Date.now()): Promise<string | null> {
  const secret = await tokenSecret();
  if (!secret) return null;
  const head = `v1.${Math.floor(now / 1000)}.${crypto.randomUUID()}`;
  return `${head}.${await hmac(secret, head)}`;
}

/** Returns the token's id when it is genuine and fresh, else null. */
export async function checkToken(token: string | null, now = Date.now()): Promise<string | null> {
  const m = /^(v1\.(\d{10})\.([0-9a-f-]{36}))\.([0-9a-f]{64})$/.exec(token || "");
  const secret = m && (await tokenSecret());
  if (!m || !secret || !sameString(await hmac(secret, m[1]), m[4])) return null;
  const age = now / 1000 - Number(m[2]);
  return age >= -60 && age <= TOKEN_TTL_S ? m[3] : null;
}

// -------------------------------------------------------------- 4. rate limits
export type Rule = { max: number; seconds: number };
const memory = new Map<string, { n: number; until: number }>();

function edgeCache(): Cache | null {
  const c = (globalThis as any).caches?.default;
  return c && typeof c.match === "function" ? c : null;
}

async function hit(name: string, who: string, rule: Rule): Promise<number> {
  const now = Date.now();
  const window = Math.floor(now / 1000 / rule.seconds);
  const left = (window + 1) * rule.seconds - Math.floor(now / 1000);
  const id = hex(await crypto.subtle.digest("SHA-256", enc.encode(`${name}|${rule.seconds}|${window}|${who}`)));

  const local = memory.get(id)?.n || 0;
  const cache = edgeCache();
  const key = `https://ratelimit.gershon-form.internal/${id}`;
  let shared = 0;
  if (cache) {
    try {
      shared = Number(await (await cache.match(key))?.text()) || 0;
    } catch { /* memory only */ }
  }
  const n = Math.max(local, shared) + 1;
  if (memory.size > 5000) {
    for (const [k, v] of Array.from(memory)) if (v.until < now) memory.delete(k);
    if (memory.size > 5000) memory.clear();
  }
  memory.set(id, { n, until: now + left * 1000 });
  if (cache) {
    try {
      await cache.put(key, new Response(String(n), { headers: { "Cache-Control": `max-age=${left}` } }));
    } catch { /* memory only */ }
  }
  return n > rule.max ? left : 0;
}

/** Seconds to wait when any rule is exceeded, else 0. */
export async function limited(name: string, who: string, rules: Rule[]): Promise<number> {
  const waits = await Promise.all(rules.map((r) => hit(name, who, r)));
  return Math.max(...waits);
}

export function tooMany(wait: number) {
  const min = Math.ceil(wait / 60);
  const when = min > 90 ? "later today or tomorrow" : min <= 1 ? "in a minute" : `in about ${min} minutes`;
  return fail(429, "rate_limited", `We have received a lot of requests from your connection. Please try again ${when}, or email ${CONTACT} and we will help you.`, {
    "Retry-After": String(wait),
  });
}

/** Caller address; IPv6 is grouped by /64, since one visitor owns a whole /64. */
export function clientIp(req: NextRequest): string {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...a, ...Array(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b] : a;
  return full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":");
}

export type Limits = { ip: Rule[]; token?: Rule[]; overall?: Rule[] };

/** Same origin + valid token + rate limits. Returns the refusal, or null when the call may go on. */
export async function guard(req: NextRequest, name: string, limits: Limits): Promise<NextResponse | null> {
  if (!isSameOrigin(req)) return fail(403, "origin", "Please use the form at welcome.gershon.ai.");
  const token = await checkToken(req.headers.get("x-form-token"));
  if (!token) return fail(401, "token", `Your session has expired. Please try again, or email ${CONTACT}.`);
  let wait = await limited(name, `ip:${clientIp(req)}`, limits.ip);
  if (!wait && limits.token) wait = await limited(name, `token:${token}`, limits.token);
  // Counted last, so calls already refused above cannot use up everybody's allowance.
  if (!wait && limits.overall) wait = await limited(name, "overall", limits.overall);
  return wait ? tooMany(wait) : null;
}

// ----------------------------------------------------------------- 5. inputs
/** Public http(s) address, normalised; null for private hosts, IPs, credentials or odd ports. */
export function publicUrl(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 500) return null;
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return null;
  }
  const h = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.port) return null;
  if (!/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+([a-z]{2,}|xn--[a-z0-9-]+)$/.test(h)) return null; // also rules out IP addresses
  if (/\.(localhost|local|internal|intranet|lan|home|corp|test|invalid|example|arpa|onion)$/.test(h)) return null;
  u.hash = "";
  return u.toString();
}

export function linkedInUrl(v: unknown): string | null {
  const s = publicUrl(v);
  if (!s) return null;
  const u = new URL(s);
  return /^([a-z0-9-]+\.)?linkedin\.com$/.test(u.hostname) && u.pathname.length > 1 ? `https://${u.hostname}${u.pathname}` : null;
}

/**
 * Short plain label that is safe inside an email sent in Gershon's name. Anything that
 * could carry a message or a link (URL, domain, address, phone, long text) gives the fallback.
 */
export function cleanLabel(v: unknown, fallback: string, max = 60): string {
  const s = String(v ?? "").replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff<>]/g, " ").replace(/\s+/g, " ").trim();
  if (!s || s.length > max || s.split(" ").length > 8) return fallback;
  if (/:\/|\/\/|www\.|@|[\p{L}\p{N}-]+[.。．][\p{L}]{2,}/iu.test(s)) return fallback;
  if ((s.match(/\d/g) || []).length >= 7) return fallback;
  if (!/^[\p{L}\p{M}\p{N} .,'’&()+\/\-–]+$/u.test(s)) return fallback;
  return s;
}

export const isEmail = (v: unknown): v is string =>
  typeof v === "string" && v.length <= 254 && /^[^\s@<>,;:"()\[\]\\]+@[^\s@<>,;:"()\[\]\\]+\.[a-z0-9-]{2,}$/i.test(v);
