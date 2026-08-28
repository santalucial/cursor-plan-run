import type { SettingSource } from '@cursor/sdk'

/**
 * Load project `.cursor/hooks.json` + rules for local SDK agents.
 * Default `settingSources: []` would skip the workspace-protect hook.
 */
export const PLAN_RUN_SETTING_SOURCES: SettingSource[] = ['project']

export function planRunLocalOptions(cwd: string): {
  cwd: string
  settingSources: SettingSource[]
} {
  return {
    cwd,
    settingSources: PLAN_RUN_SETTING_SOURCES,
  }
}

export const WORKSPACE_INTEGRITY_PROMPT = [
  '## Workspace integrity (hard rule)',
  'This repository already exists on disk. Never delete, move, re-init, re-clone, or replace it.',
  'Never `rm -rf` the workspace, `.git`, or top-level source directories (e.g. `src`, `apps`, `libs`, `packages`, `tools`).',
  'Never `git clone` / `gh repo clone` into this directory or over this folder name.',
  'If a path looks wrong, stop and report the mismatch — do not "recover" by wiping the tree.',
].join('\n')
