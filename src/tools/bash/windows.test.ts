import { afterAll, describe, expect, it } from 'vitest'
import { createBashTool, sandboxStatus } from './index.ts'
import type { SandboxConfig } from '../../core/config.ts'
import { baseOptions, removeTempDirs, run, tempDir } from './testing.ts'

const workspaceWrite: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
}

afterAll(removeTempDirs)

// There is no sandbox for Windows yet: the tool must refuse, never run a command unconfined.
describe('bash on native Windows', () => {
  it.each(['workspace-write', 'read-only'] as const)(
    'refuses to run a command when the sandbox mode is %s',
    async (mode) => {
      const root = tempDir()
      const options = baseOptions(root, {
        sandbox: { ...workspaceWrite, mode },
        platform: 'win32',
      })
      expect(await sandboxStatus(options)).toMatchObject({ active: false })
      const result = await run(createBashTool(options), root, { command: 'echo ran > proof.txt' })
      expect(result.isError).toBe(true)
      expect(result.content).toMatch(/The command was not run: the sandbox is required/)
      expect(result.content).toMatch(/Windows/)
    },
  )

  it.skipIf(process.platform !== 'win32')(
    'refuses on this host without being told the platform',
    async () => {
      const root = tempDir()
      const options = baseOptions(root, { sandbox: workspaceWrite })
      const result = await run(createBashTool(options), root, { command: 'echo ran' })
      expect(result.isError).toBe(true)
      expect(result.content).toMatch(/The command was not run/)
    },
  )
})
