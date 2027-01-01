#!/usr/bin/env bun
// differential parity: python server/app.py vs js server/app.js,
// fresh db each, identical scripted sequence, status + body text
// + selected headers compared byte-for-byte after normalizing
// p-ids, timestamps, and login redirect/cookie values. then a
// cross-version phase: each runtime reads the other's db +
// session file. run: bun tests/differential.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pyJson } from "../server/app.js";

const ROOT = path.dirname(path.dirname(path.resolve(
  new URL(import.meta.url).pathname)));
const SCHEMA = { schema: "trackist-instrument-schema/1", engines: {
  subtractive: { live: true, params: [],
    settings: { osc1Type: ["saw", "square"] },
    presets: [{ id: "test-acid", name: "Test Acid",
      params: { cutoff: 650, resonance: 6 },
      settings: { osc1Type: "saw" } }] },
  drum: { live: true, params: [], settings: { model: ["kick", "snare"] },
    presets: [{ id: "test-kick", name: "Test Kick",
      params: { basePitch: 48 }, settings: { model: "kick" } }] },
}, meta: { params: [], mapping_types: ["kit", "layer", "split"] } };
const SONG = { schema: "trackist-project-song/1", title: "acid test",
  bpm: 132, lpb: 4,
  tracks: [{ name: "drums", volume: 0.9, panning: 0.5,
             defaultInstrument: 0 },
           { name: "bass", volume: 0.8, panning: 0.5,
             defaultInstrument: 1 }],
  instruments: [{ name: "kit", kind: "synth", engine: "drum",
                  params: {}, settings: { model: "kick" } },
                { name: "bass", kind: "synth", engine: "subtractive",
                  params: { cutoff: 650 },
                  settings: { osc1Type: "saw" } }],
  patterns: [{ name: "intro", length: 16,
               lines: { 0: { notes: [{ note: "C-4", instrument: 0,
                                       track: 0 }] } } },
             { name: "verse", length: 16, lines: {} }],
  sequence: [{ pattern: 0 }, { pattern: 1 }] };
const AGENT = { authorization: "Bearer tok" };
const OZ = { cookie: "__Host-trackist_session=test-session-token",
             "x-csrf-token": "test-csrf" };
const OZ_NOCSRF = { cookie: OZ.cookie };

function seedSession(dir) {
  const t = Math.floor(Date.now() / 1000);
  const rec = { principal_id: "principal-test-1", username: "oz",
    scopes: ["openid", "profile", "trackist:projects:read",
             "trackist:projects:write", "trackist:proposals:accept"],
    csrf: "test-csrf", created_at: t, expires_at: t + 86400,
    introspected_at: t };
  fs.writeFileSync(path.join(dir, "oidc-sessions.json"), JSON.stringify({
    [crypto.createHash("sha256").update("test-session-token")
      .digest("hex")]: rec }));
}
function normalize(text) {
  return text
    .replace(/p-[a-z0-9]{20}/g, "p-X")
    .replace(/"(created_at|updated_at|decided_at)": \d+/g, '"$1": 0')
    .replace(/(state|nonce|code_challenge)=[^&"]+/g, "$1=X")
    .replace(/(__Host-trackist_session(_pending)?=)[^;"]+/g, "$1X");
}
async function runSide(port, label) {
  const base = `http://127.0.0.1:${port}`;
  const out = [];
  const vars = {};
  async function req(name, method, p, body = null, headers = {},
      opts = {}) {
    const pathSub = p.replace(/\{(\w+)\}/g, (_, k) => vars[k]);
    const r = await fetch(base + pathSub, {
      method, redirect: "manual",
      headers: { "content-type": "application/json",
        // python caches the session on the keep-alive handler
        // instance (anon first request poisons later oz ones on
        // a pooled connection); js is per-request. close per
        // request to compare intended behavior.
        connection: "close", ...headers },
      body: body === null ? undefined
        : typeof body === "string" ? body : JSON.stringify(body),
    });
    const buf = Buffer.from(await r.arrayBuffer());
    let text = buf.toString();
    if (opts.hashBody) {
      text = "sha256:" + crypto.createHash("sha256")
        .update(buf).digest("hex") + " bytes:" + buf.length;
    }
    if (opts.sortProjects) {
      const j = JSON.parse(text);
      const key = j.projects ? "projects" : "templates";
      const scrub = (v) => {
        if (Array.isArray(v)) return v.map(scrub);
        if (v && typeof v === "object") {
          return Object.fromEntries(Object.entries(v).map(([k, val]) =>
            [k, ["created_at", "updated_at", "decided_at"].includes(k)
              ? 0 : scrub(val)]));
        }
        return v;
      };
      const items = scrub(j[key]);
      items.sort((a, b) => a.title.localeCompare(b.title)
        || pyJson(a).localeCompare(pyJson(b)));
      text = pyJson({ [key]: items });
    }
    if (opts.normalizeAssetSha) {
      // drum renders are noise-based, not byte-deterministic
      // (render_cache exists for exactly this); shape still compared.
      text = text.replace(/sha256:[0-9a-f]{64}/g, "sha256:X")
        .replace(/"sha256": "[0-9a-f]{64}"/g, '"sha256": "X"')
        .replace(/\/api\/assets\/[0-9a-f]{64}/g, "/api/assets/X");
    }
    const hdrs = {};
    for (const h of ["content-type", "cache-control",
        "access-control-allow-origin",
        "access-control-allow-credentials", "vary", "location",
        "set-cookie", "access-control-allow-methods",
        "access-control-allow-headers", "access-control-max-age"]) {
      const v = r.headers.get(h);
      if (v !== null) hdrs[h] = normalize(v);
    }
    out.push({ name, status: r.status, headers: hdrs,
               body: normalize(text) });
    let json = null;
    try { json = JSON.parse(buf.toString()); } catch {}
    return [r.status, json];
  }
  const good = "https://trackist.preview.casuconsulto.click";
  await req("healthz", "GET", "/healthz");
  await req("root", "GET", "/");
  await req("root-head", "HEAD", "/", null, { connection: "close" });
  await req("session-anon", "GET", "/api/session");
  await req("session-agent", "GET", "/api/session", null, AGENT);
  await req("session-oz", "GET", "/api/session", null, OZ);
  await req("session-bad-cookie", "GET", "/api/session", null,
    { cookie: "__Host-trackist_session=nope" });
  await req("session-old-cookie", "GET", "/api/session", null,
    { cookie: "trackist_projects_session=test-session-token" });
  await req("login", "GET", "/login?next=/api/session");
  await req("login-logged-in", "GET", "/login", null, OZ);
  await req("callback-error", "GET", "/auth/callback?error=denied");
  await req("callback-state", "GET", "/auth/callback?code=x&state=y");
  await req("logout", "GET", "/logout");
  await req("unknown-route", "GET", "/nope");
  await req("put-method", "PUT", "/api/projects", {});
  await req("options-good", "OPTIONS", "/api/projects", null,
    { origin: good, "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-csrf-token" });
  await req("options-bad", "OPTIONS", "/api/projects", null,
    { origin: "https://evil.example" });
  await req("cors-session", "GET", "/api/session", null,
    { origin: good });
  await req("list-unauth", "GET", "/api/projects");
  await req("create-unauth", "POST", "/api/projects",
    { title: "x", song: SONG });
  await req("create-bad-structure", "POST", "/api/projects",
    { title: "bad", song: { tracks: [{ name: "a", noteColumns: 99 },
      { name: "g", group: true, parent: "h" },
      { name: "c", parent: "missing" }],
      patterns: [{ lines: { 0: { notes: [
        { note: "C4", column: 12, track: 0 },
        { note: "D4", column: 0, track: 0 },
        { note: "E4", column: 0, track: 0 }] } } }] } }, AGENT);
  await req("create-pool-dangling", "POST", "/api/projects",
    { title: "bad2", song: { instruments: [{ kind: "meta",
        name: "kit", mapping: { pads: [{ note: 36, child: "nope" }] } }],
      instrumentPool: [{ name: "noid" }, { id: "dup", name: "a" },
                       { id: "dup", name: "b" }],
      patterns: [{ lines: { 0: "C4" } }] } }, AGENT);
  let [, b] = await req("create", "POST", "/api/projects",
    { title: "acid test", song: SONG }, AGENT);
  vars.pid = b.project.id;
  await req("get-public", "GET", "/api/projects/{pid}");
  await req("get-unknown", "GET",
    "/api/projects/p-00000000000000000000");
  await req("get-bad-id", "GET", "/api/projects/p-short");
  await req("list-agent", "GET", "/api/projects", null, AGENT,
    { sortProjects: true });
  await req("proposals-empty", "GET", "/api/projects/{pid}/proposals");
  [, b] = await req("propose-pattern", "POST",
    "/api/projects/{pid}/proposals",
    { title: "bassline",
      payload: { pattern_index: 1, pattern: { name: "verse",
        lines: { 0: "C2" } } }, rationale: "because" }, AGENT);
  vars.prop1 = b.proposal.id;
  [, b] = await req("propose-patch-meta", "POST",
    "/api/projects/{pid}/proposals",
    { title: "meta", payload: { patch: { meta: { bpm: 140,
        bogus: 1 } }, extra: 1 } }, AGENT);
  vars.prop2 = b.proposal.id;
  await req("propose-patch-bad", "POST", "/api/projects/{pid}/proposals",
    { title: "bad", payload: { patch: { nope: [] } } }, AGENT);
  await req("propose-no-payload", "POST",
    "/api/projects/{pid}/proposals", { title: "bad" }, AGENT);
  await req("accept-agent", "POST",
    "/api/projects/{pid}/proposals/{prop1}/accept", {}, AGENT);
  await req("accept-nocsrf", "POST",
    "/api/projects/{pid}/proposals/{prop1}/accept", {}, OZ_NOCSRF);
  await req("accept-oz", "POST",
    "/api/projects/{pid}/proposals/{prop1}/accept", {}, OZ);
  await req("accept-again", "POST",
    "/api/projects/{pid}/proposals/{prop1}/accept", {}, OZ);
  await req("reject-oz", "POST",
    "/api/projects/{pid}/proposals/{prop2}/reject", null, OZ);
  [, b] = await req("propose-stale", "POST",
    "/api/projects/{pid}/proposals",
    { title: "stale", base_version: 1,
      payload: { patch: { meta: { bpm: 150 } } } }, AGENT);
  vars.prop3 = b.proposal.id;
  await req("accept-stale", "POST",
    "/api/projects/{pid}/proposals/{prop3}/accept", {}, OZ);
  await req("accept-stale-confirmed", "POST",
    "/api/projects/{pid}/proposals/{prop3}/accept",
    { confirm_stale: true }, OZ);
  await req("save-agent", "POST", "/api/projects/{pid}/save",
    { song: SONG, base_version: 3 }, AGENT);
  await req("save-stale", "POST", "/api/projects/{pid}/save",
    { song: SONG, base_version: 1 }, OZ);
  await req("save-oz", "POST", "/api/projects/{pid}/save",
    { song: { ...SONG, title: "acid test 2" }, base_version: 3 }, OZ);
  await req("save-bad-base", "POST", "/api/projects/{pid}/save",
    { song: SONG, base_version: "4" }, OZ);
  [, b] = await req("create-template", "POST", "/api/projects",
    { title: "tpl", song: { template: true, bpm: 120, lpb: 4,
        templateNotes: "starter",
        tracks: [{ name: "drums" }],
        instruments: [{ name: "kit", kind: "meta",
          mapping: { pads: [{ note: 36, child: "kick1" }] } }],
        instrumentPool: [{ id: "kick1", name: "kick", kind: "synth",
          engine: "drum", params: {}, settings: { model: "kick" } }],
        patterns: [{ name: "intro", lines: {} }],
        sequence: [{ pattern: 0, name: "intro" }, { pattern: 0 }] } },
    AGENT);
  vars.tpl = b.project.id;
  await req("templates", "GET", "/api/templates", null, {},
    { sortProjects: true });
  [, b] = await req("instantiate", "POST", "/api/projects",
    { from_template: vars.tpl, title: "from tpl" }, AGENT);
  vars.inst = b.project.id;
  await req("instantiate-non-template", "POST", "/api/projects",
    { from_template: vars.pid }, AGENT);
  await req("instantiate-unknown", "POST", "/api/projects",
    { from_template: "p-00000000000000000000" }, AGENT);
  [, b] = await req("bake-preset-agent", "POST",
    "/api/projects/{pid}/bake-instrument",
    { preset: "test-acid", duration: 0.25 }, AGENT);
  vars.asset = b.asset.sha256;
  vars.bakeProp = b.proposal.id;
  await req("asset-get", "GET", "/api/assets/{asset}", null, {},
    { hashBody: true });
  await req("asset-head", "HEAD", "/api/assets/{asset}", null, { connection: "close" });
  await req("asset-unknown", "GET", "/api/assets/" + "0".repeat(64));
  await req("asset-bad", "GET", "/api/assets/nope");
  await req("bake-oz-direct", "POST",
    "/api/projects/{pid}/bake-instrument",
    { instrument_index: 1, duration: 0.25 }, OZ);
  await req("bake-two-sources", "POST",
    "/api/projects/{pid}/bake-instrument",
    { preset: "test-acid", engine: "basic" }, AGENT);
  await req("bake-bad-index", "POST",
    "/api/projects/{pid}/bake-instrument",
    { instrument_index: 99 }, AGENT);
  await req("bake-unknown-preset", "POST",
    "/api/projects/{pid}/bake-instrument",
    { preset: "nope" }, AGENT);
  await req("bake-duration", "POST",
    "/api/projects/{pid}/bake-instrument",
    { engine: "basic", params: {}, settings: {}, duration: 99 },
    AGENT);
  await req("bake-pool-agent", "POST",
    "/api/projects/{tpl}/bake-instrument",
    { pool_id: "kick1", duration: 0.25 }, AGENT,
    { normalizeAssetSha: true });
  await req("bake-pad-pool", "POST",
    "/api/projects/{tpl}/bake-instrument",
    { instrument_index: 0, pad_note: 36, duration: 0.25 }, OZ,
    { normalizeAssetSha: true });
  await req("bake-pad-missing", "POST",
    "/api/projects/{tpl}/bake-instrument",
    { instrument_index: 0, pad_note: 99 }, AGENT);
  await req("create-bake-true", "POST", "/api/projects",
    { title: "baketrue", song: { patterns: [{ lines: { 0: "C4" } }],
        instruments: [{ name: "sine", kind: "synth", engine: "basic",
          params: {}, settings: {}, bake: true }] } }, AGENT);
  await req("create-bake-true-fail", "POST", "/api/projects",
    { title: "bakefail", song: { patterns: [{ lines: { 0: "C4" } }],
        instruments: [{ name: "bad", kind: "synth", engine: "nope",
          params: {}, settings: {}, bake: true }] } }, AGENT);
  await req("proposals-list", "GET", "/api/projects/{pid}/proposals");
  await req("list-final", "GET", "/api/projects", null, OZ,
    { sortProjects: true });
  await req("healthz-final", "GET", "/healthz");
  await req("trailing-slash", "GET", "/api/projects/{pid}/");
  await req("deploy-token-missing", "GET", "/.deploy-token");
  console.log(`${label}: ${out.length} cases`);
  return { out, vars };
}

const schemaSrv = http.createServer((req, res) => {
  const body = JSON.stringify(SCHEMA);
  res.writeHead(200, { "content-type": "application/json",
    "content-length": body.length });
  res.end(body);
});
await new Promise((r) => schemaSrv.listen(18154, "127.0.0.1", r));

async function start(kind, port, dir) {
  seedSession(dir);
  const env = { ...process.env,
    AUTH_CLIENT_TRACKIST_SECRET: "test-client-secret",
    TRACKIST_PROJECTS_AGENT_TOKEN: "tok",
    TRACKIST_SCHEMA_URL: "http://127.0.0.1:18154/instrument-schema.json" };
  const cmd = kind === "py"
    ? ["python3", path.join(ROOT, "server/app.py")]
    : ["bun", path.join(ROOT, "server/app.js")];
  const p = spawn(cmd[0], [...cmd.slice(1), "--port", String(port),
    "--db", path.join(dir, "t.db")], { env, stdio: "ignore" });
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return p;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${kind} did not start`);
}

const pyDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-diff-py-"));
const jsDir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-diff-js-"));
let py = await start("py", 18151, pyDir);
let js = await start("js", 18152, jsDir);
const pyRun = await runSide(18151, "python");
const jsRun = await runSide(18152, "javascript");
py.kill(); js.kill();
await new Promise((r) => setTimeout(r, 300));

// cross-version: py reads js db/session, js reads py db/session
const cross = [];
for (const [kind, port, dir, pid] of [
    ["py", 18151, jsDir, jsRun.vars.pid],
    ["js", 18152, pyDir, pyRun.vars.pid]]) {
  const p = await start(kind, port, dir);
  const r = await fetch(`http://127.0.0.1:${port}/api/projects/${pid}`, { headers: { connection: "close" } });
  const j = await r.json();
  const s = await fetch(`http://127.0.0.1:${port}/api/session`,
    { headers: { ...OZ, connection: "close" } });
  const sj = await s.json();
  cross.push({ kind, status: r.status, title: j.project?.title, err: j.error,
    version: j.project?.version, who: sj.who });
  p.kill();
  await new Promise((r2) => setTimeout(r2, 200));
}
schemaSrv.close();
console.log("cross-version:", JSON.stringify(cross));

let diffs = 0;
for (let i = 0; i < pyRun.out.length; i++) {
  const a = pyRun.out[i];
  const b = jsRun.out[i];
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    diffs++;
    console.log(`DIFF ${a.name}:`);
    console.log("  py:", JSON.stringify(a).slice(0, 600));
    console.log("  js:", JSON.stringify(b).slice(0, 600));
  }
}
console.log(`differential: ${pyRun.out.length} cases, ${diffs} diffs`);
process.exit(diffs ? 1 : 0);
