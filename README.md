# trackist-projects

server-side storage for trackist songs. a project gets a permanent
unguessable `p-<id>` link that opens in the trackist editor and
player. agents create projects from pattern json — a song from a
description — and propose pattern changes as new versions. oz
accepts or rejects; agent writes never overwrite the accepted grid,
and every accept is a new version, not an edit in place.

part of trackist, not its own canonical subdomain (oz ruling
2026-12-23). public api under the trackist host:
preview https://trackist.preview.casuconsulto.click/api/projects/*
(preview-server proxies here), canonical
trackist.casuconsulto.click/api/projects/* staged in the registry
caddy snippet, un-deployed — flip is oz's call.
trackist-projects.dev.casuconsulto.click stays the dev backend /
direct host. trackist loads `p-<id>` links
(editor + player, preview first): it fetches the accepted grid,
converts the json to a song (generated synth saw voices — json
carries no sample audio yet), and shows pending proposals with
oz-only accept/reject when logged in.

## api

- `POST /api/projects` {title, song} — agent bearer or oz session
- `GET /api/projects/<p-id>` — public read by unguessable id
- `GET /api/projects` — authed list
- `POST /api/projects/<p-id>/proposals` {title, payload, rationale}
  payload is a full song or `{pattern_index, pattern}` patch
- `GET /api/projects/<p-id>/proposals`
- `POST .../proposals/<n>/accept|reject` — oz passcode session only,
  never the agent token, no mcp accept tool
- `GET /api/session` — `{who: oz|agent|null}` for ui gating
- `GET /healthz`

same-origin under the trackist host in normal use; cors
allowlist (trackist canonical/preview/dev, `preview`) remains
for direct dev-host access, credentialed, with preflight.

caps: 512kb body, 200 projects, 50 pending proposals per project,
write rate limit. fails closed when auth is unconfigured.

agents reach it through casu-mcp trackist tools
(`trackist_project_create`, `trackist_pattern_propose` with a
project id), which hold the token server-side.

## run / deploy

stdlib python3, sqlite (wal) beside the service, outside deploy dist.

```sh
python3 server/app.py --port 8141 --db trackist-projects.db --env .env
python3 -m unittest discover tests
```

deploy through the driver, preview/dev first; see registry entry
`trackist-projects` in deploy-budget. env: `CASU_UI_PASSCODE_HASH`,
`TRACKIST_PROJECTS_SECRET`, `TRACKIST_PROJECTS_AGENT_TOKEN`,
`TRACKIST_PROJECTS_PUBLIC_BASE`, `TRACKIST_PROJECTS_CHANNEL`.
