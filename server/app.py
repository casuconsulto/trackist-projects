#!/usr/bin/env python3
"""trackist-projects — server-side trackist projects, p-<id> links.

agent creates project from pattern json / proposes pattern versions;
oz accepts or rejects (session only, never agent token). accepted
grid is versioned, never overwritten in place. stdlib + sqlite.
spec: specs/trackist-project-backend.md

human login is unified auth (spec unified-auth slice 2): oidc-lite
code+PKCE against auth.casuconsulto.click, client `trackist`,
scopes trackist:projects:read/write + trackist:proposals:accept.
no passcode form. agent bearer unchanged; public p-id reads stay
public. session writes need csrf (token from GET /api/session).
"""
import argparse, base64, hashlib, hmac, html, json, os, re, secrets, shutil, sys
import sqlite3, subprocess, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse, urllib.request
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import oidc_auth

PID = re.compile(r"^p-[a-z0-9]{16,32}$")
MAX_BODY = 512 * 1024
MAX_PROJECTS = 200
MAX_PENDING = 50
CFG = {}
RATE = {}
# frontend origins allowed credentialed cross-origin reads/writes
# (trackist editor/player on canonical + preview/dev hosts).
CORS_ORIGINS = {
    "https://trackist.casuconsulto.click",
    "https://trackist.preview.casuconsulto.click",
    "https://trackist.dev.casuconsulto.click",
    "https://preview.casuconsulto.click",
}

def env(n): return os.environ.get("TRACKIST_PROJECTS_" + n)
def load_env(path):
    if path and os.path.isfile(path):
        for line in open(path):
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"'))
def now(): return int(time.time())
def oidc():
    """unified-auth client for this surface (registry: client trackist)."""
    db_dir = os.path.dirname(os.path.abspath(CFG.get("db") or "trackist-projects.db"))
    return oidc_auth.OIDCClient(
        client_id=env("OIDC_CLIENT_ID") or "trackist",
        secret_var=env("OIDC_SECRET_VAR") or "AUTH_CLIENT_TRACKIST_SECRET",
        redirect_uri=env("OIDC_REDIRECT_URI")
        or "https://trackist.casuconsulto.click/auth/callback",
        scopes=["trackist:projects:read", "trackist:projects:write",
                "trackist:proposals:accept"],
        cookie="__Host-trackist_session",
        session_file=os.path.join(db_dir, "oidc-sessions.json"),
        session_file_var="TRACKIST_OIDC_SESSION_FILE",
        old_cookies=("trackist_projects_session",))
def auth_configured():
    """true when agent token and the oidc client secret are both set."""
    return bool(env("AGENT_TOKEN") and oidc().configured)
def db():
    c = sqlite3.connect(CFG["db"]); c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL"); c.execute("PRAGMA busy_timeout=5000")
    return c
def init_db():
    os.makedirs(os.path.dirname(os.path.abspath(CFG["db"])), exist_ok=True)
    with db() as c:
        c.executescript("""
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
        """)
        # additive migrations (same db backs canonical: backward
        # compatible only). base_version: project version a
        # proposal was written against; legacy rows backfill to
        # the project's version at migration time.
        pcols = {r[1] for r in c.execute("PRAGMA table_info(proposals)")}
        if "base_version" not in pcols:
            c.execute("ALTER TABLE proposals ADD COLUMN base_version INTEGER")
        c.execute("""UPDATE proposals SET base_version=
          (SELECT version FROM projects WHERE projects.id=proposals.project_id)
          WHERE base_version IS NULL""")
        # derived_from: template a project was instantiated from.
        jcols = {r[1] for r in c.execute("PRAGMA table_info(projects)")}
        if "derived_from" not in jcols:
            c.execute("ALTER TABLE projects ADD COLUMN derived_from TEXT")
        for r in c.execute("SELECT id, song FROM projects WHERE derived_from IS NULL"):
            try: src = json.loads(r["song"]).get("derived_from")
            except Exception: src = None
            if src: c.execute("UPDATE projects SET derived_from=? WHERE id=?", (src, r["id"]))
        # render assets (phase 1d bake): content-addressed wav
        # blobs beside the db; render_cache maps a canonical
        # render spec to its asset so identical params never
        # re-render (noise engines are not byte-deterministic).
        c.executescript("""
        CREATE TABLE IF NOT EXISTS assets(
          sha256 TEXT PRIMARY KEY, bytes INTEGER NOT NULL,
          content_type TEXT NOT NULL, created_by TEXT DEFAULT '',
          created_at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'render');
        CREATE TABLE IF NOT EXISTS render_cache(
          render_key TEXT PRIMARY KEY, sha256 TEXT NOT NULL, meta TEXT NOT NULL);
        """)
def links(pid):
    base = CFG.get("trackist_base", "https://trackist.casuconsulto.click")
    return {"editor_url": f"{base}/{pid}", "player_url": f"{base}/player/{pid}",
            "api_url": f"{CFG.get('public_base','')}/api/projects/{pid}"}
def proj_dict(r, full=True):
    try: derived = r["derived_from"]
    except (IndexError, KeyError): derived = None
    d = {"id": r["id"], "title": r["title"], "version": r["version"],
         "created_by": r["created_by"], "created_at": r["created_at"],
         "updated_at": r["updated_at"], "derived_from": derived,
         **links(r["id"])}
    if full:
        d["song"] = json.loads(r["song"])
        if d["derived_from"] is None:
            d["derived_from"] = d["song"].get("derived_from")
    return d
def _line_has_notes(line):
    if isinstance(line, str): return bool(line.strip()) and line.strip() not in ("---", "OFF")
    if isinstance(line, list): return any(_line_has_notes(x) for x in line)
    if isinstance(line, dict):
        if isinstance(line.get("notes"), list) and line["notes"]: return True
        n = line.get("note")
        return n is not None and str(n).strip() not in ("", "---", "OFF")
    return False
def song_has_notes(song):
    """any note in any pattern, across the loose pattern shapes
    (lines dict|list, per-track lines, string lines)."""
    for pat in song.get("patterns") or []:
        if not isinstance(pat, dict): continue
        holders = [pat] + [t for t in pat.get("tracks") or [] if isinstance(t, dict)]
        for h in holders:
            lines = h.get("lines")
            vals = list(lines.values()) if isinstance(lines, dict) else lines
            if isinstance(vals, list) and any(_line_has_notes(l) for l in vals):
                return True
    return False
def template_warnings(song):
    """[{code, message}] — a template with notes is a demo song;
    a non-template with no notes probably wants the flag."""
    if not isinstance(song, dict): return []
    notes = song_has_notes(song)
    if song.get("template") is True and notes:
        return [{"code": "template-has-notes",
                 "message": "template song contains notes; it reads as a demo song"}]
    if song.get("template") is not True and not notes:
        return [{"code": "empty-song",
                 "message": "song has no notes; set template:true if it is a template"}]
    return []
def template_summary(r):
    song = json.loads(r["song"])
    pats = song.get("patterns") or []
    sections = []
    for e in song.get("sequence") or []:
        idx = e.get("pattern") if isinstance(e, dict) else e
        if isinstance(e, dict) and e.get("name"): sections.append(str(e["name"]))
        elif isinstance(idx, int) and 0 <= idx < len(pats) and isinstance(pats[idx], dict):
            sections.append(str(pats[idx].get("name") or f"pattern {idx + 1:02d}"))
        elif isinstance(e, str): sections.append(e)
        else: sections.append(str(idx))
    def inst_summary(inst):
        if isinstance(inst, dict):
            s = {"name": str(inst.get("name") or ""),
                 "kind": inst.get("kind") or "synth"}
            if inst.get("engine"): s["engine"] = inst["engine"]
            if inst.get("id"): s["id"] = inst["id"]
            return s
        return {"name": str(inst), "kind": "synth"}
    instruments = [inst_summary(i) for i in song.get("instruments") or []]
    # pool-form songs keep the kit in instruments and its
    # sub-instruments in instrumentPool; the summary names
    # both so a pool-form template does not read as kit-only.
    pool = [inst_summary(i) for i in song.get("instrumentPool") or []]
    tracks = [str(t.get("name") or "") if isinstance(t, dict) else str(t)
              for t in song.get("tracks") or []]
    lk = links(r["id"])
    return {"id": r["id"], "title": r["title"], "bpm": song.get("bpm"),
            "lpb": song.get("lpb"), "templateNotes": song.get("templateNotes"),
            "instruments": instruments, "instrumentPool": pool,
            "tracks": tracks, "sections": sections,
            "editor_url": lk["editor_url"], "player_url": lk["player_url"]}
# --- sub-instruments: the pool --------------------------------------
# song json gains instrumentPool[]: full instrument definitions
# (synth/sample/meta, same shapes as instruments[]) each with a
# stable string id. meta mapping pads/layers/zones and children
# reference pool ids as child: "<pool-id>"; legacy integer child
# references into instruments[] stay accepted. the backend stores
# songs opaquely except where it must resolve a reference itself
# (bake) or a write would store a dangling pool reference —
# those reject named. param validation stays in casu-mcp.
def _meta_child_refs(entry):
    """child references of a meta entry: children list plus
    mapping pads/layers/zones, ints (legacy) and pool-id strings."""
    refs = []
    if not isinstance(entry, dict) or entry.get("kind") != "meta":
        return refs
    for ch in entry.get("children") or []:
        refs.append(ch)
    mapping = entry.get("mapping")
    if isinstance(mapping, dict):
        for group in ("pads", "layers", "zones"):
            for item in mapping.get(group) or []:
                if isinstance(item, dict) and "child" in item:
                    refs.append(item["child"])
    return refs
def pool_errors(song):
    """named structural pool problems in a song about to be
    stored: pool entries without a stable string id, duplicate
    ids, and meta references to pool ids that do not exist
    (dangling pool references). legacy integer child references
    are not checked here (opaque storage; casu-mcp validates)."""
    if not isinstance(song, dict): return []
    errors, seen = [], set()
    pool = song.get("instrumentPool")
    if pool is not None and not isinstance(pool, list):
        return ["instrumentPool must be a list"]
    for i, entry in enumerate(pool or []):
        if not isinstance(entry, dict):
            errors.append(f"instrumentPool entry {i} must be an object")
            continue
        pid_ = entry.get("id")
        if not isinstance(pid_, str) or not pid_:
            errors.append(f"instrumentPool entry {i} "
                          f"({entry.get('name') or 'unnamed'}) has no "
                          "stable string id")
        elif pid_ in seen:
            errors.append(f"duplicate pool instrument id: {pid_}")
        else:
            seen.add(pid_)
    holders = [("instrument", e) for e in song.get("instruments") or []] + \
              [("pool instrument", e) for e in pool or []]
    for label, entry in holders:
        for ref in _meta_child_refs(entry):
            if isinstance(ref, str) and ref not in seen:
                name = entry.get("name") or "unnamed"
                errors.append(f"{label} ({name}): dangling pool "
                              f"reference: {ref}")
    return errors
def structure_errors(song):
    """named note-column / track-group structural problems in a
    song about to be stored (jobs 2+3): note column out of
    range, track noteColumns out of range, parent that is not
    a group, nested groups, missing parent. the frontend
    converter normalizes contiguity and warns/widens; storage
    refuses only what cannot be interpreted."""
    if not isinstance(song, dict): return []
    errors = []
    tracks = song.get("tracks")
    if tracks is not None and not isinstance(tracks, list):
        return ["tracks must be a list"]
    tracks = tracks or []
    group_names = {}
    for i, track in enumerate(tracks):
        if not isinstance(track, dict):
            errors.append(f"track {i} must be an object")
            continue
        name = track.get("name") or f"track {i}"
        cols = track.get("noteColumns")
        if cols is not None:
            if isinstance(cols, bool) or not isinstance(cols, int) \
                    or cols < 1 or cols > 12:
                errors.append(
                    f'track "{name}": noteColumns must be an '
                    f"integer 1..12, got {cols!r}")
        if track.get("group") is True:
            if name in group_names:
                errors.append(f'duplicate group name: "{name}"')
            group_names[name] = i
            if track.get("parent") is not None or \
                    track.get("parentIndex") is not None:
                errors.append(
                    f'group "{name}" cannot have a parent — '
                    "groups do not nest")
    for i, track in enumerate(tracks):
        if not isinstance(track, dict) or track.get("group") is True:
            continue
        name = track.get("name") or f"track {i}"
        parent_index = track.get("parentIndex")
        parent_name = track.get("parent")
        if parent_index is not None:
            if isinstance(parent_index, bool) or \
                    not isinstance(parent_index, int) or \
                    parent_index < 0 or parent_index >= len(tracks):
                errors.append(
                    f'track "{name}": parentIndex {parent_index!r} '
                    "does not name a track")
            elif not (isinstance(tracks[parent_index], dict) and
                      tracks[parent_index].get("group") is True):
                errors.append(
                    f'track "{name}": parentIndex {parent_index} '
                    "is not a group track")
        elif parent_name is not None:
            if parent_name not in group_names:
                errors.append(
                    f'track "{name}": parent group '
                    f'"{parent_name}" does not exist')
    def walk_notes(node, where):
        if isinstance(node, dict):
            notes = node.get("notes")
            if isinstance(notes, list):
                for note in notes:
                    if isinstance(note, dict) and \
                            "column" in note:
                        col = note["column"]
                        if isinstance(col, bool) or \
                                not isinstance(col, int) or \
                                col < 0 or col > 11:
                            errors.append(
                                f"{where}: note column must be "
                                f"an integer 0..11, got {col!r}")
            for key, value in node.items():
                if key != "notes":
                    walk_notes(value, where)
        elif isinstance(node, list):
            for value in node:
                walk_notes(value, where)
    for pi, pattern in enumerate(song.get("patterns") or []):
        walk_notes(pattern, f"pattern {pi}")
    # duplicate note cells: two notes addressed to the same
    # track+column+line — converter last-one-wins at load, so
    # storage refuses named (oz dec 24 2026). placement mirrors
    # js/project-song.js: explicit track, else per-track shape
    # index, else arrival index; explicit column exact, else
    # smallest free column.
    def line_entries(lines):
        if isinstance(lines, list):
            return [(i, l) for i, l in enumerate(lines) if l]
        if isinstance(lines, dict):
            out = []
            for k, l in lines.items():
                try: idx = int(k)
                except (TypeError, ValueError): continue
                if idx >= 0 and l: out.append((idx, l))
            return out
        return []
    def notes_of(line):
        if isinstance(line, list): return line
        if isinstance(line, dict):
            if isinstance(line.get("notes"), list):
                return line["notes"]
            if "note" in line: return [line]
        if isinstance(line, str): return [{"note": line}]
        return []
    for pi, pattern in enumerate(song.get("patterns") or []):
        if not isinstance(pattern, dict): continue
        occupied = {}
        def collect(lines, fixed):
            for line_idx, line in line_entries(lines):
                for j, entry in enumerate(notes_of(line)):
                    if isinstance(entry, str):
                        entry = {"note": entry}
                    if not isinstance(entry, dict) \
                            or "note" not in entry:
                        continue
                    authored = entry.get("track")
                    if isinstance(authored, int) \
                            and not isinstance(authored, bool):
                        track = max(0, min(len(tracks) - 1,
                                           authored)) \
                            if tracks else authored
                    elif fixed is not None:
                        track = fixed
                    elif tracks:
                        track = min(j, len(tracks) - 1)
                    else:
                        track = j
                    cols = occupied.setdefault(
                        (track, line_idx), set())
                    col = entry.get("column")
                    if isinstance(col, int) \
                            and not isinstance(col, bool) \
                            and 0 <= col <= 11:
                        if col in cols:
                            name = tracks[track].get("name") \
                                if 0 <= track < len(tracks) \
                                and isinstance(
                                    tracks[track], dict) \
                                else track
                            errors.append(
                                f'pattern {pi}: two notes '
                                f'addressed to track "{name}" '
                                f"column {col} line "
                                f"{line_idx}; the second "
                                "would overwrite the first "
                                "at load")
                        cols.add(col)
                    else:
                        col = 0
                        while col in cols: col += 1
                        cols.add(col)
        per_track = pattern.get("tracks")
        if isinstance(per_track, list) and per_track:
            for i, td in enumerate(per_track):
                if isinstance(td, dict):
                    collect(td.get("lines"), i)
        else:
            collect(pattern.get("lines"), None)
    return errors
# --- bake-instrument (phase 1d) -------------------------------------
# render via node subprocess running the vendored frontend engines
# (server/vendor/synth-gen.js + interop/wav-helper.js, refreshed by
# tools/refresh-vendor.sh). preset params come from the published
# instrument-schema.json — no preset/param table in python.
ENGINES = ("drum", "subtractive", "additive", "fm", "basic", "sfxr")
MAX_BAKE_DURATION = 10.0
MAX_BAKES_PER_REQUEST = 32
SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
def _render_dir():
    # repo layout: render.mjs beside app.py. deployed layout:
    # driver stages server/render.mjs + server/vendor into dist/
    # while app.py sits at the service root.
    for cand in (SERVER_DIR, os.path.join(SERVER_DIR, "dist", "server"),
                 os.path.join(SERVER_DIR, "dist")):
        if os.path.isfile(os.path.join(cand, "render.mjs")):
            return cand
    return SERVER_DIR
RENDER_DIR = _render_dir()
SCHEMA_CACHE = {"url": None, "at": 0, "data": None}
class BakeError(Exception): pass
def _vendor_hash():
    h = hashlib.sha256()
    for rel in ("vendor/synth-gen.js", "vendor/interop/wav-helper.js",
                "render.mjs"):
        try: h.update(open(os.path.join(RENDER_DIR, rel), "rb").read())
        except OSError: pass
    return h.hexdigest()
VENDOR_HASH = _vendor_hash()
def fetch_schema():
    url = os.environ.get("TRACKIST_SCHEMA_URL") or \
        "https://trackist.casuconsulto.click/instrument-schema.json"
    if SCHEMA_CACHE["data"] is not None and SCHEMA_CACHE["url"] == url \
            and now() - SCHEMA_CACHE["at"] < 600:
        return SCHEMA_CACHE["data"]
    # canonical first; preview fallback while the schema bundle
    # is preview-only pre-flip (self-healing once canonical
    # publishes it — canonical success wins).
    urls = [url]
    if "trackist.preview" not in url:
        urls.append("https://trackist.preview.casuconsulto.click"
                    "/instrument-schema.json")
    last = None
    for u in urls:
        try:
            with urllib.request.urlopen(u, timeout=10) as r:
                data = json.loads(r.read(2 * 1024 * 1024))
            break
        except Exception as e:
            last = e
    else:
        if SCHEMA_CACHE["data"] is not None and SCHEMA_CACHE["url"] == url:
            return SCHEMA_CACHE["data"]  # stale beats unavailable
        raise BakeError(f"instrument schema unavailable: {last}")
    SCHEMA_CACHE.update(url=url, at=now(), data=data)
    return data
def resolve_preset(preset_id):
    """preset id -> (engine, preset dict) from instrument-schema.json"""
    schema = fetch_schema()
    for engine, edef in (schema.get("engines") or {}).items():
        for p in (edef or {}).get("presets") or []:
            if isinstance(p, dict) and p.get("id") == preset_id:
                return engine, p
    raise BakeError(f"unknown preset: {preset_id}")
def parse_note(note):
    """int (48=C-4) or tracker name 'C-4'/'C#4' -> int"""
    if isinstance(note, bool): raise BakeError(f"bad note: {note}")
    if isinstance(note, int): v = note
    elif isinstance(note, str):
        m = re.match(r"^([A-Ga-g])(#|b|-)?(-?\d)$", note.strip())
        if not m: raise BakeError(f"bad note: {note}")
        semi = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}[m.group(1).upper()]
        if m.group(2) == "#": semi += 1
        elif m.group(2) == "b": semi -= 1
        v = int(m.group(3)) * 12 + semi
    else: raise BakeError(f"bad note: {note}")
    if not 0 <= v <= 119: raise BakeError(f"note out of range: {note}")
    return v
def _pad_note_value(note):
    """pad note -> int, or None when unparseable (pad lookup)."""
    try: return parse_note(note)
    except BakeError: return None
def asset_dir():
    return os.path.join(os.path.dirname(os.path.abspath(CFG["db"])), "assets")
def asset_path(sha): return os.path.join(asset_dir(), sha + ".wav")
def store_asset(c, wav, who):
    """content-addressed store -> (sha256, existed)"""
    sha = hashlib.sha256(wav).hexdigest()
    row = c.execute("SELECT sha256 FROM assets WHERE sha256=?", (sha,)).fetchone()
    existed = bool(row) and os.path.isfile(asset_path(sha))
    if not os.path.isfile(asset_path(sha)):
        os.makedirs(asset_dir(), exist_ok=True)
        tmp = asset_path(sha) + f".tmp{secrets.token_hex(4)}"
        with open(tmp, "wb") as f: f.write(wav)
        os.replace(tmp, asset_path(sha))
    c.execute("INSERT OR IGNORE INTO assets(sha256,bytes,content_type,created_by,created_at,kind)"
              " VALUES (?,?,?,?,?,?)", (sha, len(wav), "audio/wav", who, now(), "render"))
    return sha, existed
def render_wav(engine, flat):
    """node subprocess -> (wav bytes, meta). raises BakeError."""
    node = os.environ.get("TRACKIST_PROJECTS_NODE") or shutil.which("node")
    if not node: raise BakeError("node not available on server")
    try:
        p = subprocess.run([node, os.path.join(RENDER_DIR, "render.mjs")],
            input=json.dumps({"engine": engine, "params": flat}).encode(),
            capture_output=True, timeout=30)
    except subprocess.TimeoutExpired:
        raise BakeError("render timed out")
    if p.returncode != 0:
        raise BakeError("render failed: " +
                        p.stderr.decode(errors="replace").strip()[:300])
    try:
        out = json.loads(p.stdout)
        wav = base64.b64decode(out["wav_base64"])
    except Exception:
        raise BakeError("render failed: bad renderer output")
    if wav[:4] != b"RIFF" or out.get("sampleRate") != 44100:
        raise BakeError("render failed: not a 44100hz wav")
    return wav, {k: out.get(k) for k in
                 ("name", "baseNote", "loopMode", "loopStart", "loopEnd")}
def bake_entry(c, who, name, engine, params, settings, preset_id=None,
               note=None, duration=None, volume=None, panning=None):
    """render one synth spec -> (sample instrument entry, asset dict).
    params/settings are the resolved (preset-merged) dicts; they
    ride in baked_from so the bake is reversible/re-bakeable."""
    if engine not in ENGINES: raise BakeError(f"unknown engine: {engine}")
    if not isinstance(params, dict) or not isinstance(settings, dict):
        raise BakeError("params/settings must be objects")
    flat = {**params, **settings}
    flat.pop("name", None)
    if duration is not None:
        if isinstance(duration, bool) or not isinstance(duration, (int, float)) \
                or not 0 < duration <= MAX_BAKE_DURATION:
            raise BakeError(f"duration must be <= {MAX_BAKE_DURATION:g}s")
        flat["duration"] = duration
    elif isinstance(flat.get("duration"), (int, float)) \
            and flat["duration"] > MAX_BAKE_DURATION:
        raise BakeError(f"duration must be <= {MAX_BAKE_DURATION:g}s")
    if note is not None: flat["baseNote"] = parse_note(note)
    render_key = hashlib.sha256(json.dumps(
        {"engine": engine, "params": flat, "vendor": VENDOR_HASH},
        sort_keys=True).encode()).hexdigest()
    cached = c.execute("SELECT sha256, meta FROM render_cache WHERE render_key=?",
                       (render_key,)).fetchone()
    if cached and os.path.isfile(asset_path(cached["sha256"])):
        sha, meta, existed = cached["sha256"], json.loads(cached["meta"]), True
        nbytes = os.path.getsize(asset_path(sha))
    else:
        wav, meta = render_wav(engine, flat)
        sha, existed = store_asset(c, wav, who)
        nbytes = len(wav)
        c.execute("INSERT OR REPLACE INTO render_cache(render_key,sha256,meta)"
                  " VALUES (?,?,?)", (render_key, sha, json.dumps(meta)))
    baked_from = {"engine": engine, "params": params, "settings": settings}
    if preset_id: baked_from["preset"] = preset_id
    if note is not None: baked_from["note"] = flat["baseNote"]
    if duration is not None: baked_from["duration"] = duration
    entry = {"name": name or meta.get("name") or engine, "kind": "sample",
             "asset": "sha256:" + sha, "baseNote": meta.get("baseNote", 48),
             "transpose": 0, "finetune": 0,
             "volume": 1 if volume is None else volume,
             "panning": 0.5 if panning is None else panning,
             "loop": {"mode": meta.get("loopMode") or "Off",
                      "start": meta.get("loopStart") or 0,
                      "end": meta.get("loopEnd") or 0},
             "baked_from": baked_from}
    asset = {"asset": "sha256:" + sha, "sha256": sha, "bytes": nbytes,
             "content_type": "audio/wav", "kind": "render",
             "url": f"/api/assets/{sha}", "existed": existed}
    return entry, asset
def resolve_synth_spec(entry, overrides=None):
    """synth entry / bake body -> (engine, params, settings, preset_id).
    preset params/settings are the base; entry params/settings and
    explicit overrides win."""
    overrides = overrides or {}
    preset_id = overrides.get("preset") or entry.get("preset")
    engine = overrides.get("engine") or entry.get("engine")
    params, settings, preset_name = {}, {}, None
    if preset_id:
        p_engine, preset = resolve_preset(str(preset_id))
        preset_name = preset.get("name")
        engine = engine or p_engine
        params.update(preset.get("params") or {})
        settings.update(preset.get("settings") or {})
    params.update(entry.get("params") or {})
    settings.update(entry.get("settings") or {})
    params.update(overrides.get("params") or {})
    settings.update(overrides.get("settings") or {})
    if not engine:
        raise BakeError("no engine or preset to bake")
    return engine, params, settings, preset_id, preset_name
def process_bake_true(c, who, instruments, label="instrument", state=None):
    """bake:true synth entries render before store; a failed render
    keeps the synth entry + a bake-failed warning. mutates the list
    in place, returns warnings. label names the list in warnings
    ("instrument" / "pool instrument"); state shares the per-request
    bake cap across instruments + instrumentPool. a baked pool entry
    keeps its stable id, so meta references to it never dangle."""
    warnings = []
    state = state if state is not None else {"baked": 0}
    if not isinstance(instruments, list): return warnings
    for i, entry in enumerate(instruments):
        if not isinstance(entry, dict) or entry.get("bake") is not True: continue
        name = str(entry.get("name") or f"{label} {i}")
        try:
            if entry.get("kind") not in (None, "synth"):
                raise BakeError(f"cannot bake kind {entry.get('kind')}")
            if state["baked"] >= MAX_BAKES_PER_REQUEST:
                raise BakeError(f"bake cap ({MAX_BAKES_PER_REQUEST} per request)")
            engine, params, settings, preset_id, _ = resolve_synth_spec(entry)
            new_entry, _ = bake_entry(c, who, name, engine, params, settings,
                preset_id=preset_id, volume=entry.get("volume"),
                panning=entry.get("panning"))
            if isinstance(entry.get("id"), str):
                new_entry["id"] = entry["id"]
            instruments[i] = new_entry; state["baked"] += 1
        except BakeError as e:
            entry.pop("bake", None)
            warnings.append({"code": "bake-failed",
                "message": f"{label} {i} ({name}): {e}; kept as synth entry"})
    return warnings
def process_song_bake_true(c, who, song):
    """bake:true across instruments + instrumentPool, one cap."""
    state = {"baked": 0}
    return process_bake_true(c, who, song.get("instruments"), state=state) + \
        process_bake_true(c, who, song.get("instrumentPool"),
                          label="pool instrument", state=state)
def prop_dict(r):
    try: base = r["base_version"]
    except (IndexError, KeyError): base = None
    return {"id": r["id"], "project_id": r["project_id"], "title": r["title"],
            "payload": json.loads(r["payload"]), "rationale": r["rationale"],
            "author": r["author"], "status": r["status"], "base_version": base,
            "created_at": r["created_at"], "decided_at": r["decided_at"]}
# proposal patch payloads: {patch:{instruments|instrumentPool|
# tracks|patterns|sequence|meta}} replaces named sections
# wholesale on accept, merging into the then-current song.
# meta is the scalar header.
PATCH_SECTIONS = ("instruments", "instrumentPool", "tracks",
                  "patterns", "sequence")
META_KEYS = ("title", "bpm", "lpb", "template", "templateNotes")
def clean_patch(payload):
    """validate a {patch:{...}} payload -> (cleaned payload, warnings).
    raises ValueError with a named reason on structural errors."""
    patch = payload.get("patch")
    if not isinstance(patch, dict) or not patch:
        raise ValueError("patch object required")
    warnings = [{"code": "unknown-field",
                 "message": f"unknown payload field: {k}"}
                for k in payload if k != "patch"]
    out = {}
    for k, v in patch.items():
        if k in PATCH_SECTIONS:
            if not isinstance(v, list):
                raise ValueError(f"patch.{k} must be a list")
            out[k] = v
        elif k == "meta":
            if not isinstance(v, dict):
                raise ValueError("patch.meta must be an object")
            meta = {}
            for mk, mv in v.items():
                if mk in META_KEYS: meta[mk] = mv
                else: warnings.append({"code": "unknown-field",
                    "message": f"unknown meta field: {mk}"})
            out[k] = meta
        else:
            raise ValueError(f"unknown patch section: {k}")
    return {"patch": out}, warnings
def apply_payload(song, payload):
    """accepted payload -> (new song, new title or None).
    full song replaces; {pattern_index, pattern} patches one
    pattern; {patch:{...}} merges sections into current song."""
    if isinstance(payload.get("patch"), dict):
        song = dict(song); title = None
        for k in PATCH_SECTIONS:
            if k in payload["patch"]: song[k] = payload["patch"][k]
        for k, v in (payload["patch"].get("meta") or {}).items():
            if k in META_KEYS: song[k] = v
            if k == "title": title = str(v)[:200]
        return song, title
    if "pattern" in payload and "pattern_index" in payload:
        song = dict(song)
        pats = list(song.get("patterns") or [])
        i = int(payload["pattern_index"])
        while len(pats) <= i: pats.append({})
        pats[i] = payload["pattern"]; song["patterns"] = pats
        return song, None
    return payload, None

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def cors_headers(self):
        origin = self.headers.get("origin", "")
        if origin not in CORS_ORIGINS: return {}
        return {"access-control-allow-origin": origin,
                "access-control-allow-credentials": "true",
                "vary": "Origin"}
    def send_json(self, code, obj, extra=None):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        for k, v in {**self.cors_headers(), **(extra or {})}.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)
    def send_html(self, code, text, extra=None):
        body = text.encode()
        self.send_response(code)
        self.send_header("content-type", "text/html; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        for k, v in {**self.cors_headers(), **(extra or {})}.items():
            self.send_header(k, v)
        self.end_headers(); self.wfile.write(body)
    def session(self):
        """live unified-auth property session dict, or None."""
        if not hasattr(self, "_session"):
            self._session = oidc().live_session(
                self.headers.get("cookie", ""))
        return self._session
    def who(self):
        """'oz' oidc session | 'agent' bearer | None"""
        auth = self.headers.get("authorization", "")
        if auth.startswith("Bearer ") and env("AGENT_TOKEN") and hmac.compare_digest(auth[7:], env("AGENT_TOKEN")):
            return "agent"
        return "oz" if self.session() else None
    def actor(self):
        """audit/author identity: principal_id for sessions."""
        sess = self.session()
        return sess["principal_id"] if sess and self.who() == "oz" else self.who()
    def scope_ok(self, scope):
        return oidc_auth.OIDCClient.require_scope(self.session(), scope)
    def csrf_ok(self, data=None):
        given = self.headers.get("x-csrf-token") or \
            (data or {}).get("csrf") or ""
        return oidc_auth.OIDCClient.csrf_ok(self.session(), given)
    def write_gate(self, scope):
        """None if this POST may proceed, else (code, obj).
        agent bearer passes; session needs scope + csrf."""
        if self.who() == "agent": return None
        if not env("AGENT_TOKEN") and not oidc().configured:
            return 503, {"ok": False, "error": "auth unconfigured"}
        if not self.session():
            return 401, {"ok": False, "error": "auth required"}
        if not self.scope_ok(scope):
            return 403, {"ok": False, "error": scope + " required"}
        if not self.csrf_ok():
            return 403, {"ok": False, "error": "csrf required"}
        return None
    def send_headers(self, status, headers, body=b""):
        self.send_response(status)
        for k, v in self.cors_headers().items(): self.send_header(k, v)
        for k, v in headers: self.send_header(k, v)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        if body and self.command != "HEAD": self.wfile.write(body)
    def rate_ok(self, key, limit=60):
        t = now(); hits = [x for x in RATE.get(key, []) if t - x < 60]
        if len(hits) >= limit: RATE[key] = hits; return False
        hits.append(t); RATE[key] = hits; return True
    def body_json(self):
        raw = getattr(self, "_raw", b"") or b"{}"
        if len(raw) > MAX_BODY: raise ValueError("body exceeds 512kb cap")
        return json.loads(raw)
    def do_OPTIONS(self):
        # CORS preflight: allowlisted origins only, no auth needed
        # (browsers never send credentials on preflight).
        hdrs = self.cors_headers()
        if not hdrs:
            return self.send_json(403, {"ok": False, "error": "origin not allowed"})
        self.send_response(204)
        for k, v in hdrs.items(): self.send_header(k, v)
        self.send_header("access-control-allow-methods", "GET, POST, OPTIONS")
        self.send_header("access-control-allow-headers",
                         self.headers.get("access-control-request-headers", "content-type"))
        self.send_header("access-control-max-age", "86400")
        self.send_header("content-length", "0")
        self.end_headers()
    def do_GET(self): self.route()
    def do_HEAD(self): self.route()
    def do_POST(self): self.route()
    def bake_instrument(self, pid, method):
        """POST /api/projects/<id>/bake-instrument — render a synth
        instrument server-side into a sample entry. agent bake lands
        as a proposal; oz bake applies directly as a new version.
        sources (exactly one): {instrument_index} an instruments[]
        entry; {instrument_index, pad_note} a meta kit pad's child
        (pool sub by id, or legacy child index, baked in place);
        {pool_id} a sub-instrument baked in place in
        instrumentPool[] (its id rides into the sample entry, so
        meta references never dangle); {preset} / {engine, params,
        settings} a new entry appended, or at replace_index."""
        if method != "POST":
            return self.send_json(405, {"ok": False, "error": "method not allowed"})
        g = self.write_gate("trackist:projects:write")
        if g: return self.send_json(*g)
        who = self.who()
        if not self.rate_ok("write:" + who):
            return self.send_json(429, {"ok": False, "error": "rate limit"})
        if not PID.match(pid):
            return self.send_json(400, {"ok": False, "error": "bad project id"})
        try: data = self.body_json()
        except Exception:
            return self.send_json(400, {"ok": False, "error": "json body required"})
        if not isinstance(data, dict):
            return self.send_json(400, {"ok": False, "error": "json object required"})
        with db() as c:
            row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
            if not row: return self.send_json(404, {"ok": False, "error": "unknown project"})
            song = json.loads(row["song"])
            instruments = list(song.get("instruments") or [])
            pool = list(song.get("instrumentPool") or [])
            def bad_index(v):
                return isinstance(v, bool) or not isinstance(v, int) \
                    or not 0 <= v < len(instruments)
            # target: ("instruments", index) | ("instrumentPool", pool
            # index) | (None, None) append to instruments.
            target_section, target = "instruments", None
            pool_id = pad_note = None
            try:
                sources = [k for k in ("instrument_index", "pool_id",
                                       "preset", "engine") if data.get(k) is not None]
                if len(sources) != 1:
                    return self.send_json(400, {"ok": False,
                        "error": "give exactly one of instrument_index, "
                                 "pool_id, preset, engine"})
                if data.get("pad_note") is not None \
                        and "instrument_index" not in data:
                    return self.send_json(400, {"ok": False,
                        "error": "pad_note requires instrument_index "
                                 "(the meta kit instrument)"})
                if data.get("pool_id") is not None:
                    pool_id = data["pool_id"]
                    if not isinstance(pool_id, str) or not pool_id:
                        return self.send_json(400, {"ok": False,
                            "error": f"pool_id must be a pool instrument id string: {pool_id!r}"})
                    hits = [j for j, e in enumerate(pool)
                            if isinstance(e, dict) and e.get("id") == pool_id]
                    if not hits:
                        return self.send_json(400, {"ok": False,
                            "error": f"unknown pool instrument id: {pool_id}"})
                    if "replace_index" in data:
                        return self.send_json(400, {"ok": False,
                            "error": "replace_index does not apply to a "
                                     "pool_id bake (baked in place in "
                                     "instrumentPool)"})
                    target_section, target = "instrumentPool", hits[0]
                    src = pool[target] if isinstance(pool[target], dict) else {}
                    if src.get("kind") not in (None, "synth"):
                        return self.send_json(400, {"ok": False,
                            "error": f"cannot bake kind {src.get('kind')} "
                                     f"(pool instrument {pool_id})"})
                    engine, params, settings, preset_id, preset_name = \
                        resolve_synth_spec(src)
                    name = data.get("name") or src.get("name") or preset_name
                    volume, panning = src.get("volume"), src.get("panning")
                elif "instrument_index" in data:
                    i = data["instrument_index"]
                    if bad_index(i):
                        return self.send_json(400, {"ok": False,
                            "error": f"instrument_index out of range: {i}"})
                    src = instruments[i] if isinstance(instruments[i], dict) else {}
                    if data.get("pad_note") is not None:
                        pad_note = data["pad_note"]
                        if src.get("kind") != "meta":
                            return self.send_json(400, {"ok": False,
                                "error": f"pad_note bake needs a meta "
                                         f"instrument; instrument {i} is "
                                         f"kind {src.get('kind')}"})
                        if "replace_index" in data:
                            return self.send_json(400, {"ok": False,
                                "error": "replace_index does not apply to "
                                         "a pad_note bake (the pad child "
                                         "is baked in place)"})
                        mapping = src.get("mapping") \
                            if isinstance(src.get("mapping"), dict) else {}
                        pads = [p for p in mapping.get("pads") or []
                                if isinstance(p, dict)]
                        want = parse_note(pad_note)
                        pad = next((p for p in pads
                                    if _pad_note_value(p.get("note")) == want),
                                   None)
                        if pad is None:
                            have = ", ".join(str(p.get("note")) for p in pads)
                            return self.send_json(400, {"ok": False,
                                "error": f"meta instrument {i} has no pad "
                                         f"for note {pad_note} (pads: {have})"})
                        child = pad.get("child")
                        if isinstance(child, str):
                            pool_id = child
                            hits = [j for j, e in enumerate(pool)
                                    if isinstance(e, dict)
                                    and e.get("id") == child]
                            if not hits:
                                return self.send_json(400, {"ok": False,
                                    "error": f"pad {pad_note} references "
                                             f"unknown pool instrument "
                                             f"id: {child} (dangling pool "
                                             "reference)"})
                            target_section, target = "instrumentPool", hits[0]
                            src = pool[target]
                        elif isinstance(child, int) \
                                and not isinstance(child, bool):
                            if bad_index(child):
                                return self.send_json(400, {"ok": False,
                                    "error": f"pad {pad_note} references "
                                             f"child instrument {child}, "
                                             f"which does not exist "
                                             f"({len(instruments)} instruments)"})
                            target_section, target = "instruments", child
                            src = instruments[child] \
                                if isinstance(instruments[child], dict) else {}
                        else:
                            return self.send_json(400, {"ok": False,
                                "error": f"pad {pad_note} child {child!r} is "
                                         "neither a pool instrument id "
                                         "nor an instrument index"})
                        if src.get("kind") not in (None, "synth"):
                            return self.send_json(400, {"ok": False,
                                "error": f"cannot bake kind {src.get('kind')} "
                                         f"(pad {pad_note} child)"})
                    else:
                        if src.get("kind") not in (None, "synth"):
                            return self.send_json(400, {"ok": False,
                                "error": f"cannot bake kind {src.get('kind')}"})
                        target = data.get("replace_index", i)
                    engine, params, settings, preset_id, preset_name = \
                        resolve_synth_spec(src)
                    name = data.get("name") or src.get("name") or preset_name
                    volume, panning = src.get("volume"), src.get("panning")
                else:  # preset / engine: new entry
                    engine, params, settings, preset_id, preset_name = \
                        resolve_synth_spec({}, overrides=data)
                    name = data.get("name") or preset_name
                    volume, panning = data.get("volume"), data.get("panning")
                    target = data.get("replace_index")
                if target_section == "instruments" and target is not None \
                        and bad_index(target):
                    return self.send_json(400, {"ok": False,
                        "error": f"replace_index out of range: {target}"})
                entry, asset = bake_entry(c, self.actor(), name, engine, params, settings,
                    preset_id=preset_id, note=data.get("note"),
                    duration=data.get("duration"), volume=volume, panning=panning)
            except BakeError as e:
                code = 502 if str(e).startswith("instrument schema unavailable") else 400
                return self.send_json(code, {"ok": False, "error": str(e)})
            if target_section == "instrumentPool":
                entry["id"] = pool_id
            new_section = list(pool if target_section == "instrumentPool"
                               else instruments)
            if target is None: new_section.append(entry)
            else: new_section[target] = entry
            extra = {}
            if pool_id is not None: extra["pool_id"] = pool_id
            if pad_note is not None: extra["pad_note"] = pad_note
            if who == "agent":
                pend = c.execute("SELECT COUNT(*) FROM proposals WHERE project_id=? AND status='pending'",
                                 (pid,)).fetchone()[0]
                if pend >= MAX_PENDING:
                    return self.send_json(429, {"ok": False, "error": "pending proposal cap"})
                cur = c.execute(
                    "INSERT INTO proposals(project_id,title,payload,rationale,author,created_at,base_version)"
                    " VALUES (?,?,?,?,?,?,?)",
                    (pid, str(data.get("title") or f"bake {entry['name']}")[:200],
                     json.dumps({"patch": {target_section: new_section}}),
                     str(data.get("rationale") or "")[:2000], self.actor(), now(), row["version"]))
                pr = c.execute("SELECT * FROM proposals WHERE id=?", (cur.lastrowid,)).fetchone()
                return self.send_json(201, {"ok": True, "proposal": prop_dict(pr),
                    "asset": asset, "instrument": entry, "warnings": [], **extra,
                    "note": "pending oz accept; current grid untouched"})
            song = dict(song); song[target_section] = new_section
            v = row["version"] + 1
            c.execute("UPDATE projects SET song=?, version=?, updated_at=? WHERE id=?",
                      (json.dumps(song), v, now(), pid))
            c.execute("INSERT INTO versions VALUES (?,?,?,?,?)",
                      (pid, v, json.dumps(song), "oz-bake:" + str(self.actor()), now()))
            row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
            return self.send_json(200, {"ok": True, "project": proj_dict(row),
                "asset": asset, "instrument": entry, "warnings": [], **extra})
    def save_project(self, pid, method):
        """editor save-back (job 3): oz session writes a direct
        new version of a p- project. the agent path stays
        proposals — a bearer token is refused here. base_version
        must match the current version; a stale base refuses
        named instead of overwriting."""
        if method != "POST":
            return self.send_json(405, {"ok": False,
                "error": "method not allowed"})
        who = self.who()
        if who != "oz":
            return self.send_json(403, {"ok": False,
                "error": "save-back is oz-session only; "
                         "agents propose"})
        if not self.scope_ok("trackist:projects:write"):
            return self.send_json(403, {"ok": False,
                "error": "trackist:projects:write required"})
        if not self.csrf_ok():
            return self.send_json(403, {"ok": False,
                "error": "csrf required"})
        if not self.rate_ok("write:" + who):
            return self.send_json(429, {"ok": False,
                "error": "rate limit"})
        data = self.body_json()
        song = data.get("song")
        if not isinstance(song, dict):
            return self.send_json(400, {"ok": False,
                "error": "song object required"})
        base_version = data.get("base_version")
        if isinstance(base_version, bool) or \
                not isinstance(base_version, int) or \
                base_version < 1:
            return self.send_json(400, {"ok": False,
                "error": "base_version must be a positive integer"})
        errs = pool_errors(song) + structure_errors(song)
        if errs:
            return self.send_json(400, {"ok": False,
                "error": "; ".join(errs), "errors": errs})
        with db() as c:
            row = c.execute("SELECT * FROM projects WHERE id=?",
                            (pid,)).fetchone()
            if not row:
                return self.send_json(404, {"ok": False,
                    "error": "unknown project"})
            if base_version != row["version"]:
                return self.send_json(409, {"ok": False,
                    "error": "stale_base_version",
                    "base_version": base_version,
                    "current_version": row["version"]})
            warnings = process_song_bake_true(c, self.actor(), song) \
                + template_warnings(song)
            title = str(song.get("title") or row["title"])[:200]
            v = row["version"] + 1
            c.execute("UPDATE projects SET song=?, title=?, "
                      "version=?, updated_at=?, derived_from=? "
                      "WHERE id=?",
                      (json.dumps(song), title, v, now(),
                       song.get("derived_from"), pid))
            c.execute("INSERT INTO versions VALUES (?,?,?,?,?)",
                      (pid, v, json.dumps(song), "oz-save:" + str(self.actor()), now()))
            row = c.execute("SELECT * FROM projects WHERE id=?",
                            (pid,)).fetchone()
            return self.send_json(200, {"ok": True,
                "project": proj_dict(row), "warnings": warnings})
    def route(self):
        try: self._route()
        except (BrokenPipeError, ConnectionResetError): pass
        except Exception as e: self.send_json(500, {"ok": False, "error": str(e)})
    def _route(self):
        # drain the request body up front (dec 23 flip verify):
        # early 401/403 returns that never read it left bytes on
        # the pooled caddy->backend connection, garbling the next
        # request into a 501. oversize: close, body_json 500s.
        self._raw = b""
        if self.command == "POST":
            n = int(self.headers.get("content-length") or 0)
            if n > MAX_BODY: self.close_connection = True
            self._raw = self.rfile.read(min(n, MAX_BODY + 1)) if n else b""
        u = urllib.parse.urlparse(self.path)
        path, method = u.path.rstrip("/") or "/", self.command
        if path == "/healthz":
            assets = {"count": 0, "bytes": 0}
            try:
                with db() as c:
                    r = c.execute("SELECT COUNT(*) n, COALESCE(SUM(bytes),0) b FROM assets").fetchone()
                    assets = {"count": r["n"], "bytes": r["b"]}
            except Exception: pass
            return self.send_json(200, {"ok": True, "service": "trackist-projects",
                "channel": CFG.get("channel", "dev"), "auth_configured": auth_configured(),
                "oidc_configured": oidc().configured,
                "assets": assets,
                "node": bool(os.environ.get("TRACKIST_PROJECTS_NODE") or shutil.which("node"))})
        if path == "/.deploy-token" or path.startswith("/assets/"):
            fp = os.path.join(CFG.get("root",""), path.lstrip("/"))
            if CFG.get("root") and os.path.isfile(fp) and os.path.abspath(fp).startswith(os.path.abspath(CFG["root"])):
                ctype = {"png":"image/png","svg":"image/svg+xml"}.get(fp.rsplit(".",1)[-1],"text/plain")
                body = open(fp,"rb").read()
                self.send_response(200); self.send_header("content-type",ctype)
                self.send_header("content-length",str(len(body)))
                self.send_header("cache-control","no-store" if path=="/.deploy-token" else "public, max-age=3600")
                self.end_headers(); self.wfile.write(body); return
            return self.send_json(404, {"ok": False, "error": "not found"})
        if path == "/login" and method in ("GET", "HEAD"):
            qs = urllib.parse.parse_qs(u.query)
            if self.session():
                self.send_response(303); self.send_header("location", "/")
                self.send_header("content-length", "0"); self.end_headers(); return
            status, headers, body = oidc().begin_login(qs.get("next", ["/"])[0])
            return self.send_headers(status, headers, body.encode())
        if path == "/auth/callback" and method == "GET":
            qs = urllib.parse.parse_qs(u.query)
            status, headers, body, sess = oidc().handle_callback(
                qs, self.headers.get("cookie", ""))
            if sess:
                print("oidc login trackist principal=%s" % sess["principal_id"],
                      flush=True)
            return self.send_headers(status, headers, body.encode())
        if path == "/logout" and method in ("GET", "POST"):
            if method == "POST" and self.session() and not self.csrf_ok():
                return self.send_json(403, {"ok": False, "error": "csrf required"})
            status, headers, body = oidc().end_session(
                self.headers.get("cookie", ""), "/")
            return self.send_headers(status, headers, body.encode())
        if path == "/":
            return self.send_html(200, INDEX)
        if path == "/api/session" and method == "GET":
            sess = self.session()
            return self.send_json(200, {"ok": True, "who": self.who(),
                "principal_id": sess["principal_id"] if sess else None,
                "username": sess.get("username") if sess else None,
                "scopes": sess.get("scopes") if sess else [],
                "csrf": sess.get("csrf") if sess else None,
                "login_url": "/login"})
        am = re.match(r"^/api/assets/([0-9a-fA-F]{64})$", path)
        if am:
            # public read by hash (render assets only; uploads are
            # phase 2). immutable: content-addressed bytes never change.
            if method not in ("GET", "HEAD"):
                return self.send_json(405, {"ok": False, "error": "method not allowed"})
            sha = am.group(1).lower()
            with db() as c:
                row = c.execute("SELECT * FROM assets WHERE sha256=?", (sha,)).fetchone()
            if not row or not os.path.isfile(asset_path(sha)):
                return self.send_json(404, {"ok": False, "error": "unknown asset"})
            body = open(asset_path(sha), "rb").read()
            self.send_response(200)
            self.send_header("content-type", row["content_type"])
            self.send_header("content-length", str(len(body)))
            self.send_header("cache-control", "public, max-age=31536000, immutable")
            for k, v in self.cors_headers().items(): self.send_header(k, v)
            self.end_headers()
            if method != "HEAD": self.wfile.write(body)
            return
        if path.startswith("/api/assets"):
            return self.send_json(404, {"ok": False, "error": "unknown asset"})
        if path == "/api/templates":
            if method != "GET":
                return self.send_json(405, {"ok": False, "error": "method not allowed"})
            with db() as c:
                rows = c.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
            templates = []
            for r in rows:
                try:
                    if json.loads(r["song"]).get("template") is True:
                        templates.append(template_summary(r))
                except Exception: pass
            return self.send_json(200, {"ok": True, "templates": templates})
        bm = re.match(r"^/api/projects/(p-[a-z0-9]+)/bake-instrument$", path)
        if bm: return self.bake_instrument(bm.group(1), method)
        sm = re.match(r"^/api/projects/(p-[a-z0-9]+)/save$", path)
        if sm: return self.save_project(sm.group(1), method)
        m = re.match(r"^/api/projects(?:/(p-[a-z0-9]+))?(?:/proposals(?:/(\d+)/(accept|reject))?)?$", path)
        if not m: return self.send_json(404, {"ok": False, "error": "not found"})
        pid, prop_id, action = m.group(1), m.group(2), m.group(3)
        who = self.who()
        with db() as c:
            if method == "GET" and not pid:
                if who != "agent" and not self.scope_ok("trackist:projects:read"):
                    return self.send_json(401 if not self.session() else 403,
                        {"ok": False, "error": "trackist:projects:read required"})
                rows = c.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
                return self.send_json(200, {"projects": [proj_dict(r, full=False) for r in rows]})
            if method == "POST" and not pid:
                g = self.write_gate("trackist:projects:write")
                if g: return self.send_json(*g)
                who = self.who()
                if not self.rate_ok("write:" + (who or self.client_address[0])):
                    return self.send_json(429, {"ok": False, "error": "rate limit"})
                if c.execute("SELECT COUNT(*) FROM projects").fetchone()[0] >= MAX_PROJECTS:
                    return self.send_json(429, {"ok": False, "error": "project cap"})
                data = self.body_json()
                warnings = []
                if data.get("from_template"):
                    # instantiate: copy the template song, clear
                    # the flag, record derived_from. the template
                    # itself is never edited by instantiation.
                    src_id = str(data["from_template"])
                    src = c.execute("SELECT * FROM projects WHERE id=?", (src_id,)).fetchone() \
                        if PID.match(src_id) else None
                    if not src: return self.send_json(404, {"ok": False, "error": "unknown template"})
                    song = json.loads(src["song"])
                    if song.get("template") is not True:
                        return self.send_json(400, {"ok": False, "error": "source project is not a template"})
                    song.pop("template", None)
                    song["derived_from"] = src_id
                    title = str(data.get("title") or src["title"])[:200]
                    song["title"] = title
                    warnings = process_song_bake_true(c, self.actor(), song)
                else:
                    song = data.get("song") or data.get("pattern") or {}
                    if not isinstance(song, dict): return self.send_json(400, {"ok": False, "error": "song object required"})
                    errs = pool_errors(song) + structure_errors(song)
                    if errs:
                        return self.send_json(400, {"ok": False,
                            "error": "; ".join(errs), "errors": errs})
                    title = str(data.get("title") or song.get("title") or "untitled")[:200]
                    warnings = process_song_bake_true(c, self.actor(), song) \
                        + template_warnings(song)
                pid = "p-" + secrets.token_hex(10)
                t = now()
                c.execute("INSERT INTO projects(id,title,song,version,created_by,created_at,updated_at,derived_from)"
                          " VALUES (?,?,?,?,?,?,?,?)",
                          (pid, title, json.dumps(song), 1, self.actor(), t, t, song.get("derived_from")))
                c.execute("INSERT INTO versions VALUES (?,?,?,?,?)",
                          (pid, 1, json.dumps(song), self.actor(), t))
                row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
                return self.send_json(201, {"ok": True, "project": proj_dict(row),
                                            "warnings": warnings})
            if not PID.match(pid or ""):
                return self.send_json(400, {"ok": False, "error": "bad project id"})
            row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
            if not row: return self.send_json(404, {"ok": False, "error": "unknown project"})
            if method == "GET" and not prop_id and "/proposals" not in path:
                return self.send_json(200, {"ok": True, "project": proj_dict(row)})
            if method == "GET" and "/proposals" in path:
                rows = c.execute("SELECT * FROM proposals WHERE project_id=? ORDER BY id DESC", (pid,)).fetchall()
                return self.send_json(200, {"proposals": [prop_dict(r) for r in rows]})
            if method == "POST" and "/proposals" in path and not action:
                g = self.write_gate("trackist:projects:write")
                if g: return self.send_json(*g)
                who = self.who()
                if not self.rate_ok("write:" + who):
                    return self.send_json(429, {"ok": False, "error": "rate limit"})
                pend = c.execute("SELECT COUNT(*) FROM proposals WHERE project_id=? AND status='pending'", (pid,)).fetchone()[0]
                if pend >= MAX_PENDING: return self.send_json(429, {"ok": False, "error": "pending proposal cap"})
                data = self.body_json()
                payload = data.get("payload") or data.get("pattern") or data.get("song")
                if not isinstance(payload, dict):
                    return self.send_json(400, {"ok": False, "error": "payload object required"})
                warnings = []
                if "patch" in payload:
                    try: payload, warnings = clean_patch(payload)
                    except ValueError as e:
                        return self.send_json(400, {"ok": False, "error": str(e)})
                # a write that touches instruments/instrumentPool
                # (or a full song) must not store a dangling pool
                # reference; unrelated patches are not blocked by
                # pre-existing state. checked pre-bake: bake:true
                # preserves pool ids.
                touches_pool = any(
                    k in (payload.get("patch") or payload)
                    for k in ("instruments", "instrumentPool"))
                touches_structure = any(
                    k in (payload.get("patch") or payload)
                    for k in ("tracks", "patterns")) or \
                    "patch" not in payload
                resulting = None
                try:
                    resulting, _ = apply_payload(json.loads(row["song"]), payload)
                except Exception: pass
                if isinstance(resulting, dict) and \
                        (touches_pool or touches_structure):
                    errs = (pool_errors(resulting) if touches_pool
                            else []) + \
                        (structure_errors(resulting)
                         if touches_structure else [])
                    if errs:
                        return self.send_json(400, {"ok": False,
                            "error": "; ".join(errs), "errors": errs})
                if "patch" in payload:
                    state = {"baked": 0}
                    warnings += process_bake_true(
                        c, self.actor(), payload["patch"].get("instruments"),
                        state=state)
                    warnings += process_bake_true(
                        c, self.actor(), payload["patch"].get("instrumentPool"),
                        label="pool instrument", state=state)
                elif isinstance(payload, dict):
                    warnings += process_song_bake_true(c, self.actor(), payload)
                if isinstance(resulting, dict):
                    warnings += template_warnings(resulting)
                base_version = data.get("base_version", row["version"])
                if isinstance(base_version, bool) or not isinstance(base_version, int) or base_version < 1:
                    return self.send_json(400, {"ok": False, "error": "base_version must be a positive integer"})
                cur = c.execute("INSERT INTO proposals(project_id,title,payload,rationale,author,created_at,base_version) VALUES (?,?,?,?,?,?,?)",
                    (pid, str(data.get("title") or "pattern proposal")[:200], json.dumps(payload),
                     str(data.get("rationale") or "")[:2000], self.actor(), now(), base_version))
                pr = c.execute("SELECT * FROM proposals WHERE id=?", (cur.lastrowid,)).fetchone()
                return self.send_json(201, {"ok": True, "proposal": prop_dict(pr),
                    "warnings": warnings,
                    "note": "pending oz accept; current grid untouched"})
            if method == "POST" and action:
                if who != "oz":
                    return self.send_json(403, {"ok": False, "error": "accept/reject is oz-session only"})
                if not self.scope_ok("trackist:proposals:accept"):
                    return self.send_json(403, {"ok": False, "error": "trackist:proposals:accept required"})
                if not self.csrf_ok():
                    return self.send_json(403, {"ok": False, "error": "csrf required"})
                pr = c.execute("SELECT * FROM proposals WHERE id=? AND project_id=?", (prop_id, pid)).fetchone()
                if not pr: return self.send_json(404, {"ok": False, "error": "unknown proposal"})
                if pr["status"] != "pending":
                    return self.send_json(409, {"ok": False, "error": "already " + pr["status"]})
                if action == "reject":
                    c.execute("UPDATE proposals SET status='rejected', decided_at=? WHERE id=?", (now(), prop_id))
                else:
                    try: data = self.body_json() if self._raw else {}
                    except Exception:
                        return self.send_json(400, {"ok": False, "error": "json body required"})
                    # stale-base guard: a proposal written against
                    # an older version never silently overwrites;
                    # oz confirms explicitly naming both versions.
                    base_version = pr["base_version"]
                    if base_version != row["version"] and data.get("confirm_stale") is not True:
                        return self.send_json(409, {"ok": False,
                            "error": "stale_base_version",
                            "base_version": base_version,
                            "current_version": row["version"]})
                    payload = json.loads(pr["payload"])
                    song, title = apply_payload(json.loads(row["song"]), payload)
                    v = row["version"] + 1
                    if title is not None:
                        c.execute("UPDATE projects SET song=?, title=?, version=?, updated_at=?, derived_from=? WHERE id=?",
                                  (json.dumps(song), title, v, now(), song.get("derived_from"), pid))
                    else:
                        c.execute("UPDATE projects SET song=?, version=?, updated_at=?, derived_from=? WHERE id=?",
                                  (json.dumps(song), v, now(), song.get("derived_from"), pid))
                    c.execute("INSERT INTO versions VALUES (?,?,?,?,?)",
                              (pid, v, json.dumps(song), "oz-accept:" + str(self.actor()) + ":" + pr["author"], now()))
                    c.execute("UPDATE proposals SET status='accepted', decided_at=? WHERE id=?", (now(), prop_id))
                pr = c.execute("SELECT * FROM proposals WHERE id=?", (prop_id,)).fetchone()
                row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
                return self.send_json(200, {"ok": True, "proposal": prop_dict(pr),
                    "project": proj_dict(row),
                    "warnings": template_warnings(json.loads(row["song"]))
                                if action == "accept" else []})
            return self.send_json(405, {"ok": False, "error": "method not allowed"})

INDEX = """<!doctype html><title>trackist projects</title>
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
<p><a style="color:#8cf" href=/login>log in</a> · <a style="color:#8cf" href=/healthz>healthz</a></p></body>"""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8141)
    ap.add_argument("--db", default="trackist-projects.db")
    ap.add_argument("--env", default="")
    ap.add_argument("--root", default="")
    a = ap.parse_args()
    load_env(a.env)
    CFG.update(root=a.root, db=a.db, channel=env("CHANNEL") or "dev",
               secure=bool(env("SECURE")), public_base=env("PUBLIC_BASE") or "",
               trackist_base=env("TRACKIST_BASE") or "https://trackist.casuconsulto.click")
    init_db()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), H)
    srv.daemon_threads = True; srv.request_queue_size = 128
    print("trackist-projects on", a.port, flush=True)
    srv.serve_forever()

if __name__ == "__main__": main()
