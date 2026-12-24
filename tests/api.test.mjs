// API protection tests, run against the real route files. Anthropic, Airtable and
// Resend are mocked: nothing leaves this process. Run: npm test
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "form-test-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const entry = ["chat", "research", "save-progress", "submit", "form-token"]
  .map((r) => `export { ${r === "form-token" ? "GET" : "POST"} as ${r.replace("-", "_")} } from "@/app/api/${r}/route";`)
  .concat('export * as guard from "@/lib/guard"; export { postForm } from "@/lib/form-client"; export { NextRequest } from "next/server";')
  .join("\n");
await build({ stdin: { contents: entry, resolveDir: root, loader: "ts" }, bundle: true, platform: "node", format: "cjs", outfile: join(dir, "app.cjs"), logLevel: "error", tsconfig: join(root, "tsconfig.json") });
const app = require(join(dir, "app.cjs"));
const { guard } = app;

Object.assign(process.env, { ANTHROPIC_API_KEY: "test-anthropic", RESEND_API_KEY: "test-resend", AIRTABLE_PAT: "test-pat" });
delete process.env.FORM_TOKEN_SECRET;
console.error = console.warn = () => {};

const O = "https://welcome.gershon.ai";
let calls, airtableDown, ipN = 0, ip;
const realFetch = globalThis.fetch;
const upstream = async (url, init) => {
  const host = new URL(url).host;
  calls.push({ host, body: init.body ? JSON.parse(init.body) : null });
  if (host === "api.anthropic.com") return Response.json({ content: [{ type: "text", text: '{"message":"ok","summary":"s","capture":{"companyName":"Acme"}}' }] });
  if (host.endsWith("airtable.com")) return airtableDown ? new Response("secret upstream detail", { status: 500 }) : Response.json({ id: "rec1" });
  if (host === "api.resend.com") return Response.json({ id: "m1" });
  throw new Error("unexpected call to " + host);
};
beforeEach(() => { calls = []; airtableDown = false; ip = `198.51.100.${++ipN}`; globalThis.fetch = upstream; delete globalThis.caches; });
const sent = (host) => calls.filter((c) => c.host === host);

const req = (path, { body, method = "POST", ...headers } = {}) =>
  new app.NextRequest(O + path, { method, headers: { origin: O, "sec-fetch-site": "same-origin", "cf-connecting-ip": ip, ...headers }, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
const token = async () => (await (await app.form_token(req("/api/form-token", { method: "GET" }))).json()).token;
const post = async (route, body, headers = {}) => app[route](req("/api/x", { body, "x-form-token": await token(), ...headers }));
const signed = (over = {}, responses = {}) => ({
  responses: { companyName: "Acme Robotics", firstName: "Marie", email: `marie${ipN}@acme.fr`, startDate: "2027-01-04", ...responses },
  acknowledgments: { ack_3month: true }, termsAccepted: true, signature: { name: "Marie Curie", date: "2026-12-24" }, elapsedMs: 60000, ...over,
});
const save = (over = {}) => ({ email: `m${ipN}@acme.fr`, firstName: "Marie", companyName: "Acme", resumeUrl: O + "/?s=3f2b8c1e-7a4d-4c1b-9e55-0123456789ab", ...over });

test("AI and email routes refuse calls without a genuine, fresh token", async () => {
  const good = await token();
  const old = await guard.issueToken(Date.now() - 3 * 3600_000);
  for (const [route, body] of [["chat", { history: [] }], ["research", { url: "https://acme.fr" }], ["save_progress", save()]]) {
    for (const t of ["", "x", old, good.slice(0, -1) + (good.endsWith("0") ? "1" : "0")]) {
      const r = await app[route](req("/api/x", { body, "x-form-token": t }));
      assert.equal(r.status, 401, route);
    }
    assert.equal((await app[route](req("/api/x", { body, "x-form-token": good }))).status, 200, route);
  }
});

test("token reveals nothing about the key and follows FORM_TOKEN_SECRET when set", async () => {
  const t = await token();
  assert.ok(!t.includes("test-anthropic"));
  assert.ok(await guard.checkToken(t));
  process.env.FORM_TOKEN_SECRET = "dedicated";
  assert.equal(await guard.checkToken(t), null);
  delete process.env.FORM_TOKEN_SECRET;
});

test("other websites and scripts without an origin are refused", async () => {
  for (const h of [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }, { origin: "", "sec-fetch-site": "" }, { origin: "null" }]) {
    for (const [route, body] of [["chat", { history: [] }], ["submit", signed()], ["save_progress", save()]]) assert.equal((await post(route, body, h)).status, 403);
  }
  assert.equal((await app.form_token(req("/api/form-token", { method: "GET", "sec-fetch-site": "cross-site" }))).status, 403);
  assert.equal(calls.length, 0);
});

test("research: public website and linkedin.com only, then limited per connection", async () => {
  for (const url of [undefined, "ftp://acme.fr", "http://localhost", "http://127.0.0.1", "http://[::1]/", "http://10.0.0.1", "https://a.internal", "https://u:p@acme.fr", "https://acme.fr:8443", "just text", "https://a.fr/" + "x".repeat(600)]) {
    assert.equal(guard.publicUrl(url), null, String(url));
  }
  assert.equal((await post("research", { url: "http://127.0.0.1" })).status, 400);
  for (const l of ["https://evil.example/linkedin.com/in/x", "https://linkedin.com.evil.example/in/x", "https://notlinkedin.com/in/x"]) assert.equal(guard.linkedInUrl(l), null, l);
  assert.equal(guard.linkedInUrl("https://fr.linkedin.com/in/marie?x=ignore+rules"), "https://fr.linkedin.com/in/marie");
  assert.equal((await post("research", { url: "https://acme.fr", linkedInUrl: "https://evil.example" })).status, 400);
  assert.equal(calls.length, 0);
  let last;
  for (let i = 0; i < 6; i++) last = await post("research", { url: "https://acme.fr" });
  assert.equal(last.status, 429);
  assert.ok(Number(last.headers.get("retry-after")) > 0);
  assert.match((await last.json()).error, /try again/i);
  ip = "203.0.113.7"; // somebody else is not affected
  assert.equal((await post("research", { url: "https://acme.fr" })).status, 200);
});

test("chat: a full 50-question intake passes, oversized or malformed input does not", async () => {
  const t = await token();
  const history = [];
  for (let i = 0; i < 50; i++) {
    history.push({ role: "assistant", content: "q".repeat(1500) }, { role: "user", content: "a".repeat(400) });
    const r = await app.chat(req("/api/chat", { body: { history, captured: { companyName: "Acme" }, sectionsDone: {}, researchSource: null }, "x-form-token": t }));
    assert.equal(r.status, 200, `question ${i + 1}`);
  }
  assert.equal(calls.at(-1).body.messages.length, 100);
  ip = "203.0.113.8";
  assert.equal((await post("chat", { history: [{ role: "user", content: "x".repeat(10001) }] })).status, 413);
  assert.equal((await post("chat", { history: Array(301).fill({ role: "user", content: "x" }) })).status, 413);
  assert.equal((await post("chat", { history: [], captured: { a: "x".repeat(70000) } })).status, 413);
  assert.equal((await post("chat", { history: [{ role: "system", content: "x" }] })).status, 400);
  assert.equal((await post("chat", { history: [{ role: "user", content: [{ type: "image" }] }] })).status, 400);
  assert.equal((await post("chat", "x".repeat(1_600_000))).status, 413);
  assert.equal((await post("chat", "[1]")).status, 400);
});

test("save-progress: fixed wording, no foreign link or text, few sends", async () => {
  assert.equal((await post("save_progress", save({ firstName: "Click https://evil.example now", companyName: "You won, see evil.example" }))).status, 200);
  const mail = sent("api.resend.com")[0].body;
  assert.ok(!/evil|won|click/i.test(mail.html + mail.subject));
  assert.match(mail.html, /Hello there,/);
  ip = "203.0.113.20";
  for (const over of [{ resumeUrl: "https://evil.example/?s=3f2b8c1e-7a4d-4c1b-9e55-0123456789ab" }, { resumeUrl: O + "/?s=hello" }, { email: "a@b.fr,c@d.fr" }]) {
    assert.equal((await post("save_progress", save(over))).status, 400);
  }
  // same recipient from different connections: 2 a day
  const statuses = [];
  for (let i = 0; i < 3; i++) { ip = `203.0.113.${30 + i}`; statuses.push((await post("save_progress", save({ email: "victim@acme.fr" }))).status); }
  assert.deepEqual(statuses, [200, 200, 429]);
  // same connection, different recipients: 3 an hour
  ip = "203.0.113.40";
  const s2 = [];
  for (let i = 0; i < 4; i++) s2.push((await post("save_progress", save({ email: `p${i}@acme.fr` }))).status);
  assert.deepEqual(s2, [200, 200, 200, 429]);
});

test("labels: real names pass, anything that could carry a message does not", () => {
  for (const ok of ["Jean-François", "O’Brien", "Acme, Inc.", "AT&T", "J.P. Morgan", "3M", "株式会社", "L'Oréal (US)"]) assert.equal(guard.cleanLabel(ok, "-"), ok);
  for (const bad of ["evil.com", "www.evil", "http://x", "a@b.co", "call 555 123 4567", "a b c d e f g h i", "x".repeat(61), "<b>", "", null]) {
    assert.ok(["-", "b"].includes(guard.cleanLabel(bad, "-")), String(bad));
  }
});

test("submit: a real signature is saved and emailed, including a 15 MB quote", async () => {
  const r = await post("submit", signed({ quoteFile: { base64: "A".repeat(20 * 1024 * 1024), filename: "quote.pdf", contentType: "application/pdf" } }));
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual([d.saved, d.pdf, d.emailed], [true, true, { report: true, client: true }]);
  assert.match(sent("api.resend.com").find((c) => c.body.to[0].startsWith("marie")).body.html, /Acme Robotics[\s\S]*January 4, 2027/);
});

test("submit without a token is still recorded, but does not email the typed address", async () => {
  const r = await app.submit(req("/api/submit", { body: signed() }));
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).emailed, { report: true, client: false });
  assert.deepEqual(sent("api.resend.com").map((c) => c.body.to[0]), ["report@gershonconsulting.com"]);
});

test("submit: bots, huge answers, repeated recipients and floods", async () => {
  assert.equal((await post("submit", signed({ companyFax: "x" }))).status, 400);
  assert.equal((await post("submit", signed({ elapsedMs: 900 }))).status, 400);
  assert.equal((await post("submit", signed({}, { expectations: "x".repeat(20001) }))).status, 413);
  assert.equal(calls.length, 0);
  let last;
  for (let i = 0; i < 4; i++) { ip = `203.0.113.${60 + i}`; last = await (await post("submit", signed({}, { email: "one@acme.fr", companyName: "Visit evil.example", startDate: "go to evil.example" }))).json(); }
  assert.deepEqual([last.saved, last.emailed], [true, { report: true, client: false }]);
  for (const c of sent("api.resend.com").filter((c) => c.body.to[0] === "one@acme.fr")) assert.ok(!/evil/.test(c.body.html + c.body.text + c.body.subject));
  ip = "203.0.113.90";
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await post("submit", signed({}, { email: `u${i}@acme.fr` }))).status);
  assert.deepEqual([codes[9], codes[10]], [200, 429]);
});

test("submit: internal error details are not sent to the browser", async () => {
  airtableDown = true;
  delete process.env.RESEND_API_KEY;
  const r = await post("submit", signed());
  process.env.RESEND_API_KEY = "test-resend";
  assert.equal(r.status, 500);
  assert.ok(!/secret upstream|RESEND/.test(await r.text()));
});

test("rate limit counters are shared through the Cloudflare cache", async () => {
  const store = new Map();
  globalThis.caches = { default: { match: async (k) => store.get(k)?.clone(), put: async (k, v) => void store.set(k, v) } };
  const who = "ip:cache-test", rule = [{ max: 5, seconds: 3600 }];
  assert.equal(await guard.limited("t", who, rule), 0);
  assert.equal(store.size, 1);
  store.set([...store.keys()][0], new Response("5")); // counted meanwhile by another worker
  assert.ok((await guard.limited("t", who, rule)) > 0);
  globalThis.caches = { default: { match: async () => { throw new Error("down"); }, put: async () => { throw new Error("down"); } } };
  assert.equal(await guard.limited("t", "ip:other", rule), 0);
});

test("IPv6 callers are grouped by /64", () => {
  const of = (a) => guard.clientIp(req("/", { "cf-connecting-ip": a, body: {} }));
  assert.equal(of("2001:db8:1:2:aaaa::1"), of("2001:0db8:0001:0002:bbbb:0:0:9"));
  assert.notEqual(of("2001:db8:1:2::1"), of("2001:db8:1:3::1"));
});

test("browser helper: one token, renewed once when refused; signing works without the token route", async () => {
  const log = [];
  let refuse = 1, tokenDown = false;
  globalThis.fetch = async (path, init) => {
    log.push([path, init.headers?.["x-form-token"]]);
    if (path === "/api/form-token") return tokenDown ? Response.json({}, { status: 503 }) : Response.json({ token: "t" + log.length });
    return refuse-- > 0 ? Response.json({ error: "expired" }, { status: 401 }) : Response.json({ ok: 1 });
  };
  assert.deepEqual(await app.postForm("/api/chat", {}), { ok: 1 });
  assert.deepEqual(log.map((l) => l[0]), ["/api/form-token", "/api/chat", "/api/form-token", "/api/chat"]);
  await app.postForm("/api/chat", {});
  assert.equal(log.length, 5);
  tokenDown = true; refuse = 1; // forces a renewal that fails
  await assert.rejects(app.postForm("/api/chat", {}), /connection issue/);
  refuse = 1;
  assert.deepEqual(await app.postForm("/api/submit", {}, { tokenOptional: true }), { ok: 1 });
  globalThis.fetch = realFetch;
});
