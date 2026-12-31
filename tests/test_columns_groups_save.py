# note columns + track groups validation and editor save-back
# (jobs 2+3): structure_errors on create/proposal/save,
# POST /api/projects/<id>/save oz-session only, stale base.
import hashlib, json, os, subprocess, sys, tempfile, time
import unittest, urllib.request, urllib.error
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
AGENT = {"authorization": "Bearer " + "tok"}
def req(method, path, body=None, headers=None):
    r = urllib.request.Request("http://127.0.0.1:18143" + path,
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"content-type": "application/json",
                 **(headers or {})})
    try:
        with urllib.request.urlopen(r) as resp:
            return resp.status, json.load(resp), resp.headers
    except urllib.error.HTTPError as e:
        return e.code, json.load(e), e.headers

GROUPED = {
    "title": "grouped drums",
    "tracks": [
        {"name": "drums bus", "group": True, "collapsed": True},
        {"name": "drums", "parentIndex": 0, "noteColumns": 3},
        {"name": "bass", "parent": "drums bus"},
    ],
    "patterns": [{"tracks": [
        {},
        {"lines": {"0": {"notes": [
            {"note": "C-3", "column": 0},
            {"note": "F#3", "column": 2}]}}},
        {"lines": {"0": {"notes": [{"note": "C-2"}]}}},
    ]}],
    "sequence": [{"pattern": 0}],
}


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

class T(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        env = {**os.environ,
               "AUTH_CLIENT_TRACKIST_SECRET": "test-client-secret",
               "TRACKIST_PROJECTS_AGENT_TOKEN": "tok"}
        cls.oz = seed_session(cls.tmp)
        cls.p = subprocess.Popen(
            [sys.executable, ROOT + "/server/app.py",
             "--port", "18143", "--db", cls.tmp + "/t.db"],
            env=env, stdout=subprocess.DEVNULL)
        for _ in range(50):
            try:
                if req("GET", "/healthz")[0] == 200:
                    break
            except Exception:
                time.sleep(0.1)
        cls.cookie = cls.oz["cookie"]
    @classmethod
    def tearDownClass(cls):
        cls.p.terminate()

    def create(self, song):
        return req("POST", "/api/projects",
                   {"title": song.get("title", "x"),
                    "song": song}, AGENT)

    def test_grouped_song_creates_and_round_trips(self):
        s, b, _ = self.create(GROUPED)
        self.assertEqual(s, 201, b)
        pid = b["project"]["id"]
        s, b, _ = req("GET", f"/api/projects/{pid}")
        self.assertEqual(s, 200)
        tracks = b["project"]["song"]["tracks"]
        self.assertTrue(tracks[0]["group"])
        self.assertEqual(tracks[1]["noteColumns"], 3)
        notes = (b["project"]["song"]["patterns"][0]
                 ["tracks"][1]["lines"]["0"]["notes"])
        self.assertEqual(notes[1]["column"], 2)

    def test_invalid_structure_rejected_named(self):
        cases = [
            ({"tracks": [{"name": "a", "noteColumns": 13}]},
             "noteColumns"),
            ({"tracks": [{"name": "a", "noteColumns": 0}]},
             "noteColumns"),
            ({"tracks": [{"name": "a", "parentIndex": 0}]},
             "not a group"),
            ({"tracks": [{"name": "a", "parent": "nope"}]},
             "does not exist"),
            ({"tracks": [{"name": "g", "group": True,
                          "parentIndex": 0}]},
             "do not nest"),
            ({"tracks": [{"name": "a"}],
              "patterns": [{"tracks": [{"lines": {"0": {
                  "notes": [{"note": "C-4",
                             "column": 12}]}}}]}]},
             "note column"),
            ({"tracks": [{"name": "a"}],
              "patterns": [{"tracks": [{"lines": {"0": {
                  "notes": [{"note": "C-4",
                             "column": -1}]}}}]}]},
             "note column"),
            # duplicate cell: hat 8th + roll start, same
            # track+column+line (oz dec 24 2026)
            ({"tracks": [{"name": "drums", "noteColumns": 3}],
              "patterns": [{"lines": {"60": {"notes": [
                  {"note": "F#4", "track": 0, "column": 1},
                  {"note": "F#4", "track": 0,
                   "column": 1}]}}}]},
             "two notes addressed"),
        ]
        for song, needle in cases:
            s, b, _ = self.create(song)
            self.assertEqual(s, 400, (song, b))
            self.assertIn(needle, b["error"])

    def test_legacy_song_still_accepted(self):
        s, b, _ = self.create(
            {"tracks": [{"name": "a"}],
             "patterns": [{"tracks": [{"lines": {"0": {
                 "notes": [{"note": "C-4"}]}}}]}]})
        self.assertEqual(s, 201, b)

    def test_save_back_oz_only_and_versioned(self):
        s, b, _ = self.create(GROUPED)
        pid = b["project"]["id"]
        self.assertEqual(b["project"]["version"], 1)
        edited = json.loads(json.dumps(GROUPED))
        edited["tracks"][1]["noteColumns"] = 2
        # agent bearer refused: agents propose
        s, b, _ = req("POST", f"/api/projects/{pid}/save",
                      {"song": edited, "base_version": 1},
                      AGENT)
        self.assertEqual(s, 403)
        self.assertIn("oz-session only", b["error"])
        # anonymous refused
        s, b, _ = req("POST", f"/api/projects/{pid}/save",
                      {"song": edited, "base_version": 1})
        self.assertEqual(s, 403)
        # oz saves: new version
        s, b, _ = req("POST", f"/api/projects/{pid}/save",
                      {"song": edited, "base_version": 1},
                      self.oz)
        self.assertEqual(s, 200, b)
        self.assertEqual(b["project"]["version"], 2)
        self.assertEqual(
            b["project"]["song"]["tracks"][1]["noteColumns"], 2)
        # stale base refused named
        s, b, _ = req("POST", f"/api/projects/{pid}/save",
                      {"song": edited, "base_version": 1},
                      self.oz)
        self.assertEqual(s, 409)
        self.assertEqual(b["error"], "stale_base_version")
        self.assertEqual(b["current_version"], 2)
        # invalid structure refused on save too
        bad = json.loads(json.dumps(edited))
        bad["tracks"][1]["noteColumns"] = 99
        s, b, _ = req("POST", f"/api/projects/{pid}/save",
                      {"song": bad, "base_version": 2},
                      self.oz)
        self.assertEqual(s, 400)
        self.assertIn("noteColumns", b["error"])

    def test_proposal_patch_carries_columns_groups(self):
        s, b, _ = self.create({"tracks": [{"name": "a"}],
                               "patterns": [{}]})
        pid = b["project"]["id"]
        s, b, _ = req(
            "POST", f"/api/projects/{pid}/proposals",
            {"title": "group it",
             "payload": {"patch": {
                 "tracks": GROUPED["tracks"],
                 "patterns": GROUPED["patterns"]}}},
            AGENT)
        self.assertEqual(s, 201, b)
        prop = b["proposal"]["id"]
        s, b, _ = req(
            "POST",
            f"/api/projects/{pid}/proposals/{prop}/accept",
            {}, self.oz)
        self.assertEqual(s, 200, b)
        self.assertEqual(
            b["project"]["song"]["tracks"][1]["noteColumns"], 3)
        # invalid patch refused at proposal time
        s, b, _ = req(
            "POST", f"/api/projects/{pid}/proposals",
            {"title": "bad",
             "payload": {"patch": {"tracks": [
                 {"name": "a", "parentIndex": 5}]}}},
            AGENT)
        self.assertEqual(s, 400)
        self.assertIn("parentIndex", b["error"])

if __name__ == "__main__":
    unittest.main()
