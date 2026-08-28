import { equal, match } from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { WORKSPACE_INTEGRITY_PROMPT } from './workspace-integrity.js'
import { buildPrompt } from './run-tasks.js'

const HOOK = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'templates',
  'hooks',
  'protect-workspace.py',
)

const WS = '/tmp/protect-ws/nx-test'
const PARENT = '/tmp/protect-ws'

type HookResult = {
  permission: 'allow' | 'deny'
  agent_message?: string
  user_message?: string
}

function runHook(payload: Record<string, unknown>): HookResult {
  const proc = spawnSync('python3', [HOOK], {
    encoding: 'utf8',
    input: JSON.stringify(payload),
  })
  equal(proc.status, 0, proc.stderr || proc.error?.message || 'hook exit')
  return JSON.parse(proc.stdout) as HookResult
}

function shell(
  command: string,
  cwd: string,
  workspace = WS,
): HookResult {
  return runHook({
    hook_event_name: 'beforeShellExecution',
    command,
    cwd,
    workspace_roots: [workspace],
  })
}

describe('protect-workspace hook', () => {
  it('allows ordinary edits and scoped deletes', () => {
    equal(shell('ls apps/api', WS).permission, 'allow')
    equal(shell('rm -f apps/api/src/foo.ts', WS).permission, 'allow')
    equal(shell('rm -rf apps/ui/dist', WS).permission, 'allow')
    equal(shell('rm -rf /tmp/unrelated', WS).permission, 'allow')
    equal(
      shell('git clone https://github.com/example/foo.git /tmp/foo', WS)
        .permission,
      'allow',
    )
    equal(
      shell('git clone https://github.com/example/foo.git', WS).permission,
      'allow',
    )
  })

  it('denies the incident: rm -rf of the workspace root', () => {
    const r = shell(`rm -rf ${WS} 2>/dev/null`, WS)
    equal(r.permission, 'deny')
    match(r.agent_message ?? '', /never rm -rf/i)
  })

  it('denies rm -rf of the folder from the parent directory', () => {
    equal(shell('rm -rf nx-test', PARENT).permission, 'deny')
    equal(
      shell(`cd ${PARENT} && rm -rf nx-test && git clone https://example.com/r.git nx-test`, WS)
        .permission,
      'deny',
    )
  })

  it('denies rm -rf of .git, top-level apps, and * in the workspace', () => {
    equal(shell('rm -rf .git', WS).permission, 'deny')
    equal(shell('rm -rf .git/objects', WS).permission, 'deny')
    equal(shell('rm -rf apps', WS).permission, 'deny')
    equal(shell(`rm -rf ${WS}/apps`, PARENT).permission, 'deny')
    equal(shell('rm -rf .', WS).permission, 'deny')
    equal(shell('rm -rf *', WS).permission, 'deny')
    equal(shell(`rm -rf ${WS}/*`, '/tmp').permission, 'deny')
  })

  it('denies clone/replace into the workspace', () => {
    equal(shell('git clone https://github.com/example/r.git .', WS).permission, 'deny')
    equal(
      shell('git clone https://github.com/example/r.git nx-test', PARENT)
        .permission,
      'deny',
    )
    equal(
      shell(`git clone https://github.com/example/r.git ${WS}`, PARENT)
        .permission,
      'deny',
    )
    equal(
      shell('gh repo clone example/r nx-test', PARENT).permission,
      'deny',
    )
  })

  it('denies python rmtree and find -delete of the workspace', () => {
    equal(
      shell(`python3 -c "import shutil; shutil.rmtree('${WS}')"`, WS)
        .permission,
      'deny',
    )
    equal(shell('find . -delete', WS).permission, 'deny')
    equal(shell(`find ${WS} -delete`, PARENT).permission, 'deny')
  })

  it('denies moving the workspace root', () => {
    equal(shell(`mv ${WS} ${WS}.bak`, PARENT).permission, 'deny')
  })

  it('denies Delete tool on .git and root package.json', () => {
    equal(
      runHook({
        hook_event_name: 'preToolUse',
        tool_name: 'Delete',
        cwd: WS,
        workspace_roots: [WS],
        tool_input: { path: '.git/config' },
      }).permission,
      'deny',
    )
    equal(
      runHook({
        hook_event_name: 'preToolUse',
        tool_name: 'Delete',
        cwd: WS,
        workspace_roots: [WS],
        tool_input: { path: 'package.json' },
      }).permission,
      'deny',
    )
    equal(
      runHook({
        hook_event_name: 'preToolUse',
        tool_name: 'Delete',
        cwd: WS,
        workspace_roots: [WS],
        tool_input: { path: 'apps/api/src/foo.ts' },
      }).permission,
      'allow',
    )
  })

  it('denies Shell tool_input the same way as beforeShellExecution', () => {
    equal(
      runHook({
        hook_event_name: 'preToolUse',
        tool_name: 'Shell',
        cwd: WS,
        workspace_roots: [WS],
        tool_input: { command: `rm -rf ${WS}`, working_directory: WS },
      }).permission,
      'deny',
    )
  })
})

describe('WORKSPACE_INTEGRITY_PROMPT', () => {
  it('forbids wipe and re-clone', () => {
    match(WORKSPACE_INTEGRITY_PROMPT, /hard rule/)
    match(WORKSPACE_INTEGRITY_PROMPT, /rm -rf/)
    match(WORKSPACE_INTEGRITY_PROMPT, /git clone/)
  })

  it('is injected into task and wrap-up agent prompts', () => {
    const taskPrompt = buildPrompt(
      {
        name: 'Sample',
        todos: [{ id: 't1', content: 'Do it', status: 'pending' }],
        frontmatter: {},
        body: '',
        filePath: '/tmp/sample.plan.md',
      },
      { id: 't1', content: 'Do it', status: 'pending' },
    )
    match(taskPrompt, /Workspace integrity/)
  })
})
