import hashlib, json, os, subprocess, sys, tempfile, time, unittest, urllib.request, urllib.error
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def req(method, path, body=None, headers=None):
    r = urllib.request.Request("http://127.0.0.1:18141"+path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"content-type":"application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r) as resp: return resp.status, json.load(resp), resp.headers
    except urllib.error.HTTPError as e: return e.code, json.load(e), e.headers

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
        env = {**os.environ, "AUTH_CLIENT_TRACKIST_SECRET":"test-client-secret",
               "TRACKIST_PROJECTS_AGENT_TOKEN":"tok"}
        cls.oz = seed_session(cls.tmp)
        cls.p = subprocess.Popen([sys.executable, ROOT+"/server/app.py","--port","18141",
            "--db", cls.tmp+"/t.db"], env=env, stdout=subprocess.DEVNULL)
        for _ in range(50):
            try:
                if req("GET","/healthz")[0]==200: break
            except Exception: time.sleep(0.1)
    @classmethod
    def tearDownClass(cls): cls.p.terminate()
    def test_flow(self):
        s,b,_ = req("POST","/api/projects",{"title":"x","song":{"patterns":[{}]}})
        self.assertEqual(s,401)
        s,b,_ = req("POST","/api/projects",{"title":"phonk","song":{"bpm":140,"patterns":[{"lines":{}}]}},
                    {"authorization":"Bearer tok"})
        self.assertEqual(s,201); pid=b["project"]["id"]
        self.assertTrue(pid.startswith("p-")); self.assertIn("/player/"+pid, b["project"]["player_url"])
        s,b,_ = req("GET",f"/api/projects/{pid}"); self.assertEqual(s,200)  # public read by id
        s,b,_ = req("POST",f"/api/projects/{pid}/proposals",
            {"title":"bass","payload":{"pattern_index":0,"pattern":{"lines":{"0":"C2"}}}},
            {"authorization":"Bearer tok"})
        self.assertEqual(s,201); prop=b["proposal"]["id"]
        s,b,_ = req("POST",f"/api/projects/{pid}/proposals/{prop}/accept",{},{"authorization":"Bearer tok"})
        self.assertEqual(s,403)  # agent cannot accept
        s,b,_ = req("POST",f"/api/projects/{pid}/proposals/{prop}/accept",{},self.oz)
        self.assertEqual(s,200); self.assertEqual(b["project"]["version"],2)
        self.assertEqual(b["project"]["song"]["patterns"][0]["lines"]["0"],"C2")
        s,b,_ = req("POST",f"/api/projects/{pid}/proposals/{prop}/accept",{},self.oz)
        self.assertEqual(s,409)
    def test_cors_and_session(self):
        good="https://trackist.preview.casuconsulto.click"
        s,b,h=req("GET","/api/session",headers={"origin":good})
        self.assertEqual(s,200); self.assertIsNone(b["who"])
        self.assertEqual(h.get("access-control-allow-origin"),good)
        self.assertEqual(h.get("access-control-allow-credentials"),"true")
        self.assertEqual(h.get("vary"),"Origin")
        s,b,h=req("GET","/api/session",headers={"origin":"https://evil.example","authorization":"Bearer tok"})
        self.assertEqual(b["who"],"agent")
        self.assertIsNone(h.get("access-control-allow-origin"))
        # preflight: allowlisted 204 + methods, others 403
        def raw(method,headers):
            r=urllib.request.Request("http://127.0.0.1:18141/api/projects/p-x/proposals/1/accept",
                method=method,headers=headers)
            try:
                with urllib.request.urlopen(r) as resp: return resp.status,resp.headers
            except urllib.error.HTTPError as e: return e.code,e.headers
        s,h=raw("OPTIONS",{"origin":good,"access-control-request-method":"POST",
                           "access-control-request-headers":"content-type"})
        self.assertEqual(s,204)
        self.assertEqual(h.get("access-control-allow-origin"),good)
        self.assertIn("POST",h.get("access-control-allow-methods"))
        s,h=raw("OPTIONS",{"origin":"https://evil.example"})
        self.assertEqual(s,403); self.assertIsNone(h.get("access-control-allow-origin"))
        # oz session reports who=oz
        s,b,h=req("GET","/api/session",headers={"origin":good,**self.oz})
        self.assertEqual(b["who"],"oz")
    def test_unread_body_does_not_garble_next_request(self):
        # dec 23 flip verify: early 401 returns must drain the
        # body or the pooled upstream connection 501s next time.
        import http.client
        c=http.client.HTTPConnection("127.0.0.1",18141)
        c.request("POST","/api/projects",json.dumps({"title":"x","song":{}}),
                  {"content-type":"application/json"})
        r=c.getresponse(); self.assertEqual(r.status,401); r.read()
        c.request("GET","/api/session")
        r=c.getresponse(); self.assertEqual(r.status,200)
        self.assertIsNone(json.load(r)["who"]); c.close()
if __name__=="__main__": unittest.main()
