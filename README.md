# trackist-projects

server-side storage for trackist songs. a project gets a permanent
unguessable `p-<id>` link that opens in the trackist editor and
player. agents create projects from pattern json — a song from a
description, instruments included — and propose changes as new
versions. oz accepts or rejects; agent writes never overwrite the
accepted grid, and every accept is a new version, not an edit in
place.

part of trackist, not its own canonical subdomain. public api
under the trackist host:
canonical https://trackist.casuconsulto.click/api/projects/*
(caddy proxies here), preview
https://trackist.preview.casuconsulto.click/api/projects/*
(preview-server proxies here).
trackist-projects.dev.casuconsulto.click stays the dev backend /
direct host. trackist loads `p-<id>` links (editor + player): it
fetches the accepted song and converts the json — synth, sample,
and meta instrument entries included — and shows pending proposals
with oz-only accept/reject when logged in.

## songs, instruments, templates

song json is `trackist-project-song/1`: title/bpm/lpb, tracks
(volume, panning, mute, solo, `defaultInstrument`), instruments,
patterns, sequence. instrument entries are synth
(`{kind:"synth", engine, params, settings, preset?}` — drum,
subtractive, additive, fm, basic, sfxr), sample
(`{kind:"sample", asset:"sha256:<hex>", baseNote, loop, ...}`), or
meta (`{kind:"meta", children, mapping}` — kit/layer/split over
other instruments). meta children are sub-instruments in a shared
pool: `instrumentPool[]` holds full instrument definitions (same
shapes, meta included for nesting) each with a stable string
`id`, and mapping pads/layers/zones reference them as
`child: "<pool-id>"`. two metas can share a sub-instrument;
pool entries have no instrument number and cannot be written
into pattern columns. legacy `children`/integer child references
into `instruments[]` stay accepted. the backend stores the json
opaquely except pool structure: a write touching
instruments/instrumentPool that would store a pool entry without
a stable string id, a duplicate id, or a dangling pool reference
rejects 400 named. param validation lives in casu-mcp and the
frontend converter, both reading the published
`instrument-schema.json` on the trackist host.

a template is a project whose song carries `"template": true`
(preformed instruments/tracks/structure, no notes, optional
`templateNotes`). instantiating copies it into a new project with
`derived_from` recorded; the template is never edited by
instantiation.

## bake

`bake-instrument` renders a synth instrument server-side into a
sample entry: the same `synth-gen.js` engines the browser runs,
vendored under `server/vendor/` (with `interop/wav-helper.js`) and
run through node (`server/render.mjs`). the wav is stored
content-addressed by sha256 — asset rows in sqlite, blobs beside
the db — and the entry keeps `baked_from` provenance, so a bake is
reversible and identical params hit the existing asset instead of
re-rendering. preset params resolve from `instrument-schema.json`
(env `TRACKIST_SCHEMA_URL`, cached 10 minutes); there is no preset
table in the backend. an agent bake lands as a proposal; an oz-session
bake applies directly as a new version. a pool sub-instrument
bakes in place in `instrumentPool` (`{pool_id}`), and a meta kit
pad bakes its child in place (`{instrument_index, pad_note}` —
pool child by id or legacy child index); the baked sample entry
keeps the pool `id`, so meta references never dangle. an
instrument entry with `"bake": true` in a create/propose payload
renders before storing, in `instruments` and `instrumentPool`
alike; a failed render keeps the synth entry and returns a
`bake-failed` warning.

vendoring drift is the named risk: `tools/refresh-vendor.sh`
re-copies the engines from the frontend repo with a provenance
header (source path + sha256), and a test asserts the vendored
body still matches its header hash. refresh + tests + commit when
the frontend engines change.

## api

- `POST /api/projects` {title, song} — agent bearer or oz session;
  201 {ok, project, warnings}
- `POST /api/projects` {from_template: "p-<id>", title?} —
  instantiate a template; 404 unknown, 400 non-template source
- `GET /api/templates` — public template summaries (instruments,
  instrumentPool, tracks, sections)
- `GET /api/projects/<p-id>` — public read by unguessable id
- `GET /api/projects` — authed list
- `POST /api/projects/<p-id>/proposals` {title, payload, rationale,
  base_version?} — payload is a full song, a `{pattern_index,
  pattern}` patch, or a section patch
  `{patch:{instruments|instrumentPool|tracks|patterns|sequence|meta}}`
  that merges
  into the current song on accept. `base_version` defaults to the
  current version; accepting a stale proposal is 409
  `stale_base_version` unless the accept body carries
  `{confirm_stale: true}`
- `GET /api/projects/<p-id>/proposals`
- `POST .../proposals/<n>/accept|reject` — oz passcode session only,
  never the agent token, no mcp accept tool
- `POST /api/projects/<p-id>/bake-instrument` {instrument_index} |
  {instrument_index, pad_note} (meta kit pad child, in place) |
  {pool_id} (pool sub-instrument, in place in instrumentPool) |
  {preset} | {engine, params, settings, name?}, optional
  replace_index (preset/engine/instrument_index only) /
  note/duration (<=10s, 44100hz) — agent gets a proposal
  (`{patch:{instruments}}` or `{patch:{instrumentPool}}`), oz a
  direct new version; response carries `pool_id`/`pad_note` when
  they named the target
- `POST /api/projects/<p-id>/save` {song, base_version} —
  editor save-back, oz passcode session only (agent bearer
  refused: agents propose); direct new version, 409
  `stale_base_version` when base_version is not current.
  song structure validated like create: note `column` 0..11,
  track `noteColumns` 1..12, group/parent rules (parent must
  be a group, no nesting, parent must exist) reject named on
  create, proposal (tracks/patterns sections), and save
- `GET /api/assets/<sha256>` — public read by hash, immutable
  cache (server-rendered assets only; uploads are a later phase)
- `GET /api/session` — `{who: oz|agent|null}` for ui gating
- `GET /healthz` — includes asset count/bytes and node presence

create/propose/bake responses carry `warnings: [{code, message}]`
(empty when clean) — template-has-notes, empty-song, bake-failed,
unknown-field.

same-origin under the trackist host in normal use; cors
allowlist (trackist canonical/preview/dev, `preview`) remains
for direct dev-host access, credentialed, with preflight.

caps: 512kb body, 200 projects, 50 pending proposals per project,
write rate limit (bake shares it), render duration <=10s. fails
closed when auth is unconfigured.

agents reach it through casu-mcp trackist tools
(`trackist_project_create`, `trackist_project_propose`,
`trackist_template_list`, `trackist_project_bake_instrument`),
which hold the token server-side.

## run / deploy

javascript/bun + node (bake renders), sqlite (wal) beside the
service, outside deploy dist. asset blobs live in `assets/`
beside the db file. ported from python 2026-12-31
(`server/app.js` + `server/oidc.js`); the python tree
(`server/app.py` + `server/oidc_auth.py`) stays in repo and on
the box as rollback on the same db/session file.

```sh
bun server/app.js --port 8141 --db trackist-projects.db --env .env
bun test tests/app.test.js
bun tests/differential.mjs   # py-vs-js parity, fresh dbs
python3 -m unittest discover tests
tools/refresh-vendor.sh   # re-vendor synth engines from frontend
```

deploy through the driver; registry component
`trackist/projects@dev` in deploy-budget (dev-environment unit
serving the prod api — mixed-environment wiring declared
there; resident tenancy earned by serving prod, not
on-demand). the same service/db backs
canonical `/api/projects`, so changes stay additive and
backward-compatible. human login is unified auth (oidc client
`trackist` at auth.casuconsulto.click; scopes
`trackist:projects:read/write`, `trackist:proposals:accept`;
session writes send the csrf token from `GET /api/session` as
`x-csrf-token`). env: `AUTH_CLIENT_TRACKIST_SECRET`,
`TRACKIST_PROJECTS_AGENT_TOKEN`,
`TRACKIST_PROJECTS_PUBLIC_BASE`, `TRACKIST_PROJECTS_CHANNEL`,
`TRACKIST_SCHEMA_URL` (preset resolution; default canonical
trackist host), `TRACKIST_PROJECTS_NODE` (node binary override).

## glossary

| term | meaning |
|---|---|
| casuconsulto | the org that owns these projects (and its domain) |
| deploy-budget | the deployment registry/driver that ships projects to servers |
| oz | the maintainer |
