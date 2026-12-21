# Visual output registry (visual companion, phase 1 slice 2)

The registry is the server-side catalog behind the visual companion window. For every Matrix
project and session it knows which visual outputs exist (HTML pages, PDFs, images, local web apps
and deployed URLs), which one should be shown by default, and what the user pinned or last viewed.
It has no UI. Slice 3 (companion window, tab strip, renderers) reads it through the API below.

Design source: `docs/visual-companion-architecture.md` on branch `buildctl/t-20261021-4d52c3bf`.
Slice 1 (gateway transport spike): `docs/visual-companion-spike.md`.

## Enabling, starting, stopping

Off by default. Nothing is loaded unless the server starts with:

```
MATRIX_VISUAL_ENABLED=1 node server/server.js
```

Unset (or any other value): no `$MATRIX_HOME/visual/` directory, no timer, no credential, no
route and no listener. The slice-1 gateway/spike is never started by the registry.

Enabled, `server/server.js` mounts `/api/visual/v1` (before the legacy JSON parser, after the
ingress guard) and starts the background collector. SIGTERM/SIGINT close the collector, every
event stream and the store lock, then exit. Any initialisation failure (corrupt store, second
writer, unreadable auth) leaves legacy Matrix untouched; every visual route then answers a typed
`503` instead of an empty catalog.

| variable | meaning |
|---|---|
| `MATRIX_VISUAL_ENABLED=1` | turn the registry on |
| `MATRIX_VISUAL_TMUX_SOCKET` | watch a specific tmux server (tests); default: the default server |
| `MATRIX_HOME` | state lives in `$MATRIX_HOME/visual/` |

### Files (`$MATRIX_HOME/visual/`, directory 0700, files 0600)

| file | contents |
|---|---|
| `state.json` | schema-v1 document: projects, session bindings, outputs, preferences, source-event dedup, Forget tombstones |
| `writer.lock` | PID and process start time of the one live writer |
| `writer.lock.recover/` | present only while a stale lock is being replaced (exclusive) |
| `auth.json` | capability hashes, permissions, scopes, expiry, revocation |
| `pairing/` | hashed pairing requests and revocation requests from the local CLI |
| `spool/` | hook envelopes waiting for the server (never the e-ink spool) |
| `producer-token` | optional token used by the Claude hook (created by `visual-pair producer`) |

## Identity

* **Project** = the realpath of a registered root (`projects.conf`, `project-paths.conf`),
  matched on directory boundaries, most specific root first. Symlink aliases coalesce; distinct
  roots and git worktrees stay distinct; labels are never keys. The home directory (and its
  ancestors) never become a root.
* **Unconfirmed session** = a session whose cwd is in no registered root (home, scratch dirs): it
  gets its own isolated catalog (`identity.state: "unconfirmed"`), never a shared "home" project,
  and its directories are never scanned.
* **Session incarnation** (`si_…`) = hash of the tmux socket identity (realpath + device/inode),
  server PID, server process start time, tmux `$id` and `session_created`. A rename keeps it. A
  recreated session, a restarted tmux server (even with the same PID or socket path) or a replaced
  socket yields a new incarnation: the old one gets `409 stale_binding` everywhere and nothing
  private (session pins, session-owned runtimes) carries over. Project preferences remain.
* Every write and every catalog read re-probes live identity inside the serialized transaction,
  immediately before commit. A failed probe is `503 probe_unavailable`, never "no sessions".

## Outputs

Each record: opaque `id`, project, visibility (`project` or `session`), kind (`html`, `pdf`,
`image`, `web`), variant (`local`, `deployed`), canonical server-side locator, title, provenance
(source, strength `strong|weak|hint`, `explicit`), creator, first/last observed, content revision,
`revisionObservedAt` and availability (`available|offline|missing|unconfirmed`, reason, checkedAt).

* **Files** must be inside the session's project root (or an explicitly approved output
  directory), resolved through realpath (symlink escapes and `..` traversal are refused), at most
  32 MiB, and their real bytes must sniff as HTML, PDF, PNG, JPEG, GIF, WebP or SVG matching the
  extension. Revision = SHA-256 of the bytes. Files are project-visible; creator attribution needs
  typed evidence for that exact revision.
* **Local runtimes** are `http://127.0.0.1:<port><path>` (or `[::1]`), never a Matrix control
  port. Ownership is a verified listener PID + start time that descends from a live pane process,
  or an explicit detached registration with the exact PID + start time. Runtimes are
  session-private and can never be a project primary. Path and query are kept exactly.
* **Deployed URLs** are http(s) with no userinfo, control characters, credential-bearing query
  parameters (`token`, `access_token`, `key`, `secret`, `sig`, `code`, …) or private, link-local,
  metadata, loopback or `.local/.internal` / bare `localhost` hosts (slice 3 accepts `name.localhost` only as an external link that is never fetched or rendered). They are never fetched; `available`
  means "a validated registered choice", and `renderVerified` is always `false` in this slice.
* **Hints** (quoted URLs, bare ports, listeners no live pane provably owns) are stored as
  project-level `candidates` with no session owner and availability `unconfirmed`: every session
  of the project sees them in its candidate list, and none can select, pin or view them.

Deduplication key: project + visibility scope (+ owner incarnation for session-private records) +
kind + variant + canonical locator (+ process binding for runtimes). A repeated source event is
idempotent and bumps nothing. Unchanged bytes on a rescan only refresh `lastObserved`. Changed
bytes keep the ID, advance `revisionObservedAt` and drop the creator until new evidence arrives.
A removed file stays as `missing`. A reused port or PID marks the old runtime `offline`; it is never
re-bound. **Forget** deletes the record and its preference references and stores a tombstone for
that revision: replays, rescans, restarts and recreated identical bytes stay forgotten, and only a
genuinely new revision is offered again (as a new ID).

## Selection

`server/lib/visual/selection.js` `selectDefault()` is the only resolver and the catalog calls it.

1. session primary (any eligible output, even offline/missing; shown with its failure)
2. project primary (same rule)
3. project last-viewed, only while eligible and available; otherwise notice `stale_last_viewed`
4. newest available output strongly attributed to this session incarnation
5. newest available project-visible output
6. empty (`selectedOutputId: null`, `resolutionReason: "empty"`, `availability: "empty"`)

"Newest" is `revisionObservedAt` descending, then output ID ascending (code points); polling never
reorders. Last-viewed is written only by an explicit primary action or an acknowledged View
(`rendered` or `external_launch`), never by discovery, polling, default resolution, clears or SSE.

## HTTP API (`/api/visual/v1`)

Every request: JSON body at most 64 KiB, `Authorization: Bearer mvc_<id>_<secret>` header (never
a cookie or query parameter). Browser requests also need a trusted `Origin` (Matrix's own origin
or the detected Tailscale origin); a foreign or `null` Origin is `403` even with a valid token. No
CORS approval is ever sent. Non-browser callers (CLI, hook) use only their scoped token.

Errors are always `{"error": {"code": "<code>", "message": "<text>"}}`:

| status | codes |
|---|---|
| 400 | `invalid_json` |
| 401 | `unauthenticated`, `revoked`, `expired`, `invalid_code`, `code_expired` |
| 403 | `permission_denied`, `scope_denied`, `origin_refused`, `local_only` (ingress guard refusals are also 403) |
| 404 | `session_not_found`, `output_not_found` (identical for unknown and other-project IDs), `not_found` |
| 409 | `stale_binding`, `stale_revision`, `pin_mismatch` |
| 413 | `body_too_large` |
| 422 | `invalid_binding`, `invalid_scope`, `invalid_revision`, `private_output`, `not_selectable`, `invalid_acknowledgement`, `unknown_field`, `invalid_event`, `invalid_locator`, `unsupported_scheme`, `userinfo`, `secret_query`, `private_target`, `control_listener`, `outside_scope`, `unsupported_type`, `mime_mismatch`, `file_missing`, `too_large`, `ownership_mismatch`, `invalid_runtime` |
| 429 | `rate_limited` |
| 503 | `probe_unavailable`, `store_corrupt`, `store_unsupported_schema`, `store_unavailable`, `store_locked`, `store_write_failed`, `auth_store_corrupt`, `visual_starting`, `too_many_subscribers` |

Rejected requests change nothing.

### `POST /pair` - redeem a pairing code

`{"code": "ABCD-EFGH-JKMN"}` → `201 {"token": "mvc_…", "capability": {"id", "perms", "projects", "sessions", "label", "expiresAt"}}`.
Allowed from a trusted browser Origin or a direct caller on this machine. There is no issuing route.

### `GET /catalog?session=<name>` (first lookup) / `GET /catalog?incarnation=<si_…>`

Requires `visual:read`. Response:

```json
{
  "binding": { "incarnation": "si_…", "session": "matrix" },
  "identity": { "state": "confirmed" },
  "projectId": "p_…",
  "revision": 12,
  "outputs": [{
    "id": "o_…", "kind": "html", "title": "report.html", "variant": "local", "adapter": "html",
    "visibility": "project", "mime": "text/html", "activeContent": false, "owner": "this_session",
    "provenance": { "source": "write", "strength": "strong", "explicit": false },
    "availability": { "state": "available", "reason": null, "checkedAt": 1792770000000, "renderVerified": false },
    "eligible": true, "firstObserved": 1792770000000, "lastObserved": 1792770005000,
    "revisionObservedAt": 1792770000000, "contentRevision": "3f2a…",
    "fileCreatedAt": 1792760000000, "fileModifiedAt": 1792769990000,
    "externalHost": null, "artifact": false
  }],
  "candidates": [],
  "preferences": { "sessionPrimary": null, "projectPrimary": "o_…", "lastViewed": "o_…" },
  "selectedOutputId": "o_…", "resolutionReason": "project_primary", "availability": "available",
  "notices": [],
  "discovery": { "state": "healthy|partial|degraded", "lastSuccessAt": 1792770005000, "counters": {}, "reasons": [] }
}
```

`fileCreatedAt` / `fileModifiedAt` are the file's real filesystem birth and modification times in
milliseconds, or `null` when unknown (non-file outputs, a filesystem that reports no creation time,
or a record stored before these fields existed until its next inspection). They are not observation
times, never `ctime`, and a touch that leaves the bytes alone changes only the modification date (same
output id and `contentRevision`). `externalHost` / `artifact` describe a deployed URL output
(`artifact` is true for a published claude.ai artifact link).

`owner` is `this_session`, `other_session` or `null`; incarnation IDs of other sessions, paths,
PIDs, locators and hashes are never returned. Every later request carries
`binding.incarnation` from this response.

### `POST /outputs` - register (producers: `visual:produce`; controllers: `visual:write`)

```json
{
  "binding": { "incarnation": "si_…" },
  "event": { "id": "export-42", "source": "export" },
  "locator": { "type": "file", "path": "/abs/path/report.pdf" },
  "title": "optional", "visibility": "project|session", "strength": "hint",
  "runtime": { "pid": 4242, "birth": "4242@1792770000" }
}
```

`event.source` ∈ `write|export|open|detached|hint|manual`; `locator` is `{type: "file", path}` or
`{type: "url", url}`. Instead of `binding`, the hook sends `evidence` (`socketPath`, `serverPid`,
`serverBirth`, `sessionId`, `sessionCreated`, `paneId`) and the server computes and checks the
incarnation. `runtime` is accepted only with `source: "detached"`. Unknown fields are refused
(`422 unknown_field`). Response `201` (new) or `200` (existing/enriched):
`{"outputId", "created", "forgotten", "eligible", "availability", "catalogRevision"}`; a replayed
event ID is `200 {"duplicate": true, "outputId"}`. Event IDs are namespaced per credential.

### `PUT /primary` and `DELETE /primary` (`visual:write`)

`{"binding": {"incarnation"}, "scope": "session|project", "outputId", "expectedRevision"}`.
PUT also records the output as last-viewed. DELETE clears only that exact current pin
(`409 pin_mismatch` otherwise). Response `{"projectId", "outputId"|"cleared", "revision"}`.

### `POST /view` (`visual:write`)

`{"binding", "outputId", "expectedRevision", "acknowledgement": "rendered|external_launch|failed|blocked|unknown"}`.
Only `rendered` and `external_launch` write last-viewed; an external launch records intent with
`outcome: "unknown"`. Response `{"projectId", "lastViewedUpdated", "acknowledgement", "outcome"?, "revision"}`.

### `DELETE /outputs/:id` - Forget (`visual:write`)

`{"binding", "expectedRevision"}` → `{"projectId", "forgotten", "revision"}`.

### `POST /files/thumbnail` (`visual:read`) and `POST /files/action` (`visual:write`)

Both take `{ binding: { incarnation }, outputId, contentRevision }` (the action adds
`action: "open" | "reveal"`) and nothing else: any other field, path, URL or command is refused 422.
The file is resolved from the visible record, never from the request. Before reading or acting, the
live incarnation, the credential (revocation, expiry, project and session scope), eligibility, the
approved realpath, the regular supported file and its content revision are proven again, and proven
once more right before the side effect. `/files/thumbnail` returns the bytes of exactly that revision
(bounded: 1 MiB HTML, 8 MiB PDF/image) with `X-Thumb-Kind` and `X-Thumb-Mime`; it records nothing
and is not a view. `/files/action` is the only route that starts a process: the fixed
`/usr/bin/open` with an argument array and no shell (`open <path>` or `open -R <path>`), bounded to
8 s, on the Matrix host, only on macOS (otherwise 501 `unsupported_platform`). `200 {"accepted":true}`
means the operating system accepted the request, not that a window appeared. Typed failures:
`host_action_failed` (502), `host_action_timeout` (504), `missing` (410), `stale_revision` (409),
`action_in_progress` (409). Nothing is retried. A produce-only or read-only credential cannot launch.

### `GET /events?incarnation=<si_…>` (`visual:read`)

A `text/event-stream` read with `fetch` (header credential; not `EventSource`). Events:
`resync` (on connect: `{revision, health}`), `catalog` (`{revision, health}` after a committed
change in this project), `health`, `heartbeat` (every 2 s) and `closed` (`{reason}`: `revoked`,
`expired`, `unauthenticated`, `incarnation_changed`, `probe_unavailable`, `slow_client`,
`shutdown`). Events never name an output or a selection: fetch the catalog to resolve. Each
heartbeat re-authenticates and re-validates the incarnation, so revocation, expiry and session
recreation close the stream within one heartbeat (≤ 5 s). At most 32 subscribers; a client with
more than 64 KiB unread is disconnected.

## Credentials

```
scripts/visual-pair issue --perms read,write [--projects all|p_…,p_…] [--sessions si_…] [--ttl 300]
scripts/visual-pair producer [--projects all|p_…]     # writes $MATRIX_HOME/visual/producer-token
scripts/visual-pair revoke <capability-id>
```

Codes are single use, expire within 10 minutes (default 5) and only their SHA-256 is written.
Redemption is serialized (one winner) and rate limited (10 failures per minute). Capabilities last
30 days, carry `visual:read`, `visual:write` and/or `visual:produce` plus project (and optional
session) scope, and are stored hashed. Producer capabilities register evidence only. E-ink and
spike credentials are not accepted. Tokens and codes are never logged.

## Optional Claude hook

`hooks/matrix-visual-evidence.js` turns successful `Write`/`Edit`/`MultiEdit`/`NotebookEdit`
results on HTML, PDF and image files into typed evidence, and a successful `Artifact` publish whose
structured response carries a claude.ai artifact link (`https://claude.ai/public/artifacts/<id>` or
`/artifacts/<id>`; `{url,title}`, `{artifact:{url,title}}` or JSON text in a `content` text block) into
a session-private URL export titled from the response. Only the tool response is read; failures,
drafts without a URL, prose and `PreToolUse` and every other event are ignored. It prints nothing and always exits 0. Setup:

1. `scripts/visual-pair producer` (with Matrix running and the registry enabled).
2. Add to `~/.claude/settings.json`:

```json
{ "hooks": { "PostToolUse": [ { "matcher": "Write|Edit|MultiEdit|NotebookEdit|Artifact",
  "hooks": [ { "type": "command", "command": "node /path/to/matrix/hooks/matrix-visual-evidence.js" } ] } ] } }
```

Without a token, or while Matrix is down, the envelope goes to `$MATRIX_HOME/visual/spool/` and
the collector ingests it later. Spooled evidence for a session that no longer exists is counted
as stale and never attributed to a new session.

## Generic producers (any agent, no matrix-open)

```
scripts/visual-register --incarnation si_… --file /abs/out/report.pdf --source export
scripts/visual-register --incarnation si_… --url https://example.com/dashboard
scripts/visual-register --incarnation si_… --url http://127.0.0.1:5173/app --source detached --pid 4242 --birth 4242@1792770000
```

or the equivalent `POST /outputs` with a producer token.

## Background discovery

Every 5 s (never overlapping) the collector covers all live sessions, selected or not:

1. records a project context for each live session;
2. ingests `visual/spool` (up to 50 envelopes per tick);
3. finds TCP listeners owned by verified pane descendants (`lsof -p <pids>`, never a port range)
   and re-checks every known runtime binding;
4. walks registered roots of live sessions with the bounded scanner and re-checks known files.

| limit | default |
|---|---|
| tick interval | 5 s |
| subprocess timeout | 2 s, bounded stdout, fixed argv, no shell |
| directory depth | 6 |
| entries per tick | 2,000 |
| filesystem time per tick | 500 ms |
| file size | 32 MiB |
| MIME sniff | 64 KiB |
| re-walk of a completed root | after 30 s |
| known-file re-checks per tick | 200 |

Excluded before any read: hidden files and directories (`.git`, `.env`, `.ssh`, …),
`node_modules`, `vendor`, caches, virtual environments, `secrets`/`credentials`, key-like files,
symlinks. Typed evidence is catalogued within the 10 s target; files with no evidence are found by
the next walk (up to ~35 s). A tick that runs out of budget reports `partial` with reasons and
resumes where it stopped; a probe failure reports `degraded`. Known outputs and preferences are
never deleted by a failing tick. Watchers are not used; reconciliation recovers anything missed.

## Corrupt store recovery

If `state.json` is malformed, references something missing or has an unknown schema, every visual
route answers `503 store_corrupt` (or `store_unsupported_schema`) and the file is left byte for
byte. Nothing resets it. To recover deliberately:

1. Stop Matrix.
2. `mv $MATRIX_HOME/visual/state.json $MATRIX_HOME/visual/state.json.corrupt-$(date +%s)`.
3. Optionally repair the JSON by hand and move it back (pins live in `projects[*].primary`,
   `projects[*].lastViewed`, `sessions[*].primary`).
4. Start Matrix. A missing file is a fresh store; outputs are rediscovered, pins must be re-set.

`503 store_locked` means another live Matrix process owns the store. A stale lock (its process
gone or its PID now a different process) is replaced automatically, but only by one contender at a
time: the recovering process holds `writer.lock.recover/` (an exclusive mutex), re-checks the
holder and atomically renames its own complete lock over exactly that stale file. If a crash left
`writer.lock.recover/` behind, every start fails closed with `store_locked` until an operator who
has stopped all Matrix processes removes that directory (and `writer.lock` if its PID is dead).

The loader validates the whole schema-v1 document: every record's required fields and types,
supported kinds/variants/locators/availability states, unique project roots, unconfirmed sessions
and dedup keys, and every preference and reference invariant (project primary is a project-visible
output of that project, a session primary is visible to that session, last-viewed and the last
acknowledgement point at outputs of the project, source events and tombstones are well formed).
Any failure is `store_corrupt` with the bytes untouched; a transaction whose result would fail the
same check is refused with `store_invariant` and writes nothing.

## Slice-3 mapping

| companion need | registry field |
|---|---|
| header (session, project) | `binding.session`, `projectId`, `identity.state` |
| tab list | `outputs` (sorted newest first); `candidates` for the "All outputs" menu |
| tab title / icon | `title`, `kind`, `adapter` (`html`, `pdf`, `image`, `gateway`, `external`) |
| default tab | `selectedOutputId`, `resolutionReason`, `availability`, `notices` |
| pin menu | `PUT/DELETE /primary` with `scope` |
| tab opened | `POST /view` with the renderer's honest acknowledgement |
| Forget | `DELETE /outputs/:id` |
| live updates | `GET /events`, then re-fetch the catalog |
| degraded discovery banner | `discovery.state`, `discovery.reasons` |

Close (X) and reopen state are presentation state in the companion and do not call the registry.

## Limitations

* Server-only slice: no window, tabs, renderers, renderer grants or gateway wiring.
* Remote viewing (laptop/phone over Tailscale) still needs one HTTPS hostname per output (see the
  spike document); nothing here changes that.
* Every HTML file in a registered root becomes a project output (repository pages included).
* Listener ownership needs `ps` and `lsof`; where they are unavailable or denied, ownership is
  unknown (hint), never inferred.
* Only outputs with observable evidence can be found: an output never written by a supported tool,
  never registered and outside registered roots is a coverage gap.
* A session's project is fixed when the registry first sees it. A session that started outside
  every registered root keeps its isolated unconfirmed catalog even if it later `cd`s into a
  project; start a new session there to use the project's catalog.

## Evaluation

`tests/visual-registry/acceptance.cjs` materializes the 25 frozen cases against the production
service, routes, store, auth, collector and the real `server/server.js`, with real tmux, files,
listeners, HTTP and SSE. Its `integration-evidence.json` reports per-case results, controlled
detection denominators, misses, latencies and wrong-session exposures. This is deterministic
controlled coverage, **not** a real-world precision or recall measurement.

The approved phase-4 evaluation remains **pending** before any rollout:

* collect and freeze an independently human-labelled corpus of >=40 positive and >=20
  negative/ambiguous episodes, holding out whole projects from adapter tuning;
* report observable-supported and all-requested phase-1 denominators, unknown ownership, and
  deferred native/simulator cases separately;
* gates: precision >=98%, supported recall >=95%, zero wrong-session exposures, p95 successful
  supported detection <=10 s, with the miss rate and 100% of critical cases.

None of these gates is claimed as passed by this slice.
