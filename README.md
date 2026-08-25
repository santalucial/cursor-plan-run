# cursor-plan-run

> Unattended sequential execution of Cursor plans with finish notifications.

[![CI](https://github.com/lucasantalucia/cursor-plan-run/actions/workflows/ci.yml/badge.svg)](https://github.com/lucasantalucia/cursor-plan-run/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/cursor-plan-run.svg)](https://www.npmjs.com/package/cursor-plan-run)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

```bash
# Run directly with npx:
npx cursor-plan-run -- path/to/feature.plan.md

# Or install globally:
npm install -g cursor-plan-run
plan-run path/to/feature.plan.md --dry-run
```

---

## Why cursor-plan-run?

Running a complex, multi-step Cursor plan interactively inside a single chat window quickly leads to context degradation, forgotten constraints, and agent exhaustion.

**`plan-run` enables unattended execution:**
1. You write a `*.plan.md` in Plan mode where each todo is **session-sized**.
2. Start `plan-run` and walk away.
3. Each todo runs in a **fresh local `@cursor/sdk` agent session** with zero prior chat history contamination.
4. Each successful step is automatically git-committed.
5. When the run completes (or if a task fails), you receive a **desktop notification & chime** plus an optional **phone push notification** (via [ntfy](https://ntfy.sh) or Telegram).
6. If interrupted or failed, simply re-run the exact same command to **resume** from where it left off.

```mermaid
flowchart LR
  initCmd["plan-run --init"]
  cursorRule[".cursor/rules/plan-mode-new-chat.mdc"]
  agentSkill[".cursor/skills/run-plan/SKILL.md"]
  planFile["session-sized plan.md"]
  runner["plan-run unattended"]
  notify["desktop plus ntfy/Telegram"]
  initCmd --> cursorRule --> planFile --> runner --> notify
  initCmd --> agentSkill
  agentSkill -->|"agent invokes CLI"| runner
```

---

## The Two Pillars: Rule & Skill

For unattended execution to succeed reliably, two things are essential:

1. **Session-Sized Plan Rule** (`.cursor/rules/plan-mode-new-chat.mdc`):
   Because each todo runs in a fresh agent session, plans must be self-contained handoffs (explicit file paths, clear done criteria, no "as we discussed earlier" assumptions).
2. **Agent Skill** (`.cursor/skills/run-plan/SKILL.md`):
   Teaches Cursor agents in your project to invoke the `plan-run` CLI when you request overnight, unattended, or sequential execution instead of attempting to execute every step in the current chat.

### Initialize your project

Run `--init` to install both the Cursor rule and the agent skill into your target workspace:

```bash
# In your project root:
npx cursor-plan-run -- --init

# Or point to a specific directory:
npx cursor-plan-run -- --init --cwd /path/to/project

# Overwrite existing rule/skill files:
npx cursor-plan-run -- --init --force
```

You can also install the skill via [skills.sh](https://skills.sh):

```bash
npx skills add lucasantalucia/cursor-plan-run@run-plan
```

---

## Quickstart & Usage

### 1. Set your API Key

Get an API key from the [Cursor Dashboard](https://cursor.com/dashboard/api):

```bash
export CURSOR_API_KEY="key_..."
# Or add CURSOR_API_KEY to your project's .env file (automatically loaded via dotenv)
```

### 2. Run a Plan

```bash
# Dry-run: inspect todos and auto-selected models without running agents
plan-run .cursor/plans/feature.plan.md --dry-run

# Run unattended
plan-run .cursor/plans/feature.plan.md

# Resume an interrupted or failed run (same command)
plan-run .cursor/plans/feature.plan.md

# Start from a specific todo id
plan-run .cursor/plans/feature.plan.md --from implement-auth

# Pin a specific model instead of auto-picking
plan-run .cursor/plans/feature.plan.md --model composer-2.5

# Test your finish notification (desktop sound + phone alert)
plan-run --notify-test
```

---

## Runner Behavior & Defaults

- **Auto-Picked Models**: Unless overridden with `--model`, each task dynamically selects the optimal model from your available catalog (`Cursor.models.list()`) based on task complexity.
- **Per-Task Commits**: After each successful task, creates a git commit: `plan(<plan-name>): <task-id> - <task-content>`. (Disable with `--no-commit`).
- **Resuming & Retries**: Reads status directly from the plan frontmatter. Skips `completed` todos, and executes `pending`, `in-progress`, and `error` tasks.
- **Automatic Archiving**: When all todos are completed, moves the plan file to a sibling `archived/` folder (e.g. `.cursor/plans/my-plan.plan.md` → `.cursor/plans/archived/my-plan.plan.md`) and commits the archive move. (Disable with `--no-archive`).
- **Ripgrep Auto-Configuration**: Automatically resolves and seeds `CURSOR_RIPGREP_PATH` from `@cursor/sdk` platform binaries or local Cursor installations to prevent search failures.
- **Finish Alerts & Phone Relay**:
  - **macOS**: Notification Center banner + sound (Glass on success, Basso on failure).
  - **Phone push**: Relay alerts to iOS/Android using **ntfy** or **Telegram**. Dry runs and empty resumes stay silent.

---

## Phone Notifications Setup

Add these optional variables to your project's `.env` or shell profile:

### Option A: ntfy (Recommended)

1. Install the [ntfy app](https://ntfy.sh/app) (iOS / Android).
2. Subscribe to a topic name of your choice (e.g. `my-private-builds-xyz123`).
3. Set the env var:
   ```bash
   PLAN_RUN_NTFY_TOPIC=my-private-builds-xyz123
   # Optional custom server:
   # PLAN_RUN_NTFY_SERVER=https://ntfy.sh
   # PLAN_RUN_NTFY_TOKEN=tk_...
   ```

### Option B: Telegram

1. Create a bot with [@BotFather](https://t.me/botfather) or use an existing bot token.
2. Get your numeric chat ID from [@userinfobot](https://t.me/userinfobot).
3. Set the env vars:
   ```bash
   PLAN_RUN_TELEGRAM_BOT_TOKEN=123456:ABC-DEF...   # or TELEGRAM_BOT_TOKEN
   PLAN_RUN_TELEGRAM_CHAT_ID=123456789
   ```

Test your notification setup anytime with:

```bash
plan-run --notify-test
```

---

## CLI Options

| Flag | Description | Default |
|------|-------------|---------|
| `<plan.plan.md>` | Path to Cursor plan file | *(positional)* |
| `--dry-run` | Parse, pick models, and list tasks without executing | `false` |
| `--model <id\|auto-pick>` | Specific model ID or auto-pick per task | `auto-pick` |
| `--from <todo-id>` | Start execution at this todo ID (inclusive) | *(start of plan)* |
| `--status <list>` | Comma-separated statuses to execute | `pending,in-progress,error` |
| `--cwd <path>` | Workspace root for the agent session | `process.cwd()` |
| `--no-commit` | Disable automatic git commit after each task | `false` |
| `--no-archive` | Keep plan file in place after all todos complete | `false` |
| `--no-update-plan` | Do not update status in the `.plan.md` file | `false` |
| `--no-notify` | Skip desktop chime, banner, and phone relay | `false` |
| `--continue-on-error` | Keep running remaining tasks if a task fails | `false` |
| `--notify-test` | Send a test desktop + phone alert and exit | `false` |
| `--init` | Install session-sized plan rule and agent skill | `false` |
| `--force` | Overwrite existing files when using `--init` | `false` |
| `-h, --help` | Show CLI help text | |

---

## Environment Variables

| Variable | Description |
|----------|-------------|
| `CURSOR_API_KEY` | **Required** Cursor API key ([Dashboard](https://cursor.com/dashboard/api)) |
| `CURSOR_MODEL` | Default model override (same as `--model`) |
| `CURSOR_RIPGREP_PATH` | Absolute path to `rg` binary (auto-detected if unset) |
| `PLAN_RUN_NOTIFY` | Set to `0` to disable notifications (same as `--no-notify`) |
| `PLAN_RUN_NTFY_TOPIC` | ntfy topic for phone push notifications |
| `PLAN_RUN_NTFY_SERVER` | ntfy server URL (default: `https://ntfy.sh`) |
| `PLAN_RUN_NTFY_TOKEN` | Optional auth token for private ntfy topics |
| `PLAN_RUN_TELEGRAM_CHAT_ID` | Telegram chat ID for phone alerts |
| `PLAN_RUN_TELEGRAM_BOT_TOKEN` | Telegram Bot token (falls back to `TELEGRAM_BOT_TOKEN`) |
| `TELEGRAM_BOT_TOKEN` | Fallback Telegram Bot token |

---

## Requirements

- **Node.js**: `^22.13.0` or higher
- **Cursor API Key**: [cursor.com/dashboard/api](https://cursor.com/dashboard/api)

---

## License

[MIT](LICENSE) © Luca Santalucia
