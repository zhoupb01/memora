import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

export const dreamFollowupEnding = "Do not edit memory files directly unless the user asks after reviewing the report.";

const sources = {
  pi: [".pi", "agent", "sessions", "*", "*.jsonl"],
  "DeepSeek Harness": [".dsh", "sessions", "*", "*", "session.v4.jsonl.zstd"],
  "Claude Code": [".claude", "projects", "*", "*.jsonl"],
  Antigravity: [".gemini", "antigravity", "brain", "*", ".system_generated", "logs", "transcript.jsonl"],
};

const agyUserRequestPattern = /^<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>(?=\r?\n<[A-Z_]+>|\s*$)/;

function timestamp(value) {
  return value === undefined ? NaN : new Date(value).getTime();
}

function conversation(host, row) {
  if (host === "pi" && row.type === "message") return row.message;
  if (host === "DeepSeek Harness") {
    if (row.type === "user/message" && row.data?.source?.kind === "user") {
      return { role: "user", content: row.data.content };
    }
    if (row.type === "assistant/message") {
      return { role: "assistant", content: row.data?.message?.content };
    }
  }
  if (host === "Claude Code" && !row.isSidechain && !row.isMeta) {
    if (row.type === "assistant" || (row.type === "user" && typeof row.origin === "object" && row.origin?.kind === "human")) {
      return { role: row.type, content: row.message?.content };
    }
  }
  if (host === "Antigravity") {
    if (row.type === "USER_INPUT" && row.source === "USER_EXPLICIT" && typeof row.content === "string") {
      const match = agyUserRequestPattern.exec(row.content);
      return { role: "user", content: match ? match[1] : row.content };
    }
    if (row.type === "PLANNER_RESPONSE" && row.source === "MODEL" && typeof row.content === "string") {
      return { role: "assistant", content: row.content };
    }
  }
  return undefined;
}

function loadAntigravityMetadata(home) {
  const dbPath = join(home, ".gemini", "antigravity", "conversation_summaries.db");
  if (!statSync(dbPath, { throwIfNoEntry: false })?.isFile()) return new Map();
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      "SELECT conversation_id, workspace_uris, parent_conversation_id, nesting_depth FROM conversation_summaries",
    ).all();
    const meta = new Map();
    for (const row of rows) {
      let cwd;
      if (typeof row.workspace_uris === "string" && row.workspace_uris) {
        try {
          const uris = JSON.parse(row.workspace_uris);
          const first = Array.isArray(uris) ? uris.find((u) => typeof u === "string" && u) : undefined;
          if (first) cwd = first.startsWith("file://") ? fileURLToPath(first) : first;
        } catch {
          // Ignore malformed workspace_uris JSON.
        }
      }
      const subagent = Boolean(row.parent_conversation_id) || Number(row.nesting_depth) > 0;
      meta.set(row.conversation_id, { cwd, subagent });
    }
    return meta;
  } finally {
    db.close();
  }
}

function visibleText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function matchSegment(pattern, name) {
  if (pattern === "*") return true;
  if (pattern.startsWith("*.")) return name.endsWith(pattern.slice(1));
  return pattern === name;
}

function scanPattern(home, segments) {
  let current = [home];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const last = i === segments.length - 1;
    const hasWildcard = seg.includes("*");
    const next = [];
    for (const dir of current) {
      if (!hasWildcard) {
        const candidate = join(dir, seg);
        const info = statSync(candidate, { throwIfNoEntry: false });
        if (!info) continue;
        if (last ? info.isFile() : info.isDirectory()) next.push(candidate);
        continue;
      }
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
        continue;
      }
      for (const entry of entries) {
        if (!matchSegment(seg, entry.name)) continue;
        const candidate = join(dir, entry.name);
        const info = entry.isSymbolicLink() ? statSync(candidate, { throwIfNoEntry: false }) : entry;
        if (last ? info?.isFile() : info?.isDirectory()) next.push(candidate);
      }
    }
    current = next;
    if (!current.length) break;
  }
  return current.sort();
}

function inspectTranscript(host, path, after, since, meta) {
  const bytes = readFileSync(path);
  const input = (host === "DeepSeek Harness" ? zstdDecompressSync(bytes) : bytes).toString("utf8");
  let records = 0;
  let cwd = meta?.cwd;
  let start = NaN;
  let skip = Boolean(meta?.subagent);
  let sawUser = false;
  let firstUser = true;
  const turns = [];
  for (const match of input.matchAll(/[^\n]+/g)) {
    if (!match[0].trim()) continue;
    let row;
    try {
      row = JSON.parse(match[0]);
    } catch {
      // A writer may still be appending the final record; don't count it yet.
      if (match.index + match[0].length === input.length) break;
      throw new Error(`${path}: invalid JSONL record ${records + 1}`);
    }
    records++;
    if (skip || after === Infinity) continue;
    if ((host === "pi" || host === "DeepSeek Harness") && records === 1 && row.type === "session") {
      cwd = row.cwd;
      start = timestamp(row.timestamp ?? row.createdAt);
      skip = host === "DeepSeek Harness" && row.origin === "subagent";
    }
    const message = conversation(host, row);
    const role = message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const time = timestamp(row.time ?? row.timestamp ?? row.created_at);
    cwd ??= row.cwd;
    if (!Number.isFinite(start) && Number.isFinite(time)) start = time;
    const visible = visibleText(message?.content);
    const text = (role === "user"
      ? visible.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/g, "")
      : visible).trim();
    if (!text) continue;
    if (host === "DeepSeek Harness" && role === "user" && text.startsWith("Run `node ") && text.endsWith(dreamFollowupEnding)) continue;
    if (role === "user") sawUser = true;
    if (role === "user" && firstUser) {
      firstUser = false;
      if (text.startsWith("<file name=")) {
        skip = true;
        continue;
      }
    }
    if (since === undefined ? records <= after : !(time >= since)) continue;
    const cut = "\n[truncated]";
    turns.push({ role, text: text.length <= 2000 ? text : text.slice(0, 2000 - cut.length) + cut });
  }
  if (host === "Antigravity" && !sawUser) skip = true;
  const directory = cwd ? resolve(cwd) : "";
  const temporary = ["/tmp", "/private/tmp"].some((prefix) => directory === prefix || directory.startsWith(prefix + sep));
  return {
    records,
    session: !skip && !temporary && turns.length > 0 ? { host, cwd: directory, start, turns } : undefined,
  };
}

export function collectTranscripts(home, previous, since) {
  const cursor = {};
  const sessions = [];
  const totals = { pi: 0, "DeepSeek Harness": 0, "Claude Code": 0, Antigravity: 0 };
  for (const host of Object.keys(sources)) {
    const paths = scanPattern(home, sources[host]);
    let agyMeta;
    for (const path of paths) {
      const { size, mtimeMs: mtime } = statSync(path);
      const last = previous?.[path];
      if (since === undefined && last?.size === size && last.mtime === mtime) {
        cursor[path] = last;
        continue;
      }
      const after = last && size < last.size ? 0 : (last?.records ?? 0);
      const baseline = since === undefined && !previous;
      let meta;
      if (host === "Antigravity" && !baseline) {
        agyMeta ??= loadAntigravityMetadata(home);
        meta = agyMeta.get(basename(dirname(dirname(dirname(path)))));
      }
      let { records, session } = inspectTranscript(host, path, baseline ? Infinity : after, since, meta);
      if (since === undefined && records < after) {
        ({ records, session } = inspectTranscript(host, path, 0, since, meta));
      }
      cursor[path] = { size, mtime, records };
      if (session) {
        totals[host]++;
        sessions.push(session);
      }
    }
  }
  sessions.sort((a, b) => (a.start || 0) - (b.start || 0));
  return { sessions, cursor, totals };
}
