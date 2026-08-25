import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'

const require = createRequire(import.meta.url)

const PLATFORM_PACKAGES = [
  '@cursor/sdk-darwin-arm64',
  '@cursor/sdk-darwin-x64',
  '@cursor/sdk-linux-x64',
  '@cursor/sdk-linux-arm64',
  '@cursor/sdk-win32-x64',
  '@cursor/sdk-win32-arm64',
] as const

/**
 * Local @cursor/sdk agents need an absolute ripgrep binary. The SDK reads
 * CURSOR_RIPGREP_PATH first; without it, ignore-file scans throw
 * "Ripgrep path not configured".
 */
export function ensureRipgrepPath(): string | undefined {
  const existing = process.env['CURSOR_RIPGREP_PATH']
  if (existing && isAbsolute(existing) && existsSync(existing)) {
    return existing
  }

  const candidates: string[] = []

  for (const pkg of PLATFORM_PACKAGES) {
    try {
      const pkgJson = require.resolve(`${pkg}/package.json`)
      const binName = pkg.includes('win32') ? 'rg.exe' : 'rg'
      candidates.push(join(dirname(pkgJson), 'bin', binName))
    } catch {
      // platform package not installed
    }
  }

  candidates.push(
    '/Applications/Cursor.app/Contents/Resources/app/node_modules/@vscode/ripgrep/bin/rg',
  )

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      process.env['CURSOR_RIPGREP_PATH'] = candidate
      return candidate
    }
  }

  return undefined
}
