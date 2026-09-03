---
name: run-plan
description: >
  Run a Cursor plan unattended with plan-run (sequential todos, finish notification).
  USE WHEN the user asks to run a Cursor plan unattended, sequentially, overnight,
  with a finish notification, or mentions plan-run / plan:run / cursor-plan-run.
---

# Run a Cursor plan unattended

Invoke the `plan-run` CLI. Do **not** execute plan todos in the current chat, invent
flags, or wrap the runner in a new script.

## When to use

- User wants a Cursor `*.plan.md` run unattended, sequentially, overnight, or with a finish ping
- User mentions `plan-run`, `plan:run`, or `cursor-plan-run`

## Prerequisite: session-sized plans

Each todo runs in a **fresh** local agent session (no prior chat history). Plans must
be self-contained and session-sized.

If `.cursor/rules/plan-mode-new-chat.mdc` is missing, run `plan-run --init` first (or
`npx cursor-plan-run -- --init`) and tell the user to keep plan todos session-sized.
`--init` also installs the workspace-integrity rule and protect-workspace hooks.

## How to invoke

From the project cwd:

```bash
npx cursor-plan-run -- path/to/feature.plan.md
# after global install:
plan-run path/to/feature.plan.md
```

### Flags

| Flag | Purpose |
|------|---------|
| `--dry-run` | Parse, pick models, and list tasks only |
| `--model <id\|auto-pick>` | Fixed model or per-task auto-pick (default) |
| `--no-commit` | Do not git-commit after each successful task |
| `--no-push` | Do not git-push after each commit (commits still happen) |
| `--no-notify` | Skip finish sound, banner, and phone relay |
| `--no-review` | Skip wrap-up Bugbot review and fixer after all todos complete |
| `--no-hooks` | Skip `.plan-run.json` `onComplete` after each task |
| `--no-archive` | Keep the plan file in place after all todos complete |
| `--from <todo-id>` | Start at this todo id (inclusive) |
| `--status <list>` | Comma statuses to run (default: pending,in-progress,error) |
| `--continue-on-error` | Keep going after a failed task |
| `--notify-test` | Send a test desktop + phone alert and exit |
| `--cwd <path>` | Workspace root for the local agent (default: process.cwd()) |
| `--init` | Install the session-sized plan rule, workspace-integrity rule + hooks, and this skill |
| `--force` | With `--init`, overwrite existing rule/skill/hook files |
| `-h`, `--help` | Show help |

Resume by re-running the same command (completed todos are skipped).

If the workspace has `.plan-run.json` with `onComplete` / `hooks.onComplete` (e.g. `npm test`), the runner executes that command after each task and follow-ups on the same agent when it fails. Mention `--no-hooks` only if the user asked to skip it.

If the workspace has `.plan-run.json` with `onComplete` (e.g. `"npm test"`), each task is gated on that command. The agent is told to run it, the runner re-runs it after the agent stops, and on failure the same agent gets a follow-up with the output. Skip with `--no-hooks`.

## Environment

| Variable | Notes |
|----------|-------|
| `CURSOR_API_KEY` | **Required** for real runs (https://cursor.com/dashboard/api) |
| `CURSOR_MODEL` | Optional fixed model; same as `--model` |
| `PLAN_RUN_NOTIFY=0` | Same as `--no-notify` |
| `PLAN_RUN_REVIEW=0` | Same as `--no-review` |
| `PLAN_RUN_HOOKS=0` | Same as `--no-hooks` |
| `PLAN_RUN_PUSH=0` | Same as `--no-push` |
| `PLAN_RUN_NTFY_TOPIC` | ntfy topic for phone push |
| `PLAN_RUN_NTFY_SERVER` | ntfy server (default https://ntfy.sh) |
| `PLAN_RUN_NTFY_TOKEN` | Optional ntfy access token |
| `PLAN_RUN_TELEGRAM_CHAT_ID` | Telegram chat id for a phone ping |
| `PLAN_RUN_TELEGRAM_BOT_TOKEN` | Optional; falls back to `TELEGRAM_BOT_TOKEN` |

## Alternate skill install

```bash
npx skills add lucasantalucia/cursor-plan-run@run-plan
```
