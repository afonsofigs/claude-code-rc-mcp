# claude-code-rc-mcp

Self-hosted [MCP](https://modelcontextprotocol.io/) server that launches **[Claude Code Remote Control](https://code.claude.com/docs/en/remote-control)** sessions on a remote development server, over SSH. Designed as a remote connector for [Claude.ai](https://claude.ai), so you can start a coding session on your server from the web or the mobile app — without opening a terminal.

## Why?

A Claude Code session with Remote Control (`claude --rc`) needs an interactive terminal (TTY) on the server. Without this MCP you have to SSH in by hand, start `tmux`, run the command, and only then connect from the app. With it, you just ask Claude.ai *"start a Claude Code session in project X"* and the MCP does the rest.

Sessions are created on demand and live while in use. When one stops (a dev server restart, a crash, `disconnect_session`), its conversation is kept, and the next `send_prompt` or `get_reply` brings it back as it was. `stop_session` closes one for good: ended, archived at claude.ai/code, and forgotten here. The only permanent component is this lightweight MCP server itself.

## How it works

```
Claude.ai / Mobile app / Scheduled tasks
        |
        v  HTTPS + OAuth 2.1 + Streamable HTTP
  claude-code-rc-mcp  (this server)
        |
        v  SSH (key-based auth)
  Remote dev server with Claude Code installed
        |
        v  tmux new-session -d 'claude --rc <name>'
  Remote Control session (ephemeral)
        |
        v  the session phones home to the Anthropic API
  Session shows up at claude.ai/code  ->  you attach to it
```

Once a conversational session is up, `send_prompt` / `get_reply` drive it over the same SSH channel — the prompt goes in through the `tmux` paste buffer, the final answer comes back out of the session's JSONL transcript.

The Remote Control connection itself is **outbound-only** (the server connects to the Anthropic API; no inbound ports). SSH is only the channel this MCP uses to *launch* the process.

> **Note on `tmux`.** `claude --rc` still requires a TTY — there is no `--headless`/`--daemon` mode yet. Running it inside a detached `tmux` session provides the TTY, survives the SSH connection closing, and gives `list`/`kill` of sessions for free. When a headless mode lands, the `tmux` layer can be dropped.

## Features

- **9 tools**: `start_session`, `send_prompt`, `get_reply`, `interrupt_session`, `resume_session`, `list_sessions`, `disconnect_session`, `stop_session`, `list_projects`
- **Two-way**: prompt a session that is already running and get its final answer back, without leaving the chat
- **Progress while it works**: what the session writes mid-turn (a question, a finding) comes back before the turn ends; the client keeps its read position as `since`, so a repeat call loses and repeats nothing
- **Resumable**: sessions that stopped (dev server restart, crash, `disconnect_session`) are listed and picked up again with their full conversation, under the same id and URL
- **Closed means archived**: `stop_session` and `disconnect_session` end the process cleanly, so claude.ai/code archives the session, and report the archive as Claude Code itself logged it
- **Session system prompt**: `APPEND_SYSTEM_PROMPT` adds house rules to every conversational session, e.g. "never use interactive widgets"
- **OAuth 2.1**: fixed client credentials derived from `MCP_SECRET` — no separate user database
- **Persistent OAuth tokens**: issued tokens are written to disk so they survive container/pod restarts
- **Streamable HTTP**: `/mcp` endpoint for remote MCP connections
- **Stateless**: all session state lives on the remote server (`tmux`, plus `~/.claude-rc-mcp`), so the MCP can be restarted or scaled freely
- **Docker**: ready to deploy on Kubernetes, Fly.io, Railway, etc.

## MCP Tools

### `start_session`

SSHes to the server and launches Claude Code Remote Control inside a detached `tmux` session in the chosen project directory, then returns the session URL.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `name` | string | Yes | Short label, shown in claude.ai/code (1-41 chars, `[a-zA-Z0-9_-]`) |
| `path` | string | Yes | Project directory, relative to `PROJECTS_BASE_DIR` |
| `prompt` | string | No | Initial prompt or slash command to run as soon as the session opens |
| `interactive` | boolean | No | Deprecated and ignored: every session is conversational, empty unless `prompt` is given. Removed in the next version |
| `worktree` | boolean | No | Deprecated and ignored: it applied to the Remote Control server form, no longer launched. Removed in the next version |
| `bypass_permissions` | boolean | No | Launch with `--dangerously-skip-permissions`, so the session never waits for tool approvals |
| `trust_folder` | boolean | No | Answer Claude Code's folder trust dialog with "Yes, I trust this folder" if it opens. Only when the user explicitly trusts that folder. Conversational sessions only |

The `tmux` session is named `rc-<name>-<random>`; the random suffix avoids collisions when the same `name` is reused.

**One launch shape.** Every session is a single **conversational** session, started as `claude --rc <name> ["<prompt>"]`. Without a `prompt` it opens empty: *"open me an RC session on `my-project`"* gives you a URL to go and use it at claude.ai/code, and it can also be driven from here with `send_prompt`. With a `prompt` it starts working right away, and stays open when the task finishes, so you can pick it up from claude.ai/code:

> *"Start a session on `my-project` and run `/security-review`"* → the review is already running by the time you open the link.

The persistent Remote Control *server* form (`claude remote-control`, with `--spawn`) is no longer launched: Claude Code keeps a server's environment on shutdown and never archives its sessions, so it could not be closed cleanly. Server sessions recorded by an older version are still listed and can be closed with `stop_session`.

The prompt is never interpolated into a shell command: it is base64-encoded, decoded into `~/.claude-rc-mcp/<id>.prompt` on the server, and read back with `"$(cat …)"`, so no part of it reaches a shell parser.

Conversational sessions also get `--append-system-prompt` with a short note from this server (see [Session system prompt](#session-system-prompt)) followed by `APPEND_SYSTEM_PROMPT`, `--session-id` with a conversation id chosen here, which is how their transcript is found and how they are resumed later, and `--debug-file ~/.claude-rc-mcp/<id>.debug`, the only place where Claude Code records whether claude.ai/code archived the session when it ended.

**Folder trust.** Claude Code asks whether you trust a project folder the first time it opens there, and nothing else happens until that is answered: no status, no Remote Control, no URL - `--dangerously-skip-permissions` does not skip it. Inside a git repository only the repository root (or a folder below it) counts, so a trusted parent folder does not cover the repositories under it. `start_session` checks this first, by Claude Code's own rule, and refuses an untrusted folder without launching anything. With `trust_folder: true` it launches anyway and answers the dialog in the terminal - moving the selection off the default "No, exit", reading it back, then confirming - so Claude Code records the trust itself. Trusting a folder lets its hooks, `.mcp.json` servers and settings run without review, from then on, in every session on the server: set it only when the user explicitly says they trust that folder. A session that is stuck on the trust dialog, or on any other dialog before it starts, is reported as such by every tool, and `send_prompt` / `interrupt_session` refuse to press keys there (Enter would pick "No, exit", Esc exits too).

### `send_prompt`

Sends a follow-up prompt to a conversational session, and returns its **final answer** - so you can hold a whole conversation with a remote session from Claude.ai, not just start one.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Full session id from `start_session` / `list_sessions` |
| `prompt` | string | Yes | What to ask. Slash commands and multi-line text both work |
| `wait_seconds` | number | No | How long to wait for the answer before returning (default `90`, max `150`) |

The prompt is typed into the live conversation, so the session keeps its full context and the exchange stays visible at claude.ai/code. Turns that outlast `wait_seconds` are not lost: the call returns "still working", with what the session [wrote so far](#what-the-session-writes-while-it-works), and [`get_reply`](#get_reply) collects the answer afterwards, from the `since` this reply ends on. The reply has the same form as `get_reply`'s. One call has 150 seconds, from its start, for a resume, the Esc before the prompt, the wait and the reading of the transcript together, because claude.ai cuts a tool call after about 170 seconds and the reply of a cut call is lost. No read of the transcript starts after those 150 seconds, and each has an SSH timeout of at most the time left plus 5 seconds, so a call ends within 155 seconds. Only a resume or an Esc that alone takes longer than 150 seconds (each of their steps has a timeout of its own) makes a call longer; it then ends right after them.

Two things happen first when needed:

- **The session is not running** (it shows as *not running* in `list_sessions`): it is resumed, with its conversation, before the prompt goes in.
- **The main conversation is running a turn** someone started with a prompt, or has a question, approval prompt or dialog open: that is interrupted with Esc first. One turn at a time: the new prompt supersedes the old one, and a dialog would swallow the paste. An Esc that catches a turn before its first output hands that prompt back to the input box; it is erased before the new prompt goes in.

Background agents (sub-agents, teammates, workflows) do not stand in the way, as at claude.ai/code. Claude Code's status file says `busy` while any of them runs, even when the main conversation is idle, so the main conversation is judged by its own turns instead (see [below](#how-the-answer-is-read-back)):

- **Only background agents are running**: the prompt goes straight in, with no Esc, and opens a turn; the agents keep running.
- **A turn that an agent's notification (or a message from another agent) opened is running**: the prompt goes in without an Esc as well. Claude Code queues it: at the turn's next tool call it is folded into that turn, whose answer is then the reply; if no tool call is left, the turn finishes first and the prompt gets a turn of its own. The same holds when the notification opens its turn just as the prompt is pasted, or just as an Esc ends the turn the user started.
- **The main conversation's turn is waiting on them** (Claude Code's `Yield` tool, "wait for your background work"): the prompt goes in without an Esc too. It ends the wait and is normally answered in that same turn (otherwise in one of its own right after); the agents keep running. A slash command still gets the Esc first: nothing shows that one ends the wait.
- **The main conversation's own turn is interrupted**: the agents survive the Esc.

Every session `start_session` opens accepts it. Against a legacy Remote Control *server* session, from an older version, it returns an explanatory error: that process spawns its sessions as separate children and has no conversation of its own.

### `get_reply`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Full session id |
| `wait_seconds` | number | No | How long to wait if the turn is still running (default `90`, max `150`, `0` to peek). The call always waits the full time: it does not return early when new text appears |
| `since` | string | No | The value of the `since:` line the last reply ended on. The reply then gives only what came after it. A UTC time alone also works: the blocks after the prompt that are later than it. Without it, the reply gives everything since the prompt it answers |

Collects the final answer of the session's current turn: the reply to the last `send_prompt`, or - if no prompt was ever sent through the MCP - the reply to the `prompt` the session was started with. That second case is the useful one for *"start a session on X and run the tests"*: come back later and read the result. A session that is not running is resumed first.

Besides an answer, it can report that the turn ran a slash command (with the command's output, e.g. `/compact`), was interrupted, ended with an API error, was cut short (an Esc before any output, a newer prompt, or the session stopped mid-turn, e.g. a server restart), or is waiting on a question, approval prompt or dialog.

The answer is the one to the prompt that was sent, even when background agents' notifications opened turns after it. Their text comes as blocks of the reply, and a note after the answer says how many background agents are still running and how many later turns ran. `start_session` with a `prompt` records where its transcript starts, as `send_prompt` does. If you then type a later prompt at claude.ai/code and no `send_prompt` follows, the reply answers that latest prompt, as it does for a session with no record of a prompt at all; that latest prompt is found by reading the transcript back from its end.

#### What the session writes while it works

A turn can run for an hour, and the session can write a question or a finding in the middle of it and carry on. So every reply of `get_reply` and `send_prompt` gives what the main conversation wrote, before the outcome. The server looks for no marker word in this text (the example below uses `NEEDS DECISION:` only because the prompt that started the session asked for it): it returns all of it.

```
Session "my-project-a1b2c3" status: working

Activity: turn running for 4m 12s · 37 tool calls · background agents: 1 launched in this turn

Text from the main conversation after `since` (2 blocks, times in UTC):

[12:04:39] The failing test comes from the date parser.

[12:06:11] NEEDS DECISION: fix the parser here, or open an issue for the other team?

Session "my-project-a1b2c3" is still working after 0s. Call `get_reply` again with `since` from the last line of this reply to read on, and to collect the answer when it is done.

Pane:
...

since: 2026-11-28T12:06:14.518Z@1834567
```

The same call again, with the `since` it returned, while the session is still busy in a tool:

```
Session "my-project-a1b2c3" status: working

Activity: turn running for 4m 20s · 38 tool calls · background agents: 1 launched in this turn

Session "my-project-a1b2c3" is still working after 0s. The main conversation wrote no text after `since`. Call `get_reply` again with `since` from the last line of this reply to read on, and to collect the answer when it is done.

Pane:
...

since: 2026-11-28T12:06:20.002Z@1836120
```

- **The first line is the session's status**, in the same words as `list_sessions`, so one pattern reads both.
- **The activity line** says how long the prompt's turn has run (or ran), how many tool calls the main conversation made in it, and its background agents. While it runs: how many it launched in this turn, and how many Claude Code counted as running when the turn before it ended (some may have finished since). Once it ended: those running now. The elapsed time is measured on the dev server's clock.
- **Each block** comes with its time. Text from a turn that a background agent's notification opened is marked `(notification turn)`, from a turn another agent's message opened `(message from another agent)`, from a turn a later prompt opened `(later prompt)`. The endings of those turns are blocks too; the note after the answer only counts the turns. Tool calls, tool results, and anything sub-agents write never appear.
- **Prompts.** The prompts sent through this server are left out: you wrote them. A prompt from anywhere else comes as one short line, `[12:07:02] (prompt from claude.ai/code or the terminal) also update the README`. Claude Code writes both kinds the same way, so the server keeps a digest of each prompt it sends, in `~/.claude-rc-mcp/<id>.sent`, and leaves out the prompts whose text matches one of them.
- **`since` is your read position.** Every reply ends on `since: <position>`: a time, then `@` and a place in the transcript (the byte where an entry starts, and `+<characters>` when one block longer than a whole reply was returned only in part). It is the last entry the reply read: the last block it returned, or a later entry without text (a tool call, say), so that the next call does not read that part again. When the size limit cut the blocks, it is the last block returned. Pass it back as `since` and the reply gives only what came after it. The same `since` always gives the same blocks, so a call that is cut or lost costs nothing: call again with the same value. Blocks written in the same millisecond each have a position of their own, so none is lost or repeated. A time alone (`2026-11-28T12:00:00Z`) works as well: the reply is then read from the prompt it answers, and gives the blocks after that prompt that are later than the time. A `since` whose place in the transcript no longer holds its entry (after a `/clear`, say) is taken the same way, by its time. Nothing is searched by time: a transcript is not in time order. A call that read nothing before its time ran out ends on the `since` it was given; without one, on the time of the send mark, or, with no mark either, on `1970-01-01T00:00:00.000Z`, which reads from the prompt as no `since` does. An error reply ends the same way, except that a `since` that cannot be parsed counts as none. The server keeps no read position of its own.
- **The final answer.** When the turn has ended, a reply whose `since` is before the final answer returns it, whatever the size limit cut; one whose `since` is at or after it says that the answer was returned before. Without `since`, the reply gives everything since the prompt it answers, the answer included; text a running turn (one a notification opened, or a Yield) wrote between the paste and the moment it took the prompt in is left out. The answer comes after the blocks of its own turn and before those of the turns after it. A turn that ended with an API error is an error reply when the error is after `since`; from a `since` after it, the reply says that nothing about it is new.
- **At most 8,000 characters of blocks per reply**, oldest first, counted as the reply shows them: each block with its time stamp, marks and separator. The activity line, the notes after the answer, the final answer (cut at 24,000 characters, with a note saying by how much), the pane and the `since` line come on top of that. When more is left, the reply says how many blocks and how many characters of text, and its `since` points at the last block it returned (inside a block, when one block alone is longer than the limit). When the cut comes before the final answer, a line before the answer says so too, and the `since` ends in `!<offset>`: the place of the final answer, which this reply returned. The next call with that `since` gives the rest, and says that the final answer was returned before instead of giving it again. A `since` without that ending gives the answer again, so a lost reply loses nothing.
- **What one call reads.** The transcript is read from `since` to its end, in byte ranges of at most 8 MB. A call that has the turn's ending and a full reply of blocks (see the size limit above) stops reading there: its `since` is where the next call continues, and, as with a read the call's time cut short, the note on later turns says "at least" before its count, as turns in the part not read are not counted. Long tool results are cut down on the dev server before they are sent. When `since` is after the prompt, the part between them is scanned once per call on the dev server, and only the lines that open or end turns come back, with one line per run of tool calls that counts them for the activity line: what comes back follows the turns in that part, whatever its tool calls and the size of the session. The scan stays because it is what says where the prompt's turn ended and later turns began before `since`. The last turn openings and endings, and the latest prompt when nothing marks where it went in (no mark, a mark with its time alone, or the mark `start_session` writes), are read back from the end of the file, at most 64 MiB. Without `since`, the transcript is read from the prompt on, to its end or to a full reply: pass `since` when you poll. When the call's time ends before the end of the transcript, the reply says so, and its `since` lets the next call read on.
- **Watching a working session for a question.** Call `get_reply` with `wait_seconds: 0` and the last `since` again and again. A call with a longer `wait_seconds` waits that long and does not return early when new text appears.
- **Statuses of errors.** A reply that is an error (the resume failed, the session has no conversation id on record) opens on the status line too, in `list_sessions`' words, for example `not running (last active 3h ago), resumable`. A session that is being closed for good, or that cannot be archived from here, has the same words as in `list_sessions` too.

#### How the answer is read back

Not by scraping the terminal. Claude Code writes every conversation to a JSONL transcript under `~/.claude/projects/<project>/<uuid>.jsonl`, and each assistant entry carries an explicit `stop_reason` - so the end of a turn is a fact to be read, not a guess about whether the pane has stopped changing. The reply comes out as clean text: no ANSI escapes, no box-drawing, nothing truncated to the terminal width. Slash commands such as `/compact` or `/model` end differently: with no assistant message at all, on an entry holding the command's output.

The transcript is found by name: `start_session` picks the conversation id itself (`--session-id`), so there is no directory-slug to rebuild. A `/clear` moves the session on to a new conversation. That is tracked through the small status file Claude Code keeps per process (`~/.claude/sessions/<pid>.json`), which also says whether the session is busy, idle, or waiting on a dialog.

Two things follow from this that are worth knowing:

- **Questions and approval prompts block the turn.** A session running without `bypass_permissions` stops mid-turn on the tool-approval box, and one that uses `AskUserQuestion` stops on the question, so neither reaches a final answer. `send_prompt` and `get_reply` detect it and say so, with the session URL, instead of waiting out the timeout. Answer it at claude.ai/code, or dismiss it with `interrupt_session`. Sessions you intend to drive this way are best started with `bypass_permissions`, and told through `APPEND_SYSTEM_PROMPT` to ask their questions in plain text.
- **The reply is anchored to the prompt, not to the clock.** An older turn's answer, which may also land after the prompt was sent, is not mistaken for it. Neither is a turn a background agent's notification or message opened: Claude Code tags each turn-opening entry with who opened it (`origin.kind`: `human`, `task-notification` or `peer`), and a prompt folded into a running turn is logged as a `queued_command` attachment, which anchors the reply just the same.

Whether the main conversation is running a turn comes from Claude Code's debug log, which every session writes (`--debug-file`, rotated at 10 MiB into `<id>.debug.1`, and both read): it logs each main-conversation turn as `[engine] turn <n> start` and `turn <n> end`, including the ones notifications open and the ones an Esc cuts short. When the log has no such line, the transcript decides: a turn opened after the last `turn_duration` entry, which closes each turn, is still running. That fallback reads a turn an Esc cut short before any output as running, so a turn it infers gets one Esc and no second one. With the debug log, a session that reads busy with no turn running is busy with background work: every turn of the main conversation, slash commands included, is logged as one. Without it, that only counts as background work when the last `turn_duration` entry recorded unfinished agents or workflows, and as a turn otherwise. The server logs a warning the first time it reads a busy session without the debug log's turn lines.

A turn that waits in a `Yield` call stays open until a background agent or task reports, so it reads as a running turn. Its transcript is no signal, because Claude Code often writes the main conversation's `Yield` call only together with its result. The debug log is: it logs every tool call as `[Stall] tool_dispatch_start tool=<name> toolUseId=<id>` and `tool_dispatch_end`, from the main conversation and its sub-agents alike. A `Yield` of the running turn, started and not ended and at least 2 seconds old, is the main conversation waiting when no other agent's transcript holds that call (sub-agents write their calls as they make them, wherever they keep them, also in an earlier conversation's folder after a `/clear`), and when the main transcript does not contradict it: nothing written since the call started, and no tool of the main conversation shown still running (a second safety net only, as the CLI does not always write a tool call before it ends). Each call's owner is kept in `<id>.yield` once it is settled (another agent's at once, the main conversation's once the call is 30 seconds old), so the transcripts are searched only until the owner is settled. If Claude Code stops writing those log lines, or rotates the log twice during one wait, the session is judged as in 1.5.0: a running turn, Esc'd before a prompt.

### `interrupt_session`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Full session id |
| `keep_background_agents` | boolean | No | Stop only the main conversation's turn (or dialog), and leave background agents running. Default `false` |

Stops what the session is doing right now, like the stop button at claude.ai/code: a running turn, or an open question, approval prompt or dialog (with Esc), and its background agents. A turn waiting on its background work in a `Yield` call counts as a running turn here, so `keep_background_agents` stops just the wait. The session stays open with its context, ready for the next `send_prompt`. With nothing running it does nothing.

Background agents are stopped with Claude Code's own shortcut, ctrl+x ctrl+k pressed twice. That stops the agents (local and remote agents, teammates, workflows) and the shells they started, and leaves the main conversation's background shells running - a dev server, say. The reply lists the shells that ended during the stop (normally the agents' own) and those still running. Claude Code reports the stop as a notification, which opens a short turn: it gets 15 seconds to end on its own before an Esc, and the reply says which it was. A turn someone's prompt opens meanwhile is left running, and the reply says the stop could not be confirmed; so does one where the session still reads busy after 45 seconds. As Claude Code does on that shortcut, stopping the agents also empties the session's queue of pending prompts and turns off Artifact comment auto-replies for the rest of the session (until Claude Code restarts).

### `resume_session`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Full session id from `list_sessions` |
| `bypass_permissions` | boolean | No | Override the permission mode the session was started with. Omitted, it is kept |

Relaunches a conversational session that is no longer running as `claude --rc <name> --resume <conversation>`, in the same `tmux` session name, so the id stays the same, and so does the claude.ai/code URL. `send_prompt` and `get_reply` do this on their own; this tool is for when you only want the session back.

This works because the per-session state lives in `~/.claude-rc-mcp/` on the dev server, next to the transcripts under `~/.claude`, instead of `/tmp`, which a container restart wipes. After a crash the conversation to reopen is taken from the status file the dead process left behind, which followed any `/clear` typed at claude.ai/code.

### `list_sessions`

Lists the sessions with their URLs and mode, so you can tell which ones accept `send_prompt`: the running ones, and whether each is working, idle, waiting for input or stuck on a startup dialog (an idle or waiting one says since when, as `(last active 7h ago)`; one busy only with background agents says `working in the background: 2 background agents running, main conversation idle and accepting prompts`, and one whose main conversation waits on them in a `Yield` call says `working in the background: background agents or tasks running, main conversation waiting on them and accepting prompts`, both still starting with `working`), and the conversational ones that are no longer running (disconnected, or after a restart), with how long ago they were last active, measured on the dev server's clock, as the times in a `get_reply` are. Those stay listed, and resumable, for `SESSION_RETENTION_DAYS` (default 14) after their last activity. Then the session is closed for good, exactly like `stop_session` - archived at claude.ai/code first, then removed from the list - in the background, and the next `list_sessions` reports it. One archived when it was disconnected is simply removed. One that cannot be archived from here (the archive failed, its transcript is gone, a legacy server) stays listed as **NOT archived**, with the reason and its URL, until `stop_session` removes it.

### `stop_session` and `disconnect_session`

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Full session id from `start_session` / `list_sessions` (e.g. `my-project-a1b2c3`) |
| `forget` | boolean | No | `stop_session` only. Deprecated and ignored: it now always forgets. Removed in the next version |

Both end the session the same way, and differ only in what is kept here:

- **`stop_session`** closes it for good: the session is archived at claude.ai/code and its `~/.claude-rc-mcp/<id>.*` files are removed, so this server can no longer resume (or unarchive) it.
- **`disconnect_session`** keeps it resumable: the session is archived at claude.ai/code too, but stays in `list_sessions`, and `resume_session`, `send_prompt` or `get_reply` bring it back - unarchived, same conversation, same URL. Conversational sessions only.

How a session is ended: killing its `tmux` session hangs up the terminal, and on SIGHUP Claude Code shuts down in order, which is when its Remote Control bridge archives the session (`[remote-bridge] Torn down (archive=200)` in the debug log, within a second). The tool waits until the process is gone - SIGTERM, then SIGKILL, only if it hangs - and removes any status file left under the session's name, so no `tmux` session, process or status file is left behind. The archive is reported as the debug log has it. When there is no such record - the session was killed outright by a container restart, which archives nothing, or was started by an older version without a debug log - or the archive failed, the session is resumed (which reattaches to the same claude.ai/code session) and ended once more. If that does not confirm it either, the reply says so and gives the URL to archive it by hand.

A legacy **Remote Control server**, recorded by an older version, is stopped with a SIGTERM of its own, so it can mark its environment offline. It never archives its sessions, though: Claude Code keeps a server's environment on shutdown, to be restarted, and `stop_session` reports that with the URL.

## Session system prompt

Every conversational session is launched with `--append-system-prompt`, and so is every resume:

1. **A fixed note from this server.** `send_prompt` types prompts in as a bracketed paste, and Claude Code wraps pasted text in `<pasted_content>` tags while its own system prompt tells the model to follow instructions in those only when the user's own message asks for it. A prompt sent from here is nothing but pasted text, so a session can refuse it outright (seen right after a `/clear`). The note tells the model those tags carry the user's own messages in this session. Text pasted at claude.ai/code arrives as a plain message, so it is unaffected.
2. **`APPEND_SYSTEM_PROMPT`**, if set: your own rules for sessions driven remotely. The typical one is to never use interactive widgets such as `AskUserQuestion`, which cannot be answered through this MCP, and to ask questions in plain text instead.

Claude Code records a conversation's system prompt on its first request and replays that record until the conversation is compacted, so a change to `APPEND_SYSTEM_PROMPT` reaches existing conversations after their next `/compact` (or a `/clear`).

### `list_projects`

Lists directories under `PROJECTS_BASE_DIR` that look like projects (contain a `.git` or `.claude` entry). Use the names as the `path` input of `start_session`.

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `MCP_SECRET` | Yes | Secret used to derive the OAuth credentials (e.g. `openssl rand -hex 32`) |
| `SERVER_URL` | Yes | Public HTTPS URL of this server (OAuth issuer) |
| `SSH_HOST` | Yes | Hostname/IP of the development server |
| `SSH_USER` | Yes | SSH user |
| `SSH_PRIVATE_KEY` | Yes | SSH private key **content** (PEM block). If the value is a path to an existing file, it is read instead. |
| `PROJECTS_BASE_DIR` | Yes | Base directory on the server; the `path` input is relative to it |
| `SSH_PORT` | No | SSH port (default: `22`) |
| `SSH_PASSPHRASE` | No | Passphrase for an encrypted SSH key |
| `CLAUDE_BIN` | No | `claude` binary on the server; set to an absolute path if not on the non-interactive SSH `PATH` (default: `claude`) |
| `APPEND_SYSTEM_PROMPT` | No | Text appended to the system prompt of every conversational session, resumed ones included (see [Session system prompt](#session-system-prompt)) |
| `SESSION_RETENTION_DAYS` | No | How long a session that is no longer running stays listed and resumable, counted from its last activity, before it is closed for good and archived (default: `14`) |
| `REMOTE_STATE_DIR` | No | Absolute path of the per-session records on the dev server (default: `~/.claude-rc-mcp`). A second instance, such as a test one, needs its own |
| `TOKEN_STORE_PATH` | No | Where issued OAuth tokens are persisted (default: `/data/oauth-tokens.json`) |
| `PORT` | No | Server port (default: `3000`) |

## Quick Start

### Server prerequisites

The remote development server must have:

- **Claude Code installed and pre-authenticated** — run `claude` once and complete `/login` (Pro/Max/Team/Enterprise). This MCP does **not** handle Claude Code authentication; it only launches `claude --rc`.
- **`tmux`** installed.
- **SSH key-based access** for the configured user. Use a dedicated key for a non-root user; `AllowUsers` and a restricted shell are recommended.

### Run with Docker

```bash
docker run -d \
  -e MCP_SECRET=$(openssl rand -hex 32) \
  -e SERVER_URL=https://your-domain.com \
  -e SSH_HOST=devserver.example.com \
  -e SSH_USER=youruser \
  -e SSH_PRIVATE_KEY="$(cat ~/.ssh/rc_mcp_key)" \
  -e PROJECTS_BASE_DIR=/home/youruser/projects \
  -p 3000:3000 \
  ghcr.io/afonsofigs/claude-code-rc-mcp:latest
```

### Run with Node.js

```bash
# Node.js 24 (see .nvmrc)
git clone https://github.com/afonsofigs/claude-code-rc-mcp.git
cd claude-code-rc-mcp
npm install
cp .env.example .env   # fill it in
node --env-file=.env server.js
```

### Development

```bash
npm run verify   # node --check, ESLint and the node:test unit tests
npm run e2e      # every tool against a local instance on the dev server - see CLAUDE.md
```

## Claude.ai Connector Setup

1. Deploy with HTTPS (e.g. behind a Cloudflare Tunnel or any reverse proxy).
2. Get the `client_id` and `client_secret`. The server never writes them to its logs; `credentials.js` prints them from the `MCP_SECRET` in its environment, in your terminal only. With the example Kubernetes manifest (adjust the namespace and deployment names to yours):

   ```bash
   kubectl exec -n claude-rc-mcp-ns deploy/claude-rc-mcp -- node credentials.js
   ```

   With Docker, `docker exec <container> node credentials.js`; with Node.js, `node --env-file=.env credentials.js` in the clone. The secret stays in the container or the `.env` file, so it is in neither your shell history nor `ps`.
3. Go to [claude.ai/settings/connectors](https://claude.ai/settings/connectors) → **Add custom connector**.
4. Enter the URL `https://your-domain.com/mcp`, open **Advanced settings** and paste the `client_id` / `client_secret` there. They have to be entered by hand: the server does not support dynamic client registration, so a connector added without them cannot link.
5. The connector links automatically and is available in conversations and scheduled tasks.

## Authentication & Security

OAuth 2.1, same model as a small set of self-hosted MCP connectors:

- **Fixed client credentials** — `client_id` / `client_secret` derived deterministically from `MCP_SECRET` via SHA-256. No dynamic client registration (`/register` is neither served nor advertised), no user database: the credentials only reach a client by being pasted into its settings.
- **Credentials stay out of the logs**: no startup line, request log or error message holds them, in whole or in part, and errors that would quote a request body (a malformed `/token` body, say) or the token store are logged by their type only. `node credentials.js` prints them on demand (see [Claude.ai Connector Setup](#claudeai-connector-setup)).
- **Rotating `MCP_SECRET` revokes everything**: on startup, codes and tokens issued to the previous `client_id` are dropped from the token store, and a bearer token of another client is refused.
- **Revocation**: `POST /revoke` (RFC 7009) revokes an access or refresh token, only when it belongs to the authenticated client.
- **Auto-approve `/authorize`** — security comes from the fixed credentials: only someone with `MCP_SECRET` can derive valid ones.
- **PKCE (S256)** — mandatory for every authorization flow.
- **Redirect URI lockdown** — only `claude.ai` / `claude.com` callback URLs are accepted.
- **HTTPS** — deploy behind TLS; the OAuth proxy is the only entry point.

> **Blast radius.** Anyone who can invoke this MCP can run arbitrary code on the development server through Claude Code — that is the whole point. Treat the OAuth layer as the only access barrier: keep `MCP_SECRET` secret, give the SSH key a dedicated **non-root** user, and do not share credentials.

## Endpoints

| Endpoint | Auth | Description |
|----------|------|-------------|
| `GET /health` | No | Health check |
| `GET /.well-known/oauth-authorization-server` | No | OAuth metadata (RFC 8414) |
| `GET /.well-known/oauth-protected-resource` | No | Protected resource metadata (RFC 9728) |
| `GET /authorize` | No | OAuth authorization (auto-approve) |
| `POST /token` | Client credentials | Token exchange |
| `POST /revoke` | Client credentials | Token revocation (RFC 7009) |
| `POST /mcp` · `GET /mcp` · `DELETE /mcp` | Bearer | Streamable HTTP MCP transport |

## Kubernetes Deployment

A complete example manifest is in [`k8s/deployment.yaml`](k8s/deployment.yaml): Namespace + Secret + PVC + Deployment + Service. Mount the SSH private key and `MCP_SECRET` as a `Secret`, never bake them into the image. Expose via a ClusterIP Service + Cloudflare Tunnel (or any HTTPS reverse proxy). The PVC is what lets OAuth tokens survive pod restarts.

## Dependencies

- [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) — official MCP TypeScript SDK (OAuth + Streamable HTTP)
- [ssh2](https://github.com/mscdex/ssh2) — SSH client for Node.js
- [express](https://expressjs.com/) — HTTP server
- [zod](https://zod.dev/) — schema validation

## License

MIT
