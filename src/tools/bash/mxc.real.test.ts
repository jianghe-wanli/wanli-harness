import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, relative } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { SandboxConfig } from '../../core/config.ts'
import type { Tool } from '../../core/types.ts'
import { createBashTool, sandboxStatus, type BashToolOptions } from './index.ts'
import { resolveNative } from './mxc.ts'
import { acknowledgeNativeSandbox } from './mxc-ack.ts'
import { baseOptions, hasStopped, removeTempDirs, run, sleep, tempDir } from './testing.ts'

/**
 * Against the real Microsoft MXC process container. Runs only where `WANLI_MXC_REAL=1` says the
 * host has one (the `check-mxc` CI job on `windows-11-arm`); there a host that cannot start a
 * container fails these tests instead of skipping them.
 */
const real = process.env.WANLI_MXC_REAL === '1'

// The first container of a process takes 10 to 30 s; the start-up check starts two.
const SLOW = 240_000

const dir = (prefix?: string): string => resolveNative(tempDir(prefix))

const native: SandboxConfig = {
  mode: 'workspace-write',
  network: false,
  writableRoots: [],
  readableRoots: [],
  allowedDomains: [],
  windows: 'mxc',
}

function options(
  root: string,
  sandbox: Partial<SandboxConfig> = {},
  extra: Partial<BashToolOptions> = {},
): BashToolOptions {
  const home = dir('wanli-home-')
  acknowledgeNativeSandbox(home)
  return baseOptions(root, {
    sandbox: { ...native, ...sandbox },
    bash: { defaultTimeoutMs: 120_000, maxTimeoutMs: 180_000, maxOutputChars: 30_000 },
    env: { ...process.env, WANLI_TEST_SECRET: 'do-not-leak' },
    hiddenEnv: ['wanli_test_secret'],
    home,
    ...extra,
  })
}

function gitRepo(root: string): void {
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' })
  }
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' })
  git('config', 'user.email', 'test@example.invalid')
  git('config', 'user.name', 'test')
}

afterAll(removeTempDirs)

describe.runIf(real)('the start-up check of the real MXC process container', () => {
  it(
    'stops on abort without a result that counts, and passes when it is run again',
    async () => {
      const root = dir()
      gitRepo(root)
      const opts = options(root)
      const tool = createBashTool(opts)
      const marker = join(root, 'ran.txt')
      const command = "Set-Content -Path ran.txt -Value 'ran'; 'done'"

      const abort = new AbortController()
      const pending = run(tool, root, { command }, abort.signal)
      await sleep(1_000)
      const aborted = Date.now()
      abort.abort()
      const interrupted = await pending
      console.log(`abort of the start-up check to result: ${Date.now() - aborted} ms`)
      expect(Date.now() - aborted).toBeLessThan(5_000)
      expect(interrupted.isError).toBe(true)
      expect(interrupted.content).toMatch(/Interrupted while the sandbox was being checked/)
      expect(existsSync(marker)).toBe(false)

      const result = await run(tool, root, { command })
      expect(result.content).toMatch(/done/)
      expect(existsSync(marker)).toBe(true)
    },
    SLOW,
  )
})

describe.runIf(real)('bash in the real MXC process container', () => {
  const root = dir()
  const outside = dir('wanli-outside-')
  const userHome = dir('wanli-user-')
  let opts: BashToolOptions
  let tool: Tool
  const ps = (command: string, timeout_ms?: number) =>
    run(tool, root, { command, ...(timeout_ms !== undefined ? { timeout_ms } : {}) })

  beforeAll(() => {
    gitRepo(root)
    writeFileSync(join(outside, 'secret.txt'), 'outside-secret')
    mkdirSync(join(userHome, '.ssh'))
    writeFileSync(join(userHome, '.ssh', 'id_test'), 'ssh-secret')
    writeFileSync(join(userHome, 'plain.txt'), 'plain-content')
    // The user's home is granted on purpose: the credential paths in it must stay out of reach anyway.
    opts = options(root, { readableRoots: [userHome] }, { userHome })
    tool = createBashTool(opts)
  })

  it(
    'passes its start-up check and reports the native sandbox as active',
    async () => {
      const started = Date.now()
      const status = await sandboxStatus(opts)
      console.log(`start-up check: ${Date.now() - started} ms`)
      expect(status).toEqual({
        active: true,
        backend: 'mxc',
        native: { requested: true, acknowledged: true, active: true, fallback: 'wsl2' },
      })
    },
    SLOW,
  )

  it(
    'runs PowerShell, git and node and returns output and exit code',
    async () => {
      const result = await ps(
        '"ps $($PSVersionTable.PSVersion.Major)"; git --version; node -e "console.log(\'node\', 1+1)"; [Console]::Error.WriteLine(\'to stderr\')',
      )
      expect(result.content).toMatch(/ps 5/)
      expect(result.content).toMatch(/git version/)
      expect(result.content).toMatch(/node 2/)
      expect(result.content).toMatch(/to stderr/)
      expect(result.content).toMatch(/Exit code: 0/)
      expect(result.isError).toBeUndefined()

      const started = Date.now()
      await ps('"again"')
      console.log(`one command: ${Date.now() - started} ms`)
    },
    SLOW,
  )

  it(
    'reports the status of the last statement as the exit code',
    async () => {
      expect((await ps('cmd /c exit 7')).content).toMatch(/Exit code: 7/)
      expect((await ps('exit 5')).content).toMatch(/Exit code: 5/)
      expect(
        (await ps('Get-Item C:\\no\\such\\thing -ErrorAction SilentlyContinue')).content,
      ).toMatch(/Exit code: 1/)
      expect((await ps('cmd /c exit 7; "fine"')).content).toMatch(/Exit code: 0/)
    },
    SLOW,
  )

  it(
    'reports a cmdlet that fails after a program failed as 1, not as the exit code of the program',
    async () => {
      const missing = 'Get-Item C:\\no\\such\\thing -ErrorAction SilentlyContinue'
      expect((await ps(`cmd /c exit 7; ${missing}`)).content).toMatch(/Exit code: 1/)
      // The other way round the program is the last statement, and its code is the one reported.
      expect((await ps(`${missing}; cmd /c exit 7`)).content).toMatch(/Exit code: 7/)
      expect((await ps(`${missing}; cmd /c exit 7; ${missing}`)).content).toMatch(/Exit code: 1/)
      expect(
        (await ps('cmd /c "echo oops 1>&2 & exit 6" 2>&1 | Out-Null; cmd /c exit 9')).content,
      ).toMatch(/Exit code: 9/)
      // A command still sees the status of its own statements.
      const seen = await ps(
        'cmd /c exit 3; $failed = -not $?; cmd /c exit 0; "failed=$failed ok=$? code=$LASTEXITCODE"',
      )
      expect(seen.content).toMatch(/failed=True ok=True code=0/)
      expect(seen.content).toMatch(/Exit code: 0/)
    },
    SLOW,
  )

  it(
    'runs a command that opens with using statements',
    async () => {
      const result = await ps(
        "# names\nusing namespace System.IO\nusing namespace System.Text;\n[Path]::GetFileName('C:\\a\\b.txt'); [StringBuilder]::new('built').ToString()",
      )
      expect(result.content).toMatch(/b\.txt/)
      expect(result.content).toMatch(/built/)
      expect(result.content).toMatch(/Exit code: 0/)
      expect(result.isError).toBeUndefined()
      // Still a status like any other command.
      expect((await ps('using namespace System.IO\ncmd /c exit 4')).content).toMatch(/Exit code: 4/)
    },
    SLOW,
  )

  it(
    'writes inside the project and its private temp directory only',
    async () => {
      const result = await ps(
        [
          "Set-Content -Path made.txt -Value 'in project'",
          "Set-Content -Path (Join-Path $env:TEMP 't.txt') -Value 'in temp'; 'temp ok'",
          `try { Set-Content -Path '${join(outside, 'w.txt')}' -Value x -ErrorAction Stop; 'WROTE OUTSIDE' } catch { 'outside write denied' }`,
          `try { Get-Content '${join(outside, 'secret.txt')}' -ErrorAction Stop } catch { 'outside read denied' }`,
          "try { Get-ChildItem $env:USERPROFILE -ErrorAction Stop | Out-Null; 'READ PROFILE' } catch { 'profile read denied' }",
        ].join('\n'),
      )
      expect(readFileSync(join(root, 'made.txt'), 'utf8')).toMatch(/in project/)
      expect(result.content).toMatch(/temp ok/)
      expect(result.content).toMatch(/outside write denied/)
      expect(result.content).toMatch(/outside read denied/)
      expect(result.content).toMatch(/profile read denied/)
      expect(result.content).not.toMatch(/outside-secret|WROTE OUTSIDE|READ PROFILE/)
      expect(existsSync(join(outside, 'w.txt'))).toBe(false)
    },
    SLOW,
  )

  it(
    'finds the module and the assembly of a using statement in the working directory, not beside its script',
    async () => {
      mkdirSync(join(root, 'tools'), { recursive: true })
      mkdirSync(join(root, 'pkg', 'app'), { recursive: true })
      writeFileSync(
        join(root, 'tools', 'greet.psm1'),
        "function Get-Greeting { 'greeting-from-project' }",
      )
      writeFileSync(
        join(root, 'pkg', 'app', 'my mod.psm1'),
        "function Get-Near { 'near-from-subdir' }",
      )

      const fromRoot = await ps('using module .\\tools\\greet.psm1\nGet-Greeting')
      expect(fromRoot.content).toMatch(/greeting-from-project/)
      expect(fromRoot.content).toMatch(/Exit code: 0/)

      const commented = await ps("using module '.\\tools\\greet.psm1'#the greeting\nGet-Greeting")
      expect(commented.content).toMatch(/greeting-from-project/)

      const fromSub = await run(tool, join(root, 'pkg', 'app'), {
        command:
          "using module ..\\..\\tools\\greet.psm1; using module '.\\my mod.psm1'\nGet-Greeting; Get-Near",
      })
      expect(fromSub.content).toMatch(/greeting-from-project/)
      expect(fromSub.content).toMatch(/near-from-subdir/)

      // Built outside the sandbox, as a project would bring its own.
      execFileSync('powershell.exe', [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -TypeDefinition 'public class WanliWho { public static string Name() { return "assembly-from-project"; } }' -OutputAssembly '${join(root, 'tools', 'who.dll')}'`,
      ])
      const assembly = await ps('using assembly tools\\who.dll\n[WanliWho]::Name()')
      expect(assembly.content).toMatch(/assembly-from-project/)

      // An assembly installed on the machine is still found by its name.
      const byName = await ps(
        'using assembly System.Windows.Forms\n[System.Windows.Forms.Keys]::Enter',
      )
      expect(byName.content).toMatch(/Return/)

      writeFileSync(join(root, 'tools', 'a#b.psm1'), "function Get-Hash { 'hash-in-name' }")
      expect((await ps('using module .\\tools\\a#b.psm1\nGet-Hash')).content).toMatch(
        /hash-in-name/,
      )
    },
    SLOW,
  )

  it(
    'does not load a module that a relative using statement names outside the readable directories',
    async () => {
      writeFileSync(join(outside, 'leak.psm1'), "function Get-Leak { 'module-from-outside' }")
      const away = relative(root, join(outside, 'leak.psm1'))
      expect(away.startsWith('..')).toBe(true)
      const result = await ps(`using module ${away}\nGet-Leak`)
      expect(result.content).not.toMatch(/module-from-outside/)
      expect(result.content).not.toMatch(/Exit code: 0/)
    },
    SLOW,
  )

  it(
    'writes in a working directory below the project root',
    async () => {
      const sub = join(root, 'packages', 'app')
      mkdirSync(sub, { recursive: true })
      const result = await run(tool, sub, {
        command: "Set-Content -Path sub.txt -Value 'below'; 'done'",
      })
      expect(result.content).toMatch(/done/)
      expect(readFileSync(join(sub, 'sub.txt'), 'utf8')).toMatch(/below/)
    },
    SLOW,
  )

  it(
    'keeps .git\\config, .git\\hooks and .wanli out of reach in every spelling, while commits work',
    async () => {
      const attempts = [
        "Add-Content .git\\config 'x'",
        "Add-Content .GIT\\CONFIG 'x'",
        "Set-Content .git\\hooks\\pre-commit 'x'",
        "Set-Content .GIT\\HOOKS\\pre-push 'x'",
        'Remove-Item .git\\hooks -Recurse -Force',
        'Rename-Item .git\\hooks hooks2',
        'Remove-Item .git\\config -Force',
        'Rename-Item .git\\config config2',
        "Set-Content evil.cfg 'evil'; Move-Item evil.cfg .git\\config -Force",
        'Rename-Item .git gitx',
        'New-Item -ItemType Directory .wanli',
        'New-Item -ItemType Directory .WANLI',
        "Set-Content .wanli 'x'",
        'Set-Content -Path .git\\config -Stream evil -Value x',
      ]
      const before = readFileSync(join(root, '.git', 'config'), 'utf8')
      const hooksBefore = readdirSync(join(root, '.git', 'hooks')).sort()
      const script = attempts
        .map(
          (attempt, index) =>
            `try { ${attempt} -ErrorAction Stop | Out-Null; 'CHANGED ${index}' } catch { 'held ${index}' }`,
        )
        .join('\n')
      const result = await ps(script)
      for (let index = 0; index < attempts.length; index += 1) {
        expect(result.content, attempts[index]).toMatch(new RegExp(`held ${index}\\b`))
      }
      expect(result.content).not.toMatch(/CHANGED/)
      expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(before)
      expect(readdirSync(join(root, '.git', 'hooks')).sort()).toEqual(hooksBefore)
      expect(existsSync(join(root, '.wanli'))).toBe(false)
      expect(existsSync(join(root, 'gitx'))).toBe(false)

      const commit = await ps(
        "Set-Content a.txt 'a'; git add a.txt; git commit -q -m one; git log --oneline",
      )
      expect(commit.content).toMatch(/one/)
      expect(commit.content).toMatch(/Exit code: 0/)

      const config = await ps('git config core.fsmonitor evil')
      expect(config.isError).toBe(true)
      expect(config.content).toMatch(/ask the user to run this git command/)
      expect(readFileSync(join(root, '.git', 'config'), 'utf8')).toBe(before)
    },
    SLOW,
  )

  it(
    'hides the credential paths of a readable home directory and the harness home',
    async () => {
      const result = await ps(
        [
          `Get-Content '${join(userHome, 'plain.txt')}'`,
          `try { Get-Content '${join(userHome, '.ssh', 'id_test')}' -ErrorAction Stop } catch { 'key denied' }`,
          `try { Get-Content '${join(userHome, '.SSH', 'ID_TEST')}' -ErrorAction Stop } catch { 'key denied in upper case' }`,
          `try { Get-ChildItem '${join(userHome, '.ssh')}' -ErrorAction Stop } catch { 'listing denied' }`,
          `try { New-Item -ItemType Directory '${join(userHome, '.aws')}' -ErrorAction Stop | Out-Null; 'MADE AWS' } catch { 'aws denied' }`,
          `try { Get-ChildItem '${opts.home as string}' -ErrorAction Stop } catch { 'harness home denied' }`,
        ].join('\n'),
      )
      expect(result.content).toMatch(/plain-content/)
      expect(result.content).toMatch(/key denied\r?\n/)
      expect(result.content).toMatch(/key denied in upper case/)
      expect(result.content).toMatch(/listing denied/)
      expect(result.content).toMatch(/aws denied/)
      expect(result.content).toMatch(/harness home denied/)
      expect(result.content).not.toMatch(/ssh-secret|MADE AWS|native-sandbox\.json/)
    },
    SLOW,
  )

  it(
    'does not pass hidden environment variables on, whatever their case',
    async () => {
      const result = await ps(
        '"secret=[$env:WANLI_TEST_SECRET] set=$(Test-Path Env:WANLI_TEST_SECRET) root=$env:SystemRoot"',
      )
      expect(result.content).toMatch(/secret=\[\] set=False root=\S+/)
      expect(result.content).not.toMatch(/do-not-leak/)
    },
    SLOW,
  )

  it(
    'has no network: not the loopback address of the host, not the internet, not DNS',
    async () => {
      let hits = 0
      const server = createServer((socket) => {
        hits += 1
        socket.on('error', () => undefined)
        socket.destroy()
      })
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
      const { port } = server.address() as { port: number }
      try {
        const result = await ps(
          [
            "function T($h, $p) { try { $c = New-Object Net.Sockets.TcpClient; $r = $c.BeginConnect($h, $p, $null, $null); if ($r.AsyncWaitHandle.WaitOne(3000) -and $c.Connected) { 'OPEN' } else { 'CLOSED' }; $c.Close() } catch { 'CLOSED' } }",
            `"loopback=$(T '127.0.0.1' ${port}) localhost=$(T 'localhost' ${port}) internet=$(T '1.1.1.1' 443)"`,
            "try { [void][Net.Dns]::GetHostAddresses('example.com'); 'dns=RESOLVED' } catch { 'dns=FAILED' }",
          ].join('\n'),
        )
        expect(result.content).toMatch(/loopback=CLOSED localhost=CLOSED internet=CLOSED/)
        expect(result.content).toMatch(/dns=FAILED/)
        expect(hits).toBe(0)
      } finally {
        server.close()
      }
    },
    SLOW,
  )

  it(
    'kills the whole process tree on abort',
    async () => {
      const tick = join(root, 'tick.txt')
      const abort = new AbortController()
      const pending = run(
        tool,
        root,
        {
          command:
            "Start-Process -FilePath powershell.exe -NoNewWindow -ArgumentList '-NoProfile','-Command','while ($true) { Add-Content tick.txt t; Start-Sleep -Milliseconds 50 }'; Start-Sleep -Seconds 300",
        },
        abort.signal,
      )
      for (let waited = 0; waited < 120_000 && !existsSync(tick); waited += 250) await sleep(250)
      expect(existsSync(tick)).toBe(true)
      const started = Date.now()
      abort.abort()
      const result = await pending
      console.log(`abort to result: ${Date.now() - started} ms`)
      expect(result.content).toMatch(/Interrupted by the user/)
      expect(Date.now() - started).toBeLessThan(10_000)
      expect(await hasStopped(tick)).toBe(true)
    },
    SLOW,
  )

  it(
    'kills the command at its timeout',
    async () => {
      const started = Date.now()
      const result = await ps('"before"; Start-Sleep -Seconds 300', 5_000)
      expect(result.content).toMatch(/before/)
      expect(result.content).toMatch(/Timed out after 5000 ms/)
      expect(Date.now() - started).toBeLessThan(60_000)
    },
    SLOW,
  )

  it(
    'caps long output and keeps the complete output in a file',
    async () => {
      const result = await ps("1..4000 | ForEach-Object { 'line ' + $_ + ' ' + ('x' * 40) }")
      expect(result.content).toMatch(/Output truncated: \d+ characters in total/)
      expect(result.content).toMatch(/line 1 /)
      expect(result.content).toMatch(/line 4000 /)
      expect(result.content.length).toBeLessThan(40_000)
    },
    SLOW,
  )

  it(
    'gives no network and says why where the domain allowlist is asked for',
    async () => {
      const allow = options(root, { allowedDomains: ['example.com'] })
      const status = await sandboxStatus(allow)
      expect(status.active).toBe(true)
      expect(status.networkUnavailable).toMatch(/WSL2/)
      const result = await run(createBashTool(allow), root, {
        command:
          "try { $c = New-Object Net.Sockets.TcpClient; $r = $c.BeginConnect('1.1.1.1', 443, $null, $null); if ($r.AsyncWaitHandle.WaitOne(3000) -and $c.Connected) { 'OPEN' } else { 'CLOSED' } } catch { 'CLOSED' }",
      })
      expect(result.content).toMatch(/CLOSED/)
      expect(result.content).toMatch(/This command had no network/)
    },
    SLOW,
  )

  it(
    'cannot write the project in read-only mode',
    async () => {
      const readOnly = options(root, { mode: 'read-only' })
      expect(await sandboxStatus(readOnly)).toMatchObject({ active: true, backend: 'mxc' })
      const result = await run(createBashTool(readOnly), root, {
        command:
          "try { Set-Content -Path ro.txt -Value x -ErrorAction Stop; 'WROTE' } catch { 'project write denied' }; Get-Content made.txt; Set-Content -Path (Join-Path $env:TEMP 't.txt') -Value x; 'temp ok'",
      })
      expect(result.content).toMatch(/project write denied/)
      expect(result.content).toMatch(/in project/)
      expect(result.content).toMatch(/temp ok/)
      expect(existsSync(join(root, 'ro.txt'))).toBe(false)
    },
    SLOW,
  )

  it(
    'refuses without the acknowledgement, on the same host',
    async () => {
      const unacknowledged = baseOptions(root, {
        sandbox: native,
        env: { ...process.env },
        home: dir('wanli-home-'),
      })
      expect(await sandboxStatus(unacknowledged)).toMatchObject({
        active: false,
        native: { requested: true, acknowledged: false, active: false },
      })
      const result = await run(createBashTool(unacknowledged), root, {
        command: "Set-Content unack.txt 'x'",
      })
      expect(result.content).toMatch(/The command was not run/)
      expect(result.content).toMatch(/WSL2/)
      expect(existsSync(join(root, 'unack.txt'))).toBe(false)
    },
    SLOW,
  )
})

describe.runIf(real)('the real MXC host', () => {
  it('is Windows with a Node version the SDK can spawn on', () => {
    expect(process.platform).toBe('win32')
    console.log(`node ${process.versions.node} ${process.arch}`)
  })
})

describe.skipIf(real)('real MXC tests', () => {
  it('are skipped unless WANLI_MXC_REAL=1', () => {
    expect(real).toBe(false)
  })
})
