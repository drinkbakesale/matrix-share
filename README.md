# Matrix

Multi-session manager for Claude Code and Codex. Monitor, control, and switch between AI coding sessions from your browser or phone.

## What it does

Matrix gives you a single dashboard to manage all your Claude Code and Codex sessions:

- **See all sessions at once** — every tmux session with Claude running appears in the sidebar
- **Smart project detection** — automatically identifies which project each session is working on, even when Claude starts from `~`
- **Send input from the browser** — type responses without switching terminal windows
- **Push notifications** — get alerted on your phone when Claude needs input (Web Push, no third-party services)
- **Mobile PWA** — add to your phone's home screen for native app-like access
- **Recent projects** — inactive projects appear as faded rows at the bottom for quick relaunch

## Requirements

- **A Mac** with [Homebrew](https://brew.sh)
- **Claude Code** and/or **Codex**, installed and signed in. Matrix works with either or both.
- **Node.js** 18+ and **tmux** (the installer adds them with Homebrew)
- **Tailscale** for using Matrix from a phone or another computer (the installer adds it)
- No iTerm needed. tmux runs the sessions; Matrix is the window onto them.

## Install

```bash
git clone https://github.com/drinkbakesale/matrix-share.git matrix
cd matrix
./install.sh
```

When it finishes it opens **http://localhost:7778/setup**, a checklist of everything that is installed and what is left, with a **Copy** button on every command. Come back to it any time (there is a **Setup** button in Matrix, on the Mac and on the phone). The installer checks your tools, sets up `~/.matrix`, connects alerts for whichever of Claude Code and Codex you have, optionally starts Matrix at login, and tells you how to link your phone. `./install.sh --yes` accepts every default. `matrix doctor` shows what is working and what to fix.

## Using it

On the Mac: open **http://localhost:7778/desktop.html**. Start a session from **New Session** (Claude picks the project for you; with Codex you choose the project and model). Models come from your own Codex account, or set `"codexModels": ["name", ...]` in `~/.matrix/settings.json`.

Sessions you start in Matrix run Claude Code with permission checks off (`--dangerously-skip-permissions`) so it can work while you are on your phone. Only start Matrix sessions in folders you are comfortable letting an AI change.

## Chrome (optional)

`matrix browser-setup` links Chrome to Matrix, so choosing a session brings that session's Chrome window to the front and pages Matrix opens land in the right window. It creates a credential, then asks you to load one extension: open `chrome://extensions`, switch on **Developer mode**, click **Load unpacked**, and choose the `browser/matrix-focus` folder it prints. The extension pairs itself and the command confirms when Chrome connects. To let Claude drive the browser itself, also install Anthropic's Claude in Chrome extension.

## Phone and other computers

1. Install Tailscale on the phone (App Store) and sign in with the **same account** as this Mac.
2. On the Mac, run `matrix phone`. It publishes Matrix to your private tailnet over HTTPS and prints the address and a pairing code. If it says HTTPS is not enabled, switch on **HTTPS Certificates** in the Tailscale admin console (DNS page) and run it again.
3. Open that address on the phone and type the code into **Pair this device**.
4. Optional but recommended: Share > **Add to Home Screen**, open Matrix from the home screen, and allow notifications. The home-screen app pairs separately: run `matrix pair` again and enter the new code in the app.

Only this Mac (via `localhost`) and paired devices can use Matrix. A code works once and expires after 10 minutes. `matrix devices` lists paired devices; `matrix unpair <id>` removes one. A home-screen app on iOS pairs separately from Safari, so enter the code in the app. Pairing is per address, and cookies are shared between ports on one hostname, so other web apps served from the same machine name can see the Matrix cookie.

Use the `https://` Tailscale address for the phone: push notifications need HTTPS, and plain `http://` over Wi-Fi can be read by others on the network.

### CLI

```bash
# Add a project
matrix add myproject ~/Projects/myproject
matrix describe myproject "My awesome project"

# Start Claude sessions for all configured projects
matrix up

# Start one specific project
matrix up myproject

# List all sessions
matrix list

# Attach to a session in your terminal
matrix attach myproject

# Stop a session
matrix down myproject

# Stop the web server
matrix-app stop

# Start the web server
matrix-app start
```

## How it works

Matrix runs a lightweight Node.js server that:

1. **Monitors tmux sessions** — polls for sessions running Claude Code
2. **Detects projects** — uses a priority chain to identify what each session is working on:
   - `@matrix_project` tmux variable (set automatically by the PostToolUse hook)
   - Path registry matching against file paths in recent scrollback
   - Pane working directory
   - Scrollback heuristics
   - tmux session name
3. **Streams output** — captures tmux pane content via polling and sends it to the browser over WebSocket
4. **Sends notifications** — Web Push alerts when Claude asks a question or finishes a task

## Tasks

The **Tasks** button (right of MATRIX on the desktop; the pinned **Tasks** row on the phone) opens
the task lists Matrix keeps for you, by project and by session, with no upkeep:

- **Captured automatically.** Every request you type into a Claude Code session that Matrix has
  linked (through the `matrix-project-tag` hook) becomes a task, whether you typed it in Matrix or
  in the terminal. One message with several asks becomes several tasks; a follow-up such as "also
  on mobile" refines the earlier task instead of adding a new one. Thanks, approvals and status
  questions are not tasks.
- **Checked off automatically.** When the assistant's final reply says a small task is finished,
  it is checked and moves to the collapsed *Completed* list. Plans, partial progress, "tests pass
  but it still fails", waiting for approval, a new topic or a closed session never complete anything.
- **Big work asks you.** Large or unclear tasks wait under *Waiting for your confirmation* with
  "Is this accomplished?" — **Yes** checks it off, **Not yet** keeps it open (and that same reply
  never asks again). The amber badge on Tasks counts these, even while the panel is closed.
- **Nothing is lost.** Tasks stay after a session ends (it shows as *ended*). A correction such as
  "actually it still overlaps" reopens a finished task.

How it works: `server/lib/task-observer.js` reads only the exact transcript each session-links
record names (inside `~/.claude/projects`, symlinks resolved), incrementally, every 2 seconds.
Reading is asynchronous and starts only once Matrix is already serving pages, so however long a
conversation's history is, tracking never delays the app, the terminals or a new session.
Only human prompts and the assistant's final replies count; tool output, subagents, task
notifications and compaction summaries are ignored. `server/lib/task-tracker.js` stores tasks in
`$MATRIX_HOME/tasks/tasks.json` (private, written atomically) and owns every rule above;
`server/lib/task-analyzer.js` asks the installed `claude` CLI (no tools, no MCP, no saved session)
to read each message, at most two at a time. When a session is first seen, its whole available
history is replayed in the background, so unfinished work from before Tasks existed is listed too.

Each captured message costs one small model call. If the model is unavailable or answers badly, the
request is listed exactly as you typed it and retried later (5 s up to 1 h, 7 tries); the panel says
how many messages are waiting or could not be read. A damaged task file is reported as
unavailable and left untouched, never replaced by an empty list.

A message Matrix cannot read — one too large to hold, a read that comes back short, or bytes it
cannot decode or parse — is never treated as a message that was not there: its exact position in
the transcript is remembered, tracking for that session reads *degraded* for as long as it is
unread, and every later scan retries it, so it is captured exactly once if it becomes readable
(for example after the file is repaired). A missing, replaced or truncated transcript is reported
the same way and never completes anything.

Limits: only Claude Code transcripts are tracked. How well requests are split and completions
recognised depends on the model; the deterministic guards (same conversation only, big work needs
your Yes, nothing closes from a prompt) do not. No accuracy has been measured on real sessions.

### This session's tasks

Each session's header (desktop and phone) has a **Tasks (k)** button, where *k* counts that
session's open and waiting-for-confirmation tasks. It expands inline under the header with a
**Session** tab (this session's tasks) and a **Project** tab (every task in the session's project,
each row naming its session). Yes / Not yet work from there too. The session is found from its
`session-links` record, never from a display name: a session with no record, or that two records
claim, shows an empty list and no Project tab rather than everyone's tasks.

## Same-file collisions and handoffs

When two live Claude sessions edit the same file, Matrix tells both of them and you. Setup, defaults,
what is and is not covered, and how failures show are in
[docs/session-collisions.md](docs/session-collisions.md). In short: `install.sh` registers
`hooks/matrix-collisions.js` (or run `node scripts/matrix-collisions-install.js` on its own, with
`--settings <file>` to target another settings file); the hook only ever *advises*.

## Configuration

### Projects

Edit `~/.matrix/projects.conf`:

```
# name|path|mode|roles|description
myproject|~/Projects/myproject|server||My web app
another|~/Desktop/another|server||CLI tool
```

Or use the CLI: `matrix add myproject ~/Projects/myproject`

### Path registry

Edit `~/.matrix/project-paths.conf` to map file paths to project names. This helps Matrix identify sessions that work on files outside their tmux working directory:

```
~/Projects/my-app/src|my-app
~/.my-tool|my-tool
```

### Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `MATRIX_HOME` | `~/.matrix` | Config and data directory |
| `MATRIX_PORT` | `7778` | Web server port |
| `PYTHON_PATH` | `python3` | Python binary for Whisper transcription |
| `MATRIX_TASK_MODEL` | `claude-sonnet-5-5` | Model the Tasks panel uses to read requests and replies |
| `MATRIX_CLAUDE_PROJECTS` | `~/.claude/projects` | Claude Code transcript folder the Tasks observer may read |

## Uninstall

```bash
./uninstall.sh
```

Removes hooks, configs, LaunchAgent, and PATH entries. Does not delete the repo.

## License

MIT
