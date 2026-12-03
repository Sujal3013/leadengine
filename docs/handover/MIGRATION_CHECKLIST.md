# Migration checklist

Related: [SETUP_GUIDE.md](SETUP_GUIDE.md) · [CURRENT_STATUS.md](CURRENT_STATUS.md) · [NEXT_STEPS.md](NEXT_STEPS.md) · root `CLAUDE.md`

Tick each box. Items marked *(unverified)* were not tested on a second machine.

## 1. Before you start (old Mac)
- [ ] No run is going: no `output/*.xlsx.lock` files, workbooks closed in Excel.
- [ ] The daily launchd job is NOT installed on the old Mac (it never was; if it is, run
      `launchctl bootout gui/$(id -u)/com.harish.leadengine.daily`) — two machines must not
      write the same Google Sheet.
- [ ] Optional: `npm test` passes on the old Mac (57/57) as a baseline.

## 2. Files to transfer

| Path | Transfer? | Why |
|---|---|---|
| `~/leadengine/src/`, `test/`, `scripts/`, `lib/`, `inputs/` | ✅ | the application |
| `package.json`, `package-lock.json`, `tsconfig.json`, `.gitignore` | ✅ | build/deps |
| `README.md`, `docs/KNOWLEDGE_BASE.md`, `CLAUDE.md`, `docs/handover/` | ✅ | documentation |
| `.env` | ✅ **privately** (AirDrop / USB / encrypted archive; never chat or email) | all keys + `SHEET_SECRET` (must match the sheet's pinned secret) |
| `.env.example` | ✅ | template |
| `output/*.xlsx` | ✅ | the only copy of judged posts, plans, leads, spend history |
| `output/jobs-leads.json`, `output/jobs-leads.v1.json` | ✅ | jobs already judged (prevents paying again) and weak-row marking |
| `output/run-*.log`, `output/jobs-probe.json` | optional | history only |
| `output/sheet-webapp.gs` | ❌ | obsolete, contains the secret — leave behind (delete later with Harish's OK) |
| `node_modules/` | ❌ | reinstall with `npm ci` |
| `.DS_Store` | ❌ | |

One way (keeps permissions):
```bash
cd ~ && tar --exclude='leadengine/node_modules' --exclude='leadengine/output/sheet-webapp.gs' \
  -czf leadengine-transfer.tgz leadengine
# move the archive privately; on the new Mac:
cd ~ && tar -xzf leadengine-transfer.tgz && chmod 600 ~/leadengine/.env
```
The archive contains `.env` and personal lead data: delete it from any intermediate place after use.

## 3. Configuration to recreate on the new Mac
- [ ] Node 24 at `~/.local/node` + PATH line in `~/.zshrc` (SETUP_GUIDE §1).
- [ ] `cd ~/leadengine && npm ci`.
- [ ] `.env` present, `chmod 600 .env`; keys show "set" with the awk check (SETUP_GUIDE §4).
- [ ] If the home folder is not `/Users/hari`: edit `scripts/ops/com.harish.leadengine.daily.plist` (3 paths).
- [ ] Project not under Desktop/Documents/Downloads.
- [ ] Apify monthly usage limit raised (account setting, not machine) — `node scripts/ops/apify-usage.ts`.
- [ ] Install launchd job (Harish runs the command in SETUP_GUIDE §7).
- [ ] Nothing to do on Google's side: the Apps Script deployment and its pinned secret are unchanged.
- [ ] Planned only: `WHATSAPP_PHONE`, `CALLMEBOT_APIKEY` when alerts are built.

## 4. Conversation history and Claude memory backup

| What | Old-Mac path | Notes |
|---|---|---|
| Main project session (raw transcript) | `~/.claude/projects/-Users-hari/270cad18-5a04-4b11-a97e-cab6694c92d4.jsonl` (~20 MB) | The full history, including parts hidden by compaction |
| Its sub-agents and tool outputs | `~/.claude/projects/-Users-hari/270cad18-5a04-4b11-a97e-cab6694c92d4/` | `subagents/`, `tool-results/` |
| Claude memory | `~/.claude/projects/-Users-hari/memory/` (`MEMORY.md` + notes, incl. `leadengine-project.md`, `linkedin-lead-machine.md`, `harish-secrets-handling.md`, `harish-language-preference.md`, `mac-node-install.md`) | Holds preferences used across all projects |
| Global instructions | `~/.claude/CLAUDE.md` | Shopify rules + machine notes (Node, no brew) |
| Skills | `~/.claude/skills/` | Not needed for leadengine; other projects use them |

- [ ] Copy the files above into a private backup (they contain lead names and business details).
- [ ] On the new Mac, copy `memory/` and `~/.claude/CLAUDE.md` to the same places.
  The projects folder name comes from the working directory (`/Users/hari` → `-Users-hari`);
  if the home path differs, the folder name differs. *(unverified: whether Claude Code
  `/resume` will list a transcript copied from another machine.)* Do not rely on resume:
  the handover docs are written so a fresh session needs no transcript.
- [ ] Update `~/.claude/CLAUDE.md` "This machine" notes if the new Mac has Homebrew/python3.
- [ ] Not on disk (cannot be backed up from here): the Aug 2026 leadmachine sessions, the
  ChatGPT conversation (PDF copy: `~/Downloads/Chat GPT.pdf` — copy it), and claude.ai
  artifacts (they live online: brief https://claude.ai/artifact/1nE37DaoYydE4nXZh9ALpa,
  playbook https://claude.ai/artifact/JQBRGg6do2Pxdvs7pLKWey).
- [ ] Copy `~/Desktop/LinkedIn Lead Engine - Project Brief.docx` if wanted.

## 5. Verification (new Mac)
Run in order; stop at the first failure.
- [ ] `node -v` → v24.x
- [ ] `npm test` → `tests 57 … pass 57`
- [ ] `npx tsc` → exit 0, no output
- [ ] `node src/cli.ts list` → 3 workbooks incl. `looking-for-a-meta-ads-freelan_any_91a557c2.xlsx` with 17 leads
- [ ] `node scripts/analysis/scorecard.ts output/looking-for-a-meta-ads-freelan_any_91a557c2.xlsx` → last line starts `verdicts: excluded_location 612, off_topic 274, …, keep 17` (checked on the old Mac, 25 Nov)
- [ ] `jq '[.jobs[]|select(.verdict=="keep")]|length' output/jobs-leads.json` → 93
- [ ] `node src/cli.ts sync` → "Leads 0 new … Posts 0 new" (nothing new, proves URL + secret work)
- [ ] `node scripts/ops/apify-usage.ts` → no "LIMIT REACHED"
- [ ] `bash scripts/ops/daily.sh` once → `output/daily-<date>.log` ends with `== … done`, new rows (if any) in the sheet's Sync Log
- [ ] launchd: `launchctl print gui/$(id -u)/com.harish.leadengine.daily` shows the job; next morning a new `output/daily-<date>.log` exists
- [ ] Old Mac: confirm no job runs there.

## 6. After migration
- [ ] `git init` + private remote (ask Harish), `.gitignore` already excludes `output/` and `.env`.
- [ ] Continue with [NEXT_STEPS.md](NEXT_STEPS.md) §1 item 6 (3-day report).
