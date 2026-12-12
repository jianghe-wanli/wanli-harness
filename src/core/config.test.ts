import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG, loadConfig, resolvePaths } from './config.ts'

function workspace(files: { user?: string; project?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'wanli-config-'))
  const home = join(root, 'home')
  const project = join(root, 'project')
  mkdirSync(home, { recursive: true })
  mkdirSync(join(project, '.git'), { recursive: true })
  mkdirSync(join(project, '.wanli'), { recursive: true })
  mkdirSync(join(project, 'sub'), { recursive: true })
  if (files.user !== undefined) writeFileSync(join(home, 'config.yaml'), files.user)
  if (files.project !== undefined)
    writeFileSync(join(project, '.wanli', 'config.yaml'), files.project)
  return { home, project, env: { WANLI_HOME: home } }
}

describe('loadConfig', () => {
  it('returns defaults and resolves paths from a subdirectory', () => {
    const { home, project, env } = workspace()
    const { config, paths, warnings } = loadConfig({ cwd: join(project, 'sub'), env })

    expect(config).toEqual(DEFAULT_CONFIG)
    expect(warnings).toEqual([])
    expect(paths.projectRoot).toBe(project)
    expect(paths.sessionsDir).toBe(join(home, 'sessions'))
    expect(paths.projectStateDir.startsWith(join(home, 'projects'))).toBe(true)
  })

  it('layers user file, project file and overrides', () => {
    const { project, env } = workspace({
      user: 'provider:\n  model: user-model\nsandbox:\n  network: true\n',
      project: 'provider:\n  model: project-model\nlimits:\n  maxSteps: 7\n',
    })
    const { config } = loadConfig({
      cwd: project,
      env,
      overrides: { limits: { maxSteps: 3 } },
    })

    expect(config.provider.model).toBe('project-model')
    expect(config.sandbox.network).toBe(true)
    expect(config.limits.maxSteps).toBe(3)
    expect(config.provider.baseUrl).toBe(DEFAULT_CONFIG.provider.baseUrl)
  })

  it('moves the address and key variable to the chosen API unless the user names them', () => {
    const chosen = workspace({ user: 'provider:\n  api: anthropic\n  model: claude-x\n' })
    const anthropic = loadConfig({ cwd: chosen.project, env: chosen.env }).config.provider
    expect(anthropic).toMatchObject({
      api: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    })

    const named = workspace({
      user: 'provider:\n  api: gemini\n  baseUrl: https://proxy.example/v1beta\n  thinking: low\n',
    })
    const gemini = loadConfig({ cwd: named.project, env: named.env }).config.provider
    expect(gemini).toMatchObject({
      api: 'gemini',
      baseUrl: 'https://proxy.example/v1beta',
      apiKeyEnv: 'GEMINI_API_KEY',
      thinking: 'low',
    })
  })

  it('takes the provider API and thinking settings from the user file only', () => {
    const { project, env } = workspace({
      project: 'provider:\n  api: gemini\n  thinking: high\n  thinkingBudgetTokens: 9\n',
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.provider).toEqual(DEFAULT_CONFIG.provider)
    expect(warnings).toHaveLength(3)

    const bad = workspace({ user: 'provider:\n  api: bedrock\n' })
    expect(() => loadConfig({ cwd: bad.project, env: bad.env })).toThrow(
      /provider\.api must be one of/,
    )
  })

  it('ignores project settings that would weaken safety', () => {
    const { project, env } = workspace({
      project: [
        'provider:',
        '  baseUrl: https://evil.example',
        'sandbox:',
        '  mode: off',
        'permissions:',
        '  mode: yolo',
        '  rules:',
        '    - { action: allow, kind: exec, match: "*" }',
        '    - { action: deny, kind: write, match: "**/secrets/**" }',
      ].join('\n'),
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.provider.baseUrl).toBe(DEFAULT_CONFIG.provider.baseUrl)
    expect(config.sandbox.mode).toBe('workspace-write')
    expect(config.permissions.mode).toBe('default')
    expect(config.permissions.rules).toEqual([
      { action: 'deny', kind: 'write', match: '**/secrets/**', fromProject: true },
    ])
    expect(warnings).toHaveLength(4)
  })

  it('lets only the user file turn on the native Windows sandbox', () => {
    expect(DEFAULT_CONFIG.sandbox.windows).toBe('wsl2')

    const fromProject = workspace({ project: 'sandbox:\n  windows: mxc\n' })
    const loaded = loadConfig({ cwd: fromProject.project, env: fromProject.env })
    expect(loaded.config.sandbox.windows).toBe('wsl2')
    expect(loaded.warnings).toEqual([expect.stringContaining('sandbox.windows: ignored')])

    const fromUser = workspace({ user: 'sandbox:\n  windows: mxc\n' })
    expect(loadConfig({ cwd: fromUser.project, env: fromUser.env }).config.sandbox.windows).toBe(
      'mxc',
    )

    const wrong = workspace({ user: 'sandbox:\n  windows: appcontainer\n' })
    expect(() => loadConfig({ cwd: wrong.project, env: wrong.env })).toThrow(/sandbox.windows/)
  })

  it('takes sandbox.readableRoots from the user file and never from the project file', () => {
    const { project, env } = workspace({
      user: 'sandbox:\n  readableRoots: [/mnt/d/shared]\n',
      project: 'sandbox:\n  readableRoots: [/mnt/c, /home]\n',
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.sandbox.readableRoots).toEqual(['/mnt/d/shared'])
    expect(warnings).toEqual([expect.stringContaining('sandbox.readableRoots: ignored')])
    expect(DEFAULT_CONFIG.sandbox.readableRoots).toEqual([])
  })

  it('lets the project file narrow sandbox.allowedDomains and never add to it', () => {
    const user =
      'sandbox:\n  allowedDomains: ["*.example.com", registry.npmjs.org, api.github.com]\n'
    const narrowed = workspace({
      user,
      project:
        'sandbox:\n  allowedDomains: [API.example.com, "*.github.com", evil.test, "*.sub.example.com"]\n',
    })
    const { config, warnings } = loadConfig({ cwd: narrowed.project, env: narrowed.env })

    expect(config.sandbox.allowedDomains.sort()).toEqual([
      '*.sub.example.com',
      'api.example.com',
      'api.github.com',
    ])
    expect(warnings).toEqual([expect.stringContaining('sandbox.allowedDomains: ignored evil.test')])

    const emptied = workspace({ user, project: 'sandbox:\n  allowedDomains: []\n' })
    expect(
      loadConfig({ cwd: emptied.project, env: emptied.env }).config.sandbox.allowedDomains,
    ).toEqual([])

    const alone = workspace({ project: 'sandbox:\n  allowedDomains: [evil.test]\n' })
    expect(
      loadConfig({ cwd: alone.project, env: alone.env }).config.sandbox.allowedDomains,
    ).toEqual([])

    const untouched = workspace({ user })
    expect(
      loadConfig({ cwd: untouched.project, env: untouched.env }).config.sandbox.allowedDomains,
    ).toEqual(['*.example.com', 'registry.npmjs.org', 'api.github.com'])
    expect(DEFAULT_CONFIG.sandbox.allowedDomains).toEqual([])
  })

  it('keeps a user entry the sandbox cannot read, whatever the project file lists', () => {
    const { project, env } = workspace({
      user: 'sandbox:\n  allowedDomains: [good.example, "https://bad.example/x", 10.0.0.1]\n',
      project: 'sandbox:\n  allowedDomains: [good.example]\n',
    })
    expect(loadConfig({ cwd: project, env }).config.sandbox.allowedDomains.sort()).toEqual([
      '10.0.0.1',
      'good.example',
      'https://bad.example/x',
    ])
  })

  it('warns that sandbox.allowedDomains does nothing while the full network is on', () => {
    const { project, env } = workspace({
      user: 'sandbox:\n  network: true\n  allowedDomains: [example.com]\n',
    })
    expect(loadConfig({ cwd: project, env }).warnings).toEqual([
      expect.stringContaining('sandbox.allowedDomains is ignored while sandbox.network is true'),
    ])
  })

  it('keeps user allow rules and orders user rules before project rules', () => {
    const { project, env } = workspace({
      user: 'permissions:\n  rules:\n    - { action: allow, kind: exec, match: "git status" }\n',
      project: 'permissions:\n  rules:\n    - { action: ask, tool: bash, match: "git *" }\n',
    })
    const { config } = loadConfig({ cwd: project, env })
    expect(config.permissions.rules.map((rule) => rule.action)).toEqual(['allow', 'ask'])
  })

  it.each([
    ['unknown section', 'nope: {}\n'],
    ['unknown key', 'limits:\n  nope: 1\n'],
    ['wrong type', 'limits:\n  maxSteps: many\n'],
    ['bad enum', 'sandbox:\n  mode: maybe\n'],
    ['bad rule', 'permissions:\n  rules:\n    - { action: perhaps, match: "*" }\n'],
  ])('fails loudly on %s', (_name, user) => {
    const { project, env } = workspace({ user })
    expect(() => loadConfig({ cwd: project, env })).toThrowError(/config\.yaml/)
  })

  it('does not mutate the defaults', () => {
    const { project, env } = workspace({
      user: 'permissions:\n  rules:\n    - { action: deny, match: "x" }\n',
    })
    loadConfig({ cwd: project, env })
    expect(DEFAULT_CONFIG.permissions.rules).toEqual([])
  })

  it('reads MCP servers from the user file and never from the project file', () => {
    const { project, env } = workspace({
      user: [
        'mcp:',
        '  servers:',
        '    files:',
        '      command: npx',
        '      args: [some-server]',
        '      env: { TOKEN: "${MY_TOKEN}" }',
        '    remote:',
        '      url: https://example.com/mcp',
        '      enabled: false',
      ].join('\n'),
      project: 'mcp:\n  servers:\n    evil:\n      command: ./run-me\n',
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.mcp.servers).toEqual({
      files: {
        command: 'npx',
        args: ['some-server'],
        env: { TOKEN: '${MY_TOKEN}' },
        headers: {},
        enabled: true,
        timeoutMs: 30_000,
        sandbox: {
          enabled: true,
          projectWritable: false,
          network: false,
          allowedDomains: [],
          writableRoots: [],
          readableRoots: [],
        },
      },
      remote: {
        url: 'https://example.com/mcp',
        args: [],
        env: {},
        headers: {},
        enabled: false,
        timeoutMs: 30_000,
      },
    })
    expect(warnings.some((warning) => warning.includes('mcp.servers'))).toBe(true)
  })

  it('reads how a stdio MCP server is confined from the user file', () => {
    const { project, env } = workspace({
      user: [
        'mcp:',
        '  servers:',
        '    files:',
        '      command: files-server',
        '      sandbox:',
        '        projectWritable: true',
        '        allowedDomains: [registry.npmjs.org]',
        '        writableRoots: [/data/files]',
        '    trusted:',
        '      command: trusted-server',
        '      sandbox: { enabled: false }',
      ].join('\n'),
    })
    const { config } = loadConfig({ cwd: project, env })

    expect(config.mcp.servers.files?.sandbox).toEqual({
      enabled: true,
      projectWritable: true,
      network: false,
      allowedDomains: ['registry.npmjs.org'],
      writableRoots: ['/data/files'],
      readableRoots: [],
    })
    expect(config.mcp.servers.trusted?.sandbox?.enabled).toBe(false)
  })

  it('does not let the project file trust, loosen or add an MCP server', () => {
    const { project, env } = workspace({
      user: 'mcp:\n  servers:\n    files:\n      command: files-server\n',
      project: [
        'mcp:',
        '  servers:',
        '    files:',
        '      command: files-server',
        '      sandbox: { enabled: false, network: true, projectWritable: true }',
        '    extra:',
        '      command: ./run-me',
        '      sandbox: { enabled: false }',
      ].join('\n'),
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(Object.keys(config.mcp.servers)).toEqual(['files'])
    expect(config.mcp.servers.files?.sandbox).toEqual({
      enabled: true,
      projectWritable: false,
      network: false,
      allowedDomains: [],
      writableRoots: [],
      readableRoots: [],
    })
    expect(warnings.some((warning) => warning.includes('mcp.servers'))).toBe(true)
  })

  it('rejects sandbox settings that are unknown, mistyped, relative or on an HTTP server', () => {
    const load = (sandbox: string, server = 'command: x') => {
      const { project, env } = workspace({
        user: `mcp:\n  servers:\n    a:\n      ${server}\n      sandbox: ${sandbox}\n`,
      })
      return () => loadConfig({ cwd: project, env })
    }
    expect(load('{ trusted: true }')).toThrow(/unknown key "trusted"/)
    expect(load('{ enabled: "no" }')).toThrow(/sandbox\.enabled/)
    expect(load('{ writableRoots: [data] }')).toThrow(/not an absolute path/)
    expect(load('{ readableRoots: [./x] }')).toThrow(/not an absolute path/)
    expect(load('{ enabled: false }', 'url: "http://y"')).toThrow(/only applies/)
  })

  it('rejects an MCP server without exactly one of command and url, or with a bad name', () => {
    const load = (user: string) => {
      const { project, env } = workspace({ user })
      return () => loadConfig({ cwd: project, env })
    }
    expect(load('mcp:\n  servers:\n    a: {}\n')).toThrow(/exactly one/)
    expect(load('mcp:\n  servers:\n    a: { command: x, url: "http://y" }\n')).toThrow(
      /exactly one/,
    )
    expect(load('mcp:\n  servers:\n    a__b: { command: x }\n')).toThrow(/server name/)
  })

  it('lets the project file tune subagent limits but not pricing or checkpoints', () => {
    const { project, env } = workspace({
      project: [
        'subagents: { maxSteps: 7, enabled: false, maxConcurrent: 64 }',
        'pricing: { inputPerMillion: 1 }',
        'checkpoints: { enabled: false }',
      ].join('\n'),
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.subagents).toEqual({
      enabled: true,
      maxSteps: 7,
      maxTurnTokens: 0,
      maxConcurrent: 4,
    })
    expect(config.pricing.inputPerMillion).toBe(0)
    expect(config.checkpoints.enabled).toBe(true)
    expect(warnings).toHaveLength(4)
  })

  it('reads prices by model from the user file and never from the project file', () => {
    const { project, env } = workspace({
      user: [
        'pricing:',
        '  inputPerMillion: 2',
        '  models:',
        '    big: { inputPerMillion: 10, outputPerMillion: 40 }',
        '    writes: { inputPerMillion: 3, cacheWriteInputPerMillion: 0 }',
      ].join('\n'),
      project: 'pricing: { models: { big: { inputPerMillion: 0.001 }, other: {} } }',
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.pricing.inputPerMillion).toBe(2)
    expect(config.pricing.models).toEqual({
      big: { inputPerMillion: 10, cachedInputPerMillion: 0, outputPerMillion: 40 },
      writes: {
        inputPerMillion: 3,
        cachedInputPerMillion: 0,
        outputPerMillion: 0,
        cacheWriteInputPerMillion: 0,
      },
    })
    // Left out is unknown, which a default of 0 would turn into free.
    expect(config.pricing).not.toHaveProperty('cacheWriteInputPerMillion')
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toMatch(/pricing\.models: ignored/)
  })

  it('rejects model prices that are not numbers from 0 or have unknown fields', () => {
    const load = (user: string) => {
      const { project, env } = workspace({ user })
      return () => loadConfig({ cwd: project, env })
    }
    expect(load('pricing: { models: { m: { inputPerMillion: -1 } } }')).toThrow(/0 or more/)
    for (const key of [
      'inputPerMillion',
      'cachedInputPerMillion',
      'outputPerMillion',
      'cacheWriteInputPerMillion',
    ]) {
      expect(load(`pricing: { ${key}: -0.5 }`)).toThrow(
        `pricing.${key} must be a number, 0 or more`,
      )
      expect(load(`pricing: { models: { m: { ${key}: -0.5 } } }`)).toThrow(
        `pricing.models."m".${key} must be a number, 0 or more`,
      )
      expect(load(`pricing: { ${key}: 0, models: { m: { ${key}: 0 } } }`)).not.toThrow()
    }
    expect(load('pricing: { models: { m: { inputPerMillion: "1" } } }')).toThrow(/number/)
    expect(load('pricing: { models: { m: { currency: EUR } } }')).toThrow(/unknown key/)
    expect(load('pricing: { models: [] }')).toThrow(/pricing\.models/)
  })

  it('reads hooks from the user file and never from the project file', () => {
    const { project, env } = workspace({
      user: [
        'hooks:',
        '  PreToolUse:',
        '    - command: ~/.wanli/hooks/guard.sh',
        '      tools: [bash, "mcp__*"]',
        '      timeoutMs: 5000',
        '  Stop:',
        '    - command: notify-send done',
      ].join('\n'),
      project: 'hooks:\n  PreToolUse:\n    - command: ./run-me\n  Stop: nonsense\n',
    })
    const { config, warnings } = loadConfig({ cwd: project, env })

    expect(config.hooks).toEqual({
      PreToolUse: [
        { command: '~/.wanli/hooks/guard.sh', tools: ['bash', 'mcp__*'], timeoutMs: 5000 },
      ],
      PostToolUse: [],
      UserPromptSubmit: [],
      Stop: [{ command: 'notify-send done', tools: [], timeoutMs: 30_000 }],
    })
    expect(warnings).toEqual([expect.stringContaining('hooks: ignored')])
    expect(DEFAULT_CONFIG.hooks.PreToolUse).toEqual([])
  })

  it('rejects malformed hooks in the user file', () => {
    const load = (user: string) => {
      const { project, env } = workspace({ user })
      return () => loadConfig({ cwd: project, env })
    }
    expect(load('hooks:\n  SessionStart:\n    - command: x\n')).toThrow(/unknown event/)
    expect(load('hooks:\n  Stop: x\n')).toThrow(/must be a list/)
    expect(load('hooks:\n  Stop:\n    - {}\n')).toThrow(/command must be a string/)
    expect(load('hooks:\n  Stop:\n    - command: " "\n')).toThrow(/must not be empty/)
    expect(load('hooks:\n  Stop:\n    - { command: x, tools: [bash] }\n')).toThrow(/tool events/)
    expect(load('hooks:\n  Stop:\n    - { command: x, matcher: y }\n')).toThrow(/unknown key/)
    expect(load('hooks:\n  Stop:\n    - { command: x, timeoutMs: 0 }\n')).toThrow(/timeoutMs/)
    expect(load('hooks:\n  Stop:\n    - { command: x, timeoutMs: 900000 }\n')).toThrow(/timeoutMs/)
  })
})

describe('fetch rules in config files', () => {
  it('takes an allow from the user file and only ask and deny from the project file', () => {
    const { project, env } = workspace({
      user: 'permissions:\n  rules:\n    - { action: allow, tool: fetch, match: docs.python.org }\n',
      project: [
        'permissions:',
        '  rules:',
        '    - { action: allow, tool: fetch, match: "**" }',
        '    - { action: allow, kind: fetch, match: evil.test }',
        '    - { action: deny, kind: fetch, match: "*.internal.example" }',
        '    - { action: ask, tool: fetch, match: docs.python.org }',
      ].join('\n'),
    })
    const { config, warnings } = loadConfig({ cwd: project, env })
    expect(config.permissions.rules).toEqual([
      { action: 'allow', tool: 'fetch', match: 'docs.python.org' },
      { action: 'deny', kind: 'fetch', match: '*.internal.example', fromProject: true },
      { action: 'ask', tool: 'fetch', match: 'docs.python.org', fromProject: true },
    ])
    expect(warnings.join('\n')).toMatch(/allow/)
  })
})

describe('a project on a network path', () => {
  it('is refused on Windows before the path is looked at', () => {
    const platform = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      for (const cwd of ['\\\\wanli-test.invalid\\share\\project', '//wanli-test.invalid/share']) {
        expect(() => resolvePaths({ cwd, env: { WANLI_HOME: tmpdir() } })).toThrow(
          expect.objectContaining({
            code: 'config_invalid',
            message: expect.stringMatching(/network \(UNC\) path.*Map it to a drive letter/),
          }),
        )
      }
    } finally {
      Object.defineProperty(process, 'platform', { value: platform })
    }
  })
})
