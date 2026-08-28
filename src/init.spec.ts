import { equal, ok } from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { initPlanRun, readInitTemplates } from './init.js'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'plan-run-init-'))
  temps.push(dir)
  return dir
}

describe('initPlanRun', () => {
  it('creates the Cursor rule and run-plan skill', () => {
    const cwd = tempDir()
    const templates = readInitTemplates()
    const result = initPlanRun({ cwd })

    equal(result.rule, 'written')
    equal(result.skill, 'written')
    equal(result.integrityRule, 'written')
    equal(result.hookScript, 'written')
    equal(result.hookPy, 'written')
    equal(result.hooksJson, 'written')
    ok(existsSync(result.rulePath))
    ok(existsSync(result.skillPath))
    ok(existsSync(result.integrityRulePath))
    ok(existsSync(result.hookScriptPath))
    ok(existsSync(result.hookPyPath))
    ok(existsSync(result.hooksJsonPath))
    equal(readFileSync(result.rulePath, 'utf8'), templates.rule)
    equal(readFileSync(result.skillPath, 'utf8'), templates.skill)
    equal(readFileSync(result.integrityRulePath, 'utf8'), templates.integrityRule)
    ok(templates.rule.includes('alwaysApply: true'))
    ok(!templates.rule.includes('_bmad-output'))
    ok(templates.skill.includes('plan-run'))
    ok(templates.skill.includes('--init'))
    ok(templates.integrityRule.includes('protect-workspace.py'))
    ok(readFileSync(result.hooksJsonPath, 'utf8').includes('protect-workspace.sh'))
  })

  it('skips existing files unless --force', () => {
    const cwd = tempDir()
    const rulePath = join(cwd, '.cursor', 'rules', 'plan-mode-new-chat.mdc')
    const skillPath = join(cwd, '.cursor', 'skills', 'run-plan', 'SKILL.md')
    mkdirSync(join(cwd, '.cursor', 'rules'), { recursive: true })
    mkdirSync(join(cwd, '.cursor', 'skills', 'run-plan'), { recursive: true })
    writeFileSync(rulePath, 'EXISTING_RULE\n', 'utf8')
    writeFileSync(skillPath, 'EXISTING_SKILL\n', 'utf8')

    const skipped = initPlanRun({ cwd })
    equal(skipped.rule, 'skipped')
    equal(skipped.skill, 'skipped')
    equal(readFileSync(rulePath, 'utf8'), 'EXISTING_RULE\n')
    equal(readFileSync(skillPath, 'utf8'), 'EXISTING_SKILL\n')

    const forced = initPlanRun({ cwd, force: true })
    equal(forced.rule, 'written')
    equal(forced.skill, 'written')
    const templates = readInitTemplates()
    equal(readFileSync(rulePath, 'utf8'), templates.rule)
    equal(readFileSync(skillPath, 'utf8'), templates.skill)
  })

  it('writes the missing file when only one exists', () => {
    const cwd = tempDir()
    const rulePath = join(cwd, '.cursor', 'rules', 'plan-mode-new-chat.mdc')
    mkdirSync(join(cwd, '.cursor', 'rules'), { recursive: true })
    writeFileSync(rulePath, 'KEEP_ME\n', 'utf8')

    const result = initPlanRun({ cwd })
    equal(result.rule, 'skipped')
    equal(result.skill, 'written')
    equal(readFileSync(rulePath, 'utf8'), 'KEEP_ME\n')
    ok(existsSync(result.skillPath))
  })

  it('writes missing rule when only skill exists', () => {
    const cwd = tempDir()
    const skillPath = join(cwd, '.cursor', 'skills', 'run-plan', 'SKILL.md')
    mkdirSync(join(cwd, '.cursor', 'skills', 'run-plan'), { recursive: true })
    writeFileSync(skillPath, 'KEEP_SKILL\n', 'utf8')

    const result = initPlanRun({ cwd })
    equal(result.rule, 'written')
    equal(result.skill, 'skipped')
    equal(readFileSync(skillPath, 'utf8'), 'KEEP_SKILL\n')
    ok(existsSync(result.rulePath))
  })

  it('merges protect-workspace into an existing hooks.json', () => {
    const cwd = tempDir()
    const hooksPath = join(cwd, '.cursor', 'hooks.json')
    mkdirSync(join(cwd, '.cursor'), { recursive: true })
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            sessionStart: [{ command: 'echo hi', timeoutSec: 5 }],
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )

    const result = initPlanRun({ cwd })
    equal(result.hooksJson, 'written')
    const parsed = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
      hooks: Record<string, Array<{ command?: string }>>
    }
    equal(parsed.hooks.sessionStart[0]?.command, 'echo hi')
    ok(
      parsed.hooks.beforeShellExecution.some((h) =>
        (h.command ?? '').includes('protect-workspace.sh'),
      ),
    )
    ok(
      parsed.hooks.preToolUse.some((h) =>
        (h.command ?? '').includes('protect-workspace.sh'),
      ),
    )

    const second = initPlanRun({ cwd })
    equal(second.hooksJson, 'skipped')
  })
})
