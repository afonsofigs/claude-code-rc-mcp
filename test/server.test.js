import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The handler tests below run the tools against a fake dev server in this
// directory. The server reads these two settings when it loads, so they are
// set before it is imported.
const HROOT = mkdtempSync(join(tmpdir(), "rc-mcp-handlers-"));
process.env.REMOTE_STATE_DIR = join(HROOT, "state");
process.env.PROJECTS_BASE_DIR = join(HROOT, "projects");

const {
  parseLive, parseJsonl, turnAfter, startupDialog, TRUST_YES_SELECTED_RE, trustedBy,
  archiveOutcome, serverArchiveOutcome, bridgeConnected, archiveLine, formatOutcome,
  expiryAction, flagReason, ago, liveStatusText,
  parseEngine, mainActivity, afterNotes, parseShells, parsePending, restoredDraft, clearDraftPairs,
  stillRunning, activitySections, activityOf, sectionMarker, splitSections, readPage,
  waitForReply, setExecForTests, parseYield, waitingInYield, OFF, MAX_READ_BYTES,
} = await import("../server.js");

test.after(() => rmSync(HROOT, { recursive: true, force: true }));

const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf-8");
const textOf = (result) => result.content.map((c) => c.text).join("\n");

// --- Startup dialogs ---

test("the folder trust dialog is recognised from a real pane", () => {
  assert.equal(startupDialog(fixture("trust-dialog.txt")), "trust");
  assert.equal(startupDialog(fixture("trust-dialog-yes.txt")), "trust");
});

test("the trust dialog opens on 'No, exit', and the yes is only seen as selected once it is", () => {
  assert.equal(TRUST_YES_SELECTED_RE.test(fixture("trust-dialog.txt")), false);
  assert.equal(TRUST_YES_SELECTED_RE.test(fixture("trust-dialog-yes.txt")), true);
});

test("a prompt that only quotes the dialog is not taken for it", () => {
  const pane = [
    "❯ Explain the trust dialog: it says Yes, I trust this folder and Enter to confirm · Esc to cancel",
    "",
    "● Sure.",
    "────────────",
    "❯ ",
    "────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
  ].join("\n");
  assert.equal(startupDialog(pane), null);
});

test("any other selector with the confirm/cancel hints counts as a startup dialog", () => {
  const pane = [
    " New MCP server found in .mcp.json: github",
    "",
    " ❯ Use this and all future MCP servers in this project",
    "   Use this MCP server",
    "   Continue without using this MCP server",
    "",
    " Enter to confirm · Esc to cancel",
  ].join("\n");
  assert.equal(startupDialog(pane), "other");
});

test("an ordinary pane is no dialog", () => {
  assert.equal(startupDialog("❯ \n  ⏵⏵ bypass permissions on\n"), null);
  assert.equal(startupDialog(""), null);
});

// --- Folder trust, by Claude Code's rule ---

test("outside git, a trusted parent folder vouches for the folders under it", () => {
  const projects = { "/home/u/code": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/scratch", ""), "/home/u/code");
});

test("inside a git repository, a trusted parent folder does not count", () => {
  const projects = { "/home/u/code": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/repo", "/home/u/code/repo"), null);
});

test("a trusted repository root vouches for its subfolders", () => {
  const projects = { "/home/u/code/repo": { hasTrustDialogAccepted: true } };
  assert.equal(trustedBy(projects, "/home/u/code/repo/pkg/a", "/home/u/code/repo"), "/home/u/code/repo");
  assert.equal(trustedBy(projects, "/home/u/code/repo", "/home/u/code/repo"), "/home/u/code/repo");
});

test("an explicit false, or no entry at all, is untrusted", () => {
  const projects = { "/x/repo": { hasTrustDialogAccepted: false } };
  assert.equal(trustedBy(projects, "/x/repo", "/x/repo"), null);
  assert.equal(trustedBy(undefined, "/x/other", ""), null);
});

// --- The archive at claude.ai/code ---

const TORN_DOWN = [
  "2026-10-10T18:34:47.646Z [DEBUG] [remote-bridge] Created session cse_01Uor6WKgyWzg4JManD1mF9a",
  "2026-10-10T18:34:56.198Z [DEBUG] [code-session] Archive cse_01Uor6WKgyWzg4JManD1mF9a status=200",
  "2026-10-10T18:34:56.383Z [DEBUG] [remote-bridge] Torn down (archive=200)",
].join("\n");

test("archive=200 in the debug log is a confirmed archive", () => {
  assert.deepEqual(archiveOutcome(TORN_DOWN), { archived: true, status: "200" });
});

test("a timeout, an error status or a skipped archive is not", () => {
  assert.deepEqual(archiveOutcome("[remote-bridge] Torn down (archive=timeout)"), { archived: false, status: "timeout" });
  assert.deepEqual(archiveOutcome("[remote-bridge] Torn down (archive=500)"), { archived: false, status: "500" });
  assert.deepEqual(
    archiveOutcome("[remote-bridge] Teardown complete (skipArchive): session=cse_x"),
    { archived: false, status: "skipped" }
  );
});

test("no teardown line means no outcome; the last teardown is the one that counts", () => {
  assert.equal(archiveOutcome("[remote-bridge] Created session cse_x"), null);
  assert.equal(archiveOutcome(""), null);
  assert.deepEqual(
    archiveOutcome("[remote-bridge] Torn down (archive=timeout)\n[remote-bridge] Torn down (archive=200)"),
    { archived: true, status: "200" }
  );
});

test("the Remote Control server's shutdown is read from its own lines", () => {
  const ok = "[bridge:shutdown] Archiving 1 session(s)\n[code-session] Archive cse_a status=200\n[bridge:shutdown] Environment deregistered, bridge offline";
  assert.deepEqual(serverArchiveOutcome(ok), { archived: true, status: "200" });
  assert.deepEqual(
    serverArchiveOutcome("[bridge:shutdown] Environment deregistered, bridge offline"),
    { archived: true, status: "no sessions" }
  );
  assert.equal(serverArchiveOutcome(ok.replace("status=200", "status=503")).archived, false);
  assert.equal(serverArchiveOutcome("[bridge:shutdown] Skipping archive+deregister to allow resume").archived, false);
  assert.equal(serverArchiveOutcome("[bridge:shutdown] Archiving 1 session(s)"), null);
});

test("a session whose log shows no bridge never reached claude.ai/code", () => {
  assert.equal(bridgeConnected(TORN_DOWN), true);
  assert.equal(bridgeConnected("[DEBUG] Keeping /home/u/.claude/plugins/cache"), false);
});

test("an unconfirmed archive is reported as such, with the URL to archive by hand", () => {
  const url = "https://claude.ai/code/session_01Abc";
  const line = archiveLine({ archive: { archived: false, status: "timeout" }, url, notes: [] });
  assert.match(line, /NOT confirmed archived/);
  assert.match(line, /archive=timeout/);
  assert.ok(line.includes(url));
  assert.match(archiveLine({ archive: null, url, notes: [] }), /no record of the archive/);
  assert.match(archiveLine({ archive: { archived: true, status: "200" }, url, notes: [] }), /^Archived .*archive=200/);
  assert.match(archiveLine({ neverConnected: true, archive: null, notes: [] }), /nothing to archive/);
});

// --- Reporting a turn ---

test("a session stuck on a startup dialog is never reported as still working", () => {
  const pane = fixture("trust-dialog.txt");
  for (const dialog of ["trust", "other"]) {
    const result = formatOutcome("s-1", { state: "dialog", dialog, pane }, { waitedSeconds: 90 });
    assert.equal(result.isError, true);
    assert.doesNotMatch(textOf(result), /still working/);
  }
  const trust = textOf(formatOutcome("s-1", { state: "dialog", dialog: "trust", pane }, { waitedSeconds: 90 }));
  assert.match(trust, /folder trust dialog/);
  assert.match(trust, /trust_folder: true/);
});

test("a turn that is genuinely running still says so", () => {
  const text = textOf(formatOutcome("s-1", { state: "running", pane: "" }, { waitedSeconds: 30 }));
  assert.match(text, /still working after 30s/);
});

// --- Status file and transcript (regression) ---

test("parseLive ignores a status file older than the tmux session", () => {
  const file = JSON.stringify({ status: "idle", startedAt: 1000_000, sessionId: "2f8bd080-2260-4185-95b2-c821808e7915", bridgeSessionId: "session_01Abc" });
  assert.equal(parseLive("42 2000", file), null);
  const live = parseLive("42 999", file);
  assert.equal(live.status, "idle");
  assert.equal(live.url, "https://claude.ai/code/session_01Abc");
  assert.equal(parseLive("42 999", ""), null);
});

const entry = (type, content, extra = {}) => ({
  type, timestamp: extra.timestamp || "2026-10-10T10:00:01.000Z",
  message: { role: type, content, ...(extra.message || {}) }, ...extra.top,
});

test("a turn ends on an assistant message that neither carries nor stops for a tool call", () => {
  const prompt = entry("user", "hi", { timestamp: "2026-10-10T10:00:01.000Z" });
  const toolCall = entry("assistant", [{ type: "tool_use", id: "t" }], { message: { stop_reason: "tool_use" } });
  const prelude = entry("assistant", [{ type: "text", text: "Let me check." }], { message: { stop_reason: "tool_use" } });
  const answer = entry("assistant", [{ type: "text", text: "OK" }], { message: { stop_reason: "end_turn" } });
  assert.equal(turnAfter([prompt, prelude], "2026-10-10T10:00:00.000Z").outcome, null);
  assert.equal(turnAfter([prompt, toolCall], "2026-10-10T10:00:00.000Z").outcome, null);
  assert.deepEqual(turnAfter([prompt, answer], "2026-10-10T10:00:00.000Z").outcome, { state: "done", reply: "OK" });
});

test("no prompt after the send mark is a turn not started yet", () => {
  const old = entry("user", "earlier", { timestamp: "2026-10-10T09:00:00.000Z" });
  const answer = entry("assistant", [{ type: "text", text: "old answer" }], { timestamp: "2026-10-10T09:00:01.000Z", message: { stop_reason: "end_turn" } });
  assert.equal(turnAfter([old, answer], "2026-10-10T10:00:00.000Z").outcome, null);
});

test("an interrupted turn and a slash command's output both end a turn", () => {
  const prompt = entry("user", "go");
  const interrupted = entry("user", [{ type: "text", text: "[Request interrupted by user]" }]);
  assert.deepEqual(turnAfter([prompt, interrupted], "2026-10-10T10:00:00.000Z").outcome, { state: "interrupted" });
  const cmd = entry("user", "<command-name>/compact</command-name>");
  const out = entry("user", "<local-command-stdout>Compacted</local-command-stdout>");
  assert.deepEqual(turnAfter([cmd, out], "2026-10-10T10:00:00.000Z").outcome, { state: "command", command: "/compact", output: "Compacted" });
});

test("parseJsonl skips partial lines", () => {
  assert.equal(parseJsonl('{"a":1}\n{"b":\nnot json\n{"c":3}\n').length, 2);
});

// --- Expiry ---

const DAY = 86400000;
const NOW = Date.parse("2026-10-20T12:00:00Z");
const conv = (extra = {}) => ({ mode: "session", sessionId: "2f8bd080-2260-4185-95b2-c821808e7915", ...extra });
const expiry = (over) => expiryAction({ meta: conv(), searched: true, lastActive: NOW - 20 * DAY, url: "https://claude.ai/code/session_01A", now: NOW, retentionMs: 14 * DAY, ...over });

test("an expired session is closed (archived) before it is forgotten", () => {
  assert.equal(expiry({}), "close");
  assert.equal(expiry({ lastActive: NOW - 3 * DAY }), "keep");
});

test("an expired session that was archived when it was disconnected is simply forgotten", () => {
  assert.equal(expiry({ meta: conv({ archivedAt: "2026-10-01T00:00:00Z" }) }), "forget");
});

test("a record that cannot be archived from here stays listed, flagged", () => {
  assert.equal(expiry({ meta: conv({ archiveFailed: { reason: "archive=500" } }) }), "flag");
  assert.equal(expiry({ lastActive: 0 }), "flag");
  assert.equal(expiry({ meta: { mode: "server" } }), "flag");
  assert.equal(expiry({ meta: null }), "flag");
});

test("with no URL there is nothing at claude.ai/code to archive", () => {
  assert.equal(expiry({ lastActive: 0, url: null }), "forget");
  assert.equal(expiry({ meta: { mode: "server" }, url: null }), "forget");
});

test("a record the shell could not read is kept, and one being closed stays being closed", () => {
  assert.equal(expiry({ searched: false }), "keep");
  assert.equal(expiry({ meta: conv({ expiringSince: "2026-10-20T11:59:00Z" }), lastActive: NOW - 60000 }), "close");
});

test("a flagged record says why it is not archived", () => {
  assert.match(flagReason({ mode: "server" }), /archives none of its sessions/);
  assert.match(flagReason(conv({ archiveFailed: { reason: "the bridge reported archive=500" } })), /archive=500/);
  assert.match(flagReason(conv()), /transcript is gone/);
  assert.match(flagReason(null), /no metadata/);
});

// --- How long a session has been sitting there ---

test("ago counts whole units, rounded down, so a threshold is never reached early", () => {
  const t = Date.parse("2026-10-10T12:00:00Z");
  assert.equal(ago(t - 89 * 1000, t), "89s");
  assert.equal(ago(t - 90 * 1000, t), "1m");
  assert.equal(ago(t - (5 * 3600 + 59 * 60) * 1000, t), "5h");
  assert.equal(ago(t - 6 * 3600 * 1000, t), "6h");
  assert.equal(ago(t - 35 * 3600 * 1000, t), "35h");
  assert.equal(ago(t - 36 * 3600 * 1000, t), "1d");
});

test("a running session that is idle or waiting says since when; a working one does not", () => {
  const t = Date.parse("2026-10-10T12:00:00Z");
  const since = t - 7 * 3600 * 1000;
  assert.equal(liveStatusText({ status: "idle", statusUpdatedAt: since }, null, t), "idle (last active 7h ago)");
  assert.equal(liveStatusText({ status: "shell", statusUpdatedAt: since }, null, t), "idle, background shell running (last active 7h ago)");
  assert.equal(
    liveStatusText({ status: "waiting", waitingFor: "AskUserQuestion", statusUpdatedAt: since }, null, t),
    "waiting for input (AskUserQuestion) (last active 7h ago)"
  );
  assert.equal(liveStatusText({ status: "busy", statusUpdatedAt: since }, null, t), "working");
  assert.equal(liveStatusText(null, null, t), "running");
  assert.equal(liveStatusText({ status: "idle", statusUpdatedAt: 0 }, null, t), "idle");
  assert.match(liveStatusText(null, "trust", t), /^stuck on the folder trust dialog/);
});

test("the running and the stopped forms share one pattern", () => {
  const re = /\(last active (\d+)([smhd]) ago\)/;
  const t = Date.parse("2026-10-10T12:00:00Z");
  assert.deepEqual(liveStatusText({ status: "idle", statusUpdatedAt: t - 8 * 3600 * 1000 }, null, t).match(re).slice(1), ["8", "h"]);
});

// --- Background agents (fixtures recorded from Claude Code 2.1.332) ---
//
// background-agents.jsonl is a real main-chain transcript, trimmed to the
// fields the server reads: a background agent is launched; a prompt goes in
// while it runs (C-DONE); a prompt pasted during a turn without tool calls
// waits in the queue and gets a turn of its own (Q-DONE); the agent's
// notification opens a turn; a second agent is stopped with ctrl+x ctrl+k
// (two notices, one turn); a prompt pasted during a turn with tool calls is
// folded into it (M-DONE); and one pasted as a notification turn opens is
// folded into that turn, which answers it (N-DONE). The debug log holds the
// same session's `[engine]` turn lines.

const TRANSCRIPT = parseJsonl(fixture("background-agents.jsonl"));
const ENGINE_LOG = fixture("background-agents.debug.txt");
const until = (iso) => TRANSCRIPT.filter((e) => e.timestamp <= iso);
const engineUntil = (iso) => ENGINE_LOG.split("\n").filter((l) => l.slice(0, 24) <= iso).join("\n");
const busy = { status: "busy" };
const activityAt = (iso, live = busy) =>
  mainActivity({ live, engine: parseEngine(engineUntil(iso)), starts: until(iso), durations: until(iso), tail: until(iso) });
const fallbackAt = (iso, live = busy) => mainActivity({ live, engine: null, starts: until(iso), durations: until(iso), tail: until(iso) });

test("the debug log's last turn line says whether a turn is running", () => {
  assert.deepEqual(parseEngine(ENGINE_LOG), { turn: 10, running: false, at: "2026-11-27T17:47:09.586Z" });
  assert.equal(parseEngine(engineUntil("2026-11-27T17:45:52.000Z")).running, true);
  assert.equal(parseEngine(""), null);
  // An end line as the CLI writes it, with its usage summary.
  assert.deepEqual(
    parseEngine("2026-11-27T17:45:24.553Z [DEBUG] [engine] turn 1 end (turns=2 usage in=2486 out=5180 cost=$0.0571 api=50091ms stop=end_turn resultLen=8)"),
    { turn: 1, running: false, at: "2026-11-27T17:45:24.553Z" }
  );
  // Only whole lines in the log's own format count, not one quoted elsewhere.
  assert.equal(parseEngine("2026-11-27T17:00:00.000Z [DEBUG] Hook output: [engine] turn 9 start"), null);
});

test("busy with only a background agent running: the main conversation is free", () => {
  assert.deepEqual(activityAt("2026-11-27T17:45:25.000Z"), { state: "background", agents: 1 });
});

test("busy with a turn the user started: the main conversation is not free", () => {
  assert.deepEqual(activityAt("2026-11-27T17:45:52.000Z"), { state: "turn", notification: false, agents: 1 });
});

test("a turn a notification opened is told apart from one a prompt opened", () => {
  assert.equal(activityAt("2026-11-27T17:46:09.500Z").notification, true);
  assert.equal(activityAt("2026-11-27T17:47:08.000Z").notification, true);
});

test("idle, shell and waiting come from the status file whatever the log says", () => {
  assert.equal(activityAt("2026-11-27T17:45:52.000Z", { status: "idle" }).state, "idle");
  assert.equal(activityAt("2026-11-27T17:45:52.000Z", { status: "shell" }).state, "idle");
  assert.equal(activityAt("2026-11-27T17:45:25.000Z", { status: "waiting" }).state, "waiting");
  assert.equal(mainActivity({ live: null }), null);
});

// The transcript is what decides when the debug log has no turn line.
test("fallback: a last turn that ended, with agents unfinished, means only background work is running", () => {
  assert.deepEqual(fallbackAt("2026-11-27T17:45:25.000Z"), { state: "background", agents: 1 });
});

test("fallback: a last turn with no ending is running, and who opened it is known", () => {
  assert.deepEqual(fallbackAt("2026-11-27T17:45:52.000Z"), { state: "turn", notification: false, agents: 1, inferred: true });
  assert.deepEqual(fallbackAt("2026-11-27T17:46:09.500Z"), { state: "turn", notification: true, agents: 1, inferred: true });
});

test("busy with no turn running: background work by the debug log, whatever the count; the fallback wants the count", () => {
  // The last turn of the recording ended with no agent counted: remote agents,
  // teammates and agents a cut-short turn launched are never counted.
  assert.deepEqual(activityAt("2026-11-27T17:47:10.000Z"), { state: "background", agents: 0 });
  assert.deepEqual(fallbackAt("2026-11-27T17:47:10.000Z"), { state: "turn", notification: false, agents: 0, inferred: true });
  // Workflows count as background work too.
  const wf = { type: "system", subtype: "turn_duration", timestamp: "2026-11-27T17:47:09.600Z", pendingWorkflowCount: 1 };
  const engine = parseEngine(ENGINE_LOG);
  assert.deepEqual(mainActivity({ live: busy, engine, starts: TRANSCRIPT, durations: [...TRANSCRIPT, wf] }), { state: "background", agents: 1 });
});

test("fallback: a turn whose start is out of view, or no transcript at all, counts as running", () => {
  const midTurn = until("2026-11-27T17:46:59.960Z").filter((e) => e.timestamp > "2026-11-27T17:46:56.000Z");
  assert.equal(mainActivity({ live: busy, engine: null, tail: midTurn }).state, "turn");
  assert.equal(mainActivity({ live: busy, engine: null }).state, "turn");
});

test("a prompt sent while an agent ran gets its own answer, not a notification turn's", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:45:25.000Z");
  assert.deepEqual(turn.outcome, { state: "done", reply: "C-DONE" });
  assert.equal(turn.superseded, true);
  assert.ok(turn.later.some((t) => !t.human && t.outcome?.state === "done"));
});

test("a prompt pasted as a notification turn opens is folded into it, and that turn answers it", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, "2026-11-27T17:47:08.000Z").outcome, { state: "done", reply: "N-DONE" });
});

test("a prompt folded into a running turn, or queued until it ends, is still the anchor", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, "2026-11-27T17:46:58.000Z").outcome, { state: "done", reply: "M-DONE" });
  const queued = turnAfter(until("2026-11-27T17:46:09.130Z"), "2026-11-27T17:45:53.000Z");
  assert.equal(queued.startedAt, "2026-11-27T17:46:04.762Z");
  assert.equal(queued.outcome.state, "done");
});

test("with no send mark, the last prompt's turn is the one reported", () => {
  assert.deepEqual(turnAfter(TRANSCRIPT, null).outcome, { state: "done", reply: "N-DONE" });
  assert.deepEqual(turnAfter(until("2026-11-27T17:46:14.000Z"), null).outcome, { state: "done", reply: "LAUNCHED2" });
  assert.equal(turnAfter(until("2026-11-27T17:46:12.000Z"), null).outcome, null);
});

test("notices that arrive together make one turn", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:46:11.000Z");
  assert.deepEqual(turn.outcome, { state: "done", reply: "LAUNCHED2" });
  assert.equal(turn.later[0].human, false);
  assert.match(turn.later[0].outcome.reply, /sleeper2/);
});

test("an answer that quotes a slash command does not open a turn", () => {
  const prompt = entry("user", "how do I compact?", { timestamp: "2026-10-10T10:00:01.000Z" });
  const answer = entry("assistant", [{ type: "text", text: "Type <command-name>/compact</command-name>." }], {
    timestamp: "2026-10-10T10:00:02.000Z", message: { stop_reason: "end_turn" },
  });
  const turn = turnAfter([prompt, answer], "2026-10-10T10:00:00.000Z");
  assert.equal(turn.outcome.state, "done");
  assert.equal(turn.superseded, false);
});

test("a prompt with no ending, followed by another, was cut short", () => {
  const first = entry("user", "first", { timestamp: "2026-10-10T10:00:01.000Z" });
  const second = entry("user", "second", { timestamp: "2026-10-10T10:00:05.000Z" });
  const turn = turnAfter([first, second], "2026-10-10T10:00:00.000Z");
  assert.equal(turn.outcome, null);
  assert.equal(turn.superseded, true);
});

test("after the answer: background agents still running, and how many notification turns ran, by their mark", () => {
  const turn = turnAfter(TRANSCRIPT, "2026-11-27T17:45:25.000Z");
  const notes = afterNotes(turn, { state: "background", agents: 2 });
  assert.match(notes[0], /^2 background agents still running/);
  assert.match(notes[1], /turns opened by background-agent notifications ran; their text, ending included, comes as blocks marked "\(notification turn\)"\.$/);
  // The endings themselves are blocks: the note never quotes one.
  assert.doesNotMatch(notes.join("\n"), /N-DONE/);
  assert.match(afterNotes({ later: [] }, { state: "turn", notification: true, agents: 0 })[0], /notification is running/);
  assert.deepEqual(afterNotes({ later: [] }, { state: "idle", agents: 0 }), []);
  const text = textOf(formatOutcome("s-1", { state: "done", reply: "C-DONE", after: notes }, { waitedSeconds: 30 }));
  assert.match(text, /C-DONE\n\n\(2 background agents still running/);
});

test("list_sessions: background work only still reads as working, for the routine", () => {
  const busyRe = /^(working|running)/;
  const idleRe = /^(idle|waiting for input)/;
  const bg = liveStatusText(busy, null, Date.now(), { state: "background", agents: 2 });
  assert.equal(bg, "working in the background: 2 background agents running, main conversation idle and accepting prompts");
  assert.match(bg, busyRe);
  assert.doesNotMatch(bg, idleRe);
  assert.match(liveStatusText(busy, null, Date.now(), { state: "background", agents: 0 }), /background agents or tasks running/);
  assert.equal(liveStatusText(busy, null, Date.now(), { state: "turn", notification: false, agents: 2 }), "working");
});

test("background shells are read from the claude process's own bash children", () => {
  const snap = (cmd) =>
    `/bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1-x.sh 2>/dev/null || true && ` +
    `{ \\builtin unalias -- 'which'; } >/dev/null 2>&1 || true && eval '${cmd}' < /dev/null && pwd -P >| /tmp/claude-4fe2-cwd`;
  const ps = [
    "100 90 claude --rc s",
    `200 100 ${snap("npm run dev")}`,
    "201 200 sleep 400",
    `300 100 ${snap("echo '\\''hi'\\''")}`,
    "400 100 node /usr/lib/some-mcp-server.js",
    `500 1 ${snap("sleep 9")}`,
  ].join("\n");
  assert.deepEqual(parseShells("100", ps), [
    { pid: 200, command: "npm run dev" },
    { pid: 300, command: "echo 'hi'" },
  ]);
  assert.deepEqual(parseShells("100", ""), []);
});

test("background shells as Claude Code 2.1.332 actually runs them", () => {
  // A real `ps -ww -o pid=,ppid=,args=` line, home and snapshot name shortened.
  const real = (pid, cmd, tail = " < /dev/null && pwd -P >| /tmp/claude-2a74-cwd") =>
    `${pid} 100 /bin/bash -c source /home/u/.claude/shell-snapshots/snapshot-bash-1795800253959-xu5z0h.sh 2>/dev/null || true && ` +
    "\\builtin shopt -u extglob 2>/dev/null || true && { \\builtin unalias -- 'which'; \\builtin unset -f -- 'which'; } >/dev/null 2>&1 || true && " +
    "{ \\builtin unalias -- 'unsetenv'; \\builtin unset -f -- 'unsetenv'; } >/dev/null 2>&1 || true && " +
    `eval '${cmd}'${tail}`;
  const ps = [
    real(200, "npm run dev -- --host '\"'\"'0.0.0.0'\"'\"'"),
    real(300, "sleep 613", " && pwd -P >| /tmp/claude-9c1d-cwd"),
  ].join("\n");
  assert.deepEqual(parseShells("100", ps), [
    { pid: 200, command: "npm run dev -- --host '0.0.0.0'" },
    { pid: 300, command: "sleep 613" },
  ]);
});

test("an Esc before any reply hands the prompt back; one after a reply does not", () => {
  const prompt = entry("user", "Write an essay.\nNo tools.", { timestamp: "2026-10-10T10:00:01.000Z" });
  assert.equal(restoredDraft([prompt]), "Write an essay.\nNo tools.");
  const said = entry("assistant", [{ type: "text", text: "Tides are" }], { timestamp: "2026-10-10T10:00:03.000Z" });
  assert.equal(restoredDraft([prompt, said]), null);
  const marker = entry("user", [{ type: "text", text: "[Request interrupted by user]" }], { timestamp: "2026-10-10T10:00:02.000Z" });
  assert.equal(restoredDraft([prompt, marker]), null);
  // A notification turn is nobody's draft, and the recorded session ends on a full turn.
  assert.equal(restoredDraft(until("2026-11-27T17:46:09.200Z")), null);
  assert.equal(restoredDraft(TRANSCRIPT), null);
});

test("the keys that erase a draft err on the side of too many", () => {
  assert.equal(clearDraftPairs("short"), 6);
  assert.equal(clearDraftPairs("a\nb\nc"), 8);
  assert.ok(clearDraftPairs("x".repeat(4000)) >= 100);
  assert.equal(clearDraftPairs("x".repeat(10 ** 6)), 5000);
});

test("a prompt handed back from a turn it shared with a notification is still found", () => {
  const notice = entry("user", "<task-notification>\n<task-id>a1</task-id>\n</task-notification>", {
    timestamp: "2026-10-10T10:00:01.000Z", top: { origin: { kind: "task-notification" }, turnOrigin: "task_notification" },
  });
  const prompt = entry("user", "Write an essay.", { timestamp: "2026-10-10T10:00:01.200Z", top: { origin: { kind: "human" }, turnOrigin: "human" } });
  assert.equal(restoredDraft([notice, prompt]), "Write an essay.");
  assert.equal(restoredDraft([notice]), null);
});

// --- Review fixes ---

test("read from the paste, a notification turn that ended before the prompt went in is not the answer", () => {
  // The prompt was pasted while the agent's notification turn ran; that turn ends
  // with no tool call, and the prompt only comes out of the queue after it.
  const sincePaste = TRANSCRIPT.filter((e) => e.timestamp > "2026-11-27T17:46:09.200Z" && e.timestamp <= "2026-11-27T17:46:10.600Z");
  assert.equal(turnAfter(sincePaste, "2026-11-27T17:46:09.200Z", { fromPaste: true }).outcome, null);
  // A tail window that only holds newer entries still means the turn started.
  assert.equal(turnAfter(sincePaste, "2026-11-27T17:46:09.200Z").outcome.state, "done");
});

const peerTurn = () => {
  const prompt = entry("user", "Reply with OURS.", { timestamp: "2026-10-10T10:00:01.000Z", top: { origin: { kind: "human" }, turnOrigin: "human" } });
  const ours = entry("assistant", [{ type: "text", text: "OURS" }], { timestamp: "2026-10-10T10:00:02.000Z", message: { stop_reason: "end_turn" } });
  const peer = entry("user", "Another Claude session sent a message:\n<agent-message from=\"a1\">done</agent-message>", {
    timestamp: "2026-10-10T10:00:05.000Z", top: { isMeta: true, origin: { kind: "peer" }, turnOrigin: "peer" },
  });
  const theirs = entry("assistant", [{ type: "text", text: "THEIRS" }], { timestamp: "2026-10-10T10:00:06.000Z", message: { stop_reason: "end_turn" } });
  return [prompt, ours, peer, theirs];
};

test("a turn another agent's message opened is a turn of its own, never the answer", () => {
  const turn = turnAfter(peerTurn(), "2026-10-10T10:00:00.000Z");
  assert.deepEqual(turn.outcome, { state: "done", reply: "OURS" });
  assert.equal(turn.later[0].human, false);
  assert.equal(turn.later[0].outcome.reply, "THEIRS");
  const [prompt, ours, peer] = peerTurn();
  const running = mainActivity({
    live: busy, engine: { turn: 2, running: true, at: "2026-10-10T10:00:05.003Z" }, starts: [prompt, ours, peer],
  });
  assert.deepEqual(running, { state: "turn", notification: true, agents: 0 });
});

test("before a send, Esc goes to a turn the user started or a dialog, never to a notification turn", () => {
  const st = (activity) => ({ activity });
  assert.equal(stillRunning(st({ state: "turn", notification: false }), { takers: false }), true);
  assert.equal(stillRunning(st({ state: "turn", notification: true }), { takers: false }), false);
  assert.equal(stillRunning(st({ state: "waiting" }), { takers: false }), true);
  assert.equal(stillRunning(st({ state: "turn", notification: true })), true);
  assert.equal(stillRunning(st({ state: "background" })), false);
});

test("later prompts from other clients are mentioned after the answer", () => {
  const prompt = (text, ts) => entry("user", text, { timestamp: ts, top: { origin: { kind: "human" } } });
  const answer = (text, ts) => entry("assistant", [{ type: "text", text }], { timestamp: ts, message: { stop_reason: "end_turn" } });
  const turn = turnAfter([
    prompt("ours", "2026-10-10T10:00:01.000Z"), answer("A1", "2026-10-10T10:00:02.000Z"),
    prompt("theirs", "2026-10-10T10:00:05.000Z"), answer("A2", "2026-10-10T10:00:06.000Z"),
  ], "2026-10-10T10:00:00.000Z");
  assert.equal(turn.outcome.reply, "A1");
  assert.equal(afterNotes(turn, { state: "idle", agents: 0 })[0],
    'A later prompt ran after this one; it comes as a block marked "(prompt from claude.ai/code or the terminal)" when it did not ' +
    'come from this server, and the text of its turn as blocks marked "(later prompt)".');
});

test("a page of transcript moves forward only: to its end, or to the start of a line not whole yet, or past a line longer than a page", () => {
  const line = (n, e) => `${n} 2026-10-10T10:00:00.000Z ${JSON.stringify(e)}`;
  const page = readPage("10 40 50", [line(10, { a: 1 }), line(20, { b: 2 }), line(30, { c: 3 }), "@END 40 30"].join("\n") + "\n");
  assert.deepEqual(page.entries.map((e) => e[OFF]), [10, 20, 30]);
  assert.equal(page.next, 40);
  assert.equal(page.more, true);
  // Nothing to read.
  assert.equal(readPage("50 50 50", "").next, 50);
  // The transcript was not found this time, or shrank: nothing moves.
  assert.equal(readPage("10 10 0", ""), null);
  // The last line has no newline yet (awk counted one more byte than the range had): it is read again.
  const partial = readPage("10 40 40", [line(10, { a: 1 }), `20 - {"b":`, "@END 41 20"].join("\n"));
  assert.deepEqual([partial.next, partial.entries.length], [20, 1]);
  // A single line longer than a whole page is skipped, page by page.
  const huge = readPage(`0 ${MAX_READ_BYTES} ${MAX_READ_BYTES * 3}`, `0 - {"x":"\n@END ${MAX_READ_BYTES + 1} 0`);
  assert.deepEqual([huge.next, huge.skip], [MAX_READ_BYTES, true]);
});

test("an unknown turn tag from a newer CLI is taken for a prompt", () => {
  const e = entry("user", "hi", { top: { turnOrigin: "remote", origin: { kind: "remote" } } });
  assert.equal(turnAfter([e, entry("assistant", [{ type: "text", text: "OK" }], { timestamp: "2026-10-10T10:00:02.000Z", message: { stop_reason: "end_turn" } })], "2026-10-10T10:00:00.000Z").outcome.reply, "OK");
  const meta = entry("user", "skill body", { top: { isMeta: true, turnOrigin: "remote" } });
  assert.equal(turnAfter([meta], null).startedAt, null);
});

// The transcript fallback, on a CLI too old to tag its turn openings.
const untagged = (entries) => entries.map((e) => {
  const copy = { ...e };
  delete copy.turnOrigin;
  delete copy.origin;
  return copy;
});

test("fallback without turn tags: the end of the transcript decides", () => {
  const old = (iso) => untagged(until(iso));
  const at = (iso) => mainActivity({ live: busy, engine: null, starts: [], durations: old(iso), tail: old(iso) });
  assert.equal(at("2026-11-27T17:45:25.000Z").state, "background");
  assert.deepEqual(at("2026-11-27T17:45:52.000Z"), { state: "turn", notification: false, agents: 1, inferred: true });
  // A notification is still known by its tag in the text.
  assert.equal(at("2026-11-27T17:46:09.500Z").notification, true);
});

// The shell side: the very fragment list_sessions and readState send, run here
// against a copy of the fixtures laid out as on the dev server.
test("the remote fragment finds the debug log's turn line and the transcript's turn entries", () => {
  const root = mkdtempSync(join(tmpdir(), "rc-mcp-test-"));
  try {
    const sid = "2f8bd080-2260-4185-95b2-c821808e7915";
    const S = join(root, "state");
    mkdirSync(S);
    mkdirSync(join(root, "claude", "projects", "-p"), { recursive: true });
    copyFileSync(new URL("fixtures/background-agents.jsonl", import.meta.url), join(root, "claude", "projects", "-p", `${sid}.jsonl`));
    writeFileSync(join(S, "s-1.meta"), JSON.stringify({ mode: "session", sessionId: sid }));
    // The debug log as rotated by the CLI: the newest turn line is in the live file.
    const debug = ENGINE_LOG.trim().split("\n");
    writeFileSync(join(S, "s-1.debug.1"), debug.slice(0, -1).join("\n") + "\n");
    writeFileSync(join(S, "s-1.debug"), "2026-11-27T17:47:09.600Z [DEBUG] something else\n" + debug.at(-1) + "\n");
    const { nonce, section } = sectionMarker();
    const script = `P=; ${activitySections(S, "s-1", section)}`;
    const out = splitSections(execFileSync("bash", ["-c", script], { encoding: "utf-8", env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude") } }), nonce);
    assert.deepEqual(parseEngine(out.ENGINE), { turn: 10, running: false, at: "2026-11-27T17:47:09.586Z" });
    assert.equal(parseJsonl(out.STARTS).length, 5);
    assert.equal(parseJsonl(out.DURATIONS).length, 5);
    assert.equal(out.TAIL.trim(), "");
    assert.deepEqual(activityOf(busy, out), { state: "background", agents: 0 });
    // With no turn line in either log, the end of the transcript comes along.
    rmSync(join(S, "s-1.debug"));
    rmSync(join(S, "s-1.debug.1"));
    const bare = splitSections(execFileSync("bash", ["-c", script], { encoding: "utf-8", env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude") } }), nonce);
    assert.ok(parseJsonl(bare.TAIL).length > 0);
    assert.equal(activityOf(busy, bare).inferred, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the pending mark: time, transcript size in bytes and conversation; a 1.5.1 record's line count; or the bare time", () => {
  const sid = "2f8bd080-2260-4185-95b2-c821808e7915";
  assert.deepEqual(parsePending(`2026-11-27T17:45:25.000Z b51234 ${sid}`), { at: "2026-11-27T17:45:25.000Z", offset: 51234, lines: null, sid });
  assert.deepEqual(parsePending(`2026-11-27T17:45:25.000Z b0 ${sid} launch`), { at: "2026-11-27T17:45:25.000Z", offset: 0, lines: null, sid, launch: true });
  assert.deepEqual(parsePending(`2026-11-27T17:45:25.000Z 512 ${sid}`), { at: "2026-11-27T17:45:25.000Z", offset: null, lines: 512, sid });
  assert.deepEqual(parsePending("2026-11-27T17:45:25.000Z\n"), { at: "2026-11-27T17:45:25.000Z", offset: null, lines: null, sid: null });
  assert.equal(parsePending(""), null);
});

// waitForReply as a whole, its remote side run by a local bash: a dev server
// laid out in a temp dir, with a tmux that only answers what is asked of it.
async function withFakeServer(transcriptLines, status, run, sid = "2f8bd080-2260-4185-95b2-c821808e7915") {
  const root = mkdtempSync(join(tmpdir(), "rc-mcp-wait-"));
  const S = join(root, "state");
  const bin = join(root, "bin");
  for (const d of [S, bin, join(root, "claude", "sessions"), join(root, "claude", "projects", "-p")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "tmux"), '#!/bin/sh\ncase "$1" in\n  display) echo "100 1" ;;\nesac\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(root, "claude", "sessions", "100.json"), JSON.stringify({ sessionId: sid, startedAt: Date.now(), ...status }));
  writeFileSync(join(root, "claude", "projects", "-p", `${sid}.jsonl`), transcriptLines.join("\n") + "\n");
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(root, "claude") };
  setExecForTests(async (command) => {
    try {
      return { code: 0, stdout: execFileSync("bash", ["-c", command], { encoding: "utf-8", env, maxBuffer: 64 * 1024 * 1024 }), stderr: "" };
    } catch (err) {
      return { code: err.status ?? 1, stdout: String(err.stdout || ""), stderr: String(err.stderr || "") };
    }
  });
  try {
    return await run({ S, sid, transcript: join(root, "claude", "projects", "-p", `${sid}.jsonl`) });
  } finally {
    setExecForTests(null);
    rmSync(root, { recursive: true, force: true });
  }
}

test("get_reply reads a long turn to its end before judging it, from the paste line", async () => {
  const at = (s) => `2026-11-27T18:00:${String(s).padStart(2, "0")}.000Z`;
  const lines = [
    JSON.stringify({ type: "user", timestamp: at(1), turnOrigin: "human", origin: { kind: "human" }, message: { role: "user", content: "Do the long job." } }),
    // A turn longer than one page, as a two-hour job writes it.
    ...Array.from({ length: 3500 }, (_, i) =>
      JSON.stringify({ type: "assistant", timestamp: at(2), message: { role: "assistant", content: [{ type: "tool_use", id: `t${i}` }], stop_reason: "tool_use" } })),
    JSON.stringify({ type: "assistant", timestamp: at(3), message: { role: "assistant", content: [{ type: "text", text: "FINAL" }], stop_reason: "end_turn" } }),
  ];
  // Idle since after the turn started: judged on the first page alone, that read as cut short.
  const status = { status: "idle", statusUpdatedAt: Date.parse(at(4)) };
  const result = await withFakeServer(lines, status, ({ S, sid }) =>
    waitForReply(S, "s-1", { mode: "session", sessionId: sid }, { timeoutMs: 0, sid, mark: { at: at(0), offset: 0 } }));
  assert.equal(result.state, "done");
  assert.equal(result.reply, "FINAL");
});

// --- Waiting in a Yield (fixtures recorded from Claude Code 2.1.332) ---
//
// yield.jsonl is a real main transcript, trimmed like background-agents.jsonl:
// a prompt launches a background agent and waits for it in a Yield; a prompt
// pasted during the wait ends it, and the same turn answers it (DURING-YIELD).
// This CLI wrote the main conversation's Yield call only with its result, so
// during the wait the file held its first three lines. yield-subagent.jsonl is
// the agent's own transcript, which waits in a Yield of its own (written at
// once). yield.debug.txt holds the session's `[engine]` and `[Stall]` lines.

const Y_LINES = fixture("yield.jsonl").trim().split("\n");
const Y_LOG = fixture("yield.debug.txt").trim().split("\n");
const Y_SID = "b894dd9f-a91c-49a7-8d46-472e792073a7";
const MAIN_YIELD = "toolu_01Eu2f5bktAUEvFHxhA9UJUN";
const SUB_YIELD = "toolu_014JwzDiSvT3fqLeZkkh3jAg";
const DURING = "2026-11-27T19:48:34.000Z";

/**
 * The fragment readState and list_sessions send, run against the fixtures as
 * the dev server holds them at `upTo`. The sub-agent's transcript is in its
 * conversation's folder ("here"), in another conversation's (as after a
 * /clear), or absent; `quote` adds one that only quotes the main Yield's id.
 */
function yieldFragment({ upTo = DURING, lines = Y_LINES.slice(0, 3), subagent = "here", quote = false, log = Y_LOG, runs = 1, seed = "" }) {
  const root = mkdtempSync(join(tmpdir(), "rc-mcp-yield-"));
  try {
    const S = join(root, "state");
    const dir = join(root, "claude", "projects", "-p");
    mkdirSync(S);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${Y_SID}.jsonl`), lines.join("\n") + "\n");
    const agents = (sid) => {
      mkdirSync(join(dir, sid, "subagents"), { recursive: true });
      return join(dir, sid, "subagents");
    };
    if (subagent) {
      const at = agents(subagent === "here" ? Y_SID : "0e8f2a52-1111-4222-8333-944455556666");
      copyFileSync(new URL("fixtures/yield-subagent.jsonl", import.meta.url), join(at, "agent-a881e3e2d9f9f3e8d.jsonl"));
    }
    if (quote) {
      writeFileSync(join(agents(Y_SID), "agent-reader.jsonl"), JSON.stringify({
        type: "user", timestamp: "2026-11-27T19:47:00.000Z", isSidechain: true,
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_x", content: `{"type":"tool_use","id":"${MAIN_YIELD}"} is in the log` }] },
      }) + "\n");
    }
    writeFileSync(join(S, "s-1.meta"), JSON.stringify({ mode: "session", sessionId: Y_SID }));
    if (seed) writeFileSync(join(S, "s-1.yield"), seed);
    writeFileSync(join(S, "s-1.debug"), log.filter((l) => l.slice(0, 24) <= upTo).join("\n") + "\n");
    const { nonce, section } = sectionMarker();
    let out;
    for (let i = 0; i < runs; i++) {
      out = splitSections(execFileSync("bash", ["-c", `P=; ${activitySections(S, "s-1", section)}`], {
        encoding: "utf-8", env: { ...process.env, CLAUDE_CONFIG_DIR: join(root, "claude") },
      }), nonce);
    }
    let cache = "";
    try { cache = readFileSync(join(S, "s-1.yield"), "utf-8"); } catch { /* none */ }
    return { out, cache };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const waiting = { state: "turn", notification: false, agents: 0, yielding: true };
const notWaiting = { state: "turn", notification: false, agents: 0 };

test("waiting in a Yield: the main conversation's own wait is found, a sub-agent's is not", () => {
  const { out, cache } = yieldFragment({});
  assert.deepEqual(parseYield(out.YIELD), { at: "2026-11-27T19:46:21.915Z", id: MAIN_YIELD });
  assert.deepEqual(activityOf(busy, out), waiting);
  // Each call's owner is found once, and kept.
  assert.deepEqual(cache.trim().split("\n").sort(), [`${MAIN_YIELD} main`, `${SUB_YIELD} other`].sort());
  assert.deepEqual(activityOf(busy, yieldFragment({ runs: 2 }).out), waiting);
  // Without the sub-agent's transcript, its wait cannot be told from the main one's.
  assert.equal(parseYield(yieldFragment({ subagent: false }).out.YIELD).id, SUB_YIELD);
});

test("a sub-agent's Yield is its own wherever its transcript is, and a quoted id proves nothing", () => {
  // A sub-agent alone waiting while the main conversation's turn runs.
  const onlySub = Y_LOG.filter((l) => !l.includes(`tool=Yield toolUseId=${MAIN_YIELD}`));
  assert.equal(parseYield(yieldFragment({ log: onlySub }).out.YIELD), null);
  // Started before a /clear, it keeps its transcript in the old conversation's folder.
  assert.equal(parseYield(yieldFragment({ log: onlySub, subagent: "elsewhere" }).out.YIELD), null);
  // A transcript that only quotes the main conversation's id does not make it another agent's.
  assert.deepEqual(activityOf(busy, yieldFragment({ quote: true }).out), waiting);
  // A CLI that keeps sub-agents' entries in the main transcript marks them as sidechain.
  const sideLine = fixture("yield-subagent.jsonl").trim().split("\n").find((l) => l.includes(SUB_YIELD));
  assert.equal(parseYield(yieldFragment({ log: onlySub, subagent: false, lines: [...Y_LINES.slice(0, 3), sideLine] }).out.YIELD), null);
  assert.equal(parseYield(yieldFragment({ log: onlySub, subagent: false }).out.YIELD).id, SUB_YIELD);
});

test("a Yield that ended, or a turn that ended, is no wait", () => {
  // The log line of its end, a moment before the turn's.
  const ended = yieldFragment({ upTo: "2026-11-27T19:48:35.500Z" });
  assert.equal(parseYield(ended.out.YIELD), null);
  assert.deepEqual(activityOf(busy, ended.out), notWaiting);
  // Its result already in the transcript, the log notwithstanding.
  assert.deepEqual(activityOf(busy, yieldFragment({ lines: Y_LINES.slice(0, 5) }).out), notWaiting);
  // The turn over, the log is not even read for waits.
  const after = yieldFragment({ upTo: "2026-11-27T19:48:37.000Z", lines: Y_LINES });
  assert.equal(after.out.YIELD.trim(), "");
  assert.deepEqual(activityOf(busy, after.out), { state: "background", agents: 1 });
});

test("a Yield only counts once settled, and only in the turn that is running", () => {
  // The main conversation's own, started a moment ago, while its turn runs.
  const now = new Date().toISOString();
  const fresh = Y_LOG.filter((l) => l.slice(0, 24) <= DURING).map((l) => (l.includes(MAIN_YIELD) ? l.replace(/^\S+/, now) : l));
  assert.equal(parseYield(yieldFragment({ log: fresh, upTo: "9999" }).out.YIELD), null);
  assert.equal(parseYield(yieldFragment({ log: fresh.map((l) => l.replace(now, "2026-11-27T19:46:21.915Z")), upTo: "9999" }).out.YIELD).id, MAIN_YIELD);
  // One left from an earlier turn.
  const earlier = [Y_LOG[3], "2026-11-27T19:47:00.000Z [DEBUG] [engine] turn 2 start"];
  assert.equal(parseYield(yieldFragment({ log: earlier, upTo: "9999" }).out.YIELD), null);
  assert.equal(parseYield(""), null);
  assert.equal(parseYield("not a line"), null);
  // Ids are taken as the log writes them, whatever their prefix.
  assert.deepEqual(parseYield(`2026-11-27T19:46:21.915Z abc_123\n2026-11-27T19:46:20.000Z ${MAIN_YIELD}`), { at: "2026-11-27T19:46:21.915Z", id: "abc_123" });
  const yielding = { at: "2026-11-27T19:46:21.915Z", id: MAIN_YIELD };
  const engine = (at) => ({ turn: 1, running: true, at });
  assert.equal(mainActivity({ live: busy, engine: engine("2026-11-27T19:46:19.124Z"), yielding }).yielding, true);
  assert.equal(mainActivity({ live: busy, engine: engine("2026-11-27T19:47:00.000Z"), yielding }).yielding, undefined);
  // Idle, waiting on a dialog, or no turn running: whatever the log says.
  assert.equal(mainActivity({ live: { status: "idle" }, engine: engine("2026-11-27T19:46:19.124Z"), yielding }).state, "idle");
  assert.equal(mainActivity({ live: { status: "waiting" }, engine: engine("2026-11-27T19:46:19.124Z"), yielding }).state, "waiting");
  assert.equal(mainActivity({ live: busy, engine: { turn: 1, running: false, at: "2026-11-27T19:46:30.000Z" }, yielding }).state, "background");
});

test("the main transcript has the last word: a tool still running, or anything written after the call, is no wait", () => {
  const engine = { turn: 1, running: true, at: "2026-11-27T19:46:19.124Z" };
  const yielding = { at: "2026-11-27T19:46:21.915Z", id: "toolu_other" };
  const entries = parseJsonl(Y_LINES.slice(0, 3).join("\n"));
  assert.equal(waitingInYield(yielding, engine, entries), true);
  // A foreground tool of the main conversation, started before an agent's Yield, still running.
  const bash = { type: "assistant", timestamp: "2026-11-27T19:46:21.000Z", isSidechain: false,
    message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_bash", name: "Bash", input: {} }], stop_reason: "tool_use" } };
  assert.equal(waitingInYield(yielding, engine, [...entries, bash]), false);
  // A Yield call written as soon as it was made is no obstacle.
  const call = { ...bash, message: { ...bash.message, content: [{ type: "tool_use", id: "toolu_other", name: "Yield", input: {} }] } };
  assert.equal(waitingInYield(yielding, engine, [...entries, call]), true);
  // The main conversation moved on after the call started.
  assert.equal(waitingInYield(yielding, engine, [...entries, { ...bash, timestamp: "2026-11-27T19:46:30.000Z", message: { role: "assistant", content: [{ type: "text", text: "x" }] } }]), false);
  // A tool left without a result by an earlier turn does not count.
  assert.equal(waitingInYield(yielding, engine, [{ ...bash, timestamp: "2026-11-27T19:40:00.000Z" }, ...entries]), true);
  assert.equal(waitingInYield(null, engine, entries), false);
});

test("get_reply notes a wait that opened after the answer", async () => {
  const lines = [...Y_LINES];
  const status = { status: "busy", statusUpdatedAt: Date.parse("2026-11-27T19:50:00.000Z") };
  const result = await withFakeServer(lines, status, ({ S, sid }) => {
    writeFileSync(join(S, "s-1.debug"), [
      ...Y_LOG,
      "2026-11-27T19:50:00.000Z [DEBUG] [engine] turn 2 start",
      "2026-11-27T19:50:01.000Z [INFO] [Stall] tool_dispatch_start tool=Yield toolUseId=toolu_later permissionDecisionMs=0",
    ].join("\n") + "\n");
    return waitForReply(S, "s-1", { mode: "session", sessionId: sid }, { timeoutMs: 0, sid, mark: { at: DURING, offset: 0 } });
  }, Y_SID);
  assert.equal(result.reply, "DURING-YIELD");
  assert.ok(result.after.some((n) => /now waiting on its background work/.test(n)), result.after.join(" | "));
  assert.equal(afterNotes({ later: [] }, waiting)[0], result.after.find((n) => /now waiting/.test(n)));
});

test("before a send, a turn waiting in a Yield gets no Esc; an interrupt, or a slash command, still stops it", () => {
  const st = { activity: { state: "turn", notification: false, agents: 0, yielding: true } };
  assert.equal(stillRunning(st, { takers: false }), false);
  assert.equal(stillRunning(st), true);
  assert.equal(stillRunning(st, { takers: false, slash: true }), true);
  // A notification turn takes a slash command as before.
  assert.equal(stillRunning({ activity: { state: "turn", notification: true } }, { takers: false, slash: true }), false);
});

test("a Yield's owner is kept: another agent's at once, the main conversation's once the call is old enough", () => {
  const young = new Date(Date.now() - 4000).toISOString();
  const log = [Y_LOG[0].replace(/^\S+/, new Date(Date.now() - 6000).toISOString()),
    `${young} [INFO] [Stall] tool_dispatch_start tool=Yield toolUseId=toolu_young permissionDecisionMs=0`];
  const { out, cache } = yieldFragment({ log, upTo: "9999", lines: [] });
  assert.equal(parseYield(out.YIELD).id, "toolu_young");
  assert.equal(cache, "");
  // An end line whose details happen to say "start" is no running turn, even with a Yield open after it.
  const ended = [...Y_LOG.slice(0, 4), "2026-11-27T19:47:00.000Z [DEBUG] [engine] turn 1 end (reason=user start)",
    "2026-11-27T19:47:01.000Z [INFO] [Stall] tool_dispatch_start tool=Yield toolUseId=toolu_after permissionDecisionMs=0"];
  assert.equal(yieldFragment({ log: ended, upTo: "9999" }).out.YIELD.trim(), "");
  // What the cache says is not looked up again.
  assert.equal(yieldFragment({ seed: `${MAIN_YIELD} other\n` }).out.YIELD.trim(), "");
  // The main conversation's own call, written to its transcript at once, stays its own.
  const written = Y_LINES.slice(0, 4);
  assert.deepEqual(activityOf(busy, yieldFragment({ lines: written }).out), waiting);
});

test("list_sessions: a wait in a Yield reads as working in the background, accepting prompts", () => {
  const text = liveStatusText(busy, null, Date.now(), { state: "turn", notification: false, agents: 1, yielding: true });
  assert.equal(text, "working in the background: background agents or tasks running, main conversation waiting on them and accepting prompts");
  assert.match(text, /^working/);
});

test("a prompt pasted during a Yield is folded into that turn, which answers it", () => {
  const entries = parseJsonl(fixture("yield.jsonl"));
  const turn = turnAfter(entries, DURING, { fromPaste: true });
  assert.deepEqual(turn.outcome, { state: "done", reply: "DURING-YIELD" });
  assert.equal(turn.startedAt, "2026-11-27T19:48:35.045Z");
  // Before the paste, nothing had answered it: the wait was still on.
  assert.deepEqual(turnAfter(entries.slice(0, 3), DURING, { fromPaste: true }).outcome, null);
});
