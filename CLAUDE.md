# CLAUDE.md

## What is this?

A self-hosted MCP server that launches Claude Code Remote Control sessions on a remote
development server over SSH, and holds conversations with them. Nine tools:
`start_session`, `send_prompt`, `get_reply`, `interrupt_session`, `resume_session`,
`list_sessions`, `disconnect_session`, `stop_session`, `list_projects`. Protected by OAuth 2.1 with
credentials derived from `MCP_SECRET`.

## Stack

- Node.js 24 (ESM; `.nvmrc`, same as the image and CI), one file of server code: `server.js` (importable: it only exits on missing
  config and listens when run as the entry point, so the tests can load it), plus `credentials.js`, the OAuth
  client credentials (imported by the server, and a script that prints them)
- `@modelcontextprotocol/sdk` — MCP protocol, OAuth handlers, Streamable HTTP transport
- `ssh2` — SSH client
- `express` — HTTP server
- `zod` — schema validation

## Project structure

```
server.js          — All server code (OAuth provider, SSH helper, MCP tools, Express app)
credentials.js     - client_id / client_secret from MCP_SECRET; `node credentials.js` prints them
test/              — Unit tests (node:test) of the pure parts, with pane fixtures
scripts/e2e.mjs    — End-to-end check of every tool against a local instance
eslint.config.js   — Lint config (recommended rules)
package.json       — Dependencies; `npm run verify` = check + lint + test
Dockerfile         — Container build
k8s/deployment.yaml — Example Kubernetes manifest
.github/workflows/ — CI/CD to ghcr.io
```

## Running locally

```bash
cp .env.example .env   # fill it in
node --env-file=.env server.js
```

## Key design decisions

- **SSH, not a sidecar / `kubectl exec`** — the MCP is a standalone deployment that
  reaches the dev server over SSH, which keeps it portable to any host (VM,
  bare-metal, pod with sshd), not just Kubernetes.
- **tmux workaround** — `claude --rc` requires a TTY and has no headless mode.
  Each session runs inside a detached `tmux` session named `rc-<id>`.
- **State on the home volume, not /tmp** - per-session files live in
  `~/.claude-rc-mcp/<id>.{meta,url,log,prompt,sys,send,pending,sent,tr,debug,yield}` on the dev
  server (`<state>` below). A container restart wipes /tmp, and the transcripts
  under `~/.claude` survive it, so the pointer to them has to survive too:
  `meta` (mode, dir, name, conversation id, bypass) is what a resume relaunches
  from. The directory is resolved to an absolute path once per process
  (`stateDir()`) so it interpolates like a literal.
- **One launch shape** — every session is `claude --rc <name> ["<prompt>"]`
  (`--rc` is the short form of `--remote-control [name]`): a single interactive
  session with Remote Control enabled, empty without a prompt - "open me an RC
  session on X" - and working on it with one. It stays open after the task.
  The Remote Control server form, `claude remote-control` (no initial prompt,
  `--spawn` for worktrees, its sessions spawned as separate processes so its
  pane is not a chat), was launched without a prompt until 1.3.0 and is no
  longer: it never archives its sessions (see below), so it could not be
  closed cleanly. `interactive` and `worktree` stay accepted and ignored for one
  version, like `forget`; `SPAWN_WORKTREE` is no longer read. Records of `mode:
  "server"` left by older versions are still listed and closed (`closeServer`).
- **Prompt never touches a shell parser** — it is base64-encoded in Node,
  decoded into `<state>/<id>.prompt` on the server, and read back inside the
  tmux command as `"$(cat …)"`. That is why prompts can hold quotes, `$(…)`,
  backticks and newlines without any escaping logic, and why the `NAME_RE`-style
  validation used for `name`/`path`/`id` is not needed for it.
- **pipe-pane, not `tee`, in prompt mode** — an interactive session checks
  whether stdout is a TTY; behind `| tee` it falls back to `--print` and exits
  with "Input must be provided…". So the pane runs `claude` directly and the log
  is captured with `tmux pipe-pane`. The pipe is detached once the session is up:
  it mirrors every TUI redraw and would otherwise grow without bound.
- **URL from the status file, else the pane** — the interactive TUI draws the
  URL in chunks split by cursor-positioning escapes, so `stripAnsi` on the raw
  log yields a mangled URL (a dropped character); `tmux capture-pane` renders it
  correctly. That is only the fallback: the status file (below) names the Remote
  Control session outright, and it is the only source trusted after a resume,
  whose pane redraws a history that may contain other session links. The
  resolved URL is written to `<state>/<id>.url` so `list_sessions` reports it
  without re-parsing.
- **Sessions auto-terminate, records do not** - because the pane runs `claude`
  directly, the `tmux` session ends when `claude` exits: no zombie tmux sessions.
  The record in `<state>` stays, and `list_sessions` shows the session as not
  running and resumable until `SESSION_RETENTION_DAYS` after its transcript was
  last written.
- **Expiry closes, it does not just forget** - past `SESSION_RETENTION_DAYS`,
  `list_sessions` closes a session exactly like `stop_session` (resume, clean
  exit, archive confirmed in the debug log) before its record goes, so nothing
  leaves the list unarchived (`expiryAction` decides, `expireSession` does it).
  It runs in the background of the listing, a resume being far slower than a
  listing; meanwhile the record carries `expiringSince`, which makes a later
  listing finish the job if this server restarted halfway through (the resume
  rewrites the transcript, so its age no longer says it expired). The next
  listing reports what was closed (`expiredReports`, in memory). A record that
  was archived when it was disconnected is simply forgotten. One that cannot be
  archived from here - archive failed (`archiveFailed` in `meta`, not retried
  on its own), transcript gone, a legacy server, no metadata - stays listed as
  NOT archived with its URL until `stop_session` removes it; only a record with
  no URL (never connected) is dropped at once.
- **Closing archives, and says so** - `stop_session` (record removed) and
  `disconnect_session` (record kept, `archivedAt` in `meta`) end a session the
  same way: `tmux kill-session` hangs up the terminal, and on SIGHUP the CLI
  shuts down in order, which is when its Remote Control bridge archives the
  session at claude.ai/code (a resume unarchives it, same URL). A SIGKILL - a
  container restart - skips that, so nothing is archived. The only record of the
  archive is the CLI's debug log, hence `--debug-file <state>/<id>.debug` on
  every launch, read for `[remote-bridge] Torn down (archive=<status>)`. No
  record, or a failure, gets one round of resume-and-end-again; then the reply
  states the outcome, with the URL to archive by hand if it is still unconfirmed.
  Both wait until the process is gone (SIGTERM, then SIGKILL, only if it hangs)
  and remove status files left under the tmux session's name. There is no CLI
  command or supported API to archive a session from outside.
- **A Remote Control server is not archived** - `claude remote-control` keeps
  its environment on shutdown ("Skipping archive+deregister to allow resume"),
  and its spawned sessions do not archive themselves either - which is why it is
  no longer launched. Closing a legacy one, `stop_session` reports it as not
  archived, with the URL. It gets a SIGTERM of its own
  before the tmux session goes: a hangup kills the `tee` it writes to, and the
  server then dies halfway through its shutdown, without marking its
  environment offline.
- **Folder trust is checked first, and only answered on request** - until its
  folder trust dialog is answered, a session has no status file, no transcript
  and no Remote Control, and `--dangerously-skip-permissions` does not skip it.
  `launchConversation` applies Claude Code's own rule first (`trustedBy`: the
  folder or one above it accepted in `~/.claude.json`, but inside a git
  repository only up to its root) and launches nothing for an untrusted folder.
  `trust_folder` launches anyway and answers the dialog in the TUI - Down, read
  the pane back until "Yes, I trust this folder" is selected, then Enter - so the
  CLI records the trust itself; writing `~/.claude.json` from here would race
  the running CLIs that rewrite it.
- **Startup dialogs are reported, never pressed** - a session without a status
  file whose pane bottom shows the trust dialog (by its options, as whole
  lines) or a selector's "Enter to confirm · Esc to cancel" hints is `dialog`,
  in every tool. That dialog opens on "No, exit": the Enter `send_prompt`
  sends would end the session, and Esc exits as well, so neither is pressed.
- **Logfile, not `capture-pane`, for diagnostics** — `start_session` polls the
  logfile, which survives even if the session dies on a startup error;
  `capture-pane` would not. (`capture-pane` is used only to read the URL of a
  live interactive session — see below.)
- **Replies come from the transcript, not the pane** — Claude Code writes every
  conversation to `~/.claude/projects/<slug>/<uuid>.jsonl`, where each assistant
  entry carries an explicit `stop_reason`. So `send_prompt` knows a turn is over
  as a fact, instead of guessing from a pane that stopped changing, and the text
  it returns needs no ANSI stripping or unwrapping. A turn is finished when the
  last main-chain entry is an assistant message with neither a `tool_use` block
  nor `stop_reason: "tool_use"` — both checks are needed, because thinking, text
  and tool_use arrive as separate entries, so a text-only entry can still be the
  prelude to a tool call. Sidechain (sub-agent) entries are skipped: they finish
  mid-turn and would otherwise read as the answer.
- **Conversation id chosen here, transcript found by name** - `start_session`
  passes `--session-id <uuid>` and records it, so the transcript is
  `~/.claude/projects/*/<uuid>.jsonl` without reconstructing the CLI's slug
  rules. Cached in `<state>/<id>.tr`, trusted only while it names that id.
- **The CLI's status file is the live signal** - Claude Code keeps
  `~/.claude/sessions/<pid>.json` per process, and in conversational mode the
  pane pid is claude's. It gives `status` (`busy`, `idle`, `shell` = idle with a
  background shell, `waiting` + `waitingFor` for a question, approval prompt or
  dialog), the current conversation id (a `/clear` changes it, and moves to a new
  transcript file), and `bridgeSessionId` (the session URL). Pids repeat across
  container restarts and a killed process leaves its file behind, so a file whose
  `startedAt` predates the tmux session is ignored (`parseLive`). A process that
  exits cleanly deletes its file, so the conversation id is copied into `meta`
  wherever the status is read (`followConversation`); after a crash, the
  newest file naming the tmux session says which conversation it was last in
  (`lastConversation`), including a `/clear` nothing here saw. Its
  `statusUpdatedAt` is when the status last changed, so `list_sessions` shows
  an idle or waiting session as `(last active 7h ago)`, the same form as a
  stopped one's transcript age: the monitoring routine reads both with one
  pattern, and `ago()` rounds down so a threshold is never reached early.
- **Command output ends a turn too** - a slash command gets no assistant
  message: `/compact` ends on a user entry `<local-command-stdout>…`, dialog
  commands (`/model`, `/cost`) log `system`/`local_command` entries instead, and
  `/clear` writes its entries into the new transcript. Waiting for an assistant
  reply there is what made `/compact` look like it never finished. An Esc ends a
  turn on `[Request interrupted by user]`. Meta user entries (command caveats,
  the "Continue from where you left off." a resume injects) and the synthetic
  "No response requested." after it are not part of a turn; synthetic API errors
  are, since they are how a failed turn ends.
- **A compaction summary is no prompt** - when a turn compacts itself, Claude
  Code writes a `compact_boundary` system entry and then a user entry with the
  summary (`isCompactSummary: true`), tagged `turnOrigin: "human"` and stamped
  with the time of the prompt it summarises (`test/fixtures/compact-summary.jsonl`).
  It opens no turn, so it is left out wherever a prompt or a turn opening is
  found: `mainChain` and `isInput` in Node, and on the dev server
  `latestPrompt`, `LINE_AWK`'s inputs and the `STARTS` read back
  (`lastMatches` with `without`). Taken for the latest prompt, it left a
  session started with a prompt "still working" for good once its turn
  compacted itself.
- **Idle without an ending means cut short** - idle, a status change after the
  turn started, and no ending in the transcript is a turn that was cut off
  (typically by the restart a resume recovers from), reported as such instead
  of "still working" forever. The CLI can flip its status to idle a moment
  before the turn's last line can be read from the transcript, so this is
  believed only on a second poll that sees the same status change: 3 s after
  the first, or 1.5 s when the first came after the wait ended, whatever time
  the wait has left (only the call's budget limits that delay, since a poll a
  few milliseconds later would close no race). With background agents the
  status stays `busy` throughout, so the debug log's `turn <n> end` after the
  turn started says the same, also believed only on a second poll (the log
  line can precede the turn's last transcript entry by a moment); so does a
  later input that opened another turn.
- **`busy` covers background agents too** - the status file says `busy` while
  the main conversation runs a turn *and* while any background agent (local or
  remote agent, teammate, workflow) is unfinished, so a session whose main
  conversation is idle and would take a prompt looks the same as one mid-turn.
  The debug log tells them apart: the CLI logs every main-conversation turn as
  `[engine] turn <n> start` / `turn <n> end`, including notification turns and
  one an Esc cuts short before any output (`ENGINE_RE`, `parseEngine`). The
  CLI rotates the log at 10 MiB into `<id>.debug.1`, so both are read, oldest
  first (`engineLogs`), and both are removed on launch. Without such a line
  the transcript decides: a turn opened after the last `turn_duration` entry is
  running; on a CLI that does not tag turn openings, a last turn with no ending
  is (`mainActivity`, which has unit tests of its own for both paths, and one
  that runs the actual shell fragment over the fixtures). The fallback reads a
  turn an Esc cut short before any output as running, so a turn it infers
  (`inferred`) gets one Esc in `interruptTurn` and no second one, which on an
  idle prompt would open the rewind menu; the prompt then goes in anyway, and
  a turn still running folds it in. With the debug log, busy and no turn
  running is `background`: every main-conversation turn is an engine turn,
  slash commands such as /compact included (seen as `turn 18` in a real log).
  The fallback has no such certainty, so there it is `background` only when
  the last `turn_duration` counted unfinished agents or workflows, and an
  `inferred` turn otherwise. That count (`pendingBackgroundAgentCount` +
  `pendingWorkflowCount`) leaves out remote agents and teammates, and a turn
  an Esc cut short records none, so elsewhere it only words the reply (0 reads
  "background agents or tasks"). A busy session read without engine lines is
  logged once per session (`console.warn`), since that is how a CLI that
  changed them would show. Only the known tags count as from elsewhere
  (`task-notification`, `peer`): an unknown one from a newer CLI is taken for
  a prompt. The state is `idle` / `waiting` / `turn` (with `notification` or
  `yielding`) / `background`. `list_sessions` shows `background` as
  `working in the background: … main conversation idle and accepting prompts`:
  it still starts with `working`, which the monitoring routine reads as busy.
- **A turn waiting in a Yield takes prompts** - Claude Code's `Yield` tool
  ("wait for your background work") keeps the main conversation's turn open
  until a background agent or task reports; a prompt that arrives ends the
  wait (its result: "a message arrived… deal with it… then end your turn"),
  goes in as a `queued_command` attachment, and normally the same turn
  answers it (the CLI can also hold it for the end of the turn, which then
  opens one of its own; the anchor finds it either way). The transcript is no
  signal of the wait: the main conversation's Yield call is often written
  only together with its result (a sub-agent's is written at once). The
  debug log logs every tool call of every agent of the process as `[Stall]
  tool_dispatch_start tool=<name> toolUseId=<id>` / `tool_dispatch_end`,
  without saying which agent. So `yieldSection`, only while the engine says a
  turn is running, takes a Yield of that turn started and not ended and
  `YIELD_SETTLE_MS` old (a sub-agent's call reaches its file a moment after
  the log line), and looks up its owner, kept in `<id>.yield` (another
  agent's at once, the main conversation's once the call is `YIELD_TRUST_MS`
  old; cleared on launch): another
  agent's when its `"type":"tool_use","id":"<id>"` is a sidechain entry of the
  main transcript or is in any other `.jsonl` under the projects folder
  written since it started, its own `subagents` folder first (agents started
  before a /clear keep theirs in the old conversation's folder; a transcript
  that only quotes the id does not match the structural form). The owner
  lookup is what decides; as a second net, `waitingInYield` wants the end of
  the main transcript not to contradict it: nothing written since the call
  started, and no tool call of this turn left without a result but Yields -
  which only helps when the CLI wrote that call before it ended, not always
  the case. Left open: the main conversation busy (on the API, or in a tool
  not written yet) while an agent whose transcript is outside the projects
  folder waits in a Yield; a prompt then is queued and folded in, and still
  found. Between two Yields, and for a call under `YIELD_SETTLE_MS`, the turn
  is Esc'd as in 1.5.0. Two log rotations during one wait lose its start line, and
  a CLI that stops writing `[Stall]` lines makes it fall back silently to a
  running turn (Esc before a prompt), as in 1.5.0. Such a turn
  is a taker (`takesPrompt`, like a notification turn): no Esc before a send,
  except for a slash command, which nothing shows ending a wait; and
  `interrupt_session` Esc's it as before. `list_sessions` reads it as
  `working in the background: background agents or tasks running, main
  conversation waiting on them and accepting prompts` (the last turn's agent
  count predates the agents this turn started).
- **Notifications open turns of their own** - when a background agent (or
  shell) finishes, the CLI injects a user entry with `origin.kind:
  "task-notification"` (`turnOrigin: "task_notification"`) and runs a turn on
  it; prompts carry `origin.kind: "human"`, and untagged entries (older CLIs)
  count as human (`isHuman`). A message another agent sends (`SendMessage`)
  opens a turn as well, on a user entry marked `isMeta` with `origin.kind` and
  `turnOrigin` "peer", which the chain keeps for that reason (`opensAsOther`);
  `turnOrigin: "sdk"` (`claude -p`) is a prompt. Inputs written milliseconds apart (a prompt and a
  notification dequeued together, the two notices a stop sends) make one turn
  (`opensTurn`, `BATCH_MS`); a prompt right after another with no reply in
  between is a new turn, since the earlier one was cut short.
- **`paste-buffer`, not `send-keys`, for the prompt** — `send-keys` would turn
  every newline of a multi-line prompt into a submit and replay a long prompt
  keystroke by keystroke. `paste-buffer -p` wraps it in bracketed-paste markers
  so the TUI takes it as one block; the Enter afterwards is what submits it.
- **The reply is anchored on the prompt, not the clock** — a turn that was
  already running when the prompt was pasted also finishes *after* the send
  mark, and its answer is not the one that was asked for. So the turn starts at
  the first prompt after the mark (`isPromptInput`: a human input - a prompt or
  a slash command, not a `tool_result`, a command's output, an interrupt marker
  or a notification - or a human `queued_command` attachment), and runs until
  the next input opens another turn; the turns after it are `later`, for the
  notes `get_reply` adds (`afterNotes`: background agents still running, the
  last notification turn, later prompts). No such entry means the prompt has not
  been picked up yet, not that there is nothing to report. `<id>.pending` holds
  the mark, the transcript's size in bytes before the paste (`b<bytes>`) and
  the conversation id, so the reply's anchor is searched from where the turn
  started. `start_session` with a prompt writes the same mark at launch (the
  remote time, `b0`, the new conversation id, and a fourth field `launch`).
  The tag lets a later human prompt typed outside this server (at
  claude.ai/code) take over the anchor: with `launch`, `turnAfter` (`latest`)
  answers the latest prompt, as it does without a mark, where a mark of
  `send_prompt` keeps the first prompt after it. A record of 1.5.1 holds a line
  count (`lines`), turned into an offset by `head -n | wc -c` (that branch of
  `locate` can go once no 1.5.1 marks remain: each `send_prompt` and each
  `start_session` with a prompt writes the new form); one with the time
  alone has its anchor searched from the latest human prompt, as without a
  mark. Nothing is ever searched by time: a real transcript is not in time
  order (thousands of main-chain lines older than a line before them). A read
  that covers everything since the mark (`fromPaste`) takes
  "no prompt in view" at face value: a notification turn can end in it before
  the queued prompt comes out. The notes after an answer cover what was read
  by the time it was found. The send mark has milliseconds, since the first
  prompt after it is the anchor.
- **The transcript is read in byte ranges, never from its start** - a reply's
  window starts at `since`, else at the anchor, and the pages a call reads
  follow what was written after that point, whatever the size of the session
  (one real transcript is 61 MB). Offsets are bytes, which never move in a file
  that is only appended to, and need no `wc -l`: `stat -c %s` gives the end.
  `locate` runs once per call: it finds the anchor's search start (the mark's
  offset; for a 1.5.1 mark, its line count counted forward; for a `launch`
  mark, a mark with the time alone or none, the latest human prompt, read back
  from the end with `tac`, `latestPrompt`) and the window's start (`since` when
  its line checks out, `exact`, else the anchor, with the blocks then filtered
  by the time of `since`, `sinceTime`); reads back stop at `LOCAL_SCAN_BYTES`
  (64 MiB), and a reply whose start lies further back says that earlier text is
  left out (`capped`). Every read back (`backRead`) leaves out a last line not
  whole yet, which tac would glue to the line before it, and is done again,
  at most 5 times in all, when `stat` says the file grew under it: a line
  written during the read would shift every offset it counts from the end.
  `AWK` is mawk where it is installed, else awk, with `LC_ALL=C` either way
  (byte-based `length`). Then each poll reads one page, `[cursor, end)` capped at
  `MAX_READ_BYTES`, through `LINE_AWK`: each line comes out
  as "<offset> <timestamp> <json>", and a line over `BIG_LINE_BYTES` that
  nothing reads in full (a tool result, a tool call without text, a
  sub-agent's entry, metadata) as a stub with what the turn logic needs, so a
  long tool output costs a few bytes; `api-request` lines are dropped. The page
  ends at the range's end, or at the start of a last line not whole yet (still
  being written), which the next page reads again; one line longer than a page
  is skipped. The read never moves back. Pages follow one another with no
  pause, and nothing is judged until the read has caught up with the file
  (else a long turn's first page would read as cut short), within
  `READ_BUDGET_MS` past the deadline, except that an ending in view with
  the size limit's worth of blocks already read (`buildProgress(...).rest`;
  `waitForReply` takes `sent` for it) ends the call: the reply is cut there
  anyway, and its `since`, the last block given, is where the next call reads
  on, so the rest of the file is not read in this call (`afterNotes` then
  words the count of later turns as "at least": `partial`, the cursor short
  of the file's end, as after a read the call's time cut short); only the entries a turn is judged on are
  kept, through `compactEntry` (tool inputs and results, the top-level
  `toolUseResult`, thinking bodies dropped). Reads that stay bounded but do not follow the new text, and why:
  when the window starts after the anchor, `locate` reads `[anchor, window)`
  once per call on the dev server in index form (`idx`: only the inputs that
  open turns, turn-closing entries, the entry before each input, and one
  `@TOOLS <offset> <calls> <agents>` line per run of tool calls between two
  inputs, `tools`), because the turn logic needs where the anchor's turn ended
  and later turns began, and how each ended: a read that stopped short of the
  anchor could miss such a start and take a later turn's ending for the
  answer. What it sends back follows the turns in that range, whatever their
  tool calls (a stub per call was 2.18 MB per call for a turn 55 MB long), and
  the scan itself is mawk over the range (a real 55 MB file in about 70 ms
  from the page cache, 0.5 s from disk). The activity line counts the calls before the window from
  `tools`, within the turn's bytes, and those in the window from its entries.
  The last turn-opening and turn-closing entries, for
  `mainActivity` and the agent count, are read back from the end with `tac |
  grep -m 5` (`lastMatches`), at most 64 MiB; the Yield owner lookup searches
  the last 64 MiB of the main transcript, and still greps whole the other
  transcripts written since the wait began, as before. The whole call (resume,
  Esc, locate, wait and paging) ends by `MAX_CALL_MS`, 150 s after it began
  (`waitBudget`, `budgetEnd`): no read of the transcript starts after it
  (checked before `locate`, before every poll, the first one and the one after
  a /clear included), and every read's SSH timeout is `min(30 s, time left +
  5 s)` (`pollTimeout`), so a call ends within 155 s. A resume or an Esc is
  not cut by the budget (each of its steps has a timeout of its own): one that
  alone outlasts the 150 s makes the call end right after it, with nothing
  read. claude.ai cuts a tool call after about 170 s, and the reply of a cut call is
  lost; `wait_seconds` is capped at 150 for the same reason. A read that times
  out ends the call with what the reads before it saw (`timedOut`), as "still
  working", or as the outcome when those reads had found the turn's ending
  (its `since` passes the answer, so the answer has to be in the reply),
  never as an SSH error. What the budget left unread
  (`readTo` below `fileEnd`) is said, and the reply's `since` points at the
  last entry read, so the next call reads on from there.
- **What the main conversation wrote comes back while it works** - a session
  can write a question mid-turn and carry on for an hour, so `get_reply` and
  `send_prompt` give, before the outcome, the blocks after `since`
  (`progressItems`): the text of each main-chain assistant entry (the CLI
  writes one content block per entry; an entry with several text blocks is one
  block here), and each prompt this server did not send, as one line. A block
  is marked by the turn it is in: none for the anchor's turn, `notification
  turn`, `message from another agent`, `later prompt`, or `before the prompt`
  for text before the anchor that a `since` from before it reaches. Tool
  calls, tool results, thinking and sidechains are never blocks. The anchor's
  own part (its final answer, a command's output or an API error,
  `answerEntry`) is no block either: once the turn has ended, it comes in its
  own place, after the blocks before it and before those of the turns after it
  (`Reply from session`, cut at `MAX_REPLY_CHARS`), whenever it is after
  `since`, outside the size limit, as in 1.5.1, so a client that never pages
  still gets it; the blocks the limit cut are counted, in a line before the
  answer and a notice after it, and the `since` points at the last block
  given, with the answer's flag (`!<offset>`, see below), so the next call
  gives them and says the answer was returned (`answer: "returned"`) instead
  of giving it again: pages of a long turn carry the answer once in all. At
  or before `since` it is "returned before", and an API error is then no
  error reply: nothing about it is new. The endings of later turns are always blocks; a note
  (`afterNotes`) only counts the later turns that have entries after `since`
  (`afterSince`: past its position, or the entry it cut a block in; later
  than its time when the position did not check out; all without one) and
  names their mark. Each reply carries at most `MAX_PROGRESS_CHARS` of
  blocks, counted as rendered (`renderShown`: each with its time stamp, marks
  and separator; the status and activity lines, the notes, the final answer,
  the pane and the `since` line come on top), oldest first; the first block
  is always given, cut between characters (`cutText`) when it is longer than
  the whole limit. Every reply opens on `Session "<id>" status:
  <statusWords>`, the words `list_sessions` uses (the error replies too, where
  the state is known: `stoppedStatus` for a session not running, which says
  "being closed for good" or "NOT archived" where `expiryAction` does, also for
  one that exits during the call), and an activity line (`activityLine`)
  follows: how long the anchor's turn has run, its tool calls, and its
  background agents. While it runs: those it launched (an agent call whose
  tool result's `toolUseResult` says `isAsync` / `status: "async_launched"`,
  the CLI's default with no flag in the input, or whose input has
  `run_in_background`; the transcript stubs keep the call id and that marker,
  and a call before `since` without either comes back as `@AGENT` for its
  result in the window), and the count the CLI
  recorded when the turn before it ended (the last `turn_duration` before it,
  read back from the end once per call, with the newer ones from the pages);
  once it ended, those running now. A turn another input superseded is over,
  whatever the session is doing now. The turn's age is measured against the
  dev server's clock from the same poll (`date -u`), as the send mark is,
  since its timestamps are the dev server's. `list_sessions` reads that clock
  in its own shell (a `NOW` line) and uses it for "last active" and for the
  expiry age, for the same reason.
- **The client keeps the read position, as `since`** - nothing about what a
  client has read is kept here: each reply ends on `since: <position>`, and the
  client passes it back. A position is `<time>@<offset>` (the entry whose line
  starts at byte `<offset>`, and all before it, were returned), or
  `<time>@<offset>+<chars>` (only the first `<chars>` characters of that
  entry's text were: one block longer than a whole reply), `<time>` being that
  entry's timestamp as `LINE_AWK` reads it (`parseSince`, `formatSince`). The
  offset makes ties exact: entries written in the same millisecond have
  distinct positions. It is taken only when the byte before it is a newline
  and the line at it still has that time (else, as after a /clear, the
  transcript is not the one it was taken in); otherwise, and for a bare time,
  the window starts at the anchor and the blocks later than the time are
  given. A position may end in `!<answer offset>`: the final answer (or
  command output, or error) whose line starts there was returned, though the
  position is before it; a reply from a position that checks out does not
  give that answer again, and one without the flag does, so a lost reply
  loses nothing. The reply's `since` is the last block given when the size
  limit cut the blocks (flagged when the answer was given or returned after
  it); else the last entry read, blocks or not, so a later call does not
  read again what this one read (after a bare time too: what was read is
  passed, whatever its timestamps); else the `since` passed; else, when the
  call read nothing, the send mark's time, which is before the prompt; and
  with no mark either, `FROM_THE_PROMPT` (`1970-01-01T00:00:00.000Z`), a time
  before any entry, which reads from the anchor as no `since` does. So the same
  call with the same `since` gives the same blocks, a cut call loses nothing,
  and a repeat with the returned `since` gives nothing new. Without a `since`
  that checks out (none, a bare time, or a position that fell back to its
  time), the blocks since the anchor are given (`progressItems` drops what is
  before the anchor's own entry: text a running turn wrote between the paste
  and the prompt it took in; only a position that checks out reads before
  it, as "(before the prompt)" blocks), a read that grows with the turn: the tool descriptions
  tell the client to pass it.
- **The prompts sent from here are left out** - the client wrote them, so a
  reply gives only prompts from elsewhere. There is nothing in the transcript
  that tells them apart: a pasted prompt and one sent from claude.ai/code or
  typed in the terminal are all `origin.kind: "human"`, `promptSource:
  "typed"` (a long paste is wrapped in `<pasted_content>`, a short one is not).
  So each prompt this server puts in is recorded in `<id>.sent` (`send_prompt`
  appends, `start_session` with a prompt writes the first line; the last
  `SENT_LOG_LINES` are kept) as its remote time and the digest of its text
  normalised as the transcript shows it (`promptKey`: the pasted-content
  wrapper dropped, a slash command as "/name args" with no plugin prefix, as
  the transcript logs `/plugin:skill` for what was sent as `/skill`, white
  space collapsed). A
  prompt whose digest is there is the client's; any other is printed as one
  line of at most `PROMPT_LINE_CHARS`, marked `prompt from claude.ai/code or
  the terminal`, since the two cannot be told apart. Sessions from before the
  log count their `<id>.send` and `<id>.prompt` too. A prompt from elsewhere
  with the very same text as one sent from here is left out as well.
- **A prompt pasted into a running turn is folded into it** - the CLI queues
  it; at the turn's next tool boundary it becomes a `queued_command` attachment
  (`{type, prompt, commandMode: "prompt", origin: {kind: "human"}}`) in that
  turn, whose answer is then the answer to it; a turn with no tool call left
  finishes first, and the prompt is dequeued as a user entry of its own. Either
  way the anchor is found. That is what makes a prompt that lands just as a
  notification opens a turn safe (`isQueuedPrompt`).
- **One turn at a time: interrupt, then send** - a turn the user started is
  superseded by the new prompt, and a dialog would swallow the paste, so
  `send_prompt` presses Esc first when the main conversation is `waiting` or in
  a `turn` (`interruptTurn`), once, and again only if it plainly did not take
  after 4s, because a second Esc on an idle prompt opens the rewind menu.
  Background agents survive the Esc. Not for `background` (the main
  conversation is free) nor for a turn a notification or a peer message
  opened: the prompt goes in without an Esc and that turn answers it, where an
  Esc would cut short the main conversation's work on the agent's result. Nor
  for a turn waiting in a Yield: the prompt ends the wait, which an Esc would
  only cut short, and is normally answered in that turn (a slash command
  still gets the Esc). A
  notification turn that opens as the interrupted turn ends gets no Esc either
  (`stillRunning` with `takers: false`).
- **An early Esc hands the prompt back** - an Esc that catches a turn before
  its first output leaves no ending in the transcript and puts the prompt back
  in the input box, where the next paste would be appended to it. So after an
  Esc, the prompt of a last turn with no assistant entry at all
  (`restoredDraft`; the turn may also hold a notification that came with it) is
  erased from the box with ctrl+u / backspace pairs counted from its length
  (`clearDraftPairs`; both keys do nothing on an empty box), sent with
  `send-keys -N`, since one send-keys command takes some 1,500 keys at most; a
  failure is an error, so nothing is pasted on top. ctrl+l (`chat:clearInput`)
  only clears the screen, and ctrl+s (`chat:stash`) would bring the draft back
  after the next prompt.
- **interrupt_session stops background agents with the CLI's own shortcut** -
  ctrl+x ctrl+k, twice within 3s (`stopBackgroundAgents`), as there is no other
  way from outside; `keep_background_agents` skips it. It stops agents and the
  shells they started, keeps the main conversation's background shells, empties
  the prompt queue, turns off Artifact comment auto-replies for the rest of the
  session, logs `system`/`agents_killed` and opens a notification turn; each
  notification turn (by its engine turn number) gets `NOTIFY_GRACE_MS` before
  an Esc, and a turn someone's prompt opens meanwhile (read so on two polls of
  the same turn) is left alone and the stop reported as unconfirmed, as is a
  session that exits or loses its status file. Done when the main conversation reads idle
  twice in a row, or failed after `STOP_WAIT_MS`. The shells that ended and
  those still running are a diff of the claude process's own `bash -c … eval
  '<command>'` children (`ps --ppid`) before and after (`parseShells`; the CLI
  quotes a `'` inside the command as `'"'"'`, and the `< /dev/null` is not
  always there); the ended ones are normally the agents' own, and the reply
  words it that way.
- **SSH output is decoded as a stream** - `setEncoding("utf8")` on the exec
  stream: decoding each chunk on its own mangles a character split across two
  chunks, and the transcript line holding it is then dropped as broken JSON.
- **Not running is recoverable** - `send_prompt` / `get_reply` resume a disconnected
  or crashed conversational session first (`openConversation`): `claude --rc <name>
  --resume <uuid>` in a tmux session of the same name, so the id and even the
  claude.ai/code URL stay the same. A resumed session that opens on a dialog is
  reported, not Esc'd.
- **System prompt on every launch** - `--append-system-prompt` carries a fixed
  note (`RC_SYSTEM_PROMPT`) plus `APPEND_SYSTEM_PROMPT`. The note exists because
  a bracketed paste reaches the model wrapped in `<pasted_content>` tags, which
  Claude Code's own system prompt says to distrust unless the user's own message
  vouches for them; a prompt from here is nothing but that, and was refused once
  right after a `/clear`. A raw paste avoids the tags only below ~800 bytes and
  brings back TUI shortcuts (`!` shell mode, tab, `@` autocomplete swallowing
  the Enter), so the paste stays bracketed. The CLI snapshots a conversation's
  system prompt until it is compacted, so resumes pass it again.
- **Unknown MCP session ids get a 404** - transports live in memory, so a
  restart forgets them while claude.ai still holds the ids. Handing such a
  request to a fresh transport got a 400 "Server not initialized", and a
  claude.ai chat open across the restart failed its tool calls; the spec's
  404 tells a client to initialize again.
- **Records are only judged on a lookup that worked** - `list_sessions` acts on
  a stopped session whose transcript is gone, so the shell echoes
  the conversation id it searched for and Node checks it against `meta`: a
  record the shell failed to parse is kept (JSON with spaces once wiped all of
  them).
- **Section markers carry a nonce** - multi-part SSH output is split with
  `sshSections`, whose markers include a random nonce per call: a pane or
  transcript showing this very file would contain any fixed marker.
- **The send mark is stamped by the remote host** — it is compared against
  timestamps written by the session, so a container clock a few seconds ahead of
  the dev server would place it in their future and the reply would never be
  recognised. `date -u` on the server, echoed back over SSH.
- **Questions and approval prompts are reported, not waited out** - a session
  stalls mid-turn on the tool-approval box (without `bypass_permissions`) or on
  an `AskUserQuestion`, so `send_prompt`/`get_reply` report the status file's
  `waiting` (with the session URL and pane) instead of burning the timeout. When
  the status file cannot be read, a regex on the pane is the fallback: it wants
  the question *and* the numbered list that follows, including the box-drawing
  characters `capture-pane` renders around them.
- **Unique session ids** — `start_session` appends a random suffix
  (`rc-<name>-<random>`) so reusing the same `name` never collides.
- **OAuth 2.1 file-persisted** — tokens stored in `TOKEN_STORE_PATH` via `TokenStore`.
  Single-instance store; clients survive pod restarts if the path is on a volume.
- **Fixed client credentials** — `client_id` / `client_secret` derived from
  `MCP_SECRET` via SHA-256 (`credentials.js`). No dynamic registration:
  `/register` is not served, so the credentials are pasted by hand into the
  connector's settings.
- **Credentials never reach the logs** - pod logs are read by more people and
  tools than the secret, so no `console.*` call names `client_id` or
  `client_secret`, in whole or in part. Errors that quote their input are
  logged by type only: a body parser's error quotes the request body (a
  `/token` body holds `client_secret`), so the last Express error handler logs
  method, path, status and `err.type`, and a token store that does not parse is
  logged by the error's name. `kubectl exec -n claude-rc-mcp-ns
  deploy/claude-rc-mcp -- node credentials.js` prints them in the caller's
  terminal from the pod's own `MCP_SECRET`, so the secret is never typed.
  `test/credentials.test.js` runs a server with a dummy secret through the
  OAuth flow and broken requests and checks its output for an 8-character
  prefix of each.
- **Rotating `MCP_SECRET` revokes everything** — on startup the token store drops
  codes and tokens issued to the previous `client_id`.
- **Shell-injection hardening** — `name`, `path` and `id` are strictly validated
  before being interpolated into SSH commands.
- **Opt-in bypass permissions** — `start_session` accepts a `bypass_permissions`
  flag that appends `--dangerously-skip-permissions` to the `claude --rc`
  invocation. It is off by default and must be set explicitly per call; the
  response header surfaces `bypass: on` so the choice is visible.
- **Server-level instructions** — the `McpServer` is constructed with an
  `instructions` string (`SERVER_INSTRUCTIONS`) that the SDK delivers to the
  client at `initialize` time. It tells the model when to reach for these tools
  (trigger phrasings, ordering rules: `list_projects` → `start_session`,
  `list_sessions` before reusing/duplicating, etc.), which words map to
  `stop_session` (close / archive) and `disconnect_session` (keep resumable),
  and which behaviours need explicit user consent (`bypass_permissions`,
  `trust_folder`, `stop_session`, `disconnect_session`). Tool
  descriptions echo the same cues so they fire even if the client truncates the
  server instructions.

## Common tasks

### Add a new tool
Add another `server.tool()` call inside `createMcpServer()`. Write the tool
description with *trigger phrasings* the user might say, not just what the tool
does — that is what the model reads to decide when to invoke it. If the new
tool changes the recommended order of operations, update `SERVER_INSTRUCTIONS`
too so the guidance stays consistent.

### Change OAuth token expiry
In `OAuthProvider.exchangeAuthorizationCode()`, change `expiresIn` (default 86400 = 24h).

### Test locally
```bash
npm run verify   # node --check + eslint + node:test; all must pass
curl http://localhost:3000/health
curl http://localhost:3000/.well-known/oauth-authorization-server
```

To exercise the tools end to end, run the server against the dev server with a
pre-seeded `TOKEN_STORE_PATH` (`{"tokens":{"t":{"clientId":"<id>","scopes":[],"expiresAt":9999999999999}},"codes":{}}`,
where `<id>` is the instance's own client id - the `client_id` line of
`node credentials.js` with the instance's dummy `MCP_SECRET` in its environment -
since a token for any other client id is revoked at startup) and call it with the SDK's `Client` + `StreamableHTTPClientTransport`, passing
`Authorization: Bearer t`. Its SSH target is the dev server itself
(`SSH_HOST=127.0.0.1`), so it needs a key in `~/.ssh/authorized_keys`; the
production key is not on the dev server, so use a throwaway one limited to
`from="127.0.0.1"` and remove it afterwards. Point `CLAUDE_BIN` at a wrapper that does
`exec claude --model haiku "$@"` to keep turns cheap, and use a throwaway
project, trusted once by hand (the trust dialog blocks a fresh directory).
Give the instance its own `REMOTE_STATE_DIR` (the e2e expects
`~/.claude-rc-mcp-e2e`): sharing the real one, its expiry would close the real
sessions, and production's would touch the test ones.
`scripts/e2e.mjs` does all of that against such an instance (`npm run e2e`, on
the dev server, with `CLAUDE_BIN` set for the blocked-session scenario): every
tool, closing running, busy and dead sessions with no tmux, process or status
file left, the trust scenarios, expiry (archived, forgotten, flagged; a session
killed with `kill -9` first gets one turn, since `--resume` reopens only a
conversation that holds messages), background
agents (`background`: a real sub-agent waiting on a shell of its own, next to a
background shell of the main conversation - a prompt while it runs, an Esc it
survives, a prompt handed to a notification turn, `get_reply` after one, and
`interrupt_session` with and without `keep_background_agents`), text a real
session writes mid-turn (`progress`: returned by get_reply before the turn
ends, the same blocks for the same `since` and nothing new for the returned
one, then the answer once and "returned before", the prompt sent from here
never shown and one typed in the terminal shown as one line; the prompt goes
once more when the model skipped its plain-text step), a real Yield
(listed as waiting, a prompt during it answered with no Esc, and
`interrupt_session` on it with and without `keep_background_agents`), and
closing a legacy Remote Control server (a
stand-in that runs and logs like one: a real one would leave an unarchived
session at claude.ai/code on every run). Its sessions are archived at the end;
the `trustFolder` scenario leaves a trust entry for a deleted folder in
`~/.claude.json`. It opens one session at a time (the dev server is short on
memory). A
test project gets auto-memory like any other, so "remember X" style checks leak
across its sessions. Never interrupt or stop the session you are running in:
it is an `rc-*` tmux session too.

## CI/CD

Push to `main` triggers GitHub Actions: builds the Docker image and pushes it to
`ghcr.io/afonsofigs/claude-code-rc-mcp:latest` + an SHA tag.
