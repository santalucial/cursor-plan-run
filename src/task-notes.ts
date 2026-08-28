import { formatBotInfo, type BotInfo } from './bot-info.js'
import type { CursorPlan } from './types.js'

/** Soft cap for stored / printed note bodies (~8KB). */
export const NOTES_MAX_CHARS = 8 * 1024

export const PLAN_RUN_NOTES_HEADING = '## Plan run notes'
export const TRUNCATION_MARKER = '\n\n…(truncated)'

export type TaskNotes = {
  done: string
  deferred: string
  issues: string
  suggestions: string
  /** Whether a `## Task notes` footer was present in the agent result. */
  hasFooter: boolean
  truncated: boolean
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Truncate text to `maxChars`, appending a marker when clipped.
 */
export function truncateNotes(
  text: string,
  maxChars: number = NOTES_MAX_CHARS,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  const keep = Math.max(0, maxChars - TRUNCATION_MARKER.length)
  return { text: text.slice(0, keep) + TRUNCATION_MARKER, truncated: true }
}

/**
 * Extract the body under an ATX heading of the given level until the next
 * heading of the same or higher level (fewer `#`).
 */
export function extractHeadingSection(
  markdown: string,
  level: number,
  title: string,
): string | undefined {
  const hashes = '#'.repeat(level)
  const startRe = new RegExp(`^${hashes} ${escapeRegExp(title)}\\s*$`, 'm')
  const start = startRe.exec(markdown)
  if (!start || start.index === undefined) {
    return undefined
  }
  const after = markdown.slice(start.index + start[0].length)
  const endRe = new RegExp(`\\n#{1,${level}} `)
  const endMatch = endRe.exec(after)
  const content = endMatch ? after.slice(0, endMatch.index) : after
  return content.replace(/^\r?\n/, '').replace(/\s+$/, '')
}

function isNoneOrEmpty(content: string): boolean {
  const lines = content
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .trim(),
    )
    .filter(Boolean)
  if (lines.length === 0) {
    return true
  }
  return lines.every((line) => /^none\.?$/i.test(line))
}

/**
 * Parse `## Task notes` from an agent `result.result`.
 * When the footer is missing, the remaining text is treated as Done (truncated).
 */
export function parseTaskNotes(
  resultText: string | undefined | null,
): TaskNotes {
  const raw = resultText ?? ''
  const footerRe = /^## Task notes\s*$/m
  const match = footerRe.exec(raw)

  if (!match || match.index === undefined) {
    const trimmed = raw.trim()
    const { text, truncated } = truncateNotes(
      trimmed.length > 0 ? trimmed : '(no output)',
    )
    return {
      done: text,
      deferred: 'none',
      issues: 'none',
      suggestions: 'none',
      hasFooter: false,
      truncated,
    }
  }

  const footer = raw.slice(match.index + match[0].length)
  const sectionOrNone = (title: string): string => {
    const section = extractHeadingSection(footer, 3, title)
    if (section === undefined || section.trim().length === 0) {
      return 'none'
    }
    return section.trim()
  }

  const done = sectionOrNone('Done')
  const deferred = sectionOrNone('Deferred')
  const issues = sectionOrNone('Issues')
  const suggestions = sectionOrNone('Suggestions')

  // Cap individual fields so a huge Done block cannot blow past the store budget.
  let truncated = false
  const cap = (value: string): string => {
    const result = truncateNotes(value)
    truncated = truncated || result.truncated
    return result.text
  }

  return {
    done: cap(done),
    deferred: cap(deferred),
    issues: cap(issues),
    suggestions: cap(suggestions),
    hasFooter: true,
    truncated,
  }
}

/**
 * Format a single todo subsection for `## Plan run notes` (overall 8KB cap).
 * Optional `botInfo` is rendered first as `#### Bot info`.
 */
export function formatTodoNotesSubsection(
  todoId: string,
  notes: TaskNotes,
  botInfo?: BotInfo,
): { text: string; truncated: boolean } {
  const parts = [`### ${todoId}`, '']
  if (botInfo) {
    parts.push(formatBotInfo(botInfo, 4), '')
  }
  parts.push(
    '#### Done',
    notes.done.trim() || 'none',
    '',
    '#### Deferred',
    notes.deferred.trim() || 'none',
    '',
    '#### Issues',
    notes.issues.trim() || 'none',
    '',
    '#### Suggestions',
    notes.suggestions.trim() || 'none',
  )
  return truncateNotes(parts.join('\n'))
}

/**
 * Write or replace `### {todoId}` under `## Plan run notes` at the end of the
 * plan body. Does not touch YAML todos. Resume replaces the same id.
 */
export function appendTodoNotes(
  plan: CursorPlan,
  todoId: string,
  notes: TaskNotes,
  botInfo?: BotInfo,
): CursorPlan {
  const { text: subsection } = formatTodoNotesSubsection(todoId, notes, botInfo)
  const body = plan.body
  const headingRe = /^## Plan run notes\s*$/m
  const headingMatch = headingRe.exec(body)

  if (!headingMatch || headingMatch.index === undefined) {
    const trimmed = body.replace(/\s+$/, '')
    const sep = trimmed.length > 0 ? '\n\n' : '\n'
    return {
      ...plan,
      body: `${trimmed}${sep}${PLAN_RUN_NOTES_HEADING}\n\n${subsection}\n`,
    }
  }

  const headingStart = headingMatch.index
  const afterHeadingStart = headingStart + headingMatch[0].length
  const afterHeading = body.slice(afterHeadingStart)
  const nextH2 = /\n## (?!#)/.exec(afterHeading)
  const notesInner = nextH2 ? afterHeading.slice(0, nextH2.index) : afterHeading
  const afterNotes = nextH2 ? afterHeading.slice(nextH2.index) : ''
  const before = body.slice(0, headingStart)

  const updatedInner = replaceOrAppendTodoSubsection(
    notesInner,
    todoId,
    subsection,
  )

  return {
    ...plan,
    body: `${before}${PLAN_RUN_NOTES_HEADING}${updatedInner}${afterNotes}`,
  }
}

function replaceOrAppendTodoSubsection(
  notesInner: string,
  todoId: string,
  subsection: string,
): string {
  const todoRe = new RegExp(
    `(^|\\n)(### ${escapeRegExp(todoId)}\\s*\\n)([\\s\\S]*?)(?=\\n### |$)`,
  )
  const match = todoRe.exec(notesInner)
  if (!match || match.index === undefined) {
    const trimmed = notesInner.replace(/\s+$/, '')
    const sep =
      trimmed.length === 0 || trimmed.endsWith('\n') ? '\n' : '\n\n'
    // Ensure leading newline after the H2 heading line.
    const lead =
      trimmed.length === 0
        ? '\n\n'
        : trimmed.startsWith('\n')
          ? ''
          : '\n'
    return `${lead}${trimmed}${sep}${subsection}\n`
  }

  const prefix = notesInner.slice(0, match.index) + (match[1] ?? '')
  const suffix = notesInner.slice(match.index + match[0].length)
  const needsLeadingNl = prefix.length > 0 && !prefix.endsWith('\n')
  return `${prefix}${needsLeadingNl ? '\n' : ''}${subsection}${suffix.startsWith('\n') || suffix.length === 0 ? '' : '\n'}${suffix}`
}

/**
 * Whether the wrap-up fixer should run for `### Issues to fix`.
 *
 * - Heading missing → `true` (safer: still launch the fixer)
 * - Heading present with only empty / `none` rows → `false`
 * - Heading present with real items → `true`
 *
 * Prefer scoping to `## Plan run review` when that section exists.
 */
export function hasIssuesToFix(markdown: string): boolean {
  const review =
    extractHeadingSection(markdown, 2, 'Plan run review') ?? markdown
  const issuesSection = extractHeadingSection(review, 3, 'Issues to fix')
  if (issuesSection === undefined) {
    return true
  }
  return !isNoneOrEmpty(issuesSection)
}

/** Soft cap for finish-notify excerpts (Telegram message budget shares the rest). */
export const NOTIFY_EXCERPT_MAX_CHARS = 1500

export type FinishNotesExtras = {
  /** Addressable review findings (e.g. count under `### Issues to fix`). */
  reviewFindingCount?: number
  /** Unfixed items after the wrap-up fixer (`### Leftover`). */
  leftoverCount?: number
}

/**
 * Count bullet / numbered list rows that are not empty and not `none`.
 */
export function countContentListItems(content: string): number {
  return content
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .trim(),
    )
    .filter((line) => line.length > 0 && !/^none\.?$/i.test(line)).length
}

/**
 * Read wrap-up counts from plan body sections written by review / fixer.
 */
export function extractWrapUpCounts(planBody: string): FinishNotesExtras {
  const extras: FinishNotesExtras = {}
  const review = extractHeadingSection(planBody, 2, 'Plan run review')
  if (review !== undefined) {
    const issues = extractHeadingSection(review, 3, 'Issues to fix')
    if (issues !== undefined && !isNoneOrEmpty(issues)) {
      extras.reviewFindingCount = countContentListItems(issues)
    } else if (issues !== undefined) {
      extras.reviewFindingCount = 0
    }
  }
  const fixes = extractHeadingSection(planBody, 2, 'Plan run fixes')
  if (fixes !== undefined) {
    const leftover = extractHeadingSection(fixes, 3, 'Leftover')
    if (leftover !== undefined) {
      extras.leftoverCount = isNoneOrEmpty(leftover)
        ? 0
        : countContentListItems(leftover)
    }
  }
  return extras
}

function compactSectionLines(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false
      const bare = line
        .replace(/^[-*+]\s+/, '')
        .replace(/^\d+\.\s+/, '')
        .trim()
      return bare.length > 0 && !/^none\.?$/i.test(bare)
    })
}

/**
 * Compact Deferred / Issues / Suggestions (non-`none` only), plus optional
 * wrap-up review / leftover counts, for the finish notify body.
 */
export function buildFinishNotesExcerpt(
  todoNotes: Array<{ todoId: string; notes: TaskNotes }>,
  extras: FinishNotesExtras = {},
  maxChars: number = NOTIFY_EXCERPT_MAX_CHARS,
): string | undefined {
  const deferred: string[] = []
  const issues: string[] = []
  const suggestions: string[] = []

  for (const { todoId, notes } of todoNotes) {
    for (const line of compactSectionLines(notes.deferred)) {
      deferred.push(`${todoId}: ${line.replace(/^[-*+]\s+/, '')}`)
    }
    for (const line of compactSectionLines(notes.issues)) {
      issues.push(`${todoId}: ${line.replace(/^[-*+]\s+/, '')}`)
    }
    for (const line of compactSectionLines(notes.suggestions)) {
      suggestions.push(`${todoId}: ${line.replace(/^[-*+]\s+/, '')}`)
    }
  }

  const parts: string[] = []
  if (deferred.length) {
    parts.push(`Deferred:\n${deferred.map((l) => `  ${l}`).join('\n')}`)
  }
  if (issues.length) {
    parts.push(`Issues:\n${issues.map((l) => `  ${l}`).join('\n')}`)
  }
  if (suggestions.length) {
    parts.push(`Suggestions:\n${suggestions.map((l) => `  ${l}`).join('\n')}`)
  }
  if (
    extras.reviewFindingCount !== undefined &&
    extras.reviewFindingCount > 0
  ) {
    parts.push(`Review findings: ${extras.reviewFindingCount}`)
  }
  if (extras.leftoverCount !== undefined && extras.leftoverCount > 0) {
    parts.push(`Leftover unfixed: ${extras.leftoverCount}`)
  }

  if (parts.length === 0) {
    return undefined
  }

  const { text } = truncateNotes(parts.join('\n'), maxChars)
  return text
}

/**
 * Indent each line of agent result text for console logging under a status line.
 */
export function formatResultTextForLog(
  resultText: string | undefined | null,
  maxChars: number = NOTES_MAX_CHARS,
): string {
  const raw = (resultText ?? '').trim()
  const { text } = truncateNotes(raw.length > 0 ? raw : '(no output)', maxChars)
  return text
    .split(/\r?\n/)
    .map((line) => `  ${line}`)
    .join('\n')
}
