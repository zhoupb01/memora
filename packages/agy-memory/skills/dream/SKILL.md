---
name: dream
description: >-
  Curate shared long-term memory across pi, DeepSeek Harness, Claude Code, and
  Antigravity session transcripts. Activate when the user asks to run dream,
  /dream, or curate/clean up shared memory notes.
---

# Dream

Curate `~/.agents/memory` from recent pi, DeepSeek Harness, Claude Code, and Antigravity transcripts using the bundled script [dream-cli.js](../../lib/core/dream-cli.js).

## Steps

1. Resolve the absolute path to `../../lib/core/dream-cli.js` relative to this `SKILL.md` file.
2. Run `node <dream-cli.js>` (passing `--dry-run`, `--prune`, `--since YYYY-MM-DD`, or `--model <id>` when requested by the user; pass `--prune` when the user asks to prune, archive, or clean up stale notes across all projects even without new sessions). If the sandbox blocks reading `~/.pi`, `~/.dsh`, `~/.claude`, or `~/.gemini/antigravity` (`EPERM`), re-run that command outside the sandbox.
3. Report the command output clearly. Do not edit memory files directly unless the user asks after reviewing the report.
