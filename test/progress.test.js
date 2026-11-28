// get_reply's blocks and `since`: what the main conversation wrote, read from
// the transcript in byte ranges on a fake dev server (a temp dir, a tmux that
// answers what is asked of it, the real awk and tac), so the shell side runs as
// it does on the dev server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, appendFileSync, utimesSync, readdirSync, existsSync, symlinkSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HROOT = mkdtempSync(join(tmpdir(), "rc-mcp-progress-"));
process.env.REMOTE_STATE_DIR = join(HROOT, "state");
process.env.PROJECTS_BASE_DIR = join(HROOT, "projects");

const {
  turnAfter, afterNotes, formatOutcome, waitForReply, setExecForTests, createMcpServer, parsePending,
  compactEntry, progressItems, selectBlocks, buildProgress, activityLine, duration, awkEntries, awkRange,
  parseSince, formatSince, FROM_THE_PROMPT, promptKey, promptDigest, sentDigests, OFF, renderShown, cutText, clip, waitBudget,
  pollTimeout, stoppedStatus, stoppedStatusText, statusWords, parseJsonl, activitySections, sectionMarker, splitSections,
  MAX_PROGRESS_CHARS, MAX_CALL_MS, MAX_REPLY_CHARS, POLL_GRACE_MS, POLL_TIMEOUT_MS, MAX_READ_BYTES, BIG_LINE_BYTES,
} = await import("../server.js");

test.after(() => {
  setExecForTests(null);
  rmSync(HROOT, { recursive: true, force: true });
});

const fixture = (name) => readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf-8");
const textOf = (r) => r.content.map((c) => c.text).join("\n");

// progress.jsonl is a real main transcript (Claude Code 2.1.332), trimmed to
// its main-chain lines: a prompt (sent through this server) whose turn writes
// STEP-ONE, launches a background agent, writes NEEDS DECISION, runs Write,
// Bash and Read, and ends on FINAL-ANSWER; the agent's notification then opens
// a turn that writes NOTIFIED, runs Bash and ends on NOTE-DONE.
const P_LINES = fixture("progress.jsonl").trim().split("\n");
const P_SID = "f1d37a7b-affe-4c94-95c3-4f204552375a";
const P_SENT = "2026-11-28T13:00:07.000Z";
const P_PROMPT = JSON.parse(P_LINES[0]).message.content;
/** Where each line of `lines` starts in the file they make. */
const offsets = (lines) => lines.reduce((acc, l) => [...acc, acc.at(-1) + Buffer.byteLength(l) + 1], [0]);
const P_OFF = offsets(P_LINES);

// compact-summary.jsonl is a real compaction (Claude Code 2.1.332), trimmed
// and made anonymous: the `compact_boundary` entry, then the summary, tagged
// `turnOrigin: "human"` with the time of the prompt it summarises (15:00:01).
// The summary is made as long as a real one (some 19 KB), past BIG_LINE_BYTES.
const COMPACTED = fixture("compact-summary.jsonl").trim().split("\n").map((l, i) => {
  if (i === 0) return l;
  const e = JSON.parse(l);
  e.message.content += `\n\n${"Earlier work, summarised. ".repeat(200)}`;
  return JSON.stringify(e);
});

// --- The fake dev server ---

const H = { state: join(HROOT, "state"), bin: join(HROOT, "bin"), claude: join(HROOT, "claude"), projects: join(HROOT, "projects") };
const H_ID = "s-1";
const H_TR = join(H.claude, "projects", "-p", `${P_SID}.jsonl`);
const writeStatus = (status, sid = P_SID) =>
  writeFileSync(join(H.claude, "sessions", "100.json"), JSON.stringify({ sessionId: sid, startedAt: Date.now(), ...status }));
let commands = [];
let hook = null;
let fakeEnv = null;
/** Run a command on the fake dev server, as the exec stand-in does. */
const runFake = (command) => ({ code: 0, stdout: execFileSync("bash", ["-c", command], { encoding: "utf-8", env: fakeEnv, maxBuffer: 64 * 1024 * 1024 }), stderr: "" });

/**
 * `lines` is the transcript of `s-1` (none: no session record at all), `status`
 * the status file of its process (none: no process), `alive` whether tmux has
 * the session, `sent` the prompts this server sent (they go into <id>.sent),
 * `now` the dev server's clock. With `noMawk`, the PATH has no mawk, and its
 * awk logs each run to `awk.log`. Every command is kept in `commands`; `hook`
 * can stand in for the run of one.
 */
function fakeServer(lines, status, { pending = `${P_SENT} b0 ${P_SID}`, sent = [P_PROMPT], alive = true, meta = {}, now = null, noMawk = false } = {}) {
  rmSync(HROOT, { recursive: true, force: true });
  for (const d of [H.state, H.bin, join(H.claude, "sessions"), join(H.claude, "projects", "-p"), join(H.projects, "proj")]) {
    mkdirSync(d, { recursive: true });
  }
  const up = join(HROOT, "tmux-up");
  if (alive) writeFileSync(up, "");
  writeFileSync(join(H.bin, "tmux"), [
    "#!/bin/sh", 'case "$1" in', '  display) echo "100 1" ;;', `  has-session) [ -e "${up}" ] ;;`,
    `  new-session) : > "${up}" ;;`, `  capture-pane) [ -e "${up}" ] && echo "https://claude.ai/code/session_01ABC" ;;`, "esac", "",
  ].join("\n"), { mode: 0o755 });
  writeFileSync(join(H.bin, "date"), [
    "#!/bin/sh", 'if [ "$1" = "-u" ] && [ "$2" = "+%s%3N" ] && [ -n "$FAKE_NOW" ]; then echo "$FAKE_NOW"; else exec /usr/bin/date "$@"; fi', "",
  ].join("\n"), { mode: 0o755 });
  if (status) writeStatus(status);
  if (lines) {
    writeFileSync(H_TR, lines.join("\n") + "\n");
    writeFileSync(join(H.state, `${H_ID}.meta`), JSON.stringify({ mode: "session", name: "s", sessionId: P_SID, dir: join(H.projects, "proj"), ...meta }));
    if (pending) writeFileSync(join(H.state, `${H_ID}.pending`), pending);
    if (sent.length) writeFileSync(join(H.state, `${H_ID}.sent`), sent.map((t) => `${P_SENT} ${promptDigest(t)}\n`).join(""));
  }
  let path = `${H.bin}:${process.env.PATH}`;
  if (noMawk) {
    // Every command of the system's own directories but mawk and awk, and an awk that is mawk under another name.
    const links = join(HROOT, "links");
    mkdirSync(links);
    // A name already linked is skipped by name: with /bin a link to /usr/bin, a dangling link would read as missing.
    const linked = new Set(["mawk", "awk"]);
    for (const dir of ["/usr/bin", "/bin"]) {
      for (const name of readdirSync(dir)) {
        if (!linked.has(name)) symlinkSync(join(dir, name), join(links, name));
        linked.add(name);
      }
    }
    writeFileSync(join(H.bin, "awk"), `#!/bin/sh\necho run >> "${join(HROOT, "awk.log")}"\nexec ${realpathSync("/usr/bin/awk")} "$@"\n`, { mode: 0o755 });
    path = `${H.bin}:${links}`;
  }
  fakeEnv = { ...process.env, PATH: path, CLAUDE_CONFIG_DIR: H.claude, ...(now && { FAKE_NOW: String(now) }) };
  commands = [];
  hook = null;
  setExecForTests(async (command, opts = {}) => {
    commands.push({ command, timeoutMs: opts.timeoutMs });
    if (hook) {
      const r = await hook(command, opts);
      if (r) return r;
    }
    try {
      return runFake(command);
    } catch (err) {
      return { code: err.status ?? 1, stdout: String(err.stdout || ""), stderr: String(err.stderr || "") };
    }
  });
}

async function callTool(name, args) {
  const r = await createMcpServer()._registeredTools[name].handler(args, {});
  return { text: textOf(r), isError: Boolean(r.isError) };
}
const getReply = (args = {}) => callTool("get_reply", { id: H_ID, wait_seconds: 0, ...args });
const sinceOf = (text) => text.match(/\n\nsince: (\S+)$/)?.[1];
/** The start offsets of the transcript ranges the polls read ("START=<n>"). */
const pageStarts = () => commands.map((c) => c.command.match(/START=(\d+);/)?.[1]).filter(Boolean).map(Number);
const wait = (opts) => waitForReply(H.state, H_ID, { mode: "session", sessionId: P_SID }, { timeoutMs: 0, sid: P_SID, mark: { at: P_SENT, offset: 0 }, ...opts });

// Synthetic transcripts, in the shape the CLI writes (role before content).
const entry = (type, content, extra = {}) => ({
  type, timestamp: extra.timestamp, message: { role: type, content, ...(extra.message || {}) }, ...extra.top,
});
const at = (s) => `2026-11-28T15:00:${String(s).padStart(2, "0")}.000Z`;
const human = (t, text = "go") => entry("user", text, { timestamp: t, top: { turnOrigin: "human", origin: { kind: "human" } } });
const said = (t, text, stop = "tool_use") => entry("assistant", [{ type: "text", text }], { timestamp: t, message: { stop_reason: stop } });
const ranTool = (t, i, input = { command: `echo ${i}` }) =>
  entry("assistant", [{ type: "tool_use", id: `u${i}`, name: "Bash", input }], { timestamp: t, message: { stop_reason: "tool_use" } });
const toolResult = (t, i, content = "x") => entry("user", [{ type: "tool_result", tool_use_id: `u${i}`, content }], { timestamp: t });
const notified = (t) => entry("user", "<task-notification>done</task-notification>", { timestamp: t, top: { turnOrigin: "task_notification", origin: { kind: "task-notification" } } });
const jsonl = (entries) => entries.map((e) => JSON.stringify(e));
const idleAfter = (s) => ({ status: "idle", statusUpdatedAt: Date.parse(at(s)) });
const busyNow = () => ({ status: "busy", statusUpdatedAt: Date.now() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- Blocks while the turn runs ---

test("mid-turn, the reply gives what the main conversation wrote, each block with its time, and ends on since", async () => {
  fakeServer(P_LINES.slice(0, 9), { status: "busy", statusUpdatedAt: Date.parse("2026-11-28T13:00:14.000Z") }, { now: Date.parse("2026-11-28T13:00:20.000Z") });
  const { text, isError } = await getReply();
  assert.equal(isError, false);
  assert.match(text, /^Session "s-1" status: working\n\nActivity: turn running for 12s · 3 tool calls · background agents: 1 launched in this turn\n/);
  assert.match(text, /Text from the main conversation since the prompt \(2 blocks, times in UTC\):\n\n\[13:00:11\] STEP-ONE: vou lançar[^\n]*\n\n\[13:00:13\] NEEDS DECISION: deve o notes\.txt/);
  assert.match(text, /still working after 0s/);
  // The prompt this server sent, the tool calls and their results never appear.
  assert.doesNotMatch(text, /Do these steps|python3|Async agent launched|notes\.txt \(file state/);
  // The last line points at the last entry read: the tool result of line 9.
  assert.equal(sinceOf(text), `2026-11-28T13:00:22.594Z@${P_OFF[8]}`);
});

test("the same since gives the same blocks, and the returned since gives nothing new", async () => {
  fakeServer(P_LINES.slice(0, 9), busyNow());
  const first = (await getReply()).text;
  const since = `2026-11-28T13:00:11.803Z@${P_OFF[1]}`;
  const a = (await getReply({ since })).text;
  const b = (await getReply({ since })).text;
  assert.equal(a.replace(/status: [^\n]*/, ""), b.replace(/status: [^\n]*/, ""));
  assert.match(a, /after `since` \(1 block, times in UTC\):\n\n\[13:00:13\] NEEDS DECISION/);
  assert.doesNotMatch(a, /STEP-ONE/);
  const again = (await getReply({ since: sinceOf(first) })).text;
  assert.match(again, /The main conversation wrote no text after `since`\./);
  assert.doesNotMatch(again, /STEP-ONE|NEEDS DECISION/);
  assert.equal(sinceOf(again), sinceOf(first));
  // Text written later comes with the next call, from the same since.
  appendFileSync(H_TR, P_LINES.slice(9, 12).join("\n") + "\n");
  writeStatus({ status: "idle", statusUpdatedAt: Date.now() });
  const done = (await getReply({ since: sinceOf(first) })).text;
  assert.match(done, /Reply from session "s-1":\n\nFINAL-ANSWER\n\nsince: 2026-11-28T13:00:24\.138Z@\d+$/);
  assert.doesNotMatch(done, /STEP-ONE|NEEDS DECISION/);
});

test("the reading cost follows what was written after since: each poll starts at since, and the part before it is read in index form", async () => {
  fakeServer(P_LINES, idleAfter(1));
  const since = `2026-11-28T13:00:24.138Z@${P_OFF[11]}`;
  await getReply({ since });
  assert.deepEqual(pageStarts(), [P_OFF[11]]);
  // The range from the prompt to since was read once, in index form (only inputs, endings, tool stubs).
  assert.equal(commands.filter((c) => c.command.includes("-v idx=1")).length, 1);
  // Without since, the read starts at the prompt.
  fakeServer(P_LINES, idleAfter(1));
  await getReply();
  assert.deepEqual(pageStarts(), [0]);
});

test("a final answer after since comes once; at or before since, the reply says it was returned", async () => {
  fakeServer(P_LINES, { status: "idle", statusUpdatedAt: Date.now() });
  const all = (await getReply()).text;
  // The final answer comes before the blocks of the turns after it.
  assert.match(all, /\[13:00:13\] NEEDS DECISION[^\n]*\n\nReply from session "s-1":\n\nFINAL-ANSWER\n\nText from the main conversation after the final answer \(2 blocks, times in UTC\):\n\n\[13:00:42\] \(notification turn\) NOTIFIED: o subagente[^\n]*\n\n\[13:00:43\] \(notification turn\) NOTE-DONE\n\n/);
  // The later turn's ending is a block; the note only counts the turn and names its mark.
  assert.match(all, /\(Since this answer, a turn opened by background-agent notifications ran; its text, ending included, comes as blocks marked "\(notification turn\)"\.\)/);
  assert.equal(all.match(/NOTE-DONE/g).length, 1);
  assert.equal(sinceOf(all), `2026-11-28T13:00:43.240Z@${P_OFF[19]}`);
  const repeat = (await getReply({ since: sinceOf(all) })).text;
  assert.match(repeat, /The turn in session "s-1" ended, and its final answer was returned before: it is not after `since`\./);
  assert.doesNotMatch(repeat, /FINAL-ANSWER|NOTE-DONE|NOTIFIED|Since this answer/);
  assert.match(repeat, /Activity: turn ran for 16s · 4 tool calls · no background agents running/);
  // From just before the answer: the answer, and the later turn's blocks.
  const before = (await getReply({ since: `2026-11-28T13:00:23.486Z@${P_OFF[10]}` })).text;
  assert.match(before, /Reply from session "s-1":\n\nFINAL-ANSWER[\s\S]*NOTIFIED[\s\S]*NOTE-DONE/);
});

test("the note on later turns counts those with an entry after since, and none a returned since has passed", async () => {
  // N1: a repeat with the returned since said the notification turn's text "comes as blocks", with none in the reply.
  fakeServer(jsonl([human(at(1)), said(at(2), "ANSWER", "end_turn"), notified(at(3)), said(at(4), "NOTE-DONE", "end_turn")]), idleAfter(5), { sent: ["go"] });
  const first = (await getReply()).text;
  assert.match(first, /\[15:00:04\] \(notification turn\) NOTE-DONE[\s\S]*Since this answer, a turn opened by background-agent notifications ran/);
  const again = (await getReply({ since: sinceOf(first) })).text;
  assert.doesNotMatch(again, /NOTE-DONE|Since this answer/);
  // A time alone: the turn counts when it has an entry later than the time.
  assert.doesNotMatch((await getReply({ since: at(4) })).text, /NOTE-DONE|Since this answer/);
  assert.match((await getReply({ since: at(3) })).text, /\[15:00:04\] \(notification turn\) NOTE-DONE[\s\S]*Since this answer, a turn opened/);
  // A since inside a later turn's block: the rest of that block comes, and the note counts its turn.
  const turn = turnAfter([human(at(1)), said(at(2), "ANSWER", "end_turn"), notified(at(3)), said(at(4), "NOTE-DONE", "end_turn")].map((e, i) => Object.assign(e, { [OFF]: i * 10 })), at(0));
  const cutIn = { time: at(4), offset: 30, chars: 4 };
  assert.equal(afterNotes(turn, null, { since: cutIn, exact: true }).length, 1);
  assert.equal(afterNotes(turn, null, { since: { ...cutIn, chars: 0 }, exact: true }).length, 0);
});

test("the final answer of an ended turn comes whatever the size limit cut before it, once, and the since reads the blocks it skipped", async () => {
  // R1: three blocks of 3,000 characters before the answer: only two fit.
  const lines = jsonl([human(at(1)), said(at(2), "A".repeat(3000)), said(at(3), "B".repeat(3000)), said(at(4), "C".repeat(3000)), said(at(5), "FINAL-ANSWER", "end_turn")]);
  const off = offsets(lines);
  fakeServer(lines, idleAfter(6), { sent: ["go"] });
  const first = (await getReply()).text;
  // A line before the answer says that blocks before it were cut, and the notice after it says how many.
  assert.match(first, /BBB\n\n\(The size limit cut the blocks before the final answer: 1 more block is not returned yet\. To get it, call get_reply again with `since` from the last line of this reply\.\)\n\nReply from session "s-1":\n\nFINAL-ANSWER\n\n\(Cut at the size limit of 8000 characters per reply: 1 more block, 3000 characters of text, is not returned yet\. Call get_reply again with `since` from the last line of this reply: it gives the rest, and not the final answer again\.\)\n\nsince: /);
  assert.doesNotMatch(first, /CCC/);
  // The since points at the last block returned, and its flag at the answer it gave.
  assert.equal(sinceOf(first), `${at(3)}@${off[2]}!${off[4]}`);
  const second = (await getReply({ since: sinceOf(first) })).text;
  assert.match(second, /\(1 block, times in UTC\):\n\n\[15:00:04\] C{3000}\n\nThe turn in session "s-1" ended, and its final answer was returned before: an earlier reply gave it, as `since` records\.\n\nsince: /);
  assert.doesNotMatch(second, /FINAL-ANSWER/);
  assert.match((await getReply({ since: sinceOf(second) })).text, /final answer was returned before: it is not after `since`/);
  // Without the flag (a reply that was lost before its since was kept), the answer comes again.
  const unflagged = (await getReply({ since: `${at(3)}@${off[2]}` })).text;
  assert.match(unflagged, /C{3000}\n\nReply from session "s-1":\n\nFINAL-ANSWER\n\nsince: /);
  // A flag that names another entry, or a position that does not check out, gives the answer as well.
  assert.match((await getReply({ since: `${at(3)}@${off[2]}!${off[3]}` })).text, /Reply from session "s-1":\n\nFINAL-ANSWER/);
  assert.match((await getReply({ since: `${at(0)}@${off[2]}!${off[4]}` })).text, /Reply from session "s-1":\n\nFINAL-ANSWER/);
});

test("the pages of an answer whose blocks pass the size limit carry the answer once in all", async () => {
  // N: eight blocks of 3,000 characters before the answer, two per page.
  const lines = jsonl([human(at(1)), ...[2, 3, 4, 5, 6, 7, 8, 9].map((s) => said(at(s), String(s).repeat(3000))), said(at(10), "FINAL-ANSWER", "end_turn")]);
  fakeServer(lines, idleAfter(11), { sent: ["go"] });
  let since;
  let answers = 0;
  let pages = 0;
  for (; pages < 10; pages++) {
    const r = (await getReply(since ? { since } : {})).text;
    answers += (r.match(/FINAL-ANSWER/g) || []).length;
    since = sinceOf(r);
    if (!/Cut at the size limit/.test(r)) break;
    assert.match(since, /!\d+$/);
  }
  assert.equal(pages, 3);
  assert.equal(answers, 1);
});

test("a time alone as since gives the blocks later than it, read from the prompt on; a position whose line no longer has its time falls back to the time", async () => {
  fakeServer(P_LINES, { status: "idle", statusUpdatedAt: Date.now() });
  const bare = (await getReply({ since: "2026-11-28T13:00:13Z" })).text;
  assert.match(bare, /after `since` \(1 block[\s\S]*after the final answer \(2 blocks/);
  assert.match(bare, /NEEDS DECISION/);
  assert.doesNotMatch(bare, /STEP-ONE/);
  // Every poll starts at the prompt: nothing is searched by time.
  assert.deepEqual(pageStarts(), [0]);
  // The offset of NEEDS DECISION's line with another time (as after a /clear): the time decides.
  const moved = (await getReply({ since: `2026-11-28T13:00:12.000Z@${P_OFF[4]}` })).text;
  assert.match(moved, /NEEDS DECISION/);
  // An offset inside a line is no position either.
  const inside = (await getReply({ since: `2026-11-28T13:00:11.803Z@${P_OFF[4] + 3}` })).text;
  assert.match(inside, /NEEDS DECISION/);
  assert.doesNotMatch(inside, /STEP-ONE/);
  // A value that is no since at all is refused.
  const bad = await getReply({ since: "yesterday" });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /since must be the value of the `since:` line/);
});

test("a time alone as since gives every block later than it, also when the transcript is not in time order", async () => {
  // N1: real transcripts hold main-chain entries older than a line before them.
  const lines = jsonl([human(at(1)), said(at(5), "LATER-A"), said(at(3), "EARLY-STAMP"), said(at(6), "LATER-C"), said(at(7), "END", "end_turn")]);
  fakeServer(lines, idleAfter(8), { sent: ["go"] });
  const text = (await getReply({ since: at(4) })).text;
  assert.match(text, /\(2 blocks, times in UTC\):\n\n\[15:00:05\] LATER-A\n\n\[15:00:06\] LATER-C\n\nReply from session "s-1":\n\nEND/);
  assert.doesNotMatch(text, /EARLY-STAMP/);
  // The since it returns is a position: the next call reads on from there.
  assert.equal(sinceOf(text), `${at(7)}@${offsets(lines)[4]}`);
});

test("since: its forms, and what parseSince takes", () => {
  assert.deepEqual(parseSince("2026-11-28T13:00:13.343Z@1933"), { time: "2026-11-28T13:00:13.343Z", iso: "2026-11-28T13:00:13.343Z", offset: 1933, chars: 0 });
  assert.deepEqual(parseSince("2026-11-28T13:00:13.343Z@1933+800"), { time: "2026-11-28T13:00:13.343Z", iso: "2026-11-28T13:00:13.343Z", offset: 1933, chars: 800 });
  assert.deepEqual(parseSince("2026-11-28T13:00:13Z"), { time: "2026-11-28T13:00:13Z", iso: "2026-11-28T13:00:13.000Z" });
  // The flag of an answer returned after the position.
  assert.deepEqual(parseSince("2026-11-28T13:00:13.343Z@1933!5120"), { time: "2026-11-28T13:00:13.343Z", iso: "2026-11-28T13:00:13.343Z", offset: 1933, chars: 0, answered: 5120 });
  assert.equal(parseSince("2026-11-28T13:00:13.343Z@1933+800!5120").answered, 5120);
  for (const bad of ["", "2026-11-28", "2026-11-28T13:00:13Z@", "2026-11-28T13:00:13Z@-1", "2026-11-28T13:00:13Z@5.1", "2026-11-28T25:00:00Z", "x@1", "2026-11-28T13:00:13Z!5", "2026-11-28T13:00:13Z@1!", "2026-11-28T13:00:13Z@1!5+3"]) {
    assert.equal(parseSince(bad), null, bad);
  }
  for (const s of ["2026-11-28T13:00:13.343Z@1933", "2026-11-28T13:00:13.343Z@1933+800", "2026-11-28T13:00:13Z", "2026-11-28T13:00:13.343Z@1933!5120", "2026-11-28T13:00:13.343Z@1933+800!5120"]) {
    assert.equal(formatSince(parseSince(s)), s);
  }
});

// --- Exact positions: ties and cuts ---

test("blocks with the same time lose nothing and repeat nothing: entries of the same millisecond, and an entry with several text blocks", async () => {
  const t = at(2);
  const two = entry("assistant", [{ type: "text", text: `ONE ${"a".repeat(3000)}` }, { type: "thinking", thinking: "" }, { type: "text", text: `TWO ${"b".repeat(3000)}` }], { timestamp: t, message: { stop_reason: "tool_use" } });
  const lines = jsonl([human(at(1)), two, said(t, `THREE ${"c".repeat(3000)}`), said(t, "FOUR"), ranTool(t, 1), said(at(3), "END", "end_turn")]);
  fakeServer(lines, idleAfter(9), { sent: ["go"] });
  const seen = [];
  let since;
  let answers = 0;
  for (let i = 0; i < 10; i++) {
    const r = (await getReply(since ? { since } : {})).text;
    seen.push(...[...r.matchAll(/\] (ONE|THREE|FOUR)|\n\n(TWO)/g)].map((m) => m[1] || m[2]));
    // The final answer comes with the first reply, and the pages after it say it was returned.
    if (/Reply from session "s-1":\n\nEND/.test(r)) answers++;
    else assert.match(r, /final answer was returned before: an earlier reply gave it/);
    if (!/Cut at the size limit/.test(r)) break;
    since = sinceOf(r);
  }
  // The entry with two text blocks is one block, its texts one after the other.
  assert.deepEqual(seen, ["ONE", "TWO", "THREE", "FOUR"]);
  assert.equal(answers, 1);
  assert.match(since, /@\d+!\d+$/);
});

test("a block longer than a whole reply comes in parts, cut between characters, and continues where it was cut", async () => {
  const face = "😀";
  const long = "y".repeat(MAX_PROGRESS_CHARS - 40) + face.repeat(40) + " TAIL";
  fakeServer(jsonl([human(at(1)), said(at(2), long), said(at(3), "NEXT")]), busyNow(), { sent: ["go"] });
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  const first = (await getReply()).text;
  assert.doesNotMatch(first, lone);
  const since = sinceOf(first);
  assert.match(since, /@\d+\+\d+$/);
  const second = (await getReply({ since })).text;
  assert.match(second, /\(continued\) [^\n]*TAIL\n\n\[15:00:03\] NEXT/);
  const part1 = first.match(/\[15:00:02\] (y+[^\n]*)…/)[1];
  const part2 = second.match(/\(continued\) ([^\n]*TAIL)/)[1];
  assert.equal(part1 + part2, long);
  assert.ok(renderShown([{ at: at(2), body: part1, cut: true }]).length <= MAX_PROGRESS_CHARS + 2);
});

test("selectBlocks and buildProgress: oldest first within the budget; the answer is given when it is after since, whatever was cut", () => {
  const item = (offset, n) => ({ offset, at: at(1), time: at(1), origin: null, text: String(offset).padEnd(n, "x") });
  const items = [item(10, 3000), item(20, 3000), item(30, 3000), item(40, 100)];
  const first = selectBlocks(items);
  assert.deepEqual(first.shown.map((i) => i.offset), [10, 20]);
  assert.deepEqual(first.rest, { blocks: 2, chars: 3100 });
  assert.deepEqual(first.last, { offset: 20, time: at(1), chars: 0 });
  const next = selectBlocks(items, { since: { offset: 20, chars: 0 }, exact: true });
  assert.deepEqual(next.shown.map((i) => i.offset), [30, 40]);
  assert.equal(next.rest, null);
  // The rendered blocks stay within the budget.
  assert.ok(renderShown(first.shown).length <= MAX_PROGRESS_CHARS);
  // The answer's state: after since, given; at or before it, returned before.
  const said3 = (t, n) => Object.assign(said(t, "x".repeat(n)), { [OFF]: Number(t.slice(17, 19)) * 10 });
  const entries = [Object.assign(human(at(1)), { [OFF]: 0 }), said3(at(2), 3000), said3(at(3), 3000), said3(at(4), 3000), Object.assign(said(at(5), "END", "end_turn"), { [OFF]: 50 })];
  const turn = turnAfter(entries, at(0));
  const progress = (since) => buildProgress({ turn, entries, state: "done", exact: Boolean(since), lastSeen: { offset: 50, time: at(5) } }, { since, sent: new Set([promptDigest("go")]) });
  const cut = progress(null);
  assert.deepEqual([cut.answer, cut.split, cut.rest.beforeAnswer, cut.since], ["shown", 50, true, `${at(3)}@30!50`]);
  assert.equal(progress({ time: at(5), offset: 50, chars: 0 }).answer, "before");
  // The flag of the answer at 50: returned, and kept while the pages are before it.
  const flagged = progress({ time: at(1), offset: 0, chars: 0, answered: 50 });
  assert.deepEqual([flagged.answer, flagged.since], ["returned", `${at(3)}@30!50`]);
  assert.deepEqual([progress({ time: at(2), offset: 20, chars: 0, answered: 50 }).answer, progress({ time: at(2), offset: 20, chars: 0, answered: 50 }).since], ["returned", `${at(5)}@50`]);
  assert.equal(progress({ time: at(2), offset: 20, chars: 0, answered: 40 }).answer, "shown");
});

// --- Prompts ---

test("prompts this server sent are left out; one from elsewhere is one short line, marked", async () => {
  const typed = `Please also check the README\n\nand the CHANGELOG ${"z".repeat(300)}`;
  fakeServer(jsonl([human(at(1), "from the PM"), said(at(2), "A", "end_turn"), human(at(3), typed), said(at(4), "B", "end_turn")]), idleAfter(9), { sent: ["from the PM"] });
  const text = (await getReply()).text;
  assert.doesNotMatch(text, /from the PM/);
  const line = text.match(/\[15:00:03\] \(prompt from claude\.ai\/code or the terminal\) ([^\n]*)/)[1];
  assert.ok(line.startsWith("Please also check the README and the CHANGELOG zzz"));
  assert.ok(line.endsWith("…") && line.length === 120, String(line.length));
  // Its turn's text is marked as a later prompt's, and the note counts it.
  assert.match(text, /\[15:00:04\] \(later prompt\) B/);
  assert.match(text, /A later prompt ran after this one/);
});

test("a prompt is told apart by the digest of its text as the transcript shows it", () => {
  const pasted = JSON.parse(P_LINES[0]).message.content;
  assert.equal(promptKey(pasted), promptKey("Do these steps in order, each as its own message. 1. Write one short sentence that starts with STEP-ONE: saying what you will do. 2. Use the Agent tool once with run_in_background true, subagent_type general-purpose, description \"helper\", prompt \"Run the Bash command `sleep 25` and then answer with the single word HELPED.\" 3. Write one short sentence that starts with NEEDS DECISION: asking whether notes.txt should stay. 4. Use the Write tool to create notes.txt with the content hello. 5. Use the Bash tool in the foreground to run: python3 -c \"import time; time.sleep(8)\" 6. Use the Read tool on notes.txt. 7. Reply with exactly: FINAL-ANSWER. Later, when the helper agent notification arrives: write one sentence that starts with NOTIFIED:, then run the Bash command `echo done`, then reply with exactly: NOTE-DONE. Do not call the Yield tool."));
  assert.equal(promptKey("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep it short</command-args>"), "/compact keep it short");
  assert.equal(promptKey("<bash-input>ls -la</bash-input>"), "!ls -la");
  assert.equal(promptDigest("  a\n\tb "), promptDigest("a b"));
  // The log, and the prompt files of a session from before it.
  const d = sentDigests(`2026-11-28T13:00:07.000Z ${promptDigest("x")}\nnot a line\n`, `${Buffer.from("y").toString("base64")}\n\n`);
  assert.deepEqual([...d].sort(), [promptDigest("x"), promptDigest("y")].sort());
});

test("send_prompt logs the digest of what it sends, and its reply has the get_reply form, with since", async () => {
  fakeServer(jsonl([human(at(1)), said(at(2), "OLD", "end_turn")]), idleAfter(3), { sent: [] });
  const r = await callTool("send_prompt", { id: H_ID, prompt: "Reply with exactly: PONG", wait_seconds: 0 });
  assert.equal(r.isError, false, r.text);
  const pending = parsePending(readFileSync(join(H.state, `${H_ID}.pending`), "utf-8"));
  assert.equal(pending.offset, readFileSync(H_TR).length);
  assert.match(readFileSync(join(H.state, `${H_ID}.sent`), "utf-8"), new RegExp(`^\\S+Z ${promptDigest("Reply with exactly: PONG")}\\n$`));
  assert.match(r.text, /^Session "s-1" status: /);
  assert.match(r.text, /\n\nsince: \S+$/);
  // The session picks the prompt up and answers: the prompt is not a block, the answer is the reply.
  appendFileSync(H_TR, jsonl([human(new Date(Date.now() + 1000).toISOString(), "Reply with exactly: PONG"), said(new Date(Date.now() + 2000).toISOString(), "PONG", "end_turn")]).join("\n") + "\n");
  writeStatus({ status: "idle", statusUpdatedAt: Date.now() + 3000 });
  const got = (await getReply({ since: sinceOf(r.text) })).text;
  assert.match(got, /Reply from session "s-1":\n\nPONG\n\nsince: /);
  assert.doesNotMatch(got, /Reply with exactly|OLD/);
  // The log keeps its last lines only.
  for (let i = 0; i < 3; i++) await callTool("send_prompt", { id: H_ID, prompt: `p${i}`, wait_seconds: 0 });
  assert.equal(readFileSync(join(H.state, `${H_ID}.sent`), "utf-8").trim().split("\n").length, 4);
});

// --- Reading back from the end ---

test("a session started with a prompt and driven at claude.ai/code: get_reply reads back from the end to the latest prompt only", async () => {
  fakeServer(null, null, { alive: false });
  const started = await callTool("start_session", { name: "s", path: "proj", prompt: "go", trust_folder: true });
  assert.equal(started.isError, false, started.text);
  const id = started.text.match(/^Session started: (\S+)/m)[1];
  const sid = JSON.parse(readFileSync(join(H.state, `${id}.meta`), "utf-8")).sessionId;
  const pending = readFileSync(join(H.state, `${id}.pending`), "utf-8");
  assert.match(pending, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z b0 ${sid} launch$`));
  assert.match(readFileSync(join(H.state, `${id}.sent`), "utf-8"), new RegExp(` ${promptDigest("go")}\\n$`));
  const base = Date.parse(parsePending(pending).at);
  const t = (s) => new Date(base + s * 1000).toISOString();
  const lines = [human(t(1)), said(t(2), "LAUNCH-ANSWER", "end_turn")];
  // A day of work at claude.ai/code: many turns, then the latest prompt and its answer.
  for (let i = 0; i < 4500; i++) lines.push(ranTool(t(3), i), toolResult(t(3), i));
  lines.push(human(t(4), "latest, typed at claude.ai/code"), said(t(5), "LATEST-ANSWER", "end_turn"));
  writeFileSync(join(H.claude, "projects", "-p", `${sid}.jsonl`), jsonl(lines).join("\n") + "\n");
  writeStatus({ status: "idle", statusUpdatedAt: base + 6000 }, sid);
  commands = [];
  const reply = (await callTool("get_reply", { id, wait_seconds: 0 })).text;
  assert.match(reply, /\(prompt from claude\.ai\/code or the terminal\) latest, typed at claude\.ai\/code/);
  assert.match(reply, /Reply from session "[^"]+":\n\nLATEST-ANSWER/);
  assert.doesNotMatch(reply, /LAUNCH-ANSWER/);
  // One read, from the line of the latest prompt.
  const file = readFileSync(join(H.claude, "projects", "-p", `${sid}.jsonl`));
  assert.deepEqual(pageStarts(), [file.indexOf(JSON.stringify(lines.at(-2)))]);
});

test("without a prompt within the read-back cap, the reply says that earlier text is left out", async () => {
  // A CLI too old to tag its prompts: none is found back from the end, and the read starts at the earliest line read.
  const untagged = (t, text) => entry("user", text, { timestamp: t });
  fakeServer(jsonl([untagged(at(1), "go"), said(at(2), "EARLY")]), busyNow(), { pending: null });
  assert.match((await getReply()).text, /EARLY/);
  const text = textOf(formatOutcome("s-1", { state: "running", pane: "", status: "working", capped: true, turn: null }, { waitedSeconds: 0 }));
  assert.match(text, /more than 64 MiB back in the transcript[^)]*earlier text is left out of it, and is at claude\.ai\/code\.\)/);
});

test("a read back from the end keeps the newest matching line while the line after it is still being written", () => {
  // R2: tac glues a last line with no newline yet to the line before it.
  fakeServer(jsonl([human(at(1)), said(at(2), "A", "end_turn"), notified(at(3))]), busyNow(), { sent: ["go"] });
  appendFileSync(H_TR, `{"parentUuid":"x","isSidechain":false,"type":"assistant","timestamp":"${at(4)}","message":{"role":"assis`);
  const { nonce, section } = sectionMarker();
  const out = splitSections(runFake(`P="100 1"; ` + activitySections(H.state, H_ID, section)).stdout, nonce);
  assert.equal(parseJsonl(out.STARTS || "").at(-1)?.turnOrigin, "task_notification");
});

test("a line written while the latest prompt is read back from the end does not move where the reply starts", async () => {
  // N2: the file grows between the stat and the tac, once; the read back is done again.
  const lines = jsonl([human(at(1), "first"), said(at(2), "FIRST-ANSWER", "end_turn"), human(at(3), "latest"), said(at(4), "LATEST-ANSWER", "end_turn")]);
  fakeServer(lines, idleAfter(9), { pending: null, sent: ["first", "latest"] });
  const side = JSON.stringify({ isSidechain: true, type: "assistant", timestamp: at(5), message: { role: "assistant", content: [{ type: "text", text: "s".repeat(2000) }] } });
  const flag = join(HROOT, "raced");
  hook = async (command) => {
    if (!command.includes("@@INDEX:")) return null;
    return runFake(command.replace("BKR=$(tac", `[ -e "${flag}" ] || { : > "${flag}"; printf '%s\\n' '${side}' >> "$TR"; }; BKR=$(tac`));
  };
  const text = (await getReply()).text;
  assert.ok(existsSync(flag));
  assert.match(text, /Reply from session "s-1":\n\nLATEST-ANSWER/);
  assert.doesNotMatch(text, /FIRST-ANSWER|before the prompt/);
  assert.deepEqual(pageStarts(), [offsets(lines)[2]]);
});

test("a host whose awk is not mawk reads the transcript with awk", async () => {
  // R3: mawk is used where it is installed, awk elsewhere.
  fakeServer(jsonl([human(at(1)), said(at(2), "STEP"), said(at(3), "FINAL-ANSWER", "end_turn")]), idleAfter(4), { sent: ["go"], pending: null, noMawk: true });
  assert.throws(() => runFake("command -v mawk"));
  const text = (await getReply()).text;
  assert.match(text, /\[15:00:02\] STEP\n\nReply from session "s-1":\n\nFINAL-ANSWER/);
  assert.ok(readFileSync(join(HROOT, "awk.log"), "utf-8").length > 0);
});

// --- What one read costs ---

test("long lines nothing reads in full go out as stubs; the text of the main conversation goes out whole", () => {
  const big = "x".repeat(BIG_LINE_BYTES * 3);
  const lines = jsonl([
    toolResult(at(1), 1, big), ranTool(at(2), 2, { command: "cat", content: big }),
    said(at(3), `TEXT ${big}`), { ...said(at(4), "SIDE"), isSidechain: true, padding: big },
    entry("user", big, { timestamp: at(5), top: { isMeta: true } }),
  ]);
  const root = mkdtempSync(join(tmpdir(), "rc-mcp-awk-"));
  try {
    const tr = join(root, "t.jsonl");
    writeFileSync(tr, lines.join("\n") + "\n");
    const out = execFileSync("bash", ["-c", `TR=${tr}; ${awkRange(0, readFileSync(tr).length)}`], { encoding: "utf-8" });
    const entries = awkEntries(out);
    assert.deepEqual(entries.map((e) => e[OFF]), offsets(lines).slice(0, 5));
    assert.ok(out.length < BIG_LINE_BYTES * 3 + 2000, String(out.length));
    assert.deepEqual(entries[0].message.content, [{ type: "tool_result", tool_use_id: "u1", async: false }]);
    assert.deepEqual(entries[1].message.content, [{ type: "tool_use", id: "u2", name: "Bash", background: false }]);
    assert.equal(entries[2].message.content[0].text, `TEXT ${big}`);
    assert.equal(entries[3].isSidechain, true);
    assert.equal(entries[4].type, "other");
    assert.match(out, /^@END \d+ \d+$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the index before since sends one line per run of tool calls, and the activity line counts them all", async () => {
  // N: it sent a stub per tool call, 2.18 MB per call for a turn 55 MB long.
  const agent = entry("assistant", [{ type: "tool_use", id: "ua", name: "Agent", input: { prompt: "help", run_in_background: true } }], { timestamp: at(2), message: { stop_reason: "tool_use" } });
  const lines = [human(at(1)), agent, toolResult(at(2), "a")];
  for (let i = 0; i < 3000; i++) lines.push(ranTool(at(3), i), toolResult(at(3), i));
  lines.push(said(at(4), "MID"));
  const before = jsonl(lines);
  const all = [...before, ...jsonl([ranTool(at(5), "late"), toolResult(at(5), "late")])];
  fakeServer(all, busyNow(), { sent: ["go"] });
  let index = "";
  hook = async (command) => {
    if (!command.includes("@@INDEX:")) return null;
    const r = runFake(command);
    index = r.stdout;
    return r;
  };
  const text = (await getReply({ since: `${at(4)}@${offsets(before)[before.length - 1]}` })).text;
  assert.match(text, /Activity: turn running for [^·]+ · 3002 tool calls · background agents: 1 launched in this turn\n/);
  assert.match(index, /^@TOOLS \d+ 3001 1$/m);
  assert.ok(index.length < 4000, String(index.length));
  // A run after the turn ended is not the turn's.
  const t = turnAfter([human(at(1)), said(at(2), "A", "end_turn"), notified(at(3))].map((e, i) => Object.assign(e, { [OFF]: i * 10 })), at(0));
  const tools = [{ offset: 5, calls: 2, agents: 0 }, { offset: 25, calls: 7, agents: 0 }];
  assert.match(activityLine({ turn: t, state: "done", live: { status: "idle" }, window: 30, tools }), / · 2 tool calls · /);
});

// agent-async.jsonl is a real Agent call and its tool result (Claude Code
// 2.1.332), made anonymous: the input has no `run_in_background`, as the CLI
// runs agents in the background by default, and the result says
// `isAsync: true`, `status: "async_launched"`. Real ones are some 6 KB long,
// past BIG_LINE_BYTES, so the prompt is made as long.
const ASYNC = fixture("agent-async.jsonl").trim().split("\n").map((l) => {
  const e = JSON.parse(l);
  const long = `${"Count the files in the test folder and report the number. ".repeat(60)}`;
  if (e.type === "assistant") e.message.content[0].input.prompt = long;
  else { e.toolUseResult.prompt = long; e.message.content[0].content[0].text += long; }
  return JSON.stringify(e);
});
const ASYNC_ID = JSON.parse(ASYNC[0]).message.content[0].id;

test("an agent call counts as launched in the background by its result's async marker, with no run_in_background", async () => {
  // N: "background agents: 0 launched in this turn" while the agent the turn launched ran.
  assert.ok(ASYNC.every((l) => l.length > BIG_LINE_BYTES));
  assert.equal("run_in_background" in JSON.parse(ASYNC[0]).message.content[0].input, false);
  const head = jsonl([human(at(1))]);
  const tail = jsonl([ranTool(at(3), 1), toolResult(at(3), 1), said(at(4), "MID")]);
  const lines = [...head, ...ASYNC, ...tail];
  const off = offsets(lines);
  const launched = /background agents: 1 launched in this turn\n/;
  // Read whole in the window: both long lines go out as stubs, which keep the call's id and the marker.
  fakeServer(lines, busyNow(), { sent: ["go"] });
  assert.match((await getReply()).text, launched);
  // Read in index form before since: the run counts it.
  fakeServer(lines, busyNow(), { sent: ["go"] });
  let index = "";
  hook = async (command) => {
    if (!command.includes("@@INDEX:")) return null;
    const r = runFake(command);
    index = r.stdout;
    return r;
  };
  assert.match((await getReply({ since: `${at(4)}@${off[lines.length - 1]}` })).text, launched);
  assert.match(index, /^@TOOLS \d+ 2 1$/m);
  // The call before since, its result after it: the result in the window decides.
  fakeServer(lines, busyNow(), { sent: ["go"] });
  hook = null;
  assert.match((await getReply({ since: `2026-11-28T15:00:02.100Z@${off[2]}` })).text, launched);
  // A short result, kept whole, is marked by compactEntry from its toolUseResult.
  const short = JSON.parse(fixture("agent-async.jsonl").trim().split("\n")[1]);
  assert.deepEqual(compactEntry(short).message.content, [{ type: "tool_result", tool_use_id: ASYNC_ID, async: true }]);
});

test("the async marker is found past braces in the result's strings, and not in quoted text", () => {
  const pad = "x".repeat(BIG_LINE_BYTES);
  const result = (content, tur) => JSON.stringify({ ...toolResult(at(3), 1, content), toolUseResult: tur });
  const dir = mkdtempSync(join(tmpdir(), "rc-mcp-async-"));
  try {
    const marked = (...lines) => {
      writeFileSync(join(dir, "t.jsonl"), `${lines.join("\n")}\n`);
      const size = Buffer.byteLength(lines.join("\n")) + 1;
      const out = execFileSync("bash", ["-c", awkRange(0, size)], { encoding: "utf-8", env: { PATH: process.env.PATH, TR: join(dir, "t.jsonl") } });
      return awkEntries(out).map((e) => e.message.content[0].async);
    };
    const quoted = `{"status":"async_launched","isAsync":true}`;
    assert.deepEqual(marked(
      result(pad, { prompt: "if (x) { y }", isAsync: true, status: "async_launched" }),
      result(pad, { prompt: "}{", status: "async_launched" }),
      result(pad, { stdout: `echo '${quoted}'`, stderr: "" }),
      result(`${pad} ${quoted}`, { stdout: "", interrupted: false }),
    ), [true, true, false, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("compactEntry marks a tool result async only when it is the entry's only one", () => {
  const two = { ...entry("user", [
    { type: "tool_result", tool_use_id: "a", content: "x" }, { type: "tool_result", tool_use_id: "b", content: "x" },
  ], { timestamp: at(3) }), toolUseResult: { isAsync: true, status: "async_launched" } };
  assert.deepEqual(compactEntry(two).message.content.map((b) => b.async), [false, false]);
  const one = { ...toolResult(at(3), "a"), toolUseResult: { isAsync: true, status: "async_launched" } };
  assert.deepEqual(compactEntry(one).message.content.map((b) => b.async), [true]);
});

test("an agent call whose result has no async marker ran in the foreground, unless its input asked for the background", () => {
  const call = (input) => entry("assistant", [{ type: "tool_use", id: "ua", name: "Agent", input }], { timestamp: at(2), message: { stop_reason: "tool_use" } });
  const result = (tur) => ({ ...toolResult(at(2), "a"), ...(tur && { toolUseResult: tur }) });
  const line = (entries) => {
    const turn = turnAfter([human(at(1)), ...entries].map(compactEntry).map((e, i) => Object.assign(e, { [OFF]: i * 10 })), at(0));
    return activityLine({ turn, entries: turn.entries, state: "running", live: { status: "busy" } });
  };
  assert.match(line([call({ prompt: "p" }), result({ status: "completed" })]), /background agents: 0 launched/);
  // An older CLI: the flag in the input, and a result that may not say it; counted once either way.
  assert.match(line([call({ prompt: "p", run_in_background: true }), result({ status: "completed" })]), /background agents: 1 launched/);
  assert.match(line([call({ prompt: "p", run_in_background: true }), result({ isAsync: true, status: "async_launched" })]), /background agents: 1 launched/);
  // No result yet: the input decides.
  assert.match(line([call({ prompt: "p" })]), /background agents: 0 launched/);
});

test("compactEntry drops the tool's output a second time, and keeps each block's place", () => {
  const raw = parseJsonl(fixture("tool-result.jsonl"));
  const [thinking, call, result] = raw.map(compactEntry);
  assert.equal("toolUseResult" in result, false);
  assert.ok("toolUseResult" in raw[2]);
  assert.deepEqual(thinking.message.content, [{ type: "thinking" }]);
  assert.deepEqual(result.message.content, [{ type: "tool_result", tool_use_id: "toolu_01U7z6haA3rTiiEdhyFrSLkF", async: false }]);
  assert.deepEqual(call.message.content[0], { type: "tool_use", id: raw[1].message.content[0].id, name: "Write", background: false });
  // A model may pass the background flag as a string; the CLI takes it, and so does the count.
  const agent = compactEntry(JSON.parse(P_LINES[2]));
  assert.equal(agent.message.content[0].background, true);
  const turn = turnAfter([human(at(1)), ...raw.map(compactEntry), said(at(9), "DONE", "end_turn")], at(0));
  assert.deepEqual(turn.outcome, { state: "done", reply: "DONE" });
  assert.match(activityLine({ turn, state: "done", live: { status: "idle" } }), /1 tool call · no background agents running$/);
});

test("a read the call's time cut short says so, and the next call with the new since reads further", async () => {
  const lines = [human(at(1)), said(at(2), "FIRST-ANSWER", "end_turn"), notified(at(3))];
  for (let i = 0; i < 1500; i++) lines.push(ranTool(at(4), i, { command: "x".repeat(6000) }));
  lines.push(said(at(5), "LATE-TEXT"));
  fakeServer(jsonl(lines), busyNow(), { sent: ["go"] });
  // The first page is read; the call's time is over before the next one.
  const slowPages = (budgetEnd) => {
    hook = async (command) => {
      if (command.includes("START=")) await sleep(Math.max(0, budgetEnd - Date.now() + 20));
      return null;
    };
    return budgetEnd;
  };
  const first = await wait({ budgetEnd: slowPages(Date.now() + 300) });
  assert.ok(first.readTo < first.fileEnd, `${first.readTo} of ${first.fileEnd}`);
  const p1 = buildProgress(first, { sent: new Set([promptDigest("go")]) });
  const r1 = textOf(formatOutcome("s-1", first, { waitedSeconds: 0, progress: p1 }));
  assert.match(r1, /This call's time ran out after reading \d+ of the \d+ bytes of transcript/);
  assert.doesNotMatch(r1, /wrote no text/);
  const since = parseSince(p1.since);
  const second = await wait({ budgetEnd: slowPages(Date.now() + 300), since });
  assert.ok(second.readTo > first.readTo, `${second.readTo} after ${first.readTo}`);
  assert.equal(second.window, since.offset);
});

test("a last read that is slow and times out ends the call with what was read before it", async () => {
  fakeServer(P_LINES.slice(0, 9), busyNow());
  // The first poll reads; every later one is too slow for its timeout.
  let polls = 0;
  hook = async (command) => {
    if (!command.includes("START=")) return null;
    if (polls++ === 0) return null;
    throw new Error("SSH command timed out after 5000ms");
  };
  const result = await wait({ timeoutMs: 4000, budgetEnd: Date.now() + 4000 });
  assert.equal(result.state, "running");
  assert.equal(result.timedOut, true);
  const text = textOf(formatOutcome("s-1", result, { waitedSeconds: 4, progress: buildProgress(result, { sent: new Set([promptDigest(P_PROMPT)]) }) }));
  assert.match(text, /NEEDS DECISION/);
  assert.match(text, /\(This call's time ran out before its read of the session was done, so this reply holds only what was read before\./);
  // Through the tool, too: a reply with the status, not an SSH error, even when the only poll times out.
  hook = async (command) => {
    if (command.includes("START=")) throw new Error("SSH command timed out after 5000ms");
    return null;
  };
  const r = await getReply();
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /^Session "s-1" status: working\n[\s\S]*time ran out before its read of the session was done[\s\S]*still working after 0s/);
  assert.match(r.text, /\n\nsince: \S+$/);
});

test("a call that read nothing, with no since and no send mark, ends on a since that reads from the prompt", async () => {
  // R2: it ended on the dev server's clock, and the next call lost the blocks written before it.
  fakeServer(jsonl([human(at(1), "typed at claude.ai/code"), said(at(2), "EARLY-BLOCK"), ranTool(at(3), 1)]), busyNow(), { pending: null, sent: [] });
  for (const slow of ["START=", "@@INDEX:"]) {
    hook = async (command) => {
      if (command.includes(slow)) throw new Error("SSH command timed out after 5000ms");
      return null;
    };
    const first = await getReply();
    assert.match(first.text, /time ran out before its read of the session was done/);
    assert.equal(sinceOf(first.text), FROM_THE_PROMPT, slow);
    hook = null;
    const second = (await getReply({ since: sinceOf(first.text) })).text;
    assert.match(second, /after `since` \(2 blocks, times in UTC\):\n\n\[15:00:01\] \(prompt from claude\.ai\/code or the terminal\) typed at claude\.ai\/code\n\n\[15:00:02\] EARLY-BLOCK/, slow);
  }
  // With a send mark, its time is the since.
  fakeServer(jsonl([human(at(1)), said(at(2), "EARLY-BLOCK")]), busyNow(), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  hook = async (command) => {
    if (command.includes("START=")) throw new Error("SSH command timed out after 5000ms");
    return null;
  };
  assert.equal(sinceOf((await getReply()).text), at(0));
});

test("a call that ends between two pages with the answer read gives it: its since passes the answer", async () => {
  // The answer on the first page, a second page that times out: the reply was "still working", and its since said the answer was returned.
  const lines = [human(at(1)), said(at(2), "FINAL-ANSWER", "end_turn"), notified(at(3))];
  for (let i = 0; i < 1500; i++) lines.push(ranTool(at(4), i, { command: "x".repeat(6000) }));
  fakeServer(jsonl(lines), busyNow(), { sent: ["go"] });
  let polls = 0;
  hook = async (command) => {
    if (command.includes("START=") && polls++ > 0) throw new Error("SSH command timed out after 5000ms");
    return null;
  };
  const result = await wait({ timeoutMs: 0, budgetEnd: Date.now() + 20000 });
  assert.equal(polls, 2);
  assert.deepEqual([result.state, result.reply, result.timedOut], ["done", "FINAL-ANSWER", true]);
  const text = textOf(formatOutcome("s-1", result, { waitedSeconds: 0, progress: buildProgress(result, { sent: new Set([promptDigest("go")]) }) }));
  assert.match(text, /Reply from session "s-1":\n\nFINAL-ANSWER/);
  assert.match(text, /time ran out before its read of the session was done/);
});

test("no read starts past the call's budget, and each has a timeout that ends it within 5 s of it", async () => {
  assert.equal(pollTimeout(1_000_000 + 100_000, 1_000_000), POLL_TIMEOUT_MS);
  assert.equal(pollTimeout(1_000_000 + 10_000, 1_000_000), 10_000 + POLL_GRACE_MS);
  assert.equal(pollTimeout(1_000_000, 1_000_000), POLL_GRACE_MS);
  assert.equal(pollTimeout(1_000_000 - 50_000, 1_000_000), POLL_GRACE_MS);
  assert.ok(MAX_CALL_MS + POLL_GRACE_MS < 170000);
  assert.equal(waitBudget(999, 0, 0).waitSeconds, 150);
  assert.equal(waitBudget(90, 0, 100000).timeoutMs, 50000);
  fakeServer(jsonl([human(at(1)), said(at(2), "working")]), busyNow(), { sent: ["go"] });
  const t0 = Date.now();
  await wait({ budgetEnd: t0 + 2000 });
  assert.ok(commands.every((c) => c.timeoutMs <= 2000 + POLL_GRACE_MS), commands.map((c) => c.timeoutMs).join(","));
  // A /clear seen past the budget is not followed by another read.
  fakeServer(jsonl([human(at(1)), said(at(2), "working")]), null, { sent: ["go"] });
  writeStatus({ status: "busy", statusUpdatedAt: Date.now() }, "0e8f2a52-1111-4222-8333-944455556666");
  const budgetEnd = Date.now() + 200;
  hook = async (command) => {
    if (command.includes("START=")) await sleep(budgetEnd - Date.now() + 20);
    return null;
  };
  const cleared = await wait({ budgetEnd });
  assert.equal(cleared.state, "running");
  assert.equal(commands.filter((c) => c.command.includes("START=")).length, 1);
  assert.equal(cleared.status, "working");
});

test("after a /clear, the new conversation is recorded with a short timeout, and a write that times out does not end the call", async () => {
  const cleared = "0e8f2a52-1111-4222-8333-944455556666";
  fakeServer(jsonl([human(at(1)), said(at(2), "working")]), null, { sent: ["go"] });
  writeStatus({ status: "busy", statusUpdatedAt: Date.now() }, cleared);
  const isWrite = (c) => c.includes("base64 -d >") && c.includes(`${H_ID}.meta`);
  hook = async (command) => {
    if (isWrite(command)) throw new Error("SSH command timed out after 5000ms");
    return null;
  };
  const result = await wait({ budgetEnd: Date.now() + 3000 });
  assert.equal(result.sid, cleared);
  const writes = commands.filter((c) => isWrite(c.command));
  assert.equal(writes.length, 1);
  assert.ok(writes[0].timeoutMs <= POLL_GRACE_MS, String(writes[0].timeoutMs));
});

test("a call whose budget is spent before its reads starts none of them, and ends at once", async () => {
  // N3: every read is as slow as its timeout lets it be (an SSH link that stalls).
  fakeServer(jsonl([human(at(1)), said(at(2), "working")]), busyNow(), { sent: ["go"] });
  hook = async (command, opts) => {
    await sleep(Math.max(0, (opts.timeoutMs ?? 0) - 50));
    return null;
  };
  const budgetEnd = Date.now();
  const spent = await wait({ budgetEnd });
  assert.ok(Date.now() - budgetEnd < 500, `${Date.now() - budgetEnd} ms past the budget`);
  assert.equal(commands.length, 0);
  assert.deepEqual([spent.state, spent.timedOut], ["running", true]);
  // Spent while locate runs: no poll follows it, and the reply keeps the since it was given.
  fakeServer(jsonl([human(at(1)), said(at(2), "working")]), busyNow(), { sent: ["go"] });
  const end = Date.now() + 200;
  hook = async (command) => {
    if (command.includes("@@INDEX:")) await sleep(end - Date.now() + 20);
    return null;
  };
  const since = parseSince(`${at(2)}@${offsets(jsonl([human(at(1))]))[1]}`);
  const located = await wait({ budgetEnd: end, since });
  assert.equal(commands.filter((c) => c.command.includes("START=")).length, 0);
  assert.ok(Date.now() - end < POLL_GRACE_MS);
  const text = textOf(formatOutcome("s-1", { ...located, status: "working" }, { waitedSeconds: 0, progress: buildProgress(located, { since }) }));
  assert.match(text, /This call's time ran out before its read of the session was done/);
  assert.match(text, new RegExp(`\\n\\nsince: ${formatSince(since).replace(/[.+]/g, "\\$&")}$`));
});

test("the turn-closing entries are read once per call, back from the end; the agents of the turn before count while it runs", async () => {
  const closing = (t, n) => ({ parentUuid: null, isSidechain: false, type: "system", subtype: "turn_duration", timestamp: t, pendingBackgroundAgentCount: n });
  const before = jsonl([human(at(0), "earlier"), said(at(0), "E", "end_turn"), closing(at(0), 1)]);
  const lines = [...before, ...jsonl([human(at(1)), said(at(2), "WORKING-ON-IT"), ranTool(at(3), 1)])];
  const mark = offsets(lines)[3];
  fakeServer(lines, busyNow(), { pending: `${at(0)} b${mark} ${P_SID}`, sent: ["go"] });
  const text = (await getReply()).text;
  assert.match(text, /WORKING-ON-IT/);
  assert.match(text, /Activity: turn running for [^·]+ · 1 tool call · background agents: 0 launched in this turn, 1 running when the turn before it ended/);
  // Once by the reply's own reads (readState, before them, reads them for list_sessions' words), each time back from the end.
  const reads = commands.filter((c) => c.command.includes("@@INDEX:") || c.command.includes("START="));
  assert.equal(reads.filter((c) => c.command.includes('"subtype":"turn_duration"')).length, 1);
  assert.ok(commands.filter((c) => c.command.includes('"subtype":"turn_duration"')).every((c) => c.command.includes(`tac "$TR"`)));
});

// --- Turn logic kept from 1.5.1 ---

test("idle with no ending is only cut short on a second read: the last entry can land just after the status flips", async () => {
  const status = { status: "idle", statusUpdatedAt: Date.parse("2026-11-28T13:00:24.140Z") };
  fakeServer(P_LINES.slice(0, 11), status);
  setTimeout(() => appendFileSync(H_TR, P_LINES[11] + "\n"), 500);
  const late = await wait();
  assert.equal(late.state, "done");
  assert.equal(late.reply, "FINAL-ANSWER");
  fakeServer(P_LINES.slice(0, 11), status);
  assert.equal((await wait()).state, "ended");
  // A turn end seen once is confirmed after its full delay, however near the deadline it was seen.
  fakeServer(P_LINES.slice(0, 11), status);
  setTimeout(() => appendFileSync(H_TR, P_LINES[11] + "\n"), 2500);
  assert.equal((await wait({ timeoutMs: 2000 })).state, "done");
});

test("the launch mark yields to a later human prompt, and the mark of a send_prompt keeps the first one", async () => {
  const lines = jsonl([human(at(1)), said(at(2), "FIRST-ANSWER", "end_turn"), human(at(10), "second"), said(at(11), "SECOND-ANSWER", "end_turn")]);
  fakeServer(lines, idleAfter(12), { pending: `${at(0)} b0 ${P_SID} launch`, sent: ["go"] });
  assert.match((await getReply()).text, /Reply from session "s-1":\n\nSECOND-ANSWER/);
  fakeServer(lines, idleAfter(12), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  const sent = (await getReply()).text;
  assert.match(sent, /Reply from session "s-1":\n\nFIRST-ANSWER\n\nText from the main conversation after the final answer \(2 blocks, times in UTC\):\n\n\[15:00:10\] \(prompt from claude\.ai\/code or the terminal\) second\n\n\[15:00:11\] \(later prompt\) SECOND-ANSWER/);
});

test("a turn that compacted itself gives its final answer: the summary is no prompt, with a launch mark, a send mark or none", async () => {
  // R1: the summary carries `turnOrigin: "human"`; taken for the latest prompt, the reply found no anchor and was "still working" for good.
  const lines = [...jsonl([human(at(1)), ranTool(at(2), 1), toolResult(at(3), 1)]), ...COMPACTED, ...jsonl([ranTool(at(5), 2), toolResult(at(6), 2), said(at(7), "FINAL-AFTER-COMPACT", "end_turn")])];
  const off = offsets(lines);
  assert.ok(Buffer.byteLength(lines[4]) > BIG_LINE_BYTES && lines[4].indexOf('"isCompactSummary":true') > 400);
  for (const pending of [`${at(0)} b0 ${P_SID} launch`, `${at(0)} b0 ${P_SID}`, null]) {
    fakeServer(lines, idleAfter(8), { pending, sent: ["go"] });
    const text = (await getReply()).text;
    assert.match(text, /Activity: turn ran for 6s · 2 tool calls · no background agents running\n\nReply from session "s-1":\n\nFINAL-AFTER-COMPACT\n\nsince: /, `${pending}: ${text}`);
    assert.doesNotMatch(text, /being continued|prompt from claude\.ai/);
    // Read from the prompt, not from the summary.
    assert.deepEqual(pageStarts(), [0]);
  }
  // From a since after the summary: the index of the range before it opens no turn at the summary either.
  fakeServer(lines, idleAfter(8), { pending: `${at(0)} b0 ${P_SID} launch`, sent: ["go"] });
  const text = (await getReply({ since: `${at(5)}@${off[5]}` })).text;
  assert.match(text, /Activity: turn ran for 6s · 2 tool calls · no background agents running\n\nReply from session "s-1":\n\nFINAL-AFTER-COMPACT/);
  // The read back of the last turn openings leaves it out as well.
  const { nonce, section } = sectionMarker();
  const out = splitSections(runFake(`P="100 1"; ` + activitySections(H.state, H_ID, section)).stdout, nonce);
  assert.deepEqual(parseJsonl(out.STARTS || "").map((e) => e.timestamp), [at(1)]);
});

test("a mark of 1.5.1 (a line count) is placed by counting lines forward, never by its time", async () => {
  const lines = jsonl([human(at(1), "old"), said(at(2), "OLD-ANSWER", "end_turn"), human(at(4), "go"), said(at(5), "NEW-ANSWER", "end_turn")]);
  fakeServer(lines, idleAfter(9), { pending: `${at(3)} 2 ${P_SID}`, sent: ["go"] });
  const text = (await getReply()).text;
  assert.match(text, /Reply from session "s-1":\n\nNEW-ANSWER/);
  assert.doesNotMatch(text, /OLD/);
  assert.deepEqual(pageStarts(), [offsets(lines)[2]]);
  assert.ok(commands.some((c) => c.command.includes(`head -n 2 "$TR"`)));
});

test("a turn another agent's message opened is marked as such, and its ending is a block", () => {
  const peerTurn = [
    human("2026-10-10T10:00:01.000Z", "Reply with OURS."), said("2026-10-10T10:00:02.000Z", "OURS", "end_turn"),
    entry("user", "Another Claude session sent a message", { timestamp: "2026-10-10T10:00:05.000Z", top: { isMeta: true, origin: { kind: "peer" }, turnOrigin: "peer" } }),
    said("2026-10-10T10:00:06.000Z", "THEIRS", "end_turn"),
  ];
  const turn = turnAfter(peerTurn, "2026-10-10T10:00:00.000Z");
  const items = progressItems({ turn, entries: peerTurn }, new Set([promptDigest("Reply with OURS.")]));
  assert.deepEqual(items.map((i) => [i.origin, i.text]), [["message from another agent", "THEIRS"]]);
  assert.match(afterNotes(turn, { state: "idle", agents: 0 })[0], /a turn opened by messages from other agents ran; its text, ending included, comes as blocks marked "\(message from another agent\)"\./);
});

test("the status line uses list_sessions' words, also for a session that exits during the call", async () => {
  fakeServer(P_LINES.slice(0, 9), null, { alive: true });
  // tmux has the session at the start, and it is gone when the poll runs.
  hook = async (command) => {
    if (command.includes("START=")) rmSync(join(HROOT, "tmux-up"), { force: true });
    return null;
  };
  const result = await wait();
  assert.equal(result.state, "exited");
  assert.match(result.status, /^not running \(last active \d+[smhd] ago\), resumable$/);
  // A session that cannot be archived from here keeps its words in a reply.
  const now = Date.now() + 3 * 86400000;
  const meta = { archiveFailed: { at: "2026-11-01T00:00:00.000Z", reason: "the bridge reported archive=500" }, dir: join(H.projects, "missing") };
  fakeServer(jsonl([human(at(1)), said(at(2), "A", "end_turn")]), null, { alive: false, now, meta });
  utimesSync(H_TR, (now - 20 * 86400000) / 1000, (now - 20 * 86400000) / 1000);
  const listed = (await callTool("list_sessions", {})).text.match(/• s-1 {2}- {2}conversational · (.*)/)[1];
  const got = await getReply({ since: at(1) });
  assert.equal(got.isError, true);
  assert.ok(got.text.startsWith(`Session "s-1" status: ${listed}\n\n`), got.text);
  assert.match(got.text, /\n\nsince: 2026-11-28T15:00:01\.000Z$/);
  assert.equal(stoppedStatus({ mode: "session" }, now - 2 * 3600000, now), "not running (last active 2h ago), resumable");
  assert.equal(stoppedStatusText({ archivedAt: "x" }, null), "disconnected (archived at claude.ai/code), resumable");
  assert.ok(statusWords({ running: false, meta: { mode: "session" }, flagged: true, url: "https://claude.ai/code/session_X" }, now).includes("at https://claude.ai/code/session_X"));
});

test("the turn's age is measured on the dev server's clock", async () => {
  fakeServer(P_LINES.slice(0, 8), { status: "busy", statusUpdatedAt: Date.parse("2026-11-28T13:00:10.000Z") }, { now: Date.parse("2026-11-28T13:10:07.332Z") });
  assert.match((await getReply()).text, /Activity: turn running for 10m 0s /);
  writeStatus({ status: "idle", statusUpdatedAt: Date.parse("2026-11-28T13:00:07.332Z") });
  assert.match((await getReply()).text, /^Session "s-1" status: idle \(last active 10m ago\)/);
});

test("a turn that ended with an error is an error when it ended after since; from a since after it, nothing is new", async () => {
  const error = entry("assistant", [{ type: "text", text: "API Error: overloaded" }], { timestamp: at(2), top: { isApiErrorMessage: true }, message: { model: "<synthetic>" } });
  fakeServer(jsonl([human(at(1)), error]), idleAfter(3), { sent: ["go"] });
  const first = await getReply();
  assert.equal(first.isError, true);
  assert.match(first.text, /ended with an error: API Error: overloaded/);
  assert.equal((await getReply({ since: at(1) })).isError, true);
  const repeat = await getReply({ since: sinceOf(first.text) });
  assert.equal(repeat.isError, false);
  assert.match(repeat.text, /ended with an error that was returned before: it is not after `since`, so nothing about it is new\.\n\nsince: /);
  assert.doesNotMatch(repeat.text, /overloaded/);
});

test("the size limit, the answer and the notes: helpers that read like the reply", () => {
  assert.equal(duration(45000), "45s");
  assert.equal(duration(252000), "4m 12s");
  assert.equal(duration(3780000), "1h 3m");
  assert.equal(activityLine({ turn: { startedAt: null } }), null);
  assert.equal(cutText("ab😀", 3), "ab");
  const clipped = clip("x".repeat(MAX_REPLY_CHARS - 1) + "😀tail");
  assert.match(clipped, new RegExp(`cut at ${MAX_REPLY_CHARS} characters: 6 more`));
  assert.ok(MAX_READ_BYTES >= 1024 * 1024);
});

// --- Review fixes ---

const queued = (t, prompt) => ({ type: "attachment", timestamp: t, attachment: { type: "queued_command", prompt, commandMode: "prompt", origin: { kind: "human" } } });

test("a plugin skill sent as /skill args is logged as /plugin:skill args, and is still a prompt this server sent", async () => {
  // The shape of a real start_session prompt: the transcript logs the command with its plugin.
  const logged = "<command-message>anthropic-skills:arranque</command-message>\n<command-name>/anthropic-skills:arranque</command-name>\n<command-args>some args</command-args>";
  assert.equal(promptKey(logged), "/arranque some args");
  for (const sentText of ["/arranque some args", "/anthropic-skills:arranque some args", "/arranque  some\nargs"]) {
    assert.equal(promptDigest(sentText), promptDigest(logged), sentText);
  }
  assert.notEqual(promptDigest("/other some args"), promptDigest(logged));
  // The command name alone, and a path that is no command, keep their text.
  assert.equal(promptKey("/compact"), "/compact");
  assert.equal(promptKey("fix a:b in /x/y:z"), "fix a:b in /x/y:z");
  fakeServer(jsonl([human(at(1), logged), said(at(2), "WORKING"), ranTool(at(3), 1)]), busyNow(), { pending: `${at(0)} b0 ${P_SID} launch`, sent: ["/arranque some args"] });
  const { text } = await getReply();
  assert.doesNotMatch(text, /prompt from claude\.ai\/code or the terminal/, text);
  assert.match(text, /WORKING/);
  // send_prompt records the same digest.
  await callTool("send_prompt", { id: H_ID, prompt: "/anthropic-skills:arranque some args", wait_seconds: 0 });
  assert.match(readFileSync(join(H.state, `${H_ID}.sent`), "utf-8"), new RegExp(` ${promptDigest(logged)}\\n$`));
});

test("without a position as since, text a running turn wrote between the paste and the prompt it took in is no block; with an earlier position it still is", async () => {
  const before = jsonl([human(at(1), "old"), said(at(2), "OLD", "end_turn"), notified(at(3))]);
  const markAt = offsets(before).at(-1);
  // After the paste, the notification turn writes text, then takes the queued prompt in and answers it.
  const lines = [...before, ...jsonl([said(at(5), "NOTIF-TEXT"), ranTool(at(6), 1), toolResult(at(7), 1), queued(at(8), "go"), said(at(9), "ANSWER", "end_turn")])];
  fakeServer(lines, idleAfter(10), { pending: `${at(4)} b${markAt} ${P_SID}`, sent: ["go"] });
  const first = (await getReply()).text;
  assert.match(first, /Reply from session "s-1":\n\nANSWER/);
  assert.doesNotMatch(first, /before the prompt|NOTIF-TEXT|OLD/, first);
  const early = (await getReply({ since: `${at(3)}@${offsets(before)[2]}` })).text;
  assert.match(early, /\[15:00:05\] \(before the prompt\) NOTIF-TEXT/);
  // A time alone reads from the prompt, as no since does: the send mark's time, a time before the notification and FROM_THE_PROMPT all give the same reply.
  for (const since of [FROM_THE_PROMPT, at(3), at(4)]) {
    const timed = (await getReply({ since })).text;
    assert.doesNotMatch(timed, /before the prompt|NOTIF-TEXT/, since);
    assert.match(timed, /Reply from session "s-1":\n\nANSWER/, since);
  }
});

test("without a position as since, text written after the paste is no block while the prompt is not taken in yet", async () => {
  const before = jsonl([human(at(1), "old"), said(at(2), "OLD", "end_turn"), notified(at(3))]);
  const markAt = offsets(before).at(-1);
  const lines = [...before, ...jsonl([said(at(5), "NOTIF-TEXT"), ranTool(at(6), 1)])];
  fakeServer(lines, busyNow(), { pending: `${at(4)} b${markAt} ${P_SID}`, sent: ["go"] });
  for (const since of [undefined, FROM_THE_PROMPT, at(4)]) {
    const { text } = await getReply(since ? { since } : {});
    assert.doesNotMatch(text, /before the prompt|NOTIF-TEXT/, `${since}: ${text}`);
  }
});

test("every error reply of get_reply and send_prompt ends on a since: the one given, else the send mark's time, else one that reads from the prompt", async () => {
  const endsOn = (r, since) => {
    assert.equal(r.isError, true, r.text);
    assert.equal(sinceOf(r.text), since, r.text);
  };
  // A running session with no conversation id on record, and a send mark.
  fakeServer(jsonl([human(at(1)), said(at(2), "A", "end_turn")]), null, { meta: { sessionId: undefined } });
  endsOn(await getReply(), P_SENT);
  endsOn(await getReply({ since: `${at(4)}@77` }), `${at(4)}@77`);
  const noId = await callTool("send_prompt", { id: H_ID, prompt: "hi", wait_seconds: 0 });
  assert.match(noId.text, /no recorded conversation id/);
  endsOn(noId, P_SENT);
  // No mark: the since that reads from the prompt.
  fakeServer(jsonl([human(at(1)), said(at(2), "A", "end_turn")]), null, { meta: { sessionId: undefined }, pending: null });
  endsOn(await getReply(), FROM_THE_PROMPT);
  // A bad since, a bad id (the catch), an empty prompt, a session that does not exist.
  const bad = await getReply({ since: "garbage" });
  assert.match(bad.text, /since must be the value/);
  endsOn(bad, FROM_THE_PROMPT);
  endsOn(await callTool("get_reply", { id: "bad id", wait_seconds: 0 }), FROM_THE_PROMPT);
  endsOn(await callTool("send_prompt", { id: H_ID, prompt: "  ", wait_seconds: 0 }), FROM_THE_PROMPT);
  fakeServer(null, null, { alive: false });
  const missing = await callTool("get_reply", { id: "nope-1", wait_seconds: 0, since: at(3) });
  assert.match(missing.text, /No session with id/);
  endsOn(missing, at(3));
  endsOn(await callTool("send_prompt", { id: "nope-1", prompt: "hi", wait_seconds: 0 }), FROM_THE_PROMPT);
});

test("an ending in view with the size limit's worth of blocks read ends the call, however much the file holds after it, and its since loses nothing", async () => {
  // The answered prompt, a prompt typed at claude.ai/code with 12,000 characters of text, then 24 MB of tool output on more pages.
  const letters = "abcdef";
  const lines = [human(at(1), "go"), said(at(2), "ANSWER", "end_turn"), human(at(3), "typed at code")];
  for (const c of letters) lines.push(said(at(4), c.repeat(2000)));
  for (let i = 0; i < 120; i++) lines.push(ranTool(at(5), i), toolResult(at(5), i, "y".repeat(200000)));
  lines.push(said(at(6), "LATER", "end_turn"));
  fakeServer(jsonl(lines), idleAfter(7), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  const result = await wait({ sent: new Set([promptDigest("go")]) });
  assert.equal(result.state, "done");
  assert.equal(result.reply, "ANSWER");
  assert.equal(pageStarts().length, 1, String(pageStarts()));
  assert.ok(result.readTo < result.fileEnd);
  // The reply is cut at the size limit, says so, and does not blame its time.
  const first = (await getReply()).text;
  assert.match(first, /Reply from session "s-1":\n\nANSWER/);
  assert.match(first, /Cut at the size limit/);
  assert.doesNotMatch(first, /time ran out/);
  const rest = (await getReply({ since: sinceOf(first) })).text;
  assert.doesNotMatch(rest, /Reply from session "s-1":\n\nANSWER/);
  assert.match(rest, /final answer was returned before/);
  // Every block comes once, in one of the two replies, the last turn's text in the second.
  for (const c of letters) assert.equal([first, rest].filter((t) => t.includes(c.repeat(2000))).length, 1, c);
  assert.match(rest, /LATER/);
  assert.doesNotMatch(rest, /Cut at the size limit/);
});

test("a synthetic reply that is no error (the one a resume writes) is not the entry before a prompt in the index of the range before since", async () => {
  const nrr = entry("assistant", [{ type: "text", text: "No response requested." }], { timestamp: at(4), message: { model: "<synthetic>", stop_reason: "stop_sequence" } });
  const cont = entry("user", "Continue from where you left off.", { timestamp: at(3), top: { isMeta: true } });
  const lines = jsonl([human(at(1), "go"), said(at(2), "ANSWER", "end_turn"), cont, nrr, human(at(5), "typed at code"), said(at(6), "LATER", "end_turn")]);
  const off = offsets(lines);
  fakeServer(lines, idleAfter(7), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  assert.match((await getReply()).text, /Reply from session "s-1":\n\nANSWER/);
  // From a since after the later prompt, the part before it is read in index form: the turn still ended on its answer.
  const { text } = await getReply({ since: `${at(6)}@${off[5]}` });
  assert.match(text, /final answer was returned before/, text);
});

test("after a /clear, the conversation is recorded with a timeout of min(5 s, budgetEnd + 5 s - now), and not at all past that", async () => {
  const cleared = "0e8f2a52-1111-4222-8333-944455556666";
  const realNow = Date.now;
  let skew = 0;
  try {
    Date.now = () => realNow() + skew;
    for (const [late, expected] of [[500, "short"], [9000, "none"]]) {
      fakeServer(jsonl([human(at(1)), said(at(2), "working")]), null, { sent: ["go"] });
      writeStatus({ status: "busy", statusUpdatedAt: realNow() }, cleared);
      skew = 0;
      const isWrite = (c) => c.includes("base64 -d >") && c.includes(`${H_ID}.meta`);
      const budgetEnd = realNow() + 3000;
      // The read that sees the /clear ends `late` ms after the budget did.
      hook = async (command) => {
        if (command.includes("START=")) skew = 3000 + late;
        return null;
      };
      const result = await wait({ budgetEnd });
      assert.equal(result.sid, cleared);
      const writes = commands.filter((c) => isWrite(c.command));
      if (expected === "none") assert.equal(writes.length, 0);
      else {
        assert.equal(writes.length, 1);
        assert.ok(writes[0].timeoutMs > 0 && writes[0].timeoutMs <= POLL_GRACE_MS - late + 100, String(writes[0].timeoutMs));
        assert.ok(writes[0].timeoutMs < POLL_GRACE_MS, String(writes[0].timeoutMs));
      }
    }
  } finally {
    Date.now = realNow;
  }
});

test("only a whole command name loses its plugin in the digest: a path with a line number keeps its text, and a prompt from elsewhere shows its plugin", () => {
  assert.equal(promptKey("/a:review x"), "/review x");
  assert.equal(promptKey("/a:b:review x"), "/review x");
  assert.equal(promptKey("/home/x/a.ts:42 explain"), "/home/x/a.ts:42 explain");
  assert.equal(promptKey("/a:42 explain"), "/42 explain");
  assert.notEqual(promptDigest("/home/x/a.ts:42 explain"), promptDigest("/home/y/b.ts:42 explain"));
  assert.notEqual(promptDigest("/home/x/a.ts:42 explain"), promptDigest("/42 explain"));
  const logged = "<command-name>/plugin-b:review</command-name>\n<command-args>x</command-args>";
  assert.equal(promptDigest(logged), promptDigest("/review x"));
  // The line of a prompt typed elsewhere has the command as it was logged.
  const typed = human(at(1), logged);
  const anchored = { entries: [typed] };
  const items = progressItems({ turn: anchored, entries: [typed, human(at(2), "/home/x/a.ts:42 explain")], window: 0 }, new Set());
  assert.deepEqual(items.map((i) => i.text), ["/plugin-b:review x", "/home/x/a.ts:42 explain"]);
  const plainEntry = human(at(1), "/plugin-b:review x");
  const plain = progressItems({ turn: { entries: [plainEntry] }, entries: [plainEntry], window: 0 }, new Set());
  assert.deepEqual(plain.map((i) => i.text), ["/plugin-b:review x"]);
});

test("when the read stopped before the end of the transcript, the note on later turns counts at least", async () => {
  // Five 2,000-character blocks fill a reply; the 24 MB of tool output after the answer is not read.
  const lines = [human(at(1), "go")];
  for (let i = 0; i < 5; i++) lines.push(said(at(2), String(i).repeat(2000)));
  lines.push(said(at(3), "ANSWER", "end_turn"));
  lines.push(notified(at(4)), said(at(4), "NOTE1", "end_turn"));
  for (let i = 0; i < 3; i++) {
    lines.push(notified(at(5 + i)));
    for (let k = 0; k < 40; k++) lines.push(ranTool(at(5 + i), 100 * i + k), toolResult(at(5 + i), 100 * i + k, "y".repeat(200000)));
    lines.push(said(at(5 + i), `NOTE-T${i}`, "end_turn"));
  }
  fakeServer(jsonl(lines), idleAfter(20), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  const first = (await getReply()).text;
  assert.match(first, /Since this answer, at least \d+ turns opened by background-agent notifications ran/, first);
  assert.doesNotMatch(first, /Since this answer, \d+ turns/, first);
  // From the since it returned, the rest is read to the end: its count is exact.
  const second = (await getReply({ since: sinceOf(first) })).text;
  assert.doesNotMatch(second, /at least/, second);
  // A read to the end of the file counts exactly.
  fakeServer(jsonl([human(at(1), "go"), said(at(2), "ANSWER", "end_turn"), notified(at(3)), said(at(3), "N1", "end_turn"), notified(at(4)), said(at(4), "N2", "end_turn")]), idleAfter(10), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  assert.match((await getReply()).text, /Since this answer, 2 turns opened by background-agent notifications ran/);
  assert.match(afterNotes({ later: [{ entries: [{ timestamp: at(3) }], human: true }] }, null, { partial: true }).join("\n"), /^At least 1 later prompt ran after this one/);
});

test("an ending in view and a full reply, with the answer on the second page, still gives the answer", async () => {
  const filler = (n, base) => {
    const o = [];
    for (let k = 0; k < n; k++) o.push(ranTool(at(3), base + k), toolResult(at(3), base + k, "y".repeat(200000)));
    return o;
  };
  // Not a full reply: the read goes on to the answer, past the pages of tool output.
  let lines = [human(at(1), "go"), said(at(2), "one"), ...filler(60, 0), said(at(4), "ANSWER", "end_turn")];
  fakeServer(jsonl(lines), idleAfter(20), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  const result = await wait({ sent: new Set([promptDigest("go")]) });
  assert.equal(result.state, "done");
  assert.ok(pageStarts().length > 1, String(pageStarts()));
  // A full reply on the first page and the answer on the second: the read goes on until the reply is full.
  lines = [human(at(1), "go")];
  for (let i = 0; i < 5; i++) lines.push(said(at(2), String(i).repeat(2000)));
  lines.push(...filler(60, 0), said(at(4), "ANSWER", "end_turn"));
  fakeServer(jsonl(lines), idleAfter(20), { pending: `${at(0)} b0 ${P_SID}`, sent: ["go"] });
  const text = (await getReply()).text;
  assert.match(text, /Reply from session[^\n]*\n\nANSWER/, text);
  const next = (await getReply({ since: sinceOf(text) })).text;
  assert.match(next, /final answer was returned before/, next);
});

// --- What the tools say ---

test("the tools describe since, the 155-second cap and the blocks, and take no all_text or tool_calls", () => {
  const tools = createMcpServer()._registeredTools;
  const get = tools.get_reply;
  assert.deepEqual(Object.keys(get.inputSchema.shape).sort(), ["id", "since", "wait_seconds"]);
  assert.deepEqual(Object.keys(tools.send_prompt.inputSchema.shape).sort(), ["id", "prompt", "wait_seconds"]);
  assert.match(get.inputSchema.shape.since.description, /The value of the `since:` line at the end of the last reply/);
  for (const name of ["get_reply", "send_prompt"]) {
    assert.match(tools[name].description, /at most 155 seconds: 150 seconds for a resume, (the Esc, )?the wait and the reading of the transcript together, and up to 5 seconds more for the last read/);
    assert.match(tools[name].inputSchema.shape.wait_seconds.description, /max 150/);
  }
  assert.match(get.description, /The same call with the same `since` gives the same blocks/);
  assert.match(get.description, /The prompts that you sent through this server are not in the reply/);
  assert.match(get.description, /`wait_seconds: 0` and the last `since` again and again/);
  assert.match(tools.send_prompt.description, /give this value as `since` to `get_reply`/);
});
