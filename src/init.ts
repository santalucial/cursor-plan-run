/**
 * Install the session-sized plan Cursor rule, workspace-integrity rule + hooks,
 * and the run-plan agent skill.
 *
 * Sources ship with the package (`templates/`, `skills/`) and are resolved
 * relative to this module so both `tsx` (src/) and published `dist/` work.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type InitFileStatus = 'written' | 'skipped'

export type InitResult = {
  rulePath: string
  skillPath: string
  integrityRulePath: string
  hookScriptPath: string
  hookPyPath: string
  hooksJsonPath: string
  rule: InitFileStatus
  skill: InitFileStatus
  integrityRule: InitFileStatus
  hookScript: InitFileStatus
  hookPy: InitFileStatus
  hooksJson: InitFileStatus
}

export type InitOptions = {
  /** Target project root (default: process.cwd()). */
  cwd: string
  /** Overwrite existing rule/skill/hook files. */
  force?: boolean
}

const RULE_REL = join('.cursor', 'rules', 'plan-mode-new-chat.mdc')
const INTEGRITY_RULE_REL = join('.cursor', 'rules', 'workspace-integrity.mdc')
const SKILL_REL = join('.cursor', 'skills', 'run-plan', 'SKILL.md')
const HOOK_SH_REL = join('.cursor', 'hooks', 'protect-workspace.sh')
const HOOK_PY_REL = join('.cursor', 'hooks', 'protect-workspace.py')
const HOOKS_JSON_REL = join('.cursor', 'hooks.json')
const PROTECT_MARKER = 'protect-workspace.sh'

/** Package root: parent of `src/` or `dist/`. */
function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

function templateRulePath(): string {
  return join(packageRoot(), 'templates', 'plan-mode-new-chat.mdc')
}

function templateIntegrityRulePath(): string {
  return join(packageRoot(), 'templates', 'workspace-integrity.mdc')
}

function templateSkillPath(): string {
  return join(packageRoot(), 'skills', 'run-plan', 'SKILL.md')
}

function templateHookShPath(): string {
  return join(packageRoot(), 'templates', 'hooks', 'protect-workspace.sh')
}

function templateHookPyPath(): string {
  return join(packageRoot(), 'templates', 'hooks', 'protect-workspace.py')
}

function templateHooksJsonPath(): string {
  return join(packageRoot(), 'templates', 'hooks.json')
}

/**
 * Copy `src` → `dest`. If dest exists and `force` is false, return `skipped`.
 * Creates parent directories as needed.
 */
function installFile(
  src: string,
  dest: string,
  force: boolean,
): InitFileStatus {
  if (!existsSync(src)) {
    throw new Error(`Missing package asset: ${src}`)
  }
  if (existsSync(dest) && !force) {
    return 'skipped'
  }
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(src, dest)
  return 'written'
}

function isProtectEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false
  const command = (entry as { command?: unknown }).command
  return typeof command === 'string' && command.includes(PROTECT_MARKER)
}

function mergeHookEvent(
  existing: unknown,
  addition: unknown,
  force: boolean,
): { list: unknown[]; changed: boolean } {
  const list = Array.isArray(existing) ? [...existing] : []
  const idx = list.findIndex(isProtectEntry)
  if (idx === -1) {
    list.push(addition)
    return { list, changed: true }
  }
  if (force && JSON.stringify(list[idx]) !== JSON.stringify(addition)) {
    list[idx] = addition
    return { list, changed: true }
  }
  return { list, changed: false }
}

/**
 * Write or merge `protect-workspace` entries into `.cursor/hooks.json`.
 * Other hooks are left in place. `--force` replaces our entries if they differ.
 */
function installHooksJson(dest: string, force: boolean): InitFileStatus {
  const src = templateHooksJsonPath()
  if (!existsSync(src)) {
    throw new Error(`Missing package asset: ${src}`)
  }
  const template = JSON.parse(readFileSync(src, 'utf8')) as {
    version?: number
    hooks?: Record<string, unknown>
  }
  const templateHooks = template.hooks ?? {}

  if (!existsSync(dest)) {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, `${JSON.stringify(template, null, 2)}\n`, 'utf8')
    return 'written'
  }

  let existing: { version?: number; hooks?: Record<string, unknown> }
  try {
    existing = JSON.parse(readFileSync(dest, 'utf8')) as typeof existing
  } catch {
    if (!force) return 'skipped'
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, `${JSON.stringify(template, null, 2)}\n`, 'utf8')
    return 'written'
  }

  const hooks = { ...(existing.hooks ?? {}) }
  let changed = false
  for (const event of ['beforeShellExecution', 'preToolUse'] as const) {
    const addition = Array.isArray(templateHooks[event])
      ? (templateHooks[event] as unknown[])[0]
      : undefined
    if (addition === undefined) continue
    const merged = mergeHookEvent(hooks[event], addition, force)
    hooks[event] = merged.list
    if (merged.changed) changed = true
  }

  if (!changed) return 'skipped'

  const next = {
    ...existing,
    version: existing.version ?? template.version ?? 1,
    hooks,
  }
  writeFileSync(dest, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return 'written'
}

/**
 * Write the session-sized plan rule, workspace-integrity rule + hooks, and
 * `.cursor/skills/run-plan/SKILL.md` under `cwd`.
 *
 * Existing files are left alone unless `force` is true (other files may still
 * be written). `hooks.json` is merged so unrelated hooks are preserved.
 */
export function initPlanRun(options: InitOptions): InitResult {
  const cwd = options.cwd
  const force = options.force === true
  const rulePath = join(cwd, RULE_REL)
  const skillPath = join(cwd, SKILL_REL)
  const integrityRulePath = join(cwd, INTEGRITY_RULE_REL)
  const hookScriptPath = join(cwd, HOOK_SH_REL)
  const hookPyPath = join(cwd, HOOK_PY_REL)
  const hooksJsonPath = join(cwd, HOOKS_JSON_REL)

  const rule = installFile(templateRulePath(), rulePath, force)
  const skill = installFile(templateSkillPath(), skillPath, force)
  const integrityRule = installFile(
    templateIntegrityRulePath(),
    integrityRulePath,
    force,
  )
  const hookScript = installFile(templateHookShPath(), hookScriptPath, force)
  const hookPy = installFile(templateHookPyPath(), hookPyPath, force)
  const hooksJson = installHooksJson(hooksJsonPath, force)

  return {
    rulePath,
    skillPath,
    integrityRulePath,
    hookScriptPath,
    hookPyPath,
    hooksJsonPath,
    rule,
    skill,
    integrityRule,
    hookScript,
    hookPy,
    hooksJson,
  }
}

/** Read package template bytes (for tests / verification). */
export function readInitTemplates(): {
  rule: string
  skill: string
  integrityRule: string
  hooksJson: string
} {
  return {
    rule: readFileSync(templateRulePath(), 'utf8'),
    skill: readFileSync(templateSkillPath(), 'utf8'),
    integrityRule: readFileSync(templateIntegrityRulePath(), 'utf8'),
    hooksJson: readFileSync(templateHooksJsonPath(), 'utf8'),
  }
}
