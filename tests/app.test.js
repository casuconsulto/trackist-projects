// bun tests for the js port (server/app.js + server/oidc.js).
// spawns the real server on a scratch db, seeded oidc session
// file (same shape the python service writes), agent bearer.
import { test, expect, beforeAll, afterAll } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import {
  poolErrors, structureErrors, cleanPatch, applyPayload, parseNote,
} from "../server/app.js";

const ROOT = path.dirname(path.dirname(path.resolve(
  new URL(import.meta.url).pathname)));
const PORT = 18142;
const BASE = `http://127.0.0.1:${PORT}`;
let proc;
let tmp;
const oz = { cookie: "__Host-trackist_session=test-session-token",
             "x-csrf-token": "test-csrf" };
const agent = { authorization: "Bearer tok" };

async function req(method, p, body = null, headers = {}) {
  const r = await fetch(BASE + p, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === null ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return [r.status, json, r.headers, text];
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trackist-projects-"));
  const rec = { principal_id: "principal-test-1", username: "oz",
    scopes: ["openid", "profile", "trackist:projects:read",
             "trackist:projects:write", "trackist:proposals:accept"],
    csrf: "test-csrf", created_at: Math.floor(Date.now() / 1000),
    expires_at: Math.floor(Date.now() / 1000) + 86400,
    introspected_at: Math.floor(Date.now() / 1000) };
  fs.writeFileSync(path.join(tmp, "oidc-sessions.json"), JSON.stringify({
    [crypto.createHash("sha256").update("test-session-token")
      .digest("hex")]: rec }));
  proc = spawn("bun", [path.join(ROOT, "server/app.js"),
    "--port", String(PORT), "--db", path.join(tmp, "t.db")], {
    env: { ...process.env,
      AUTH_CLIENT_TRACKIST_SECRET: "test-client-secret",
      TRACKIST_PROJECTS_AGENT_TOKEN: "tok" },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try {
      const [s] = await req("GET", "/healthz");
      if (s === 200) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
});
afterAll(() => { proc.kill(); });

test("healthz + session + cors", async () => {
  const [s, b] = await req("GET", "/healthz");
  expect(s).toBe(200);
  expect(b).toMatchObject({ ok: true, service: "trackist-projects",
    auth_configured: true, oidc_configured: true, node: true });
  const good = "https://trackist.preview.casuconsulto.click";
  const [s2, b2, h2] = await req("GET", "/api/session", null,
    { origin: good });
  expect(s2).toBe(200);
  expect(b2.who).toBeNull();
  expect(h2.get("access-control-allow-origin")).toBe(good);
  expect(h2.get("access-control-allow-credentials")).toBe("true");
  const [, b3] = await req("GET", "/api/session", null, oz);
  expect(b3.who).toBe("oz");
  expect(b3.csrf).toBe("test-csrf");
  const [s4, , h4] = await req("OPTIONS", "/api/projects", null,
    { origin: good, "access-control-request-method": "POST",
      "access-control-request-headers": "content-type" });
  expect(s4).toBe(204);
  expect(h4.get("access-control-allow-methods")).toContain("POST");
  const [s5] = await req("OPTIONS", "/api/projects", null,
    { origin: "https://evil.example" });
  expect(s5).toBe(403);
});

test("login redirect carries SameSite=Lax pending cookie", async () => {
  const r = await fetch(BASE + "/login?next=/api/session",
    { redirect: "manual" });
  expect(r.status).toBe(303);
  const loc = r.headers.get("location");
  expect(loc).toContain("https://auth.casuconsulto.click/authorize?");
  expect(loc).toContain("client_id=trackist");
  expect(loc).toContain("code_challenge_method=S256");
  const cookie = r.headers.get("set-cookie");
  expect(cookie).toContain("__Host-trackist_session_pending=");
  expect(cookie).toContain("SameSite=Lax");
  expect(cookie).toContain("HttpOnly; Secure");
});

test("create/propose/accept flow, agent cannot accept", async () => {
  let [s] = await req("POST", "/api/projects",
    { title: "x", song: { patterns: [{}] } });
  expect(s).toBe(401);
  let b;
  [s, b] = await req("POST", "/api/projects",
    { title: "phonk",
      song: { bpm: 140, patterns: [{ lines: {} }] } }, agent);
  expect(s).toBe(201);
  const pid = b.project.id;
  expect(pid).toMatch(/^p-[a-z0-9]{20}$/);
  expect(b.project.player_url).toContain("/player/" + pid);
  expect(b.warnings[0].code).toBe("empty-song");
  [s, b] = await req("GET", `/api/projects/${pid}`);
  expect(s).toBe(200); // public read by id
  [s] = await req("GET", "/api/projects");
  expect(s).toBe(401);
  [s, b] = await req("GET", "/api/projects", null, agent);
  expect(s).toBe(200);
  expect(b.projects.length).toBeGreaterThan(0);
  expect(b.projects[0].song).toBeUndefined();
  let prop;
  [s, b] = await req("POST", `/api/projects/${pid}/proposals`,
    { title: "bass",
      payload: { pattern_index: 0, pattern: { lines: { 0: "C2" } } } },
    agent);
  expect(s).toBe(201);
  prop = b.proposal.id;
  [s] = await req("POST",
    `/api/projects/${pid}/proposals/${prop}/accept`, {}, agent);
  expect(s).toBe(403);
  [s, b] = await req("POST",
    `/api/projects/${pid}/proposals/${prop}/accept`, {}, oz);
  expect(s).toBe(200);
  expect(b.project.version).toBe(2);
  expect(b.project.song.patterns[0].lines["0"]).toBe("C2");
  [s] = await req("POST",
    `/api/projects/${pid}/proposals/${prop}/accept`, {}, oz);
  expect(s).toBe(409);
  // save-back oz only, stale refused
  [s] = await req("POST", `/api/projects/${pid}/save`,
    { song: { patterns: [] }, base_version: 2 }, agent);
  expect(s).toBe(403);
  [s, b] = await req("POST", `/api/projects/${pid}/save`,
    { song: { title: "phonk2", patterns: [{ lines: { 0: "D2" } }] },
      base_version: 1 }, oz);
  expect(s).toBe(409);
  expect(b.error).toBe("stale_base_version");
  [s, b] = await req("POST", `/api/projects/${pid}/save`,
    { song: { title: "phonk2", patterns: [{ lines: { 0: "D2" } }] },
      base_version: 2 }, oz);
  expect(s).toBe(200);
  expect(b.project.version).toBe(3);
});

test("structure + pool errors reject named", async () => {
  const [s, b] = await req("POST", "/api/projects", {
    title: "bad",
    song: { tracks: [{ name: "a", noteColumns: 99 }],
            instruments: [{ kind: "meta", name: "kit",
              mapping: { pads: [{ note: 36, child: "nope" }] } }],
            patterns: [] },
  }, agent);
  expect(s).toBe(400);
  expect(b.error).toContain("dangling pool reference: nope");
  expect(b.error).toContain("noteColumns must be an integer 1..12");
});

test("template instantiate + templates list", async () => {
  let [s, b] = await req("POST", "/api/projects", {
    title: "tpl",
    song: { template: true, bpm: 120, tracks: [{ name: "drums" }],
            instruments: [{ name: "kick", kind: "synth",
                            engine: "drum" }],
            patterns: [{ name: "intro", lines: {} }],
            sequence: [{ pattern: 0, name: "intro" }] },
  }, agent);
  expect(s).toBe(201);
  const tpl = b.project.id;
  [s, b] = await req("GET", "/api/templates");
  expect(s).toBe(200);
  const summary = b.templates.find((t) => t.id === tpl);
  expect(summary.instruments[0].name).toBe("kick");
  expect(summary.sections).toEqual(["intro"]);
  [s, b] = await req("POST", "/api/projects",
    { from_template: tpl, title: "copy" }, agent);
  expect(s).toBe(201);
  expect(b.project.derived_from).toBe(tpl);
  expect(b.project.song.template).toBeUndefined();
  [s] = await req("POST", "/api/projects",
    { from_template: b.project.id }, agent);
  expect(s).toBe(400); // non-template source
});

test("bake engine agent proposal + asset read", async () => {
  let [s, b] = await req("POST", "/api/projects",
    { title: "bakehost", song: { patterns: [{ lines: { 0: "C4" } }] } },
    agent);
  const pid = b.project.id;
  [s, b] = await req("POST", `/api/projects/${pid}/bake-instrument`,
    { engine: "basic", params: {}, settings: {}, duration: 0.25 },
    agent);
  expect(s).toBe(201);
  expect(b.instrument.kind).toBe("sample");
  expect(b.asset.url).toMatch(/^\/api\/assets\/[0-9a-f]{64}$/);
  const r = await fetch(BASE + b.asset.url);
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toContain("immutable");
  const wav = Buffer.from(await r.arrayBuffer());
  expect(wav.subarray(0, 4).toString()).toBe("RIFF");
  expect(wav.length).toBe(b.asset.bytes);
  [s] = await req("GET", "/api/assets/" + "0".repeat(64));
  expect(s).toBe(404);
});

test("unit: pool/structure/patch/note helpers", () => {
  expect(poolErrors({ instrumentPool: [{ name: "x" }] })[0])
    .toContain("no stable string id");
  expect(structureErrors({ tracks: [{ name: "g", group: true,
    parent: "h" }] })[0]).toContain("groups do not nest");
  const [cleaned, warnings] = cleanPatch(
    { patch: { meta: { bpm: 90, bogus: 1 } }, extra: 1 });
  expect(cleaned).toEqual({ patch: { meta: { bpm: 90 } } });
  expect(warnings.length).toBe(2);
  const [song, title] = applyPayload({ bpm: 1, patterns: [] },
    { patch: { meta: { title: "t", bpm: 2 } } });
  expect(song.bpm).toBe(2);
  expect(title).toBe("t");
  expect(parseNote("C-4")).toBe(48);
  expect(parseNote("C#4")).toBe(49);
  expect(parseNote(36)).toBe(36);
  expect(() => parseNote("H2")).toThrow("bad note");
});
