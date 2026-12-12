import { readFileSync } from 'node:fs'
import type { App } from '../app.ts'
import { HarnessError, errorMessage } from '../core/errors.ts'
import type { Session } from '../core/types.ts'
import { lspSummary } from './lsp.ts'
import { mcpSummary } from './mcp.ts'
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

function networkSummary(app: App, status: SandboxReport): string {
  const { network, allowedDomains } = app.config.sandbox
  if (network) return 'network on'
  if (!status.active || allowedDomains.length === 0) return 'network off'
  if (status.networkUnavailable !== undefined) return 'network off (allowlist unavailable)'
  const count = allowedDomains.length
  return `network: allowlist (${count} ${count === 1 ? 'domain' : 'domains'})`
}

export function sandboxSummary(app: App, status: SandboxReport): string {
  const { mode } = app.config.sandbox
  if (mode === 'off') return 'off'
  const detail = `${mode}, ${networkSummary(app, status)}`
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
  if (mode !== 'off' && status.active && status.networkUnavailable !== undefined) {
    const reason = oneLine(status.networkUnavailable, 300)
    warnings.push(
      `NETWORK ALLOWLIST NOT ACTIVE (${reason}). Commands have no network until this is fixed.`,
    )
  }
  if (mode !== 'off' && status.native?.requested === true && !status.native.acknowledged) {
    warnings.push(
      'NATIVE WINDOWS SANDBOX NOT ACKNOWLEDGED: sandbox.windows is mxc, but its notice (programs in it can capture the screen, and more) was not accepted. Read and accept it with `wanli native-sandbox acknowledge`, or run wanli inside WSL2.',
    )
  }
  if (app.config.permissions.mode === 'yolo') {
    warnings.push(
      'Permission mode yolo: nothing asks for approval, except a tool writing outside the project and sandbox.writableRoots; hard safety floors still deny.',
    )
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
  const mcp = mcpSummary(app)
  if (mcp !== undefined) out.line(`  mcp      ${mcp}`)
  const lsp = lspSummary(app)
  if (lsp !== undefined) out.line(`  lsp      ${lsp}`)
  for (const warning of startupWarnings(app, status)) {
    out.line(style.bold(style.yellow(`! ${warning}`)))
  }
}

/**
 * An error as one line for the user. A session another process is writing to
 * gets a sentence that says so and what to do, instead of the raw message.
 */
export function describeError(error: unknown, session?: Session): string {
  const message = oneLine(errorMessage(error), 600)
  if (!(error instanceof HarnessError) || error.code !== 'session_locked') return message
  const pid = /\b(?:pid|process)\D{0,3}(\d{1,10})\b/i.exec(message)?.[1]
  const which = session === undefined ? 'This session' : `Session ${oneLine(session.meta.id, 80)}`
  const who = pid === undefined ? 'another wanli process' : `another wanli process (pid ${pid})`
  return `${which} is in use by ${who}, and only one process may write to a session at a time. Close that process, or start a new session. Details: ${message}`
}

/** Runs one clean-up step; a failure is reported and never replaces the outcome of the run. */
export async function closeQuietly(
  what: string,
  close: (() => Promise<void>) | undefined,
  report: (warning: string) => void,
): Promise<void> {
  if (close === undefined) return
  try {
    await close()
  } catch (error) {
    report(`could not close ${what}: ${oneLine(errorMessage(error), 300)}`)
  }
}
