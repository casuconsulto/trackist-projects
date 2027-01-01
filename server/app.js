#!/usr/bin/env bun
// trackist-projects — server-side trackist projects, p-<id> links.
//
// javascript/bun port of server/app.py (oz 2026-12-31
// python->js port; component trackist/projects, the dev
// environment unit serving the prod api — resident tenancy
// earned by that wiring, see registry). agent creates project
// from pattern json / proposes pattern versions; oz accepts or
// rejects (session only, never agent token). accepted grid is
// versioned, never overwritten in place. bun:sqlite, same db
// file/schema/migrations as the python service, so the python
// tree stays a working rollback on the same state.
//
// human login is unified auth (spec unified-auth slice 2):
// oidc-lite code+PKCE against auth.casuconsulto.click, client
// `trackist`, scopes trackist:projects:read/write +
// trackist:proposals:accept. no passcode form. agent bearer
// unchanged; public p-id reads stay public. session writes
// need csrf (token from GET /api/session). session cookie
// __Host-trackist_session, SameSite=Lax (server/oidc.js).
//
// parity notes: responses and stored song/payload json use
// python json.dumps shape (", " / ": " separators,
// ensure_ascii); float-valued json numbers lose the python
// ".0" (1.0 -> 1, same json number) and integral floats pass
// integer checks python rejected — json.parse cannot tell
// them apart. one deliberate fix: python cached the session on
// the keep-alive handler instance, so an anon first request
// poisoned later oz requests on a pooled connection; here the
// context is per-request. bake still renders through node + the vendored
// engines (server/render.mjs), unchanged.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import { OIDCClient } from "./oidc.js";

const PID = /^p-[a-z0-9]{16,32}$/;
const MAX_BODY = 512 * 1024;
const MAX_PROJECTS = 200;
const MAX_PENDING = 50;
const CFG = {};
const RATE = {};
// frontend origins allowed credentialed cross-origin reads/writes
// (trackist editor/player on canonical + preview/dev hosts).
const CORS_ORIGINS = new Set([
  "https://trackist.casuconsulto.click",
  "https://trackist.preview.casuconsulto.click",
  "https://trackist.dev.casuconsulto.click",
  "https://preview.casuconsulto.click",
]);

const env = (n) => process.env["TRACKIST_PROJECTS_" + n];
function loadEnv(p) {
  if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
    for (const rawLine of fs.readFileSync(p, "utf8").split("\n")) {
      const line = rawLine.trim();
      if (line && !line.startsWith("#") && line.includes("=")) {
        const i = line.indexOf("=");
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim().replace(/^"+|"+$/g, "");
        if (!(k in process.env)) process.env[k] = v;
      }
    }
  }
}
const now = () => Math.floor(Date.now() / 1000);

// ---- python semantics helpers ------------------------------------
const isObj = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isInt = (v) => typeof v === "number" && Number.isInteger(v);
function pyTruthy(v) {
  if (v === null || v === undefined || v === false) return false;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string" || Array.isArray(v)) return v.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}
const pyOr = (a, b) => (pyTruthy(a) ? a : b);
// python iteration over a json value: list, dict keys, string chars.
function pyList(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isObj(v)) return Object.keys(v);
  throw new Error(`'${typeof v}' object is not iterable`);
}
function pyRepr(v) {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") {
    const q = v.includes("'") && !v.includes('"') ? '"' : "'";
    return q + v.replace(/\\/g, "\\\\")
      .replace(new RegExp(q, "g"), "\\" + q) + q;
  }
  if (Array.isArray(v)) return "[" + v.map(pyRepr).join(", ") + "]";
  if (typeof v === "object") {
    return "{" + Object.entries(v)
      .map(([k, val]) => pyRepr(k) + ": " + pyRepr(val)).join(", ") + "}";
  }
  return String(v);
}
function pyStr(v) {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (Array.isArray(v) || typeof v === "object") return pyRepr(v);
  return String(v);
}
const slice200 = (s) => [...s].slice(0, 200).join("");
const slice2000 = (s) => [...s].slice(0, 2000).join("");
// python json.dumps shape: ", " / ": " separators, ensure_ascii.
function pyJson(obj, sortKeys = false) {
  if (obj === null || obj === undefined) return "null";
  if (obj === true) return "true";
  if (obj === false) return "false";
  if (typeof obj === "number") {
    return Number.isFinite(obj) ? String(obj) : "null";
  }
  if (typeof obj === "string") {
    return JSON.stringify(obj).replace(/[\u007f-\uffff]/g,
      (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map((v) => pyJson(v, sortKeys)).join(", ") + "]";
  }
  const keys = Object.keys(obj);
  if (sortKeys) keys.sort();
  return "{" + keys.map(
    (k) => pyJson(k, sortKeys) + ": " + pyJson(obj[k], sortKeys))
    .join(", ") + "}";
}
function pyInt(v) {
  // python int(): bool -> 0/1, float truncates, str parses.
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) {
    return parseInt(v.trim(), 10);
  }
  throw new Error(`invalid literal for int(): ${pyRepr(v)}`);
}
function getAttr(obj, name) {
  // data.get(...) on a non-dict: python AttributeError -> 500.
  if (!isObj(obj)) {
    const t = obj === null ? "NoneType"
      : Array.isArray(obj) ? "list" : typeof obj;
    throw new Error(`'${t}' object has no attribute '${name}'`);
  }
  return obj[name];
}
function which(cmd) {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function oidc() {
  // unified-auth client for this surface (registry: client trackist).
  const dbDir = path.dirname(
    path.resolve(CFG.db || "trackist-projects.db"));
  return new OIDCClient({
    clientId: env("OIDC_CLIENT_ID") || "trackist",
    secretVar: env("OIDC_SECRET_VAR") || "AUTH_CLIENT_TRACKIST_SECRET",
    redirectUri: env("OIDC_REDIRECT_URI")
      || "https://trackist.casuconsulto.click/auth/callback",
    scopes: ["trackist:projects:read", "trackist:projects:write",
             "trackist:proposals:accept"],
    cookie: "__Host-trackist_session",
    sessionFile: path.join(dbDir, "oidc-sessions.json"),
    sessionFileVar: "TRACKIST_OIDC_SESSION_FILE",
    oldCookies: ["trackist_projects_session"],
  });
}
function authConfigured() {
  // true when agent token and the oidc client secret are both set.
  return Boolean(env("AGENT_TOKEN") && oidc().configured);
}
let DB = null;
function db() {
  if (!DB) {
    DB = new Database(CFG.db);
    DB.exec("PRAGMA journal_mode=WAL");
    DB.exec("PRAGMA busy_timeout=5000");
  }
  return DB;
}
function initDb() {
  fs.mkdirSync(path.dirname(path.resolve(CFG.db)), { recursive: true });
  const c = db();
  c.exec(`
    CREATE TABLE IF NOT EXISTS projects(
      id TEXT PRIMARY KEY, title TEXT NOT NULL, song TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, created_by TEXT DEFAULT '',
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS versions(
      project_id TEXT NOT NULL, version INTEGER NOT NULL, song TEXT NOT NULL,
      author TEXT DEFAULT '', created_at INTEGER NOT NULL,
      PRIMARY KEY(project_id, version));
    CREATE TABLE IF NOT EXISTS proposals(
      id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL,
      title TEXT NOT NULL, payload TEXT NOT NULL, rationale TEXT DEFAULT '',
      author TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, decided_at INTEGER);
  `);
  // additive migrations (same db backs canonical: backward
  // compatible only). base_version: project version a
  // proposal was written against; legacy rows backfill to
  // the project's version at migration time.
  const pcols = new Set(
    c.query("PRAGMA table_info(proposals)").all().map((r) => r.name));
  if (!pcols.has("base_version")) {
    c.exec("ALTER TABLE proposals ADD COLUMN base_version INTEGER");
  }
  c.exec(`UPDATE proposals SET base_version=
    (SELECT version FROM projects WHERE projects.id=proposals.project_id)
    WHERE base_version IS NULL`);
  // derived_from: template a project was instantiated from.
  const jcols = new Set(
    c.query("PRAGMA table_info(projects)").all().map((r) => r.name));
  if (!jcols.has("derived_from")) {
    c.exec("ALTER TABLE projects ADD COLUMN derived_from TEXT");
  }
  for (const r of c.query(
      "SELECT id, song FROM projects WHERE derived_from IS NULL").all()) {
    let src = null;
    try { src = JSON.parse(r.song).derived_from; } catch {}
    if (src) {
      c.query("UPDATE projects SET derived_from=? WHERE id=?")
        .run(src, r.id);
    }
  }
  // render assets (phase 1d bake): content-addressed wav
  // blobs beside the db; render_cache maps a canonical
  // render spec to its asset so identical params never
  // re-render (noise engines are not byte-deterministic).
  c.exec(`
    CREATE TABLE IF NOT EXISTS assets(
      sha256 TEXT PRIMARY KEY, bytes INTEGER NOT NULL,
      content_type TEXT NOT NULL, created_by TEXT DEFAULT '',
      created_at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'render');
    CREATE TABLE IF NOT EXISTS render_cache(
      render_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, meta TEXT NOT NULL);
  `);
}
function links(pid) {
  const base = CFG.trackist_base || "https://trackist.casuconsulto.click";
  return { editor_url: `${base}/${pid}`,
           player_url: `${base}/player/${pid}`,
           api_url: `${CFG.public_base || ""}/api/projects/${pid}` };
}
function projDict(r, full = true) {
  const d = { id: r.id, title: r.title, version: r.version,
    created_by: r.created_by, created_at: r.created_at,
    updated_at: r.updated_at,
    derived_from: r.derived_from ?? null, ...links(r.id) };
  if (full) {
    d.song = JSON.parse(r.song);
    if (d.derived_from === null) {
      d.derived_from = d.song.derived_from ?? null;
    }
  }
  return d;
}
function lineHasNotes(line) {
  if (typeof line === "string") {
    const s = line.trim();
    return Boolean(s) && s !== "---" && s !== "OFF";
  }
  if (Array.isArray(line)) return line.some(lineHasNotes);
  if (isObj(line)) {
    if (Array.isArray(line.notes) && line.notes.length) return true;
    const n = line.note;
    return n !== null && n !== undefined
      && !["", "---", "OFF"].includes(String(n).trim());
  }
  return false;
}
function songHasNotes(song) {
  // any note in any pattern, across the loose pattern shapes
  // (lines dict|list, per-track lines, string lines).
  for (const pat of pyList(pyOr(song.patterns, []))) {
    if (!isObj(pat)) continue;
    const holders = [pat,
      ...(Array.isArray(pat.tracks) ? pat.tracks : []).filter(isObj)];
    for (const h of holders) {
      const lines = h.lines;
      const vals = isObj(lines) ? Object.values(lines) : lines;
      if (Array.isArray(vals) && vals.some(lineHasNotes)) return true;
    }
  }
  return false;
}
function templateWarnings(song) {
  // [{code, message}] — a template with notes is a demo song;
  // a non-template with no notes probably wants the flag.
  if (!isObj(song)) return [];
  const notes = songHasNotes(song);
  if (song.template === true && notes) {
    return [{ code: "template-has-notes",
      message: "template song contains notes; it reads as a demo song" }];
  }
  if (song.template !== true && !notes) {
    return [{ code: "empty-song",
      message: "song has no notes; set template:true if it is a template" }];
  }
  return [];
}
function templateSummary(r) {
  const song = JSON.parse(r.song);
  const pats = pyOr(song.patterns, []);
  const sections = [];
  for (const e of pyList(pyOr(song.sequence, []))) {
    let idx = isObj(e) ? e.pattern : e;
    if (typeof idx === "boolean") idx = idx ? 1 : 0; // python int
    if (isObj(e) && pyTruthy(e.name)) sections.push(pyStr(e.name));
    else if (isInt(idx) && idx >= 0 && idx < pats.length
        && isObj(pats[idx])) {
      sections.push(pyStr(pyOr(pats[idx].name,
        `pattern ${String(idx + 1).padStart(2, "0")}`)));
    } else if (typeof e === "string") sections.push(e);
    else sections.push(pyStr(idx));
  }
  const instSummary = (inst) => {
    if (isObj(inst)) {
      const s = { name: pyStr(pyOr(inst.name, "")),
                  kind: pyOr(inst.kind, "synth") };
      if (pyTruthy(inst.engine)) s.engine = inst.engine;
      if (pyTruthy(inst.id)) s.id = inst.id;
      return s;
    }
    return { name: pyStr(inst), kind: "synth" };
  };
  const instruments = pyList(pyOr(song.instruments, [])).map(instSummary);
  // pool-form songs keep the kit in instruments and its
  // sub-instruments in instrumentPool; the summary names
  // both so a pool-form template does not read as kit-only.
  const pool = pyList(pyOr(song.instrumentPool, [])).map(instSummary);
  const tracks = pyList(pyOr(song.tracks, [])).map((t) =>
    isObj(t) ? pyStr(pyOr(t.name, "")) : pyStr(t));
  const lk = links(r.id);
  return { id: r.id, title: r.title, bpm: song.bpm ?? null,
    lpb: song.lpb ?? null, templateNotes: song.templateNotes ?? null,
    instruments, instrumentPool: pool, tracks, sections,
    editor_url: lk.editor_url, player_url: lk.player_url };
}
// --- sub-instruments: the pool --------------------------------------
// song json gains instrumentPool[]: full instrument definitions
// (synth/sample/meta, same shapes as instruments[]) each with a
// stable string id. meta mapping pads/layers/zones and children
// reference pool ids as child: "<pool-id>"; legacy integer child
// references into instruments[] stay accepted. the backend stores
// songs opaquely except where it must resolve a reference itself
// (bake) or a write would store a dangling pool reference —
// those reject named. param validation stays in casu-mcp.
function metaChildRefs(entry) {
  // child references of a meta entry: children list plus
  // mapping pads/layers/zones, ints (legacy) and pool-id strings.
  const refs = [];
  if (!isObj(entry) || entry.kind !== "meta") return refs;
  for (const ch of pyList(pyOr(entry.children, []))) refs.push(ch);
  const mapping = entry.mapping;
  if (isObj(mapping)) {
    for (const group of ["pads", "layers", "zones"]) {
      for (const item of pyList(pyOr(mapping[group], []))) {
        if (isObj(item) && "child" in item) refs.push(item.child);
      }
    }
  }
  return refs;
}
function poolErrors(song) {
  // named structural pool problems in a song about to be
  // stored: pool entries without a stable string id, duplicate
  // ids, and meta references to pool ids that do not exist
  // (dangling pool references). legacy integer child references
  // are not checked here (opaque storage; casu-mcp validates).
  if (!isObj(song)) return [];
  const errors = [];
  const seen = new Set();
  const pool = song.instrumentPool;
  if (pool !== null && pool !== undefined && !Array.isArray(pool)) {
    return ["instrumentPool must be a list"];
  }
  (pool || []).forEach((entry, i) => {
    if (!isObj(entry)) {
      errors.push(`instrumentPool entry ${i} must be an object`);
      return;
    }
    const pid = entry.id;
    if (typeof pid !== "string" || !pid) {
      errors.push(`instrumentPool entry ${i} ` +
        `(${pyOr(entry.name, "unnamed")}) has no stable string id`);
    } else if (seen.has(pid)) {
      errors.push(`duplicate pool instrument id: ${pid}`);
    } else seen.add(pid);
  });
  const holders = [
    ...pyList(pyOr(song.instruments, [])).map((e) => ["instrument", e]),
    ...(pool || []).map((e) => ["pool instrument", e]),
  ];
  for (const [label, entry] of holders) {
    for (const ref of metaChildRefs(entry)) {
      if (typeof ref === "string" && !seen.has(ref)) {
        const name = pyOr(entry.name, "unnamed");
        errors.push(`${label} (${name}): dangling pool reference: ${ref}`);
      }
    }
  }
  return errors;
}
function structureErrors(song) {
  // named note-column / track-group structural problems in a
  // song about to be stored (jobs 2+3): note column out of
  // range, track noteColumns out of range, parent that is not
  // a group, nested groups, missing parent. the frontend
  // converter normalizes contiguity and warns/widens; storage
  // refuses only what cannot be interpreted.
  if (!isObj(song)) return [];
  const errors = [];
  let tracks = song.tracks;
  if (tracks !== null && tracks !== undefined
      && !Array.isArray(tracks)) {
    return ["tracks must be a list"];
  }
  tracks = tracks || [];
  const groupNames = {};
  tracks.forEach((track, i) => {
    if (!isObj(track)) {
      errors.push(`track ${i} must be an object`);
      return;
    }
    const name = pyOr(track.name, `track ${i}`);
    const cols = track.noteColumns;
    if (cols !== null && cols !== undefined) {
      if (!isInt(cols) || cols < 1 || cols > 12) {
        errors.push(`track "${name}": noteColumns must be an ` +
          `integer 1..12, got ${pyRepr(cols)}`);
      }
    }
    if (track.group === true) {
      if (name in groupNames) {
        errors.push(`duplicate group name: "${name}"`);
      }
      groupNames[name] = i;
      if ((track.parent ?? null) !== null
          || (track.parentIndex ?? null) !== null) {
        errors.push(`group "${name}" cannot have a parent — ` +
          "groups do not nest");
      }
    }
  });
  tracks.forEach((track, i) => {
    if (!isObj(track) || track.group === true) return;
    const name = pyOr(track.name, `track ${i}`);
    const parentIndex = track.parentIndex ?? null;
    const parentName = track.parent ?? null;
    if (parentIndex !== null) {
      if (!isInt(parentIndex) || parentIndex < 0
          || parentIndex >= tracks.length) {
        errors.push(`track "${name}": parentIndex ` +
          `${pyRepr(parentIndex)} does not name a track`);
      } else if (!(isObj(tracks[parentIndex])
          && tracks[parentIndex].group === true)) {
        errors.push(`track "${name}": parentIndex ${parentIndex} ` +
          "is not a group track");
      }
    } else if (parentName !== null) {
      if (!(parentName in groupNames)) {
        errors.push(`track "${name}": parent group ` +
          `"${parentName}" does not exist`);
      }
    }
  });
  function walkNotes(node, where) {
    if (isObj(node)) {
      const notes = node.notes;
      if (Array.isArray(notes)) {
        for (const note of notes) {
          if (isObj(note) && "column" in note) {
            const col = note.column;
            if (!isInt(col) || col < 0 || col > 11) {
              errors.push(`${where}: note column must be ` +
                `an integer 0..11, got ${pyRepr(col)}`);
            }
          }
        }
      }
      for (const [key, value] of Object.entries(node)) {
        if (key !== "notes") walkNotes(value, where);
      }
    } else if (Array.isArray(node)) {
      for (const value of node) walkNotes(value, where);
    }
  }
  pyList(pyOr(song.patterns, [])).forEach((pattern, pi) => {
    walkNotes(pattern, `pattern ${pi}`);
  });
  // duplicate note cells: two notes addressed to the same
  // track+column+line — converter last-one-wins at load, so
  // storage refuses named (oz dec 24 2026). placement mirrors
  // js/project-song.js: explicit track, else per-track shape
  // index, else arrival index; explicit column exact, else
  // smallest free column.
  function lineEntries(lines) {
    if (Array.isArray(lines)) {
      return lines.map((l, i) => [i, l]).filter(([, l]) => pyTruthy(l));
    }
    if (isObj(lines)) {
      const out = [];
      for (const [k, l] of Object.entries(lines)) {
        if (!/^[+-]?\d+$/.test(k.trim())) continue;
        const idx = parseInt(k.trim(), 10);
        if (idx >= 0 && pyTruthy(l)) out.push([idx, l]);
      }
      return out;
    }
    return [];
  }
  function notesOf(line) {
    if (Array.isArray(line)) return line;
    if (isObj(line)) {
      if (Array.isArray(line.notes)) return line.notes;
      if ("note" in line) return [line];
    }
    if (typeof line === "string") return [{ note: line }];
    return [];
  }
  pyList(pyOr(song.patterns, [])).forEach((pattern, pi) => {
    if (!isObj(pattern)) return;
    const occupied = new Map();
    function collect(lines, fixed) {
      for (const [lineIdx, line] of lineEntries(lines)) {
        notesOf(line).forEach((entry0, j) => {
          let entry = entry0;
          if (typeof entry === "string") entry = { note: entry };
          if (!isObj(entry) || !("note" in entry)) return;
          const authored = entry.track;
          let track;
          if (isInt(authored)) {
            track = tracks.length
              ? Math.max(0, Math.min(tracks.length - 1, authored))
              : authored;
          } else if (fixed !== null) track = fixed;
          else if (tracks.length) track = Math.min(j, tracks.length - 1);
          else track = j;
          const key = track + "," + lineIdx;
          if (!occupied.has(key)) occupied.set(key, new Set());
          const cols = occupied.get(key);
          const col = entry.column;
          if (isInt(col) && col >= 0 && col <= 11) {
            if (cols.has(col)) {
              const name = (track >= 0 && track < tracks.length
                  && isObj(tracks[track]))
                ? pyStr(tracks[track].name ?? null) : track;
              errors.push(`pattern ${pi}: two notes ` +
                `addressed to track "${name}" ` +
                `column ${col} line ${lineIdx}; the second ` +
                "would overwrite the first at load");
            }
            cols.add(col);
          } else {
            let c = 0;
            while (cols.has(c)) c += 1;
            cols.add(c);
          }
        });
      }
    }
    const perTrack = pattern.tracks;
    if (Array.isArray(perTrack) && perTrack.length) {
      perTrack.forEach((td, i) => {
        if (isObj(td)) collect(td.lines, i);
      });
    } else collect(pattern.lines, null);
  });
  return errors;
}
// --- bake-instrument (phase 1d) -------------------------------------
// render via node subprocess running the vendored frontend engines
// (server/vendor/synth-gen.js + interop/wav-helper.js, refreshed by
// tools/refresh-vendor.sh). preset params come from the published
// instrument-schema.json — no preset/param table here.
const ENGINES = ["drum", "subtractive", "additive", "fm", "basic", "sfxr"];
const MAX_BAKE_DURATION = 10.0;
const MAX_BAKES_PER_REQUEST = 32;
const SERVER_DIR = path.dirname(path.resolve(
  new URL(import.meta.url).pathname));
function renderDir() {
  // repo layout: render.mjs beside app.js. deployed layout:
  // driver stages server/render.mjs + server/vendor into dist/
  // while app.js sits at the service root.
  for (const cand of [SERVER_DIR,
      path.join(SERVER_DIR, "dist", "server"),
      path.join(SERVER_DIR, "dist")]) {
    if (fs.existsSync(path.join(cand, "render.mjs"))) return cand;
  }
  return SERVER_DIR;
}
const RENDER_DIR = renderDir();
const SCHEMA_CACHE = { url: null, at: 0, data: null };
class BakeError extends Error {}
function vendorHash() {
  const h = crypto.createHash("sha256");
  for (const rel of ["vendor/synth-gen.js",
      "vendor/interop/wav-helper.js", "render.mjs"]) {
    try { h.update(fs.readFileSync(path.join(RENDER_DIR, rel))); }
    catch {}
  }
  return h.digest("hex");
}
const VENDOR_HASH = vendorHash();
async function fetchSchema() {
  const url = process.env.TRACKIST_SCHEMA_URL
    || "https://trackist.casuconsulto.click/instrument-schema.json";
  if (SCHEMA_CACHE.data !== null && SCHEMA_CACHE.url === url
      && now() - SCHEMA_CACHE.at < 600) {
    return SCHEMA_CACHE.data;
  }
  // canonical first; preview fallback while the schema bundle
  // is preview-only pre-flip (self-healing once canonical
  // publishes it — canonical success wins).
  const urls = [url];
  if (!url.includes("trackist.preview")) {
    urls.push("https://trackist.preview.casuconsulto.click"
      + "/instrument-schema.json");
  }
  let last = null;
  let data = null;
  for (const u of urls) {
    try {
      const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP Error ${r.status}`);
      const buf = Buffer.from(await r.arrayBuffer());
      data = JSON.parse(buf.subarray(0, 2 * 1024 * 1024).toString());
      break;
    } catch (e) { last = e; }
  }
  if (data === null) {
    if (SCHEMA_CACHE.data !== null && SCHEMA_CACHE.url === url) {
      return SCHEMA_CACHE.data; // stale beats unavailable
    }
    throw new BakeError(`instrument schema unavailable: ${last.message}`);
  }
  SCHEMA_CACHE.url = url;
  SCHEMA_CACHE.at = now();
  SCHEMA_CACHE.data = data;
  return data;
}
async function resolvePreset(presetId) {
  // preset id -> [engine, preset dict] from instrument-schema.json
  const schema = await fetchSchema();
  for (const [engine, edef] of Object.entries(schema.engines || {})) {
    for (const p of (edef || {}).presets || []) {
      if (isObj(p) && p.id === presetId) return [engine, p];
    }
  }
  throw new BakeError(`unknown preset: ${presetId}`);
}
function parseNote(note) {
  // int (48=C-4) or tracker name 'C-4'/'C#4' -> int
  let v;
  if (typeof note === "boolean") throw new BakeError(`bad note: ${pyStr(note)}`);
  if (isInt(note)) v = note;
  else if (typeof note === "string") {
    const m = /^([A-Ga-g])(#|b|-)?(-?\d)$/.exec(note.trim());
    if (!m) throw new BakeError(`bad note: ${pyStr(note)}`);
    const semi = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[
      m[1].toUpperCase()];
    let s = semi;
    if (m[2] === "#") s += 1;
    else if (m[2] === "b") s -= 1;
    v = parseInt(m[3], 10) * 12 + s;
  } else throw new BakeError(`bad note: ${pyStr(note)}`);
  if (!(v >= 0 && v <= 119)) {
    throw new BakeError(`note out of range: ${pyStr(note)}`);
  }
  return v;
}
function padNoteValue(note) {
  // pad note -> int, or null when unparseable (pad lookup).
  try { return parseNote(note); } catch { return null; }
}
const assetDir = () =>
  path.join(path.dirname(path.resolve(CFG.db)), "assets");
const assetPath = (sha) => path.join(assetDir(), sha + ".wav");
function storeAsset(c, wav, who) {
  // content-addressed store -> [sha256, existed]
  const sha = crypto.createHash("sha256").update(wav).digest("hex");
  const row = c.query("SELECT sha256 FROM assets WHERE sha256=?")
    .get(sha);
  const existed = Boolean(row) && fs.existsSync(assetPath(sha));
  if (!fs.existsSync(assetPath(sha))) {
    fs.mkdirSync(assetDir(), { recursive: true });
    const tmp = assetPath(sha)
      + `.tmp${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, wav);
    fs.renameSync(tmp, assetPath(sha));
  }
  c.query("INSERT OR IGNORE INTO assets(sha256,bytes,content_type," +
    "created_by,created_at,kind) VALUES (?,?,?,?,?,?)")
    .run(sha, wav.length, "audio/wav", who, now(), "render");
  return [sha, existed];
}
function renderWav(engine, flat) {
  // node subprocess -> [wav bytes, meta]. throws BakeError.
  const node = process.env.TRACKIST_PROJECTS_NODE || which("node");
  if (!node) throw new BakeError("node not available on server");
  return new Promise((resolve, reject) => {
    const p = spawn(node, [path.join(RENDER_DIR, "render.mjs")],
      { stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      p.kill("SIGKILL");
    }, 30000);
    p.stdout.on("data", (d) => out.push(d));
    p.stderr.on("data", (d) => err.push(d));
    p.on("error", (e) => {
      clearTimeout(timer);
      reject(new BakeError("render failed: " + e.message));
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new BakeError("render timed out"));
      if (code !== 0) {
        return reject(new BakeError("render failed: " +
          Buffer.concat(err).toString().trim().slice(0, 300)));
      }
      let parsed;
      let wav;
      try {
        parsed = JSON.parse(Buffer.concat(out).toString());
        wav = Buffer.from(parsed.wav_base64, "base64");
      } catch {
        return reject(new BakeError("render failed: bad renderer output"));
      }
      if (wav.subarray(0, 4).toString() !== "RIFF"
          || parsed.sampleRate !== 44100) {
        return reject(new BakeError(
          "render failed: not a 44100hz wav"));
      }
      const meta = {};
      for (const k of ["name", "baseNote", "loopMode",
          "loopStart", "loopEnd"]) meta[k] = parsed[k] ?? null;
      resolve([wav, meta]);
    });
    p.stdin.end(pyJson({ engine, params: flat }));
  });
}
async function bakeEntry(c, who, name, engine, params, settings,
    { presetId = null, note = null, duration = null,
      volume = null, panning = null } = {}) {
  // render one synth spec -> [sample instrument entry, asset dict].
  // params/settings are the resolved (preset-merged) dicts; they
  // ride in baked_from so the bake is reversible/re-bakeable.
  if (!ENGINES.includes(engine)) {
    throw new BakeError(`unknown engine: ${engine}`);
  }
  if (!isObj(params) || !isObj(settings)) {
    throw new BakeError("params/settings must be objects");
  }
  const flat = { ...params, ...settings };
  delete flat.name;
  if (duration !== null && duration !== undefined) {
    if (typeof duration !== "number" || !(duration > 0
        && duration <= MAX_BAKE_DURATION)) {
      throw new BakeError(`duration must be <= ${MAX_BAKE_DURATION}s`);
    }
    flat.duration = duration;
  } else if (typeof flat.duration === "number"
      && flat.duration > MAX_BAKE_DURATION) {
    throw new BakeError(`duration must be <= ${MAX_BAKE_DURATION}s`);
  }
  if (note !== null && note !== undefined) {
    flat.baseNote = parseNote(note);
  }
  const renderKey = crypto.createHash("sha256").update(pyJson(
    { engine, params: flat, vendor: VENDOR_HASH }, true)).digest("hex");
  const cached = c.query(
    "SELECT sha256, meta FROM render_cache WHERE render_key=?")
    .get(renderKey);
  let sha, meta, existed, nbytes;
  if (cached && fs.existsSync(assetPath(cached.sha256))) {
    sha = cached.sha256;
    meta = JSON.parse(cached.meta);
    existed = true;
    nbytes = fs.statSync(assetPath(sha)).size;
  } else {
    const [wav, m] = await renderWav(engine, flat);
    meta = m;
    [sha, existed] = storeAsset(c, wav, who);
    nbytes = wav.length;
    c.query("INSERT OR REPLACE INTO render_cache(render_key,sha256,meta)" +
      " VALUES (?,?,?)").run(renderKey, sha, pyJson(meta));
  }
  const bakedFrom = { engine, params, settings };
  if (pyTruthy(presetId)) bakedFrom.preset = presetId;
  if (note !== null && note !== undefined) bakedFrom.note = flat.baseNote;
  if (duration !== null && duration !== undefined) {
    bakedFrom.duration = duration;
  }
  const entry = { name: pyOr(name, pyOr(meta.name, engine)),
    kind: "sample", asset: "sha256:" + sha,
    baseNote: meta.baseNote ?? 48, transpose: 0, finetune: 0,
    volume: volume === null || volume === undefined ? 1 : volume,
    panning: panning === null || panning === undefined ? 0.5 : panning,
    loop: { mode: pyOr(meta.loopMode, "Off"),
            start: pyOr(meta.loopStart, 0),
            end: pyOr(meta.loopEnd, 0) },
    baked_from: bakedFrom };
  const asset = { asset: "sha256:" + sha, sha256: sha, bytes: nbytes,
    content_type: "audio/wav", kind: "render",
    url: `/api/assets/${sha}`, existed };
  return [entry, asset];
}
async function resolveSynthSpec(entry, overrides = {}) {
  // synth entry / bake body -> [engine, params, settings, preset_id,
  // preset_name]. preset params/settings are the base; entry
  // params/settings and explicit overrides win.
  const presetId = pyOr(overrides.preset, entry.preset) ?? null;
  let engine = pyOr(overrides.engine, entry.engine) ?? null;
  const params = {};
  const settings = {};
  let presetName = null;
  if (pyTruthy(presetId)) {
    const [pEngine, preset] = await resolvePreset(pyStr(presetId));
    presetName = preset.name ?? null;
    engine = pyOr(engine, pEngine);
    Object.assign(params, preset.params || {});
    Object.assign(settings, preset.settings || {});
  }
  Object.assign(params, entry.params || {});
  Object.assign(settings, entry.settings || {});
  Object.assign(params, overrides.params || {});
  Object.assign(settings, overrides.settings || {});
  if (!pyTruthy(engine)) throw new BakeError("no engine or preset to bake");
  return [engine, params, settings, presetId, presetName];
}
async function processBakeTrue(c, who, instruments,
    label = "instrument", state = null) {
  // bake:true synth entries render before store; a failed render
  // keeps the synth entry + a bake-failed warning. mutates the list
  // in place, returns warnings. label names the list in warnings
  // ("instrument" / "pool instrument"); state shares the per-request
  // bake cap across instruments + instrumentPool. a baked pool entry
  // keeps its stable id, so meta references to it never dangle.
  const warnings = [];
  state = state !== null ? state : { baked: 0 };
  if (!Array.isArray(instruments)) return warnings;
  for (let i = 0; i < instruments.length; i++) {
    const entry = instruments[i];
    if (!isObj(entry) || entry.bake !== true) continue;
    const name = pyStr(pyOr(entry.name, `${label} ${i}`));
    try {
      if (!(entry.kind === null || entry.kind === undefined
          || entry.kind === "synth")) {
        throw new BakeError(`cannot bake kind ${pyStr(entry.kind)}`);
      }
      if (state.baked >= MAX_BAKES_PER_REQUEST) {
        throw new BakeError(
          `bake cap (${MAX_BAKES_PER_REQUEST} per request)`);
      }
      const [engine, params, settings, presetId] =
        await resolveSynthSpec(entry);
      const [newEntry] = await bakeEntry(c, who, name, engine, params,
        settings, { presetId, volume: entry.volume ?? null,
                    panning: entry.panning ?? null });
      if (typeof entry.id === "string") newEntry.id = entry.id;
      instruments[i] = newEntry;
      state.baked += 1;
    } catch (e) {
      if (!(e instanceof BakeError)) throw e;
      delete entry.bake;
      warnings.push({ code: "bake-failed",
        message: `${label} ${i} (${name}): ${e.message}; ` +
          "kept as synth entry" });
    }
  }
  return warnings;
}
async function processSongBakeTrue(c, who, song) {
  // bake:true across instruments + instrumentPool, one cap.
  const state = { baked: 0 };
  return [...await processBakeTrue(c, who, song.instruments,
            "instrument", state),
          ...await processBakeTrue(c, who, song.instrumentPool,
            "pool instrument", state)];
}
function propDict(r) {
  return { id: r.id, project_id: r.project_id, title: r.title,
    payload: JSON.parse(r.payload), rationale: r.rationale,
    author: r.author, status: r.status,
    base_version: r.base_version ?? null,
    created_at: r.created_at, decided_at: r.decided_at };
}
// proposal patch payloads: {patch:{instruments|instrumentPool|
// tracks|patterns|sequence|meta}} replaces named sections
// wholesale on accept, merging into the then-current song.
// meta is the scalar header.
const PATCH_SECTIONS = ["instruments", "instrumentPool", "tracks",
                        "patterns", "sequence"];
const META_KEYS = ["title", "bpm", "lpb", "template", "templateNotes"];
function cleanPatch(payload) {
  // validate a {patch:{...}} payload -> [cleaned payload, warnings].
  // throws Error with a named reason on structural errors.
  const patch = payload.patch;
  if (!isObj(patch) || !Object.keys(patch).length) {
    throw new Error("patch object required");
  }
  const warnings = Object.keys(payload).filter((k) => k !== "patch")
    .map((k) => ({ code: "unknown-field",
                   message: `unknown payload field: ${k}` }));
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (PATCH_SECTIONS.includes(k)) {
      if (!Array.isArray(v)) throw new Error(`patch.${k} must be a list`);
      out[k] = v;
    } else if (k === "meta") {
      if (!isObj(v)) throw new Error("patch.meta must be an object");
      const meta = {};
      for (const [mk, mv] of Object.entries(v)) {
        if (META_KEYS.includes(mk)) meta[mk] = mv;
        else warnings.push({ code: "unknown-field",
          message: `unknown meta field: ${mk}` });
      }
      out[k] = meta;
    } else throw new Error(`unknown patch section: ${k}`);
  }
  return [{ patch: out }, warnings];
}
function applyPayload(song, payload) {
  // accepted payload -> [new song, new title or null].
  // full song replaces; {pattern_index, pattern} patches one
  // pattern; {patch:{...}} merges sections into current song.
  if (isObj(payload.patch)) {
    song = { ...song };
    let title = null;
    for (const k of PATCH_SECTIONS) {
      if (k in payload.patch) song[k] = payload.patch[k];
    }
    for (const [k, v] of Object.entries(payload.patch.meta || {})) {
      if (META_KEYS.includes(k)) song[k] = v;
      if (k === "title") title = slice200(pyStr(v));
    }
    return [song, title];
  }
  if ("pattern" in payload && "pattern_index" in payload) {
    song = { ...song };
    const pats = [...pyList(pyOr(song.patterns, []))];
    const i = pyInt(payload.pattern_index);
    while (pats.length <= i) pats.push({});
    pats[i] = payload.pattern;
    song.patterns = pats;
    return [song, null];
  }
  return [payload, null];
}

// ---- http handler --------------------------------------------------
function parseQs(query) {
  // urllib.parse.parse_qs shape: {name: [values]}, blank values
  // and fields without "=" dropped, "+" is space.
  const out = {};
  for (const field of String(query || "").split("&")) {
    if (!field) continue;
    const i = field.indexOf("=");
    if (i < 0) continue;
    const rawV = field.slice(i + 1);
    if (!rawV) continue;
    const dec = (s) => {
      try { return decodeURIComponent(s.replace(/\+/g, " ")); }
      catch { return s.replace(/\+/g, " "); }
    };
    const k = dec(field.slice(0, i));
    (out[k] = out[k] || []).push(dec(rawV));
  }
  return out;
}

class Ctx {
  constructor(req, res, raw) {
    this.req = req;
    this.res = res;
    this.command = req.method;
    this.raw = raw;
    this.headers = req.headers;
    this.clientAddress = req.socket.remoteAddress || "";
    this._session = undefined;
    this._who = undefined;
  }
  corsHeaders() {
    const origin = this.headers.origin || "";
    if (!CORS_ORIGINS.has(origin)) return {};
    return { "access-control-allow-origin": origin,
             "access-control-allow-credentials": "true",
             vary: "Origin" };
  }
  sendJson(code, obj, extra = null) {
    const body = Buffer.from(pyJson(obj));
    this.res.writeHead(code, {
      "content-type": "application/json",
      "content-length": body.length,
      "cache-control": "no-store",
      ...this.corsHeaders(), ...(extra || {}),
    });
    this.res.end(this.command === "HEAD" ? undefined : body);
  }
  sendHtml(code, text, extra = null) {
    const body = Buffer.from(text);
    this.res.writeHead(code, {
      "content-type": "text/html; charset=utf-8",
      "content-length": body.length,
      "cache-control": "no-store",
      ...this.corsHeaders(), ...(extra || {}),
    });
    this.res.end(body);
  }
  sendHeaders(status, headers, body = Buffer.alloc(0)) {
    const h = { ...this.corsHeaders() };
    for (const [k, v] of headers) {
      if (k === "set-cookie") {
        h[k] = [...(Array.isArray(h[k]) ? h[k] : h[k] ? [h[k]] : []), v];
      } else h[k] = v;
    }
    h["content-length"] = body.length;
    this.res.writeHead(status, h);
    this.res.end(body.length && this.command !== "HEAD" ? body : undefined);
  }
  async session() {
    // live unified-auth property session dict, or null.
    if (this._session === undefined) {
      this._session = await oidc().liveSession(
        this.headers.cookie || "");
    }
    return this._session;
  }
  async who() {
    // 'oz' oidc session | 'agent' bearer | null
    if (this._who !== undefined) return this._who;
    const auth = this.headers.authorization || "";
    if (auth.startsWith("Bearer ") && env("AGENT_TOKEN")
        && timingSafeEqualStr(auth.slice(7), env("AGENT_TOKEN"))) {
      this._who = "agent";
    } else {
      this._who = (await this.session()) ? "oz" : null;
    }
    return this._who;
  }
  async actor() {
    // audit/author identity: principal_id for sessions.
    const sess = await this.session();
    return sess && (await this.who()) === "oz"
      ? sess.principal_id : await this.who();
  }
  async scopeOk(scope) {
    return OIDCClient.requireScope(await this.session(), scope);
  }
  async csrfOk(data = null) {
    const given = this.headers["x-csrf-token"]
      || (data || {}).csrf || "";
    return OIDCClient.csrfOk(await this.session(), given);
  }
  async writeGate(scope) {
    // null if this POST may proceed, else [code, obj].
    // agent bearer passes; session needs scope + csrf.
    if ((await this.who()) === "agent") return null;
    if (!env("AGENT_TOKEN") && !oidc().configured) {
      return [503, { ok: false, error: "auth unconfigured" }];
    }
    if (!(await this.session())) {
      return [401, { ok: false, error: "auth required" }];
    }
    if (!(await this.scopeOk(scope))) {
      return [403, { ok: false, error: scope + " required" }];
    }
    if (!(await this.csrfOk())) {
      return [403, { ok: false, error: "csrf required" }];
    }
    return null;
  }
  rateOk(key, limit = 60) {
    const t = now();
    const hits = (RATE[key] || []).filter((x) => t - x < 60);
    if (hits.length >= limit) { RATE[key] = hits; return false; }
    hits.push(t);
    RATE[key] = hits;
    return true;
  }
  bodyJson() {
    const raw = this.raw.length ? this.raw : Buffer.from("{}");
    if (raw.length > MAX_BODY) {
      throw new Error("body exceeds 512kb cap");
    }
    return JSON.parse(raw.toString());
  }
  async bakeInstrument(pid, method) {
    // POST /api/projects/<id>/bake-instrument — render a synth
    // instrument server-side into a sample entry. agent bake lands
    // as a proposal; oz bake applies directly as a new version.
    // sources (exactly one): {instrument_index} an instruments[]
    // entry; {instrument_index, pad_note} a meta kit pad's child
    // (pool sub by id, or legacy child index, baked in place);
    // {pool_id} a sub-instrument baked in place in
    // instrumentPool[] (its id rides into the sample entry, so
    // meta references never dangle); {preset} / {engine, params,
    // settings} a new entry appended, or at replace_index.
    if (method !== "POST") {
      return this.sendJson(405,
        { ok: false, error: "method not allowed" });
    }
    const g = await this.writeGate("trackist:projects:write");
    if (g) return this.sendJson(g[0], g[1]);
    const who = await this.who();
    if (!this.rateOk("write:" + who)) {
      return this.sendJson(429, { ok: false, error: "rate limit" });
    }
    if (!PID.test(pid)) {
      return this.sendJson(400, { ok: false, error: "bad project id" });
    }
    let data;
    try { data = this.bodyJson(); }
    catch {
      return this.sendJson(400,
        { ok: false, error: "json body required" });
    }
    if (!isObj(data)) {
      return this.sendJson(400,
        { ok: false, error: "json object required" });
    }
    const c = db();
    const row = c.query("SELECT * FROM projects WHERE id=?").get(pid);
    if (!row) {
      return this.sendJson(404, { ok: false, error: "unknown project" });
    }
    const song = JSON.parse(row.song);
    const instruments = [...pyList(pyOr(song.instruments, []))];
    const pool = [...pyList(pyOr(song.instrumentPool, []))];
    const badIndex = (v) => !isInt(v) || v < 0 || v >= instruments.length;
    // target: ("instruments", index) | ("instrumentPool", pool
    // index) | (null, null) append to instruments.
    let targetSection = "instruments";
    let target = null;
    let poolId = null;
    let padNote = null;
    let entry, asset;
    try {
      const sources = ["instrument_index", "pool_id", "preset", "engine"]
        .filter((k) => data[k] !== null && data[k] !== undefined);
      if (sources.length !== 1) {
        return this.sendJson(400, { ok: false,
          error: "give exactly one of instrument_index, " +
                 "pool_id, preset, engine" });
      }
      if ((data.pad_note ?? null) !== null
          && !("instrument_index" in data)) {
        return this.sendJson(400, { ok: false,
          error: "pad_note requires instrument_index " +
                 "(the meta kit instrument)" });
      }
      let engine, params, settings, presetId, presetName, name;
      let volume, panning;
      if ((data.pool_id ?? null) !== null) {
        poolId = data.pool_id;
        if (typeof poolId !== "string" || !poolId) {
          return this.sendJson(400, { ok: false,
            error: "pool_id must be a pool instrument id string: " +
              pyRepr(poolId) });
        }
        const hits = pool.map((e, j) => [e, j])
          .filter(([e]) => isObj(e) && e.id === poolId)
          .map(([, j]) => j);
        if (!hits.length) {
          return this.sendJson(400, { ok: false,
            error: `unknown pool instrument id: ${poolId}` });
        }
        if ("replace_index" in data) {
          return this.sendJson(400, { ok: false,
            error: "replace_index does not apply to a " +
                   "pool_id bake (baked in place in " +
                   "instrumentPool)" });
        }
        targetSection = "instrumentPool";
        target = hits[0];
        const src = isObj(pool[target]) ? pool[target] : {};
        if (!(src.kind == null || src.kind === "synth")) {
          return this.sendJson(400, { ok: false,
            error: `cannot bake kind ${pyStr(src.kind)} ` +
                   `(pool instrument ${poolId})` });
        }
        [engine, params, settings, presetId, presetName] =
          await resolveSynthSpec(src);
        name = pyOr(data.name, pyOr(src.name, presetName));
        volume = src.volume ?? null;
        panning = src.panning ?? null;
      } else if ("instrument_index" in data) {
        const i = data.instrument_index;
        if (badIndex(i)) {
          return this.sendJson(400, { ok: false,
            error: `instrument_index out of range: ${pyStr(i)}` });
        }
        let src = isObj(instruments[i]) ? instruments[i] : {};
        if ((data.pad_note ?? null) !== null) {
          padNote = data.pad_note;
          if (src.kind !== "meta") {
            return this.sendJson(400, { ok: false,
              error: "pad_note bake needs a meta " +
                     `instrument; instrument ${i} is ` +
                     `kind ${pyStr(src.kind ?? null)}` });
          }
          if ("replace_index" in data) {
            return this.sendJson(400, { ok: false,
              error: "replace_index does not apply to " +
                     "a pad_note bake (the pad child " +
                     "is baked in place)" });
          }
          const mapping = isObj(src.mapping) ? src.mapping : {};
          const pads = pyList(pyOr(mapping.pads, [])).filter(isObj);
          const want = parseNote(padNote);
          const pad = pads.find(
            (p) => padNoteValue(p.note ?? null) === want);
          if (!pad) {
            const have = pads.map((p) => pyStr(p.note ?? null)).join(", ");
            return this.sendJson(400, { ok: false,
              error: `meta instrument ${i} has no pad ` +
                     `for note ${pyStr(padNote)} (pads: ${have})` });
          }
          const child = pad.child ?? null;
          if (typeof child === "string") {
            poolId = child;
            const hits = pool.map((e, j) => [e, j])
              .filter(([e]) => isObj(e) && e.id === child)
              .map(([, j]) => j);
            if (!hits.length) {
              return this.sendJson(400, { ok: false,
                error: `pad ${pyStr(padNote)} references ` +
                       "unknown pool instrument " +
                       `id: ${child} (dangling pool ` +
                       "reference)" });
            }
            targetSection = "instrumentPool";
            target = hits[0];
            src = pool[target];
          } else if (isInt(child)) {
            if (badIndex(child)) {
              return this.sendJson(400, { ok: false,
                error: `pad ${pyStr(padNote)} references ` +
                       `child instrument ${child}, ` +
                       "which does not exist " +
                       `(${instruments.length} instruments)` });
            }
            targetSection = "instruments";
            target = child;
            src = isObj(instruments[child]) ? instruments[child] : {};
          } else {
            return this.sendJson(400, { ok: false,
              error: `pad ${pyStr(padNote)} child ${pyRepr(child)} is ` +
                     "neither a pool instrument id " +
                     "nor an instrument index" });
          }
          if (!(src.kind == null || src.kind === "synth")) {
            return this.sendJson(400, { ok: false,
              error: `cannot bake kind ${pyStr(src.kind)} ` +
                     `(pad ${pyStr(padNote)} child)` });
          }
        } else {
          if (!(src.kind == null || src.kind === "synth")) {
            return this.sendJson(400, { ok: false,
              error: `cannot bake kind ${pyStr(src.kind)}` });
          }
          target = "replace_index" in data ? data.replace_index : i;
        }
        [engine, params, settings, presetId, presetName] =
          await resolveSynthSpec(src);
        name = pyOr(data.name, pyOr(src.name, presetName));
        volume = src.volume ?? null;
        panning = src.panning ?? null;
      } else { // preset / engine: new entry
        [engine, params, settings, presetId, presetName] =
          await resolveSynthSpec({}, data);
        name = pyOr(data.name, presetName);
        volume = data.volume ?? null;
        panning = data.panning ?? null;
        target = data.replace_index ?? null;
      }
      if (targetSection === "instruments" && target !== null
          && badIndex(target)) {
        return this.sendJson(400, { ok: false,
          error: `replace_index out of range: ${pyStr(target)}` });
      }
      [entry, asset] = await bakeEntry(c, await this.actor(), name,
        engine, params, settings,
        { presetId, note: data.note ?? null,
          duration: data.duration ?? null, volume, panning });
    } catch (e) {
      if (!(e instanceof BakeError)) throw e;
      const code = e.message.startsWith("instrument schema unavailable")
        ? 502 : 400;
      return this.sendJson(code, { ok: false, error: e.message });
    }
    if (targetSection === "instrumentPool") entry.id = poolId;
    const newSection = [...(targetSection === "instrumentPool"
      ? pool : instruments)];
    if (target === null) newSection.push(entry);
    else newSection[target] = entry;
    const extra = {};
    if (poolId !== null) extra.pool_id = poolId;
    if (padNote !== null) extra.pad_note = padNote;
    if (who === "agent") {
      const pend = c.query(
        "SELECT COUNT(*) n FROM proposals WHERE project_id=? " +
        "AND status='pending'").get(pid).n;
      if (pend >= MAX_PENDING) {
        return this.sendJson(429,
          { ok: false, error: "pending proposal cap" });
      }
      const cur = c.query(
        "INSERT INTO proposals(project_id,title,payload,rationale," +
        "author,created_at,base_version) VALUES (?,?,?,?,?,?,?)")
        .run(pid,
          slice200(pyStr(pyOr(data.title, `bake ${entry.name}`))),
          pyJson({ patch: { [targetSection]: newSection } }),
          slice2000(pyStr(pyOr(data.rationale, ""))),
          await this.actor(), now(), row.version);
      const pr = c.query("SELECT * FROM proposals WHERE id=?")
        .get(Number(cur.lastInsertRowid));
      return this.sendJson(201, { ok: true, proposal: propDict(pr),
        asset, instrument: entry, warnings: [], ...extra,
        note: "pending oz accept; current grid untouched" });
    }
    const newSong = { ...song, [targetSection]: newSection };
    const v = row.version + 1;
    c.query("UPDATE projects SET song=?, version=?, updated_at=? " +
      "WHERE id=?").run(pyJson(newSong), v, now(), pid);
    c.query("INSERT INTO versions VALUES (?,?,?,?,?)")
      .run(pid, v, pyJson(newSong),
        "oz-bake:" + pyStr(await this.actor()), now());
    const row2 = c.query("SELECT * FROM projects WHERE id=?").get(pid);
    return this.sendJson(200, { ok: true, project: projDict(row2),
      asset, instrument: entry, warnings: [], ...extra });
  }
  async saveProject(pid, method) {
    // editor save-back (job 3): oz session writes a direct
    // new version of a p- project. the agent path stays
    // proposals — a bearer token is refused here. base_version
    // must match the current version; a stale base refuses
    // named instead of overwriting.
    if (method !== "POST") {
      return this.sendJson(405, { ok: false,
        error: "method not allowed" });
    }
    const who = await this.who();
    if (who !== "oz") {
      return this.sendJson(403, { ok: false,
        error: "save-back is oz-session only; agents propose" });
    }
    if (!(await this.scopeOk("trackist:projects:write"))) {
      return this.sendJson(403, { ok: false,
        error: "trackist:projects:write required" });
    }
    if (!(await this.csrfOk())) {
      return this.sendJson(403, { ok: false, error: "csrf required" });
    }
    if (!this.rateOk("write:" + who)) {
      return this.sendJson(429, { ok: false, error: "rate limit" });
    }
    const data = this.bodyJson();
    const song = getAttr(data, "song");
    if (!isObj(song)) {
      return this.sendJson(400, { ok: false,
        error: "song object required" });
    }
    const baseVersion = data.base_version ?? null;
    if (!isInt(baseVersion) || baseVersion < 1) {
      return this.sendJson(400, { ok: false,
        error: "base_version must be a positive integer" });
    }
    const errs = [...poolErrors(song), ...structureErrors(song)];
    if (errs.length) {
      return this.sendJson(400, { ok: false,
        error: errs.join("; "), errors: errs });
    }
    const c = db();
    const row = c.query("SELECT * FROM projects WHERE id=?").get(pid);
    if (!row) {
      return this.sendJson(404, { ok: false, error: "unknown project" });
    }
    if (baseVersion !== row.version) {
      return this.sendJson(409, { ok: false,
        error: "stale_base_version",
        base_version: baseVersion, current_version: row.version });
    }
    const warnings = [
      ...await processSongBakeTrue(c, await this.actor(), song),
      ...templateWarnings(song)];
    const title = slice200(pyStr(pyOr(song.title, row.title)));
    const v = row.version + 1;
    c.query("UPDATE projects SET song=?, title=?, version=?, " +
      "updated_at=?, derived_from=? WHERE id=?")
      .run(pyJson(song), title, v, now(),
        song.derived_from ?? null, pid);
    c.query("INSERT INTO versions VALUES (?,?,?,?,?)")
      .run(pid, v, pyJson(song),
        "oz-save:" + pyStr(await this.actor()), now());
    const row2 = c.query("SELECT * FROM projects WHERE id=?").get(pid);
    return this.sendJson(200, { ok: true,
      project: projDict(row2), warnings });
  }
  async route() {
    try { await this._route(); }
    catch (e) {
      if (this.res.headersSent) { this.res.destroy(); return; }
      try {
        this.sendJson(500, { ok: false, error: e.message || String(e) });
      } catch {}
    }
  }
  async _route() {
    const url = this.req.url || "/";
    const qi = url.indexOf("?");
    const rawPath = qi >= 0 ? url.slice(0, qi) : url;
    const query = qi >= 0 ? url.slice(qi + 1) : "";
    const pathName = rawPath.replace(/\/+$/, "") || "/";
    const method = this.command;
    if (pathName === "/healthz") {
      let assets = { count: 0, bytes: 0 };
      try {
        const r = db().query(
          "SELECT COUNT(*) n, COALESCE(SUM(bytes),0) b FROM assets")
          .get();
        assets = { count: r.n, bytes: r.b };
      } catch {}
      return this.sendJson(200, { ok: true,
        service: "trackist-projects",
        channel: CFG.channel || "dev",
        auth_configured: authConfigured(),
        oidc_configured: oidc().configured,
        assets,
        node: Boolean(process.env.TRACKIST_PROJECTS_NODE
          || which("node")) });
    }
    if (pathName === "/.deploy-token"
        || pathName.startsWith("/assets/")) {
      const fp = path.join(CFG.root || "", pathName.replace(/^\//, ""));
      if (CFG.root && fs.existsSync(fp) && fs.statSync(fp).isFile()
          && path.resolve(fp).startsWith(path.resolve(CFG.root))) {
        const ctype = { png: "image/png", svg: "image/svg+xml" }[
          fp.split(".").pop()] || "text/plain";
        const body = fs.readFileSync(fp);
        this.res.writeHead(200, { "content-type": ctype,
          "content-length": body.length,
          "cache-control": pathName === "/.deploy-token"
            ? "no-store" : "public, max-age=3600" });
        this.res.end(body);
        return;
      }
      return this.sendJson(404, { ok: false, error: "not found" });
    }
    if (pathName === "/login" && (method === "GET" || method === "HEAD")) {
      const qs = parseQs(query);
      if (await this.session()) {
        this.res.writeHead(303, { location: "/",
          "content-length": 0 });
        this.res.end();
        return;
      }
      const { status, headers, body } =
        oidc().beginLogin((qs.next || ["/"])[0]);
      return this.sendHeaders(status, headers, Buffer.from(body));
    }
    if (pathName === "/auth/callback" && method === "GET") {
      const qs = parseQs(query);
      const { status, headers, body, session } =
        await oidc().handleCallback(qs, this.headers.cookie || "");
      if (session) {
        console.log(
          `oidc login trackist principal=${session.principal_id}`);
      }
      return this.sendHeaders(status, headers, Buffer.from(body));
    }
    if (pathName === "/logout"
        && (method === "GET" || method === "POST")) {
      if (method === "POST" && (await this.session())
          && !(await this.csrfOk())) {
        return this.sendJson(403, { ok: false, error: "csrf required" });
      }
      const { status, headers, body } =
        oidc().endSession(this.headers.cookie || "", "/");
      return this.sendHeaders(status, headers, Buffer.from(body));
    }
    if (pathName === "/") return this.sendHtml(200, INDEX);
    if (pathName === "/api/session" && method === "GET") {
      const sess = await this.session();
      return this.sendJson(200, { ok: true, who: await this.who(),
        principal_id: sess ? sess.principal_id : null,
        username: sess ? (sess.username ?? null) : null,
        scopes: sess ? (sess.scopes ?? null) : [],
        csrf: sess ? (sess.csrf ?? null) : null,
        login_url: "/login" });
    }
    const am = /^\/api\/assets\/([0-9a-fA-F]{64})$/.exec(pathName);
    if (am) {
      // public read by hash (render assets only; uploads are
      // phase 2). immutable: content-addressed bytes never change.
      if (method !== "GET" && method !== "HEAD") {
        return this.sendJson(405,
          { ok: false, error: "method not allowed" });
      }
      const sha = am[1].toLowerCase();
      const row = db().query("SELECT * FROM assets WHERE sha256=?")
        .get(sha);
      if (!row || !fs.existsSync(assetPath(sha))) {
        return this.sendJson(404, { ok: false, error: "unknown asset" });
      }
      const body = fs.readFileSync(assetPath(sha));
      this.res.writeHead(200, { "content-type": row.content_type,
        "content-length": body.length,
        "cache-control": "public, max-age=31536000, immutable",
        ...this.corsHeaders() });
      this.res.end(method === "HEAD" ? undefined : body);
      return;
    }
    if (pathName.startsWith("/api/assets")) {
      return this.sendJson(404, { ok: false, error: "unknown asset" });
    }
    if (pathName === "/api/templates") {
      if (method !== "GET") {
        return this.sendJson(405,
          { ok: false, error: "method not allowed" });
      }
      const rows = db().query(
        "SELECT * FROM projects ORDER BY updated_at DESC").all();
      const templates = [];
      for (const r of rows) {
        try {
          if (JSON.parse(r.song).template === true) {
            templates.push(templateSummary(r));
          }
        } catch {}
      }
      return this.sendJson(200, { ok: true, templates });
    }
    const bm = /^\/api\/projects\/(p-[a-z0-9]+)\/bake-instrument$/
      .exec(pathName);
    if (bm) return this.bakeInstrument(bm[1], method);
    const sm = /^\/api\/projects\/(p-[a-z0-9]+)\/save$/.exec(pathName);
    if (sm) return this.saveProject(sm[1], method);
    const m = /^\/api\/projects(?:\/(p-[a-z0-9]+))?(?:\/proposals(?:\/(\d+)\/(accept|reject))?)?$/
      .exec(pathName);
    if (!m) return this.sendJson(404, { ok: false, error: "not found" });
    let pid = m[1] || null;
    const propId = m[2] || null;
    const action = m[3] || null;
    const who = await this.who();
    const c = db();
    if (method === "GET" && !pid) {
      if (who !== "agent"
          && !(await this.scopeOk("trackist:projects:read"))) {
        return this.sendJson((await this.session()) ? 403 : 401,
          { ok: false, error: "trackist:projects:read required" });
      }
      const rows = c.query(
        "SELECT * FROM projects ORDER BY updated_at DESC").all();
      return this.sendJson(200,
        { projects: rows.map((r) => projDict(r, false)) });
    }
    if (method === "POST" && !pid) {
      const g = await this.writeGate("trackist:projects:write");
      if (g) return this.sendJson(g[0], g[1]);
      const who2 = await this.who();
      if (!this.rateOk("write:" + (who2 || this.clientAddress))) {
        return this.sendJson(429, { ok: false, error: "rate limit" });
      }
      if (c.query("SELECT COUNT(*) n FROM projects").get().n
          >= MAX_PROJECTS) {
        return this.sendJson(429, { ok: false, error: "project cap" });
      }
      const data = this.bodyJson();
      let warnings = [];
      let song, title;
      if (pyTruthy(getAttr(data, "from_template"))) {
        // instantiate: copy the template song, clear
        // the flag, record derived_from. the template
        // itself is never edited by instantiation.
        const srcId = pyStr(data.from_template);
        const src = PID.test(srcId)
          ? c.query("SELECT * FROM projects WHERE id=?").get(srcId)
          : null;
        if (!src) {
          return this.sendJson(404,
            { ok: false, error: "unknown template" });
        }
        song = JSON.parse(src.song);
        if (song.template !== true) {
          return this.sendJson(400, { ok: false,
            error: "source project is not a template" });
        }
        delete song.template;
        song.derived_from = srcId;
        title = slice200(pyStr(pyOr(data.title, src.title)));
        song.title = title;
        warnings = await processSongBakeTrue(
          c, await this.actor(), song);
      } else {
        song = pyOr(pyOr(data.song, data.pattern), {});
        if (!isObj(song)) {
          return this.sendJson(400,
            { ok: false, error: "song object required" });
        }
        const errs = [...poolErrors(song), ...structureErrors(song)];
        if (errs.length) {
          return this.sendJson(400, { ok: false,
            error: errs.join("; "), errors: errs });
        }
        title = slice200(pyStr(
          pyOr(data.title, pyOr(song.title, "untitled"))));
        warnings = [...await processSongBakeTrue(
                      c, await this.actor(), song),
                    ...templateWarnings(song)];
      }
      pid = "p-" + crypto.randomBytes(10).toString("hex");
      const t = now();
      c.query("INSERT INTO projects(id,title,song,version,created_by," +
        "created_at,updated_at,derived_from) VALUES (?,?,?,?,?,?,?,?)")
        .run(pid, title, pyJson(song), 1, await this.actor(), t, t,
          song.derived_from ?? null);
      c.query("INSERT INTO versions VALUES (?,?,?,?,?)")
        .run(pid, 1, pyJson(song), await this.actor(), t);
      const row = c.query("SELECT * FROM projects WHERE id=?").get(pid);
      return this.sendJson(201, { ok: true, project: projDict(row),
                                  warnings });
    }
    if (!PID.test(pid || "")) {
      return this.sendJson(400, { ok: false, error: "bad project id" });
    }
    const row = c.query("SELECT * FROM projects WHERE id=?").get(pid);
    if (!row) {
      return this.sendJson(404, { ok: false, error: "unknown project" });
    }
    if (method === "GET" && !propId && !pathName.includes("/proposals")) {
      return this.sendJson(200, { ok: true, project: projDict(row) });
    }
    if (method === "GET" && pathName.includes("/proposals")) {
      const rows = c.query(
        "SELECT * FROM proposals WHERE project_id=? ORDER BY id DESC")
        .all(pid);
      return this.sendJson(200,
        { proposals: rows.map(propDict) });
    }
    if (method === "POST" && pathName.includes("/proposals")
        && !action) {
      const g = await this.writeGate("trackist:projects:write");
      if (g) return this.sendJson(g[0], g[1]);
      const who2 = await this.who();
      if (!this.rateOk("write:" + who2)) {
        return this.sendJson(429, { ok: false, error: "rate limit" });
      }
      const pend = c.query(
        "SELECT COUNT(*) n FROM proposals WHERE project_id=? " +
        "AND status='pending'").get(pid).n;
      if (pend >= MAX_PENDING) {
        return this.sendJson(429,
          { ok: false, error: "pending proposal cap" });
      }
      const data = this.bodyJson();
      let payload = pyOr(pyOr(getAttr(data, "payload"), data.pattern),
        data.song);
      if (!isObj(payload)) {
        return this.sendJson(400,
          { ok: false, error: "payload object required" });
      }
      let warnings = [];
      if ("patch" in payload) {
        try { [payload, warnings] = cleanPatch(payload); }
        catch (e) {
          return this.sendJson(400, { ok: false, error: e.message });
        }
      }
      // a write that touches instruments/instrumentPool
      // (or a full song) must not store a dangling pool
      // reference; unrelated patches are not blocked by
      // pre-existing state. checked pre-bake: bake:true
      // preserves pool ids.
      const touchesPool = ["instruments", "instrumentPool"].some(
        (k) => k in (payload.patch || payload));
      const touchesStructure = ["tracks", "patterns"].some(
        (k) => k in (payload.patch || payload))
        || !("patch" in payload);
      let resulting = null;
      try {
        [resulting] = applyPayload(JSON.parse(row.song), payload);
      } catch {}
      if (isObj(resulting) && (touchesPool || touchesStructure)) {
        const errs = [
          ...(touchesPool ? poolErrors(resulting) : []),
          ...(touchesStructure ? structureErrors(resulting) : [])];
        if (errs.length) {
          return this.sendJson(400, { ok: false,
            error: errs.join("; "), errors: errs });
        }
      }
      if ("patch" in payload) {
        const state = { baked: 0 };
        warnings.push(...await processBakeTrue(
          c, await this.actor(), payload.patch.instruments,
          "instrument", state));
        warnings.push(...await processBakeTrue(
          c, await this.actor(), payload.patch.instrumentPool,
          "pool instrument", state));
      } else if (isObj(payload)) {
        warnings.push(...await processSongBakeTrue(
          c, await this.actor(), payload));
      }
      if (isObj(resulting)) {
        warnings.push(...templateWarnings(resulting));
      }
      const baseVersion = "base_version" in data
        ? data.base_version : row.version;
      if (!isInt(baseVersion) || baseVersion < 1) {
        return this.sendJson(400, { ok: false,
          error: "base_version must be a positive integer" });
      }
      const cur = c.query(
        "INSERT INTO proposals(project_id,title,payload,rationale," +
        "author,created_at,base_version) VALUES (?,?,?,?,?,?,?)")
        .run(pid,
          slice200(pyStr(pyOr(data.title, "pattern proposal"))),
          pyJson(payload),
          slice2000(pyStr(pyOr(data.rationale, ""))),
          await this.actor(), now(), baseVersion);
      const pr = c.query("SELECT * FROM proposals WHERE id=?")
        .get(Number(cur.lastInsertRowid));
      return this.sendJson(201, { ok: true, proposal: propDict(pr),
        warnings, note: "pending oz accept; current grid untouched" });
    }
    if (method === "POST" && action) {
      if (who !== "oz") {
        return this.sendJson(403, { ok: false,
          error: "accept/reject is oz-session only" });
      }
      if (!(await this.scopeOk("trackist:proposals:accept"))) {
        return this.sendJson(403, { ok: false,
          error: "trackist:proposals:accept required" });
      }
      if (!(await this.csrfOk())) {
        return this.sendJson(403, { ok: false, error: "csrf required" });
      }
      let pr = c.query(
        "SELECT * FROM proposals WHERE id=? AND project_id=?")
        .get(propId, pid);
      if (!pr) {
        return this.sendJson(404,
          { ok: false, error: "unknown proposal" });
      }
      if (pr.status !== "pending") {
        return this.sendJson(409,
          { ok: false, error: "already " + pr.status });
      }
      if (action === "reject") {
        c.query("UPDATE proposals SET status='rejected', " +
          "decided_at=? WHERE id=?").run(now(), propId);
      } else {
        let data;
        try { data = this.raw.length ? this.bodyJson() : {}; }
        catch {
          return this.sendJson(400,
            { ok: false, error: "json body required" });
        }
        // stale-base guard: a proposal written against
        // an older version never silently overwrites;
        // oz confirms explicitly naming both versions.
        const baseVersion = pr.base_version;
        if (baseVersion !== row.version
            && getAttr(data, "confirm_stale") !== true) {
          return this.sendJson(409, { ok: false,
            error: "stale_base_version",
            base_version: baseVersion,
            current_version: row.version });
        }
        const payload = JSON.parse(pr.payload);
        const [song, title] =
          applyPayload(JSON.parse(row.song), payload);
        const v = row.version + 1;
        if (title !== null) {
          c.query("UPDATE projects SET song=?, title=?, version=?, " +
            "updated_at=?, derived_from=? WHERE id=?")
            .run(pyJson(song), title, v, now(),
              song.derived_from ?? null, pid);
        } else {
          c.query("UPDATE projects SET song=?, version=?, " +
            "updated_at=?, derived_from=? WHERE id=?")
            .run(pyJson(song), v, now(),
              song.derived_from ?? null, pid);
        }
        c.query("INSERT INTO versions VALUES (?,?,?,?,?)")
          .run(pid, v, pyJson(song),
            "oz-accept:" + pyStr(await this.actor()) + ":" + pr.author,
            now());
        c.query("UPDATE proposals SET status='accepted', " +
          "decided_at=? WHERE id=?").run(now(), propId);
      }
      pr = c.query("SELECT * FROM proposals WHERE id=?").get(propId);
      const row2 = c.query("SELECT * FROM projects WHERE id=?").get(pid);
      return this.sendJson(200, { ok: true, proposal: propDict(pr),
        project: projDict(row2),
        warnings: action === "accept"
          ? templateWarnings(JSON.parse(row2.song)) : [] });
    }
    return this.sendJson(405, { ok: false, error: "method not allowed" });
  }
}

const INDEX = `<!doctype html><title>trackist projects</title>
<meta name=viewport content="width=device-width,initial-scale=1">
<meta name=description content="server-side trackist projects under permanent p-id links; agents propose, oz accepts.">
<meta property="og:title" content="trackist projects">
<meta property="og:description" content="server-side trackist projects under permanent p-id links; agents propose, oz accepts.">
<meta property="og:image" content="https://trackist.casuconsulto.click/assets/og-image.png">
<meta property="og:image:alt" content="tracker pattern grid">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://trackist.casuconsulto.click/assets/og-image.png">
<meta name="theme-color" content="#111418">
<link rel="icon" href="/assets/favicon.svg">
<body style="font-family:system-ui;background:#111418;color:#eee;padding:2rem">
<h1>trackist projects</h1>
<p>server-side trackist projects under permanent p-&lt;id&gt; links.
agents create projects and propose pattern versions; oz accepts.</p>
<p><a style="color:#8cf" href=/login>log in</a> · <a style="color:#8cf" href=/healthz>healthz</a></p></body>`;

export {
  poolErrors, structureErrors, templateWarnings, templateSummary,
  cleanPatch, applyPayload, parseNote, pyJson, songHasNotes,
};

async function main() {
  const args = process.argv.slice(2);
  const opts = { port: 8141, db: "trackist-projects.db",
                 env: "", root: "" };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port") opts.port = parseInt(args[++i], 10);
    else if (args[i] === "--db") opts.db = args[++i];
    else if (args[i] === "--env") opts.env = args[++i];
    else if (args[i] === "--root") opts.root = args[++i];
  }
  loadEnv(opts.env);
  CFG.root = opts.root;
  CFG.db = opts.db;
  CFG.channel = env("CHANNEL") || "dev";
  CFG.secure = Boolean(env("SECURE"));
  CFG.public_base = env("PUBLIC_BASE") || "";
  CFG.trackist_base = env("TRACKIST_BASE")
    || "https://trackist.casuconsulto.click";
  initDb();
  const { createServer } = await import("node:http");
  const server = createServer(async (req, res) => {
    // drain the request body up front (dec 23 flip verify):
    // early 401/403 returns that never read it left bytes on
    // the pooled caddy->backend connection, garbling the next
    // request into a 501. oversize: bodyJson refuses named.
    const chunks = [];
    let total = 0;
    if (req.method === "POST") {
      for await (const chunk of req) {
        total += chunk.length;
        if (total <= MAX_BODY + 1) chunks.push(chunk);
        else if (chunks.length) {
          // keep only the first MAX_BODY+1 bytes; bodyJson
          // checks length, the rest is drained and dropped.
          const kept = Buffer.concat(chunks);
          chunks.length = 0;
          chunks.push(kept.subarray(0, MAX_BODY + 1));
        }
      }
    } else {
      req.resume();
    }
    const raw = Buffer.concat(chunks);
    const ctx = new Ctx(req, res, raw);
    if (req.method === "OPTIONS") {
      // CORS preflight: allowlisted origins only, no auth needed
      // (browsers never send credentials on preflight).
      const hdrs = ctx.corsHeaders();
      if (!Object.keys(hdrs).length) {
        return ctx.sendJson(403,
          { ok: false, error: "origin not allowed" });
      }
      res.writeHead(204, { ...hdrs,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers":
          req.headers["access-control-request-headers"]
            || "content-type",
        "access-control-max-age": "86400",
        "content-length": "0" });
      res.end();
      return;
    }
    if (!["GET", "HEAD", "POST"].includes(req.method)) {
      // BaseHTTPRequestHandler answered 501 for unimplemented
      // methods; keep the status.
      res.writeHead(501, { "content-type": "text/html;charset=utf-8" });
      res.end("<!DOCTYPE HTML>\n<html lang=\"en\">\n    <head>\n" +
        "        <meta charset=\"utf-8\">\n" +
        "        <title>Error response</title>\n    </head>\n" +
        "    <body>\n        <h1>Error response</h1>\n" +
        "        <p>Error code: 501</p>\n" +
        `        <p>Message: Unsupported method ('${req.method}').</p>\n` +
        "        <p>Error code explanation: 501 - Server does not " +
        "support this operation.</p>\n    </body>\n</html>\n");
      return;
    }
    await ctx.route();
  });
  server.listen(opts.port, "127.0.0.1", () => {
    console.log("trackist-projects on", opts.port);
  });
}

if (import.meta.main) main();
