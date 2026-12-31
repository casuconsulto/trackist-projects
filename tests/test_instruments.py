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
def req(method, path, body=None, headers=None, port=None):
    port = PORT if port is None else port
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
def seed_session(tmp):
    """seeded unified-auth property session (real oidc flow is
    covered in test_oidc_auth.py); returns auth headers."""
    import hashlib as _h, json as _j, time as _t
    rec = {"principal_id": "principal-test-1", "username": "oz",
           "scopes": ["openid", "profile", "trackist:projects:read",
                      "trackist:projects:write",
                      "trackist:proposals:accept"],
           "csrf": "test-csrf", "created_at": int(_t.time()),
           "expires_at": int(_t.time()) + 86400,
           "introspected_at": int(_t.time())}
    with open(tmp + "/oidc-sessions.json", "w") as f:
        _j.dump({_h.sha256(b"test-session-token").hexdigest(): rec}, f)
    return {"cookie": "__Host-trackist_session=test-session-token",
            "x-csrf-token": "test-csrf"}

def oz_cookie(port=None):
    # seeded unified-auth session; start_server seeds the file
    # beside each db (real oidc flow: test_oidc_auth.py).
    return {"cookie": "__Host-trackist_session=test-session-token",
            "x-csrf-token": "test-csrf"}
def start_server(port, db, extra_env=None):
    seed_session(os.path.dirname(os.path.abspath(db)))
    env = {**os.environ, "AUTH_CLIENT_TRACKIST_SECRET": "test-client-secret",
           "TRACKIST_PROJECTS_AGENT_TOKEN": "tok",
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
        try:
            cls.schema_srv = ThreadingHTTPServer(("127.0.0.1", SCHEMA_PORT), SchemaH)
            threading.Thread(target=cls.schema_srv.serve_forever, daemon=True).start()
        except OSError:
            cls.schema_srv = None
        cls.p = start_server(PORT, cls.tmp+"/t.db")
        cls.oz = oz_cookie()
    @classmethod
    def tearDownClass(cls):
        cls.p.terminate()
        if cls.schema_srv:
            cls.schema_srv.shutdown(); cls.schema_srv.server_close()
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
    # --- templates ---
    def template_song(self, notes=False):
        song = json.loads(json.dumps(SONG))
        song["template"] = True
        song["templateNotes"] = "acid skeleton, a minor"
        if not notes:
            song["patterns"] = [{"name": "intro", "length": 16, "lines": {}},
                                {"name": "verse", "length": 16, "lines": {}}]
        return song
    def test_template_warnings_on_create(self):
        b = self.create(self.template_song(), "acid template")
        self.assertEqual(b["warnings"], [])  # template, no notes: clean
        self.assertIsNone(b["project"]["derived_from"])
        b = self.create(self.template_song(notes=True), "demo template")
        self.assertEqual([w["code"] for w in b["warnings"]], ["template-has-notes"])
        empty = json.loads(json.dumps(SONG)); empty["patterns"] = [{"name": "x", "lines": {}}]
        b = self.create(empty, "empty")
        self.assertEqual([w["code"] for w in b["warnings"]], ["empty-song"])
        b = self.create(SONG, "with notes")
        self.assertEqual(b["warnings"], [])
        for w in b["warnings"]:
            self.assertIn("code", w); self.assertIn("message", w)
    def test_instantiate_template(self):
        tpl = self.create(self.template_song(), "acid template")["project"]
        s, b, _ = req("POST", "/api/projects", {"from_template": tpl["id"]}, AGENT)
        self.assertEqual(s, 201, b)
        proj = b["project"]
        self.assertEqual(proj["derived_from"], tpl["id"])
        self.assertEqual(proj["song"]["derived_from"], tpl["id"])
        self.assertNotIn("template", proj["song"])
        self.assertEqual(proj["title"], "acid template")  # defaults to template title
        self.assertEqual(proj["song"]["instruments"], SONG["instruments"])
        self.assertEqual(b["warnings"], [])  # empty is the point of instantiate
        s, b, _ = req("POST", "/api/projects",
                      {"from_template": tpl["id"], "title": "my acid"}, AGENT)
        self.assertEqual(s, 201)
        self.assertEqual(b["project"]["title"], "my acid")
        self.assertEqual(b["project"]["song"]["title"], "my acid")
        # template itself untouched
        s, b, _ = req("GET", f"/api/projects/{tpl['id']}")
        self.assertEqual(b["project"]["version"], 1)
        self.assertIs(b["project"]["song"]["template"], True)
        # errors
        s, b, _ = req("POST", "/api/projects", {"from_template": "p-0123456789abcdef"}, AGENT)
        self.assertEqual(s, 404)
        s, b, _ = req("POST", "/api/projects", {"from_template": "bogus"}, AGENT)
        self.assertEqual(s, 404)
        plain = self.create(SONG, "not a template")["project"]["id"]
        s, b, _ = req("POST", "/api/projects", {"from_template": plain}, AGENT)
        self.assertEqual(s, 400)
        s, b, _ = req("POST", "/api/projects", {"from_template": tpl["id"]})
        self.assertEqual(s, 401)
    def test_templates_list(self):
        tpl = self.create(self.template_song(), "listed template")["project"]
        s, b, _ = req("GET", "/api/templates")  # public read
        self.assertEqual(s, 200, b)
        mine = [t for t in b["templates"] if t["id"] == tpl["id"]]
        self.assertEqual(len(mine), 1)
        t = mine[0]
        self.assertEqual(t["title"], "listed template")
        self.assertEqual(t["bpm"], 132); self.assertEqual(t["lpb"], 4)
        self.assertEqual(t["templateNotes"], "acid skeleton, a minor")
        self.assertEqual(t["instruments"],
                         [{"name": "kit", "kind": "synth", "engine": "drum"},
                          {"name": "bass", "kind": "synth", "engine": "subtractive"}])
        self.assertEqual(t["tracks"], ["drums", "bass"])
        self.assertEqual(t["sections"], ["intro", "verse"])
        self.assertIn("/"+tpl["id"], t["editor_url"])
        self.assertIn("/player/"+tpl["id"], t["player_url"])
        plain = self.create(SONG, "unlisted")["project"]["id"]
        s, b, _ = req("GET", "/api/templates")
        self.assertNotIn(plain, [t["id"] for t in b["templates"]])
    # --- bake-instrument + assets ---
    def bake(self, pid, body, headers=AGENT):
        return req("POST", f"/api/projects/{pid}/bake-instrument", body, headers)
    def test_bake_preset_agent_proposal_then_accept(self):
        pid = self.create()["project"]["id"]
        s, b, _ = self.bake(pid, {"preset": "test-acid"})
        self.assertEqual(s, 201, b)
        entry, asset = b["instrument"], b["asset"]
        self.assertEqual(entry["kind"], "sample")
        self.assertEqual(entry["name"], "Test Acid")
        self.assertRegex(entry["asset"], r"^sha256:[0-9a-f]{64}$")
        self.assertEqual(entry["asset"], asset["asset"])
        self.assertEqual(entry["baked_from"]["engine"], "subtractive")
        self.assertEqual(entry["baked_from"]["preset"], "test-acid")
        self.assertEqual(entry["baked_from"]["params"]["cutoff"], 650)
        self.assertEqual(entry["baked_from"]["settings"]["osc1Type"], "saw")
        self.assertEqual(b["warnings"], [])
        self.assertEqual(b["proposal"]["base_version"], 1)
        # agent bake does not touch the accepted song
        s, b2, _ = req("GET", f"/api/projects/{pid}")
        self.assertEqual(len(b2["project"]["song"]["instruments"]), 2)
        self.assertEqual(b2["project"]["version"], 1)
        # asset readable by hash before accept, immutable
        s, raw, h = req("GET", asset["url"])
        self.assertEqual(s, 200)
        self.assertEqual(h.get_content_type(), "audio/wav")
        self.assertIn("immutable", h.get("cache-control"))
        self.assertTrue(raw.startswith(b"RIFF"))
        self.assertEqual(hashlib.sha256(raw).hexdigest(), asset["sha256"])
        self.assertEqual(len(raw), asset["bytes"])
        # oz accepts -> sample entry appended
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200, b)
        inst = b["project"]["song"]["instruments"]
        self.assertEqual(len(inst), 3)
        self.assertEqual(inst[2]["kind"], "sample")
    def test_bake_existing_oz_direct_and_dedupe(self):
        pid = self.create()["project"]["id"]
        s, b, _ = self.bake(pid, {"instrument_index": 1}, self.oz)
        self.assertEqual(s, 200, b)  # oz: direct new version
        self.assertEqual(b["project"]["version"], 2)
        entry = b["project"]["song"]["instruments"][1]
        self.assertEqual(entry["kind"], "sample")
        self.assertEqual(entry["name"], "bass")
        self.assertEqual(entry["baked_from"]["engine"], "subtractive")
        self.assertEqual(entry["baked_from"]["params"], {"cutoff": 650})
        first_sha = b["asset"]["sha256"]
        # identical params -> existing asset, no re-render
        pid2 = self.create()["project"]["id"]
        s, b, _ = self.bake(pid2, {"engine": "subtractive",
                                   "params": {"cutoff": 650},
                                   "settings": {"osc1Type": "saw"}})
        self.assertEqual(s, 201, b)
        self.assertEqual(b["asset"]["sha256"], first_sha)
        self.assertTrue(b["asset"]["existed"])
        # noisy engine dedupes by render spec too
        s, b1, _ = self.bake(pid2, {"preset": "test-kick"})
        s, b2, _ = self.bake(pid2, {"preset": "test-kick"})
        self.assertEqual(b1["asset"]["sha256"], b2["asset"]["sha256"])
        self.assertTrue(b2["asset"]["existed"])
        s, b, _ = req("GET", "/healthz")
        self.assertGreaterEqual(b["assets"]["count"], 2)
        self.assertGreater(b["assets"]["bytes"], 0)
        self.assertTrue(b["node"])
    def test_bake_replace_and_note_duration(self):
        pid = self.create()["project"]["id"]
        s, b, _ = self.bake(pid, {"engine": "fm", "params": {"ratio": 3.5},
                                  "name": "bell", "replace_index": 0,
                                  "note": "C-3", "duration": 1.0}, self.oz)
        self.assertEqual(s, 200, b)
        inst = b["project"]["song"]["instruments"]
        self.assertEqual(len(inst), 2)
        self.assertEqual(inst[0]["name"], "bell")
        self.assertEqual(inst[0]["baseNote"], 36)
        self.assertEqual(inst[0]["baked_from"]["note"], 36)
    def test_bake_errors(self):
        pid = self.create()["project"]["id"]
        for body, code in [({"preset": "nope"}, 400),
                           ({"engine": "nope"}, 400),
                           ({"instrument_index": 99}, 400),
                           ({"replace_index": 99, "engine": "fm"}, 400),
                           ({"engine": "fm", "duration": 11}, 400),
                           ({"engine": "fm", "duration": 0}, 400),
                           ({"engine": "fm", "note": "H-9"}, 400),
                           ({}, 400)]:
            s, b, _ = self.bake(pid, body)
            self.assertEqual(s, code, (body, b))
            self.assertIn("error", b)
        s, b, _ = self.bake(pid, {"preset": "test-kick"}, headers={})
        self.assertEqual(s, 401)
        s, b, _ = self.bake("p-0123456789abcdef", {"preset": "test-kick"})
        self.assertEqual(s, 404)
        # meta/sample instruments cannot bake
        song = json.loads(json.dumps(SONG))
        song["instruments"].append({"name": "kitmeta", "kind": "meta",
                                    "children": [0], "mapping": {"type": "kit", "pads": []}})
        pid2 = self.create(song)["project"]["id"]
        s, b, _ = self.bake(pid2, {"instrument_index": 2}, self.oz)
        self.assertEqual(s, 400); self.assertIn("meta", b["error"])
    def test_bake_true_on_create_and_propose(self):
        song = json.loads(json.dumps(SONG))
        song["instruments"][1] = {"name": "bass", "kind": "synth", "engine": "fm",
                                  "params": {"ratio": 1.0}, "settings": {}, "bake": True}
        b = self.create(song, "bake true")
        entry = b["project"]["song"]["instruments"][1]
        self.assertEqual(entry["kind"], "sample")
        self.assertNotIn("bake", entry)
        self.assertEqual([w for w in b["warnings"] if w["code"] == "bake-failed"], [])
        s, raw, _ = req("GET", "/api/assets/" + entry["asset"].split(":")[1])
        self.assertEqual(s, 200); self.assertTrue(raw.startswith(b"RIFF"))
        # propose patch with bake:true renders before storing
        pid = b["project"]["id"]
        s, b, _ = self.propose(pid, {"patch": {"instruments": [
            {"name": "kick", "kind": "synth", "preset": "test-kick", "bake": True}]}})
        self.assertEqual(s, 201, b)
        stored = b["proposal"]["payload"]["patch"]["instruments"][0]
        self.assertEqual(stored["kind"], "sample")
        self.assertEqual(stored["baked_from"]["preset"], "test-kick")
    def test_bake_true_failure_keeps_synth(self):
        song = json.loads(json.dumps(SONG))
        song["instruments"][0] = {"name": "mystery", "kind": "synth", "engine": "bogus",
                                  "params": {}, "settings": {}, "bake": True}
        song["instruments"][1] = {"name": "ghost", "kind": "synth",
                                  "preset": "no-such-preset", "bake": True}
        b = self.create(song, "bake fails")
        inst = b["project"]["song"]["instruments"]
        self.assertEqual(inst[0]["kind"], "synth")
        self.assertEqual(inst[0]["engine"], "bogus")
        self.assertNotIn("bake", inst[0])
        self.assertEqual(inst[1]["kind"], "synth")
        codes = [w["code"] for w in b["warnings"]]
        self.assertEqual(codes.count("bake-failed"), 2)
        msgs = " ".join(w["message"] for w in b["warnings"])
        self.assertIn("mystery", msgs); self.assertIn("no-such-preset", msgs)
    def test_asset_read_404(self):
        s, b, _ = req("GET", "/api/assets/" + "0" * 64)
        self.assertEqual(s, 404)
        s, b, _ = req("GET", "/api/assets/not-a-hash")
        self.assertEqual(s, 404)
        s, b, _ = req("POST", "/api/assets", {"x": 1}, AGENT)  # no upload route (phase 2)
        self.assertEqual(s, 404)

class PoolT(unittest.TestCase):
    """pool tests on their own server/port: the write rate limit
    is per-process and the main class already runs near it."""
    @classmethod
    def setUpClass(cls):
        global PORT
        PORT = 18146
        cls.tmp = tempfile.mkdtemp()
        try:
            cls.schema_srv = ThreadingHTTPServer(("127.0.0.1", SCHEMA_PORT), SchemaH)
            threading.Thread(target=cls.schema_srv.serve_forever, daemon=True).start()
        except OSError:
            cls.schema_srv = None  # main class schema server still up
        cls.p = start_server(PORT, cls.tmp+"/pool.db")
        cls.oz = oz_cookie()
    @classmethod
    def tearDownClass(cls):
        global PORT
        cls.p.terminate()
        if cls.schema_srv:
            cls.schema_srv.shutdown(); cls.schema_srv.server_close()
        PORT = 18143
    def create(self, song=None, title="pool test"):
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
    def bake(self, pid, body, headers=AGENT):
        return req("POST", f"/api/projects/{pid}/bake-instrument", body, headers)
    # --- sub-instruments: the pool ---
    def pool_song(self, template=False):
        song = {"schema": "trackist-project-song/1", "title": "pool test",
          "bpm": 132, "lpb": 4,
          "tracks": [{"name": "drums", "defaultInstrument": 0},
                     {"name": "bass", "defaultInstrument": 1}],
          "instruments": [
            {"name": "acid kit", "kind": "meta", "children": ["kick", "snare"],
             "mapping": {"type": "kit", "pads": [
                 {"note": "C-4", "child": "kick"},
                 {"note": "D-4", "child": "snare"}]}},
            {"name": "phonk kit", "kind": "meta", "children": ["snare"],
             "mapping": {"type": "kit", "pads": [
                 {"note": "C-4", "child": "snare"}]}},
            {"name": "bass", "kind": "synth", "engine": "subtractive",
             "params": {"cutoff": 650}, "settings": {"osc1Type": "saw"}}],
          "instrumentPool": [
            {"id": "kick", "name": "kick", "kind": "synth", "engine": "drum",
             "params": {"basePitch": 48}, "settings": {"model": "kick"}},
            {"id": "snare", "name": "snare", "kind": "synth", "engine": "drum",
             "params": {}, "settings": {"model": "snare"}}],
          "patterns": [{"name": "intro", "length": 16,
                        "lines": {"0": {"notes": [
                            {"note": "C-4", "instrument": 0, "track": 0}]}}}],
          "sequence": [{"pattern": 0}]}
        if template:
            song["template"] = True
            song["templateNotes"] = "pool kit skeleton"
            song["patterns"] = [{"name": "intro", "length": 16, "lines": {}}]
        return song
    def test_pool_form_create_and_template_summary(self):
        b = self.create(self.pool_song(), "pool song")
        self.assertEqual(b["warnings"], [])
        self.assertEqual([e["id"] for e in b["project"]["song"]["instrumentPool"]],
                         ["kick", "snare"])
        tpl = self.create(self.pool_song(template=True), "pool template")
        self.assertEqual(tpl["warnings"], [])  # no false template warnings
        s, b, _ = req("GET", "/api/templates")
        mine = [t for t in b["templates"] if t["id"] == tpl["project"]["id"]]
        self.assertEqual(len(mine), 1)
        t = mine[0]
        self.assertEqual([i["name"] for i in t["instruments"]],
                         ["acid kit", "phonk kit", "bass"])
        self.assertEqual(t["instrumentPool"],
                         [{"name": "kick", "kind": "synth", "engine": "drum",
                           "id": "kick"},
                          {"name": "snare", "kind": "synth", "engine": "drum",
                           "id": "snare"}])
        # instantiate keeps the pool
        s, b, _ = req("POST", "/api/projects",
                      {"from_template": tpl["project"]["id"]}, AGENT)
        self.assertEqual(s, 201, b)
        self.assertEqual(len(b["project"]["song"]["instrumentPool"]), 2)
    def test_patch_instrument_pool_merge_on_accept(self):
        pid = self.create(self.pool_song())["project"]["id"]
        new_pool = [{"id": "kick", "name": "kick", "kind": "synth",
                     "engine": "drum", "params": {"basePitch": 40},
                     "settings": {"model": "kick"}},
                    {"id": "snare", "name": "snare", "kind": "synth",
                     "engine": "drum", "params": {},
                     "settings": {"model": "snare"}},
                    {"id": "hat", "name": "hat", "kind": "synth",
                     "engine": "drum", "params": {},
                     "settings": {"model": "hihat-closed"}}]
        s, b, _ = self.propose(pid, {"patch": {"instrumentPool": new_pool}})
        self.assertEqual(s, 201, b)
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200, b)
        song = b["project"]["song"]
        self.assertEqual(song["instrumentPool"], new_pool)
        self.assertEqual(song["instruments"], self.pool_song()["instruments"])
        self.assertEqual(song["patterns"], self.pool_song()["patterns"])
        s, b, _ = self.propose(pid, {"patch": {"instrumentPool": "nope"}})
        self.assertEqual(s, 400); self.assertIn("instrumentPool", b["error"])
    def test_pool_dangling_and_id_errors_rejected_named(self):
        song = self.pool_song()
        song["instruments"][0]["mapping"]["pads"][0]["child"] = "ghost"
        s, b, _ = req("POST", "/api/projects",
                      {"title": "dangling", "song": song}, AGENT)
        self.assertEqual(s, 400, b)
        self.assertIn("dangling pool reference: ghost", b["error"])
        song = self.pool_song()
        del song["instrumentPool"][0]["id"]
        s, b, _ = req("POST", "/api/projects",
                      {"title": "no id", "song": song}, AGENT)
        self.assertEqual(s, 400); self.assertIn("stable string id", b["error"])
        song = self.pool_song()
        song["instrumentPool"][1]["id"] = "kick"
        s, b, _ = req("POST", "/api/projects",
                      {"title": "dup", "song": song}, AGENT)
        self.assertEqual(s, 400)
        self.assertIn("duplicate pool instrument id: kick", b["error"])
        # proposal patch that would dangle is rejected too
        pid = self.create(self.pool_song())["project"]["id"]
        s, b, _ = self.propose(pid, {"patch": {"instrumentPool": [
            {"id": "kick", "name": "kick", "kind": "synth", "engine": "drum",
             "params": {}, "settings": {"model": "kick"}}]}})
        self.assertEqual(s, 400, b)
        self.assertIn("dangling pool reference: snare", b["error"])
    def test_bake_pool_id_agent_proposal_then_accept(self):
        pid = self.create(self.pool_song())["project"]["id"]
        s, b, _ = self.bake(pid, {"pool_id": "kick"})
        self.assertEqual(s, 201, b)
        self.assertEqual(b["pool_id"], "kick")
        entry = b["instrument"]
        self.assertEqual(entry["kind"], "sample")
        self.assertEqual(entry["id"], "kick")  # id rides into the sample
        self.assertEqual(entry["name"], "kick")
        payload = b["proposal"]["payload"]
        self.assertEqual(list(payload["patch"]), ["instrumentPool"])
        stored = payload["patch"]["instrumentPool"]
        self.assertEqual(stored[0]["kind"], "sample")
        self.assertEqual(stored[0]["id"], "kick")
        self.assertEqual(stored[1]["kind"], "synth")  # snare untouched
        # accepted song untouched until oz accepts
        s, b2, _ = req("GET", f"/api/projects/{pid}")
        self.assertEqual(b2["project"]["song"]["instrumentPool"][0]["kind"],
                         "synth")
        s, b, _ = self.accept(pid, b["proposal"]["id"])
        self.assertEqual(s, 200, b)
        song = b["project"]["song"]
        self.assertEqual(song["instrumentPool"][0]["kind"], "sample")
        self.assertEqual(song["instrumentPool"][0]["id"], "kick")
        self.assertEqual(song["instruments"], self.pool_song()["instruments"])
    def test_bake_pool_id_oz_direct_and_errors(self):
        pid = self.create(self.pool_song())["project"]["id"]
        s, b, _ = self.bake(pid, {"pool_id": "snare"}, self.oz)
        self.assertEqual(s, 200, b)
        self.assertEqual(b["project"]["version"], 2)
        pool = b["project"]["song"]["instrumentPool"]
        self.assertEqual(pool[1]["kind"], "sample")
        self.assertEqual(pool[1]["id"], "snare")
        for body in ({"pool_id": "ghost"},
                     {"pool_id": 3},
                     {"pool_id": "kick", "instrument_index": 0},
                     {"pool_id": "kick", "replace_index": 0},
                     {"pad_note": "C-4"}):
            s, b, _ = self.bake(pid, body)
            self.assertEqual(s, 400, (body, b))
            self.assertIn("error", b)
        s, b, _ = self.bake(pid, {"pool_id": "ghost"})
        self.assertIn("unknown pool instrument id: ghost", b["error"])
    def test_bake_meta_pad_pool_child(self):
        pid = self.create(self.pool_song())["project"]["id"]
        s, b, _ = self.bake(pid, {"instrument_index": 0, "pad_note": "D-4"})
        self.assertEqual(s, 201, b)
        self.assertEqual(b["pool_id"], "snare")
        self.assertEqual(b["pad_note"], "D-4")
        self.assertEqual(b["instrument"]["id"], "snare")
        stored = b["proposal"]["payload"]["patch"]["instrumentPool"]
        self.assertEqual(stored[1]["kind"], "sample")
        self.assertEqual(stored[0]["kind"], "synth")
        # note names normalize: c#4-style spellings of the same pad
        s, b, _ = self.bake(pid, {"instrument_index": 1, "pad_note": "C-4"},
                            self.oz)
        self.assertEqual(s, 200, b)
        self.assertEqual(b["project"]["song"]["instrumentPool"][1]["kind"],
                         "sample")
        for body, frag in (({"instrument_index": 0, "pad_note": "E-4"},
                            "no pad for note E-4"),
                           ({"instrument_index": 2, "pad_note": "C-4"},
                            "needs a meta"),
                           ({"instrument_index": 0, "pad_note": "H-9"},
                            "bad note")):
            s, b, _ = self.bake(pid, body)
            self.assertEqual(s, 400, (body, b))
            self.assertIn(frag, b["error"])
    def test_bake_meta_pad_legacy_child_index(self):
        song = json.loads(json.dumps(SONG))
        song["instruments"].append(
            {"name": "kitmeta", "kind": "meta", "children": [0],
             "mapping": {"type": "kit",
                         "pads": [{"note": "C-4", "child": 0}]}})
        pid = self.create(song)["project"]["id"]
        s, b, _ = self.bake(pid, {"instrument_index": 2, "pad_note": "C-4"})
        self.assertEqual(s, 201, b)
        self.assertNotIn("pool_id", b)
        stored = b["proposal"]["payload"]["patch"]["instruments"]
        self.assertEqual(stored[0]["kind"], "sample")
        self.assertEqual(stored[2]["kind"], "meta")
    def test_bake_true_in_pool_create_and_patch(self):
        song = self.pool_song()
        song["instrumentPool"][0]["bake"] = True
        b = self.create(song, "pool bake true")
        entry = b["project"]["song"]["instrumentPool"][0]
        self.assertEqual(entry["kind"], "sample")
        self.assertEqual(entry["id"], "kick")
        self.assertNotIn("bake", entry)
        self.assertEqual([w for w in b["warnings"]
                          if w["code"] == "bake-failed"], [])
        pid = b["project"]["id"]
        pool = self.pool_song()["instrumentPool"]
        pool[1] = {"id": "snare", "name": "snare", "kind": "synth",
                   "preset": "test-kick", "bake": True}
        s, b, _ = self.propose(pid, {"patch": {"instrumentPool": pool}})
        self.assertEqual(s, 201, b)
        stored = b["proposal"]["payload"]["patch"]["instrumentPool"][1]
        self.assertEqual(stored["kind"], "sample")
        self.assertEqual(stored["id"], "snare")
        # failed pool bake keeps the synth entry + named warning
        song = self.pool_song()
        song["instrumentPool"][0] = {"id": "kick", "name": "kick",
            "kind": "synth", "engine": "bogus", "params": {},
            "settings": {}, "bake": True}
        b = self.create(song, "pool bake fails")
        entry = b["project"]["song"]["instrumentPool"][0]
        self.assertEqual(entry["kind"], "synth")
        self.assertEqual(entry["id"], "kick")
        msgs = [w["message"] for w in b["warnings"]
                if w["code"] == "bake-failed"]
        self.assertEqual(len(msgs), 1)
        self.assertIn("pool instrument 0 (kick)", msgs[0])
class Vendor(unittest.TestCase):
    def test_vendored_copies_match_provenance_hash(self):
        for rel in ("server/vendor/synth-gen.js",
                    "server/vendor/interop/wav-helper.js"):
            raw = open(os.path.join(ROOT, rel), "rb").read()
            header, _, body = raw.partition(b"// --- vendored body begins ---\n")
            self.assertTrue(body, rel)
            claimed = [l for l in header.decode().splitlines()
                       if "source sha256:" in l][0].split()[-1]
            self.assertEqual(hashlib.sha256(body).hexdigest(), claimed, rel)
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
            s, b, _ = req("GET", f"/api/projects/{pid}", port=18145)
            self.assertIsNone(b["project"]["derived_from"])
            oz = oz_cookie(18145)
            s, b, _ = req("POST", f"/api/projects/{pid}/proposals/1/accept", {}, oz, port=18145)
            self.assertEqual(s, 200, b)  # no surprise stale 409 for legacy rows
            self.assertEqual(b["project"]["version"], 4)
        finally:
            p.terminate()
if __name__ == "__main__": unittest.main()
