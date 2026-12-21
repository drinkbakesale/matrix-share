# Messages and Web on the reMarkable 2

Two more apps beside **Matrix** in AppLoad:

- **Messages** — your conversations, a thread, and a reply typed on the tablet's on-screen keyboard.
- **Web** — type an address or search words; read the page as structured text; follow links; go back.

Both are text only. The Mac does the work in the background: it reads the Messages database and fetches web pages
itself. It never brings an app to the front, never types or clicks for you, and does not use Safari or its cookies.

> **Nothing here has been run on a physical tablet, against your real Messages, or through your internet server by the
> build that produced it.** Section 9 says exactly what was tested and how; section 10 is the list to go through on the
> hardware.

## 1. What you need

- The Matrix RM2 setup from `docs/RM2_SETUP.md` (tablet on software 3.28, paired, Matrix shows in AppLoad).
- The Mac awake, logged in, with Messages signed in.
- Node 22.13 or newer for Matrix (it uses Node's built-in SQLite; `node -v`).
- For the road: the travel gateway from `docs/RM2_SETUP.md` section 4, **upgraded** (section 5 below).

## 2. Mac: turn the apps on

```bash
cd ~/Projects/matrix
scripts/textapps-setup enable            # writes <MATRIX_HOME>/textapps/config.json; --no-messages or --no-web for one app only
launchctl kickstart -k gui/$UID/com.claude-remote.app     # restart Matrix (or: matrix-app stop && matrix-app start)
scripts/textapps-preflight               # says what works and what macOS still needs from you
```

- `MATRIX_HOME` must be the folder the running Matrix service uses. If the preflight says *"A 401 means MATRIX_HOME here
  is not the folder the service uses"* or *"text apps configured: FAIL"*, run both commands again with
  `MATRIX_HOME=<that folder>` in front (the failing line prints the folder the service reads).
- Until `enable` has been run and Matrix restarted, every request from the tablet apps is answered *"the text apps are
  not set up on this Mac"*. There is no default-on.
- `scripts/textapps-setup status` shows the configuration; `scripts/textapps-setup disable` turns both apps off.

### Permissions macOS asks you for

macOS grants these per program. The program that needs them is **the one launchd runs for Matrix**: `node`. The
preflight prints its full path on the line `Matrix service: reachable … program /…/bin/node`.

| What | Where | For |
|---|---|---|
| **Full Disk Access** for that `node` | System Settings → Privacy & Security → Full Disk Access → `+` → the path from the preflight | reading `~/Library/Messages/chat.db` |
| **Automation → Messages** for that `node` | System Settings → Privacy & Security → Automation → node → Messages (macOS asks the first time the preflight or a Send runs) | handing a reply to Messages |

Restart Matrix after granting Full Disk Access. Then `scripts/textapps-preflight` again: it exits 0 only when the
service itself can read the database and talk to Messages. It reports the terminal's own view too, as `NOTE` lines; only
the `Matrix service:` lines decide.

The preflight never sends and never prints a message. Its Messages check asks Messages whether it knows the identifiers
of the five most recent conversations ("can address 5 of 5"). If that says 0 of 5, reading still works but replies will
be refused (see section 8).

Full Disk Access for `node` lets every script run by that `node` read protected folders. That is the price of reading
Messages from the Matrix service; turn Messages off (`textapps-setup enable --no-messages`) if you do not want it.

## 3. Tablet: install or update

```bash
scripts/rm2-install install --host 10.11.99.1 --url https://<mac-LAN-address>:7779 \
  [--travel-url https://<gateway address>:8443 --travel-cert gw-cert.pem --travel-name matrix-gateway.lan] \
  [--apps matrix,messages,web]           # default: all three
scripts/rm2-install activate --host 10.11.99.1
```

AppLoad then lists **Matrix**, **Messages** and **Web**. Each is its own entry with its own folder, configuration file,
saved state and watchdog:

| App | AppLoad folder | Configuration | State (drafts etc.) |
|---|---|---|---|
| Matrix | `…/appload/matrix-rm2` (holds the client program) | `/home/root/.config/matrix-rm2/config.json` | `/home/root/.local/share/matrix-rm2` |
| Messages | `…/appload/matrix-messages` | `/home/root/.config/matrix-messages/config.json` | `/home/root/.local/share/matrix-messages` |
| Web | `…/appload/matrix-web` | `/home/root/.config/matrix-web/config.json` | `/home/root/.local/share/matrix-web` |

- All three use the tablet's one pairing (the same device token and pinned certificates).
- **An install or update is all-or-nothing.** Every new file is written beside its destination first, then swapped in
  with the previous file kept. If anything fails (transfer, checksum, full disk, a rename), every swap is undone: the
  apps that worked before still work, with their configuration and token, and the Mac revokes the token it had just
  issued. A run that was cut off (cable pulled) is undone at the start of the next `install`.
- Installing again issues a new token: if you use the travel gateway, restart it with the new `--token-sha256` the
  installer prints.
- **Remove one app:** `scripts/rm2-install remove-app --host … --app messages` (or `web`). Matrix, the shared client and
  the display add-on stay. The app's drafts on the tablet are removed with it.
- **Remove everything:** `scripts/rm2-install uninstall --host …` (as before: only what the installer created).
- Back to the stock interface: **Exit** in any app, `scripts/rm2-install stock --host …`, or a reboot.

## 4. Using them

**Scrolling.** Nothing is paged with buttons: put a finger on a list, a thread or a page and drag. The text follows the
finger a row or a line at a time, drawn quickly while the finger moves and once more, cleanly, when it lifts. The line
under the content says where you are in it. Lifting at the end of a list, or at the top of a thread, loads more.

**Names.** Where Messages has only a phone number or an e-mail address, the Mac looks it up in its own Contacts and the
tablet shows the name. The names never leave the Mac's Matrix service except as that label; a conversation is still
addressed by its Messages identifier. A number with no contact stays a number. If Contacts cannot be read, the list says
so ("Names are not shown: …") — `scripts/textapps-preflight` has a *contact names* line. `"contacts": false` under
`messages` in the configuration turns the lookup off.

**Messages.** The list shows each conversation's name, who is in it (so two with the same name can be told apart) and
its latest line. Tap one to open it. Drag the thread to read earlier messages; new messages never move the place you
are reading — the line under the thread says "2 new below". *Write* opens the keyboard. What you type is a draft, shown as **Not sent**,
saved on the tablet per conversation, and kept if you leave, switch apps, lose the connection or restart. **Return is a
new line. Only the Send button sends**, and only when the link is LIVE and the conversation was just confirmed by the
Mac. Images and files show as `[photo]`, `[attachment: name]`.

After Send the draft line says what happened:

- *Handed to Messages on the Mac at 14:05. This is not a delivery or read receipt.*
- *Not sent: …* with the reason — the text stays as the draft.
- *Delivery uncertain — check Messages before sending again.* The tablet could not learn the result. It asks the Mac
  again by itself and **never sends again by itself**. Look in Messages on another device; tap **OK, checked** when you
  have, then decide.

**Web.** Type words to search or an address to open, then **Go** (the keyboard's return key, at the end of the home row). Results and pages
are plain text; underlined words are links — tap to follow. *Links* lists every link of the page, including the site's
navigation. *Back* returns to where you were, on the page you were reading; while something is loading, *Back* is
*Cancel*. `[image: …]` marks a picture.

Web limits: public pages only, as an anonymous visitor. No sign-in, no forms, no JavaScript. A page that needs one of
these says so instead of showing something partial. Search uses DuckDuckGo's plain HTML page; if it refuses or changes,
the app says so and you can still type addresses.

Status (top right) is the same in both: `LIVE · home-lan` or `LIVE · travel-gateway`; otherwise an inverted
`STALE — last confirmed HH:MM:SS`, `OFFLINE — …` or `SUSPENDED`. Text stays readable but is never called live when it is
not.

## 5. On the road: upgrade the gateway

The gateway forwards an exact list of requests and nothing else. The old gateway does not know the new ones, so both
apps would answer "this gateway forwards only the RM2 device API" until it is replaced:

```bash
GOOS=linux GOARCH=amd64 scripts/rm2-build gateway          # on the Mac; prints the binary path (arm64 for an ARM box)
scp <that path> root@<gateway>:/opt/matrix-gateway/matrix-rm2-gateway.new
ssh root@<gateway> 'cd /opt/matrix-gateway && cp matrix-rm2-gateway matrix-rm2-gateway.prev && mv matrix-rm2-gateway.new matrix-rm2-gateway && chmod 755 matrix-rm2-gateway && systemctl restart matrix-rm2-gateway && systemctl is-active matrix-rm2-gateway'
scripts/rm2-preflight --host <tablet> --endpoint travel-gateway
```

Roll back: `mv matrix-rm2-gateway.prev matrix-rm2-gateway && systemctl restart matrix-rm2-gateway`.

The complete allow-list (method and exact path; no query strings, no other path, only a tablet's device token, and
only the paired tablet's token when started with `--token-sha256`):

```
GET  /api/eink/v1/snapshot                    POST /api/eink/v1/apps/messages/conversations
GET  /api/eink/v1/events                      POST /api/eink/v1/apps/messages/thread
GET  /api/eink/v1/push/health                 POST /api/eink/v1/apps/messages/send
POST /api/eink/v1/select                      POST /api/eink/v1/apps/messages/send-status
POST /api/eink/v1/view                        POST /api/eink/v1/apps/web/search
POST /api/eink/v1/submit                      POST /api/eink/v1/apps/web/open
POST /api/eink/v1/focus                       PUT  /api/eink/v1/draft
POST /api/eink/v1/dismiss
POST /api/eink/v1/start
```

`draft`, `submit`, `focus`, `dismiss` and `start` let the tablet type into a session, send it, start a new session
and dismiss a waiting one (the Matrix app's desktop layout). Raw keys, answer buttons and pane binding are not on it.

With the gateway in the path, your messages and the pages you read pass through that server in the clear (it ends the
tablet's TLS and opens its own to the Mac). The token it must be started with is given as a hash; the token itself is
never printed. A Send is transmitted once, on the route that last answered; it is never repeated on the other route.

## 6. What the Mac will and will not do

- Reads `chat.db` read-only through SQLite (the live write-ahead log included), one short read per request. It writes
  nothing there and marks nothing as read.
- Sends with one fixed script, `macos/textapps/send-message.applescript`, run by `/usr/bin/osascript` with the
  conversation's own identifier and the text as **arguments**. No script is built from your text. It addresses the chat
  by the identifier the database gave (`chat id`), for one-to-one and group chats alike; a chat Messages does not know
  under that identifier is refused — never looked up by name, never replaced by one of its members.
- Each Send has a key. The Mac records the key before it calls Messages and never calls Messages twice for one key,
  whatever the tablet or the network repeats. The record (`<MATRIX_HOME>/textapps/state/send-ledger.jsonl`) holds keys,
  conversation identifiers, times and outcomes, not message text. It is never pruned.
- Web pages are fetched by the Mac. Because the tablet can ask for any address, the Mac refuses anything that is not a
  public web site: private, local, link-local and tailnet addresses (in every spelling), other ports than 80/443,
  addresses with a user name, non-web schemes. Each redirect is checked again, the connection is made to the address
  that was checked, https never falls back to http, at most 5 redirects, 2 MB, 15 seconds. No cookies, tokens or proxy
  settings of the Mac are sent.
- Only the tablet's device token may call these six routes. The iPad Control token and the hook token are refused. The
  routes exist only on the pinned TLS listener and on loopback, like the rest of the e-ink API.
- One extra route, `POST /api/eink/v1/apps/health`, answers only on this Mac with the Mac's own hook token; it is what
  `scripts/textapps-preflight` asks. It is not forwarded by the gateway.

## 7. Speed

Typing and paging are drawn by the tablet itself and never wait for the Mac: a key's character is scheduled within
100 ms, as a small partial refresh of the changed pixels only. There is no animation, no blinking cursor and no periodic
full refresh; an owed clean refresh waits for 3 quiet seconds with no finger on the screen. Unchanged data repaints
nothing. Measured on the build machine (not on the panel, not over a real network): see the report's timing samples.

## 8. Recovery

| You see | Meaning | Do |
|---|---|---|
| *the text apps are not set up on this Mac* | `textapps-setup enable` not run for the service's folder, or Matrix not restarted | section 2 |
| *The Mac has not allowed … to read Messages* | Full Disk Access missing for the service's `node` | section 2 |
| *The Mac has not allowed … to control Messages. Nothing was sent.* | Automation permission missing | section 2 |
| *Messages on the Mac cannot address this conversation … Nothing was sent* | Messages does not know the chat under the database's identifier | reply from another device; run the preflight and note "can address N of M" |
| *This version of the Messages database is not supported* | macOS changed the database | nothing is shown rather than a partial list; update Matrix |
| *Delivery uncertain* | the result of a Send is unknown | check Messages elsewhere; tap **OK, checked** |
| *Messages is unavailable on the Mac: the send ledger is corrupt…* | `send-ledger.jsonl` is damaged | Web keeps working. Inspect the file; move it aside only if you accept that sends recorded in it could be repeated by a tablet that still holds them |
| *…state directory is in use by another running Matrix process* | a second Matrix is running on the same folder | stop one of them. The lock is released by macOS when its process ends; `owner.lock` is never deleted by hand |
| *…owner.lock is not a valid lock file* | the lock file was damaged or replaced | Web keeps working. With Matrix stopped, inspect the file and remove it; the next start makes a new one |
| *OFFLINE* / *No answer from the Mac* | the Mac is asleep or unreachable on both routes | wake the Mac; tap Refresh. Drafts are kept |
| *This tablet is no longer paired* | its token was revoked | `scripts/rm2-install install` again |
| Web: *asked for a human check*, *requires signing in*, *only through JavaScript* | the site cannot be read anonymously as text | use another device for that site |

## 9. What was tested, and how

- `tests/textapps_acceptance.py` runs fifteen system cases against the production server code, router, Mac reader, send
  path, web fetcher, extractor, gateway, tablet client and installer. Only the outside world is replaced: generated
  SQLite databases instead of your Messages database, a recorder instead of `osascript`, local servers instead of the
  internet (through the fetcher's DNS and connection boundary), an in-memory panel instead of the e-ink screen, and a
  sandbox folder with stand-in `ssh`/`scp` instead of the tablet.
- Message bodies stored only as `attributedBody` are decoded by a bounded reader for one shape (an archived
  `NSAttributedString`/`NSMutableAttributedString` holding an `NSString`/`NSMutableString`). The test fixtures for it are
  produced by macOS's own archiver on the test machine. Anything else shows as *unsupported message*.
- The database layout tested is the one the reader requires (tables `chat`, `handle`, `chat_handle_join`, `message`,
  `chat_message_join`, `attachment`, `message_attachment_join`, with the columns listed in
  `server/lib/textapps/messages-mac.js`), with and without `chat_message_join.message_date`.
- Not tested, because the build cannot reach them: your Messages account and database, the permissions of the real
  launchd service, whether Messages accepts `chat id` for your chats on your macOS, the physical screen and touch, real
  networks, and the gateway on your server.

## 10. Hardware checklist

1. `scripts/textapps-preflight` exits 0; the `Matrix service:` lines show the database readable and "can address N of N".
2. AppLoad shows Matrix, Messages and Web; each opens its own screen; Matrix still works as before.
3. Messages: the list matches Messages on the Mac; two chats with the same name are told apart; a thread drags to earlier
   messages and back; a photo shows as `[photo]`.
4. While you use the tablet, the Mac's frontmost app, keyboard and mouse are untouched; Messages does not come forward.
5. Keyboard (keys placed as on an iPad; `!` and `?` are Shift + `,` and `.`): letters, Shift, digits, punctuation, space,
   delete, Return (new line) are comfortable to hit and readable;
   typing shows no full-screen flash.
6. With a consenting person: one Send to a one-to-one chat and one to a group arrive once, in the right chat, with the
   exact text. Return never sends. An empty draft cannot be sent.
7. Type a draft, leave the app, sleep the tablet, come back: the draft is there, marked Not sent.
8. Web: search, open a result, follow a link, Back returns to the same place; a long page drags to its end.
9. Put the Mac to sleep: both apps say OFFLINE or STALE, keep their text, and recover with Refresh after the Mac wakes.
10. On a hotspot, after upgrading the gateway: status reads `LIVE · travel-gateway`; reading, search and one consented
    Send work; with the Mac asleep the error says the road route answered but the Mac did not.
11. `rm2-install remove-app --app web` removes Web only; `uninstall` removes everything; a reboot returns to stock.

## Typing from a Mac laptop

With laptop control installed (see [RM2_INPUT.md](RM2_INPUT.md)) the pointer
can be pushed off the laptop's screen edge onto the tablet to pick a
conversation, a result or a link, and the laptop keyboard types into the
Messages reply box and the Web field. Enter is a newline in Messages and Go in
Web, Cmd+Enter sends or goes, and both use the same guarded send and the same
durable intent a tap does. Touch always wins: a finger on the tablet ends
laptop control.
