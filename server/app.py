#!/usr/bin/env python3
"""trackist-projects — server-side trackist projects, p-<id> links.

agent creates project from pattern json / proposes pattern versions;
oz accepts or rejects (session only, never agent token). accepted
grid is versioned, never overwritten in place. stdlib + sqlite.
spec: specs/trackist-project-backend.md
"""
import argparse, hashlib, hmac, html, json, os, re, secrets, sqlite3, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.parse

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
def auth_configured():
    return bool(os.environ.get("CASU_UI_PASSCODE_HASH") and env("SECRET") and env("AGENT_TOKEN"))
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
def session_cookie():
    exp = str(now() + 30 * 86400)
    sig = hmac.new(env("SECRET").encode(), exp.encode(), hashlib.sha256).hexdigest()
    return exp + "." + sig
def cookie_ok(val):
    try:
        exp, sig = val.split(".", 1)
        want = hmac.new(env("SECRET").encode(), exp.encode(), hashlib.sha256).hexdigest()
        return int(exp) > now() and hmac.compare_digest(sig, want)
    except Exception: return False
def cookie_header():
    # SameSite=Lax (tightened dec 23 canonical flip): the
    # frontend fetches same-origin on canonical + preview
    # hosts, so no cross-site cookie carriage is needed;
    # Secure added when served over https.
    same = "SameSite=Lax; Secure" if CFG.get("secure") else "SameSite=Lax"
    return (f"trackist_projects_session={session_cookie()}; Path=/; HttpOnly; "
            f"{same}; Max-Age=2592000")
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
    instruments = []
    for inst in song.get("instruments") or []:
        if isinstance(inst, dict):
            s = {"name": str(inst.get("name") or ""),
                 "kind": inst.get("kind") or "synth"}
            if inst.get("engine"): s["engine"] = inst["engine"]
            instruments.append(s)
        else: instruments.append({"name": str(inst), "kind": "synth"})
    tracks = [str(t.get("name") or "") if isinstance(t, dict) else str(t)
              for t in song.get("tracks") or []]
    lk = links(r["id"])
    return {"id": r["id"], "title": r["title"], "bpm": song.get("bpm"),
            "lpb": song.get("lpb"), "templateNotes": song.get("templateNotes"),
            "instruments": instruments, "tracks": tracks, "sections": sections,
            "editor_url": lk["editor_url"], "player_url": lk["player_url"]}
def prop_dict(r):
    try: base = r["base_version"]
    except (IndexError, KeyError): base = None
    return {"id": r["id"], "project_id": r["project_id"], "title": r["title"],
            "payload": json.loads(r["payload"]), "rationale": r["rationale"],
            "author": r["author"], "status": r["status"], "base_version": base,
            "created_at": r["created_at"], "decided_at": r["decided_at"]}
# proposal patch payloads: {patch:{instruments|tracks|patterns|
# sequence|meta}} replaces named sections wholesale on accept,
# merging into the then-current song. meta is the scalar header.
PATCH_SECTIONS = ("instruments", "tracks", "patterns", "sequence")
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
    def who(self):
        """'oz' session | 'agent' bearer | None"""
        if not auth_configured(): return None
        auth = self.headers.get("authorization", "")
        if auth.startswith("Bearer ") and hmac.compare_digest(auth[7:], env("AGENT_TOKEN") or "\0"):
            return "agent"
        for part in self.headers.get("cookie", "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "trackist_projects_session" and cookie_ok(v): return "oz"
        return None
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
            return self.send_json(200, {"ok": True, "service": "trackist-projects",
                "channel": CFG.get("channel", "dev"), "auth_configured": auth_configured()})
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
        if path == "/login" and method == "GET":
            return self.send_html(200, LOGIN)
        if path == "/login" and method == "POST":
            if not auth_configured(): return self.send_json(503, {"ok": False, "error": "auth unconfigured"})
            form = urllib.parse.parse_qs(self._raw.decode())
            given = hashlib.sha256((form.get("passcode", [""])[0]).encode()).hexdigest()
            if hmac.compare_digest(given, os.environ["CASU_UI_PASSCODE_HASH"]):
                self.send_response(303); self.send_header("location", "/")
                self.send_header("set-cookie", cookie_header())
                self.send_header("content-length", "0"); self.end_headers(); return
            return self.send_html(401, LOGIN.replace("<!--err-->", "<p>wrong passcode</p>"))
        if path == "/":
            return self.send_html(200, INDEX)
        if path == "/api/session" and method == "GET":
            return self.send_json(200, {"ok": True, "who": self.who()})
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
        m = re.match(r"^/api/projects(?:/(p-[a-z0-9]+))?(?:/proposals(?:/(\d+)/(accept|reject))?)?$", path)
        if not m: return self.send_json(404, {"ok": False, "error": "not found"})
        pid, prop_id, action = m.group(1), m.group(2), m.group(3)
        who = self.who()
        with db() as c:
            if method == "GET" and not pid:
                if not who: return self.send_json(401, {"ok": False, "error": "auth required"})
                rows = c.execute("SELECT * FROM projects ORDER BY updated_at DESC").fetchall()
                return self.send_json(200, {"projects": [proj_dict(r, full=False) for r in rows]})
            if method == "POST" and not pid:
                if not auth_configured(): return self.send_json(503, {"ok": False, "error": "auth unconfigured"})
                if not who: return self.send_json(401, {"ok": False, "error": "auth required"})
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
                else:
                    song = data.get("song") or data.get("pattern") or {}
                    if not isinstance(song, dict): return self.send_json(400, {"ok": False, "error": "song object required"})
                    title = str(data.get("title") or song.get("title") or "untitled")[:200]
                    warnings = template_warnings(song)
                pid = "p-" + secrets.token_hex(10)
                t = now()
                c.execute("INSERT INTO projects(id,title,song,version,created_by,created_at,updated_at,derived_from)"
                          " VALUES (?,?,?,?,?,?,?,?)",
                          (pid, title, json.dumps(song), 1, who, t, t, song.get("derived_from")))
                c.execute("INSERT INTO versions VALUES (?,?,?,?,?)",
                          (pid, 1, json.dumps(song), who, t))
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
                if not auth_configured(): return self.send_json(503, {"ok": False, "error": "auth unconfigured"})
                if not who: return self.send_json(401, {"ok": False, "error": "auth required"})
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
                try:
                    resulting, _ = apply_payload(json.loads(row["song"]), payload)
                    warnings += template_warnings(resulting)
                except Exception: pass
                base_version = data.get("base_version", row["version"])
                if isinstance(base_version, bool) or not isinstance(base_version, int) or base_version < 1:
                    return self.send_json(400, {"ok": False, "error": "base_version must be a positive integer"})
                cur = c.execute("INSERT INTO proposals(project_id,title,payload,rationale,author,created_at,base_version) VALUES (?,?,?,?,?,?,?)",
                    (pid, str(data.get("title") or "pattern proposal")[:200], json.dumps(payload),
                     str(data.get("rationale") or "")[:2000], who, now(), base_version))
                pr = c.execute("SELECT * FROM proposals WHERE id=?", (cur.lastrowid,)).fetchone()
                return self.send_json(201, {"ok": True, "proposal": prop_dict(pr),
                    "warnings": warnings,
                    "note": "pending oz accept; current grid untouched"})
            if method == "POST" and action:
                if who != "oz":
                    return self.send_json(403, {"ok": False, "error": "accept/reject is oz-session only"})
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
                              (pid, v, json.dumps(song), "oz-accept:" + pr["author"], now()))
                    c.execute("UPDATE proposals SET status='accepted', decided_at=? WHERE id=?", (now(), prop_id))
                pr = c.execute("SELECT * FROM proposals WHERE id=?", (prop_id,)).fetchone()
                row = c.execute("SELECT * FROM projects WHERE id=?", (pid,)).fetchone()
                return self.send_json(200, {"ok": True, "proposal": prop_dict(pr),
                    "project": proj_dict(row),
                    "warnings": template_warnings(json.loads(row["song"]))
                                if action == "accept" else []})
            return self.send_json(405, {"ok": False, "error": "method not allowed"})

LOGIN = """<!doctype html><title>trackist projects</title>
<meta name=viewport content="width=device-width,initial-scale=1">
<body style="font-family:system-ui;background:#111418;color:#eee;padding:2rem">
<h1>trackist projects</h1><!--err-->
<form method=post action=/login><label>passcode <input type=password name=passcode autocomplete=current-password></label>
<button>log in</button></form></body>"""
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
