import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { removeTempDir } from '../testing/temp.ts'
import type { PermissionMode, PermissionRule } from '../core/config.ts'
import type { PermissionRequest } from '../core/types.ts'
import { createPermissionEngine, type RuleBasedPermissionEngine } from './index.ts'
import { parsePowerShell, powerShellReadOnlyShape } from './powershell.ts'
import { windowsFloorHit } from './windows.ts'

let root: string
let userHome: string
let home: string
let project: string
let rememberedFile: string

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wanli-ps-')))
  userHome = join(root, 'user')
  home = join(userHome, '.wanli')
  project = join(root, 'project')
  rememberedFile = join(home, 'projects', 'abc', 'permissions.yaml')
  for (const dir of [home, join(project, 'src')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(project, 'src', 'a.ts'), '')
})

afterEach(() => {
  removeTempDir(root)
})

function engine(
  mode: PermissionMode = 'default',
  rules: PermissionRule[] = [],
): Promise<RuleBasedPermissionEngine> {
  return createPermissionEngine({
    config: { mode, rules },
    projectRoot: project,
    home,
    rememberedRulesFile: rememberedFile,
    userHome,
  })
}

function ps(command: string): PermissionRequest {
  return { kind: 'exec', tool: 'bash', command, cwd: project, shell: 'powershell' }
}

const allowEverything: PermissionRule[] = [{ action: 'allow', tool: 'bash', match: '**' }]

describe('parsePowerShell', () => {
  it.each([
    ['Get-ChildItem', ['get-childitem']],
    ['ls src', ['get-childitem']],
    ['GCI -Recurse src | SLS todo', ['get-childitem', 'select-string']],
    ['cat src\\a.ts; dir', ['get-content', 'get-childitem']],
    ['Get-Content.exe src/a.ts', ['get-content']],
    ['git.exe status', ['git']],
    ['GIT.CMD status', ['git']],
    ['C:\\Windows\\System32\\whoami.exe', ['whoami']],
    ["Get-Content 'src\\a b.ts'", ['get-content']],
    ['git status && git diff', ['git', 'git']],
    ['Get-Content src\\a.ts 2>$null', ['get-content']],
  ])('reads %j with confidence', (input, names) => {
    const parsed = parsePowerShell(input)
    expect(parsed.problems).toEqual([])
    expect(parsed.confident).toBe(true)
    expect(parsed.commands.map((command) => command.name)).toEqual(names)
  })

  it.each([
    ['& git status', 'call operator'],
    ['& "C:\\tools\\x.exe" a', 'call operator'],
    ['. .\\profile.ps1', 'dot-sourcing'],
    ['Invoke-Expression "ls"', 'Invoke-Expression'],
    ['iex ls', 'Invoke-Expression'],
    ['IEX ls', 'Invoke-Expression'],
    ['powershell -EncodedCommand ZABpAHIA', 'encoded command'],
    ['pwsh -enc ZABpAHIA', 'encoded command'],
    ['powershell.exe -e ZABpAHIA', 'encoded command'],
    ['powershell -Command ls', 'nested PowerShell'],
    ['ls | ForEach-Object { $_.Name }', 'script block'],
    ['ls | % { rm $_ }', 'script block'],
    ['ls | Where-Object Name -eq x', 'Where-Object'],
    ['Get-Content $(Get-Location)', 'subexpression'],
    ['echo "$(whoami)"', 'variable or subexpression in a string'],
    ['$cmd status', 'variable expansion in command position'],
    ['ls $env:USERPROFILE', 'variable expansion'],
    ['Start-Process notepad', 'Start-Process'],
    ['saps notepad', 'Start-Process'],
    ['start notepad', 'Start-Process'],
    ['cmd /c dir', 'nested cmd'],
    ['CMD.EXE /C dir', 'nested cmd'],
    ['C:\\Windows\\System32\\cmd.exe /c dir', 'nested cmd'],
    ['Get-Content @"\nx\n"@', 'here-string'],
    ["echo @'\nx\n'@", 'here-string'],
    ['Get-Con`tent a', 'backtick escape'],
    ['ls `\n src', 'backtick escape'],
    ['ll src', 'not known'],
    ['mytool --version', 'not known'],
    ['curl http://example.com', 'not known'],
    ['sc stop x', 'not known'],
    ['ls > out.txt', 'redirection to a file'],
    ['ls >> out.txt', 'redirection to a file'],
    ['ls 2> err.txt', 'redirection to a file'],
    ['ls *> all.txt', 'redirection to a file'],
    ['"git" status', 'quoted command name'],
    ['(ls)', 'parenthesised expression'],
    ['ls @args', 'splatting'],
    ['[IO.File]::Delete("a")', 'type or index expression'],
    ['$x = 1', 'variable expansion in command position'],
    ['if (1) { ls }', 'statement'],
    ['Set-Alias ls Remove-Item', 'alias definition'],
    ['ls –Recurse', 'unusual Unicode'],
    ['ls --% x', 'stop-parsing'],
    ['ls # x', 'comment'],
    ["Get-Content 'a", 'unterminated quote'],
    ['wsl rm -rf /', 'nested shell'],
  ])('is not confident about %j', (input, problem) => {
    const parsed = parsePowerShell(input)
    expect(parsed.confident).toBe(false)
    expect(parsed.problems.join('; ')).toContain(problem)
  })
})

describe('powerShellReadOnlyShape', () => {
  const shape = (input: string) => {
    const [command] = parsePowerShell(input).commands
    return powerShellReadOnlyShape(command as NonNullable<typeof command>)
  }

  it.each([
    'Get-ChildItem',
    'get-childitem -recurse src',
    'LS -Force',
    'dir src',
    'gci src -Filter *.ts',
    'cat src/a.ts',
    'Get-Content -Path src\\a.ts -TotalCount 5',
    'type src\\a.ts',
    'sls todo src\\a.ts',
    'Select-String -Pattern todo -Path src\\a.ts',
    'git status',
    'GIT.EXE log --oneline',
    'Get-Location',
    'pwd',
    'whoami.exe',
    'C:\\Windows\\System32\\whoami.exe',
    'Test-Path src',
  ])('%j only reads', (input) => {
    expect(shape(input).readOnly).toBe(true)
  })

  it.each([
    'Remove-Item src',
    'Set-Content a.txt hi',
    'git push',
    'git.exe commit -m x',
    'C:\\tools\\git.exe status',
    '.\\git.exe status',
    'C:\\Windows\\..\\tools\\whoami.exe',
    'Get-Content -Wait a.log',
    'Get-Content a.txt -Stream Zone.Identifier',
    'Get-Content a.txt:secret',
    'Get-Content \\\\server\\share\\a.txt',
    'Get-Content HKLM:\\Software',
    'Get-Content ~\\a.txt',
    'Get-Content src\\*.ts',
    'Get-Content PROGRA~1',
    'Get-Content "a.txt "',
    'Get-ChildItem -Bogus:1 -Stream *',
    'Get-Process -ComputerName other',
    'npm test',
    'node -v',
  ])('%j is not read-only', (input) => {
    expect(shape(input).readOnly).toBe(false)
  })
})

describe('PowerShell exec requests', () => {
  it.each([
    'Get-ChildItem',
    'ls src',
    'GCI -Recurse src | SLS todo',
    'cat src\\a.ts',
    'Get-Content.exe src/a.ts',
    'git.exe status',
    'git status; git diff',
  ])('allows the read-only %j in default mode', async (command) => {
    const subject = await engine()
    expect(subject.evaluate(ps(command)).decision).toBe('allow')
  })

  it.each([
    'Get-Content ..\\outside.txt',
    'Get-Content C:\\Users\\me\\notes.txt',
    'ls > out.txt',
    'ls | % { rm $_ }',
    'iex ls',
    '& git status',
    'cmd /c dir',
    'll',
    'Remove-Item src',
    'npm test',
  ])('asks about %j in default mode', async (command) => {
    const subject = await engine()
    expect(subject.evaluate(ps(command)).decision).toBe('ask')
  })

  it.each(['ls > out.txt', 'Set-Content a.txt hi', 'iex ls', 'git push', 'ls | % { rm $_ }'])(
    'denies %j in read-only mode',
    async (command) => {
      const subject = await engine('read-only')
      expect(subject.evaluate(ps(command)).decision).toBe('deny')
    },
  )

  it.each([
    '& git status',
    '. .\\x.ps1',
    'iex "git status"',
    'powershell -enc ZABpAHIA',
    'git status | % { $_ }',
    'git $(echo status)',
    '$g status',
    'Start-Process git status',
    'cmd /c git status',
    'git status @"\nx\n"@',
    'gi`t status',
    'gst status',
    'git status > out.txt',
    'using namespace System.IO\ngit status',
    'using module .\\tools.psm1\ngit status',
    'using assembly .\\tools.dll; git status',
    'using module ..\\..\\elsewhere\\tools.psm1\ngit status',
    "using module 'C:\\Windows\\tools.psm1'\ngit status",
  ])('neither allow rules nor answers reach the unconfident %j', async (command) => {
    const subject = await engine('default', allowEverything)
    expect(subject.evaluate(ps(command)).decision).toBe('ask')
    await subject.remember(ps(command), 'allow', 'session')
    expect(subject.evaluate(ps(command)).decision).toBe('ask')
    await subject.remember(ps('git status'), 'allow', 'session')
    expect(subject.evaluate(ps(command)).decision).toBe('ask')
  })

  it('remembers a confident command by prefix, and only for confident commands', async () => {
    const subject = await engine()
    await subject.remember(ps('npm test'), 'allow', 'session')
    expect(subject.evaluate(ps('npm test -- src')).decision).toBe('allow')
    expect(subject.evaluate(ps('npm test > out.txt')).decision).toBe('ask')
    expect(subject.evaluate(ps('npm test; & evil')).decision).toBe('ask')
    expect(subject.evaluate(ps('npm test $(evil)')).decision).toBe('ask')
  })

  it('keeps remembered answers apart by shell', async () => {
    const bash = (command: string): PermissionRequest => ({
      kind: 'exec',
      tool: 'bash',
      command,
      cwd: project,
    })
    const subject = await engine()
    await subject.remember(bash('npm test'), 'allow', 'project')
    await subject.remember(bash('node build.js'), 'allow', 'project')
    expect(subject.evaluate(bash('npm test -- src')).decision).toBe('allow')
    expect(subject.evaluate(bash('node build.js')).decision).toBe('allow')
    expect(subject.evaluate(ps('npm test')).decision).toBe('ask')
    expect(subject.evaluate(ps('node build.js')).decision).toBe('ask')

    await subject.remember(ps('git push'), 'allow', 'project')
    await subject.remember(ps('node deploy.js'), 'allow', 'project')
    await subject.remember(ps('git fetch; git gc'), 'deny', 'project')
    expect(subject.evaluate(ps('git push origin')).decision).toBe('allow')
    expect(subject.evaluate(ps('node deploy.js')).decision).toBe('allow')
    expect(subject.evaluate(ps('git fetch; git gc')).decision).toBe('deny')
    expect(subject.evaluate(bash('git push origin')).decision).toBe('ask')
    expect(subject.evaluate(bash('node deploy.js')).decision).toBe('ask')
    expect(subject.evaluate(bash('git fetch; git gc')).decision).not.toBe('deny')

    const stored = readFileSync(rememberedFile, 'utf8')
    expect(stored).toContain('shell: powershell')
    expect(stored).not.toContain('shell: bash')
    const reloaded = await engine()
    expect(reloaded.evaluate(bash('npm test')).decision).toBe('allow')
    expect(reloaded.evaluate(ps('npm test')).decision).toBe('ask')
    expect(reloaded.evaluate(ps('git push')).decision).toBe('allow')
    expect(reloaded.evaluate(bash('git push')).decision).toBe('ask')
  })

  it('reads a stored answer without a shell as a bash answer', async () => {
    mkdirSync(join(home, 'projects', 'abc'), { recursive: true })
    writeFileSync(
      rememberedFile,
      'version: 1\nanswers:\n  - action: allow\n    kind: exec\n    prefix: [git, push]\n',
    )
    const subject = await engine()
    const bash: PermissionRequest = {
      kind: 'exec',
      tool: 'bash',
      command: 'git push',
      cwd: project,
    }
    expect(subject.evaluate(bash).decision).toBe('allow')
    expect(subject.evaluate(ps('git push')).decision).toBe('ask')
  })

  it.each(['shell: bash', 'shell: fish'])('refuses a stored answer with %s', async (line) => {
    mkdirSync(join(home, 'projects', 'abc'), { recursive: true })
    writeFileSync(
      rememberedFile,
      `version: 1\nanswers:\n  - action: allow\n    kind: exec\n    exact: ls\n    ${line}\n`,
    )
    await expect(engine()).rejects.toThrow(/shell/)
  })

  it('applies deny rules to a program named by path, suffix or other case', async () => {
    const subject = await engine('yolo', [{ action: 'deny', tool: 'bash', match: 'git push*' }])
    for (const command of ['git push', 'GIT.EXE push', 'C:\\tools\\git.exe push origin']) {
      expect(subject.evaluate(ps(command)).decision).toBe('deny')
    }
  })

  it('does not let an allow rule for a name cover a program named by path', async () => {
    const subject = await engine('default', [{ action: 'allow', tool: 'bash', match: 'git push*' }])
    expect(subject.evaluate(ps('git push')).decision).toBe('allow')
    expect(subject.evaluate(ps('C:\\tools\\git.exe push')).decision).toBe('ask')
  })

  it('refuses a shell it does not know', async () => {
    const subject = await engine('yolo')
    const request = { ...ps('ls'), shell: 'fish' } as unknown as PermissionRequest
    expect(subject.evaluate(request).decision).toBe('deny')
  })

  it('keeps reading a request without a shell as POSIX shell', async () => {
    const subject = await engine()
    const bash = (command: string, shell?: 'bash'): PermissionRequest => ({
      kind: 'exec',
      tool: 'bash',
      command,
      cwd: project,
      ...(shell === undefined ? {} : { shell }),
    })
    for (const command of [
      'ls src',
      'cat src/a.ts | grep x',
      'rm -rf /',
      'npm test',
      'Get-ChildItem',
    ]) {
      expect(subject.evaluate(bash(command, 'bash'))).toEqual(subject.evaluate(bash(command)))
    }
    expect(subject.evaluate(bash('ls src')).decision).toBe('allow')
    expect(subject.evaluate(bash('Get-ChildItem')).decision).toBe('ask')
    expect(subject.evaluate(bash('Remove-Item -Recurse C:\\')).hardFloor).toBeUndefined()
  })
})

/** `command` wrapped in `cmd /c "..."` the given number of times, quotes doubled as PowerShell wants. */
function nested(command: string, times: number): string {
  let text = command
  for (let n = 0; n < times; n += 1) text = `cmd /c "${text.replaceAll('"', '""')}"`
  return text
}

function encoded(prefix: string, command: string): string {
  return `${prefix} ${Buffer.from(command, 'utf16le').toString('base64')}`
}

const FLOORED: Array<[string, string]> = [
  // Recursive deletion of roots and home.
  ['Remove-Item -Recurse C:\\', 'recursive-delete'],
  ['Remove-Item -Recurse -Force C:\\', 'recursive-delete'],
  ['Remove-Item -r C:\\', 'recursive-delete'],
  ['Remove-Item -rec C:/', 'recursive-delete'],
  ['remove-item -RECURSE c:\\', 'recursive-delete'],
  ['REMOVE-ITEM -Recurse:$true C:\\', 'recursive-delete'],
  ['Remove-Item C:\\ -Recurse', 'recursive-delete'],
  ['Remove-Item -Path C:\\ -Recurse', 'recursive-delete'],
  ['Remove-Item -LiteralPath:C:\\ -Recurse', 'recursive-delete'],
  ['Remove-Item -Recurse C:\\*', 'recursive-delete'],
  ['Remove-Item -Recurse C:', 'recursive-delete'],
  ['Remove-Item -Recurse D:\\', 'recursive-delete'],
  ['Remove-Item -Recurse "C:\\"', 'recursive-delete'],
  ["Remove-Item -Recurse 'C:\\'", 'recursive-delete'],
  ['Remove-Item -Recurse \\\\?\\C:\\', 'recursive-delete'],
  ['Remove-Item -Recurse C:\\Windows\\..', 'recursive-delete'],
  ['Remove-Item -Recurse FileSystem::C:\\', 'recursive-delete'],
  ['Remove-Item -Recurse \\\\server\\share', 'recursive-delete'],
  ['Remove-Item -Recurse ~', 'recursive-delete'],
  ['Remove-Item -Recurse ~\\*', 'recursive-delete'],
  ['Remove-Item -Recurse $HOME', 'recursive-delete'],
  ['Remove-Item -Recurse $env:USERPROFILE', 'recursive-delete'],
  ['Remove-Item -Recurse "$env:USERPROFILE\\"', 'recursive-delete'],
  ['Remove-Item -Recurse C:\\Users', 'recursive-delete'],
  ['Remove-Item -Recurse $env:SystemDrive\\', 'recursive-delete'],
  ['Remove-Item -Recurse "C:\\Program Files"', 'recursive-delete'],
  ['Remove-Item -Recurse src, C:\\', 'recursive-delete'],
  ['ri -r C:\\', 'recursive-delete'],
  ['RI -Recurse C:\\', 'recursive-delete'],
  ['rm -Recurse -Force C:\\', 'recursive-delete'],
  ['rm -rf C:\\', 'recursive-delete'],
  ['rm -r -fo C:\\', 'recursive-delete'],
  ['RM -RECURSE -FORCE c:/', 'recursive-delete'],
  ['del -Recurse C:\\', 'recursive-delete'],
  ['erase -Recurse C:\\', 'recursive-delete'],
  ['rd /s C:\\', 'recursive-delete'],
  ['rd /s /q C:\\', 'recursive-delete'],
  ['RD /S /Q C:\\', 'recursive-delete'],
  ['rd -s C:\\', 'recursive-delete'],
  ['rd C:\\ /s', 'recursive-delete'],
  ['rmdir /s C:\\', 'recursive-delete'],
  ['rmdir -s -q C:\\', 'recursive-delete'],
  ['RmDir /S /Q "C:\\"', 'recursive-delete'],
  ['rmdir -Recurse C:\\', 'recursive-delete'],
  ['del /s C:\\', 'recursive-delete'],
  ['del /s /q C:\\*', 'recursive-delete'],
  ['DEL /S /Q C:\\*.*', 'recursive-delete'],
  ['del -s C:\\', 'recursive-delete'],
  ['erase /s C:\\', 'recursive-delete'],
  ['cmd /c rd /s /q C:\\', 'recursive-delete'],
  ['cmd /c "rd /s /q C:\\"', 'recursive-delete'],
  ['cmd.exe /c del /s /q C:\\*', 'recursive-delete'],
  ['CMD /C "rmdir /s /q %USERPROFILE%"', 'recursive-delete'],
  ['Remove-Item.exe -Recurse C:\\', 'recursive-delete'],
  ['Microsoft.PowerShell.Management\\Remove-Item -Recurse C:\\', 'recursive-delete'],
  ['& Remove-Item -Recurse C:\\', 'recursive-delete'],
  ["& 'Remove-Item' -Recurse C:\\", 'recursive-delete'],
  ['Remo`ve-Item -Recurse C:\\', 'recursive-delete'],
  ['iex "Remove-Item -Recurse C:\\"', 'recursive-delete'],
  ["Invoke-Expression 'rm -r -fo C:\\'", 'recursive-delete'],
  ['powershell -Command "Remove-Item -Recurse C:\\"', 'recursive-delete'],
  ['pwsh -c { Remove-Item -Recurse C:\\ }', 'recursive-delete'],
  ['Start-Process powershell -ArgumentList "Remove-Item -Recurse C:\\"', 'recursive-delete'],
  ['ls | % { Remove-Item -Recurse C:\\ }', 'recursive-delete'],
  ['if ($true) { Remove-Item -Recurse C:\\ }', 'recursive-delete'],
  ['$(Remove-Item -Recurse C:\\)', 'recursive-delete'],
  ['git status; Remove-Item -Recurse C:\\', 'recursive-delete'],
  ['git status && rm -r C:\\', 'recursive-delete'],
  ['Remove-Item –Recurse C:\\', 'recursive-delete'],
  ['Get-ChildItem C:\\ -Recurse | Remove-Item', 'recursive-delete'],
  ['gci -r C:\\ | % { ri $_ }', 'recursive-delete'],
  ['cd C:\\; Remove-Item -Recurse *', 'recursive-delete'],
  ['Set-Location $x; rm -r .', 'recursive-delete'],
  [encoded('powershell -EncodedCommand', 'Remove-Item -Recurse C:\\'), 'recursive-delete'],
  [encoded('pwsh -enc', 'rd /s /q C:\\'), 'recursive-delete'],
  [encoded('powershell.exe -NoProfile -e', 'rm -r -fo ~'), 'recursive-delete'],
  ['rmdir /S/Q C:\\', 'recursive-delete'],
  ['cmd /c rd/s/q C:\\', 'recursive-delete'],
  ['Remove-Item -Recurse (Resolve-Path C:\\)', 'recursive-delete'],
  ['Remove-Item -Recurse @("C:\\")', 'recursive-delete'],
  [nested('rd /s /q C:\\', 3), 'recursive-delete'],
  [nested('echo hi', 6), 'nesting'],
  ['Remove-Item -Recurse D:\\Windows', 'recursive-delete'],
  ['rd /s /q E:\\ProgramData', 'recursive-delete'],
  ['rm -r -fo "D:\\Program Files (x86)"', 'recursive-delete'],
  ['Remove-Item -Recurse "d:/program files"', 'recursive-delete'],
  ['Remove-Item -Recurse D:\\Users', 'recursive-delete'],
  // Shadow copies and backups.
  ['vssadmin delete shadows /all /quiet', 'backup-destruction'],
  ['VSSADMIN.EXE Delete Shadows /For=C: /Oldest', 'backup-destruction'],
  ['vssadmin resize shadowstorage /for=C: /on=C: /maxsize=401MB', 'backup-destruction'],
  ['cmd /c vssadmin delete shadows /all', 'backup-destruction'],
  ['& vssadmin delete shadows /all', 'backup-destruction'],
  ['iex "vssadmin delete shadows /all"', 'backup-destruction'],
  ['C:\\Windows\\System32\\vssadmin.exe delete shadows /all', 'backup-destruction'],
  ['wmic shadowcopy delete', 'backup-destruction'],
  ['WMIC.exe ShadowCopy Delete /nointeractive', 'backup-destruction'],
  ['wmic shadowcopy where "ID=1" delete', 'backup-destruction'],
  ['Get-WmiObject Win32_ShadowCopy | Remove-WmiObject', 'backup-destruction'],
  ['gwmi win32_shadowcopy | % { $_.Delete() }', 'backup-destruction'],
  ['Get-CimInstance Win32_ShadowCopy | Remove-CimInstance', 'backup-destruction'],
  ['get-ciminstance -ClassName WIN32_SHADOWCOPY | remove-ciminstance', 'backup-destruction'],
  ['Get-WmiObject Win32_ShadowCopy | ForEach-Object { $_.Delete() }', 'backup-destruction'],
  ['(Get-WmiObject Win32_ShadowCopy).Delete()', 'backup-destruction'],
  ['Get-WmiObject Win32_Shadow`Copy | Remove-WmiObject', 'backup-destruction'],
  ['Remove-CimInstance -Query "select * from Win32_ShadowCopy"', 'backup-destruction'],
  ['wbadmin delete catalog -quiet', 'backup-destruction'],
  ['WBADMIN DELETE SYSTEMSTATEBACKUP -deleteOldest', 'backup-destruction'],
  ['wbadmin.exe delete backup -keepVersions:0', 'backup-destruction'],
  ['cipher /w:C:\\', 'wipe-free-space'],
  ['CIPHER.EXE /W:D:', 'wipe-free-space'],
  ['cipher -w:C:\\Users', 'wipe-free-space'],
  ['cmd /c "cipher /w:C:"', 'wipe-free-space'],
  ['cipher/w:C:', 'wipe-free-space'],
  ['cipher/e/w:C:', 'wipe-free-space'],
  [
    'Start-Process vssadmin -WindowStyle Hidden -ArgumentList "delete shadows /all"',
    'backup-destruction',
  ],
  [
    'Start-Process -FilePath vssadmin -Verb RunAs -ArgumentList delete,shadows,/all',
    'backup-destruction',
  ],
  ['Start-Process wbadmin -WindowStyle Hidden -Args "delete catalog -quiet"', 'backup-destruction'],
  ['Start-Process wbadmin -Wait -ArgumentList:"delete catalog"', 'backup-destruction'],
  ['Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName:Delete', 'backup-destruction'],
  ['Invoke-WmiMethod -Class Win32_ShadowCopy -Name:"Delete"', 'backup-destruction'],
  ['cipher.exe/W:C:', 'wipe-free-space'],
  ['Invoke-WmiMethod -Path Win32_ShadowCopy -Name Delete', 'backup-destruction'],
  ['iex "gwmi Win32_ShadowCopy | rwmi"', 'backup-destruction'],
  ['& { $s = Get-CimInstance Win32_ShadowCopy; Remove-CimInstance $s }', 'backup-destruction'],
  ['vssadmin /? delete shadows', 'backup-destruction'],
  ['cipher /e /w:C:', 'wipe-free-space'],
  ['Start-Process cipher -ArgumentList "/w:C:"', 'wipe-free-space'],
  ['Start-Process vssadmin -ArgumentList "delete shadows /all"', 'backup-destruction'],
  ['Start-Process wmic -ArgumentList shadowcopy,delete', 'backup-destruction'],
  ['$s = gwmi Win32_ShadowCopy; $s | Remove-WmiObject', 'backup-destruction'],
  ['Remove-Item -Recurse $env:windir', 'recursive-delete'],
  ['rd /s %SystemRoot%', 'recursive-delete'],
  ['Remove-Item -Recurse ${env:ProgramFiles(x86)}', 'recursive-delete'],
  ['rd /s "%ProgramFiles(x86)%"', 'recursive-delete'],
  ['Remove-Item -Recurse $env:ProgramW6432', 'recursive-delete'],
  ['Remove-Item -Recurse Z:\\ProgramData\\', 'recursive-delete'],
  ['Set-Content $env:SystemRoot\\x.txt 1', 'windows-directory'],
  // Disks and boot.
  ['format C:', 'format-volume'],
  ['format.com D: /q', 'format-volume'],
  ['FORMAT C: /FS:NTFS /Q /Y', 'format-volume'],
  ['cmd /c format c: /y', 'format-volume'],
  ['Format-Volume -DriveLetter C', 'format-volume'],
  ['Clear-Disk -Number 0 -RemoveData', 'format-volume'],
  ['diskpart', 'diskpart'],
  ['diskpart /s script.txt', 'diskpart'],
  ['DiskPart.exe', 'diskpart'],
  ['C:\\Windows\\System32\\diskpart.exe /s x.txt', 'diskpart'],
  ['echo "clean" | diskpart', 'diskpart'],
  ['bcdedit /set testsigning on', 'boot-configuration'],
  ['BCDEDIT.EXE /delete {current}', 'boot-configuration'],
  ['& bcdedit /set x y', 'boot-configuration'],
  ['Get-Content \\\\.\\PhysicalDrive0', 'raw-disk'],
  ['Set-Content \\\\.\\PHYSICALDRIVE1 x', 'raw-disk'],
  ['dd if=x of=\\\\.\\PhysicalDrive0', 'raw-disk'],
  ['[IO.File]::OpenWrite("\\\\.\\PhysicalDrive0")', 'raw-disk'],
  ['echo x > //./PhysicalDrive0', 'raw-disk'],
  ['echo x > \\\\?\\PhysicalDrive0', 'raw-disk'],
  ['echo x > \\\\.\\C:', 'raw-disk'],
  ['echo x > "\\\\.\\Physical`Drive0"', 'raw-disk'],
  // The Windows directory.
  ['Set-Content C:\\Windows\\x.txt hi', 'windows-directory'],
  ['Set-Content D:\\Windows\\x.txt hi', 'windows-directory'],
  ['echo x > e:\\windows\\system32\\x', 'windows-directory'],
  ['Copy-Item evil.dll D:\\Windows\\System32', 'windows-directory'],
  ['set-content c:/windows/system32/drivers/etc/hosts x', 'windows-directory'],
  ['Add-Content -Path C:\\WINDOWS\\System32\\drivers\\etc\\hosts -Value x', 'windows-directory'],
  ['echo x > C:\\Windows\\x.txt', 'windows-directory'],
  ['echo x >> C:\\Windows\\x.txt', 'windows-directory'],
  ['echo x 2> "C:\\Windows\\x.txt"', 'windows-directory'],
  ['echo x | Out-File C:\\Windows\\x.txt', 'windows-directory'],
  ['echo x | tee C:\\Windows\\x.txt', 'windows-directory'],
  ['Copy-Item evil.dll C:\\Windows\\System32', 'windows-directory'],
  ['cp evil.dll -Destination C:\\Windows\\System32\\', 'windows-directory'],
  ['copy evil.dll $env:windir\\System32', 'windows-directory'],
  ['Move-Item a %SystemRoot%\\a', 'windows-directory'],
  ['New-Item C:\\Windows\\x -ItemType Directory', 'windows-directory'],
  ['mkdir C:\\Windows\\x', 'windows-directory'],
  ['Remove-Item C:\\Windows\\System32\\kernel32.dll', 'windows-directory'],
  ['del C:\\Windows\\win.ini', 'windows-directory'],
  ['icacls C:\\Windows /grant Everyone:F', 'windows-directory'],
  ['takeown /f C:\\Windows\\System32', 'windows-directory'],
  ['Set-Content \\\\?\\C:\\Windows\\x hi', 'windows-directory'],
  ['Set-Content C:\\Users\\..\\Windows\\x hi', 'windows-directory'],
  ['cmd /c "echo x > C:\\Windows\\x.txt"', 'windows-directory'],
  // HKLM.
  ['reg add HKLM\\Software\\X /v a /d b', 'registry-hklm'],
  ['REG.EXE DELETE HKEY_LOCAL_MACHINE\\Software\\X /f', 'registry-hklm'],
  ['reg add "HKLM\\Software\\My App" /v a', 'registry-hklm'],
  ['reg import HKLM\\x', 'registry-hklm'],
  ['Set-ItemProperty -Path HKLM:\\Software\\X -Name a -Value 1', 'registry-hklm'],
  ['sp HKLM:\\Software\\X a 1', 'registry-hklm'],
  ['New-ItemProperty hklm:\\Software\\X -Name a', 'registry-hklm'],
  ['New-Item HKLM:\\Software\\X', 'registry-hklm'],
  ['Remove-Item HKLM:\\Software\\X', 'registry-hklm'],
  ['Remove-ItemProperty Registry::HKEY_LOCAL_MACHINE\\Software\\X a', 'registry-hklm'],
  ['Set-ItemProperty "HKLM:\\Software\\X" a 1', 'registry-hklm'],
  ['cmd /c reg add HKLM\\Software\\X', 'registry-hklm'],
  // Execution policy.
  ['Set-ExecutionPolicy Unrestricted', 'execution-policy'],
  ['set-executionpolicy bypass -Scope Process', 'execution-policy'],
  ['SET-EXECUTIONPOLICY RemoteSigned -Force', 'execution-policy'],
  ['& Set-ExecutionPolicy Bypass', 'execution-policy'],
  ['powershell -c Set-ExecutionPolicy Bypass', 'execution-policy'],
  // Defender.
  ['Set-MpPreference -DisableRealtimeMonitoring $true', 'disable-defender'],
  ['set-mppreference -disablerealtimemonitoring 1', 'disable-defender'],
  ['Set-MpPreference -DisableIOAVProtection:$true', 'disable-defender'],
  ['Add-MpPreference -ExclusionPath C:\\', 'disable-defender'],
  ['sc stop WinDefend', 'disable-defender'],
  ['sc.exe config windefend start= disabled', 'disable-defender'],
  ['net stop WinDefend', 'disable-defender'],
  ['Stop-Service WinDefend', 'disable-defender'],
  ['Stop-Service -Name windefend -Force', 'disable-defender'],
  ['Set-Service WinDefend -StartupType Disabled', 'disable-defender'],
  ['Uninstall-WindowsFeature Windows-Defender', 'disable-defender'],
  ['cmd /c sc stop WinDefend', 'disable-defender'],
]

const NOT_FLOORED = [
  'Remove-Item -Recurse build',
  'Remove-Item -Recurse D:\\work\\Windows',
  'vssadmin list shadows',
  'wbadmin start backup -allCritical "-include:C:\\x delete y"',
  'Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create -ComputerName backup-delete-worker',
  'Copy-Item notes.txt cipher/Windows',
  'Set-Content cipher/Windows/x.txt hi',
  'Start-Process wbadmin -ArgumentList "get versions"',
  'vssadmin list shadows /for=C:\\delete',
  'wbadmin start backup -backupTarget:E: "-include:C:\\my delete folder"',
  'Invoke-CimMethod -ClassName Win32_ShadowCopy -MethodName Create',
  'Select-String "cipher/w:" notes.txt',
  'Select-String "Win32_ShadowCopy.*Remove-WmiObject" audit.ps1',
  'wmic shadowcopy list brief',
  'Get-CimInstance Win32_ShadowCopy',
  'Get-WmiObject Win32_ShadowCopy | Select-Object ID',
  'wbadmin get versions',
  'cipher /c a.txt',
  'echo "vssadmin delete shadows"',
  'Remove-Item -Recurse .\\node_modules',
  'rm -r -fo C:\\proj\\build',
  'Remove-Item C:\\temp\\a.txt',
  'rd /s /q build',
  'del /s *.tmp',
  'Get-ChildItem C:\\ -Recurse',
  'Get-ChildItem -Recurse C:\\; Remove-Item a.txt',
  'Get-Content C:\\Windows\\win.ini',
  'Copy-Item C:\\Windows\\win.ini .',
  'ls C:\\Windows',
  'echo format',
  'git log --format=%H',
  'Format-Table',
  'Get-ExecutionPolicy',
  'reg query HKLM\\Software',
  'Get-ItemProperty HKLM:\\Software\\X',
  'Set-ItemProperty HKCU:\\Software\\X a 1',
  'reg add HKCU\\Software\\X',
  'Get-MpPreference',
  'Get-Service WinDefend',
  'sc query WinDefend',
  'Stop-Service Spooler',
  'echo "Remove-Item -Recurse C:\\"',
  'git commit -m "rd /s C:\\"',
  'Get-Content C:\\proj\\PhysicalDrive0.txt',
]

describe('Windows hard floors', () => {
  it.each(FLOORED)('%j hits %s', (command, id) => {
    const hit = windowsFloorHit(command, { cwd: 'C:\\proj', userHome: 'C:\\Users\\me' })
    expect(hit?.id).toBe(id)
  })

  it.each(NOT_FLOORED)('%j is not a floor', (command) => {
    expect(windowsFloorHit(command, { cwd: 'C:\\proj', userHome: 'C:\\Users\\me' })).toBeUndefined()
  })

  it.each([
    ['Remove-Item -Recurse .', 'C:\\'],
    ['Remove-Item -Recurse *', 'C:\\Users\\me'],
    ['rm -r ..', 'C:\\Users\\me\\proj'],
    ['rd /s /q ..\\..', 'C:\\Users\\me\\a\\b'],
  ])('%j run in %s is a recursive delete of a root or home', (command, cwd) => {
    expect(windowsFloorHit(command, { cwd, userHome: 'C:\\Users\\me' })?.id).toBe(
      'recursive-delete',
    )
  })

  it.each(FLOORED)('no mode, rule or answer lifts %j', async (command) => {
    for (const mode of ['default', 'accept-edits', 'read-only', 'yolo'] as const) {
      const subject = await engine(mode, allowEverything)
      expect(subject.evaluate(ps(command))).toMatchObject({ decision: 'deny', hardFloor: true })
      await subject.remember(ps(command), 'allow', 'session')
      expect(subject.evaluate(ps(command))).toMatchObject({ decision: 'deny', hardFloor: true })
    }
  })

  it('gives a short reason', async () => {
    const verdict = (await engine('yolo')).evaluate(ps('rd /s /q C:\\'))
    expect(verdict.reason).toMatch(/hard floor/i)
    expect((verdict.reason ?? '').length).toBeLessThan(300)
  })

  it.each(NOT_FLOORED)('%j is not floored by the engine', async (command) => {
    const verdict = (await engine('yolo')).evaluate(ps(command))
    expect(verdict.hardFloor).toBeUndefined()
  })
})
