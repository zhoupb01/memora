import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { localDate, writeDigest } from "./digest.js";
import { trackDreamChanges } from "./dream-changes.js";
import { withDreamLock } from "./dream-lock.js";
import { folderEntries, noteFiles } from "./index-file.js";
import { readResource, renderContract } from "./prompt.js";
import { resolveMemoryRoot, userHome } from "./root.js";
import { syncIndexes, writeAtomic } from "./sync.js";
import { collectTranscripts, dreamFollowupEnding } from "./transcripts.js";

export const defaultDreamModel = "google-ai-ultra/gemini-4-carbon";
export const dreamCommandDescription = "Dream — curate shared memory from pi, DeepSeek Harness, Claude Code, and Antigravity transcripts";
export const dreamCommandUsage = "Usage: /dream [--dry-run] [--prune] [--since YYYY-MM-DD] [--model <id>] [--resume <dir>]";
export const dreamCliUsage = "Usage: dream [--since <YYYY-MM-DD>] [--dry-run] [--prune] [--model <id>] [--resume <dir>] [--root <dir>]";

export function parseSince(since) {
  if (since === undefined) return undefined;
  const date = new Date(`${since}T00:00:00`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(since) || localDate(date) !== since) {
    throw new Error("--since must be a valid local date (YYYY-MM-DD)");
  }
  return date.getTime();
}

export function parseDreamArgs(args, { allowRoot = true, usage = dreamCliUsage } = {}) {
  const options = { dryRun: false, prune: false };
  const allowedStrings = new Set(["since", "model", "resume", ...(allowRoot ? ["root"] : [])]);

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) {
      throw new Error(usage);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);

    if (name === "dry-run" || name === "prune") {
      if (inline !== undefined) throw new Error(usage);
      options[name === "dry-run" ? "dryRun" : "prune"] = true;
      continue;
    }
    if (!allowedStrings.has(name)) {
      throw new Error(usage);
    }
    const value = inline !== undefined ? inline : args[++i];
    if (value === undefined || value.trim() === "" || (inline === undefined && value.startsWith("-"))) {
      throw new Error(usage);
    }
    options[name] = value;
  }

  if (options.since !== undefined) {
    parseSince(options.since);
  }
  return options;
}

function tokenizeInput(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const tokens = [];
  let current = "";
  let quote = null;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (quote) throw new Error(dreamCommandUsage);
  if (current) tokens.push(current);
  return tokens;
}

export function parseDreamCommandInput(rawInput = "") {
  try {
    const tokens = tokenizeInput(rawInput);
    const parsed = parseDreamArgs(tokens, { allowRoot: false, usage: dreamCommandUsage });
    const args = [];
    if (parsed.dryRun) args.push("--dry-run");
    if (parsed.prune) args.push("--prune");
    if (parsed.since) args.push("--since", parsed.since);
    if (parsed.model) args.push("--model", parsed.model);
    if (parsed.resume) args.push("--resume", parsed.resume);
    return { ok: true, args, options: parsed };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && error.message.startsWith("--since")
        ? error.message
        : dreamCommandUsage,
    };
  }
}

export function buildDreamFollowup({ script, root, args = [] }) {
  const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
  const argv = ["node", quote(script), "--root", quote(root), ...args.map((arg) => /^--?[a-z-]+$/.test(arg) ? arg : quote(arg))];
  return `Run \`${argv.join(" ")}\` with bash and report its output clearly. ${dreamFollowupEnding}`;
}

function runPi({ root, model, prompt, chunkFile }) {
  const result = spawnSync(
    "pi",
    [
      "-p", "--model", model, "--thinking", "high",
      "--no-session", "--no-context-files", "--no-extensions", "--no-mcp",
      "--no-skills", "--no-prompt-templates", "--tools", "read,edit,write,bash",
      "--", ...(chunkFile ? [`@${chunkFile}`] : []), prompt,
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error((result.stderr ?? "").trim() || `pi exited with status ${result.status ?? 1}`);
  }
  return result.stdout ?? "";
}

function resolveResumeDir(resume, home) {
  if (resume === undefined) return undefined;
  const expanded = resume === "~" ? home : /^~[/\\]/.test(resume) ? join(home, resume.slice(2)) : resume;
  const dir = resolve(expanded);
  if (!existsSync(dir)) throw new Error(`Resume directory not found: ${dir}`);
  return dir;
}

function saveCursor(path, cursor) {
  writeAtomic(path, `${JSON.stringify(cursor, null, 2)}\n`, 0o600);
}

function inspectStore(root, { sync = false } = {}) {
  const warnings = [];
  if (sync) {
    let errBuf = "";
    syncIndexes(root, {
      stdout: { write() {} },
      stderr: { write(chunk) { errBuf += chunk; } },
    });
    for (const line of errBuf.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) warnings.push(trimmed);
    }
  }
  const globalCount = noteFiles(join(root, "global")).length;
  const projects = folderEntries(join(root, "projects"))
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => name);
  const projectCounts = Object.fromEntries(
    projects.map((name) => [name, noteFiles(join(root, "projects", name)).length]),
  );
  const activeProjects = projects.filter((name) => projectCounts[name] > 0);
  const activeCounts = {
    global: globalCount,
    ...Object.fromEntries(activeProjects.map((name) => [name, projectCounts[name]])),
  };
  const totalNotes = globalCount + activeProjects.reduce((sum, name) => sum + projectCounts[name], 0);
  return { globalCount, projects, activeProjects, activeCounts, totalNotes, warnings };
}

function formatStoreHints(store) {
  const lines = [`Active note counts: ${JSON.stringify(store.activeCounts)}`];
  if (store.warnings.length) {
    lines.push("Index and link warnings:", ...store.warnings.map((w) => `- ${w}`));
  }
  return lines.join("\n");
}

export function dream(
  { root, since, dryRun = false, prune = false, model = defaultDreamModel, resume },
  runner = runPi,
  home = userHome(),
  { stdout = process.stdout, stderr = process.stderr } = {},
) {
  const start = parseSince(since);
  const resumeDir = resolveResumeDir(resume, home);
  const directory = join(root, ".dream");
  mkdirSync(directory, { recursive: true, mode: 0o700 });

  withDreamLock(join(directory, "lock"), () => {
    const cursorPath = join(directory, "cursor.json");
    const previous = start === undefined && existsSync(cursorPath)
      ? JSON.parse(readFileSync(cursorPath, "utf8"))
      : undefined;
    const { sessions, cursor, totals } = collectTranscripts(home, previous, start);
    const digest = writeDigest(root, directory, sessions, home);

    stdout.write(`Sessions: pi ${totals.pi}, DeepSeek Harness ${totals["DeepSeek Harness"]}, Claude Code ${totals["Claude Code"]}, Antigravity ${totals.Antigravity}\n`);
    const count = digest.chunks.length;
    stdout.write(`Size: ${digest.characters} characters, ${count} ${count === 1 ? "chunk" : "chunks"}\n`);
    stdout.write(`Digest: ${digest.path}\n`);
    if (dryRun) {
      if (prune) {
        const store = inspectStore(root, { sync: false });
        stdout.write(`Store: ${store.totalNotes} active notes (global ${store.globalCount}, ${store.activeProjects.length} active projects)\n`);
      }
      return;
    }

    let changes;
    try {
      const initialStore = inspectStore(root, { sync: false });
      if (!count && !(prune && initialStore.totalNotes > 0)) {
        syncIndexes(root, { stdout, stderr });
        saveCursor(cursorPath, cursor);
        if (!previous && start === undefined) {
          stdout.write(`Cursor initialized: ${Object.keys(cursor).length} transcripts\n`);
        }
        stdout.write("nothing new\n");
        return;
      }

      const finish = trackDreamChanges(root, join(digest.path, "backup"));
      const guide = readResource("DREAM.md").trimEnd();
      const contract = renderContract(root);
      const today = localDate(new Date());
      const reports = [];
      let canReuse = resumeDir !== undefined;
      let reused = 0;
      let chunksRun = 0;
      let pruneRan = false;

      try {
        let store = inspectStore(root, { sync: true });
        for (const [i, chunk] of digest.chunks.entries()) {
          const chunkName = basename(chunk.file);
          const reportFile = chunkName.replace(/^chunk-/, "report-");
          if (canReuse) {
            const prevChunk = join(resumeDir, chunkName);
            const prevReport = join(resumeDir, reportFile);
            if (
              existsSync(prevChunk) &&
              existsSync(prevReport) &&
              readFileSync(prevChunk).equals(readFileSync(chunk.file))
            ) {
              const savedReport = readFileSync(prevReport, "utf8").trim();
              if (savedReport) {
                writeFileSync(join(digest.path, reportFile), `${savedReport}\n`, { mode: 0o600 });
                reports.push(savedReport);
                reused++;
                continue;
              }
            }
            canReuse = false;
          }
          const prompt = `${guide}\nMemory root: ${root}\nDate: ${today}\nProject folders: ${JSON.stringify(store.projects)}\n` +
            `Projects in this chunk: ${JSON.stringify(chunk.projects)}\nChunk: ${chunk.file}\n` +
            `${formatStoreHints(store)}\n\n${contract}`;
          try {
            const report = runner({ root, model, prompt, chunkFile: chunk.file }).trim();
            if (!report) throw new Error("pi returned no report");
            writeFileSync(join(digest.path, reportFile), `${report}\n`, { mode: 0o600 });
            reports.push(report);
            chunksRun++;
            store = inspectStore(root, { sync: true });
          } catch (error) {
            throw new Error(`Dream chunk ${i + 1}/${count} failed: ${error instanceof Error ? error.message : error}`);
          }
        }

        if (prune) {
          store = inspectStore(root, { sync: true });
          if (store.totalNotes > 0) {
            const prunePrompt = `${guide}\nMemory root: ${root}\nDate: ${today}\nProject folders: ${JSON.stringify(store.projects)}\n` +
              `Projects to audit: ${JSON.stringify(store.activeProjects)}\n` +
              `Mode: full store prune across global and all active project folders.\n` +
              `${formatStoreHints(store)}\n\n${contract}`;
            try {
              const report = runner({ root, model, prompt: prunePrompt }).trim();
              if (!report) throw new Error("pi returned no report");
              writeFileSync(join(digest.path, "report-prune.md"), `${report}\n`, { mode: 0o600 });
              reports.push(report);
              pruneRan = true;
              syncIndexes(root, { quiet: true });
            } catch (error) {
              throw new Error(`Dream prune pass failed: ${error instanceof Error ? error.message : error}`);
            }
          }
        }

        syncIndexes(root, { stdout, stderr });
      } finally {
        changes = finish();
      }
      const { counts, backupPath } = changes;
      saveCursor(cursorPath, cursor);
      if (reused > 0) {
        stdout.write(`Reused chunks: ${reused}\n`);
      }
      stdout.write(`Chunks run: ${chunksRun}\n`);
      if (pruneRan) {
        stdout.write("Prune pass: 1\n");
      }
      stdout.write(`Notes: ${counts.added} added, ${counts.changed} changed, ${counts.moved} moved, ${counts.deleted} deleted\n`);
      if (backupPath) {
        stdout.write(`Backups: ${backupPath}\n`);
      }
      stdout.write(`${reports.join("\n\n")}\n`);
    } catch (error) {
      const backups = changes?.backupPath ? `\nBackups: ${changes.backupPath}` : "";
      throw new Error(`${error instanceof Error ? error.message : error}\nDigest: ${digest.path}${backups}`);
    }
  });
}

export function runDreamCLI(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const parsed = parseDreamArgs(argv);
    const root = resolveMemoryRoot(parsed.root);
    dream(
      {
        root,
        since: parsed.since,
        dryRun: parsed.dryRun,
        prune: parsed.prune,
        model: parsed.model ?? defaultDreamModel,
        resume: parsed.resume,
      },
      undefined,
      undefined,
      io,
    );
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
}
