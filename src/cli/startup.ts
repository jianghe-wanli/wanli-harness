import { readFileSync } from 'node:fs'
import type { App } from '../app.ts'
import { errorMessage } from '../core/errors.ts'
import type { Printer } from './printer.ts'
import { oneLine, type Style } from './style.ts'

export type SandboxReport = Awaited<ReturnType<App['sandboxStatus']>>

export function readVersion(): string {
  try {
    const raw: unknown = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    )
    const version = (raw as { version?: unknown }).version
    return typeof version === 'string' ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Probes the sandbox; a failing probe is reported as inactive, never as fine. */
export async function probeSandbox(app: App): Promise<SandboxReport> {
  try {
    return await app.sandboxStatus()
  } catch (error) {
    return { active: false, backend: 'none', reason: `status check failed: ${errorMessage(error)}` }
  }
}

export function sandboxSummary(app: App, status: SandboxReport): string {
  const { mode, network } = app.config.sandbox
  if (mode === 'off') return 'off'
  const detail = `${mode}, network ${network ? 'on' : 'off'}`
  return status.active ? `${detail} (${status.backend})` : `${detail} — NOT ACTIVE`
}

/** Warnings the user must not miss: sandbox problems, yolo mode, config notes. */
export function startupWarnings(app: App, status: SandboxReport): string[] {
  const warnings: string[] = []
  const { mode } = app.config.sandbox
  if (mode === 'off') {
    warnings.push('SANDBOX OFF: commands run unconfined with your full user permissions.')
  } else if (!status.active) {
    const reason = oneLine(status.reason ?? 'no reason given', 300)
    warnings.push(
      `SANDBOX NOT ACTIVE (${reason}). bash commands will be refused until this is fixed; --sandbox off runs them unconfined.`,
    )
  }
  if (app.config.permissions.mode === 'yolo') {
    warnings.push('Permission mode yolo: nothing asks for approval except hard safety floors.')
  }
  for (const warning of app.warnings) warnings.push(`config: ${oneLine(warning, 400)}`)
  return warnings
}

export function printBanner(
  out: Printer,
  style: Style,
  input: { app: App; cwd: string; version: string; status: SandboxReport },
): void {
  const { app, cwd, version, status } = input
  out.line(style.bold(`wanli ${version}`))
  out.line(`  model    ${oneLine(app.llm.model, 100)}`)
  out.line(`  cwd      ${cwd}`)
  out.line(`  mode     ${app.config.permissions.mode}`)
  out.line(`  sandbox  ${sandboxSummary(app, status)}`)
  for (const warning of startupWarnings(app, status)) {
    out.line(style.bold(style.yellow(`! ${warning}`)))
  }
}
