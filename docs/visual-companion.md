# Visual companion (slice 3)

A separate window on your **laptop** that follows the session you select in Matrix and shows what
that session produced, as Chrome-style tabs: HTML pages, PDFs, images, and the web apps it started.
Switching sessions in Matrix switches the window. Nothing runs on the laptop except a small helper;
apps keep running on the Mac Studio and are viewed through your tailnet.

It is **off by default** (`MATRIX_VISUAL_ENABLED=1` turns the registry on) and nothing in this
document changes your live Matrix, your global Claude settings or launchd.

## What you need

- **Node.js** 20 or newer on both machines (the repository's own `node_modules` is enough).
- **tmux** on the Studio (Matrix already requires it).
- **Tailscale** on both machines, so the laptop can reach the Studio at its tailnet address
  (`100.x.y.z`) or MagicDNS name (`studio.<tailnet>.ts.net`). The helper refuses every other
  endpoint (public, private LAN, link-local, cloud metadata); loopback needs `--allow-loopback` and
  is for same-machine trials only.
- A recent Chromium-based browser on the laptop for the Matrix desktop.

## How it fits together

```
Studio (Mac Studio)                               Laptop
  Matrix server  + tmux sessions + your apps        Matrix desktop (browser tab)
  /api/visual/v1/*  (registry, projection,   <--->  matrix-companion helper  (127.0.0.1 only)
   render launch + authenticated stream)              serves the companion window and every
                                                      output on its own *.localhost origin
```

- Selecting a session in the Matrix desktop opens (or reuses) **one** window named
  `matrix-companion`. Pop-up blocked or helper not running? The **Open companion** button in the
  chat header says so and retries.
- Tabs are the selected session's own work: files its supported tool writes, apps started from its
  tmux panes, plus anything you pin or explicitly open from **Project outputs**. Files found in the
  project but not written by this session are *inventory*, never automatic tabs.
- Only the helper talks to Matrix, with a credential stored in a `0600` file on the laptop; the
  browser never sees it. Every output is isolated on its own origin and sandboxed.
- Closing a tab only hides it for that session (per endpoint + project + session, kept on the
  laptop). **Reopen closed** brings them back. **Forget** removes the output from the registry.
- Deployed sites are shown as external links ("Open site"): Matrix cannot tell whether a third-party
  page allowed itself to be framed, so it never claims it rendered.

## Isolated trial (nothing live is touched)

Pick throwaway locations and ports. Placeholders:

| Placeholder | Meaning |
| --- | --- |
| `<MATRIX_HOME>` | an empty directory for the trial instance's state (not `~/.matrix`) |
| `<MATRIX_PORT>` | a free port for the trial Matrix (not your live port) |
| `<TMUX_SOCKET>` | a tmux socket path for the trial sessions |
| `<SETTINGS>` | a dedicated Claude settings file for the trial (not `~/.claude/settings.json`) |
| `<HELPER_CONFIG>` | where the laptop helper keeps its `0600` config |
| `<HELPER_PORT>` | a free loopback port for the helper |
| `<ENDPOINT>` | the Studio as the laptop reaches it, e.g. `http://100.64.1.2:<MATRIX_PORT>` |
| `<PAIRING_CODE>` | the single-use code printed by `visual-pair issue` |
| `<SHELL_ORIGIN>` | the origin the helper prints when it starts |

Run the Studio lines on the Studio and the helper lines on the laptop. For a same-machine rehearsal
run everything in one shell and keep `--allow-loopback`; for the real trial drop that flag and use
the tailnet endpoint. The executable block (these exact lines are what the acceptance suite runs):

```vc-trial
# Studio: start a throwaway Matrix with the visual registry on (its own home, port and tmux socket)
MATRIX_HOME=<MATRIX_HOME> MATRIX_PORT=<MATRIX_PORT> MATRIX_VISUAL_ENABLED=1 MATRIX_VISUAL_TMUX_SOCKET=<TMUX_SOCKET> MATRIX_COMPANION_SHELL_ORIGIN=<SHELL_ORIGIN> MATRIX_DETECT_TAILSCALE=0 node server/server.js
# Studio: issue a single-use pairing code for the laptop (first line is the code)
MATRIX_HOME=<MATRIX_HOME> node scripts/visual-pair issue --perms read,write
# Laptop: pair the helper (drop --allow-loopback for a real tailnet endpoint)
node scripts/matrix-companion pair --endpoint <ENDPOINT> --code <PAIRING_CODE> --config <HELPER_CONFIG> --allow-loopback
# Laptop: start the helper; it prints its shell origin as one JSON line
node scripts/matrix-companion start --config <HELPER_CONFIG> --port <HELPER_PORT> --json
# Studio: one-time capture setup for this instance (dedicated settings file, no global hooks)
node scripts/matrix-visual-setup install --home <MATRIX_HOME> --port <MATRIX_PORT> --tmux-socket <TMUX_SOCKET> --settings <SETTINGS>
# Check what is configured and what has actually been observed
node scripts/matrix-visual-setup status --home <MATRIX_HOME> --port <MATRIX_PORT> --settings <SETTINGS> --json
node scripts/matrix-companion status --config <HELPER_CONFIG> --json
```

After the helper prints its `shellOrigin`, restart the trial Matrix with
`MATRIX_COMPANION_SHELL_ORIGIN=<that origin>` (the first line above) so the desktop knows where the
window lives. The helper uses a fixed `shellId` and `--port`, so the origin is stable across
restarts. Then:

1. Open the trial Matrix desktop (`http://<Studio tailnet address>:<MATRIX_PORT>/desktop.html`) in
   the laptop's browser and select a trial session. The companion window opens.
2. Start a trial Claude session inside the trial tmux server with the dedicated settings:
   `tmux -S <TMUX_SOCKET> new-session -s demo` then `claude --settings <SETTINGS>`. (Claude
   processes that were already running cache their settings: **restart them once** so they load the
   hook. New sessions need nothing.)
3. Ask it to write an HTML page, PDF or image into the project, or start a dev server from its
   pane. The tab appears within about five seconds; a web app is interactive in the laptop window.

### Capture: configured is not working

`matrix-visual-setup status` separates *configured* (hook installed, instance mapped, producer
paired) from *observed* (real evidence has reached Matrix). `captureHealthy` stays false until a real
write has been seen. Capture is supported for successful Write / Edit / MultiEdit / NotebookEdit of
HTML, PDF and image files by Claude Code inside tmux, and for apps started from a session's panes.
Exports made by shell commands, or by other agents, are not captured and show up only as project
inventory. Whether tabs are *relevant* in real use has not been measured; the acceptance suite checks
controlled fixtures only.

### Repair

- **"Companion unreachable" / blocked pop-up** on the desktop button: start the helper (laptop) or
  allow pop-ups for the Matrix address, then click the button.
- **Auth banner in the window** (pairing expired or revoked): on the Studio run
  `visual-pair issue --perms read,write`, then on the laptop re-run `matrix-companion pair ...` with
  the new code and restart the helper.
- **Offline banner**: Matrix or the tailnet is unreachable; your tabs are kept and refresh when it
  returns. **Degraded**: discovery is incomplete (for example tmux is not running).
- **Capture not observed**: run `matrix-visual-setup status`; follow its notes (reinstall, restart
  Claude once, check the instance mapping).

### Teardown

```vc-teardown
node scripts/matrix-visual-setup uninstall --settings <SETTINGS>
node scripts/matrix-companion stop --config <HELPER_CONFIG>
```

Then stop the trial Matrix (Ctrl-C), `tmux -S <TMUX_SOCKET> kill-server`, and delete
`<MATRIX_HOME>`, `<HELPER_CONFIG>` (and its `.presentation.json` / `.pid` neighbours) and
`<SETTINGS>`. `uninstall` removes only the visual hook; every other setting and hook is left alone.
The dispatch mapping file (default `~/.config/matrix-visual/dispatch.json`, or the path you passed
with `--dispatch-config`) keeps one line per instance; delete the trial's entry or the file.

## Enabling it for real later

Not done by any of the above. When you decide to, set `MATRIX_VISUAL_ENABLED=1` and
`MATRIX_COMPANION_SHELL_ORIGIN` in the live Matrix's environment, run `matrix-visual-setup install`
against the live home/port/socket and your real Claude settings file, pair the laptop helper with
the live endpoint, and restart Claude sessions once.

## Project outputs: thumbnails, dates, Open and Show in Finder

The **Project outputs** panel lists every supported file Matrix has found in the project twice: as a
thumbnail gallery and as a list. Both show the same files, the **Created** and **Modified** date and
time (the real filesystem times, with a timezone; a creation time the filesystem did not report reads
*unavailable* and is never replaced by another time), and the buttons:

- **Open here** adds the file as a tab in this session (unchanged).
- **Open** and **Show in Finder** act **on the Matrix host**, the Mac that runs Matrix (and holds the
  files), not on the laptop that shows the window. Nothing is transferred to the laptop. Each click
  sends the opaque output id and content revision; Matrix re-checks the live session, the credential
  (`visual:write`), the approved folder and the file's current content, then runs the fixed
  `/usr/bin/open <path>` or `/usr/bin/open -R <path>` as an argument array with no shell. Success means
  the operating system **accepted** the request; Matrix does not check that a window appeared.
  Failures (missing or changed file, timeout, refused, not macOS) are shown next to that file and
  nothing is retried. Nothing opens until you click.

Thumbnails are drawn inertly, lazily (at most four load at once) and never count as a view: images
show their pixels, PDFs show page 1 (pdf.js in an isolated frame), HTML shows a static miniature in a
fully sandboxed frame with no scripts, forms, navigation or outside fetches. SVG is shown as an image.
A file that is too large, missing or undecodable keeps its list entry and actions and shows a labelled
*Preview unavailable* tile.

### Discovery notices

Large projects are scanned in bounded, resumable steps, so a partial result is normal. Budget limits
and in-progress scans, and coverage limits (folder depth, oversized files), appear as a quiet note
inside Project outputs and never as a global warning, and the note never claims the list is complete.
A degraded or unknown state, an unrecognised partial reason, or a partial result mixed with a failure
(listener probe, unreadable folder, ...) still shows the *Discovery is incomplete* banner. Known tabs
are kept either way.

### Published Claude artifacts

When a session publishes with Claude's `Artifact` tool and the capture hook sees a **successful**
result, the artifact appears as an **Open artifact** tab for that session only. The link lives on
claude.ai behind your sign-in, so Matrix never frames or fetches it, shows no "rendered" state, and
only an explicit click opens it in your browser (acknowledged as an external launch).

Only the tool *response* is read, and only these structured shapes (a failure flag always wins, and
an ambiguous response yields nothing):

```
{ "url": "https://claude.ai/public/artifacts/<id>", "title": "..." }
{ "artifact": { "url": "https://claude.ai/artifacts/<id>", "title": "..." } }
{ "content": [ { "type": "text", "text": "{\"url\":\"https://claude.ai/public/artifacts/<id>\",\"title\":\"...\"}" } ] }
```

The URL must be `https://claude.ai/public/artifacts/<id>` or `https://claude.ai/artifacts/<id>` with no
credentials; a URL is never built from an id and never taken from the prompt, the tool input or prose.
A second publish of the same URL updates the title. This does not prove that every Claude client or
version emits such an event, and nothing is backfilled for artifacts published before the hook was
installed. Capture covers `Artifact` after `scripts/matrix-visual-setup install` is re-run; already
running Claude processes cache their settings, so restart them (or reload via `/hooks`) once.

The local HTML Claude writes before publishing lives in a scratchpad outside the approved project
folders. Previewing it is deliberately **deferred**: approving that location would broaden what Matrix
may read, and the published link needs no local copy.

## Browser pages for Claude-controlled Chrome tabs

The companion also lists the Chrome tabs a session controls (Claude-in-Chrome) and can bring one
forward with *Show controlled tab*; sessions reuse a tab they already control instead of opening new
windows. It is opt-in and separate from capture: see [browser-reuse.md](browser-reuse.md) for setup,
the focus bridge, the device and native-group limits, and what was tested versus only source-inspected.

## Alert focus: the tab or file an alert is about

Clicking a session that has an alert shows, in the focus window, the tab or file *the alert names* - not a guess.
The association is **explicit producer metadata** recorded when the alert is raised. A generic Notification
hook message ("Claude needs your permission to use Bash") names nothing, so such an alert behaves exactly as
before: no tab or file is selected for it. Matrix never infers an association from the message text, the newest
output, the browser's active tab or the last tool use, and uses no model or classifier for it.

**Producing an association** with the shipped notifier (`bin/matrix-notify`, installed as the Notification hook):

```bash
matrix-notify --list-targets                      # JSON: this session's browser references and registered documents (ids, titles)
matrix-notify "Check the chart" --browser-ref r_<24 hex> [--conversation <id>]   # the alert is about this controlled tab
matrix-notify "Read the plan"   --document   o_<24 hex>                          # the alert is about this registered file
matrix-notify "Claude needs input"                                              # legacy form: targetless, unchanged
```

`--list-targets` (loopback `GET /api/alert-targets`) is how a caller gets the ids: `referenceId` values are
the controlled tabs Claude reported for *this* session (the same ids the companion's *Browser pages* list
uses), `outputId` values are the files/outputs registered for it (the ids on the companion's tabs and in the
catalog). A caller names one or the other, never both. A Notification hook may instead put
`{"matrixTarget": {"kind": "browser", "referenceId": "r_…"}}` (or `{"kind": "document", "outputId": "o_…"}`) in
the JSON it passes on stdin; nothing else on stdin is read. `POST /api/notify` accepts the same object as
`target`.

**What Matrix does with it.** At intake it resolves the exact live session and incarnation and keeps the
association only if the id belongs to *that* incarnation (browser: a controlled, visible reference, of that
conversation if one was named; document: an eligible registered output visible to that session). An absent,
malformed, ambiguous, cross-session, stale or unsupported association never fails the notification: the alert
is delivered, with no target. Each accepted alert gets its own identity (`alertId`); the last accepted alert
wins (a targetless alert replaces a targeted one); a suppressed or ignored notification (a snoozed repeat,
"Task finished") never overwrites the pending one; dismiss and clear remove the association with the alert, a
Stop only ends the snooze. Alerts are ephemeral (in memory) like the attention flag, and a recreated session
of the same name never inherits one. The session list carries only `alert: {id, kind}`.

**On click.** The desktop captures the alert id it showed and hands it, with a one-time gesture token, to the
companion shell. The shell asks Matrix (through the helper) for the session's pending alert and applies the
target only if it is the *same* alert and still valid (ids are re-checked: a tab closed or a file forgotten since
the alert was raised is reported stale and nothing is selected for it). A browser target becomes a normal
placement intent with that `referenceId` (the tab is activated in its existing group and window, which is
raised at the focus bounds); a document target switches to documents mode, opens the file for this session if
it had been closed and selects it over the remembered tab, the default and any pin (pins are not changed). A
file that cannot be shown stays selected with the usual unavailable explanation. Handshake resends, session-list
polls, refreshes and replayed messages never re-apply an alert or override a tab you chose by hand; a newer
click supersedes older work at every step. Looking at a waiting session does not answer or dismiss it.

**Limits.** This is plumbing, not understanding: Matrix selects what the *producer* named; whether an alert's
words describe that tab or file is the producer's responsibility. The tests run real Chromium with the shipped
extension, helper, shell and desktop page, and read Chrome's tab/window state and call order; headless Chromium
has no window manager, so they do not prove macOS focus, Spaces or compositing behaviour. Run them with
`node tests/alert-focus/acceptance.cjs --mode deterministic|chromium --cases <cases.json> --base <base checkout> --artifact <file>`.

## Which helper does this browser use? (client-local routing, two computers)

The helper (`scripts/matrix-companion`) is **client-local**: it listens on the loopback of the computer whose browser
shows the companion and relays to Matrix. So the right `shellOrigin` depends on the *viewing computer*, never on the
Matrix server's address. `GET /api/companion/config` (`server/lib/companion-config.js`) decides it:

| Request | Result |
|---|---|
| direct loopback peer **and** loopback `Host`, no profile | `MATRIX_COMPANION_SHELL_ORIGIN` (the Studio helper, as before) |
| any peer, `?client=<id>` naming a profile in `MATRIX_COMPANION_CLIENTS` | that profile's own helper origin |
| remote peer / remote `Host` (a Tailscale name or IP), no profile | `enabled:false, reason:"client_required"` plus setup text. Never the Studio helper |
| unknown id, malformed config, flag off | `enabled:false` with `reason` (`unknown_client`, `invalid_config`, `visual_disabled`) |

`X-Forwarded-*`, `Forwarded` and `X-Real-IP` are never read. A profile id is routing information only: the helper's
capability, session cookie and host/origin checks still govern all data. The response is `Cache-Control: no-store` and
never contains a credential. Accepted origins are exactly `http://vc-shell-<10 hex>.localhost:<port>` with an explicit
legal port (no credentials, path, query or fragment).

### Setup, per computer

```sh
# Studio (Matrix host)
export MATRIX_VISUAL_ENABLED=1
matrix-companion pair  --endpoint http://127.0.0.1:7778 --code <code> --config ~/.matrix/companion.json --allow-loopback
matrix-companion start --config ~/.matrix/companion.json          # prints: companion helper ready at http://vc-shell-<id>.localhost:<port>
export MATRIX_COMPANION_SHELL_ORIGIN=http://vc-shell-<id>.localhost:<port>      # legacy default for Studio's own browser

# MacBook (its own helper; paired to Matrix over Tailscale)
matrix-companion pair  --endpoint https://<studio>.<tailnet>.ts.net --code <code> --config ~/.matrix/companion.json
matrix-companion start --config ~/.matrix/companion.json          # prints a copyable entry: MATRIX_COMPANION_CLIENTS entry: {"<client-id>":"http://vc-shell-..."}
matrix-companion status --config ~/.matrix/companion.json --json  # shellOrigin, running, no token
```

On the Studio add every computer to one non-secret JSON map and restart Matrix:

```sh
export MATRIX_COMPANION_CLIENTS='{"studio":"http://vc-shell-0123456789.localhost:7790","macbook":"http://vc-shell-abcdef0123.localhost:7791"}'
```

On the MacBook open the desktop once with `https://<studio>.<tailnet>.ts.net:<port>/desktop.html?companionClient=macbook`
(or press **Choose companion computer** and type `macbook`). The choice is stored per Matrix origin in the browser
(`localStorage`, an id only) and survives reloads. A computer with no profile shows the setup control, never a window.

* The helper's port is chosen once and **persisted** in its 0600 config, so `start` advertises the same origin after a
  restart. A port that became occupied, or a failed IPv4 loopback bind, makes `start` exit non-zero with no ready line;
  it never changes origin silently. Pass `--port <n>` to pick the port yourself.
* For tab placement on the MacBook the focus extension must run in the **same Chrome profile** as the companion and be
  paired with `matrix-browser pair-browser` to a `*.ts.net` endpoint (see browser-reuse.md); the desktop, the companion
  window and the Claude windows must all be in that profile.
* Diagnostics: `reason:"client_required"` = add/select a profile; `unknown_client` = the id is not in the map;
  `invalid_config` = fix the origin text; "Companion unreachable: retry" = the helper on *that* computer is not running
  (`matrix-companion status`); "Allow popup: retry" = the browser blocked the window.

### Opening lifecycle (one attempt, one window)

`MatrixCompanion` (`server/public/desktop-companion.js`) keeps one opening attempt at a time; repeated clicks while it
connects share it. A selection opens the window only from the idle state (the first deliberate selection). After a
blocked/unreachable result, a user close, or a config that arrived after the click, nothing opens until the user
presses the button (labels: *Open companion*, *Opening companion…*, *Documents*, *Allow popup: retry*,
*Companion unreachable: retry*, *Choose companion computer*). Each attempt owns its timers; a late timer or message
from an earlier attempt cannot close or navigate a later window, and a window the attempt did not create (a reused one)
is never closed by its timeout.

## Audit: why the focus window looked broken (2026-11-25)

Confirmed on the frozen base by the isolated probe (`tests/companion-reliability/base-probe.cjs`, report
`base-report.json` in the evidence directory), each from observation, not inference:

* **config**: one environment string was returned to every requester, including a request arriving with a remote
  MagicDNS `Host` (so a MacBook browser was handed Studio's loopback origin).
* **tab collection**: a tab added in Chrome inside an owned Claude group was not shown for 12 s; the list only changed
  when Claude reported again through a hook. The bridge never published tab contents.
* **respawn / blank windows**: with an unreachable helper, one selection plus six more produced several companion
  popups, and a blank page could remain.
* Source-level causes (desktop-companion.js): re-open on every selection after a failure; `open()` on config arrival; an
  unretained fallback timer; no in-flight guard in `openExplicit`; a timeout that closes a reused window.
* `session-relay.js` is the tmux chat relay and is not on the companion path (unchanged).
* Not reproduced on the base: duplicate windows from repeated clicks with a healthy helper (one popup).
* Suspected, not separately reproduced: "unreliable across sessions" is largely explained by the above plus an
  unpersisted helper port.

Run it: `node tests/companion-reliability/acceptance.cjs --cases <cases.json> --artifact <out>/runtime.json --evidence <out>/companion-evidence`
(needs Playwright's Chromium, tmux and the repository dependencies; no network, account or GPU).

## Limits worth knowing

- The window opens from a click or key press in the Matrix desktop; browsers decide placement and
  may block pop-ups. Local `*.localhost` origins are used for previews, so no per-output Tailscale
  DNS or certificates are needed. Browser policies for local network access can still prompt.
- PDFs are shown through an embedded viewer; whether a browser's viewer works inside a sandboxed
  frame depends on the browser. Native apps and simulators are not rendered.
- Actual tailnet ACLs, DNS and laptop browser policy are not exercised by the automated checks; they
  use a local hop that can delay or drop traffic.
