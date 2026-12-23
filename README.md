# trackist-projects

server-side storage for trackist songs. a project gets a permanent
unguessable `p-<id>` link that opens in the trackist editor and
player. agents create projects from pattern json — a song from a
description — and propose pattern changes as new versions. oz
accepts or rejects; agent writes never overwrite the accepted grid,
and every accept is a new version, not an edit in place.

live (preview): https://trackist-projects.dev.casuconsulto.click/
canonical flip is oz's call. frontend load of `p-<id>` in trackist
itself is the named next slice; the api read by id is the truth
until then.

## api

- `POST /api/projects` {title, song} — agent bearer or oz session
- `GET /api/projects/<p-id>` — public read by unguessable id
- `GET /api/projects` — authed list
- `POST /api/projects/<p-id>/proposals` {title, payload, rationale}
  payload is a full song or `{pattern_index, pattern}` patch
- `GET /api/projects/<p-id>/proposals`
- `POST .../proposals/<n>/accept|reject` — oz passcode session only,
  never the agent token, no mcp accept tool
- `GET /healthz`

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
