import hashlib, json, os, sqlite3, subprocess, sys, tempfile, time, unittest
import urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 18143
SCHEMA_PORT = 18144
# stub instrument-schema.json (contracts shape) for preset resolution
SCHEMA = {"schema": "trackist-instrument-schema/1",
  "engines": {
    "subtractive": {"live": True, "params": [], "settings": {"osc1Type": ["saw", "square"]},
      "presets": [{"id": "test-acid", "name": "Test Acid",
                   "params": {"cutoff": 650, "resonance": 6.0},
                   "settings": {"osc1Type": "saw"}}]},
    "drum": {"live": True, "params": [], "settings": {"model": ["kick", "snare"]},
      "presets": [{"id": "test-kick", "name": "Test Kick",
                   "params": {"basePitch": 48}, "settings": {"model": "kick"}}]},
    "fm": {"live": False, "params": [], "settings": {}, "presets": []}},
  "meta": {"params": [], "mapping_types": ["kit", "layer", "split"]}}
class SchemaH(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = json.dumps(SCHEMA).encode()
        self.send_response(200); self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body))); self.end_headers()
        self.wfile.write(body)
def req(method, path, body=None, headers=None, port=PORT):
    r = urllib.request.Request(f"http://127.0.0.1:{port}"+path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"content-type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r) as resp:
            raw = resp.read()
            try: return resp.status, json.loads(raw), resp.headers
            except Exception: return resp.status, raw, resp.headers
    except urllib.error.HTTPError as e:
        raw = e.read()
        try: return e.code, json.loads(raw), e.headers
        except Exception: return e.code, raw, e.headers
AGENT = {"authorization": "Bearer tok"}
def oz_cookie(port=PORT):
    r = urllib.request.Request(f"http://127.0.0.1:{port}/login",
                               data=b"passcode=pw", method="POST")
    class NoRedir(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k): return None
    try: urllib.request.build_opener(NoRedir).open(r)
    except urllib.error.HTTPError as e:
        return {"cookie": e.headers["set-cookie"].split(";")[0]}
def start_server(port, db, extra_env=None):
    env = {**os.environ, "CASU_UI_PASSCODE_HASH": hashlib.sha256(b"pw").hexdigest(),
           "TRACKIST_PROJECTS_SECRET": "s", "TRACKIST_PROJECTS_AGENT_TOKEN": "tok",
           "TRACKIST_SCHEMA_URL": f"http://127.0.0.1:{SCHEMA_PORT}/instrument-schema.json",
           **(extra_env or {})}
    p = subprocess.Popen([sys.executable, ROOT+"/server/app.py", "--port", str(port),
                          "--db", db], env=env, stdout=subprocess.DEVNULL)
    for _ in range(50):
        try:
            if req("GET", "/healthz", port=port)[0] == 200: break
        except Exception: time.sleep(0.1)
    return p
SONG = {"schema": "trackist-project-song/1", "title": "acid test", "bpm": 132, "lpb": 4,
  "tracks": [{"name": "drums", "volume": 0.9, "panning": 0.5, "defaultInstrument": 0},
             {"name": "bass", "volume": 0.8, "panning": 0.5, "defaultInstrument": 1}],
  "instruments": [{"name": "kit", "kind": "synth", "engine": "drum",
                   "params": {}, "settings": {"model": "kick"}},
                  {"name": "bass", "kind": "synth", "engine": "subtractive",
                   "params": {"cutoff": 650}, "settings": {"osc1Type": "saw"}}],
  "patterns": [{"name": "intro", "length": 16,
                "lines": {"0": {"notes": [{"note": "C-4", "instrument": 0, "track": 0}]}}},
               {"name": "verse", "length": 16, "lines": {}}],
  "sequence": [{"pattern": 0}, {"pattern": 1}]}
class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.schema_srv = ThreadingHTTPServer(("127.0.0.1", SCHEMA_PORT), SchemaH)
        threading.Thread(target=cls.schema_srv.serve_forever, daemon=True).start()
        cls.p = start_server(PORT, cls.tmp+"/t.db")
        cls.oz = oz_cookie()
    @classmethod
    def tearDownClass(cls):
        cls.p.terminate(); cls.schema_srv.shutdown()
    def create(self, song=None, title="acid test"):
        s, b, _ = req("POST", "/api/projects",
                      {"title": title, "song": song if song is not None else SONG}, AGENT)
        self.assertEqual(s, 201, b)
        return b
    def propose(self, pid, payload, **kw):
        return req("POST", f"/api/projects/{pid}/proposals",
                   {"title": "p", "payload": payload, **kw}, AGENT)
    def accept(self, pid, prop, body=None):
        return req("POST", f"/api/projects/{pid}/proposals/{prop}/accept",
                   body if body is not None else {}, self.oz)
    # --- phase 1: patch proposals + base_version ---
    def test_patch_merge_instruments(self):
        pid = self.create()["project"]["id"]
        new_inst = [{"name": "only", "kind": "synth", "engine": "fm",
                     "params": {"ratio": 2.0}, "settings": {}}]
        s, b, _ = self.propose(pid, {"patch": {"instruments": new_inst}})
        self.assertEqual(s, 201, b)
        self.assertEqual(b["proposal"]["base_version"], 1)
        self.assertEqual(b["warnings"], [])
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200, b)
        song = b["project"]["song"]
        self.assertEqual(b["project"]["version"], 2)
        self.assertEqual(song["instruments"], new_inst)
        self.assertEqual(song["tracks"], SONG["tracks"])      # untouched sections
        self.assertEqual(song["patterns"], SONG["patterns"])
        self.assertEqual(song["sequence"], SONG["sequence"])
        self.assertEqual(song["bpm"], 132)
    def test_patch_meta_and_validation(self):
        pid = self.create()["project"]["id"]
        s, b, _ = self.propose(pid, {"patch": {"meta": {"title": "renamed", "bpm": 140,
                                                        "bogus": 1}}})
        self.assertEqual(s, 201, b)
        self.assertEqual([w["code"] for w in b["warnings"]], ["unknown-field"])
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200, b)
        self.assertEqual(b["project"]["title"], "renamed")
        self.assertEqual(b["project"]["song"]["title"], "renamed")
        self.assertEqual(b["project"]["song"]["bpm"], 140)
        self.assertNotIn("bogus", b["project"]["song"])
        s, b, _ = self.propose(pid, {"patch": {"nope": []}})
        self.assertEqual(s, 400); self.assertIn("nope", b["error"])
        s, b, _ = self.propose(pid, {"patch": {"tracks": "notalist"}})
        self.assertEqual(s, 400)
        s, b, _ = self.propose(pid, {"patch": {}})
        self.assertEqual(s, 400)
    def test_stale_base_guard(self):
        pid = self.create()["project"]["id"]
        s, a, _ = self.propose(pid, {"patch": {"meta": {"bpm": 100}}})
        s, b, _ = self.propose(pid, {"patch": {"meta": {"bpm": 200}}})
        pa, pb = a["proposal"]["id"], b["proposal"]["id"]
        s, b, _ = self.accept(pid, pa)
        self.assertEqual(s, 200); self.assertEqual(b["project"]["version"], 2)
        s, b, _ = self.accept(pid, pb)   # written against v1, current v2
        self.assertEqual(s, 409, b)
        self.assertEqual(b["error"], "stale_base_version")
        self.assertEqual(b["base_version"], 1)
        self.assertEqual(b["current_version"], 2)
        s, b, _ = req("GET", f"/api/projects/{pid}")
        self.assertEqual(b["project"]["song"]["bpm"], 100)  # untouched
        s, b, _ = self.accept(pid, pb, {"confirm_stale": True})
        self.assertEqual(s, 200, b)
        self.assertEqual(b["project"]["version"], 3)
        self.assertEqual(b["project"]["song"]["bpm"], 200)
    def test_explicit_base_version_and_full_song(self):
        pid = self.create()["project"]["id"]
        s, b, _ = self.propose(pid, {**SONG, "bpm": 99}, base_version=1)
        self.assertEqual(s, 201, b)
        self.assertEqual(b["proposal"]["base_version"], 1)
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200)
        self.assertEqual(b["project"]["song"]["bpm"], 99)
        s, b, _ = self.propose(pid, {"patch": {"meta": {"bpm": 1}}}, base_version="x")
        self.assertEqual(s, 400)
class Migration(unittest.TestCase):
    def test_legacy_db_backfills(self):
        tmp = tempfile.mkdtemp(); dbp = tmp+"/legacy.db"
        c = sqlite3.connect(dbp)
        c.executescript("""
        CREATE TABLE projects(id TEXT PRIMARY KEY, title TEXT NOT NULL, song TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1, created_by TEXT DEFAULT '',
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE versions(project_id TEXT NOT NULL, version INTEGER NOT NULL,
          song TEXT NOT NULL, author TEXT DEFAULT '', created_at INTEGER NOT NULL,
          PRIMARY KEY(project_id, version));
        CREATE TABLE proposals(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL,
          title TEXT NOT NULL, payload TEXT NOT NULL, rationale TEXT DEFAULT '',
          author TEXT DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL, decided_at INTEGER);""")
        pid = "p-0123456789abcdef"
        c.execute("INSERT INTO projects VALUES (?,?,?,?,?,?,?)",
                  (pid, "old", json.dumps(SONG), 3, "agent", 1, 1))
        c.execute("INSERT INTO proposals(project_id,title,payload,author,status,created_at)"
                  " VALUES (?,?,?,?,?,?)",
                  (pid, "old prop", json.dumps({"pattern_index": 0,
                   "pattern": {"name": "intro", "lines": {}}}), "agent", "pending", 1))
        c.commit(); c.close()
        p = start_server(18145, dbp)
        try:
            s, b, _ = req("GET", f"/api/projects/{pid}/proposals", port=18145)
            self.assertEqual(s, 200, b)
            self.assertEqual(b["proposals"][0]["base_version"], 3)  # backfilled
            oz = oz_cookie(18145)
            s, b, _ = req("POST", f"/api/projects/{pid}/proposals/1/accept", {}, oz, port=18145)
            self.assertEqual(s, 200, b)  # no surprise stale 409 for legacy rows
            self.assertEqual(b["project"]["version"], 4)
        finally:
            p.terminate()
if __name__ == "__main__": unittest.main()
