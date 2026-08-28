import { Cursor } from '@cursor/sdk'
import type { ModelListItem, ModelSelection } from '@cursor/sdk'
import type { CursorPlan, PlanTodo } from './types.js'

export type TaskComplexity = 'light' | 'standard' | 'heavy'

export type ModelPick = {
  selection: ModelSelection
  /** Human-readable id used in logs. */
  id: string
  complexity: TaskComplexity
  reason: string
  displayName?: string
}

const LIGHT_RE =
  /\b(typo|wording|comments?|readme|documentation|changelog|lint|prettier|format(ting)?|rename|chore|copy.?edit)\b/i

const HEAVY_RE =
  /\b(architect|architecture|migrat|schema|security|auth(entication|orization)?|ddd|refactor\b.*\b(all|entire|large)|race.?condition|concurren|encrypt|multi.?tenant|performance|deadlock|prisma migrate|breaking change)\b/i

/** Higher = stronger / more capable. */
function modelStrength(item: ModelListItem): number {
  const text = `${item.id} ${item.displayName} ${(item.aliases ?? []).join(' ')}`.toLowerCase()
  if (/\b(opus|o3|gpt-5|claude-4|claude-opus)\b/.test(text)) return 100
  if (/\b(sonnet|composer-2|gpt-4\.1|o1)\b/.test(text)) return 80
  if (/\b(composer|gpt-4o|gemini.?2|claude-3\.5)\b/.test(text)) return 60
  if (/\b(auto)\b/.test(text)) return 70
  if (/\b(haiku|flash|mini|small|fast)\b/.test(text)) return 30
  return 50
}

function preferredStrength(complexity: TaskComplexity): number {
  switch (complexity) {
    case 'light':
      return 35
    case 'heavy':
      return 95
    default:
      return 70
  }
}

export function classifyTask(
  todo: PlanTodo,
  plan: CursorPlan,
): TaskComplexity {
  const haystack = [todo.content, plan.overview ?? '', plan.name].join('\n')
  if (HEAVY_RE.test(haystack)) return 'heavy'
  if (LIGHT_RE.test(haystack)) return 'light'
  return 'standard'
}

function toSelection(item: ModelListItem): ModelSelection {
  const variant =
    item.variants?.find((v) => v.isDefault) ?? item.variants?.[0]
  return {
    id: item.id,
    ...(variant?.params?.length ? { params: variant.params } : {}),
  }
}

function formatSelection(selection: ModelSelection): string {
  if (!selection.params?.length) return selection.id
  const params = selection.params.map((p) => `${p.id}=${p.value}`).join(',')
  return `${selection.id}(${params})`
}

/** Human-readable model id (with params) for logs. */
export function formatModelSelection(
  model: ModelSelection | undefined | null,
): string | undefined {
  if (!model?.id) return undefined
  return formatSelection(model)
}

/**
 * Pick the best available model for a todo from the account catalog.
 * Prefer closest strength match for the task complexity; break ties toward
 * coding-oriented ids (composer) then higher strength.
 */
export function pickModelFromCatalog(
  catalog: ModelListItem[],
  todo: PlanTodo,
  plan: CursorPlan,
): ModelPick {
  if (catalog.length === 0) {
    return {
      selection: { id: 'auto' },
      id: 'auto',
      complexity: classifyTask(todo, plan),
      reason: 'empty catalog; falling back to auto',
    }
  }

  const complexity = classifyTask(todo, plan)
  const target = preferredStrength(complexity)

  const auto = catalog.find(
    (m) => m.id === 'auto' || m.aliases?.includes('auto'),
  )
  // Cursor's auto router is preferred for standard/heavy when present.
  if (auto && complexity !== 'light') {
    const selection = toSelection(auto)
    return {
      selection,
      id: formatSelection(selection),
      complexity,
      reason: `complexity=${complexity}; using Cursor auto router`,
      displayName: auto.displayName,
    }
  }

  const ranked = [...catalog].sort((a, b) => {
    const da = Math.abs(modelStrength(a) - target)
    const db = Math.abs(modelStrength(b) - target)
    if (da !== db) return da - db
    const aComposer = /composer/i.test(a.id) ? 0 : 1
    const bComposer = /composer/i.test(b.id) ? 0 : 1
    if (aComposer !== bComposer) return aComposer - bComposer
    return modelStrength(b) - modelStrength(a)
  })

  const best = ranked[0]!
  const selection = toSelection(best)
  return {
    selection,
    id: formatSelection(selection),
    complexity,
    reason: `complexity=${complexity}; closest catalog match (strength≈${modelStrength(best)}, target≈${target})`,
    displayName: best.displayName,
  }
}

export async function loadModelCatalog(
  apiKey: string,
): Promise<ModelListItem[]> {
  return Cursor.models.list({ apiKey })
}

export function resolveModelPick(options: {
  overrideModel?: string
  catalog: ModelListItem[]
  todo: PlanTodo
  plan: CursorPlan
}): ModelPick {
  const { overrideModel, catalog, todo, plan } = options
  if (overrideModel && overrideModel !== 'auto-pick') {
    const match = catalog.find(
      (m) =>
        m.id === overrideModel ||
        m.aliases?.includes(overrideModel) ||
        m.displayName === overrideModel,
    )
    const selection = match
      ? toSelection(match)
      : { id: overrideModel }
    return {
      selection,
      id: formatSelection(selection),
      complexity: classifyTask(todo, plan),
      reason: match
        ? `explicit --model override (${match.displayName})`
        : 'explicit --model override (not in catalog; passed through)',
      displayName: match?.displayName,
    }
  }
  return pickModelFromCatalog(catalog, todo, plan)
}
