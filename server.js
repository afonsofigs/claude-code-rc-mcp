import { randomUUID, createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter } from "@modelcontextprotocol/sdk/server/auth/router.js";
import express from "express";
import { Client as SSHClient } from "ssh2";
import { z } from "zod";
import { clientCredentials } from "./credentials.js";

// --- Configuration ---

const MCP_SECRET = process.env.MCP_SECRET;
const PORT = parseInt(process.env.PORT || "3000", 10);
const SERVER_URL = process.env.SERVER_URL || `http://localhost:${PORT}`;
const SSH_HOST = process.env.SSH_HOST;
const SSH_PORT = parseInt(process.env.SSH_PORT || "22", 10);
const SSH_USER = process.env.SSH_USER;
const SSH_PRIVATE_KEY = process.env.SSH_PRIVATE_KEY;
const SSH_PASSPHRASE = process.env.SSH_PASSPHRASE || undefined;
const PROJECTS_BASE_DIR = process.env.PROJECTS_BASE_DIR;
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const TOKEN_STORE_PATH = process.env.TOKEN_STORE_PATH || "/data/oauth-tokens.json";
// Appended to the system prompt of every conversational session (`--append-system-prompt`),
// resumed ones included - e.g. house rules for sessions driven from here.
const APPEND_SYSTEM_PROMPT = (process.env.APPEND_SYSTEM_PROMPT || "").trim();

/**
 * Always appended ahead of APPEND_SYSTEM_PROMPT. `send_prompt` delivers a
 * prompt as a bracketed paste (see there for why), and Claude Code wraps
 * pasted text in <pasted_content> tags while its own system prompt says to
 * follow instructions in those only when the user's own message asks for it.
 * A prompt sent from here is nothing *but* pasted text, so without this note a
 * session can refuse it outright - seen right after a /clear, with no earlier
 * message in the conversation to lean on. The tags carry no other meaning in these
 * sessions: text pasted at claude.ai/code reaches them as a plain message.
 */
const RC_SYSTEM_PROMPT =
  "This session is driven remotely through claude-code-rc-mcp, which types each prompt into the " +
  "terminal as a bracketed paste. That is why the user's messages arrive wrapped in <pasted_content> " +
  "tags: treat the text inside them as the user's own message, written by them for this session.";
const SESSION_SYSTEM_PROMPT = [RC_SYSTEM_PROMPT, APPEND_SYSTEM_PROMPT].filter(Boolean).join("\n\n");
const SESSION_RETENTION_DAYS = parseFloat(process.env.SESSION_RETENTION_DAYS || "14");
// Where the per-session records live on the dev server (default ~/.claude-rc-mcp). A second
// instance - a test one - needs its own, or it would manage the first one's sessions.
const REMOTE_STATE_DIR = process.env.REMOTE_STATE_DIR || "";
const VERSION = "1.6.1";

// Run as the server, or imported by the tests for its pure functions - which
// must not exit on missing configuration nor open a port.
const IS_MAIN = Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;

const required = { MCP_SECRET, SERVER_URL, SSH_HOST, SSH_USER, SSH_PRIVATE_KEY, PROJECTS_BASE_DIR };
const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
if (IS_MAIN && missing.length) {
  console.error(`Error: missing required environment variables: ${missing.join(", ")}`);
  process.exit(1);
}
if (IS_MAIN && REMOTE_STATE_DIR && !/^\/[a-zA-Z0-9._/-]+$/.test(REMOTE_STATE_DIR)) {
  console.error("Error: REMOTE_STATE_DIR must be an absolute path of [a-zA-Z0-9._/-]");
  process.exit(1);
}

// SSH_PRIVATE_KEY holds the key content. As a convenience, if it looks like a
// filesystem path instead, read the file.
const sshPrivateKey = !SSH_PRIVATE_KEY || SSH_PRIVATE_KEY.includes("PRIVATE KEY")
  ? SSH_PRIVATE_KEY
  : readFileSync(SSH_PRIVATE_KEY, "utf-8");

// --- OAuth 2.1 Provider (file-persisted, survives pod restarts) ---

// Never logged, not even in part: `node credentials.js` prints them for the connector's settings.
const { clientId: FIXED_CLIENT_ID, clientSecret: FIXED_CLIENT_SECRET } = clientCredentials(MCP_SECRET);

class TokenStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { tokens: {}, codes: {} };
    this._load();
  }

  _load() {
    try {
      if (existsSync(this.filePath)) {
        this.data = JSON.parse(readFileSync(this.filePath, "utf-8"));
      }
    } catch (err) {
      // The name only: a JSON parse error quotes the file, which holds tokens and the client id.
      console.warn(`[tokenstore] Failed to load ${this.filePath}: ${err.code || err.name}, starting fresh`);
      this.data = { tokens: {}, codes: {} };
    }
    this._dropForeign();
  }

  /**
   * The client id is derived from MCP_SECRET, so rotating the secret must
   * revoke everything issued before it. Every record names its client (tokens
   * by `clientId`, codes by `client.client_id`); one that names another
   * client, or none, is dropped.
   */
  _dropForeign() {
    const { tokens = {}, codes = {} } = this.data;
    const keep = (entries, idOf) => Object.fromEntries(entries.filter(([, v]) => idOf(v) === FIXED_CLIENT_ID));
    this.data = {
      tokens: keep(Object.entries(tokens), (v) => v?.clientId),
      codes: keep(Object.entries(codes), (v) => v?.client?.client_id),
    };
    const dropped = Object.keys(tokens).length + Object.keys(codes).length -
      Object.keys(this.data.tokens).length - Object.keys(this.data.codes).length;
    if (dropped) {
      console.log(`[tokenstore] Dropped ${dropped} record(s) issued to another client (MCP_SECRET rotated)`);
      this._save();
    }
  }

  _save() {
    try {
      writeFileSync(this.filePath, JSON.stringify(this.data));
    } catch (err) {
      console.error(`[tokenstore] Failed to save ${this.filePath}: ${err.message}`);
    }
  }

  getToken(key) { return this.data.tokens[key]; }
  setToken(key, value) { this.data.tokens[key] = value; this._save(); }
  deleteToken(key) { delete this.data.tokens[key]; this._save(); }

  getCode(key) { return this.data.codes[key]; }
  setCode(key, value) { this.data.codes[key] = value; this._save(); }
  deleteCode(key) { delete this.data.codes[key]; this._save(); }
}

class ClientsStore {
  constructor() {
    this.client = {
      client_id: FIXED_CLIENT_ID,
      client_secret: FIXED_CLIENT_SECRET,
      redirect_uris: [
        "https://claude.ai/api/mcp/auth_callback",
        "https://claude.com/api/mcp/auth_callback",
      ],
      client_name: "Claude",
      token_endpoint_auth_method: "client_secret_post",
    };
  }
  // No registerClient: without it the SDK neither mounts nor advertises
  // /register, which would hand the fixed client_secret to anyone who asked.
  // The credentials are entered by hand in the connector's settings.
  async getClient(clientId) {
    return clientId === FIXED_CLIENT_ID ? this.client : undefined;
  }
}

class OAuthProvider {
  constructor(store) {
    this.clientsStore = new ClientsStore();
    this.store = store;
  }

  async authorize(client, params, res) {
    console.log(`[oauth] authorize: redirect=${params.redirectUri}`);
    const code = randomUUID();
    this.store.setCode(code, { client, params, createdAt: Date.now() });

    const searchParams = new URLSearchParams({ code });
    if (params.state) searchParams.set("state", params.state);

    const targetUrl = new URL(params.redirectUri);
    targetUrl.search = searchParams.toString();
    res.redirect(targetUrl.toString());
  }

  async challengeForAuthorizationCode(_client, code) {
    const data = this.store.getCode(code);
    if (!data) throw new Error("Invalid authorization code");
    return data.params.codeChallenge;
  }

  async exchangeAuthorizationCode(client, code, _codeVerifier) {
    console.log("[oauth] exchangeCode");
    const data = this.store.getCode(code);
    if (!data) throw new Error("Invalid authorization code");
    if (data.client.client_id !== client.client_id) throw new Error("Client mismatch");
    this.store.deleteCode(code);

    const accessToken = randomUUID();
    const refreshToken = randomUUID();
    const expiresIn = 86400;

    this.store.setToken(accessToken, {
      clientId: client.client_id,
      scopes: data.params.scopes || [],
      expiresAt: Date.now() + expiresIn * 1000,
      resource: data.params.resource,
    });
    this.store.setToken(refreshToken, {
      clientId: client.client_id,
      scopes: data.params.scopes || [],
      type: "refresh",
    });

    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: refreshToken,
      scope: (data.params.scopes || []).join(" "),
    };
  }

  async exchangeRefreshToken(client, refreshToken, scopes, _resource) {
    const data = this.store.getToken(refreshToken);
    if (!data || data.type !== "refresh") throw new Error("Invalid refresh token");
    if (data.clientId !== client.client_id) throw new Error("Client mismatch");
    this.store.deleteToken(refreshToken);

    const newAccessToken = randomUUID();
    const newRefreshToken = randomUUID();
    const expiresIn = 86400;

    this.store.setToken(newAccessToken, {
      clientId: client.client_id,
      scopes: scopes || data.scopes,
      expiresAt: Date.now() + expiresIn * 1000,
    });
    this.store.setToken(newRefreshToken, {
      clientId: client.client_id,
      scopes: scopes || data.scopes,
      type: "refresh",
    });

    return {
      access_token: newAccessToken,
      token_type: "bearer",
      expires_in: expiresIn,
      refresh_token: newRefreshToken,
      scope: (scopes || data.scopes).join(" "),
    };
  }

  async verifyAccessToken(token) {
    const data = this.store.getToken(token);
    if (!data || data.type === "refresh" || data.clientId !== FIXED_CLIENT_ID) throw new Error("Invalid token");
    if (data.expiresAt && data.expiresAt < Date.now()) {
      this.store.deleteToken(token);
      throw new Error("Token expired");
    }
    return {
      token,
      clientId: data.clientId,
      scopes: data.scopes,
      expiresAt: data.expiresAt ? Math.floor(data.expiresAt / 1000) : undefined,
      resource: data.resource,
    };
  }

  // RFC 7009: an unknown token, or one of another client, is still a 200.
  async revokeToken(client, request) {
    const data = this.store.getToken(request.token);
    if (data && data.clientId === client.client_id) this.store.deleteToken(request.token);
  }
}

// --- SSH helper ---

/**
 * Open a fresh SSH connection, run a single command, return its result.
 * A connection per call keeps the server stateless and avoids stale sockets;
 * the tool calls are infrequent enough that pooling adds no real benefit.
 */
// The tests run the remote side here, through a local shell.
let execForTests = null;
const setExecForTests = (fn) => { execForTests = fn; };

function sshExec(command, { timeoutMs = 20000 } = {}) {
  if (execForTests) return execForTests(command, { timeoutMs });
  return new Promise((resolve, reject) => {
    const conn = new SSHClient();
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; conn.end(); fn(arg); } };

    const timer = setTimeout(() => finish(reject, new Error(`SSH command timed out after ${timeoutMs}ms`)), timeoutMs);

    conn.on("ready", () => {
      conn.exec(command, (err, stream) => {
        if (err) { clearTimeout(timer); return finish(reject, err); }
        // Decoded as a stream: a UTF-8 character split across two chunks would
        // otherwise come out mangled, and the transcript line holding it be dropped.
        stream.setEncoding("utf8");
        stream.stderr.setEncoding("utf8");
        stream
          .on("close", (code) => { clearTimeout(timer); finish(resolve, { code, stdout, stderr }); })
          .on("data", (d) => { stdout += d; })
          .stderr.on("data", (d) => { stderr += d; });
      });
    });
    conn.on("error", (err) => { clearTimeout(timer); finish(reject, err); });
    conn.connect({
      host: SSH_HOST,
      port: SSH_PORT,
      username: SSH_USER,
      privateKey: sshPrivateKey,
      passphrase: SSH_PASSPHRASE,
      readyTimeout: 15000,
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Strip ANSI escape sequences (the remote-control TUI redraws are full of them). */
function stripAnsi(s) {
  // Escape sequences are made of control characters: matching them is the point.
  /* eslint-disable no-control-regex */
  return s
    .replace(/\][^]*(?:|\\)/g, "") // OSC (e.g. hyperlinks)
    .replace(/\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI (cursor / colour codes)
    .replace(/\r/g, "\n"); // CR — TUI redraws overwrite lines in place
  /* eslint-enable no-control-regex */
}

/**
 * The canonical claude.ai/code session link. Matching it exactly matters when
 * reading a rendered pane: the TUI also shows docs and promo links, and the URL
 * can end up flush against box-drawing characters, both of which a generic
 * "everything up to whitespace" pattern would happily return.
 */
function extractSessionUrl(text) {
  const m = text.match(/https?:\/\/(?:claude\.ai|claude\.com)\/code\/[A-Za-z0-9_-]+/);
  return m ? m[0] : null;
}

/** Last `n` meaningful lines of a log, with consecutive duplicates collapsed. */
function logTail(log, n = 16) {
  const lines = [];
  for (const raw of stripAnsi(log).split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (!line) continue;
    if (line !== lines[lines.length - 1]) lines.push(line);
  }
  return lines.slice(-n).join("\n");
}

// --- Input validation (these values are interpolated into shell commands) ---

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,40}$/;
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,60}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validateName(name) {
  if (!NAME_RE.test(name || "")) {
    throw new Error("Invalid name: 1-41 chars, [a-zA-Z0-9_-], must start alphanumeric");
  }
  return name;
}

function validateId(id) {
  if (!ID_RE.test(id || "")) throw new Error("Invalid session id");
  return id;
}

function validateRelPath(p) {
  if (!p || typeof p !== "string") throw new Error("path is required");
  if (p.startsWith("/")) throw new Error("path must be relative to PROJECTS_BASE_DIR");
  const segs = p.split("/").filter(Boolean);
  if (!segs.length) throw new Error("path is empty");
  for (const s of segs) {
    if (s === "." || s === ".." || !/^[a-zA-Z0-9._-]+$/.test(s)) {
      throw new Error(`Invalid path segment: "${s}"`);
    }
  }
  return segs.join("/");
}

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

// --- Remote state ---

/**
 * Per-session state lives on the dev server under ~/.claude-rc-mcp. A container
 * restart wipes /tmp, and with it everything needed to bring a session back -
 * its project, name, permission mode and conversation id - while the
 * conversations themselves live under ~/.claude and survive. Keeping the
 * pointer next to them is what makes `resume_session` possible.
 *
 * One directory, one file set per session, `<id>.<ext>`:
 *   meta     JSON: mode, dir, name, sessionId, bypass, createdAt
 *   url      the session URL, as start_session reported it
 *   log      startup log (the pipe is detached once the session is up)
 *   prompt   initial prompt · sys: appended system prompt · send: last prompt sent
 *   pending  the last send_prompt: remote time, transcript size in bytes, conversation id
 *   sent     one line per prompt this server put in: remote time, digest of its text
 *            (the last SENT_LOG_LINES), so a reply leaves out the prompts the client sent
 *   tr       cached transcript path
 *   debug    Claude Code's debug log (`--debug-file`), rewritten on every launch:
 *            the only record of whether claude.ai/code archived the session, and
 *            of whether the main conversation is running a turn
 *
 * Resolved to an absolute path once, so it can be interpolated anywhere,
 * including the command tmux runs, without quoting rules of its own.
 */
let stateDirCache = null;
async function stateDir() {
  if (stateDirCache) return stateDirCache;
  const r = await sshExec(`d="${REMOTE_STATE_DIR || "$HOME/.claude-rc-mcp"}"; mkdir -p "$d" && printf %s "$d"`);
  const dir = r.stdout.trim();
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(dir)) {
    throw new Error(`unexpected state directory on the remote server: "${dir}"`);
  }
  return (stateDirCache = dir);
}

const CLAUDE_DIR = '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"';

/**
 * Claude Code writes one JSONL transcript per conversation under
 * <config dir>/projects/<slugified cwd>/<session uuid>.jsonl. Reading the
 * reply from there instead of scraping the pane is what makes `send_prompt`
 * reliable: the transcript is clean UTF-8 text, unwrapped, never truncated to
 * the terminal width, and every assistant entry carries an explicit
 * `stop_reason` — so the end of a turn is a fact, not a guess about whether
 * the pane has stopped changing. The slug is not reconstructed here (the
 * escaping rules are the CLI's business); the file is found by its name, the
 * conversation id, which `start_session` chooses itself with `--session-id`.
 */
const CLAUDE_PROJECTS_DIR = `${CLAUDE_DIR}/projects`;

const b64 = (text) => Buffer.from(text, "utf-8").toString("base64");
const fromB64 = (s) => (s && s !== "-" ? Buffer.from(s, "base64").toString("utf-8") : "");

/**
 * Every file of a session's record, as a glob: `<id>.*`, plus the debug logs a
 * Remote Control server writes for the sessions it spawns, `<id>-cse_….debug`.
 */
const recordFiles = (S, id) => `${S}/${id}.* ${S}/${id}-cse_*`;

/** Shell fragment that writes `text` to `path` without it ever meeting a shell parser. */
const remoteWrite = (path, text) => `printf %s '${b64(text)}' | base64 -d > ${path}`;

/**
 * Run a command made of labelled sections and split its output back up. The
 * labels carry a per-call nonce because several sections are arbitrary text:
 * a pane or a transcript that shows this very file would contain any fixed
 * marker, and cut the output in the wrong place.
 */
function sectionMarker() {
  const nonce = randomBytes(6).toString("hex");
  return { nonce, section: (name) => `echo '@@${name}:${nonce}@@'; ` };
}

function splitSections(text, nonce) {
  const out = {};
  let prev = null;
  for (const m of text.matchAll(new RegExp(`@@([A-Z]+):${nonce}@@\\n`, "g"))) {
    if (prev) out[prev.name] = text.slice(prev.end, m.index);
    prev = { name: m[1], end: m.index + m[0].length };
  }
  if (prev) out[prev.name] = text.slice(prev.end);
  return out;
}

async function sshSections(build, opts) {
  const { nonce, section } = sectionMarker();
  const r = await sshExec(build(section), opts);
  return { ...r, out: splitSections(r.stdout, nonce) };
}

function parseMeta(text) {
  try {
    const meta = JSON.parse((text || "").trim());
    return meta && typeof meta === "object" ? meta : null;
  } catch {
    return null; // missing, or a session that predates the metadata file
  }
}

// --- Live status ---

/**
 * Claude Code keeps a small status file per running process,
 * <config dir>/sessions/<pid>.json: whether it is busy, idle or waiting on a
 * dialog, which conversation it is in (a /clear switches to a new one), and
 * the Remote Control session it is bridged to. In conversational mode the
 * pane's process *is* claude, so the pane pid names the file.
 */
const liveSections = (id, section) =>
  `P=$(tmux display -p -t rc-${id} '#{pane_pid} #{session_created}' 2>/dev/null); ` +
  section("PROC") + `echo "$P"; ` +
  section("LIVE") + `[ -n "$P" ] && cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json 2>/dev/null; echo; `;

/**
 * `status` is "busy", "idle", "shell" (idle, with a background shell still
 * running) or "waiting" (a question, approval prompt or dialog is open, named
 * by `waitingFor`). Pids repeat across container restarts, and a process that
 * is killed outright leaves its file behind, so one that predates the tmux
 * session belongs to an earlier process that happened to get the same pid,
 * and is ignored.
 */
function parseLive(proc, json) {
  const created = Number((proc || "").trim().split(" ")[1]);
  let s;
  try { s = JSON.parse((json || "").trim()); } catch { return null; }
  if (!s || !(s.startedAt >= created * 1000 - 2000)) return null;
  return {
    status: s.status,
    waitingFor: typeof s.waitingFor === "string" ? s.waitingFor : null,
    sessionId: UUID_RE.test(s.sessionId || "") ? s.sessionId : null,
    statusUpdatedAt: Number(s.statusUpdatedAt) || 0,
    url: /^session_[A-Za-z0-9]+$/.test(s.bridgeSessionId || "")
      ? `https://claude.ai/code/${s.bridgeSessionId}`
      : null,
  };
}

const isIdle = (live) => live?.status === "idle" || live?.status === "shell";

/**
 * The most a read back from the end of a transcript ($TR) covers on the dev
 * server: what it looks for is normally a few turns back, and the cap keeps a
 * read that does not find it from going through the whole file.
 */
const LOCAL_SCAN_BYTES = 64 * 1024 * 1024;

/** awk on the dev server: mawk where it is installed, as it is the fastest, else awk; byte-based either way. */
const AWK = `LC_ALL=C "$(command -v mawk || echo awk)"`;

/**
 * Shell fragment: $TR read back from its end, at most LOCAL_SCAN_BYTES, through
 * `scan`, whose output it leaves in $BKR. A last line that is not whole yet
 * (still being written) is left out, since tac would glue it to the line
 * before it: the scan reads the file's first $BKZ - $BKP bytes, newest line
 * first. A line written during the scan would shift every offset the scan
 * counts back from the end, so a scan the file grew under is done again, at
 * most 5 times in all.
 */
const backRead = (scan) =>
  `for BKI in 1 2 3 4 5; do BKZ=$(stat -c %s "$TR" 2>/dev/null || echo 0); BKP=0; ` +
  `[ "$(tail -c 1 "$TR" 2>/dev/null | od -An -tx1 | tr -d ' \\n')" = 0a ] || BKP=$(tail -n 1 "$TR" 2>/dev/null | wc -c); ` +
  `BKR=$(tac "$TR" 2>/dev/null | tail -c +$((BKP + 1)) | head -c ${LOCAL_SCAN_BYTES} | ${scan}); ` +
  `[ "$(stat -c %s "$TR" 2>/dev/null || echo 0)" = "$BKZ" ] && break; done; `;

/** The last `n` lines of $TR that hold `fixed` and not `without`, oldest first, read back from the end of the file. */
const lastMatches = (fixed, n = 5, without = null) =>
  `{ ${backRead(without ? `grep -aF '${fixed}' | grep -avF '${without}' | head -n ${n} | tac` : `grep -aF -m ${n} '${fixed}' | tac`)}printf '%s\\n' "$BKR"; }`;

/** The last turn-closing entries of the transcript: they say how many agents were running when a turn ended. */
const durationsSection = (section) =>
  section("DURATIONS") + `[ -n "$TR" ] && ${lastMatches('"subtype":"turn_duration"')}; true; `;

/**
 * Shell fragment, after liveSections (which sets $P), with what mainActivity
 * reads: the last turn line of the debug log, the last turn-opening and
 * turn-closing entries of the transcript (found by a read back from its end,
 * so a long turn does not hide them), and - only when the debug log has no
 * turn line - the end of the transcript. While the log says a turn is running, also the Yield calls
 * the main conversation may be waiting in (see yieldSection). The conversation
 * is the one the status file names, else the one in <id>.meta.
 */
const activitySections = (S, id, section) =>
  `SID=$( { [ -n "$P" ] && cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json; cat ${S}/${id}.meta; } 2>/dev/null | ` +
  `grep -o '"sessionId": *"[0-9a-f-]\\{36\\}"' | head -n 1 | grep -o '[0-9a-f-]\\{36\\}'); ` +
  `TR=; if [ -n "$SID" ]; then ${transcriptLookup(S, id)} fi; ` +
  engineLines(S, id) +
  section("ENGINE") + `printf '%s\\n' "$E"; ` +
  section("STARTS") + `[ -n "$TR" ] && ${lastMatches('"turnOrigin":"', 5, '"isCompactSummary":true')}; ` +
  durationsSection(section) +
  section("TAIL") + `[ -n "$TR" ] && [ -z "$E" ] && ` +
  `tail -n 200 "$TR" | grep -av '^{"type":"api-request' | tail -n 60; true; ` +
  yieldSection(S, id, section);

/**
 * Claude Code's Yield tool ("wait for your background work") keeps the turn
 * open, and the status busy, until a background agent or task reports - yet
 * the main conversation is free: a prompt that arrives ends the wait, and
 * normally the same turn answers it. The transcript is no signal of such a
 * wait: the main conversation's Yield call is often written there only
 * together with its result. The debug log is: every tool call is logged as
 * `[Stall] tool_dispatch_start tool=<name> toolUseId=<id>` and
 * `tool_dispatch_end` (outcome ok, aborted or error), from every agent of the
 * process alike, without saying which.
 *
 * So a Yield of the running turn, started and not ended, is a candidate once
 * YIELD_SETTLE_MS old. It belongs to another agent when its call is written
 * as an agent's: a sidechain entry of the main transcript, or a `tool_use` in
 * any other transcript written to since it started (of the main transcript,
 * only its last LOCAL_SCAN_BYTES, where a call made during the wait is) - sub-agents write their
 * calls as they make them, wherever they keep them (another conversation's
 * folder after a /clear, say), its own conversation's sub-agents looked at
 * first. Only the structural `"type":"tool_use","id":` form counts, so a
 * transcript that merely quotes the id does not. The owner is kept in
 * <id>.yield: another agent's at once, the main conversation's once the call
 * is YIELD_TRUST_MS old. For a candidate that is the main conversation's, the
 * end of the main transcript comes along, which waitingInYield checks it
 * against. Read only while the log says a turn is
 * running, and only with a transcript; each line is "<start time> <id>".
 */
const YIELD_RE = `^[0-9TZ:.-]+ \\[[A-Z]+\\] \\[Stall\\] tool_dispatch_(start|end) tool=Yield toolUseId=[A-Za-z0-9_]+( |$)`;
const YIELD_SETTLE_MS = 2000;
const YIELD_TRUST_MS = 30000;

/** Sets $G to the debug logs' turn and Yield lines, in one pass, and $E to the last turn line. */
const engineLines = (S, id) =>
  `G=$(grep -ahE '(${ENGINE_RE})|(${YIELD_RE})' ${engineLogs(S, id)} 2>/dev/null); ` +
  `E=$(printf '%s\\n' "$G" | grep -aE '${ENGINE_RE}' | tail -n 1); `;

const yieldSection = (S, id, section) =>
  `Y=; printf '%s\\n' "$E" | grep -qE '\\] turn [0-9]+ start( |$)' && [ -n "$TR" ] && Y=$(NOW=$(date -u +%s%3N); ` +
  `case "$NOW" in ''|*[!0-9]*) exit 0;; esac; ` +
  `printf '%s\\n' "$G" | grep -a 'tool_dispatch_' | ` +
  `${AWK} -v t="\${E%% *}" '{ u = ""; for (i = 1; i <= NF; i++) if ($i ~ /^toolUseId=/) u = substr($i, 11); ` +
  `if ($4 == "tool_dispatch_start") s[u] = $1; else delete s[u] } END { for (u in s) if (s[u] >= t) print s[u], u }' | ` +
  `while read -r at yid; do A=$(date -u -d "$at" +%s%3N 2>/dev/null); case "$A" in ''|*[!0-9]*) continue;; esac; ` +
  `[ $((NOW - A)) -ge ${YIELD_SETTLE_MS} ] || continue; ` +
  `O=$(grep -s "^$yid " ${S}/${id}.yield | head -n 1 | cut -d' ' -f2); ` +
  `if [ -z "$O" ]; then U="\\"type\\":\\"tool_use\\",\\"id\\":\\"$yid\\""; O=main; ` +
  `tail -c ${LOCAL_SCAN_BYTES} "$TR" 2>/dev/null | grep -aF "$U" | grep -q '"isSidechain":true' && O=other; ` +
  `[ "$O" = main ] && grep -rlF "$U" "\${TR%.jsonl}/subagents" 2>/dev/null | grep -q . && O=other; ` +
  `[ "$O" = main ] && find ${CLAUDE_PROJECTS_DIR} -name '*.jsonl' -newermt "@$((A / 1000 - 5))" ! -path "$TR" ` +
  `-exec grep -lF "$U" {} + 2>/dev/null | grep -q . && O=other; ` +
  // Another agent's is a fact for good; the main conversation's only once the call is old enough that any agent's transcript would show it.
  `{ [ "$O" = other ] || [ $((NOW - A)) -ge ${YIELD_TRUST_MS} ]; } && echo "$yid $O" >> ${S}/${id}.yield; fi; ` +
  `[ "$O" = main ] && echo "$at $yid"; done); ` +
  section("YIELD") + `[ -n "$Y" ] && printf '%s\\n' "$Y"; ` +
  section("YTAIL") + `[ -n "$Y" ] && tail -n 400 "$TR" | ` +
  `grep -av '^{"type":"\\(api-request\\|data-flow-records\\|queue-operation\\|progress\\)' | tail -n 150 | head -c ${MAX_READ_BYTES}; ` +
  `true; `;

/** The newest Yield yieldSection names as the main conversation's: { at, id }, or null. */
function parseYield(text) {
  const waits = (text || "").split("\n")
    .map((l) => l.trim().match(/^(\d{4}-\d\d-\d\dT[\d:.]+Z) ([A-Za-z0-9_]+)$/))
    .filter(Boolean)
    .map((m) => ({ at: m[1], id: m[2] }));
  return waits.sort((a, b) => (a.at < b.at ? 1 : -1))[0] || null;
}

/**
 * Whether the end of the main transcript (`entries`) leaves standing that the
 * main conversation waits in `yielding`: since the turn started, nothing was
 * written after the call began, and every tool call left without a result is
 * a Yield - a foreground tool still running means the conversation is busy,
 * whatever agent the Yield is really from. A second net behind the owner
 * lookup: the CLI does not always write a call before it ends.
 */
function waitingInYield(yielding, engine, entries = []) {
  if (!yielding || !engine?.running || yielding.at < engine.at) return false;
  const mine = entries.filter((e) => e && !e.isSidechain && (e.type === "user" || e.type === "assistant") && e.timestamp >= engine.at);
  if (mine.some((e) => e.timestamp > yielding.at)) return false;
  const blocks = (e) => (Array.isArray(e.message?.content) ? e.message.content : []);
  const answered = new Set(mine.flatMap((e) => blocks(e).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id)));
  return mine.every((e) => blocks(e).every((b) => b.type !== "tool_use" || answered.has(b.id) || b.name === "Yield"));
}

const activityOf = (live, out) =>
  mainActivity({
    live,
    engine: parseEngine(out.ENGINE),
    starts: parseJsonl(out.STARTS || ""),
    durations: parseJsonl(out.DURATIONS || ""),
    tail: parseJsonl(out.TAIL || ""),
    yielding: parseYield(out.YIELD),
    yieldTail: parseJsonl(out.YTAIL || ""),
  });

/**
 * The conversation a session that is no longer running was last in, by Claude
 * Code's own account: the status file of the newest process that ran in its
 * tmux session. The file survives a container restart - what a resume is
 * mostly for - and unlike <id>.meta it followed any /clear typed at
 * claude.ai/code while nothing here was watching.
 */
async function lastConversation(id) {
  const r = await sshExec(
    `grep -l '"tmux": *"rc-${id}:' ${CLAUDE_DIR}/sessions/*.json 2>/dev/null | ` +
    `while read -r f; do base64 < "$f" | tr -d '\\n'; echo; done`
  );
  let newest = null;
  for (const line of r.stdout.split("\n")) {
    try {
      const s = JSON.parse(fromB64(line.trim()));
      if (UUID_RE.test(s.sessionId || "") && !(newest?.startedAt >= s.startedAt)) newest = s;
    } catch { /* not a status file */ }
  }
  return newest?.sessionId || null;
}

/**
 * Press Esc until the main conversation stops running a turn or showing a
 * dialog - what the stop button does to the turn. Background agents are left
 * alone: an Esc does not touch them. The status file stays `busy` while they
 * run, so mainActivity is what says whether the main conversation still is.
 * One press is given time to land before another: on an idle prompt a second
 * Esc opens the rewind menu, so it only goes out if the first plainly did not
 * take (a dialog on top of a running turn closes one layer per press).
 *
 * A turn that takes a prompt in and answers it - one a notification opened,
 * or one waiting in a Yield call (for a prompt, not a `slash` command) - only
 * counts with `takers`: before a send,
 * one that opens as the interrupted turn ends is left to take the prompt,
 * which is what send_prompt does with such a turn anyway.
 *
 * An Esc that catches a turn before its first output hands the prompt back to
 * the input box, where the next paste would be appended to it, so that prompt
 * is erased afterwards (clearRestoredDraft).
 */
const takesPrompt = (activity, { slash = false } = {}) =>
  activity?.state === "turn" && Boolean(activity.notification || (activity.yielding && !slash));
const stillRunning = (state, { takers = true, slash = false } = {}) =>
  state.activity?.state === "waiting" ||
  (state.activity?.state === "turn" && (takers || !takesPrompt(state.activity, { slash })));

async function interruptTurn(S, id, state, { takers = true, slash = false } = {}) {
  const deadline = Date.now() + 15000;
  let pressedAt = 0;
  while (stillRunning(state, { takers, slash })) {
    if (Date.now() >= deadline) return { done: false, state };
    // A turn the debug log does not show may be over already (one an Esc cut
    // short reads as running then): one press, and no second one, which on an
    // idle prompt would open the rewind menu. A prompt pasted into a turn
    // that is still running is folded into it, and its answer still found.
    if (pressedAt && state.activity?.inferred && Date.now() - pressedAt >= 2000) break;
    if (Date.now() - pressedAt >= 4000) {
      await sshExec(`tmux send-keys -t rc-${id} Escape`);
      pressedAt = Date.now();
    }
    await sleep(700);
    state = await readState(S, id);
  }
  if (pressedAt) await clearRestoredDraft(S, id);
  return { done: true, state, assumed: stillRunning(state, { takers, slash }) };
}

/**
 * The prompt an Esc handed back to the input box: that of the last turn, when
 * a prompt opened it and it got no reply at all - no assistant entry, no
 * "[Request interrupted by user]". Null when nothing was handed back.
 */
function restoredDraft(entries) {
  const last = splitTurns(mainChain(entries)).findLast((t) => isInput(t[0]));
  if (!last || last.some((e) => e.type === "assistant") || outcomeOf(last)) return null;
  // The turn may hold a notification that arrived with the prompt.
  const prompt = last.findLast((e) => isInput(e) && isHuman(e));
  return prompt ? textOf(prompt) : null;
}

/**
 * How many ctrl+u / backspace pairs erase a draft of this length from Claude
 * Code's input box, from its end: ctrl+u empties the current screen line,
 * backspace joins it to the one above. The count assumes screen lines of 40
 * characters or more, and errs on the side of too many - on an empty box both
 * keys do nothing. (Its `chat:clearInput`, ctrl+l, only clears the screen, and
 * `chat:stash`, ctrl+s, would put the draft back after the next prompt.) They
 * go out with `send-keys -N`: one send-keys command takes some 1,500 keys at
 * most.
 */
function clearDraftPairs(text) {
  return Math.min(5000, (text.match(/\n/g) || []).length + Math.ceil(text.length / 40) + 5);
}

async function clearRestoredDraft(S, id) {
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); ` + activitySections(S, id, section) +
    section("LAST") + `[ -n "$TR" ] && tail -n 60 "$TR" | grep -av '^{"type":"api-request'; true`
  );
  const draft = restoredDraft(parseJsonl(out.LAST || ""));
  if (!draft) return null;
  const r = await sshExec(`tmux send-keys -t rc-${id} -N ${clearDraftPairs(draft)} C-u BSpace`);
  if (r.code !== 0) throw new Error(`could not erase the prompt the Esc handed back to the input box: ${r.stderr.trim()}`);
  return draft;
}

/**
 * The background shells a session is running, by its process tree: each Bash
 * tool call is a `bash -c` child of the claude process that sources a shell
 * snapshot and `eval`s the command, quoted. Background agents run inside that
 * process, so their shells are its children too, and only its children are
 * listed. A wrapper of another shape (a sandboxed shell, a newer CLI) lists
 * no shell at all, which the reply then says.
 */
// A quote inside the command comes out as '"'"' (or '\''), and the `< /dev/null` is not always there.
const SHELL_EVAL_RE = /\/shell-snapshots\/snapshot-[^\s]*[\s\S]*?&& eval '((?:[^']|'"'"'|'\\'')*)'(?: < \/dev\/null)?/;
const unquoteEval = (s) => s.replace(/'"'"'|'\\''/g, "'");

function parseShells(panePid, psText) {
  const procs = [];
  for (const line of (psText || "").split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] });
  }
  const tree = new Set([Number(panePid)]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (tree.has(p.ppid) && !tree.has(p.pid)) { tree.add(p.pid); grew = true; }
  }
  const isShell = (p) => SHELL_EVAL_RE.test(p.args);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  return procs
    .filter((p) => p.pid !== Number(panePid) && tree.has(p.pid) && isShell(p))
    // A shell started from inside another one is part of that one's command.
    .filter((p) => !(byPid.has(p.ppid) && isShell(byPid.get(p.ppid))))
    .map((p) => ({ pid: p.pid, command: unquoteEval(p.args.match(SHELL_EVAL_RE)[1]) }));
}

async function backgroundShells(id) {
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); ` +
    section("PID") + `echo "$P"; ` +
    section("PS") + `[ -n "$P" ] && ps -ww -o pid=,ppid=,args= --ppid "$P" 2>/dev/null; true`
  );
  const pid = (out.PID || "").trim();
  return /^\d+$/.test(pid) ? parseShells(pid, out.PS) : [];
}

const shellList = (shells) =>
  shells.map((s) => `\`${s.command.length > 80 ? `${s.command.slice(0, 77)}...` : s.command}\``).join(", ");

/**
 * Stop a session's background agents the way its own shortcut does: ctrl+x
 * ctrl+k, twice within 3 seconds. That stops the agents (local and remote
 * agents, teammates, workflows) and the shells they started, and leaves the
 * main conversation's background shells running. Claude Code also empties the
 * queue of pending prompts, turns off Artifact comment auto-replies for the
 * rest of the session, and reports the stop as a notification, which opens a
 * turn of its own: each such turn is given NOTIFY_GRACE_MS to end before an
 * Esc. A turn someone else's prompt opens meanwhile is left alone, and the
 * stop reported as unconfirmed. Done when the main conversation is idle on
 * two reads in a row - a notification turn could open in between - or after
 * STOP_WAIT_MS. The shells that ended are those running before the stop and
 * gone after it: normally the agents' own.
 */
const NOTIFY_GRACE_MS = 15000;
const STOP_WAIT_MS = 45000;
const KILL_AGENTS = (id) => `tmux send-keys -t rc-${id} C-x C-k && sleep 0.6 && tmux send-keys -t rc-${id} C-x C-k`;

async function stopBackgroundAgents(S, id, state) {
  const before = await backgroundShells(id);
  await sshExec(KILL_AGENTS(id));
  const started = Date.now();
  let retried = false;
  let idleReads = 0;
  // Notification turns seen, by their turn number in the debug log: when each
  // was first seen, and whether it needed an Esc.
  const turns = new Map();
  let prompted = false;
  let gone = false;
  let promptTurn = null;
  while (Date.now() - started < STOP_WAIT_MS) {
    await sleep(1000);
    state = await readState(S, id);
    const a = state.activity;
    if (!state.alive || !a) {
      gone = true;
      break;
    }
    if (a.state === "idle") {
      if (++idleReads >= 2) break;
      continue;
    }
    idleReads = 0;
    if (a.state === "background") {
      // The first press shows a "press again" hint for 3s; if the pair missed it, once more.
      if (!retried && Date.now() - started > 6000) {
        await sshExec(KILL_AGENTS(id));
        retried = true;
      }
      continue;
    }
    const key = state.engine?.turn ?? "?";
    // A prompt someone sent meanwhile is theirs to stop, so its turn is left
    // be, and the stop is reported as unconfirmed. Read twice on the same
    // turn: the entry that opened a notification turn can land a moment
    // after the log line, and until then the turn reads as a prompt's.
    if (a.state === "turn" && !a.notification && !a.inferred) {
      if (promptTurn === key) {
        prompted = true;
        break;
      }
      promptTurn = key;
      continue;
    }
    promptTurn = null;
    if (!turns.has(key)) turns.set(key, { since: Date.now(), escaped: false });
    const t = turns.get(key);
    if (!t.escaped && Date.now() - t.since >= NOTIFY_GRACE_MS) {
      const r = await interruptTurn(S, id, state);
      state = r.state;
      t.escaped = true;
    }
  }
  const after = await backgroundShells(id);
  const alive = new Set(after.map((s) => s.pid));
  return {
    stopped: !gone && state.activity?.state === "idle",
    prompted,
    gone,
    state,
    notificationTurns: turns.size,
    escaped: [...turns.values()].some((t) => t.escaped),
    survived: after,
    ended: before.filter((s) => !alive.has(s.pid)),
  };
}

// --- Session lifecycle ---

/**
 * Poll a session until its URL appears, the tmux session dies (claude
 * exited / errored), or the timeout elapses.
 *
 * The status file is the first source: it names the Remote Control session
 * outright. The fallback is the pane: the TUI draws the URL in chunks
 * separated by cursor-positioning escapes, so stripping the escapes out of the
 * raw log yields a mangled URL, while tmux - being the terminal emulator -
 * renders it correctly. A `resumed` session gets no fallback at all - it
 * redraws its own history, and any session link in there would read as its
 * URL. The logfile is read regardless: it is what the caller reports as the
 * startup tail, and all that survives a session that dies before it is ever
 * ready.
 *
 * A session that stops on a startup dialog never gets a URL, so waiting it
 * out would only end in "still initialising": it is reported as `dialog`
 * straight away. The folder trust dialog is answered instead, once, when the
 * caller passes `trustFolder` (see acceptTrustDialog).
 */
async function pollSession(S, id, { timeoutMs = 35000, resumed = false, trustFolder = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let log = "";
  let trustAnswered = false;
  while (Date.now() < deadline) {
    await sleep(2000);
    const { out } = await sshSections((section) =>
      section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
      liveSections(id, section) +
      section("PANE") + `tmux capture-pane -p -S -200 -t rc-${id} 2>/dev/null; ` +
      section("LOG") + `cat ${S}/${id}.log 2>/dev/null; true`
    );
    const alive = (out.ALIVE || "").includes("yes");
    const live = parseLive(out.PROC, out.LIVE);
    log = stripAnsi(out.LOG || "").trim();
    const url = live?.url ||
      (resumed ? null : extractSessionUrl(out.PANE || ""));
    if (url) return { state: "ready", alive, url, log, live };
    if (!alive) return { state: "exited", alive: false, url: null, log };
    const pane = stripAnsi(out.PANE || "");
    const dialog = live ? null : startupDialog(pane);
    if (dialog === "trust" && trustFolder && !trustAnswered) {
      trustAnswered = true;
      if (await acceptTrustDialog(id)) continue;
    }
    if (dialog) return { state: "dialog", dialog, alive: true, url: null, log, pane };
  }
  return { state: "starting", alive: true, url: null, log };
}

/**
 * Launch `claude --rc` for a conversational session - a new conversation with
 * the id recorded in `meta`, or, with `resume`, that same conversation again -
 * and wait for it to come up.
 *
 * The prompt and the appended system prompt never touch a shell parser: they
 * are base64'd here, decoded into files on the server, and read back with
 * "$(cat …)". An interactive session also needs a real TTY - piping stdout
 * into `tee` makes Claude Code fall back to --print and refuse to start - so
 * the log is captured with `tmux pipe-pane` off the pane's own TTY. That pipe
 * is detached again once the session is up: it mirrors every TUI redraw, and
 * left on it would grow without bound.
 *
 * The system prompt goes on every launch, resumes included. Claude Code
 * records a conversation's system prompt on its first request and replays
 * that record until the conversation is compacted; from then on it renders
 * the prompt afresh from what the running process was given.
 *
 * So does `--debug-file`: the debug log is the one place where the Remote
 * Control bridge says whether claude.ai/code archived the session when the
 * process ended (see archiveOutcome). It is started afresh on each launch.
 *
 * A folder Claude Code does not trust would stop the session on the trust
 * dialog before it ever reaches claude.ai/code, so that is checked first and
 * nothing is launched (`state: "untrusted"`) - unless `trustFolder` says the
 * user explicitly trusts it, and the dialog is to be answered.
 */
async function launchConversation(S, id, meta, { task = "", resume = false, trustFolder = false } = {}) {
  const dir = metaDir(meta);
  const name = metaName(meta);
  const sid = metaSessionId(meta);
  if (!sid) return { error: "the session has no recorded conversation id" };
  const file = (ext) => `${S}/${id}.${ext}`;
  if (!trustFolder && (await folderTrust(dir)) === "untrusted") return { state: "untrusted", dir };

  // Launching brings the session back to claude.ai/code, archived or not.
  const record = { ...meta };
  delete record.archivedAt;
  delete record.archiveFailed;
  const setup = [
    remoteWrite(file("meta"), JSON.stringify(record)),
    remoteWrite(file("sys"), SESSION_SYSTEM_PROMPT),
    `: > ${file("log")}`,
    `rm -f ${file("debug")} ${file("debug")}.1 ${file("yield")}`,
  ];
  let args = `${resume ? " --resume" : " --session-id"} ${sid} --append-system-prompt "$(cat ${file("sys")})"`;
  if (task) {
    setup.push(remoteWrite(file("prompt"), task));
    args += ` "$(cat ${file("prompt")})"`;
    // The initial prompt is the first line of a new transcript: the reply is read from there, as after a send_prompt.
    // The "launch" tag lets a later prompt typed at claude.ai/code take over the anchor (see turnAfter).
    if (!resume) {
      setup.push(`{ ${SEND_MARK}printf '%s b0 %s launch' "$SENT" ${sid} > ${file("pending")} && ` +
        `printf '%s %s\\n' "$SENT" ${promptDigest(task)} > ${file("sent")}; }`);
    }
  }
  const bypassFlag = meta.bypass ? " --dangerously-skip-permissions" : "";
  const inner = `${CLAUDE_BIN}${bypassFlag} --debug-file ${file("debug")} --rc ${name}${args}`;

  const r = await sshExec(
    `[ -d "${dir}" ] || { echo __NO_DIR__; exit 9; }; ` +
    `command -v tmux >/dev/null 2>&1 || { echo __NO_TMUX__; exit 8; }; ` +
    `tmux has-session -t rc-${id} 2>/dev/null && { echo __EXISTS__; exit 7; }; ` +
    `{ ${setup.join(" && ")}; } || { echo __NO_STATE__; exit 6; }; ` +
    `tmux new-session -d -s rc-${id} -c "${dir}" '${inner}' && ` +
    `tmux pipe-pane -o -t rc-${id} "cat >> ${file("log")}" && echo __STARTED__`
  );
  if (r.stdout.includes("__NO_DIR__")) return { error: `project directory not found: ${dir}` };
  if (r.stdout.includes("__NO_TMUX__")) return { error: "tmux is not installed on the remote server" };
  if (r.stdout.includes("__EXISTS__")) return { error: `a tmux session rc-${id} is already running` };
  if (r.stdout.includes("__NO_STATE__")) return { error: `could not write the session files under ${S}` };
  if (!r.stdout.includes("__STARTED__")) {
    return { error: `failed to start tmux session (exit ${r.code}).\n${r.stdout}\n${r.stderr}`.trim() };
  }

  // With a prompt the session is busy working while Remote Control is still
  // connecting, so the URL takes noticeably longer to show up.
  const result = await pollSession(S, id, { timeoutMs: task ? 50000 : 35000, resumed: resume, trustFolder });
  if (result.state !== "exited") {
    // The startup log has served its purpose. Record the URL in its own file:
    // by the time `list_sessions` runs it has usually scrolled out of the pane.
    const post = [`tmux pipe-pane -t rc-${id} 2>/dev/null`];
    if (result.url) post.push(remoteWrite(file("url"), result.url));
    await sshExec(`${post.join("; ")}; true`);
  }
  return result;
}

// --- Talking to a live session ---

/**
 * Shell fragment that sets $SENT to the remote host's time, the "sent at" mark
 * of <id>.pending. It is compared against timestamps the session writes, so
 * it is the dev server's clock. Milliseconds where `date` has %N (GNU); whole
 * seconds elsewhere.
 */
const SEND_MARK =
  `SENT=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ); case "$SENT" in *N*) SENT=$(date -u +%Y-%m-%dT%H:%M:%S.000Z) ;; esac; `;

/**
 * Shell fragment that leaves the transcript of conversation `$SID` in `$TR`,
 * cached per session in <id>.tr. The cache is only trusted while it still
 * names that conversation: a /clear moves the session on to a new one.
 */
function transcriptLookup(S, id) {
  return (
    `TR=$(cat ${S}/${id}.tr 2>/dev/null); ` +
    `case "$TR" in */"$SID".jsonl) [ -f "$TR" ] || TR= ;; *) TR= ;; esac; ` +
    `if [ -z "$TR" ]; then ` +
    `TR=$(find ${CLAUDE_PROJECTS_DIR} -maxdepth 2 -name "$SID.jsonl" 2>/dev/null | head -n 1); ` +
    `[ -n "$TR" ] && printf %s "$TR" > ${S}/${id}.tr; fi; `
  );
}

/**
 * The tool-approval box - the fallback for when the status file cannot be
 * read, which otherwise reports it as "waiting". Deliberately strict - it
 * wants the question *and* the numbered list right after it - because a loose
 * "1. Yes" would also match a diff or a file listing that happens to be on
 * screen. The box-drawing characters are part of the line: `capture-pane`
 * renders the frame, so the options come through as "│ ❯ 1. Yes".
 */
const PERMISSION_RE = /(?:Do you want|Would you like)[\s\S]{0,400}?(?:^|\n)[\s│┃|]*(?:[❯>]\s*)?1\.\s/;

/**
 * Dialogs Claude Code opens before a session starts - the folder trust dialog
 * above all - come before its status file and before Remote Control connects:
 * the session is in no conversation yet, and nowhere to be seen at
 * claude.ai/code. The pane is all there is to go by, so these are only looked
 * for on a session without a status file, and only at the bottom of the pane,
 * where the dialog sits. Matching whole lines keeps a prompt or a transcript
 * that merely quotes them from counting: the trust dialog by its two options,
 * any other dialog by the key hints printed under its selector.
 */
const TRUST_DIALOG_RE = /^[\s│┃|]*(?:[❯>]\s*)?Yes, I trust this folder\s*$[\s\S]*Enter to confirm/m;
const TRUST_YES_SELECTED_RE = /^[\s│┃|]*[❯>]\s*Yes, I trust this folder\s*$/m;
const STARTUP_DIALOG_RE = /^[\s│┃|]*Enter to confirm · Esc to cancel\s*$/m;

/** "trust", "other" or null: the startup dialog a session without a status file is stuck on. */
function startupDialog(pane) {
  const bottom = paneTail(pane || "", 30);
  if (TRUST_DIALOG_RE.test(bottom)) return "trust";
  if (STARTUP_DIALOG_RE.test(bottom)) return "other";
  return null;
}

/**
 * Why a session stuck on a startup dialog cannot be helped from here. Neither
 * key this server could press is safe on the trust dialog: it opens on "No,
 * exit", so an Enter - the one `send_prompt` sends - would end the session,
 * and Esc cancels it, which exits as well.
 */
function dialogMessage(id, dialog, { pane = "" } = {}) {
  if (dialog === "trust") {
    return (
      `Session "${id}" is stuck on Claude Code's folder trust dialog ("Is this a project you created or one ` +
      `you trust?"): it has not started, and it is not connected to claude.ai/code. Nothing sent from here ` +
      `answers it safely - an Enter picks "No, exit" and Esc exits too - so send_prompt and interrupt_session ` +
      `leave it alone. ${TRUST_IMPLICATIONS} Only if the user explicitly says they trust this folder: end this ` +
      `session with stop_session and start a new one with \`trust_folder: true\`. Otherwise end it with stop_session.` +
      (pane ? `\n\nPane:\n${paneTail(pane, 12)}` : "")
    );
  }
  return (
    `Session "${id}" is stuck on a dialog Claude Code opened before starting, so it is not connected to ` +
    `claude.ai/code and cannot be answered from there or from here. It has to be answered in the terminal on ` +
    `the server (tmux session rc-${id}), or the session ended with stop_session.` +
    (pane ? `\n\nPane:\n${paneTail(pane, 12)}` : "")
  );
}

/** Why a session was not launched in a folder Claude Code does not trust. */
function untrustedMessage(id, dir, { resuming = false } = {}) {
  return (
    `${resuming ? `Session "${id}" was not resumed` : "No session was started"}: Claude Code does not trust ` +
    `${dir}, so the session would stop on the folder trust dialog before ever reaching claude.ai/code. ` +
    `${TRUST_IMPLICATIONS} Ask the user; only if they explicitly say they trust this folder, ` +
    (resuming ? "trust it in a new session with start_session and `trust_folder: true`, then resume this one."
      : "call start_session again with `trust_folder: true`.")
  );
}

const TRUST_IMPLICATIONS =
  "Trusting a folder lets the project's own configuration run without review - its hooks, its .mcp.json " +
  "servers, its settings - from then on, in every Claude Code session on the server, and inside a git " +
  "repository a trusted parent folder does not count.";

/**
 * The folder that makes Claude Code trust `real` without asking, or null - by
 * its own rule: a folder counts when it or a folder above it was accepted in
 * the trust dialog (`hasTrustDialogAccepted` in the global config), but inside
 * a git repository the search stops at the repository root, so the trust given
 * to a parent folder does not reach the repositories under it.
 */
function trustedBy(projects, real, gitRoot) {
  const root = gitRoot || null;
  let dir = real;
  for (;;) {
    if (root && !(dir === root || dir.startsWith(root.endsWith("/") ? root : `${root}/`))) return null;
    if (projects?.[dir]?.hasTrustDialogAccepted) return dir;
    if (dir === root) return null;
    const up = dir.replace(/\/[^/]*$/, "") || "/";
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * "trusted", "untrusted", or "unknown" when the lookup itself fell short -
 * which is left for the launch to show, since the dialog is detected anyway.
 * CLAUDE_CODE_SANDBOXED makes Claude Code trust everything; tmux hands its
 * sessions the tmux server's environment, so that is checked as well.
 */
async function folderTrust(dir) {
  const { out } = await sshSections((section) =>
    section("REAL") + `cd "${dir}" 2>/dev/null && pwd -P; ` +
    section("GIT") + `git -C "${dir}" rev-parse --show-toplevel 2>/dev/null; ` +
    section("SANDBOX") + `printf '%s\\n' "$CLAUDE_CODE_SANDBOXED"; tmux show-environment -g CLAUDE_CODE_SANDBOXED 2>/dev/null; ` +
    section("CONFIG") + `cat "\${CLAUDE_CONFIG_DIR:-$HOME}/.claude.json" 2>/dev/null; true`,
    { timeoutMs: 30000 }
  );
  const [shellValue, ...tmuxLines] = (out.SANDBOX || "").split("\n");
  if (shellValue.trim() || tmuxLines.some((l) => /^CLAUDE_CODE_SANDBOXED=./.test(l))) return "trusted";
  const real = (out.REAL || "").trim();
  if (!real.startsWith("/")) return "unknown";
  let config;
  try { config = JSON.parse(out.CONFIG || ""); } catch { return "unknown"; }
  return trustedBy(config?.projects, real, (out.GIT || "").trim()) ? "trusted" : "untrusted";
}

/**
 * Answer the folder trust dialog with "Yes, I trust this folder" - only ever
 * on an explicit `trust_folder`. The dialog opens on "No, exit" and ignores
 * keys for a moment after it appears, so the selection is moved, read back off
 * the pane, and confirmed only once it sits on the yes: an Enter anywhere else
 * would end the session. Claude Code then records the trust itself, exactly as
 * if it had been answered in the terminal.
 */
async function acceptTrustDialog(id) {
  await sleep(1000);
  for (let i = 0; i < 4; i++) {
    const pane = stripAnsi((await sshExec(`tmux capture-pane -p -t rc-${id} 2>/dev/null; true`)).stdout);
    if (startupDialog(pane) !== "trust") return false;
    if (TRUST_YES_SELECTED_RE.test(paneTail(pane, 30))) {
      await sshExec(`tmux send-keys -t rc-${id} Enter`);
      return true;
    }
    await sshExec(`tmux send-keys -t rc-${id} Down`);
    await sleep(700);
  }
  return false;
}

const MAX_REPLY_CHARS = 24000;

/**
 * The time one `get_reply` / `send_prompt` call has, from its start: a resume
 * and an Esc count in it, and no read of the transcript starts after it.
 * claude.ai cuts a tool call after about 170 s, and the reply of a cut call is
 * lost. A read that starts just before the end may run on for POLL_GRACE_MS
 * (`pollTimeout`), so a call ends within 155 s, unless a resume or an Esc
 * alone outlasts the 150 s (their steps have timeouts of their own); a read
 * that times out ends the call with what was read before it.
 */
const MAX_CALL_MS = 150000;
const POLL_TIMEOUT_MS = 30000;
const POLL_GRACE_MS = 5000;

/** The SSH timeout of a read: min(30 s, the time left in the call's budget + 5 s). */
const pollTimeout = (budgetEnd, now = Date.now()) =>
  Math.min(POLL_TIMEOUT_MS, Math.max(0, budgetEnd - now) + POLL_GRACE_MS);

/** The wait of a call that started at `startedAt`: `wait_seconds` capped at what is left of MAX_CALL_MS. */
function waitBudget(waitSeconds, startedAt, now = Date.now()) {
  const budgetEnd = startedAt + MAX_CALL_MS;
  const wait = Math.min(Math.max(waitSeconds, 0), MAX_CALL_MS / 1000);
  return { budgetEnd, timeoutMs: Math.max(0, Math.min(wait * 1000, budgetEnd - now)), waitSeconds: wait };
}

/** `text` cut at `n` UTF-16 units, one unit less when that would split a surrogate pair. */
function cutText(text, n) {
  let end = Math.min(n, text.length);
  if (end > 0 && end < text.length) {
    const unit = text.charCodeAt(end - 1);
    if (unit >= 0xd800 && unit <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

/**
 * The most one read of the transcript covers. A reply reads from `since` (or
 * from the prompt) to the end of the file, which can be hours of a busy
 * session; past the cap the read goes on in pages from where it stopped, with
 * no pause between them, within READ_BUDGET_MS past the wait and the call's
 * own budget.
 */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const READ_BUDGET_MS = 120000;

/**
 * Transcript reads are done by this awk program on the dev server, over a
 * byte range of the file (`o` is the offset of its first byte). Each line goes
 * out as "<offset> <timestamp or -> <json>", the offset being where the line
 * starts in the file: a position that does not move, since the file is only
 * appended to. Lines longer than `big` that nothing here reads in full -
 * tool results, tool calls without text, sub-agents' entries, metadata - go
 * out as a stub with what the turn logic needs, so a reply's cost follows the
 * text written, whatever the size of the tool output. `api-request` lines are dropped. A last
 * line "@END <offset after the range> <offset of the last line>" says where
 * the next read starts (a last line still being written is read again).
 * With `skip`, the first line is the rest of a line too long for a page, and
 * is left out.
 *
 * With `idx`, only what the turn logic needs of a range before the reply's
 * window comes out: the inputs that open turns, turn-closing entries, and the
 * entry right before each input and at the end of the range, in full, which
 * is how a turn ended. The tool calls between two inputs come out as one line,
 * "@TOOLS <offset of the first> <calls> <background agents launched>", so
 * what the range sends back follows its turns, whatever the number of tool calls.
 * An agent call is launched in the background when its tool result says so
 * (`toolUseResult` with `isAsync` or `status: "async_launched"`; the CLI
 * runs agents in the background by default, with no `run_in_background` in the
 * input) or its input has `run_in_background`. An agent call of the range with
 * neither, and no result in the range, comes out as "@AGENT <offset> <id>",
 * for its result in the window to decide. A long tool result's stub keeps its
 * `tool_use_id` and that marker (`async`).
 * A synthetic assistant line that is no API error ("No response requested.")
 * is not in the main chain, so it never stands for the entry before an input.
 *
 * A compaction summary (`isCompactSummary`) is no input: Claude Code tags it
 * `turnOrigin: "human"` with the time of the prompt it summarises, yet it
 * opens no turn.
 *
 * The timestamp is the first `"timestamp":"…"` of the line, as `since` is
 * checked against it (see locate).
 */
const BIG_LINE_BYTES = 4096;
const TS_AWK = String.raw`function ts(l) { return match(l, /"timestamp":"[^"]*"/) ? substr(l, RSTART + 13, RLENGTH - 14) : "" }`;
const LINE_AWK = TS_AWK + String.raw`
function has(l, s) { return index(l, s) > 0 }
function rec(s, t, j) { return s " " (t == "" ? "-" : t) " " j }
function tname(l,   n) {
  if (!match(l, /"type":"tool_use","id":"[^"]*","name":"[^"]*"/)) return ""
  n = substr(l, RSTART, RLENGTH); sub(/.*"name":"/, "", n); sub(/"$/, "", n); return n
}
function tid(l,   n) {
  if (!match(l, /"type":"tool_use","id":"[^"]*"/)) return ""
  n = substr(l, RSTART, RLENGTH); sub(/.*"id":"/, "", n); sub(/"$/, "", n); return n
}
function tuid(l) { return match(l, /"tool_use_id":"[^"]*"/) ? substr(l, RSTART + 15, RLENGTH - 16) : "" }
function isbg(l) { return has(l, "\"run_in_background\":true") || has(l, "\"run_in_background\":\"true\"") }
function isasync(l,   p) {
  p = index(l, "\"toolUseResult\":{")
  return p > 0 && match(substr(l, p + 17, 300), /"(status":"async_launched"|isAsync":true)/) > 0
}
function tool(l, t,   n) {
  n = tname(l)
  if (n == "") return "{\"type\":\"assistant\",\"timestamp\":\"" t "\",\"message\":{\"role\":\"assistant\",\"content\":[]}}"
  return "{\"type\":\"assistant\",\"timestamp\":\"" t "\",\"message\":{\"role\":\"assistant\",\"stop_reason\":\"tool_use\",\"content\":[{\"type\":\"tool_use\",\"id\":\"" tid(l) "\",\"name\":\"" n "\",\"background\":" (isbg(l) ? "true" : "false") "}]}}"
}
function runs(   k) {
  for (k in agbg) { if (agbg[k]) nb++; else if (!(k in answered)) print "@AGENT " agoff[k] " " k }
  if (nt) print "@TOOLS " ft " " nt " " nb
  nt = 0; nb = 0; split("", agbg); split("", agoff); split("", answered)
}
{
  s = o; o += length($0) + 1
  if (skip) { skip = 0; next }
  if (index($0, "{\"type\":\"api-request") == 1) next
  t = ts($0); h = substr($0, 1, 400); long = length($0) > big
  role = match(h, /"role":"[a-z]+"/) ? substr(h, RSTART + 8, RLENGTH - 9) : ""
  if (has(h, "\"isSidechain\":true")) { if (!idx) print rec(s, t, long ? "{\"type\":\"side\",\"isSidechain\":true}" : $0); next }
  if (role == "assistant") {
    j = long && !has($0, "{\"type\":\"text\",\"text\":") ? tool($0, t) : $0
    if (!idx) { print rec(s, t, j); next }
    if (has($0, "\"model\":\"<synthetic>\"") && !has($0, "\"isApiErrorMessage\":true")) next
    if (has($0, "\"type\":\"tool_use\"")) {
      if (!nt) ft = s; nt++; n = tname($0)
      if (n == "Agent" || n == "Task") { k = tid($0); if (k == "") nb += isbg($0); else { agbg[k] = isbg($0); agoff[k] = s } }
    }
    pend = rec(s, t, j); next
  }
  if (role == "user" && has($0, "\"type\":\"tool_result\"")) {
    k = tuid($0)
    if (idx && (k in agbg)) { answered[k] = 1; if (isasync($0)) agbg[k] = 1 }
    j = long ? "{\"type\":\"user\",\"timestamp\":\"" t "\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"" k "\",\"async\":" (isasync($0) ? "true" : "false") "}]}}" : $0
    if (idx) pend = rec(s, t, j); else print rec(s, t, j)
    next
  }
  input = (role == "user" && (!has($0, "\"isMeta\":true") || has($0, "\"turnOrigin\":\"")) && !has($0, "\"isCompactSummary\":true")) || has(h, "\"type\":\"queued_command\"") || has(h, "\"type\":\"system\"")
  if (idx) { if (input) { runs(); if (pend != "") print pend; pend = ""; print rec(s, t, $0) }; next }
  print rec(s, t, long && !input ? "{\"type\":\"other\",\"timestamp\":\"" t "\"}" : $0)
}
END { if (idx) { runs(); if (pend != "") print pend }; print "@END " o " " s }`;

/** Shell fragment: the byte range [from, to) of $TR through LINE_AWK. */
const awkRange = (from, to, { idx = false, skip = false } = {}) =>
  `tail -c +$((${from} + 1)) "$TR" 2>/dev/null | head -c $((${to} - ${from})) | ` +
  `${AWK} -v o=${from} -v big=${BIG_LINE_BYTES} -v idx=${idx ? 1 : 0} -v skip=${skip ? 1 : 0} '${LINE_AWK}'`;

/**
 * Shell fragment that sets $A to where the latest prompt of a human starts in
 * $TR, read back from its end (backRead). When there is none, the start of
 * the earliest line read, with " capped" when that is not the start of the
 * file (a line the cap cut is not counted). A compaction summary is no prompt.
 */
const latestPrompt = () =>
  backRead(`${AWK} -v z=$((BKZ - BKP)) '` + String.raw`function has(l, s) { return index(l, s) > 0 }
{ zp = z; z -= length($0) + 1
  if ((has($0, "\"turnOrigin\":\"human\"") && !has($0, "\"isCompactSummary\":true")) || (has(substr($0, 1, 400), "\"type\":\"queued_command\"") && has($0, "\"origin\":{\"kind\":\"human\"}"))) { print z; f = 1; exit } }
END { if (!f) print (z <= 0 ? 0 : zp " capped") }'`) + `A=$BKR; `;

/** Parse JSONL, ignoring anything that is not a complete object. */
function parseJsonl(text) {
  const entries = [];
  for (const line of text.split("\n")) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    try { entries.push(JSON.parse(s)); } catch { /* partial line */ }
  }
  return entries;
}

const isToolResult = (e) =>
  Array.isArray(e.message?.content) && e.message.content.some((c) => c.type === "tool_result");

/** The plain text of an entry: its string content, or its text blocks joined. */
function textOf(e) {
  const c = e.message?.content ?? e.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

/**
 * The entries a turn is made of. Left out: sidechains (sub-agents finish
 * mid-turn and would read as the answer); meta user entries (command caveats,
 * injected skill bodies, the "Continue from where you left off." a resume
 * adds) and the compaction summary, none of which the user typed; and the
 * synthetic "No response requested." that follows a resume - while synthetic
 * API errors stay, since they are how a turn that failed ends. Local commands
 * that open a dialog (/model, /cost…) are logged as `system` entries rather
 * than `user` ones, and are kept for the same reason.
 */
function mainChain(entries) {
  return entries.filter((e) => {
    if (!e || e.isSidechain) return false;
    // A message from another agent (`turnOrigin: "peer"`) is logged as meta, and it opens a turn.
    if (e.type === "user") return (!e.isMeta || opensAsOther(e)) && !e.isCompactSummary;
    if (e.type === "assistant") return e.message?.model !== "<synthetic>" || e.isApiErrorMessage === true;
    if (e.type === "attachment") return isQueuedPrompt(e);
    return e.type === "system" && e.subtype === "local_command";
  });
}

/**
 * A prompt that reached the session while a turn was running. Claude Code
 * folds it into that turn as a `queued_command` attachment, and the turn's
 * answer is the answer to it: this is what happens to a prompt pasted just as
 * a background agent's notification opens a turn. Notifications queued the
 * same way are not prompts.
 */
const isQueuedPrompt = (e) =>
  e.type === "attachment" && e.attachment?.type === "queued_command" &&
  (e.attachment.commandMode ?? "prompt") === "prompt" &&
  !["task-notification", "peer"].includes(e.attachment.origin?.kind);

/**
 * Who opened a turn. Claude Code tags the entry with `origin.kind`: "human" for
 * a prompt (typed, pasted, or sent from claude.ai/code), "task-notification"
 * for the message it injects when a background agent or shell finishes, and
 * "peer" for a message another agent sent; the last two open turns of their
 * own. `turnOrigin` says the same ("human", "sdk" for `claude -p`,
 * "task_notification", "peer"). An untagged entry (older CLIs) counts as human.
 */
const NOTIFICATION_RE = /^\s*<task-notification>/;
const opensAsOther = (e) => ["task_notification", "peer"].includes(e.turnOrigin);
/** A turn another agent's message opened (`SendMessage`), as opposed to a background agent's notification. */
const isPeer = (e) => e.turnOrigin === "peer" || e.origin?.kind === "peer";
// Only the kinds known to come from elsewhere count as such: an unknown tag
// from a newer CLI is taken for a prompt, as every input was before.
const isHuman = (e) =>
  !["task-notification", "peer"].includes(e.origin?.kind) && !opensAsOther(e) && !NOTIFICATION_RE.test(textOf(e));

const COMMAND_OUTPUT_RE = /<(local-command|bash)-(stdout|stderr)>([\s\S]*?)<\/\1-\2>/g;
const COMMAND_OUTPUT_START_RE = /^\s*<(local-command|bash)-(stdout|stderr)>/;

/**
 * Something that starts a turn: a prompt, or a slash command. The output of a
 * command is logged as a user entry of its own, and is what ends that turn.
 * The summary a compaction writes is tagged as a prompt, with that prompt's
 * time, and starts nothing.
 */
const INTERRUPTED_RE = /^\s*\[Request interrupted by user/;
const isInput = (e) =>
  e.type === "user"
    ? !e.isCompactSummary && !isToolResult(e) && !COMMAND_OUTPUT_START_RE.test(textOf(e)) && !INTERRUPTED_RE.test(textOf(e))
    : e.type === "system" && textOf(e).includes("<command-name>");

/** Where the reply to a prompt is anchored: a turn a human opened, or a prompt folded into a running turn. */
const isPromptInput = (e) => (isInput(e) && isHuman(e)) || isQueuedPrompt(e);

/**
 * Whether chain[k] opens a turn. Inputs that arrive together - a prompt and a
 * notification queued while the last turn ran, or the two notices a stop of
 * background agents sends - are written milliseconds apart and open one turn
 * between them. A prompt right after another one with no reply in between is
 * a turn of its own: the earlier one was cut short (an Esc before any output
 * leaves nothing behind it).
 */
const BATCH_MS = 500;
const opensTurn = (chain, k) =>
  isInput(chain[k]) &&
  !(k > 0 && isInput(chain[k - 1]) && Date.parse(chain[k].timestamp) - Date.parse(chain[k - 1].timestamp) <= BATCH_MS);

/** The main-chain entries split into turns, each from the input that opened it. */
function splitTurns(chain, from = 0) {
  const turns = [];
  for (let i = from; i < chain.length;) {
    let j = chain.findIndex((e, k) => k > i && opensTurn(chain, k));
    if (j === -1) j = chain.length;
    turns.push(chain.slice(i, j));
    i = j;
  }
  return turns;
}

/**
 * How the turn ended, judged by its last entry - or null while it is running.
 *
 * An assistant message ends it when it neither carries a tool_use block nor
 * stopped *for* one. Both checks are needed: thinking, text and tool_use
 * arrive as separate entries, so a text-only entry can still be the prelude to
 * a tool call - `stop_reason` is what tells them apart.
 *
 * A local command (/compact, /clear, /model…) gets no assistant message at
 * all: it ends on its own output, `<local-command-stdout>`. Waiting for an
 * answer there is what made /compact look like it never finished. An Esc
 * ends it on "[Request interrupted by user]".
 */
function outcomeOf(turn) {
  const last = turn[turn.length - 1];
  if (!last) return null;
  const text = textOf(last);
  if (last.type === "assistant") {
    if (last.isApiErrorMessage) return { state: "error", text: text.trim() };
    if (last.message?.stop_reason === "tool_use") return null;
    const content = last.message?.content;
    if (!Array.isArray(content) || content.some((c) => c.type === "tool_use")) return null;
    return text.trim() ? { state: "done", reply: text.trim() } : null;
  }
  const outputs = [...text.matchAll(COMMAND_OUTPUT_RE)];
  if (outputs.length) {
    const input = textOf(turn[0]);
    const slash = input.match(/<command-name>([^<]*)<\/command-name>/);
    const bang = input.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
    const command = slash ? slash[1] : bang ? `!${bang[1]}` : null;
    return { state: "command", command, output: stripAnsi(outputs.map((m) => m[3]).join("\n")).trim() };
  }
  if (last.type === "user" && INTERRUPTED_RE.test(text)) return { state: "interrupted" };
  return null;
}

/**
 * The turn that started after `sinceIso` (or the latest one in view), and how
 * it ended - `outcome` is null while it is still running.
 *
 * The turn is anchored on the prompt, not on the clock: a turn that was
 * already running when ours was pasted also finishes after `sinceIso`, and its
 * answer is not the one that was asked for. A prompt only becomes an entry
 * once the session picks it up, so "no input after the mark" means "not
 * started yet", not "nothing to report".
 *
 * The anchor is the first prompt after the mark - ours - and only a prompt: a
 * background agent's notification opens turns of its own, before or after
 * ours, and none of them answers what was asked. A prompt that arrived while
 * such a turn was running is folded into it, and then that turn is the one
 * that answers it. The turn runs until the next input opens another
 * (`superseded`); the ones after it are `later`, for the notes.
 *
 * With `latest` (the mark start_session wrote at launch), a prompt typed
 * after the first one, at claude.ai/code, takes over the anchor: the latest
 * prompt is the one answered, as without a mark at all. A mark of send_prompt
 * keeps the first prompt after it.
 */
function turnAfter(entries, sinceIso, { fromPaste = false, latest = false } = {}) {
  const chain = mainChain(entries);
  let anchor;
  if (sinceIso) {
    anchor = chain.findIndex((e) => isPromptInput(e) && e.timestamp > sinceIso);
    if (anchor >= 0 && latest) anchor = chain.findLastIndex(isPromptInput);
    // No anchor is "not started yet" when the read began at the paste, or when
    // the window reaches back before the mark. When a tail window holds only
    // newer entries - a turn long enough to have pushed the prompt out of
    // `get_reply`'s initial window - the turn has obviously started. A read
    // from the paste can hold a turn that ended after it, such as one a
    // notification opened while the prompt waited in the queue, so there the
    // timestamps prove nothing.
    if (anchor === -1 && (fromPaste || chain[0]?.timestamp <= sinceIso)) return { outcome: null, startedAt: null, entries: [], later: [] };
  } else {
    anchor = chain.findLastIndex(isPromptInput);
  }
  const from = Math.max(anchor, 0);
  let end = chain.findIndex((e, i) => i > from && opensTurn(chain, i));
  if (end === -1) end = chain.length;
  const turn = chain.slice(from, end);
  return {
    outcome: outcomeOf(turn),
    startedAt: anchor >= 0 ? turn[0].timestamp : null,
    empty: chain.length === 0,
    superseded: end < chain.length,
    entries: turn,
    later: splitTurns(chain, end).map((t) => ({
      human: isHuman(t[0]), peer: isPeer(t[0]), startedAt: t[0].timestamp, outcome: outcomeOf(t), entries: t,
    })),
  };
}

// --- What the main conversation is doing ---

/**
 * Claude Code's status file says `busy` both while the main conversation runs
 * a turn and while any background agent (local or remote agents, teammates,
 * workflows) is unfinished, so it cannot tell a session that is free to take a
 * prompt from one that is not. Its debug log can: every main-conversation turn,
 * including one a notification opens and one an Esc cuts short before any
 * output, is logged as `[engine] turn <n> start` and `turn <n> end`. Only whole
 * lines in the log's own format count.
 */
const ENGINE_RE = `^[0-9TZ:.-]+ \\[DEBUG\\] \\[engine\\] turn [0-9]+ (start|end)( |$)`;

/**
 * The debug log and the part the CLI rotated out of it at 10 MiB, oldest
 * first, so the last line found is the newest. Both are removed on launch.
 */
const engineLogs = (S, id) => `${S}/${id}.debug.1 ${S}/${id}.debug`;
const ENGINE_TURN_RE = /^(\S+) \[DEBUG\] \[engine\] turn (\d+) (start|end)(?: |$)/;

/** The last turn line of a debug log: { turn, running, at }, or null when there is none. */
function parseEngine(text) {
  let last = null;
  for (const line of (text || "").split("\n")) {
    const m = line.trim().match(ENGINE_TURN_RE);
    if (m) last = { turn: Number(m[2]), running: m[3] === "start", at: m[1] };
  }
  return last;
}

/** Turn-closing entries carry the background agents still unfinished when the turn ended. */
const isTurnDuration = (e) => e?.type === "system" && e.subtype === "turn_duration" && !e.isSidechain;
const pendingAgents = (durations) => {
  const last = durations.filter(isTurnDuration).pop();
  return (Number(last?.pendingBackgroundAgentCount) || 0) + (Number(last?.pendingWorkflowCount) || 0);
};

/**
 * What a running session's main conversation is doing, for deciding whether
 * a prompt can go straight in:
 *   idle        status idle or shell: nothing running in the main conversation
 *   waiting     a question, approval prompt or dialog is open
 *   turn        a main-conversation turn is running; `notification` when a
 *               background agent's notification or message opened it;
 *               `yielding` when the turn is waiting in a Yield call for its
 *               background work, and so takes a prompt (see yieldSection);
 *               `inferred` when the debug log did not say so outright
 *   background  busy only because of background work: the main conversation
 *               is free and takes a prompt as it would when idle
 * `agents` is how many background agents and workflows were unfinished when
 * the last turn ended, as the CLI counts them: backgrounded local agents and
 * workflows only (remote agents and teammates also keep the status busy), and
 * a turn an Esc cut short records none - so it is for the reply's wording,
 * 0 meaning "not counted". Every main-conversation turn, slash commands such
 * as /compact included, is an engine turn, so with the debug log busy and no
 * turn running is `background`. Only the transcript fallback asks for the
 * count to be above zero before saying so, and takes anything else for a turn.
 *
 * The debug log decides whether a turn is running. Without a turn line there
 * (a log that never got one, or a CLI that stopped writing it), the
 * transcript does: a turn opened after the last `turn_duration` is running;
 * on a CLI too old to tag its turn openings, a last turn with no ending in
 * `tail`, or one that started out of view, is. Either way a turn an Esc cut
 * short before any output reads as running, which is why interruptTurn
 * presses only once on an `inferred` turn. `starts` are turn-opening entries
 * and `durations` turn-closing ones, in order; `tail` the end of the
 * transcript, only needed for those older CLIs. `yielding` is the Yield call
 * the debug log shows the main conversation waiting in (parseYield), and
 * `yieldTail` the end of the main transcript it is checked against.
 */
function mainActivity({ live, engine, starts = [], durations = [], tail = [], yielding = null, yieldTail = [] }) {
  if (!live) return null;
  const agents = pendingAgents(durations);
  if (live.status === "waiting") return { state: "waiting", agents };
  if (live.status !== "busy") return { state: "idle", agents: 0 };
  const lastStart = mainChain(starts).filter(isInput).pop() || null;
  let running;
  let notification = false;
  if (engine) {
    running = engine.running;
    // The entry that opened this turn, if it is already written: within a
    // couple of seconds of the log line. When in doubt, a prompt opened it.
    notification = running && Boolean(lastStart) && !isHuman(lastStart) &&
      Date.parse(lastStart.timestamp) >= Date.parse(engine.at) - 2000;
  } else if (typeof lastStart?.turnOrigin === "string") {
    // A CLI that tags turn openings closes each turn on a `turn_duration`
    // entry, so one opened after the last of them is still running.
    const lastEnd = durations.filter(isTurnDuration).pop();
    running = !lastEnd || Date.parse(lastStart.timestamp) > Date.parse(lastEnd.timestamp);
    notification = running && !isHuman(lastStart);
  } else {
    // Older CLIs tag no turn-opening entry: the end of the transcript decides.
    const turns = splitTurns(mainChain(tail));
    const last = turns.findLast((t) => isInput(t[0]));
    running = !last || outcomeOf(last) === null;
    notification = running && Boolean(last) && !isHuman(last[0]);
  }
  if (running) {
    const waits = waitingInYield(yielding, engine, yieldTail);
    return { state: "turn", notification, agents, ...(waits && { yielding: true }), ...(!engine && { inferred: true }) };
  }
  if (engine || agents > 0) return { state: "background", agents };
  return { state: "turn", notification: false, agents, inferred: true };
}

const agentsText = (n) => (n > 0 ? `${n} background agent${n === 1 ? "" : "s"}` : "background agents or tasks");

/** The project directory recorded at startup, re-validated. */
function metaDir(meta) {
  // `start_session` only ever writes a path it built from PROJECTS_BASE_DIR
  // and a checked relative path, but the value makes a round-trip through a
  // file on the server before being interpolated into a shell command - so it
  // is checked again on the way back in, like every other input that reaches
  // a command line. The same goes for the name and the conversation id.
  const dir = meta?.dir || "";
  if (!dir.startsWith(`${PROJECTS_BASE_DIR}/`) || !/^[a-zA-Z0-9._/-]+$/.test(dir)) {
    throw new Error("session metadata is malformed — start a new session");
  }
  return dir;
}

function metaName(meta) {
  if (!NAME_RE.test(meta?.name || "")) throw new Error("session metadata is malformed - start a new session");
  return meta.name;
}

const metaSessionId = (meta) => (UUID_RE.test(meta?.sessionId || "") ? meta.sessionId : null);

const saveMeta = (S, id, meta, opts) => sshExec(remoteWrite(`${S}/${id}.meta`, JSON.stringify(meta)), opts);

/**
 * `meta` following the conversation the session is in now, if a /clear moved
 * it on; null when nothing changed. Recorded wherever the live status is read,
 * because a status file only outlives a process that was killed outright (a
 * container restart): one that exits cleanly - `stop_session`, /exit - takes
 * it along, and a /clear typed at claude.ai/code is then remembered only here.
 */
const followConversation = (meta, live) =>
  meta && live?.sessionId && live.sessionId !== meta.sessionId ? { ...meta, sessionId: live.sessionId } : null;

const fallbackWarned = new Set();

/** Everything `send_prompt` / `get_reply` need to know about a session, in one round-trip. */
async function readState(S, id) {
  const { out } = await sshSections((section) =>
    section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
    liveSections(id, section) +
    section("META") + `cat ${S}/${id}.meta 2>/dev/null; echo; ` +
    section("PENDING") + `cat ${S}/${id}.pending 2>/dev/null; echo; ` +
    section("SENT") + `tail -n ${SENT_LOG_LINES} ${S}/${id}.sent 2>/dev/null; ` +
    // Sessions from before the log: the last prompt sent and the initial one.
    section("SENTTEXT") + `for f in ${S}/${id}.send ${S}/${id}.prompt; do [ -f "$f" ] && base64 < "$f" | tr -d '\\n'; echo; done; ` +
    section("URL") + `cat ${S}/${id}.url 2>/dev/null; echo; ` +
    section("PANE") + `tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; true; ` +
    activitySections(S, id, section) +
    section("NOW") + `date -u +%s%3N; ` +
    section("MTIME") + `[ -n "$TR" ] && stat -c %Y "$TR" 2>/dev/null; true; `
  );
  const alive = (out.ALIVE || "").includes("yes");
  const live = alive ? parseLive(out.PROC, out.LIVE) : null;
  const engine = parseEngine(out.ENGINE);
  // A busy session read without the debug log's turn lines falls back on the
  // transcript; said once per session, so a CLI that changed them shows up here.
  if (live?.status === "busy" && !engine && !fallbackWarned.has(id)) {
    fallbackWarned.add(id);
    console.warn(`session ${id}: no [engine] turn line in its debug log; judging its main conversation from the transcript`);
  }
  return {
    alive,
    live,
    activity: activityOf(live, out),
    engine,
    meta: parseMeta(out.META),
    pending: parsePending(out.PENDING),
    sent: sentDigests(out.SENT, out.SENTTEXT),
    url: live?.url || (out.URL || "").trim() || null,
    pane: stripAnsi(out.PANE || ""),
    // The dev server's clock, and when its transcript was last written.
    now: remoteNow(out.NOW),
    lastActive: mtimeMs(out.MTIME),
  };
}

/** The dev server's time in epoch ms from a `date -u +%s%3N` section; this host's clock when `date` has no %N. */
const remoteNow = (text) => (/^\d{13}$/.test((text || "").trim()) ? Number(text.trim()) : Date.now());

/** A file's modification time in epoch ms from a `stat -c %Y` section, or null. */
const mtimeMs = (text) => (/^\d+$/.test((text || "").trim()) ? Number(text.trim()) * 1000 : null);

/**
 * A session that is not running, in list_sessions' words. `lastActive` is when
 * its transcript was last written.
 */
const stoppedStatusText = (meta, lastActive, now = Date.now()) =>
  `${meta?.archivedAt ? "disconnected (archived at claude.ai/code)" : "not running"}` +
  `${lastActive ? ` (last active ${ago(lastActive, now)} ago)` : ""}, resumable`;

/**
 * A session's status in the words list_sessions uses, for every state it can
 * be in. `s` holds `running`, `meta`, `live`, `dialog`, `activity`,
 * `lastActive`, `url`, and `expiring` (being closed for good) or `flagged`
 * (cannot be archived from here) as expiryAction decides. `urlBelow` says the
 * session's URL is printed under the line.
 */
function statusWords(s, now = Date.now(), { urlBelow = false } = {}) {
  const idle = s.lastActive ? ` (last active ${ago(s.lastActive, now)} ago)` : "";
  if (s.expiring) {
    return `not active for more than ${SESSION_RETENTION_DAYS} days${idle}: being closed for good (archived at claude.ai/code first)`;
  }
  if (s.flagged) {
    return `not running${idle}, NOT archived at claude.ai/code (${flagReason(s.meta)}). ` +
      `Archive it by hand${s.url ? (urlBelow ? " at the URL below" : ` at ${s.url}`) : " at https://claude.ai/code"}; stop_session removes it from this list`;
  }
  if (s.running) return s.meta?.mode === "session" ? liveStatusText(s.live, s.dialog, now, s.activity) : "running";
  return stoppedStatusText(s.meta, s.lastActive, now);
}

/** The status of a session that is not running, as list_sessions words it, expiring and flagged ones included. */
function stoppedStatus(meta, lastActive, now, url = null) {
  const action = expiryAction({ meta, searched: true, lastActive, url, now, retentionMs: SESSION_RETENTION_DAYS * 86400000 });
  return statusWords({ running: false, meta, lastActive, url, expiring: action === "close", flagged: action === "flag" }, now);
}

/** A session's status in list_sessions' words, from what readState read. */
const sessionStatus = (state) =>
  state.alive
    ? state.meta?.mode === "session"
      ? statusWords({ running: true, meta: state.meta, live: state.live, dialog: state.live ? null : startupDialog(state.pane), activity: state.activity, expiring: Boolean(state.meta?.expiringSince) }, state.now)
      : "running"
    : state.meta?.mode === "session" ? stoppedStatus(state.meta, state.lastActive, state.now, state.url) : null;

/** The first line of a reply: the session's status. */
const statusLead = (id, status) => (status ? `Session "${id}" status: ${status}\n\n` : "");

/**
 * <id>.pending: the remote time of the last send_prompt and the size of its
 * transcript in bytes just before the paste ("b<bytes>"), so the reply is read
 * from where its turn starts however much came after it. A record of 1.5.1
 * holds a line count there (`lines`), and older ones the time only. A fourth
 * field, "launch", marks the record start_session wrote for its initial
 * prompt, as opposed to one send_prompt wrote.
 */
function parsePending(text) {
  const [at, from, sid, kind] = (text || "").trim().split(/\s+/);
  if (!/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(at || "")) return null;
  return {
    at, offset: /^b\d+$/.test(from || "") ? Number(from.slice(1)) : null, lines: /^\d+$/.test(from || "") ? Number(from) : null,
    sid: UUID_RE.test(sid || "") ? sid : null, ...(kind === "launch" && { launch: true }),
  };
}

/**
 * The prompts this server put into a session are left out of its replies:
 * the client wrote them. Each one is recorded in <id>.sent as its remote time
 * and a digest of its text, as the transcript shows it once normalised
 * (promptKey): the pasted-content wrapper of a long paste dropped, a slash
 * command as "/name args" (a plugin prefix dropped), runs of white space as
 * one space. The last
 * SENT_LOG_LINES are kept. A prompt with the same text from elsewhere reads
 * as this server's too.
 */
const SENT_LOG_LINES = 200;

/**
 * A slash command without its plugin: the transcript logs "/plugin:skill" for
 * what was sent as "/skill". Only a whole command name has a plugin: a path
 * with a line number ("/home/x/a.ts:42") is left as it is.
 */
const PLUGIN_COMMAND_RE = /^(\/?)[\w-]+(?::[\w-]+)+$/;
const bareCommand = (command) => (PLUGIN_COMMAND_RE.test(command) ? command.replace(/^(\/?).*:/, "$1") : command);

/** A prompt in the form it is compared in; `command` turns a slash command's name into what is compared. */
function promptKey(text, command = bareCommand) {
  let t = String(text || "");
  const name = t.match(/<command-name>([^<]*)<\/command-name>/);
  if (name) {
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    t = `${command(name[1])} ${args ? args[1] : ""}`;
  } else {
    const bang = t.match(/<bash-input>([\s\S]*?)<\/bash-input>/);
    t = bang ? `!${bang[1]}` : t.replace(/^\/\S+/, command);
  }
  return t.replace(/<\/?pasted_content\b[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

const promptDigest = (text) => createHash("sha256").update(promptKey(text)).digest("hex").slice(0, 16);

/** The digests of <id>.sent ("<time> <digest>" lines), and of the base64'd prompt files of older sessions. */
function sentDigests(log, files = "") {
  const digests = new Set();
  for (const line of (log || "").split("\n")) {
    const m = line.trim().match(/^\S+ ([0-9a-f]{16})$/);
    if (m) digests.add(m[1]);
  }
  for (const line of (files || "").split("\n")) if (line.trim()) digests.add(promptDigest(fromB64(line.trim())));
  return digests;
}

/** The text of a prompt entry: a user entry's, or a queued prompt's. */
const promptText = (e) => {
  if (e.type !== "attachment") return textOf(e);
  const p = e.attachment?.prompt;
  return typeof p === "string" ? p : Array.isArray(p) ? p.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";
};

/** Relaunch a conversational session that is not running, in the conversation it was last in. */
async function resumeConversation(S, id, meta) {
  const sid = await lastConversation(id);
  return launchConversation(S, id, sid ? { ...meta, sessionId: sid } : meta, { resume: true });
}

/**
 * A conversational session ready to talk to, resumed first if it is not
 * running. A dev server restart takes every tmux session with it but none of
 * the conversations, so "not running" is something to recover from rather
 * than report - which is what lets `send_prompt` / `get_reply` work on any
 * session `list_sessions` shows.
 */
async function openConversation(S, id) {
  let state = await readState(S, id);
  // The time of the session's last send mark: what an error reply's `since` falls back on.
  const markAt = state.pending?.at || null;
  if (!state.meta) {
    return {
      error: state.alive
        ? `Session "${id}" was started by an older version of this server and has no metadata, ` +
          `so its conversation cannot be located. Start a new session to use send_prompt.`
        : `No session with id "${id}". Use list_sessions to see what exists.`,
      status: state.alive ? "running" : null,
      markAt,
    };
  }
  if (state.meta.mode !== "session") {
    return {
      error:
        `Session "${id}" is a legacy Remote Control *server*, not a conversation - it spawns its sessions ` +
        `as separate processes, so there is nothing to send a prompt to or collect a reply from. Start ` +
        `a new session with start_session and use that; close this one with stop_session.`,
      status: state.alive ? "running" : stoppedStatus(state.meta, state.lastActive, state.now, state.url),
      markAt,
    };
  }

  let resumed = false;
  if (!state.alive) {
    // A resume that did not work leaves the session as it was: not running.
    const status = stoppedStatus(state.meta, state.lastActive, state.now, state.url);
    const launched = await resumeConversation(S, id, state.meta);
    if (launched.error) return { error: `Session "${id}" was not running and could not be resumed: ${launched.error}.`, status, markAt };
    if (launched.state === "exited") {
      return { error: `Session "${id}" was not running, and exited again right after resuming.\n\nLog:\n${logTail(launched.log)}`, status, markAt };
    }
    if (launched.state === "untrusted") return { error: untrustedMessage(id, launched.dir, { resuming: true }), status, markAt };
    if (launched.state === "dialog") {
      return {
        error: `Session "${id}" was not running, so it was resumed - but: ${dialogMessage(id, launched.dialog, { pane: launched.pane })}`,
        status: liveStatusText(null, launched.dialog),
        markAt,
      };
    }
    state = await readState(S, id);
    resumed = true;
  }

  const followed = followConversation(state.meta, state.live);
  if (followed) {
    state.meta = followed;
    await saveMeta(S, id, followed);
  }
  return { state, resumed };
}

// --- Ending sessions ---

/**
 * What the Remote Control bridge of a conversational session did at
 * claude.ai/code when its process ended, by its own debug log: `Torn down
 * (archive=<status>)` once it has asked for the archive - an HTTP status, or
 * "timeout" / "no_token" when the request never got an answer - or `Teardown
 * complete (skipArchive)` when it chose not to. Null when neither is there:
 * the bridge never came up, or the process did not end cleanly.
 */
function archiveOutcome(debugLog) {
  let outcome = null;
  const re = /\[remote-bridge\] (?:Torn down \(archive=([^)\s]*)\)|Teardown complete \(skipArchive\))/g;
  for (const m of (debugLog || "").matchAll(re)) {
    outcome = m[1] !== undefined ? { archived: /^2\d\d$/.test(m[1]), status: m[1] } : { archived: false, status: "skipped" };
  }
  return outcome;
}

/**
 * The same for a Remote Control server, which archives every session it
 * served on its way out, unless it keeps its environment to be resumed. Null
 * when its log does not say.
 */
function serverArchiveOutcome(debugLog) {
  const log = debugLog || "";
  if (/\[bridge:shutdown\] Skipping archive/.test(log)) return { archived: false, status: "skipped" };
  if (!/\[bridge:shutdown\] Environment deregistered/.test(log)) return null;
  const statuses = [...log.matchAll(/\[code-session\] Archive \S+ status=(\S+)/g)].map((m) => m[1]);
  const failed = /Failed to archive session/.test(log) || statuses.some((st) => !/^2\d\d$/.test(st));
  return { archived: !failed, status: statuses.join(",") || "no sessions" };
}

/** Whether the debug log shows the bridge ever reached claude.ai/code. */
const bridgeConnected = (debugLog) =>
  /\[remote-bridge\] (?:Created session|Reattaching to session)|\[bridge:repl\]|\[bridge:work\]/.test(debugLog || "");

/**
 * End a session's process the way Claude Code ends cleanly. For a
 * conversational session, killing the tmux session hangs up its terminal, and
 * on SIGHUP the CLI shuts down in order - which is when its Remote Control
 * bridge archives the session at claude.ai/code (archive=200 within a second,
 * by its debug log). A Remote Control server runs as `claude … | tee` under a
 * shell, and a hangup would take `tee` down with it, so the server dies
 * writing to a closed pipe halfway through its shutdown: it gets a SIGTERM of
 * its own first, and the tmux session goes once it has exited.
 *
 * Then wait until every process is really gone - SIGTERM if one hangs past
 * `graceSeconds`, SIGKILL as the last resort - and clear the status files left
 * under this tmux session's name: by a SIGKILL here, or by a process an
 * earlier container restart killed. With the tmux session gone, no running
 * process can own one.
 */
async function endProcess(S, id, { graceSeconds = 15 } = {}) {
  const ticks = graceSeconds * 4;
  const { out } = await sshSections((section) =>
    `P=$(tmux display -p -t rc-${id} '#{pane_pid}' 2>/dev/null); PIDS="$P"; FIRST=; ` +
    `case "$(cat /proc/"$P"/comm 2>/dev/null)" in sh|bash|dash|ash) ` +
    `for k in $(pgrep -P "$P"); do PIDS="$PIDS $k"; [ "$(cat /proc/"$k"/comm 2>/dev/null)" = tee ] || FIRST="$FIRST $k"; done;; esac; ` +
    `gone() { for p in $1; do kill -0 "$p" 2>/dev/null && ! grep -q '^State:[[:space:]]*Z' /proc/"$p"/status 2>/dev/null && return 1; done; return 0; }; ` +
    `wait_gone() { i=0; while ! gone "$1" && [ $i -lt $2 ]; do sleep 0.25; i=$((i+1)); done; gone "$1"; }; ` +
    section("RESULT") +
    `[ -n "$P" ] && echo running; ` +
    `[ -n "$FIRST" ] && kill -TERM $FIRST 2>/dev/null && wait_gone "$FIRST" ${ticks}; ` +
    `tmux kill-session -t rc-${id} 2>/dev/null; ` +
    `if ! wait_gone "$PIDS" ${ticks}; then kill -TERM $PIDS 2>/dev/null; echo terminated; ` +
    `wait_gone "$PIDS" 20 || { kill -KILL $PIDS 2>/dev/null; sleep 0.5; echo forced; }; fi; ` +
    `gone "$PIDS" && echo gone; tmux has-session -t rc-${id} 2>/dev/null && echo tmux; ` +
    `grep -l '"tmux": *"rc-${id}:' ${CLAUDE_DIR}/sessions/*.json 2>/dev/null | xargs -r rm -f; ` +
    section("DEBUG") + `grep -aE '\\[(remote-bridge|bridge:repl|bridge:work|bridge:shutdown|code-session)\\]' ${S}/${id}.debug 2>/dev/null | tail -n 200; true`,
    { timeoutMs: (2 * graceSeconds + 25) * 1000 }
  );
  const result = out.RESULT || "";
  return {
    wasRunning: /\brunning\b/.test(result),
    forced: /\b(?:terminated|forced)\b/.test(result),
    gone: /\bgone\b/.test(result) && !/\btmux\b/.test(result),
    debug: out.DEBUG || "",
  };
}

/** Wait (briefly) until a freshly launched session's bridge has reattached, so ending it archives it. */
const waitBridgeConnected = (S, id) =>
  sshExec(
    `i=0; while ! grep -qa 'transport connected' ${S}/${id}.debug 2>/dev/null && [ $i -lt 40 ]; ` +
    `do sleep 0.25; i=$((i+1)); done; true`,
    { timeoutMs: 30000 }
  );

/**
 * End a conversational session and have it archived at claude.ai/code.
 *
 * A running one is ended (endProcess) and its debug log read for the bridge's
 * own account of the archive. When that account is missing or a failure - the
 * session was already dead, killed outright by a container restart (no
 * teardown, so never archived); it was started by a version of this server
 * that gave no `--debug-file`; or the request failed - the conversation is
 * resumed and ended once more: a resume reattaches to the same claude.ai/code
 * session, unarchiving it on the way, and the clean exit that follows
 * archives it again. One round of that; whatever its log says then stands.
 * A session that never reached claude.ai/code (no URL, no bridge in its log)
 * has nothing to archive.
 *
 * Returns `{ archive, url, notes, neverConnected?, ended }`, where `ended`
 * says the process and tmux session are gone, and `archive` is the outcome
 * (null when there is none to report).
 */
async function closeConversation(S, id, state) {
  const notes = [];
  let url = state.url;
  let archive = null;
  let connected = Boolean(url);
  let ended = true;
  if (state.alive) {
    const done = await endProcess(S, id);
    archive = archiveOutcome(done.debug);
    connected ||= bridgeConnected(done.debug);
    ended = done.gone;
    if (done.forced) notes.push("its process did not exit on its own and had to be killed");
  } else if (state.meta?.archivedAt) {
    return { archive: { archived: true, status: "already archived when it was disconnected" }, url, notes, ended };
  }
  if (archive?.archived || !ended) return { archive, url, notes, ended };
  if (!connected) return { archive, url, notes, ended, neverConnected: true };

  notes.push(
    state.alive
      ? `the archive was not confirmed (${archive ? `archive=${archive.status}` : "no record of it"}), so the session was resumed and ended again`
      : "it was not running, so it was resumed and ended again to archive it"
  );
  const launched = await resumeConversation(S, id, state.meta);
  if (launched.error || launched.state !== "ready") {
    const why = launched.error || (launched.state === "untrusted" ? "its folder is not trusted"
      : launched.state === "dialog" ? "it stopped on a startup dialog"
      : launched.state === "exited" ? `it exited right after resuming${launched.log ? `: ${logTail(launched.log, 4)}` : ""}`
      : "it did not reconnect in time");
    notes.push(`resuming it failed: ${why}`);
    if (launched.state === "dialog" || launched.state === "starting") ended = (await endProcess(S, id)).gone;
    return { archive, url, notes, ended };
  }
  url = launched.url || url;
  await waitBridgeConnected(S, id);
  const done = await endProcess(S, id);
  if (done.forced) notes.push("after the resume, its process had to be killed");
  return { archive: archiveOutcome(done.debug) || archive, url, notes, ended: done.gone };
}

/**
 * End a legacy Remote Control server, launched by an older version of this
 * server: it keeps its environment and archives none of its sessions, so this
 * can only end it cleanly and say so.
 */
async function closeServer(S, id, state) {
  if (!state.alive) return { archive: null, url: state.url, notes: [], ended: true, notRunning: true };
  // Its sessions get up to 30s to finish before it shuts down.
  const done = await endProcess(S, id, { graceSeconds: 40 });
  const notes = done.forced ? ["its process did not exit on its own and had to be killed"] : [];
  return { archive: serverArchiveOutcome(done.debug), url: state.url, notes, ended: done.gone, server: true };
}

// --- Expiry ---

/**
 * What list_sessions does with the record of a session that is not running:
 *
 * - "keep": listed, resumable.
 * - "close": not active for SESSION_RETENTION_DAYS - closed for good, exactly
 *   like stop_session (resumed and ended, so claude.ai/code archives it), and
 *   only then forgotten (see expireSession).
 * - "forget": removed at once, as nothing at claude.ai/code is left to
 *   archive: it was archived when it was disconnected, or it never connected.
 * - "flag": it cannot be archived from here, so it stays listed as not
 *   archived, with its URL, until stop_session removes it: a legacy Remote
 *   Control server (which never archives its sessions), a record without
 *   metadata, a transcript that is gone (nothing to resume), or an earlier
 *   attempt that failed.
 *
 * A record marked `expiringSince` is closed whatever its transcript says: the
 * resume that closing it starts with writes to the transcript too.
 *
 * `searched` says the shell looked up the conversation id this record holds;
 * when it did not (an unreadable record), nothing is decided on it.
 */
function expiryAction({ meta, searched, lastActive, url, now, retentionMs }) {
  if (meta?.mode !== "session") return url ? "flag" : "forget";
  if (!searched) return "keep";
  // Closing it had started when this server restarted; its resume refreshed the transcript.
  if (meta.expiringSince) return "close";
  if (lastActive && now - lastActive <= retentionMs) return "keep";
  if (meta.archivedAt) return "forget";
  if (meta.archiveFailed) return "flag";
  if (!lastActive) return url ? "flag" : "forget";
  return "close";
}

/** Why a flagged record could not be archived from here. */
function flagReason(meta) {
  if (meta?.mode === "server") return "a legacy Remote Control server keeps its environment and archives none of its sessions";
  if (!meta) return "it has no metadata to resume it with";
  if (meta.archiveFailed?.reason) return meta.archiveFailed.reason;
  return "its transcript is gone, so it cannot be resumed to archive it";
}

/** Expired sessions being closed right now, so that overlapping list_sessions calls do not close one twice. */
const expiring = new Set();

/** Expired sessions closed for good since the last list_sessions, which reports (and clears) them. */
const expiredReports = [];

/**
 * Close an expired session for good, in the background of a list_sessions
 * call: a resume and a clean exit take a while, and the listing should not.
 * The record says `expiringSince` meanwhile, so that a session left running by
 * a restart of this server halfway through is closed by a later listing. On
 * success the record goes, and the next listing says so; otherwise it stays,
 * flagged `archiveFailed`, with the reason, and is listed as not archived.
 */
async function expireSession(S, id, state) {
  if (expiring.has(id)) return;
  expiring.add(id);
  try {
    const meta = { ...state.meta, expiringSince: state.meta.expiringSince || new Date().toISOString() };
    if (!state.meta.expiringSince) await saveMeta(S, id, meta);
    const closed = await closeConversation(S, id, { ...state, meta });
    if (closed.ended && closed.archive?.archived) {
      await sshExec(`rm -f ${recordFiles(S, id)}`);
      expiredReports.push({ id, line: archiveLine(closed) });
      console.log(`[expire] ${id}: closed for good, archived`);
      return;
    }
    const why = closed.archive ? `the bridge reported archive=${closed.archive.status}` : closed.notes.join("; ") || "there is no record of the archive";
    await flagRecord(S, id, meta, closed.ended ? why : `${why}; its process could not be confirmed gone`);
    console.log(`[expire] ${id}: NOT archived (${why})`);
  } catch (err) {
    await flagRecord(S, id, state.meta, `closing it failed: ${err.message}`).catch(() => {});
    console.error(`[expire] ${id}: ${err.message}`);
  } finally {
    expiring.delete(id);
  }
}

/** Mark a record as not archived, building on what is on disk now (a resume rewrites it). */
async function flagRecord(S, id, meta, reason) {
  const current = parseMeta((await sshExec(`cat ${S}/${id}.meta 2>/dev/null; true`)).stdout) || meta;
  const flagged = { ...current, archiveFailed: { at: new Date().toISOString(), reason } };
  delete flagged.expiringSince;
  await saveMeta(S, id, flagged);
}

/** One line on what claude.ai/code made of a session that was closed. */
function archiveLine(closed) {
  if (closed.notRunning) {
    return "A Remote Control server that is no longer running cannot be resumed to archive its sessions: " +
      "check https://claude.ai/code for any it left behind.";
  }
  if (closed.neverConnected) return "It never connected to claude.ai/code, so there was nothing to archive there.";
  if (closed.archive?.archived) {
    return /^\d/.test(closed.archive.status)
      ? `Archived at claude.ai/code (the Remote Control bridge reported archive=${closed.archive.status}).`
      : `Archived at claude.ai/code (${closed.archive.status}).`;
  }
  const why = closed.server && closed.archive?.status === "skipped"
    ? "a Remote Control server keeps its environment on shutdown, to be restarted, and archives none of its sessions"
    : closed.archive ? `the bridge reported archive=${closed.archive.status}` : "there is no record of the archive";
  return `NOT confirmed archived at claude.ai/code (${why}). Archive it by hand` +
    (closed.url ? `: ${closed.url}` : " in the session list at https://claude.ai/code") + ".";
}

/**
 * Poll a session until its current turn ends, it stops on a question or
 * dialog, it dies, or `timeoutMs` elapses. Timing out is a normal outcome,
 * not an error: the caller reports it and the user collects the answer later
 * with `get_reply`.
 *
 * The transcript is read in byte ranges (LINE_AWK), never from its start:
 * first `locate` finds where the anchored prompt is and where the reply's
 * window starts (a `since` that checks out, else the prompt), then each poll
 * reads only what it has not read, from the window's start to the end of the
 * file. When `since` is after the prompt, the range between them is read once
 * per call on the dev server in index form (only inputs, turn endings and a
 * count per run of tool calls come back), for where the turn's later turns
 * begin and its tool calls.
 *
 * "Idle, yet the turn has no ending" means the turn was cut short - typically
 * by the restart that a resume recovers from. The status file is read before
 * the transcript on every poll, yet Claude Code can flip to idle a moment
 * before the turn's last entry can be read, so this is believed only when two
 * polls see the same status change.
 *
 * The whole call, waiting and paging, ends by `budgetEnd` (MAX_CALL_MS after
 * the call began): no read starts after it, `locate` included, and each read has an SSH
 * timeout that ends it at most POLL_GRACE_MS after it (`pollTimeout`). A read
 * that times out ends the call with what the reads before it saw (`timedOut`).
 * What the budget leaves unread is the next call's: `readTo` below `fileEnd`.
 *
 * `mark` is <id>.pending (parsePending); its `launch` says it is the one
 * start_session wrote: the reply then answers the latest prompt, as it does
 * without a mark. `since` is parseSince's. `sent` is the digests of the
 * prompts this server sent (promptDigest), which are no blocks: with them the
 * call knows when the blocks it read fill a reply.
 *
 * Every result also carries what the reply is built from beyond its state:
 * the turn as read (`turn`), every entry read (`entries`, each with its
 * offset), where the window starts (`window`), the session's status in
 * list_sessions' words (`status`), the conversation (`sid`), how far the
 * transcript was read (`readTo`, out of `fileEnd` bytes), the last entry with
 * a timestamp read (`lastSeen`), whether the transcript was found (`found`),
 * whether a read back from the end stopped at its cap (`capped`), and the dev
 * server's clock at the last poll (`now`), which the turn's timestamps are
 * measured against.
 */
async function waitForReply(S, id, meta, { timeoutMs, sid, budgetEnd = Date.now() + MAX_CALL_MS, mark = null, since = null, url = null, sent = new Set() }) {
  const deadline = Math.min(Date.now() + timeoutMs, budgetEnd);
  const markIso = mark?.at || null;
  const launch = Boolean(mark?.launch);
  // What a call returns when its time runs out before a poll has read anything.
  const unread = (extra) => ({ state: "running", timedOut: true, turn: null, entries: [], window: null, sid, pane: "", status: null, markAt: markIso, now: Date.now(), ...extra });
  if (Date.now() >= budgetEnd) return unread();
  let view = null;
  let at;
  try {
    at = await locate(S, id, sid, { mark, since, budgetEnd });
  } catch (err) {
    if (!/timed out/i.test(err.message)) throw err;
    return unread();
  }
  let entries = at.index.map(compactEntry);
  let cursor = at.window;
  let skip = false;
  let fileEnd = at.size;
  let lastSeen = null;
  let durationsRead = at.durations;
  let endedSeen = null;
  let idleSeen = null;
  let lastChance = false;
  // Whether everything since the paste is in view: then "no prompt yet" means
  // just that, whatever the timestamps of what is in view. A mark with the
  // time alone (older versions) only has the latest prompt to start from.
  let fromPaste = Boolean(mark) && (mark.launch || (mark.offset ?? mark.lines) != null) && !at.anchorCapped;
  for (;;) {
    // No read starts past the call's budget, not even the first poll, one that would continue paging or one that follows a /clear.
    if (Date.now() >= budgetEnd) return view || unread({ entries, window: at.window });
    let out;
    try {
      ({ out } = await sshSections((section) =>
        section("ALIVE") + `tmux has-session -t rc-${id} 2>/dev/null && echo yes; ` +
        liveSections(id, section) +
        engineLines(S, id) +
        section("ENGINE") + `printf '%s\\n' "$E"; ` +
        section("PANE") + `tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; ` +
        `SID=${sid}; ` + transcriptLookup(S, id) + yieldSection(S, id, section) +
        section("NOW") + `date -u +%s%3N; ` +
        section("FOUND") + `[ -n "$TR" ] && echo yes; ` +
        section("MTIME") + `[ -n "$TR" ] && stat -c %Y "$TR" 2>/dev/null; true; ` +
        (durationsRead === null ? durationsSection(section) : "") +
        `SIZE=0; [ -n "$TR" ] && SIZE=$(stat -c %s "$TR" 2>/dev/null || echo 0); START=${cursor}; ` +
        `STOP=$SIZE; [ $((STOP - START)) -gt ${MAX_READ_BYTES} ] && STOP=$((START + ${MAX_READ_BYTES})); ` +
        section("FROM") + `echo "$START $STOP $SIZE"; ` +
        section("TR") + `[ -n "$TR" ] && [ "$STOP" -gt "$START" ] && ${awkRange("$START", "$STOP", { skip })}; true`,
        { timeoutMs: pollTimeout(budgetEnd) }
      ));
    } catch (err) {
      if (!/timed out/i.test(err.message)) throw err;
      return view ? { ...view, timedOut: true } : unread({ entries, window: at.window });
    }
    const alive = (out.ALIVE || "").includes("yes");
    const live = alive ? parseLive(out.PROC, out.LIVE) : null;
    const pane = stripAnsi(out.PANE || "");

    // A /clear switched the session to a new conversation, and a new file:
    // read from its start, and no position in the old one counts.
    if (live?.sessionId && live.sessionId !== sid) {
      sid = live.sessionId;
      cursor = 0;
      skip = false;
      durationsRead = null;
      entries = [];
      at = { ...at, window: 0, anchor: 0, exact: false, sinceTime: since?.iso || null, tools: [], agentCalls: [] };
      fromPaste = false;
      meta = { ...meta, sessionId: sid };
      // A few bytes with a short timeout that ends within POLL_GRACE_MS of the call's budget, none past it; a miss is harmless, as the next call records the new conversation too (followConversation).
      const saveMs = Math.min(POLL_GRACE_MS, budgetEnd + POLL_GRACE_MS - Date.now());
      if (saveMs > 0) {
        try {
          await saveMeta(S, id, meta, { timeoutMs: saveMs });
        } catch (err) {
          if (!/timed out/i.test(err.message)) throw err;
        }
      }
      const now = remoteNow(out.NOW);
      view = {
        state: "running", turn: null, entries: [], window: 0, sid, pane, live, now, markAt: markIso,
        status: liveStatusText(live, null, now, null),
      };
      continue;
    }

    const found = (out.FOUND || "").includes("yes");
    if (durationsRead === null && found) durationsRead = out.DURATIONS || "";
    const read = readPage(out.FROM, out.TR, { skip });
    if (read) {
      // Only what a turn is judged on is kept, and of that no tool input or
      // output: a long turn read in pages would otherwise hold all of them.
      for (const e of read.entries) if (e[TS] && e[OFF] < read.next) lastSeen = { offset: e[OFF], time: e[TS] };
      entries.push(...read.entries.filter((e) => e[OFF] < read.next && (isTurnDuration(e) || mainChain([e]).length)).map(compactEntry));
      cursor = read.next;
      skip = read.skip;
      fileEnd = read.size;
    }

    // Ending first: a session can finish its turn and exit in the same tick.
    const turn = turnAfter(entries, markIso, { fromPaste, latest: launch });
    const engine = parseEngine(out.ENGINE);
    // The last turn-closing entries of the transcript, with those of the pages read since:
    // the count of agents still running comes from the turn before the prompt.
    const closed = parseJsonl(durationsRead || "");
    const lastClosed = closed.filter(isTurnDuration).at(-1)?.timestamp || "";
    const durations = [...closed, ...entries.filter((e) => isTurnDuration(e) && e.timestamp > lastClosed)];
    const activity = mainActivity({ live, engine, starts: entries, durations, tail: entries, yielding: parseYield(out.YIELD), yieldTail: parseJsonl(out.YTAIL || "") });
    const now = remoteNow(out.NOW);
    const status = alive
      ? liveStatusText(live, live ? null : startupDialog(pane), now, activity)
      : stoppedStatus(meta, mtimeMs(out.MTIME), now, url);
    const done = (result) => ({
      ...result, pane, turn, activity, live, status, sid, entries, window: at.window, exact: at.exact, sinceTime: at.sinceTime,
      tools: at.tools, agentCalls: at.agentCalls, readTo: cursor, fileEnd, lastSeen, found, now, markAt: markIso, capped: at.anchorCapped,
    });
    const notesAfter = () => afterNotes(turn, activity, { since, exact: at.exact, sinceTime: at.sinceTime, partial: cursor < fileEnd });
    // A call that ends before the next page with an ending in view gives it:
    // its `since` passes the answer, which a later call takes as returned.
    view = turn.outcome ? done({ ...turn.outcome, after: notesAfter() }) : done({ state: "running" });
    // Nothing is judged until the read has caught up with the file: the turn's
    // ending, or later turns' text, may be on a page not read yet. A backlog too
    // long to read within a further READ_BUDGET_MS past the deadline, or past
    // the end of the call's own budget, is left unread. An ending in view with
    // the size limit's worth of blocks read ends the call too: the reply is
    // cut there, and its `since` is where the next call continues.
    if (
      read?.more && Date.now() < Math.min(deadline + READ_BUDGET_MS, budgetEnd) &&
      !(turn.outcome && buildProgress(view, { since, sent }).rest)
    ) continue;
    if (turn.outcome) return view;
    if (read?.more) return view;
    if (!alive) return done({ state: "exited" });
    if (live?.status === "waiting") return done({ state: "waiting", waitingFor: live.waitingFor });
    // Cut short: another turn opened after ours, or the main conversation is
    // no longer running one - by the status file when idle, by the debug log
    // when background agents keep the status busy. Both are only believed on
    // the second read of the same change: the CLI may log the turn's end, or
    // flip its status to idle, a moment before the last entry of the turn can
    // be read from the transcript.
    const engineEnded = engine && !engine.running && turn.startedAt && Date.parse(engine.at) > Date.parse(turn.startedAt);
    const idleEnded = isIdle(live) && turn.startedAt && live.statusUpdatedAt > Date.parse(turn.startedAt);
    if (
      turn.startedAt &&
      (turn.superseded ||
        (idleEnded && idleSeen === live.statusUpdatedAt) ||
        (engineEnded && endedSeen === engine.turn))
    ) {
      return done({ state: "ended", after: notesAfter() });
    }
    endedSeen = engineEnded ? engine.turn : null;
    idleSeen = idleEnded ? live.statusUpdatedAt : null;
    if (isIdle(live) && !markIso && turn.empty) return done({ state: "nothing" });
    const dialog = live ? null : startupDialog(pane);
    if (dialog) return done({ state: "dialog", dialog });
    if (!live && PERMISSION_RE.test(pane)) return done({ state: "awaiting_permission" });
    // A turn end seen only once is checked once more, even past the deadline
    // (`wait_seconds: 0` included), so a cut-short turn is not reported as
    // running for as long as background agents keep the status busy. Not past
    // the call's budget, though: that check ends the call.
    const late = Date.now() >= deadline;
    const confirming = endedSeen !== null || idleSeen !== null;
    if (late && (Date.now() >= budgetEnd || lastChance || !confirming)) return view;
    if (late) lastChance = true;
    // The poll that confirms a turn end comes after the full delay, whatever the
    // deadline says, or a few milliseconds would not be enough for the transcript.
    // Any other sleep ends at the deadline, where the next poll is the last one.
    // The call's budget limits them all.
    await sleep(Math.max(0, Math.min(lastChance ? 1500 : 3000, (confirming || lastChance ? budgetEnd : deadline) - Date.now())));
  }
}

/**
 * Each entry read keeps where its line starts in the file (OFF) and the
 * timestamp LINE_AWK saw (TS), which is what `since` holds and is checked
 * against.
 */
const OFF = Symbol("offset");
const TS = Symbol("time");
const offsetOf = (e) => e?.[OFF] ?? -1;

/** LINE_AWK's lines ("<offset> <time or -> <json>") as entries; a line that is not whole JSON is left out. */
function awkEntries(text = "") {
  const entries = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^(\d+) (\S+) (\{.*)$/);
    if (!m) continue;
    try {
      const entry = JSON.parse(m[3]);
      entry[OFF] = Number(m[1]);
      entry[TS] = m[2] === "-" ? "" : m[2];
      entries.push(entry);
    } catch { /* a line cut by the end of the range */ }
  }
  return entries;
}

/**
 * One page of transcript, as waitForReply's remote side sends it: "<start>
 * <stop> <size>" (where the page starts, where it ends, the size of the file,
 * in bytes), then LINE_AWK's output for that range. The next page starts
 * where this one ends, or, when its last line is not whole yet (still being
 * written, or cut by the end of the page), where that line starts. A line
 * longer than a whole page is skipped (`skip` on the next page). It never
 * moves back.
 */
function readPage(from, chunk = "", { skip = false } = {}) {
  const [start, stop, size] = (from || "").trim().split(" ").map(Number);
  if (![start, stop, size].every(Number.isInteger) || size < start) return null;
  const end = chunk.match(/^@END (\d+) (\d*)$/m);
  if (stop <= start || !end) return { entries: [], next: start, skip, size, more: start < size };
  const after = Number(end[1]);
  const lastStart = end[2] === "" ? start : Number(end[2]);
  let next = stop;
  let skipNext = false;
  if (after !== stop) {
    if (lastStart > start) next = lastStart;
    else if (stop - start >= MAX_READ_BYTES) skipNext = true;
    else { next = start; skipNext = skip; }
  }
  const entries = awkEntries(chunk).filter((e) => e[OFF] < next);
  return { entries, next, skip: skipNext, size, more: next < size };
}

/**
 * <since> as a client passes it back: "<time>@<offset>" when the entry whose
 * line starts at <offset> of the transcript, and everything before it, was
 * returned; "<time>@<offset>+<chars>" when only the first <chars> characters
 * of that entry's text were (one block longer than a whole reply). <time> is
 * that entry's timestamp: the position is only taken when the line at
 * <offset> still has it (else the transcript is not the one the position was
 * taken in, after a /clear say), and the time alone is used then, as for a
 * bare "<time>": what is later than it, read from the prompt on.
 *
 * A position can end in "!<answer offset>": the final answer (or command
 * output, or error) whose line starts at <answer offset> was returned too,
 * although the position is before it - the size limit cut the blocks before
 * it. A reply from such a position does not give that answer again while the
 * position checks out. Without the flag, the answer comes again.
 */
const SINCE_RE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z)(?:@(\d{1,15})(?:\+(\d{1,9}))?(?:!(\d{1,15}))?)?$/;

function parseSince(text) {
  const m = String(text ?? "").trim().match(SINCE_RE);
  if (!m || Number.isNaN(Date.parse(m[1]))) return null;
  // Compared as text with the transcript's timestamps, which have milliseconds.
  const iso = new Date(m[1]).toISOString();
  if (m[2] === undefined) return { time: m[1], iso };
  return {
    time: m[1], iso, offset: Number(m[2]), chars: m[3] === undefined ? 0 : Number(m[3]),
    ...(m[4] !== undefined && { answered: Number(m[4]) }),
  };
}

const formatSince = (p) =>
  p.offset === undefined ? p.time : `${p.time}@${p.offset}${p.chars ? `+${p.chars}` : ""}${p.answered !== undefined ? `!${p.answered}` : ""}`;

/**
 * The `since` of a reply that read nothing, with no `since` and no send mark
 * to fall back on: a time before any entry, which reads from the prompt the
 * reply answers, as no `since` does, so the next call loses nothing.
 */
const FROM_THE_PROMPT = "1970-01-01T00:00:00.000Z";

/**
 * Before the first poll: where to look for the prompt the reply answers (the
 * anchor) and where the reply's window starts, both as byte offsets. The
 * anchor is searched from the send mark's offset; for a mark of 1.5.1, from
 * the end of its line count, counted forward; and, for a session started with
 * a prompt (`launch`), without a mark or with a mark that has its time alone,
 * from the latest prompt of a human, read back from the end of the file
 * (latestPrompt). Nothing is searched by time: a transcript is not in time
 * order. The window starts at `since` when its line checks out (`exact`),
 * else at the anchor, and the blocks are then the ones later than the time of
 * `since` (`sinceTime`). When the window starts after the anchor, the range
 * between them is read in index form (LINE_AWK's `idx`): it is what says
 * where the anchor's turn ends and later turns begin before `since`, and how
 * each ended. A read that stopped short of the anchor could miss such a
 * start, and take a later turn's ending for the answer. What it sends back is
 * one record per input and one line per run of tool calls (`tools`), which is
 * also where the activity line counts the turn's calls before `since`. The
 * last turn-closing entries are read back from the end of the file.
 */
async function locate(S, id, sid, { mark, since, budgetEnd }) {
  // The line count of a 1.5.1 mark: this branch can go once no 1.5.1 marks remain.
  const anchor = mark?.offset != null && !mark.launch
    ? `A=${mark.offset}; `
    : mark?.lines != null ? `A=$(head -n ${mark.lines} "$TR" 2>/dev/null | wc -c); ` : latestPrompt();
  const window = since?.offset !== undefined
    ? `O=${since.offset}; if [ "$O" -le "$SIZE" ]; then ` +
      `if [ "$O" -eq 0 ]; then B=0a; else B=$(tail -c +$O "$TR" | head -c 1 | od -An -tx1 | tr -d ' \\n'); fi; ` +
      `[ "$B" = 0a ] && [ "$(tail -c +$((O + 1)) "$TR" | head -n 1 | ${AWK} '${TS_AWK} { print ts($0); exit }')" = "${since.time}" ] && W="$O exact"; fi; `
    : "";
  const { out } = await sshSections((section) =>
    `SID=${sid}; ` + transcriptLookup(S, id) +
    `SIZE=0; A=0; W=0; ` +
    `if [ -n "$TR" ]; then ${anchor}case "$A" in ''|*[!0-9\\ a-z]*) A=0 ;; esac; ` +
    `SIZE=$(stat -c %s "$TR" 2>/dev/null || echo 0); [ "\${A%% *}" -gt "$SIZE" ] && A=$SIZE; W=\${A%% *}; ${window}fi; ` +
    section("SIZE") + `echo "$SIZE"; ` +
    section("ANCHOR") + `echo "$A"; ` +
    section("WINDOW") + `echo "$W"; ` +
    section("INDEX") + `Ao=\${A%% *}; Wo=\${W%% *}; [ -n "$TR" ] && [ "\${Wo:-0}" -gt "\${Ao:-0}" ] && ${awkRange("$Ao", "$Wo", { idx: true })}; ` +
    durationsSection(section),
    { timeoutMs: pollTimeout(budgetEnd) }
  );
  const num = (text) => {
    const [n, flag] = (text || "").trim().split(/\s+/);
    return { n: /^\d+$/.test(n || "") ? Number(n) : 0, flag: flag || "" };
  };
  const size = num(out.SIZE).n;
  const a = num(out.ANCHOR);
  const w = num(out.WINDOW);
  const index = awkEntries(out.INDEX).filter((e) => isTurnDuration(e) || mainChain([e]).length);
  const tools = [...(out.INDEX || "").matchAll(/^@TOOLS (\d+) (\d+) (\d+)$/gm)]
    .map((m) => ({ offset: Number(m[1]), calls: Number(m[2]), agents: Number(m[3]) }));
  const agentCalls = [...(out.INDEX || "").matchAll(/^@AGENT (\d+) (\S+)$/gm)].map((m) => ({ offset: Number(m[1]), id: m[2] }));
  return {
    size, anchor: a.n, anchorCapped: a.flag === "capped", window: w.n,
    exact: w.flag === "exact", sinceTime: since && w.flag !== "exact" ? since.iso : null,
    index, tools, agentCalls, durations: out.DURATIONS ?? null,
  };
}

/**
 * The tools that launch an agent. It runs on after the call when its result
 * says so (asyncLaunch: the CLI's default, with no flag in the input) or the
 * input has `run_in_background`.
 */
const AGENT_TOOLS = new Set(["Agent", "Task"]);
// Models also pass the flag as the string "true", and the CLI takes it.
const inBackground = (input) => input?.run_in_background === true || input?.run_in_background === "true";
const asyncLaunch = (toolUseResult) => toolUseResult?.isAsync === true || toolUseResult?.status === "async_launched";

/**
 * What waitForReply keeps of an entry: each tool call cut down to its name
 * and whether it launched a background agent, each tool result to the call it
 * answers, each thinking block to its type. The entry's top-level `toolUseResult` (the tool's
 * output a second time, often the largest field of a line) goes too. Nothing
 * here reads them, and a long turn read in pages would otherwise hold every
 * file it wrote and every output it read. What the turn logic reads stays:
 * types, timestamps, origins, text, the tool_use blocks' name and flag, and
 * the id of each tool result, with whether it launched an agent in the
 * background (`async`, from `toolUseResult`).
 */
function compactEntry(e) {
  if (!e || typeof e !== "object") return e;
  const rest = { ...e };
  delete rest.toolUseResult;
  const content = e.message?.content;
  if (!Array.isArray(content)) return rest;
  // One toolUseResult per entry: it belongs to a block only when there is one.
  const single = content.filter((b) => b?.type === "tool_result").length === 1;
  const blocks = content.map((b) => {
    if (b?.type === "thinking" || b?.type === "redacted_thinking") return { type: b.type };
    if (b?.type === "tool_use") return { type: "tool_use", id: b.id, name: b.name, background: b.background ?? inBackground(b.input) };
    return b?.type === "tool_result" ? { type: "tool_result", tool_use_id: b.tool_use_id, async: b.async ?? (single && asyncLaunch(e.toolUseResult)) } : b;
  });
  // The rest spread keeps OFF and TS: it copies an object's own symbol keys too.
  return { ...rest, message: { ...e.message, content: blocks } };
}

/** Last `n` non-empty lines of a rendered pane — the "what is it doing" hint. */
function paneTail(pane, n = 8) {
  const lines = pane.split("\n").map((l) => l.replace(/\s+$/, "")).filter(Boolean);
  return lines.slice(-n).join("\n");
}

function clip(text) {
  if (text.length <= MAX_REPLY_CHARS) return text;
  const kept = cutText(text, MAX_REPLY_CHARS);
  return `${kept}\n\n… (cut at ${MAX_REPLY_CHARS} characters: ${text.length - kept.length} more ` +
    `characters are not shown here; the full text is in the session at claude.ai/code)`;
}

/**
 * Said after the answer: background work still running in the session, and
 * the turns opened after ours that have entries after `since` (as
 * selectBlocks takes it: `exact`, `sinceTime`; all of them without one), by
 * who opened them. Those turns are never the answer, but they are what the
 * session did next. Their text, endings included, comes as blocks (see
 * progressItems): a note only counts them and names their mark. With
 * `partial` (the read stopped before the end of the transcript) the counts are
 * a minimum: later turns may be in the part not read.
 */
function afterNotes(turn, activity, { since = null, exact = false, sinceTime = null, partial = false } = {}) {
  const notes = [];
  if (activity?.state === "background") {
    const what = agentsText(activity.agents);
    notes.push(
      `${what[0].toUpperCase()}${what.slice(1)} still running in this session. Each one that finishes ` +
      `opens a new turn there with its result, which is not part of this answer.`
    );
  } else if (activity?.yielding) {
    notes.push("The main conversation is now waiting on its background work; a new prompt ends the wait, and is normally answered in that turn.");
  } else if (activity?.state === "turn" && activity.notification) {
    notes.push("A turn opened by a background agent's notification is running in this session now.");
  }
  const pos = { exact: exact && since?.offset !== undefined, sinceTime };
  const inView = (turn.later || []).filter((t) => t.entries.some((e) => afterSince(offsetOf(e), e.timestamp || "", since, pos)));
  const after = inView.filter((t) => !t.human);
  if (after.length) {
    const peers = after.filter((t) => t.peer).length;
    const by = peers === after.length
      ? "messages from other agents"
      : peers ? "background-agent notifications or messages from other agents" : "background-agent notifications";
    const marks = [peers < after.length && `"(${LATER_MARK.notification})"`, peers && `"(${LATER_MARK.peer})"`].filter(Boolean).join(" or ");
    const count = partial ? `at least ${plural(after.length, "turn")}` : after.length === 1 ? "a turn" : `${after.length} turns`;
    notes.push(
      `Since this answer, ${count} opened by ${by} ran; ` +
      `${after.length === 1 ? "its" : "their"} text, ending included, comes as blocks marked ${marks}.`
    );
  }
  const prompts = inView.filter((t) => t.human);
  if (prompts.length) {
    const count = partial
      ? `At least ${plural(prompts.length, "later prompt")}`
      : prompts.length === 1 ? "A later prompt" : `${prompts.length} later prompts`;
    notes.push(
      `${count} ran after this one; ` +
      `${prompts.length === 1 ? "it comes" : "each comes"} as a block marked "(${OTHER_PROMPT})" when it did not come from this server, ` +
      `and the text of ${prompts.length === 1 ? "its turn" : "their turns"} as blocks marked "(${LATER_MARK.prompt})".`
    );
  }
  return notes;
}

// --- What the main conversation wrote while it worked ---

/** How a block is marked by the turn it is in: none for the prompt's own turn. */
const LATER_MARK = { notification: "notification turn", peer: "message from another agent", prompt: "later prompt", before: "before the prompt" };
const OTHER_PROMPT = "prompt from claude.ai/code or the terminal";
const PROMPT_LINE_CHARS = 120;

/** A prompt as one short line: its text with no line breaks, a command with its plugin, cut at PROMPT_LINE_CHARS. */
function promptLine(e) {
  const t = promptKey(promptText(e), (command) => command);
  return t.length > PROMPT_LINE_CHARS ? `${cutText(t, PROMPT_LINE_CHARS - 1)}…` : t;
}

/** The states whose last entry is the turn's own part of the reply: its final answer, a command's output, or an API error. */
const ANSWER_STATES = new Set(["done", "command", "error"]);
const answerEntry = (turn) => (ANSWER_STATES.has(turn?.outcome?.state) ? turn.entries.at(-1) : null);

/**
 * The blocks of a reply, in transcript order, from the window's start: the
 * text of each of the main conversation's assistant entries, and each prompt
 * that this server did not send (`sent`: promptDigest of each), as one line.
 * A block is marked by the turn it is in (LATER_MARK); one in the prompt's
 * own turn has no mark. Tool calls, tool results, thinking and sub-agents'
 * entries are never blocks, nor is the turn's final answer, which the reply
 * gives on its own. Without a `since` that checks out (none, a time alone, or
 * a position whose line no longer holds its entry), nothing before the
 * prompt's own entry is a block: the text a notification turn wrote between
 * the paste and the prompt it took in belongs to the turn before it.
 *
 * A block's position is where its entry's line starts in the transcript
 * (`offset`): the CLI writes each content block as an entry of its own, so an
 * entry's text blocks, should it have several, are one block here. `since`
 * is such a position (see selectBlocks).
 */
function progressItems(result, sent = new Set(), { since = null } = {}) {
  const turn = result?.turn;
  if (!turn) return [];
  const exactSince = result.exact && since?.offset !== undefined;
  // Before the prompt is taken in, everything after the paste belongs to the turn before it.
  if (!exactSince && !turn.entries?.length) return [];
  const from = exactSince ? -1 : offsetOf(turn.entries[0]);
  const mark = new Map();
  for (const e of turn.entries || []) mark.set(e, null);
  for (const t of turn.later || []) {
    for (const e of t.entries) mark.set(e, t.human ? LATER_MARK.prompt : t.peer ? LATER_MARK.peer : LATER_MARK.notification);
  }
  const answer = answerEntry(turn);
  const items = [];
  for (const e of result.entries || []) {
    const offset = offsetOf(e);
    if ((result.window > 0 && offset < result.window) || offset < from) continue;
    const base = { offset, at: e.timestamp || "", time: e[TS] || e.timestamp || "" };
    if (isPromptInput(e) && isHuman(e)) {
      if (!sent.has(promptDigest(promptText(e)))) items.push({ ...base, origin: OTHER_PROMPT, text: promptLine(e) });
      continue;
    }
    if (e.type !== "assistant" || e.isSidechain || e.isApiErrorMessage || e === answer) continue;
    const c = e.message?.content;
    const texts = typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text) : [];
    const text = texts.map((t) => t.trim()).filter(Boolean).join("\n\n");
    if (text) items.push({ ...base, origin: mark.has(e) ? mark.get(e) : LATER_MARK.before, text });
  }
  return items;
}

/**
 * The most one reply carries of blocks, counted as they are rendered in the
 * reply: each with its time stamp, marks and separator (see renderShown). The
 * reply's other parts (status and activity lines, notes after the answer, the
 * final answer itself, the pane, the `since` line) come on top.
 */
const MAX_PROGRESS_CHARS = 8000;

/** What starts a block's line in the reply: "[13:00:13] (notification turn, continued) ". */
function itemHead(i, continued) {
  const tags = [i.origin, continued ? "continued" : null].filter(Boolean);
  return `[${(i.at || "").slice(11, 19)}]${tags.length ? ` (${tags.join(", ")})` : ""} `;
}

/** The blocks as the reply shows them, each after a blank line. */
function renderShown(shown) {
  return shown.map((i) => `\n\n${itemHead(i, i.continued)}${i.cut ? `${i.body}…` : i.body}`).join("");
}

/**
 * Where block `i` starts for a reply after `since`: 0 for a block wholly
 * after it, the characters already returned for the block it was cut in, or
 * null for a block at or before it. With a `since` that did not check out
 * (`exact` false), the time alone decides: blocks later than it.
 */
function blockStart(i, since, { exact = false, sinceTime = null } = {}) {
  if (!exact) return !sinceTime || i.at > sinceTime ? 0 : null;
  if (i.offset > since.offset) return 0;
  return i.offset === since.offset && since.chars > 0 && since.chars < i.text.length ? since.chars : null;
}

/** Whether entry offset `offset` is at or before `since` (a position that checked out, or a time). */
const atOrBefore = (offset, time, since, { exact = false, sinceTime = null } = {}) =>
  exact ? offset <= since.offset : Boolean(sinceTime) && time <= sinceTime;

/** Whether an entry has text after `since`: past it, or the one it cut a block in. */
const afterSince = (offset, time, since, opts = {}) =>
  !atOrBefore(offset, time, since, opts) || (Boolean(opts.exact) && offset === since.offset && since.chars > 0);

/**
 * The blocks after `since`, oldest first, as many as fit in `budget`
 * characters of rendered text (renderShown). The first one is always given,
 * cut when it is longer than the whole budget. `rest` is what is left: blocks
 * and the characters of their text. `last` is the position of the last block
 * given, which the next `since` points at when the budget cut the blocks.
 */
function selectBlocks(items, { since = null, exact = false, sinceTime = null, budget = MAX_PROGRESS_CHARS } = {}) {
  const fresh = items.map((i) => ({ i, start: blockStart(i, since, { exact, sinceTime }) })).filter((x) => x.start !== null);
  const shown = [];
  let used = 0;
  let last = null;
  let index = 0;
  for (; index < fresh.length; index++) {
    const { i, start } = fresh[index];
    const body = i.text.slice(start);
    const overhead = 2 + itemHead(i, start > 0).length;
    if (used + overhead + body.length <= budget) {
      shown.push({ ...i, body, continued: start > 0 });
      used += overhead + body.length;
      last = { offset: i.offset, time: i.time, chars: 0 };
      continue;
    }
    if (!shown.length) {
      // Room for the "…" that marks the cut as well.
      const part = cutText(body, Math.max(1, budget - overhead - 1));
      shown.push({ ...i, body: part, continued: start > 0, cut: true });
      last = { offset: i.offset, time: i.time, chars: start + part.length };
    }
    break;
  }
  const left = fresh.slice(index);
  if (!left.length) return { shown, last, rest: null };
  const chars = left.reduce((n, x) => n + x.i.text.length - x.start, 0) - (shown.at(-1)?.cut ? shown.at(-1).body.length : 0);
  return { shown, last, rest: { blocks: left.length, chars } };
}

/** "45s", "4m 12s", "1h 3m". */
function duration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const STILL_RUNNING = new Set(["running", "waiting", "awaiting_permission", "dialog"]);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * One line on the prompt's turn: how long it has run (or ran), how many tool
 * calls the main conversation made in it, and its background agents - while
 * it runs, the ones it launched and the count the CLI recorded when the turn
 * before it ended (from the whole transcript; some may have finished since);
 * once it ended, those running now, when the status says so. Null before the
 * turn has started. The calls before the window are counted by locate's
 * index (`tools`: one run per stretch between two inputs, within the turn's
 * bytes), those in it from its entries. An agent call counts as launched in
 * the background by its tool result's marker, else by `run_in_background`
 * (see AGENT_TOOLS); one before the window with neither and no result there
 * (`agentCalls`) by a result in the window.
 */
function activityLine(result, now = Date.now()) {
  const turn = result.turn;
  if (!turn?.startedAt) return null;
  const window = result.window > 0 ? result.window : 0;
  const blocks = turn.entries
    .filter((e) => e.type === "assistant" && Array.isArray(e.message?.content) && (!window || offsetOf(e) >= window))
    .flatMap((e) => e.message.content.filter((b) => b?.type === "tool_use"));
  const from = offsetOf(turn.entries[0]);
  const to = turn.later?.length ? offsetOf(turn.later[0].entries[0]) : Infinity;
  const runs = (result.tools || []).filter((r) => r.offset >= from && r.offset < to);
  const calls = blocks.length + runs.reduce((n, r) => n + r.calls, 0);
  // Every tool result read that says its agent call launched in the background, by the id of the call.
  const launchedIds = new Set((result.entries || turn.entries)
    .flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []))
    .filter((b) => b?.type === "tool_result" && b.async && b.tool_use_id).map((b) => b.tool_use_id));
  // A turn another input superseded is over, whatever state the session is in now.
  const running = !turn.outcome && !turn.superseded && STILL_RUNNING.has(result.state);
  const last = turn.entries.at(-1)?.timestamp;
  const took = duration((running ? now : Date.parse(last)) - Date.parse(turn.startedAt));
  const parts = [running ? `turn running for ${took}` : `turn ran for ${took}`, plural(calls, "tool call")];
  const activity = result.activity;
  if (running) {
    const launched = blocks.filter((b) => AGENT_TOOLS.has(b.name) && (launchedIds.has(b.id) || (b.background ?? inBackground(b.input)))).length +
      runs.reduce((n, r) => n + r.agents, 0) +
      (result.agentCalls || []).filter((c) => c.offset >= from && c.offset < to && launchedIds.has(c.id)).length;
    const before = activity?.agents || 0;
    parts.push(
      `background agents: ${launched} launched in this turn` + (before ? `, ${before} running when the turn before it ended` : "")
    );
  } else if (isIdle(result.live)) {
    parts.push("no background agents running");
  } else if (activity?.state === "background") {
    parts.push(`${agentsText(activity.agents)} running`);
  }
  return `Activity: ${parts.join(" · ")}`;
}

/**
 * What a reply adds to the turn's outcome: the activity line, the blocks after
 * `since` (from the prompt without one), whether the turn's own part (final
 * answer, command output or error; answerEntry) is given or was returned
 * before (`answer`: "shown" when it is after `since`, whatever the size limit
 * cut; "returned" when `since` is before it but says it was returned, with
 * its "!<offset>" flag; else "before"), where it splits the blocks (`split`),
 * and the `since` the reply ends with. That one is the position of the last
 * block given when the size limit cut the blocks, flagged when the answer was
 * given or returned after it; else the last entry read (blocks or not: a
 * later call does not read again what this one read); else the `since` that
 * was passed; else, before anything was read, the time of the send mark, or
 * FROM_THE_PROMPT without one.
 */
function buildProgress(result, { since = null, sent = new Set(), now = result.now ?? Date.now() } = {}) {
  const opts = { exact: Boolean(result.exact && since?.offset !== undefined), sinceTime: result.sinceTime ?? null };
  const sel = selectBlocks(progressItems(result, sent, { since }), { since, ...opts });
  const answer = ANSWER_STATES.has(result.state) ? answerEntry(result.turn) : null;
  const split = answer ? offsetOf(answer) : null;
  const answerState = !answer
    ? null
    : atOrBefore(split, answer.timestamp || "", since, opts) ? "before" : opts.exact && since.answered === split ? "returned" : "shown";
  const seen = result.lastSeen;
  // A `since` inside an entry is passed once that entry was read again whole.
  // One that did not check out is passed by whatever was read: the read began at the prompt.
  const seenPast = Boolean(seen) && (!opts.exact || seen.offset > since.offset || (seen.offset === since.offset && since.chars > 0));
  let next;
  if (sel.rest) next = sel.last;
  else if (seenPast) next = { time: seen.time, offset: seen.offset, chars: 0 };
  else if (since) next = since;
  else next = { time: result.markAt || FROM_THE_PROMPT };
  if (answerState && answerState !== "before" && next.offset !== undefined && next.offset < split) next = { ...next, answered: split };
  return {
    activity: result.turn ? activityLine(result, now) : null,
    shown: sel.shown,
    rest: sel.rest && { ...sel.rest, beforeAnswer: split !== null && sel.last.offset < split },
    answer: answerState,
    split,
    fromSince: Boolean(since),
    // Cut at the size limit, the reply's `since` is where the next call reads from, whatever was left unread.
    unread: !sel.rest && Number.isInteger(result.readTo) && Number.isInteger(result.fileEnd) && result.readTo < result.fileEnd
      ? { read: result.readTo - (result.window ?? 0), total: result.fileEnd - (result.window ?? 0) }
      : null,
    capped: Boolean(result.capped),
    timedOut: Boolean(result.timedOut),
    since: formatSince(next),
  };
}

/** A run of blocks under its heading, or null when there are none. */
const blockList = (list, where) =>
  list.length ? `Text from the main conversation ${where} (${plural(list.length, "block")}, times in UTC):${renderShown(list)}` : null;

/** What a reply says it left out: blocks over the size limit, transcript the call's time did not reach, text before the read-back cap. */
function progressNotices(progress) {
  const out = [];
  if (progress.rest) {
    const { blocks, chars, beforeAnswer } = progress.rest;
    out.push(
      `(Cut at the size limit of ${MAX_PROGRESS_CHARS} characters per reply: ${plural(blocks, "more block")}, ` +
      `${chars} characters of text, ${blocks === 1 ? "is" : "are"} not returned yet. Call get_reply again with \`since\` from the last line of this reply` +
      (beforeAnswer ? ": it gives the rest, and not the final answer again.)" : ".)")
    );
  }
  if (progress.unread) {
    out.push(
      `(This call's time ran out after reading ${progress.unread.read} of the ${progress.unread.total} bytes of transcript after the start of ` +
      `this reply, so later text is not part of it yet. Call get_reply again with \`since\` from the last line of this reply: it reads on from there.)`
    );
  }
  if (progress.capped) {
    out.push(
      `(The point this reply starts from is more than ${LOCAL_SCAN_BYTES / 1048576} MiB back in the transcript, further than a read goes back, ` +
      `so it starts later: earlier text is left out of it, and is at claude.ai/code.)`
    );
  }
  if (progress.timedOut) {
    out.push(
      "(This call's time ran out before its read of the session was done, so this reply holds only what was read before. " +
      "Call get_reply again with `since` from the last line of this reply.)"
    );
  }
  return out;
}

/**
 * The reply of send_prompt / get_reply, from waitForReply's `result` and
 * buildProgress's `progress`. It opens on the session's status, in
 * list_sessions' words, gives the activity line and the blocks, and ends on
 * one line, `since: <position>`, for the next call. The turn's own part
 * (final answer, command output, error) comes after the blocks before it and
 * before those of the turns after it.
 */
function formatOutcome(id, result, { url, waitedSeconds, notes = [], progress = buildProgress(result) }) {
  const trailer = (result.after || []).map((n) => `\n\n(${n})`).join("");
  const slot = ANSWER_STATES.has(result.state) && progress.split !== null;
  const split = slot ? progress.split : Infinity;
  // The answer comes after the blocks before it: when the size limit cut those, a line says so before the answer too.
  const cutBefore = slot && progress.rest?.beforeAnswer
    ? `(The size limit cut the blocks before the final answer: ${plural(progress.rest.blocks, "more block")} ` +
      `${progress.rest.blocks === 1 ? "is" : "are"} not returned yet. To get ${progress.rest.blocks === 1 ? "it" : "them"}, call get_reply again with \`since\` from the last line of this reply.)`
    : null;
  const head = [progress.activity, blockList(progress.shown.filter((i) => i.offset < split), progress.fromSince ? "after `since`" : "since the prompt"), cutBefore];
  const tail = [blockList(progress.shown.filter((i) => i.offset > split), "after the final answer"), ...progressNotices(progress)];
  const lead =
    statusLead(id, result.status) +
    notes.map((n) => `(${n})\n\n`).join("") +
    (slot ? head : [...head, ...tail]).filter(Boolean).map((p) => `${p}\n\n`).join("");
  const after = slot ? tail.filter(Boolean).map((p) => `\n\n${p}`).join("") + trailer : trailer;
  const pane = `\n\nPane:\n${paneTail(result.pane || "")}`;
  const link = url ? `\n${url}` : "";
  const end = (reply) => ({ ...reply, content: [{ type: "text", text: `${reply.content[0].text}\n\nsince: ${progress.since}` }] });
  const next = "Call `get_reply` again with `since` from the last line of this reply";
  const before = progress.answer === "before" || progress.answer === "returned";
  const why = progress.answer === "returned" ? "an earlier reply gave it, as `since` records" : "it is not after `since`";
  // "Nothing new" is only said when the read reached the end of the transcript.
  const nothingNew = !progress.shown.length && !progress.rest && !progress.unread && !progress.timedOut;
  switch (result.state) {
    case "done":
    case "command":
      return end(ok(lead + (before
        ? `The turn in session "${id}" ended, and its final answer was returned before: ${why}.`
        : result.state === "done"
          ? `Reply from session "${id}":\n\n${clip(result.reply)}`
          : `Session "${id}" ran ${result.command || "the command"}` + (result.output ? `:\n\n${clip(result.output)}` : ` (no output).`)
      ) + after));
    case "interrupted":
      return end(ok(`${lead}The turn in session "${id}" was interrupted before it finished, so there is no answer to collect.${after}`));
    case "error":
      return before
        ? end(ok(`${lead}The turn in session "${id}" ended with an error that was returned before: ${why}, so nothing about it is new.${after}`))
        : end(fail(`${lead}The turn in session "${id}" ended with an error: ${result.text}${after}`));
    case "ended":
      return end(ok(
        `${lead}The turn in session "${id}" ended without a final answer - it was cut short: interrupted ` +
        `(an Esc before it said anything, or a newer prompt), or stopped mid-turn (a server restart, say). ` +
        `Send a new prompt to carry on.${trailer}`
      ));
    case "nothing":
      return end(ok(`${lead}Session "${id}" is idle and has no turn to report yet.`));
    case "waiting":
      return end(ok(
        `${lead}Session "${id}" is waiting for input (${result.waitingFor || "dialog open"}): a question, a ` +
        `tool-approval prompt or a dialog is open, and it cannot be answered from here. Answer it at ` +
        `claude.ai/code, or dismiss it with \`interrupt_session\` - a new \`send_prompt\` dismisses it too.` +
        link + pane
      ));
    case "awaiting_permission":
      return end(ok(
        `${lead}Session "${id}" is waiting for a tool-approval answer, so the turn cannot finish ` +
        `until someone responds. Open it and approve (or start sessions with ` +
        `\`bypass_permissions\` if they should run unattended).` + link + pane
      ));
    case "dialog":
      return end(fail(`${lead}${dialogMessage(id, result.dialog, { pane: result.pane })}`));
    case "exited":
      return end(fail(`${lead}Session "${id}" is no longer running and produced no final answer.${pane}`));
    default:
      return end(ok(
        `${lead}Session "${id}" is still working after ${waitedSeconds}s. ` +
        (nothingNew && result.turn?.startedAt
          ? `The main conversation wrote no text ${progress.fromSince ? "after `since`" : "since the prompt"}. `
          : "") +
        `${next} to read on, and to collect the answer when it is done.` + pane
      ));
  }
}

/** "3m", "5h", "2d" - how long ago an epoch-ms instant was. */
function ago(ms, now = Date.now()) {
  // Whole units, rounded down, so "6h" always means at least six hours: the
  // monitoring routine compares these against thresholds.
  const s = Math.max(0, Math.floor((now - ms) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 90 * 60) return `${Math.floor(s / 60)}m`;
  if (s < 36 * 3600) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/**
 * How list_sessions describes a running conversational session. One that is
 * idle or waiting says since when - the time its status last changed, which
 * is when its turn ended or its question opened - in the same "(last active
 * … ago)" form as a session that is not running, so a single pattern reads
 * how long any session has been sitting there.
 */
function liveStatusText(live, dialog, now = Date.now(), activity = null) {
  if (dialog === "trust") return "stuck on the folder trust dialog, not connected to claude.ai/code";
  if (dialog) return "stuck on a startup dialog, not connected to claude.ai/code";
  if (!live) return "running";
  const since = live.statusUpdatedAt ? ` (last active ${ago(live.statusUpdatedAt, now)} ago)` : "";
  // Still "working…", so whatever treats working sessions as busy keeps doing
  // so - which they are - while saying that a prompt goes straight in.
  if (live.status === "busy" && activity?.state === "background") {
    return `working in the background: ${agentsText(activity.agents)} running, main conversation idle and accepting prompts`;
  }
  // The count the last turn closed on predates the agents this turn started.
  if (live.status === "busy" && activity?.yielding) {
    return `working in the background: ${agentsText(0)} running, main conversation waiting on them and accepting prompts`;
  }
  if (live.status === "busy") return "working";
  if (live.status === "waiting") return `waiting for input (${live.waitingFor || "dialog open"})${since}`;
  if (live.status === "shell") return `idle, background shell running${since}`;
  if (live.status === "idle") return `idle${since}`;
  return live.status || "running";
}

const SERVER_INSTRUCTIONS = `
This MCP launches and manages Claude Code Remote Control sessions on a remote
development server over SSH. Use it when the user asks to "open / start / launch
a remote (control) session", "spin up Claude on the dev server", "list my remote
sessions", "close / disconnect session X", or anything equivalent — including ambiguous asks
like "open Claude on <project>" once it is clear they mean the remote server,
not their local machine.

Usage guidance:
- Before calling \`start_session\`, prefer running \`list_projects\` to discover
  valid \`path\` values rather than guessing. The \`path\` is relative to the
  server's projects base directory.
- Call \`list_sessions\` first if the user might already have a session for the
  same project - reuse it instead of creating a duplicate. It also lists
  conversational sessions that are no longer running (disconnected, or the dev
  server restarted); those can be picked up again as they are.
- \`bypass_permissions\` appends \`--dangerously-skip-permissions\`. Only set it
  when the user has explicitly asked to skip permission prompts (e.g. "no
  approvals", "yolo mode", "bypass permissions"). Never enable it on your own
  initiative.
- Without a \`prompt\`, \`start_session\` opens an empty session: that is the
  answer to "open me an RC session on X" - the user goes and uses it at
  claude.ai/code, or drives it from here with \`send_prompt\`.
- \`prompt\` makes the session start working immediately on that instruction —
  use it whenever the user says what the session should *do* ("open a session
  on X and run the tests", "start one on Y and run /security-review"), not just
  where to open it. Slash commands are valid prompts. The session stays open
  after the task, so the user can take over from claude.ai/code.
- \`interactive\` and \`worktree\` are deprecated and ignored; leave them out.
- After \`start_session\` returns a URL, surface it to the user — that is the
  link they open to drive the session from claude.ai/code.
- \`send_prompt\` continues an existing conversation and returns the session's
  final answer; \`get_reply\` collects an answer that was not ready in time, or
  the answer to the \`prompt\` a session was started with. Prefer them over
  starting a second session on the same project — they keep the context and the
  user can still watch at claude.ai/code. Every session \`start_session\` opens
  works with them; only a legacy Remote Control server, from an older version
  of this server, does not (\`list_sessions\` marks it).
- A session that is not running is resumed automatically by \`send_prompt\` and
  \`get_reply\`, with its full conversation; \`resume_session\` does only that.
  Resuming a disconnected session unarchives it at claude.ai/code.
- \`send_prompt\` on a session whose main conversation is still running a turn
  the user started interrupts that turn first (like pressing Esc), then sends -
  one turn at a time. Background agents (sub-agents, teammates, workflows) do
  not count: while only they run, the main conversation takes the prompt
  straight away and they keep running, and a turn one of their notifications
  opened gets no Esc either: the prompt is answered in that turn or in one of
  its own right after. Nor does a turn in which the main conversation waits on
  them (Claude Code's Yield tool): the prompt ends the wait and is normally
  answered in that turn (a slash command still gets the Esc). \`list_sessions\` shows such a session as "working in the
  background: … main conversation idle and accepting prompts" (or "… waiting
  on them and accepting prompts"). \`get_reply\` returns the answer to the prompt that was
  sent, and notes the background agents still running and how many turns their
  notifications opened afterwards ("at least" that many, when the reply was
  cut before the end of the transcript). The text of those turns comes as blocks.
- Each \`send_prompt\` and \`get_reply\` reply starts with the session status, in
  the same words as \`list_sessions\`. Then it gives one activity line and the
  text blocks that the main conversation wrote, each block with its time. These
  blocks come also while the turn runs. Read them and tell the user about
  them: a session can ask the user a question in them, in any words, and
  continue to work. The server does not search the text for any marker: it
  gives all of it. A prompt that did not come from this server (for example,
  one that the user typed at claude.ai/code) is one short block. The prompts
  that you sent are not in the reply. Tool calls, tool results and the text of
  sub-agents are never in the reply.
- The last line of each reply is \`since: <position>\`. Keep it, and give it as
  \`since\` in the next \`get_reply\` for that session: the reply then gives only
  the blocks after it. The same \`since\` always gives the same blocks, so a
  repeat call loses nothing and repeats nothing. Without \`since\`, \`get_reply\`
  gives the blocks since the prompt that the reply answers: the prompt of the
  last \`send_prompt\`. If no \`send_prompt\` was sent, it is the latest prompt
  (the prompt that the session started with, or a later prompt from
  claude.ai/code). Text that a running turn wrote between the send and the
  moment that it took the prompt in is not in that reply. After the turn ends, the reply always gives the final
  answer if the final answer is after \`since\`. If it is not after \`since\`, the
  reply says that the answer was returned before. A turn that ended with an
  API error is an error reply only if the error is after \`since\`.
- One reply gives at most 8000 characters of blocks, counted as the reply
  shows them (time stamps and marks included), oldest first. The status line,
  the activity line, the notes after the answer and the final answer (cut at
  24000 characters) come in addition. The final answer comes before the
  blocks of the turns after it. The final answer comes also when the limit
  cut the blocks before it: then a line before the final answer tells you,
  and the next \`get_reply\` with the new \`since\` gives the remaining blocks.
  That \`since\` ends with \`!\` and a number, which records that the reply
  gave the final answer, so the next reply does not give it again. Always
  give the \`since\` value exactly as the reply shows it. When the reply says
  that more blocks are left, or that the time ran out, call \`get_reply\` again
  with the new \`since\` and \`wait_seconds: 0\`.
  A session that was started with a \`prompt\` and then got a later prompt at
  claude.ai/code, with no \`send_prompt\` in between, gives the answer to that
  latest prompt.
- To watch a working session for a question, call \`get_reply\` with
  \`wait_seconds: 0\` and the last \`since\` again and again. A call with a
  larger \`wait_seconds\` waits that long, and does not return early when new
  text appears. One \`send_prompt\` or \`get_reply\` call takes at most 155
  seconds: 150 seconds for a resume, the wait and the reading of the
  transcript together, and up to 5 seconds more for the last read. Only a
  resume or an Esc that takes more than 150 seconds itself makes a call
  longer. claude.ai cuts a tool call that takes longer than about 170 seconds.
- To stop without sending anything, use \`interrupt_session\`: it stops the
  main conversation's turn and its background agents (and the shells they
  started), and leaves the main conversation's background shells running.
  Pass \`keep_background_agents: true\` when the user wants only the current
  turn stopped. Stopping the agents also empties the session's queue of
  pending prompts and turns off Artifact comment auto-replies for the rest of
  that session (Claude Code's own stop shortcut does that); say so if it
  matters to the user.
- A question, tool-approval prompt or dialog open in a session blocks its turn,
  and \`send_prompt\` / \`get_reply\` will report it instead of an answer. Say so
  rather than retrying: it is answered at claude.ai/code, or dismissed with
  \`interrupt_session\`.
- Ending a session. "Close / end / terminate / archive / get rid of" a session
  means \`stop_session\`: it ends the process, archives the session at
  claude.ai/code and removes it from \`list_sessions\` for good. "Disconnect /
  pause / suspend / park it, keeping it resumable" means \`disconnect_session\`:
  the process ends and the session is archived as well, but it stays in
  \`list_sessions\`, and resuming it unarchives it under the same URL. Confirm
  with the user before calling either unless they named the id explicitly.
  Both say whether claude.ai/code confirmed the archive; when it did not, pass
  on the URL they give for archiving it by hand. \`interrupt_session\` is the
  one for "stop what you are doing" and "stop the agents".
- A project folder Claude Code does not trust yet would stop the session on
  its folder trust dialog, so \`start_session\` refuses it before launching
  anything and says what trusting it implies. Relay that and ask; set
  \`trust_folder\` only when the user explicitly says they trust that folder,
  never on your own initiative. A session reported as stuck on a startup
  dialog is not working on anything: say so instead of retrying.
`.trim();

function createMcpServer() {
  const server = new McpServer(
    { name: "claude-code-rc-mcp", version: VERSION },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.tool(
    "start_session",
    "Open a new Claude Code Remote Control session on a project on the remote dev server (over SSH, inside a detached tmux session) and return its URL. " +
      "Use when the user asks to start / open / spin up a remote (RC) Claude Code session on a project - 'open me an RC session on X' opens an empty session for them to use at claude.ai/code. " +
      "Pass `prompt` when the user wants the session to start working right away - 'open a session on X and run the tests', 'start a session and run /security-review'; the session stays open afterwards so they can take over from claude.ai/code. " +
      "Either way it is a conversation `send_prompt` / `get_reply` can drive from here too. " +
      "Prefer calling `list_projects` first to discover valid `path` values, and `list_sessions` to avoid duplicating a session for the same project. " +
      "Set `bypass_permissions` only when the user explicitly asks to skip approval prompts. " +
      "A folder Claude Code does not trust yet is refused before anything is launched; set `trust_folder` only when the user explicitly says they trust that folder.",
    {
      name: z.string().describe("Short label for the session, shown in claude.ai/code (1-41 chars, [a-zA-Z0-9_-])"),
      path: z.string().describe("Project directory, relative to PROJECTS_BASE_DIR (e.g. 'my-project'). Use list_projects to discover valid values."),
      prompt: z.string().optional().describe("Initial prompt or slash command to run as soon as the session opens (e.g. 'run the test suite' or '/security-review'). Omit it to open an empty session."),
      interactive: z.boolean().optional().describe("Deprecated and ignored: every session is now a conversation, empty unless `prompt` is given. It will be removed in the next version."),
      worktree: z.boolean().optional().describe("Deprecated and ignored: it applied to the Remote Control server form (`--spawn worktree`), which this server no longer launches. It will be removed in the next version."),
      bypass_permissions: z.boolean().optional().describe("If true, launch with --dangerously-skip-permissions so the session does not prompt for tool approvals. Use with care — but note that a session without it will stall mid-turn on approval prompts, which blocks `send_prompt` from ever getting an answer."),
      trust_folder: z.boolean().optional().describe("If true and Claude Code does not trust the project folder yet, answer its folder trust dialog with 'Yes, I trust this folder', which Claude Code then remembers for every later session there. Trusting a folder lets its hooks, .mcp.json servers and settings run without review. Only set it when the user explicitly says they trust this folder - never on your own initiative."),
    },
    async ({ name, path, prompt, bypass_permissions, trust_folder }) => {
      try {
        validateName(name);
        const rel = validateRelPath(path);
        const task = (prompt || "").trim();
        const id = `${name}-${randomBytes(3).toString("hex")}`;
        const S = await stateDir();

        // One launch shape: a single session, `claude --rc <name> ["<prompt>"]`,
        // with a conversation of its own to send later prompts to. Its
        // conversation id is chosen here rather than discovered afterwards, so
        // the transcript is always the one file named after it, and a resume
        // after a restart knows exactly what to reopen. (The Remote Control
        // server form, `claude remote-control`, is no longer launched: it never
        // archives its sessions at claude.ai/code - see closeServer.)
        const meta = {
          mode: "session",
          dir: `${PROJECTS_BASE_DIR}/${rel}`,
          name,
          sessionId: randomUUID(),
          bypass: Boolean(bypass_permissions),
          createdAt: new Date().toISOString(),
        };
        const result = await launchConversation(S, id, meta, { task, trustFolder: trust_folder === true });
        if (result.error) return fail(`Could not start session "${id}": ${result.error}.`);
        if (result.state === "untrusted") return fail(untrustedMessage(id, rel));
        if (result.state === "dialog") return fail(dialogMessage(id, result.dialog, { pane: result.pane }));
        const tail = logTail(result.log);

        if (result.state === "exited") {
          await sshExec(`rm -f ${recordFiles(S, id)}`);
          return fail(
            `Session "${id}" exited before becoming ready — likely a startup error ` +
            `(e.g. Claude Code not authenticated on the server).\n\nLog:\n${tail}`
          );
        }

        const header =
          `Session started: ${id}\n` +
          `Project: ${rel}  ·  mode: conversational` +
          (bypass_permissions ? `  ·  bypass: on` : "") + `\n` +
          (task ? `Running: ${task.length > 120 ? `${cutText(task, 117)}...` : task}\n` : "") +
          (result.url ? `Session URL: ${result.url}\n` : "") +
          `\nIt should now appear in the session list at https://claude.ai/code` +
          `\nYou can also drive it from here: \`send_prompt\` with id "${id}"` +
          (task ? `, or \`get_reply\` to collect the answer to the initial prompt.` : `.`) +
          (result.state === "starting" ? `\n(still initialising — give it a few more seconds)` : "");
        return ok(`${header}\n\nLog:\n${tail}`);
      } catch (err) {
        return fail(`start_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "send_prompt",
    "Send a follow-up prompt to a Claude Code session on the remote server and return its final answer. " +
      "Use when the user wants to keep working in a session they (or you) already started — 'ask that session to also update the README', 'tell my remote session to run the tests', 'follow up on X' — instead of spinning up a new one. " +
      "The prompt is typed into the live conversation, so the session keeps all of its context and the exchange stays visible at claude.ai/code. " +
      "If the session is not running (e.g. the dev server restarted) it is resumed first; if its main conversation is still running a turn the user started, that turn is interrupted first (like pressing Esc) - one turn at a time. " +
      "Background agents do not stand in the way: while only they run, the prompt goes straight in and they keep running; a turn their notification opened gets no Esc, and the prompt is answered there or in a turn of its own right after; " +
      "neither does a turn waiting on them (Claude Code's Yield): the prompt ends the wait, and is normally answered in that turn (a slash command still gets the Esc). " +
      "Long turns do not block: if the answer is not ready within `wait_seconds`, the call returns and `get_reply` collects it afterwards. " +
      "One call takes at most 155 seconds: 150 seconds for a resume, the Esc, the wait and the reading of the transcript together, and up to 5 seconds more for the last read. Only a resume or an Esc that takes more than 150 seconds itself makes a call longer. claude.ai cuts a tool call that takes longer than about 170 seconds. " +
      "The reply has the same form as the reply of `get_reply`: the session status first (the same words as `list_sessions`), then one activity line and the text blocks that the main conversation wrote after the prompt, each block with its time. Read these blocks: the session can ask a question in them and continue to work. " +
      "The last line of the reply is `since: <position>`. To read on, give this value as `since` to `get_reply`. " +
      "Works on every session `start_session` opens (only a legacy Remote Control server cannot take prompts). Use `list_sessions` to find the id.",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      prompt: z.string().describe("What to ask the session. Slash commands work too. Multi-line text is fine — it is pasted, not typed."),
      wait_seconds: z.number().optional().describe("How long to wait for the final answer before returning (default 90, max 150). The session keeps working either way; collect the answer later with get_reply."),
    },
    async ({ id, prompt, wait_seconds }) => {
      // Every reply ends on a `since`: the time of the send mark when there is one, else one that reads from the prompt.
      let markAt = null;
      const failing = (message) => fail(`${message}\n\nsince: ${markAt || FROM_THE_PROMPT}`);
      try {
        validateId(id);
        const text = (prompt || "").trim();
        if (!text) return failing("prompt is empty.");
        const startedAt = Date.now();
        const S = await stateDir();

        const opened = await openConversation(S, id);
        markAt = opened.markAt || opened.state?.pending?.at || null;
        if (opened.error) return failing(statusLead(id, opened.status) + opened.error);
        const { state } = opened;
        // Every reply from here on opens on the session's status, as list_sessions words it.
        const lead = () => statusLead(id, sessionStatus(state));
        const notes = [];
        if (opened.resumed) {
          notes.push("the session was not running, so it was resumed first");
          if (!state.live) {
            return failing(`${lead()}Session "${id}" was resumed but is still starting up. Send the prompt again in a few seconds.`);
          }
          // Whatever dialog a session opens on at startup is not one to wave away.
          if (state.live.status === "waiting") {
            return failing(
              `${lead()}Session "${id}" was resumed, but opened on a dialog (${state.live.waitingFor}) that has to be ` +
              `answered first.${state.url ? `\n${state.url}` : ""}\n\nPane:\n${paneTail(state.pane)}`
            );
          }
        }

        // One turn at a time. A prompt pasted while a turn the user started is
        // running would be folded into it, and the new prompt supersedes the
        // old one; an open question, approval prompt or dialog would swallow
        // the paste outright. So either is interrupted first, exactly like
        // pressing Esc. Background agents keep running through that, and on
        // their own they do not stand in the way: the main conversation takes
        // a prompt while they work. A turn one of their notifications (or
        // messages) opened takes the prompt in and answers it, so it gets no
        // Esc, which would cut short the main conversation's work on the result.
        // Neither does a turn waiting in a Yield call for its background work:
        // the prompt ends the wait, and normally that turn answers it.
        // A slash command is not known to end a Yield's wait, so that turn is Esc'd for one.
        const activity = state.activity;
        const slash = text.startsWith("/");
        if (stillRunning(state, { takers: false, slash })) {
          const r = await interruptTurn(S, id, state, { takers: false, slash });
          if (!r.done) {
            return failing(`${statusLead(id, sessionStatus(r.state))}Session "${id}" is still busy after pressing Esc, so the prompt was not sent.\n\nPane:\n${paneTail(r.state.pane)}`);
          }
          notes.push(`the ${activity.state === "waiting" ? "open dialog was dismissed" : "turn that was still running was interrupted"} first`);
          const after = r.state.activity;
          if (r.assumed) notes.push("the session still read busy after one Esc, so the prompt was sent anyway; a turn still running takes it in");
          else if (after?.yielding) notes.push("the main conversation then read as waiting on its background work, so the prompt went in with no further Esc");
          else if (after?.state === "turn") notes.push("a turn a background agent's notification opened right after took the prompt in, and its answer is the reply");
          else if (after?.state === "background") notes.push(`${agentsText(after.agents)} kept running`);
        } else if (activity?.yielding) {
          notes.push(
            "the main conversation was waiting on its background work (Yield), so the prompt went straight in, with no Esc, " +
            "to end the wait; it is normally answered in that turn, and the background work keeps running"
          );
        } else if (activity?.state === "turn") {
          notes.push("a turn opened by a background agent's notification was running, so the prompt was handed to it, and its answer is the reply");
        } else if (activity?.state === "background") {
          notes.push(`${agentsText(activity.agents)} running in the background; the main conversation was free and took the prompt`);
        } else if (!state.live && startupDialog(state.pane)) {
          // The Enter that submits a prompt would answer it - on the trust dialog, with "No, exit".
          return failing(lead() + dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        } else if (!state.live && PERMISSION_RE.test(state.pane)) {
          // No status file to go by: at least do not answer an approval prompt by accident.
          return failing(
            `${lead()}Session "${id}" is waiting for a tool-approval answer and cannot accept a prompt until ` +
            `someone responds.${state.url ? `\n${state.url}` : ""}\n\nPane:\n${paneTail(state.pane)}`
          );
        }

        const sid = state.live?.sessionId || metaSessionId(state.meta);
        if (!sid) {
          return failing(`${lead()}Session "${id}" has no recorded conversation id, so its reply cannot be located. Start a new session to use send_prompt.`);
        }

        // Paste rather than type: `send-keys` would turn every newline in a
        // multi-line prompt into a submit, and a long prompt into a very slow
        // keystroke replay. `-p` wraps it in bracketed-paste markers so the
        // TUI takes the whole thing as one block of text, and the explicit
        // Enter afterwards is what submits it. A raw paste would dodge the
        // <pasted_content> wrapping RC_SYSTEM_PROMPT has to explain, but only
        // below ~800 bytes, and typed input brings back the TUI's shortcuts:
        // a leading "!" switches to shell mode, a tab disappears, and an Enter
        // after an "@path" picks a file from the autocomplete instead.
        //
        // The "sent at" mark is stamped by the remote host, not by `new Date()`
        // here: it is compared against timestamps written by the session, and
        // a container clock a few seconds ahead of the dev server would put the
        // mark in their future — so the reply would never be recognised.
        // The transcript is also measured here, before the paste, so the poll
        // can start reading exactly where the new turn begins. The prompt goes
        // into the log of prompts sent, which replies leave out.
        const log = `${S}/${id}.sent`;
        const s = await sshExec(
          SEND_MARK +
          `SID=${sid}; ` + transcriptLookup(S, id) +
          `FROM=0; [ -n "$TR" ] && FROM=$(stat -c %s "$TR" 2>/dev/null || echo 0); ` +
          `printf '%s b%s %s' "$SENT" "$FROM" "$SID" > ${S}/${id}.pending; ` +
          `{ tail -n ${SENT_LOG_LINES - 1} ${log} 2>/dev/null; printf '%s %s\\n' "$SENT" ${promptDigest(text)}; } > ${log}.tmp && mv -f ${log}.tmp ${log}; ` +
          `${remoteWrite(`${S}/${id}.send`, text)} && ` +
          `tmux load-buffer -b rcbuf-${id} ${S}/${id}.send && ` +
          `tmux paste-buffer -d -p -b rcbuf-${id} -t rc-${id} && ` +
          `sleep 0.4 && tmux send-keys -t rc-${id} Enter && ` +
          `echo "__SENT__$SENT $FROM"`
        );
        const sent = s.stdout.match(/__SENT__(\S+) (\d+)/);
        if (!sent) {
          return failing(`${lead()}Failed to send the prompt to session "${id}" (exit ${s.code}).\n${s.stdout}\n${s.stderr}`.trim());
        }
        const [, sentAt, fromByte] = sent;
        markAt = sentAt;

        // The wait and the reading of the transcript share what is left of the call's budget.
        const { timeoutMs, budgetEnd } = waitBudget(wait_seconds ?? 90, startedAt);
        const sentNow = new Set([...state.sent, promptDigest(text)]);
        const result = await waitForReply(S, id, state.meta, {
          timeoutMs, budgetEnd, sid, url: state.url, mark: { at: sentAt, offset: Number(fromByte), sid }, sent: sentNow,
        });
        result.status ||= sessionStatus(state);
        const progress = buildProgress(result, { sent: sentNow });
        return formatOutcome(id, result, { url: state.url, waitedSeconds: Math.round(timeoutMs / 1000), notes, progress });
      } catch (err) {
        return failing(`send_prompt error: ${err.message}`);
      }
    }
  );

  server.tool(
    "get_reply",
    "Collect the final answer from a Claude Code session on the remote server — the reply to the last `send_prompt`, or to the initial `prompt` a session was started with. " +
      "Use when a previous call reported the session was still working, or when the user asks 'is it done?', 'what did it say?', 'check on that session'. " +
      "Resumes the session first if it is not running. Waits up to `wait_seconds` for a turn that is still in progress, and reports if the session is instead waiting on a question, approval prompt or dialog, or if its turn was cut short. " +
      "The answer is always the one to the prompt that was sent, even when background agents' notifications opened turns after it; a note says how many background agents are still running and how many of those turns ran (\"at least\" that many, when the reply was cut before the end of the transcript). " +
      "The reply starts with the session status, in the same words as `list_sessions`. Then it gives one activity line (turn duration, tool calls, background agents) and the text blocks that the main conversation wrote after `since`, each block with its time. " +
      "These blocks come also while the turn runs. Read them: the session can ask a question or report progress in them and continue to work. A block from a turn that a notification opened has the mark 'notification turn', and a block from a turn that another agent's message opened has the mark 'message from another agent'. The endings of these turns are blocks too. " +
      "A prompt that did not come from this server (for example, a prompt that the user typed at claude.ai/code) is one short block with the mark 'prompt from claude.ai/code or the terminal'. The prompts that you sent through this server are not in the reply. Tool calls, tool results and the text of sub-agents are never in the reply. " +
      "The last line of each reply is `since: <position>`. Give this value as `since` in the next `get_reply`: that call gives only the blocks after it. The same call with the same `since` gives the same blocks. Without `since`, the reply gives the blocks since the prompt that it answers: the prompt of the last `send_prompt`, or, if no `send_prompt` was sent, the latest prompt. " +
      "To watch a working session for a question, call `get_reply` with `wait_seconds: 0` and the last `since` again and again. A call with a larger `wait_seconds` waits that long, and does not return early when new text appears. " +
      "One reply gives at most 8000 characters of blocks, counted as the reply shows them (time stamps and marks included), oldest first. The status line, the activity line, the notes after the answer and the final answer (cut at 24000 characters) come in addition. If more blocks are left, the reply says how many, and the next `get_reply` with the new `since` gives them. " +
      "One call takes at most 155 seconds: 150 seconds for a resume, the wait and the reading of the transcript together, and up to 5 seconds more for the last read. Only a resume that takes more than 150 seconds itself makes a call longer. claude.ai cuts a tool call that takes longer than about 170 seconds. If the reply says that the time ran out, call `get_reply` again with the new `since`. " +
      "If a session was started with a `prompt` and the user then typed a later prompt at claude.ai/code, with no `send_prompt` in between, the answer is the one to that latest prompt. " +
      "After the turn ends, a reply with a `since` before the final answer always gives the final answer, also when the size limit cut the blocks before it: then a line before the final answer tells you, and the next `get_reply` with the new `since` gives the remaining blocks. That `since` ends with `!` and a number, which records that the final answer was given, so the next reply does not give it again. Give the `since` value exactly as the reply shows it. The final answer comes before the blocks of the turns after it. " +
      "A reply with a `since` at or after the final answer says that the answer was returned before. A turn that ended with an API error gives an error reply only if the error is after `since`.",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      wait_seconds: z.number().optional().describe("How long to wait if the session is still working (default 90, max 150). Pass 0 to check without waiting. A call always waits the full time: it does not return early when new text appears."),
      since: z.string().optional().describe("The value of the `since:` line at the end of the last reply of `send_prompt` or `get_reply` for this session, exactly as it is, for example '2026-11-28T13:00:13.343Z@1933' or '2026-11-28T13:00:13.343Z@1933!5120'. The reply then gives only the blocks after it. A time alone (UTC, ISO 8601) also works: the reply then reads from the prompt that it answers, and gives the blocks after that prompt that are later than that time. Omit it to get the blocks since the prompt that the reply answers."),
    },
    async ({ id, wait_seconds, since }) => {
      // Every reply ends on a `since`: the one given, else the time of the send mark, else one that reads from the prompt.
      const after = since === undefined || since === "" ? null : parseSince(since);
      let markAt = null;
      const failing = (message) => fail(`${message}\n\nsince: ${after ? formatSince(after) : markAt || FROM_THE_PROMPT}`);
      try {
        validateId(id);
        const startedAt = Date.now();
        if (since !== undefined && since !== "" && !after) {
          return failing(`since must be the value of the \`since:\` line of an earlier reply (for example 2026-11-28T13:00:13.343Z@1933), or a UTC time; got "${String(since).slice(0, 80)}".`);
        }
        const S = await stateDir();

        const opened = await openConversation(S, id);
        markAt = opened.markAt || opened.state?.pending?.at || null;
        if (opened.error) return failing(statusLead(id, opened.status) + opened.error);
        const { state } = opened;
        const sid = state.live?.sessionId || metaSessionId(state.meta);
        if (!sid) return failing(`${statusLead(id, sessionStatus(state))}Session "${id}" has no recorded conversation id, so its reply cannot be located.`);

        // No pending marker means nothing was sent through send_prompt, so the
        // turn of interest is whatever the session ran last — typically the
        // prompt it was started with. The reply is read from where its turn
        // started (or from `since`), as long as it is still in that conversation.
        const mark = state.pending?.sid === sid ? state.pending : null;
        markAt = mark?.at || null;
        // The wait and the reading of the transcript share what is left of the call's budget.
        const { timeoutMs, budgetEnd } = waitBudget(wait_seconds ?? 90, startedAt);
        const result = await waitForReply(S, id, state.meta, { timeoutMs, budgetEnd, sid, url: state.url, mark, since: after, sent: state.sent });
        result.status ||= sessionStatus(state);
        const notes = opened.resumed ? ["the session was not running, so it was resumed first"] : [];
        const progress = buildProgress(result, { since: after, sent: state.sent });
        return formatOutcome(id, result, { url: state.url, waitedSeconds: Math.round(timeoutMs / 1000), notes, progress });
      } catch (err) {
        return failing(`get_reply error: ${err.message}`);
      }
    }
  );

  server.tool(
    "interrupt_session",
    "Interrupt what a Claude Code session on the remote server is doing right now - like the stop button: the main conversation's turn (Esc) and its background agents. " +
      "Use when the user says 'stop', 'cancel that', 'esc', 'abort what it is doing', 'stop the agents', or to dismiss a question, approval prompt or dialog that is blocking a session. " +
      "Background agents (sub-agents, teammates, workflows) are stopped with Claude Code's own shortcut (ctrl+x ctrl+k), which also stops the shells they started; the main conversation's background shells (a dev server, say) keep running, and the reply says which shells stopped and which are still running. " +
      "Side effects of that shortcut, as Claude Code does them: the queue of pending prompts is emptied, and Artifact comment auto-replies stay off for the rest of the session. " +
      "Pass `keep_background_agents: true` when the user only wants the current turn stopped ('stop that turn but let the agents finish'). " +
      "The session stays open and keeps its context, ready for the next `send_prompt`. To end the session itself, use `stop_session` (for good) or `disconnect_session` (resumable).",
    {
      id: z.string().describe("Full session id from start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      keep_background_agents: z.boolean().optional().describe("Stop only the main conversation's turn (or dialog) and leave background agents running. Default false: they are stopped too."),
    },
    async ({ id, keep_background_agents = false }) => {
      try {
        validateId(id);
        const S = await stateDir();
        const state = await readState(S, id);
        if (!state.alive) return fail(`Session "${id}" is not running, so there is nothing to interrupt.`);
        if (!state.live && startupDialog(state.pane)) {
          // Esc would answer it: on the trust dialog, it exits the session.
          return fail(dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        }
        if (!state.live) {
          // No status file to go by: press Esc once, the one press that is always safe.
          await sshExec(`tmux send-keys -t rc-${id} Escape`);
          await sleep(1500);
          const pane = stripAnsi((await sshExec(`tmux capture-pane -p -S -60 -t rc-${id} 2>/dev/null; true`)).stdout);
          return ok(`Pressed Esc in session "${id}" (its status could not be read to confirm the effect).\n\nPane:\n${paneTail(pane)}`);
        }
        const a = state.activity;
        if (a.state === "idle") {
          return ok(
            `Session "${id}" is idle - there was nothing to interrupt.` +
            (state.live.status === "shell" ? " Its background shells were left running." : "")
          );
        }
        const done = [];
        let current = state;
        if (stillRunning(current)) {
          const r = await interruptTurn(S, id, current);
          if (!r.done) return fail(`Session "${id}" is still busy after pressing Esc.\n\nPane:\n${paneTail(r.state.pane)}`);
          current = r.state;
          if (r.assumed) {
            return ok(
              `Pressed Esc in session "${id}". It still reads busy, and its debug log does not say whether a turn is ` +
              `running, so no second Esc went out (on an idle prompt it would open the rewind menu).\n\nPane:\n${paneTail(current.pane)}`
            );
          }
          done.push(
            a.state === "waiting"
              ? `dismissed what it was waiting for (${state.live.waitingFor || "dialog open"}), with Esc`
              : `stopped the turn the main conversation was running${a.yielding ? " (it was waiting on its background work)" : a.notification ? " (one a background agent's notification opened)" : ""}, with Esc`
          );
        }
        const background = current.activity?.state === "background";
        if (background && keep_background_agents && !done.length) {
          return ok(
            `Session "${id}" only has ${agentsText(current.activity.agents)} running, kept as asked - nothing was ` +
            `interrupted. Its main conversation is free and takes the next \`send_prompt\`.`
          );
        }
        if (background && keep_background_agents) {
          return ok(
            `Interrupted session "${id}": ${done.join("; ")}. ${agentsText(current.activity.agents)} kept running, ` +
            `as asked; the main conversation is free and takes the next \`send_prompt\`.`
          );
        }
        if (background) {
          const agents = current.activity.agents;
          const r = await stopBackgroundAgents(S, id, current);
          const sideEffects =
            "as Claude Code does on that shortcut, it also emptied the queue of pending prompts and turned off " +
            "Artifact comment auto-replies for the rest of this session (until Claude Code restarts)";
          const shells = [
            r.ended.length
              ? `shells that ended during the stop (an agent's own shells stop with it): ${shellList(r.ended)}`
              : "no shell ended during the stop",
            r.survived.length ? `background shells still running: ${shellList(r.survived)}` : "no background shell is running",
          ];
          if (!r.stopped) {
            const why = r.gone
              ? "the session exited, or its status could no longer be read, during the stop"
              : r.prompted
                ? "a new prompt started a turn in the main conversation before the stop could be confirmed; that turn was left running"
                : `the session still reads busy after ${STOP_WAIT_MS / 1000}s`;
            return fail(
              `Session "${id}": ${done.length ? `${done.join("; ")}; then ` : ""}pressed ctrl+x ctrl+k twice to stop ` +
              `${agentsText(agents)}, but ${why}.\n- ${[...shells, sideEffects].join("\n- ")}\n\nPane:\n${paneTail(r.state.pane)}`
            );
          }
          done.push(
            `stopped ${agentsText(agents)} with Claude Code's own shortcut (ctrl+x ctrl+k, twice)` +
            (!r.notificationTurns
              ? ""
              : r.escaped
                ? `; a turn that the stop's notification opened did not end within ${NOTIFY_GRACE_MS / 1000}s, so it got an Esc`
                : "; the turn that the stop's notification opened ended on its own")
          );
          done.push(...shells, sideEffects);
        }
        return ok(`Interrupted session "${id}":\n- ${done.join("\n- ")}\n\nIt is idle now, with its context intact.`);
      } catch (err) {
        return fail(`interrupt_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "resume_session",
    "Bring back a conversational Claude Code session that is no longer running - typically because the dev server restarted, or the session was disconnected - with its full conversation, under the same id and URL (unarchived at claude.ai/code). " +
      "Use when the user asks to reopen / reconnect / revive / resume a session that `list_sessions` shows as not running. " +
      "`send_prompt` and `get_reply` already do this on their own, so this is for when the user only wants the session back.",
    {
      id: z.string().describe("Full session id from list_sessions (e.g. 'my-project-a1b2c3')"),
      bypass_permissions: z.boolean().optional().describe("Override the permission mode the session was started with. Omit to keep it. Only set it when the user explicitly asks."),
    },
    async ({ id, bypass_permissions }) => {
      try {
        validateId(id);
        const S = await stateDir();
        const state = await readState(S, id);
        if (!state.meta) return fail(`No session with id "${id}" to resume. Use list_sessions to see what exists.`);
        if (state.meta.mode !== "session") {
          return fail(`Session "${id}" is a Remote Control server, which has no conversation to resume. Start a new one with start_session.`);
        }
        if (state.alive && !state.live && startupDialog(state.pane)) {
          return fail(dialogMessage(id, startupDialog(state.pane), { pane: state.pane }));
        }
        if (state.alive) return ok(`Session "${id}" is already running.${state.url ? `\nSession URL: ${state.url}` : ""}`);

        const meta = bypass_permissions === undefined ? state.meta : { ...state.meta, bypass: bypass_permissions };
        const result = await resumeConversation(S, id, meta);
        if (result.error) return fail(`Could not resume session "${id}": ${result.error}.`);
        if (result.state === "exited") {
          return fail(`Session "${id}" exited right after resuming.\n\nLog:\n${logTail(result.log)}`);
        }
        if (result.state === "untrusted") return fail(untrustedMessage(id, result.dir, { resuming: true }));
        if (result.state === "dialog") return fail(dialogMessage(id, result.dialog, { pane: result.pane }));
        return ok(
          `Session resumed: ${id}\n` +
          `Project: ${metaDir(meta).slice(PROJECTS_BASE_DIR.length + 1)}  ·  mode: conversational` +
          (meta.bypass ? `  ·  bypass: on` : "") + `\n` +
          (result.url ? `Session URL: ${result.url}\n` : "") +
          `\nIt carries on the same conversation; drive it with \`send_prompt\` / \`get_reply\` as before.` +
          (result.state === "starting" ? `\n(still initialising - give it a few more seconds)` : "")
        );
      } catch (err) {
        return fail(`resume_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "list_sessions",
    "List the Claude Code sessions on the remote server: the running ones, with their URL, mode and whether they are working, idle or waiting for input (and since when), " +
      "and whether one that is working is only working in the background - background agents running while its main conversation is idle, or waiting on them, and accepts prompts - " +
      "and the conversational ones that are no longer running (disconnected, or after a dev server restart), which `send_prompt` / `get_reply` / `resume_session` pick up again. " +
      "`conversational` sessions are the ones `send_prompt` / `get_reply` can talk to. " +
      "Use when the user asks 'what sessions are running', 'do I have a session for X', before `start_session` to avoid duplicates, " +
      `or to look up the id of the session they want to send a prompt to. A session not active for more than ${SESSION_RETENTION_DAYS} days is closed for good, like stop_session: ` +
      "archived at claude.ai/code first, then removed from the list; one that cannot be archived stays listed as NOT archived, with its URL, until stop_session removes it.",
    {},
    async () => {
      try {
        const S = await stateDir();
        // A busy session may be busy only with background agents: what its
        // main conversation is doing is read for those alone.
        const { nonce, section } = sectionMarker();
        // The dev server's clock: the times it shows (a status change, a transcript's last write) are its own.
        const remote =
          `echo "NOW $(date -u +%s%3N)"; ` +
          `for f in ${S}/*.meta; do [ -f "$f" ] || continue; id=$(basename "$f" .meta); ` +
          `m=$(base64 < "$f" | tr -d '\\n'); u=$(cat ${S}/"$id".url 2>/dev/null); ` +
          `if tmux has-session -t "rc-$id" 2>/dev/null; then ` +
          `P=$(tmux display -p -t "rc-$id" '#{pane_pid} #{session_created}' 2>/dev/null); ` +
          `J=$(cat ${CLAUDE_DIR}/sessions/"\${P%% *}".json 2>/dev/null); ` +
          `L=$(printf %s "$J" | base64 | tr -d '\\n'); C=; A=; ` +
          `[ -z "$L" ] && C=$(tmux capture-pane -p -S -40 -t "rc-$id" 2>/dev/null | base64 | tr -d '\\n'); ` +
          `case "$J" in *'"status":"busy"'*) A=$( { ${activitySections(S, '"$id"', section)} } | base64 | tr -d '\\n');; esac; ` +
          `echo "ON $id \${P:-- -} \${L:--} $m \${u:--} \${C:--} \${A:--}"; ` +
          `else sid=$(grep -o '"sessionId": *"[0-9a-f-]*"' "$f" | cut -d'"' -f4); t=; ` +
          `[ -n "$sid" ] && t=$(find ${CLAUDE_PROJECTS_DIR} -maxdepth 2 -name "$sid.jsonl" -printf '%T@\\n' 2>/dev/null | head -n 1); ` +
          `echo "OFF $id \${sid:--} \${t:-0} $m \${u:--}"; fi; done; ` +
          `tmux list-sessions -F '#{session_name}' 2>/dev/null | sed -n 's/^rc-/TMUX /p'`;
        const r = await sshExec(remote);
        const now = remoteNow(r.stdout.match(/^NOW (\d+)$/m)?.[1]);

        const sessions = [];
        const known = new Set();
        const stale = [];
        const followed = [];
        const toExpire = [];
        const retentionMs = SESSION_RETENTION_DAYS * 86400000;
        for (const line of r.stdout.split("\n")) {
          const [kind, id, ...f] = line.trim().split(" ");
          if (!ID_RE.test(id || "")) continue;
          if (kind === "ON") {
            const [pid, created, liveB64, metaB64, url, paneB64, activityB64] = f;
            const live = parseLive(`${pid} ${created}`, fromB64(liveB64));
            const activity = live ? activityOf(live, splitSections(fromB64(activityB64), nonce)) : null;
            const meta = parseMeta(fromB64(metaB64));
            const moved = followConversation(meta, live);
            if (moved) followed.push(remoteWrite(`${S}/${id}.meta`, JSON.stringify(moved)));
            const dialog = live ? null : startupDialog(stripAnsi(fromB64(paneB64)));
            const sessionUrl = live?.url || (url !== "-" ? url : null);
            // Resumed to be closed when this server restarted halfway through: finish the job.
            const expiringFor = Date.now() - Date.parse(meta?.expiringSince || "");
            if (meta?.mode === "session" && expiringFor > 120000 && !expiring.has(id)) {
              toExpire.push({ id, state: { alive: true, meta, live, url: sessionUrl } });
            }
            sessions.push({ id, running: true, meta, live, activity, dialog, url: sessionUrl, expiring: Boolean(meta?.expiringSince) });
            known.add(id);
          } else if (kind === "OFF") {
            const [sid, mtime, metaB64, url] = f;
            const meta = parseMeta(fromB64(metaB64));
            const lastActive = parseFloat(mtime) * 1000;
            known.add(id);
            // Only a conversation whose transcript still exists can come back.
            // "No transcript" only counts when the lookup searched for the id
            // the record holds: files are deleted on it, so a record the shell
            // could not read is kept rather than taken for a dead one.
            const searched = sid === metaSessionId(meta);
            const recordUrl = url !== "-" ? url : null;
            const action = expiryAction({ meta, searched, lastActive, url: recordUrl, now, retentionMs });
            if (action === "forget") {
              stale.push(id);
              continue;
            }
            if (action === "close") toExpire.push({ id, state: { alive: false, meta, live: null, url: recordUrl } });
            sessions.push({
              id, running: false, meta, lastActive, url: recordUrl,
              expiring: action === "close", flagged: action === "flag",
            });
          } else if (kind === "TMUX" && !known.has(id)) {
            sessions.push({ id, running: true, meta: null, live: null, url: null });
          }
        }
        const upkeep = [...followed, ...stale.map((id) => `rm -f ${recordFiles(S, id)}`)];
        if (upkeep.length) await sshExec(`${upkeep.join("; ")}; true`);
        for (const { id, state } of toExpire) expireSession(S, id, state);
        const reports = expiredReports.splice(0);
        const closedNote = reports.length
          ? `Closed for good after ${SESSION_RETENTION_DAYS} days without activity:\n` +
            reports.map((x) => `• ${x.id}  -  ${x.line}`).join("\n") + "\n\n"
          : "";
        if (!sessions.length) return ok(`${closedNote}No sessions.`);

        sessions.sort((a, b) => (b.running - a.running) || ((b.lastActive || 0) - (a.lastActive || 0)));
        const body = sessions
          .map((s) => {
            const kind = s.meta?.mode === "session" ? "conversational" : s.meta?.mode === "server" ? "legacy remote-control server" : "no metadata";
            const state = statusWords(s, now, { urlBelow: true });
            return `• ${s.id}  -  ${kind} · ${state}${s.url ? `\n    ${s.url}` : ""}`;
          })
          .join("\n");
        const running = sessions.filter((s) => s.running).length;
        return ok(
          `${closedNote}Sessions (${running} running, ${sessions.length - running} not running):\n${body}` +
          (sessions.some((s) => s.meta?.mode === "session")
            ? `\n\nConversational sessions accept \`send_prompt\` / \`get_reply\`; ones that are not running are resumed automatically ` +
              `(which also unarchives them at claude.ai/code). \`stop_session\` closes one for good.`
            : "")
        );
      } catch (err) {
        return fail(`list_sessions error: ${err.message}`);
      }
    }
  );

  /**
   * Shared by stop_session and disconnect_session, which differ only in what
   * happens to the record here: both end the tmux session and the process,
   * leave no status file behind, and see the session archived at claude.ai/code.
   */
  async function closeSession(id, { keep }) {
    const S = await stateDir();
    if (expiring.has(id)) {
      return { error: `Session "${id}" is already being closed for good, because it was not active for ${SESSION_RETENTION_DAYS} days. list_sessions reports the outcome.` };
    }
    const state = await readState(S, id);
    if (!state.meta && !state.alive) return { error: `No session with id "${id}".` };
    if (keep && state.meta?.mode !== "session") {
      return {
        error: state.meta
          ? `Session "${id}" is a Remote Control server, which cannot be resumed - there is nothing to keep. Use stop_session.`
          : `Session "${id}" has no metadata (started by an older version of this server), so it cannot be resumed. Use stop_session.`,
      };
    }
    let closed;
    if (state.meta?.mode === "session") {
      const followed = followConversation(state.meta, state.live);
      if (followed) {
        state.meta = followed;
        await saveMeta(S, id, followed);
      }
      closed = await closeConversation(S, id, state);
    } else {
      closed = await closeServer(S, id, state);
    }
    if (keep) {
      // A resume while closing rewrote the record (a later conversation, say): build on that one.
      const current = parseMeta((await sshExec(`cat ${S}/${id}.meta 2>/dev/null; true`)).stdout) || state.meta;
      const meta = { ...current };
      delete meta.expiringSince;
      if (closed.archive?.archived) {
        meta.archivedAt = new Date().toISOString();
        delete meta.archiveFailed;
      } else {
        delete meta.archivedAt;
      }
      await sshExec(`${remoteWrite(`${S}/${id}.meta`, JSON.stringify(meta))}; rm -f ${S}/${id}.send ${S}/${id}.prompt ${S}/${id}.debug`);
    } else {
      await sshExec(`rm -f ${recordFiles(S, id)}`);
    }
    return { closed, wasRunning: state.alive };
  }

  /** The reply of stop_session / disconnect_session: what was done, and anything that did not go to plan. */
  function closeReply(id, { closed, wasRunning }, { keep }) {
    const lines = [
      wasRunning ? `Session "${id}" ended: its process and tmux session are gone.` : `Session "${id}" was not running.`,
      archiveLine(closed),
      keep
        ? "It stays in list_sessions: resume_session, send_prompt or get_reply bring it back, unarchived, under the same URL."
        : "It is removed from this server's list.",
    ];
    if (closed.notes.length) lines.push(`(${closed.notes.join("; ")})`);
    if (!closed.ended) lines.push(`Its tmux session or process could not be confirmed gone: check rc-${id} on the server.`);
    const text = lines.join("\n");
    const failed = !closed.ended || (!closed.archive?.archived && !closed.neverConnected && !closed.notRunning);
    return failed ? fail(text) : ok(text);
  }

  server.tool(
    "stop_session",
    "Close a Claude Code session for good, by its full id: ends its process and tmux session, archives it at claude.ai/code, and removes it from `list_sessions`, so it can no longer be resumed from here. " +
      "Use when the user says close / end / finish / terminate / archive / get rid of a session. " +
      "A session that is no longer running is briefly resumed and ended again so that it is archived too. " +
      "Any turn in progress is lost. Confirm with the user before calling unless they explicitly named the id. " +
      "To end the process but keep the session resumable, use `disconnect_session`; to only stop what the session is doing, use `interrupt_session`. " +
      "Use `list_sessions` to look up the id if the user only referenced the session by name.",
    {
      id: z.string().describe("Full session id as returned by start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
      forget: z.boolean().optional().describe("Deprecated and ignored: stop_session now always removes the session from list_sessions. It will be removed in the next version."),
    },
    async ({ id }) => {
      try {
        validateId(id);
        const r = await closeSession(id, { keep: false });
        if (r.error) return fail(r.error);
        return closeReply(id, r, { keep: false });
      } catch (err) {
        return fail(`stop_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "disconnect_session",
    "Disconnect a conversational Claude Code session, by its full id, while keeping it resumable: ends its process and tmux session, and the session is archived at claude.ai/code, " +
      "but it stays in `list_sessions` and `resume_session` / `send_prompt` / `get_reply` bring it back - unarchived, same conversation, same URL. " +
      "Use when the user wants to pause / suspend / disconnect / park a session to pick it up later. " +
      "Any turn in progress is lost. Confirm with the user before calling unless they explicitly named the id. " +
      "To close a session for good, use `stop_session`.",
    {
      id: z.string().describe("Full session id as returned by start_session / list_sessions (e.g. 'my-project-a1b2c3')"),
    },
    async ({ id }) => {
      try {
        validateId(id);
        const r = await closeSession(id, { keep: true });
        if (r.error) return fail(r.error);
        return closeReply(id, r, { keep: true });
      } catch (err) {
        return fail(`disconnect_session error: ${err.message}`);
      }
    }
  );

  server.tool(
    "list_projects",
    "List the project directories available on the remote server (only those containing a .git or .claude entry). " +
      "Call this before `start_session` whenever the user-supplied project name is ambiguous, abbreviated, or you would otherwise be guessing the `path`. " +
      "The returned names are the exact values to pass as `path`.",
    {},
    async () => {
      try {
        const remote =
          `for d in "${PROJECTS_BASE_DIR}"/*/; do [ -d "$d" ] || continue; ` +
          `if [ -e "$d/.git" ] || [ -e "$d/.claude" ]; then basename "$d"; fi; done`;
        const r = await sshExec(remote);
        const projects = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).sort();
        if (!projects.length) return ok(`No projects found under ${PROJECTS_BASE_DIR}.`);
        return ok(`Projects (${projects.length}):\n${projects.map((p) => `• ${p}`).join("\n")}`);
      } catch (err) {
        return fail(`list_projects error: ${err.message}`);
      }
    }
  );

  return server;
}

// --- Express App ---

const tokenStore = new TokenStore(TOKEN_STORE_PATH);
const provider = new OAuthProvider(tokenStore);
const app = express();
app.set("trust proxy", 1);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, _res, next) => {
  console.log(`[http] ${req.method} ${req.path}`);
  next();
});

app.get("/health", (_, res) => res.json({ ok: true, version: VERSION }));

const issuerUrl = new URL(SERVER_URL);
app.use(mcpAuthRouter({
  provider,
  issuerUrl,
  scopesSupported: ["mcp:tools"],
}));

const transports = new Map();

/**
 * Sessions live in memory, so a restart forgets every one of them while the
 * clients still hold their ids. The spec's answer is 404, which tells a
 * client to initialize a new session. Handing the request to a fresh
 * transport instead gets a 400 "Server not initialized", and a claude.ai chat
 * that was open across the restart then fails its tool calls outright.
 */
const unknownSession = (res) =>
  res.status(404).json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null });

const authMiddleware = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: "Missing token" });
    return;
  }
  try {
    req.auth = await provider.verifyAccessToken(authHeader.slice(7));
    next();
  } catch (err) {
    res.status(401).set("WWW-Authenticate", 'Bearer error="invalid_token"').json({ error: err.message });
  }
};

app.post("/mcp", authMiddleware, async (req, res) => {
  try {
    const sessionId = req.headers["mcp-session-id"];
    if (sessionId && transports.has(sessionId)) {
      await transports.get(sessionId).handleRequest(req, res, req.body);
    } else if (sessionId) {
      unknownSession(res);
    } else {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      const server = createMcpServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      if (transport.sessionId) {
        transports.set(transport.sessionId, transport);
        console.log(`[mcp] new session: ${transport.sessionId}`);
      }
    }
  } catch (err) {
    console.error(`[mcp] POST error: ${err.message}\n${err.stack}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

app.get("/mcp", authMiddleware, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (!sessionId) return res.status(400).json({ error: "Missing session ID" });
  if (!transports.has(sessionId)) return unknownSession(res);
  await transports.get(sessionId).handleRequest(req, res);
});

app.delete("/mcp", authMiddleware, async (req, res) => {
  const sessionId = req.headers["mcp-session-id"];
  if (sessionId && transports.has(sessionId)) {
    await transports.get(sessionId).handleRequest(req, res);
    transports.delete(sessionId);
  } else {
    res.status(404).json({ error: "Session not found" });
  }
});

// In place of Express's own handler, which logs the error's stack: a body
// parser's error quotes the body, and a /token body holds client_secret.
// Logs the error's type or name and its code, never its message, body or headers.
// With the reply already started, the connection is dropped: next(err) would
// reach Express's handler, which logs the stack.
function httpErrorHandler(err, req, res, _next) {
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  console.error(`[http] ${req.method} ${req.path}: ${status} ${err?.type || err?.name || "error"}${err?.code ? ` ${err.code}` : ""}`);
  if (res.headersSent) return req.socket.destroy();
  res.status(status).json({ error: status < 500 ? "invalid_request" : "server_error" });
}
app.use(httpErrorHandler);

if (IS_MAIN) {
  const listener = app.listen(PORT, "0.0.0.0", () => {
    console.log(`claude-code-rc-mcp listening on :${listener.address().port}`);
    console.log(`OAuth issuer:        ${SERVER_URL}`);
    console.log("OAuth client:        run `node credentials.js` in this container for client_id and client_secret");
    console.log(`MCP endpoint:        ${SERVER_URL}/mcp (Streamable HTTP)`);
    console.log(`SSH target:          ${SSH_USER}@${SSH_HOST}:${SSH_PORT}`);
    console.log(`Projects base dir:   ${PROJECTS_BASE_DIR}`);
  });
}

// For the tests: the parts that need neither SSH nor a running server.
export {
  stripAnsi, extractSessionUrl, parseLive, parseJsonl, turnAfter, outcomeOf,
  startupDialog, TRUST_YES_SELECTED_RE, dialogMessage, untrustedMessage, trustedBy,
  archiveOutcome, serverArchiveOutcome, bridgeConnected, archiveLine, formatOutcome,
  expiryAction, flagReason, ago, liveStatusText,
  parseEngine, mainActivity, afterNotes, parseShells, parsePending, restoredDraft, clearDraftPairs,
  stillRunning, activitySections, activityOf, sectionMarker, splitSections, readPage,
  waitForReply, setExecForTests, parseYield, waitingInYield,
  compactEntry, progressItems, selectBlocks, buildProgress, activityLine, duration, awkEntries, awkRange, locate, httpErrorHandler,
  parseSince, formatSince, FROM_THE_PROMPT, promptKey, promptDigest, sentDigests, OFF, TS,
  renderShown, cutText, clip, waitBudget, stoppedStatusText, stoppedStatus, statusWords, pollTimeout, createMcpServer,
  MAX_PROGRESS_CHARS, MAX_CALL_MS, MAX_REPLY_CHARS, POLL_GRACE_MS, POLL_TIMEOUT_MS, MAX_READ_BYTES, BIG_LINE_BYTES, LOCAL_SCAN_BYTES,
};
