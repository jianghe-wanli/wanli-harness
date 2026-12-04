import { afterAll, describe, expect, it } from 'vitest'
import type { Decision, PermissionRequest, Tool, ToolContext } from '../../core/types.ts'
import type { SandboxBackend } from './backend.ts'
import { backendStatus, bashTool } from './tool.ts'
import { baseOptions, context, removeTempDirs, tempDir } from './testing.ts'

afterAll(removeTempDirs)

const REASON = 'this host has no process container.'

/** A backend whose probe refuses while `state.ok` is false, and that never starts anything. */
function setup(decision: Decision = 'ask') {
  const state = { ok: false, probes: 0, wraps: 0 }
  const backend: SandboxBackend = {
    name: 'fake',
    probe: () => {
      state.probes += 1
      return Promise.resolve(state.ok ? { ok: true } : { ok: false, reason: REASON })
    },
    wrap: () => {
      state.wraps += 1
      return Promise.resolve({ ok: false, reason: 'the fake backend starts nothing.' })
    },
  }
  const cwd = tempDir()
  const base = baseOptions(cwd)
  const options = { ...base, sandbox: { ...base.sandbox, mode: 'workspace-write' as const } }
  const tool = bashTool(options, backend)
  const ctx: ToolContext = { ...context(cwd), decide: () => decision }
  return { state, backend, options, tool, cwd, ctx }
}

/** What the loop does with one call: declared requests, then `execute` with them as granted. */
async function call(tool: Tool, ctx: ToolContext, command: string) {
  const args = tool.parse({ command })
  const requests: PermissionRequest[] = tool.permissions(args, ctx)
  const result = await tool.execute(args, { ...ctx, granted: requests })
  return { requests, result }
}

describe('a command the sandbox is bound to refuse', () => {
  it('is refused with the reason, without an approval request, once the status has found the sandbox unavailable', async () => {
    const { tool, ctx, options, backend, state } = setup()
    expect((await backendStatus(options, backend)).active).toBe(false)

    const { requests, result } = await call(tool, ctx, 'echo hi')
    expect(requests).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.content).toBe(
      `The command was not run: the sandbox is required but unavailable: ${REASON} Do not retry; tell the user.`,
    )
    expect(state.wraps).toBe(0)
  })

  it('asks for the first command when nothing has probed yet, and not for the next one', async () => {
    const { tool, ctx } = setup()
    const first = await call(tool, ctx, 'echo hi')
    expect(first.requests).toHaveLength(1)
    expect(first.result.content).toContain(REASON)

    const second = await call(tool, ctx, 'echo hi')
    expect(second.requests).toEqual([])
    expect(second.result.content).toContain(REASON)
  })

  it('still declares its request when the policy allows or denies the command', async () => {
    for (const decision of ['allow', 'deny'] as const) {
      const { tool, ctx, options, backend } = setup(decision)
      await backendStatus(options, backend)
      const { requests } = await call(tool, ctx, 'echo hi')
      expect(requests).toMatchObject([{ kind: 'exec', command: 'echo hi' }])
    }
  })

  it('does not run a command nobody was asked about when the sandbox has become available, and asks for the next one', async () => {
    const { tool, ctx, options, backend, state } = setup()
    await backendStatus(options, backend)
    state.ok = true

    const { requests, result } = await call(tool, ctx, 'echo hi')
    expect(requests).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.content).toContain('was not authorised. Call the tool again.')
    expect(state.wraps).toBe(0)

    expect((await call(tool, ctx, 'echo hi')).requests).toHaveLength(1)
  })

  it('declares its request as before when the sandbox is off', async () => {
    const cwd = tempDir()
    const options = baseOptions(cwd)
    const { backend } = setup()
    const tool = bashTool(options, backend)
    const ctx: ToolContext = { ...context(cwd), decide: () => 'ask' }
    expect(tool.permissions(tool.parse({ command: 'echo hi' }), ctx)).toHaveLength(1)
  })
})
