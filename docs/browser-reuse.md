# Browser reuse in the Matrix focus window

Claude sessions that drive Chrome through the Claude-in-Chrome extension used to open a new tab or
window every time, in scattered places. With browser reuse switched on, a session first looks at the
tabs it already controls, reuses one that fits, and only creates a tab when none does. The pages a
session controls are listed in that session's focus window (the companion), where **Show controlled
tab** brings the existing native Chrome tab forward.

It is **off until you set it up**, per Matrix instance. Nothing here changes launch code, global
Claude settings or the existing `~/.claude` opener.

## What it does and does not do

- **Reuse first.** Before a session creates anything it declares the page it wants
  (`matrix-browser request <url>`), observes its own tab group without creating
  (`tabs_context_mcp` with `createIfEmpty:false`), and is told what to do:
  1. a tab already shows the **exact URL** (same canonical URL including query and fragment): use it,
     no reload;
  2. a tab is on the **same origin** (scheme + host + effective port; not "same registrable domain",
     not a title or prefix match): navigate **that** tab to the full URL;
  3. an owned empty tab (`about:blank`, new-tab page): navigate it;
  4. otherwise exactly **one** creation is permitted.
  Ties go to the lowest tab id. Existing duplicate tabs are never closed. Unsaved edits are never
  force-discarded.
- **Unknown is never empty.** A missing, stale (older than 5 s), partial, malformed, failed or
  other-session observation is a "refresh" (call the non-creating context again), never an empty
  group that permits creation. A create/navigate result is not believed until a fresh context call
  confirms it. An outcome that is unknown (timeout) stays unresolved and is never retried
  automatically, across hook processes and Matrix restarts.
- **One window and tab group per conversation, for its lifetime.** Only Claude's own first
  `tabs_context_mcp` with `createIfEmpty:true` creates it, and Matrix permits that once. Neither Matrix nor
  the focus bridge ever creates, splits, moves or recreates a window or tab group. We do not move,
  regroup, close or re-parent those tabs, and we cannot embed them. The focus window is the stable place
  to *find* each session's pages. If the group is lost, or the session closed its last tab, Matrix will
  **not** create a replacement and `matrix-browser request --recover` is refused; Claude is told the group
  is gone and can still refresh with `createIfEmpty:false`. A first bootstrap that a fresh observation proves
  produced no group may be retried; an ambiguous one may not. Existing extra windows are left alone.
- **Navigate right after create.** A successful `tabs_create_mcp` result (strict envelope, matching
  `tool_use_id`, same binding, group and browser generation, a tab id that was not already in the group)
  lets the next `navigate` on that returned tab go ahead without another `tabs_context_mcp`, to the
  declared URL only. It does not mark the page loaded and makes no other tab owned; the next real context
  confirms the result and any redirect.
- **Show controlled tab** asks a small opt-in Chrome extension (the *focus bridge*) to activate an
  existing tab and its window. On another device it focuses Chrome **on the paired machine**; the
  reference says which machine and profile. If that browser is unavailable you get the reason and a
  retry hint; there is no fallback that opens a duplicate. With a placement-capable bridge in the same
  Chrome profile as the companion it also puts that window over the companion (see *Focus-window
  placement* below); with an older bridge, or when the companion is not in that profile, it is the plain
  activation described here.
- **Requested is not loaded.** A reference shows what Chrome last *confirmed*. A URL you asked for
  (`matrix-open`) is shown separately as "requested, not confirmed". External pages are labelled
  "external: not controlled, not opened, not known to be loaded". Controlled pages are never framed,
  proxied or opened with `_blank`; third-party authenticated content and cookies are never copied.

## The pieces

| Piece | Where |
| --- | --- |
| Selector (pure; the oracle-tested one) | `server/lib/visual/browser-reuse.js` (`chooseTab`) |
| Format readers (grounded in extension 1.0.107) | `server/lib/visual/browser-protocol.js` |
| Gate decisions (uses `chooseTab`) | `server/lib/visual/browser-gate.js` |
| Private sidecar state (`visual/browser/state.json`, locked, atomic) | `browser-store.js`, `browser-state.js` |
| Server routes and bridge endpoints | `browser-service.js`, mounted in `routes.js` |
| Claude hook (SessionStart, PreToolUse, PostToolUse, PostToolUseFailure) | `hooks/matrix-browser-dispatch.js`, `matrix-browser-handlers.js` |
| CLIs | `scripts/matrix-browser`, `scripts/matrix-open` |
| Setup | `scripts/matrix-visual-setup install-browser / uninstall-browser / install-opener / uninstall-opener / status` |
| Focus bridge (MV3, unpacked) | `browser/matrix-focus/` |
| Focus-window UI | `server/public/companion/` (Browser pages panel) |

The existing file observer (`hooks/matrix-visual-dispatch.js`) is untouched: it discards its stdout
and always exits 0. The browser hook is a **separate** command because it must be able to deny.
It only ever prints a `deny` decision (with the concrete next step) or SessionStart instructions; it
never prints `allow`, never rewrites tool input and never invents a tool result, so Claude's own
permission prompts stay in force. This is a deterministic workflow gate for the configured entry
points (the three Claude-in-Chrome tools below), not a promise that a model will follow prompts, and
it does not cover arbitrary OS/browser automation or links a website opens itself.

Gated tools (exact names, default prefix `mcp__claude-in-chrome__`, configurable with
`--tool-prefix`): `tabs_context_mcp`, `tabs_create_mcp`, `navigate`.

## Ownership

A tab can be reused or shown only if all of these hold for the **exact** binding: the live Matrix
session incarnation (rename survives; a recreated same-name tmux session does not), the Claude
conversation id registered in that pane, the explicitly paired browser, the browser's current
connection generation and the current native group id. A project, a URL, a session name or a web
output on the same URL authorises nothing. Observations are accepted by Matrix only from a producer
credential plus fresh tmux pane evidence, re-checked after the write queue. The companion can list,
hide and ask to show references; it cannot submit ownership.

## Install (opt-in, reversible)

Everything below names its own files; use a throwaway home first if you like.

1. **Visual registry on** for the instance (see `docs/visual-companion.md`) and capture set up
   (`matrix-visual-setup install ...`).
2. **Pair the browser profile** (one explicit profile; Matrix never guesses between profiles):
   `scripts/matrix-browser pair-browser --home <matrix-home> --endpoint <https://name.tailnet.ts.net> --label "Work Chrome" --device "MacBook" --out bridge.json`
   The bridge reaches Matrix by a `*.ts.net` name (Chrome cannot grant access to an address range).
   For a trial on the same machine add `--allow-loopback` with a `http://127.0.0.1:<port>` endpoint.
3. **Load the bridge** in that browser: `chrome://extensions` → Developer mode → *Load unpacked* →
   `browser/matrix-focus`. Open its options, paste `bridge.json`, press *Pair* (Chrome asks you to
   allow access to that one Matrix address). The credential lives in extension storage only; there
   are no content scripts, so page JavaScript cannot reach it. Its permissions are `tabs`,
   `storage`, `alarms` plus that host.
4. **Install the hooks** into a settings file you name:
   `scripts/matrix-visual-setup install-browser --home <home> --port <port> --tmux-socket <sock> --settings <settings.json> --browser-id <id>`
   Idempotent; preserves every unrelated setting and hook; one owned hook per event. Restart
   already-running Claude processes once (they cache settings).
5. **Check**: `scripts/matrix-visual-setup status --home <home> --port <port> --settings <settings.json> --json`
   (or `scripts/matrix-browser status --home <home>`). It reports **configured**, **observed** (an
   inventory was really recorded), **connected** (the bridge polled recently) and **unsupported**
   (a tool answered in an unrecognised format) separately. *Configured is not working.*

The installed SessionStart instructions state the user's explicit reuse preference (overriding the
extension's default advice to start with a fresh tab for a new conversation) and the workflow:
request URL → non-creating inventory → reuse/navigate/create decision → native tool → observed
confirmation.

### Replacing the old append-only opener

`scripts/matrix-open <url>...` routes opens to the session's focus window and references (exact URL
→ select; same origin → request navigation through the normal Claude workflow; otherwise an
external reference; nothing is ever opened elsewhere on failure). To migrate a legacy opener at a
path you name: `matrix-visual-setup install-opener --destination <path>` (keeps the old file as
`<path>.matrix-backup`; idempotent) and `uninstall-opener --destination <path>` (restores it). The
build verified this only at a temporary destination; nothing here edits `~/.claude/hooks/matrix_open.sh`.

## Focus-window placement: the selected session's Claude window takes the companion's place

Selecting a session in the Matrix desktop puts **that session's existing Claude Chrome window** where
the companion window is on screen (same outer rectangle, in front) and stacks the other sessions'
controlled windows **behind it at the same rectangle - never minimized**. Files, documents and artifacts
stay in the companion, one click away. Matrix never opens, duplicates, moves between groups, regroups,
closes or navigates a Claude tab or window: a Claude window only ever changes geometry and focus. The ONE
kind of tab Matrix moves is **your own**: before a window shared with a Claude group is pulled in, the
tabs that are not in a group a Claude session reported go to your most recently focused ordinary window
(see below).

### Startup and recovery sweep: every existing Claude window is pulled onto the companion

Whenever the companion starts, re-registers (a new marker or window, an expired lease, a bridge reconnect
or a new connection generation) or the extension reloads, **every open window that holds a Claude tab
group is restored to normal and moved/resized onto the companion's outer bounds**, wherever it was
(minimized, off to the side, maximized, opened before Matrix or the companion existed), whether or not a
session is selected. The selected session's window is raised last; with nothing selected the companion is
left in front. A finished sweep is not repeated by polls, lease renewals or events, so a window you move
afterwards stays put until the next real recovery. A window that appears later (or whose group is reported
later) is pulled once the same way. Chrome errors are retried a bounded number of times with backoff; a
window that still fails is reported as failed (never as done) and is retried by the next recovery.

- **What counts as Claude's.** Only a tab group that some Claude session has **reported** to Matrix (an
  authenticated inventory) counts, for as long as that group exists in the same Chrome session - the
  session need not be alive, selected or have a current inventory. The signed snapshot carries every such
  group (no 40-group cap and no count ceiling of any kind: nothing is evicted, truncated or rejected for
  being the 2001st group). Memory grows with the distinct groups one Chrome run has reported (tens of bytes
  each) and is released when the browser session changes or the browser is revoked; absence of a group from
  one conversation's current inventory is not evidence that the group is gone, so extinct groups are not
  pruned. Titles, colours and URLs never prove
  ownership; a window none of whose groups was reported is never moved. Reports pruned before this change
  cannot be recovered: the ledger is seeded from the inventories, refs and group history that survive.
  The ledger is scoped to one Chrome run (`browserSession` in the hello; an extension reload keeps it, a
  browser restart empties it) because Chrome reuses group ids after a restart.
- **The recovery epoch always ends with the selected window in front.** After the first completed pass of a
  recovery epoch (startup, re-registration, reload, marker rotation) the selected session's window - or, for a
  documents selection, the companion shell - is raised last, even when every window was already at the focus
  bounds and nothing needed moving (the case where another window held focus when the companion reconnected).
  Later passes (polls, healthy lease renewals, a window that appears later) raise only when they moved something,
  so an ordinary poll never steals focus.
- **Your tabs move out first.** Every tab in a source window that is not in a reported group (ungrouped,
  pinned, or in an unreported group) goes to your most recently focused eligible window - an ordinary,
  non-incognito window with no reported group that is not the companion - or, only when none exists, into
  exactly one new window made from one of those tabs (no blank tab). Nothing is created when there are no
  such tabs. Tab ids, URLs, pinned flags and relative order are kept (Chrome unpins a tab that changes
  window; the bridge pins it again); one destination tab stays active - the active tab of the most
  recently focused contributing window, else the destination's own. A tab group of yours does not survive a
  cross-window move. The Claude window is moved only after all its user tabs are verified gone.
- **Selection and stacking.** Selected-session placement uses the same boundary (it cannot move a shared
  window before its user tabs leave) and the same serialised effect path; a newer selection supersedes
  older work at every await. With no signed ownership snapshot a shared selected window is refused
  (`window_shared`), never moved whole.

### How a window is chosen and placed

- **The companion is identified, not guessed.** The helper (`matrix-companion start`) mints an
  expiring random *surface marker* and registers it with Matrix together with its own pinned shell
  origin. The shell page puts the marker in its **own URL fragment** (`/#vcs=...`, never sent to a
  server, never a credential) and renews the 90 s lease every 20 s. An expired marker is never revived: a
  live page whose renewal is refused is given a **new** marker and shows it in its URL. The bridge is told the exact URL and
  claims the surface only when **exactly one local tab** shows it. No match (for example a laptop shell
  and a bridge on the Studio), two matches, a changed URL, a closed or expired page, or another Chrome
  profile all mean placement is unavailable, with a visible reason; nothing is ever done to
  "the active" or "the last focused" window, and a window title proves nothing.
- **Which page.** One controlled conversation for the selected session is chosen automatically (its
  selected tab, else the lowest tab id). Several conversations/windows without a saved choice are shown
  as a choice in *Browser pages* ("Show controlled tab"); Matrix does not guess. A choice is saved per
  session. Hidden, stale, external and other-browser references are never automatic targets.
- **What is stacked.** Other sessions' controlled groups in the same browser (the wire field is still
  called `tuck`), from live inventories within the helper's capability scope. The bridge re-checks every
  candidate in Chrome (tab still in that group), and skips - and reports - a candidate that resolves to the
  selected or the companion window and anything that vanished. Each is put at the companion's rectangle
  (after its user tabs, if any, moved out); nothing is minimized, and the selected window is raised last.
  While showing documents nothing is moved or minimized.
- **Geometry.** The companion's *current* outer bounds are read from Chrome for every command (so moving
  or resizing the companion is followed; negative coordinates on a second monitor are valid). A
  minimized, maximized or full-screen target is returned to *normal* first, then given left/top/width/
  height, and raised in a separate call (Chrome refuses state and bounds together). The bridge reads the
  rectangle back: an exact match is "placed"; if the OS adjusted it the companion says so
  ("placed, but the system adjusted its size") instead of claiming success. Nonfinite or nonpositive
  bounds move nothing.
- **New windows.** A fresh authenticated inventory (the post-tool hook) is the earliest trustworthy
  point: when it reveals a window for the selected session, or a background session's group, Matrix acts
  at once on the server side, even while the companion page is hidden or covered. A group the session
  already owns is placed the same way. Chrome briefly shows a new window before the
  hook runs; that is not suppressed. URL/title-only refreshes and repeated identical inventories cause
  no further effect.
- **Documents.** The desktop's *Documents* control (the former "Companion open") focuses the companion
  through the verified window path and enters documents mode; it does not resend a browser selection.
  Resent selection messages, refreshes, timers and inventory updates do not leave documents mode and
  never steal focus. *Show controlled tab* returns to the browser page at the companion bounds, and
  selecting another session starts in the browser view again.
- **Ordering.** Every selection gets a strictly increasing revision from the helper, accepted by Matrix
  **before** the session catalog is resolved; that cancels older queued/delivered commands. Commands
  carry `(revision, seq)`; the bridge keeps the newest accepted pair in `chrome.storage.session` (so a
  suspended and recreated MV3 worker cannot replay anything), serialises its window effects and re-checks
  supersession after every awaited Chrome read and before every effect. The settled state is always the
  newest accepted selection. A browser restart (new boot id = new generation) voids the surface binding
  and every tab id; window ids are never stored.

### Protocol, security and compatibility

- Placement is a **separate, versioned command** (`kind: "placement"`, capability `placement/1`
  advertised in `hello`). Its MAC covers the canonical form of *every* effect-bearing field (operation,
  surface identity and lease, revision, seq, mode, focus, target, tuck list, expiry, browser, generation);
  unknown command kinds, unexpected fields and any mutation fail closed before a single Chrome call. The
  legacy focus command and its MAC are unchanged, so an older bridge keeps working for *Show controlled
  tab*; against such a bridge placement reports "older version: reload the extension" and nothing moves.
- Origin/source/nonce checks of the shell handshake, the helper's `localGuard`, scoped visual
  permissions, live-incarnation checks, bridge token isolation, command expiry and generation checks are
  all unchanged. The page never receives a credential, a marker it did not get from the helper, a window
  id or a target URL; the helper pins its shell origin and assigns revisions.
- Chrome API used: `tabs.query/get/update({active:true})` and `windows.get/update` with the existing
  `tabs` permission. No `windows` permission, content script, scripting or host change.
- Existing schema-1 sidecar stores load unchanged (new sections default empty).

### Load or reload the extension, and diagnose "unavailable"

1. `chrome://extensions` → Developer mode → *Load unpacked* → `browser/matrix-focus` (version 1.1.0 adds
   placement). **After updating this repository press *Reload* on the extension** - a 1.0.x bridge keeps
   running and keeps manual focus working but cannot place windows. The extension id and key are
   unchanged, so the existing pairing stays valid. (This build did not install or reload anything in a
   real Chrome.)
2. Open the companion from the desktop **in the same Chrome profile** that has the bridge; the companion
   shows one line of state under its heading (`#placement`):
   - *No Matrix focus bridge is paired* → run `matrix-browser pair-browser` and load the extension.
   - *older version without window placement* → reload the extension.
   - *not connected right now* → open Chrome / check the extension's options page.
   - *not found in any paired Chrome profile* → the companion is open in another profile or on another
     computer (a laptop shell does not move Studio windows); open it in the bridge's profile.
   - *Several Claude conversations ... will not guess* → pick one with *Show controlled tab*.
   - *could not be tucked away (...)* → a stacking candidate vanished or changed; Matrix skipped it.
   - *window_shared* → the selected window holds your own tabs and no verified ownership snapshot has
     arrived yet; it was not moved. It resolves itself on the next poll.
   - *placed, but the system adjusted* → the OS clamped the rectangle (display bounds, Spaces).
3. Manual *Show controlled tab* (legacy focus) works in every state where the tab is observed.

### What the placement tests establish and what they do not

`tests/focus-placement/acceptance.cjs` (ten `Placement::*` IDs from `oracle/cases.json`) runs the
production helper, Matrix server, hooks, shell, desktop script and bridge. Nine IDs use a Chrome
windows/tabs double that **rejects what Chrome rejects** (state with bounds, focusing a minimized window,
nonfinite bounds, forbidden APIs) and records every call in order, with barriers for races; `chromium_flow`
uses real Chromium and the shipped extension (real windows, tab ids, groups and bounds, headless).
**Not tested:** macOS focus, Spaces, animation or Chrome's display clamping on a real desktop; a signed-in
Claude-in-Chrome; the extension loaded in your own Chrome; a laptop shell with a remote Studio. Headless
Chromium has no window manager, so "in front" is asserted from the request and result, not observed.

## Live inventory and tabs opened from the companion (`inventory/1`, `open/1`)

Hook observations stay the root of ownership. Since extension 1.7.0 the bridge also keeps the *contents* of groups Matrix
already owns current:

* The poll answer may carry a signed `inventory` request (HMAC with the browser credential hash, like commands): at most
  20 groups, only groups in the server-side ownership ledger whose conversation is still registered, at most one request per
  2 s per browser (`MATRIX_BROWSER_INVENTORY_MS`). The bridge reads them with `tabs.query({groupId})` (read-only) and POSTs
  `/browser/bridge/inventory` `{generation, seq, groups:[{groupId, state:'tabs'|'unavailable', tabs}], opened}`.
* Matrix checks browser identity, generation, that the sequence number was issued to this connection and not yet applied,
  and that every reported group was requested; any violation rejects the whole report with no side effect. At most 100
  tabs per group and 20 groups per report (larger is rejected, never truncated). A reply cannot add ownership.
* A successful read with no tabs is the explicit empty inventory (group gone: refs disconnected, pending operations
  resolved as in L-008). `unavailable` is a failed read: history is kept and the references are shown as not live.
* References carry `freshness`: `live` (reconciled within 25 s by a bridge that speaks inventory/1), `stale`,
  `unavailable`, or `unknown` (legacy bridge or never reconciled). Only `live`/`unknown`-from-hook data can be `observed`;
  a stale or unavailable reference is not actionable.
* `open/1`: an explicit companion click on an external reference calls `POST /browser/open-tab` (via the helper route
  `browser-open`), which validates the URL, picks a connected paired browser that holds a group of this session, and queues
  one signed `open` command. The bridge (`open-core.js`, the only file that creates anything) opens exactly one tab in a
  window that holds no grouped tab (or a window of its own), records the operation id so duplicate deliveries create
  nothing, and Chrome's tab id becomes a `kind:'opened'` reference scoped to that session. It is tracked through the same
  inventory request (navigation, title, close). A page is never adopted by URL or title. If no capable bridge is
  connected, the UI says "tracking unavailable" *before* offering a plain, untracked link, and the API answers
  `tracking_unavailable` without creating anything. An open whose completion is unknown is never repeated automatically.
* Compatibility: old bridges ignore `inventory`/`open`; old servers never send them. Upgrading the extension is picked up
  by the self-update (manifest version 1.7.0).

## Alert focus: clicking a waiting session shows what the alert is about

When a session is waiting for you and its alert names the Chrome tab or the file you must look at, clicking
that session in Matrix Desktop makes that tab (active, in front, in its existing window at the focus bounds)
or that file (documents mode, selected and rendered) the visible one - instead of the default. The mechanism
is the same *Show controlled tab* / documents path as above; it creates, splits, regroups and navigates
nothing. Details, the producer contract and the evidence limits are in
[visual-companion.md](visual-companion.md#alert-focus-the-tab-or-file-an-alert-is-about).

## Uninstall and rollback

- `matrix-visual-setup uninstall-browser --home <home> --settings <settings.json>` removes only the
  four browser hooks and disables the feature; capture and everything else stay as they were.
- `matrix-browser unpair --home <home> --browser-id <id>` revokes the bridge credential immediately
  (queued commands fail, references read "disconnected"). Remove the extension and press *Unpair*
  in its options to clear its copy.
- `matrix-visual-setup uninstall-opener --destination <path>` restores the previous opener.
- The sidecar state is `<home>/visual/browser/`; deleting it loses references only.

## Evidence and limits (what was and was not tested)

| Claim | Basis |
| --- | --- |
| Selector behaviour (26 fixed cases) | `oracle/check.cjs`, run against the production module |
| Gate/hook/CLI/server/UI/bridge behaviour | `tests/browser-reuse/acceptance.cjs`: 10 integration IDs, real hook child processes, real tmux, real Matrix routes, real Chromium for the UI and the shipped unpacked bridge |
| Extension output formats | **Source inspection** of the public Claude-in-Chrome 1.0.107 code (`ShortcutExecutionService-FTpnYIC4.js`, sha256 `d7cc3c4c…ad1d`): context JSON `{availableTabs[{tabId,title,url}], selectedTabId?, tabGroupId?}`, three fixed no-group messages, `Created new tab. Tab ID: n`, no URL parameter on create. Not live-executed. |
| Claude-in-Chrome tool transport in tests | **Simulated** (`FakeChrome`), modelled on that source reading; it is not the extension |
| Real Chromium | Used for the companion UI and for the shipped bridge (real tab/group/window ids); **no** Anthropic extension, **no** sign-in |
| Live compatibility with a signed-in Claude + Claude-in-Chrome, model adherence, extension reliability | **Not measured.** Fixture success is not a live certification. A changed extension format fails visibly ("unsupported format"), it does not guess |

Other limits: exact-origin is deliberately literal (two same-origin tabs can be different tasks, and
this will navigate the lowest-id one); the 5-second freshness window means the model must call the
non-creating context immediately before acting; a tab whose URL changed since the last observation
(single-page navigation) is refused by the bridge until Claude re-observes it; macOS Chrome may not
raise a window above other apps if the OS refuses focus; tailnet IP literals are not usable for the
bridge endpoint.
