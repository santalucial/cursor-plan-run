/**
 * Install the session-sized plan Cursor rule and the run-plan agent skill.
 *
 * Sources ship with the package (`templates/`, `skills/`) and are resolved
 * relative to this module so both `tsx` (src/) and published `dist/` work.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export type InitFileStatus = 'written' | 'skipped'

export type InitResult = {
  rulePath: string
  skillPath: string
  rule: InitFileStatus
  skill: InitFileStatus
}

export type InitOptions = {
  /** Target project root (default: process.cwd()). */
  cwd: string
  /** Overwrite existing rule/skill files. */
  force?: boolean
}

const RULE_REL = join('.cursor', 'rules', 'plan-mode-new-chat.mdc')
const SKILL_REL = join('.cursor', 'skills', 'run-plan', 'SKILL.md')

/** Package root: parent of `src/` or `dist/`. */
function packageRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

function templateRulePath(): string {
  return join(packageRoot(), 'templates', 'plan-mode-new-chat.mdc')
}

function templateSkillPath(): string {
  return join(packageRoot(), 'skills', 'run-plan', 'SKILL.md')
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

/**
 * Write `.cursor/rules/plan-mode-new-chat.mdc` and
 * `.cursor/skills/run-plan/SKILL.md` under `cwd`.
 *
 * Existing files are left alone unless `force` is true (the other file may
 * still be written).
 */
export function initPlanRun(options: InitOptions): InitResult {
  const cwd = options.cwd
  const force = options.force === true
  const rulePath = join(cwd, RULE_REL)
  const skillPath = join(cwd, SKILL_REL)

  const rule = installFile(templateRulePath(), rulePath, force)
  const skill = installFile(templateSkillPath(), skillPath, force)

  return { rulePath, skillPath, rule, skill }
}

/** Read package template bytes (for tests / verification). */
export function readInitTemplates(): { rule: string; skill: string } {
  return {
    rule: readFileSync(templateRulePath(), 'utf8'),
    skill: readFileSync(templateSkillPath(), 'utf8'),
  }
}
