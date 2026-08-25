import { spawnSync } from 'node:child_process'
import { platform } from 'node:os'

export type PlanFinishedNotice = {
  ok: boolean
  planLabel: string
  summary: string
}

const SUCCESS_SOUND = '/System/Library/Sounds/Glass.aiff'
const FAILURE_SOUND = '/System/Library/Sounds/Basso.aiff'
const REQUEST_TIMEOUT_MS = 8000

function appleScriptString(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')
}

function env(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

/** Channels that will attempt a phone / remote push. */
export function configuredPhoneChannels(): string[] {
  const channels: string[] = []
  if (env('PLAN_RUN_NTFY_TOPIC') || env('PLAN_RUN_NTFY_URL')) {
    channels.push('ntfy')
  }
  if (env('PLAN_RUN_TELEGRAM_CHAT_ID') && telegramBotToken()) {
    channels.push('telegram')
  }
  return channels
}

function telegramBotToken(): string | undefined {
  return env('PLAN_RUN_TELEGRAM_BOT_TOKEN') ?? env('TELEGRAM_BOT_TOKEN')
}

function ntfyPublishUrl(): string | undefined {
  const explicitUrl = env('PLAN_RUN_NTFY_URL')
  if (explicitUrl) {
    return explicitUrl.replace(/\/$/, '')
  }
  const topic = env('PLAN_RUN_NTFY_TOPIC')
  if (!topic) {
    return undefined
  }
  if (/^https?:\/\//i.test(topic)) {
    return topic.replace(/\/$/, '')
  }
  if (!/^[A-Za-z0-9_-]+$/.test(topic)) {
    console.warn(
      'plan-run notify (ntfy): PLAN_RUN_NTFY_TOPIC must be alphanumeric, _ or -',
    )
    return undefined
  }
  const server = (env('PLAN_RUN_NTFY_SERVER') ?? 'https://ntfy.sh').replace(
    /\/$/,
    '',
  )
  return `${server}/${topic}`
}

function notifyMac(notice: PlanFinishedNotice): void {
  if (platform() !== 'darwin') {
    process.stderr.write('\u0007')
    return
  }
  const title = appleScriptString('plan-run')
  const subtitle = appleScriptString(notice.planLabel)
  const body = appleScriptString(notice.summary)
  const script = `display notification "${body}" with title "${title}" subtitle "${subtitle}"`
  spawnSync('osascript', ['-e', script], {
    stdio: 'ignore',
    timeout: 3000,
  })
  spawnSync('afplay', [notice.ok ? SUCCESS_SOUND : FAILURE_SOUND], {
    stdio: 'ignore',
    timeout: 5000,
  })
}

async function post(
  url: string,
  init: RequestInit,
  label: string,
): Promise<void> {
  try {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) {
      console.warn(`plan-run notify (${label}): HTTP ${res.status}`)
    }
  } catch (err) {
    console.warn(
      `plan-run notify (${label}): ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

async function notifyNtfy(notice: PlanFinishedNotice): Promise<void> {
  const url = ntfyPublishUrl()
  if (!url) {
    return
  }
  const headers: Record<string, string> = {
    Title: `plan-run · ${notice.planLabel}`,
    Priority: notice.ok ? 'default' : 'high',
    Tags: notice.ok ? 'white_check_mark' : 'x',
  }
  const token = env('PLAN_RUN_NTFY_TOKEN')
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  await post(
    url,
    {
      method: 'POST',
      headers,
      body: notice.summary,
    },
    'ntfy',
  )
}

async function notifyTelegram(notice: PlanFinishedNotice): Promise<void> {
  const chatId = env('PLAN_RUN_TELEGRAM_CHAT_ID')
  const token = telegramBotToken()
  if (!chatId || !token) {
    return
  }
  const mark = notice.ok ? '✅' : '❌'
  const text = [
    `${mark} plan-run · ${notice.planLabel}`,
    notice.summary,
  ].join('\n')
  await post(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    },
    'telegram',
  )
}

/**
 * Best-effort finish alert: macOS banner + sound, plus optional phone push
 * (ntfy and/or Telegram) when the matching env vars are set.
 * Never throws — a missing binary, denied permission, or network error
 * must not fail the runner.
 */
export async function notifyPlanFinished(
  notice: PlanFinishedNotice,
): Promise<void> {
  if (process.env['PLAN_RUN_NOTIFY'] === '0') {
    return
  }

  try {
    notifyMac(notice)
  } catch {
    // ignore — desktop notification is optional
  }

  await Promise.all([notifyNtfy(notice), notifyTelegram(notice)])
}
