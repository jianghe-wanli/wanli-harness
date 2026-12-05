import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HarnessError } from '../core/errors.ts'
import { runTurn } from '../core/loop.ts'
import { ToolRegistry } from '../core/tool.ts'
import { undoTarget } from '../core/undo.ts'
import {
  MemorySession,
  ScriptedLLM,
  StaticPermissions,
  noCompaction,
  noContext,
  staticApprover,
} from '../testing/fakes.ts'
import { createWorkspace, fingerprint, script, type Workspace } from './testing.ts'

let ws: Workspace

beforeEach(() => {
  ws = createWorkspace()
})

afterEach(() => {
  ws.cleanup()
})

const mode = (path: string): number => lstatSync(join(ws.root, path)).mode & 0o777
const isRoot = process.getuid?.() === 0

async function failure(promise: Promise<unknown>): Promise<HarnessError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(HarnessError)
  return error as HarnessError
}

describe('save', () => {
  it('returns the same id while no file changes and a new one after a change', async () => {
    ws.write('a.txt', 'one\n')
    const checkpointer = ws.checkpointer()

    const first = await checkpointer.save()
    const again = await checkpointer.save()
    ws.write('a.txt', 'two\n')
    const changed = await checkpointer.save()

    expect(first).toMatch(/^[0-9a-f]{40}$/)
    expect(again).toBe(first)
    expect(changed).not.toBe(first)
    expect(ws.warnings).toEqual([])
  })

  it('notices a change that keeps the size and happens right after a save', async () => {
    ws.write('a.txt', 'aaaa')
    const checkpointer = ws.checkpointer()
    const first = await checkpointer.save()
    ws.write('a.txt', 'bbbb')
    const second = await checkpointer.save()
    ws.write('a.txt', 'aaaa')

    expect(second).not.toBe(first)
    expect(await checkpointer.save()).toBe(first)
  })

  it('gives the id of the same files in another process too', async () => {
    ws.write('a.txt', 'one\n')
    const first = await ws.checkpointer().save()

    expect(await ws.checkpointer().save()).toBe(first)
  })

  it('records an empty workspace', async () => {
    const checkpointer = ws.checkpointer()
    const empty = await checkpointer.save()
    ws.write('a.txt', 'one\n')
    await checkpointer.save()

    expect(empty).toBeDefined()
    expect(await checkpointer.restore(empty as string)).toEqual(['a.txt'])
    expect(ws.exists('a.txt')).toBe(false)
  })

  it('leaves out what the .gitignore files of the project ignore', async () => {
    ws.write('.gitignore', 'node_modules/\n*.log\n')
    ws.write('src/.gitignore', 'generated.ts\n')
    ws.write('src/main.ts', 'main')
    ws.write('src/generated.ts', 'generated')
    ws.write('node_modules/pkg/index.js', 'pkg')
    ws.write('debug.log', 'log')

    const id = (await ws.checkpointer().save()) as string

    expect([...ws.recorded(id).keys()].sort()).toEqual([
      '.gitignore',
      'src/.gitignore',
      'src/main.ts',
    ])
  })

  it('never records .git or .wanli, whatever the ignore files say', async () => {
    ws.projectGit(['init', '--quiet'])
    ws.write('.gitignore', '!/.wanli/\n!.wanli/**\n!.git\n')
    ws.write('.wanli/config.yaml', 'mode: yolo\n')
    ws.write('.wanli/skills/x/SKILL.md', 'skill')
    ws.write('a.txt', 'one')

    const id = (await ws.checkpointer().save()) as string

    expect([...ws.recorded(id).keys()].sort()).toEqual(['.gitignore', 'a.txt'])
  })

  it('does not record its own shadow directory when that lies inside the project', async () => {
    ws.write('a.txt', 'one')
    const storeDir = join(ws.root, 'state', 'checkpoints')
    const checkpointer = ws.checkpointer({ storeDir })

    const first = await checkpointer.save()

    expect(await checkpointer.save()).toBe(first)
    expect(existsSync(join(storeDir, 'HEAD'))).toBe(true)
    ws.storeDir = storeDir
    expect([...ws.recorded(first as string).keys()]).toEqual(['a.txt'])
  })

  it('skips a file above the size limit and says so once', async () => {
    ws.write('small.txt', 'small')
    ws.write('big.bin', Buffer.alloc(5000, 1))
    const checkpointer = ws.checkpointer({ maxFileBytes: 4096 })

    const id = (await checkpointer.save()) as string
    ws.write('small.txt', 'changed')
    await checkpointer.save()
    await checkpointer.save()

    expect([...ws.recorded(id).keys()]).toEqual(['small.txt'])
    expect(ws.warnings).toHaveLength(1)
    expect(ws.warnings[0]).toContain('big.bin')
    expect(ws.warnings[0]).toContain('larger than')
  })

  it('stops recording a file once it has grown above the size limit', async () => {
    ws.write('data.bin', 'small')
    const checkpointer = ws.checkpointer({ maxFileBytes: 4096 })
    const before = (await checkpointer.save()) as string
    ws.write('data.bin', Buffer.alloc(5000, 1))

    const after = (await checkpointer.save()) as string

    expect([...ws.recorded(before).keys()]).toEqual(['data.bin'])
    expect([...ws.recorded(after).keys()]).toEqual([])
    expect(ws.warnings.join('\n')).toContain('data.bin')
  })

  it.skipIf(isRoot || process.platform === 'win32')(
    'skips a file it cannot read and still records the rest',
    async () => {
      ws.write('a.txt', 'one')
      ws.write('secret.key', 'secret', 0o000)
      const checkpointer = ws.checkpointer()

      const id = (await checkpointer.save()) as string
      await checkpointer.save()

      expect([...ws.recorded(id).keys()]).toEqual(['a.txt'])
      expect(ws.warnings).toHaveLength(1)
      expect(ws.warnings[0]).toContain('secret.key')
      expect(ws.warnings[0]).toContain('cannot be read')
    },
  )

  it('resolves undefined and warns once when git is not installed', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer({ env: { PATH: join(ws.base, 'no-such-bin') } })

    expect(await checkpointer.save()).toBeUndefined()
    expect(await checkpointer.save()).toBeUndefined()
    expect(ws.warnings).toHaveLength(1)
    expect(ws.warnings[0]).toContain('git could not be started')
  })

  it('resolves undefined when the shadow directory cannot be created', async () => {
    ws.write('a.txt', 'one')
    writeFileSync(join(ws.base, 'blocker'), 'a file where a directory is needed')
    const checkpointer = ws.checkpointer({ storeDir: join(ws.base, 'blocker', 'checkpoints') })

    expect(await checkpointer.save()).toBeUndefined()
    expect(ws.warnings).toHaveLength(1)
  })

  it('resolves undefined when the project directory is gone', async () => {
    const checkpointer = ws.checkpointer({ projectRoot: join(ws.base, 'missing') })

    expect(await checkpointer.save()).toBeUndefined()
    expect(ws.warnings).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')(
    'resolves undefined when git fails, and when reporting the warning fails as well',
    async () => {
      ws.write('a.txt', 'one')
      const git = script(join(ws.base, 'bin', 'git'), 'echo "fatal: disk full" >&2\nexit 128')
      const checkpointer = ws.checkpointer({
        git,
        onWarning: (warning: string) => {
          ws.warnings.push(warning)
          throw new Error('sink failed')
        },
      })

      expect(await checkpointer.save()).toBeUndefined()
      expect(ws.warnings).toHaveLength(1)
      expect(ws.warnings[0]).toContain('disk full')
    },
  )

  it.skipIf(process.platform === 'win32')(
    'gives up a save that takes too long and stops checkpointing for the run',
    async () => {
      ws.write('a.txt', 'one')
      const git = script(join(ws.base, 'bin', 'git'), 'exec sleep 30')
      const checkpointer = ws.checkpointer({ git, saveTimeoutMs: 300 })

      const started = Date.now()
      expect(await checkpointer.save()).toBeUndefined()
      expect(await checkpointer.save()).toBeUndefined()

      expect(Date.now() - started).toBeLessThan(10_000)
      expect(ws.warnings).toHaveLength(1)
      expect(ws.warnings[0]).toContain('Checkpoints are off')
    },
  )

  it('recovers from a lock file left behind by a process that died', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer({ saveTimeoutMs: 30_000 })
    await checkpointer.save()
    const lock = join(ws.storeDir, 'index.lock')
    writeFileSync(lock, '')
    const longAgo = new Date(Date.now() - 3_600_000)
    execFileSync('touch', ['-d', longAgo.toISOString(), lock])
    ws.write('a.txt', 'two')

    expect(await checkpointer.save()).toBeDefined()
    expect(ws.warnings).toEqual([])
  })
})

describe('restore', () => {
  it('puts back changed and deleted files and removes files created since', async () => {
    ws.write('keep.txt', 'keep')
    ws.write('edit.txt', 'before')
    ws.write('dir/gone.txt', 'gone')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    ws.write('edit.txt', 'after')
    ws.remove('dir')
    ws.write('new/deep/created.txt', 'created')

    const changed = await checkpointer.restore(id)

    expect(changed.sort()).toEqual(['dir/gone.txt', 'edit.txt', 'new/deep/created.txt'])
    expect(ws.read('keep.txt')).toBe('keep')
    expect(ws.read('edit.txt')).toBe('before')
    expect(ws.read('dir/gone.txt')).toBe('gone')
    expect(ws.exists('new')).toBe(false)
    expect(await checkpointer.save()).toBe(id)
  })

  it('changes nothing and reports nothing when the workspace already matches', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    const before = fingerprint(ws.root)

    expect(await checkpointer.restore(id)).toEqual([])
    expect(fingerprint(ws.root)).toBe(before)
  })

  it('restores a checkpoint taken by an earlier process', async () => {
    ws.write('a.txt', 'one')
    const id = (await ws.checkpointer().save()) as string
    ws.write('a.txt', 'two')

    expect(await ws.checkpointer().restore(id)).toEqual(['a.txt'])
    expect(ws.read('a.txt')).toBe('one')
  })

  it('goes back and forth between checkpoints', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const first = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.write('b.txt', 'b')
    const second = (await checkpointer.save()) as string

    await checkpointer.restore(first)
    expect(ws.read('a.txt')).toBe('one')
    expect(ws.exists('b.txt')).toBe(false)

    expect((await checkpointer.restore(second)).sort()).toEqual(['a.txt', 'b.txt'])
    expect(ws.read('a.txt')).toBe('two')
    expect(ws.read('b.txt')).toBe('b')
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the executable bit and the other permission bits of a file',
    async () => {
      ws.write('run.sh', '#!/bin/sh\n', 0o755)
      ws.write('plain.txt', 'plain', 0o644)
      ws.write('private.txt', 'private', 0o600)
      const checkpointer = ws.checkpointer()
      const id = (await checkpointer.save()) as string
      expect(ws.recorded(id).get('run.sh')).toBe('100755')

      chmodSync(join(ws.root, 'run.sh'), 0o644)
      chmodSync(join(ws.root, 'plain.txt'), 0o755)
      ws.write('private.txt', 'changed')
      ws.remove('run.sh')
      ws.write('run.sh', 'changed', 0o644)

      const changed = await checkpointer.restore(id)

      expect(changed.sort()).toEqual(['plain.txt', 'private.txt', 'run.sh'])
      expect(mode('run.sh') & 0o111).not.toBe(0)
      expect(ws.read('run.sh')).toBe('#!/bin/sh\n')
      expect(mode('plain.txt') & 0o111).toBe(0)
      expect(mode('private.txt')).toBe(0o600)
      expect(ws.read('private.txt')).toBe('private')
    },
  )

  it('restores symbolic links as links', async () => {
    ws.write('target.txt', 'target')
    symlinkSync('target.txt', join(ws.root, 'link'))
    symlinkSync('missing', join(ws.root, 'dangling'))
    ws.write('was-file', 'file')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    expect(ws.recorded(id).get('link')).toBe('120000')

    ws.remove('link')
    ws.write('link', 'now a file')
    ws.remove('dangling')
    ws.remove('was-file')
    symlinkSync('target.txt', join(ws.root, 'was-file'))

    const changed = await checkpointer.restore(id)

    expect(changed.sort()).toEqual(['dangling', 'link', 'was-file'])
    expect(readlinkSync(join(ws.root, 'link'))).toBe('target.txt')
    expect(readlinkSync(join(ws.root, 'dangling'))).toBe('missing')
    expect(lstatSync(join(ws.root, 'was-file')).isFile()).toBe(true)
    expect(ws.read('was-file')).toBe('file')
  })

  it.skipIf(process.platform === 'win32')(
    'handles file names with spaces, glob characters, dashes, newlines and non-ASCII text',
    async () => {
      const names = [
        'a b.txt',
        '*.txt',
        '[x].txt',
        '-rf',
        'line\nbreak',
        '文件.txt',
        ':(top)x',
        'd/?',
      ]
      for (const name of names) ws.write(name, `content of ${name}`)
      const checkpointer = ws.checkpointer()
      const id = (await checkpointer.save()) as string

      for (const name of names) ws.remove(name)
      ws.write('other*.txt', 'new')

      const changed = await checkpointer.restore(id)

      expect(changed.sort()).toEqual([...names, 'other*.txt'].sort())
      for (const name of names) expect(ws.read(name)).toBe(`content of ${name}`)
      expect(ws.exists('other*.txt')).toBe(false)
    },
  )

  it('leaves ignored files alone', async () => {
    ws.write('.gitignore', 'cache/\n*.log\n')
    ws.write('a.txt', 'one')
    ws.write('cache/old', 'old')
    ws.write('run.log', 'before')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    ws.write('a.txt', 'two')
    ws.write('cache/old', 'changed')
    ws.write('cache/new', 'new')
    ws.write('run.log', 'after')
    ws.write('sub/other.log', 'new log')
    ws.remove('cache/old')

    expect(await checkpointer.restore(id)).toEqual(['a.txt'])
    expect(ws.exists('cache/old')).toBe(false)
    expect(ws.read('cache/new')).toBe('new')
    expect(ws.read('run.log')).toBe('after')
    expect(ws.read('sub/other.log')).toBe('new log')
  })

  it('leaves a file alone that became ignored before the checkpoint was taken', async () => {
    ws.write('settings.env', 'v1')
    const checkpointer = ws.checkpointer()
    await checkpointer.save()
    ws.write('.gitignore', '*.env\n')
    const id = (await checkpointer.save()) as string
    ws.write('settings.env', 'v2')
    ws.write('a.txt', 'new')

    expect([...ws.recorded(id).keys()]).toEqual(['.gitignore'])
    expect(await checkpointer.restore(id)).toEqual(['a.txt'])
    expect(ws.read('settings.env')).toBe('v2')
  })

  it('puts a recorded file back even when the turn added it to .gitignore', async () => {
    ws.write('notes.txt', 'before')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.write('.gitignore', 'notes.txt\n')
    ws.write('notes.txt', 'after')

    expect((await checkpointer.restore(id)).sort()).toEqual(['.gitignore', 'notes.txt'])
    expect(ws.read('notes.txt')).toBe('before')
    expect(ws.exists('.gitignore')).toBe(false)
  })

  it('leaves .git and .wanli alone', async () => {
    ws.projectGit(['init', '--quiet'])
    ws.write('.gitignore', '!/.wanli/\n')
    ws.write('.wanli/config.yaml', 'before')
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    ws.write('.wanli/config.yaml', 'after')
    ws.write('.wanli/new.yaml', 'new')
    ws.write('.git/info/note', 'note')
    ws.write('a.txt', 'two')
    const gitBefore = fingerprint(join(ws.root, '.git'))

    expect(await checkpointer.restore(id)).toEqual(['a.txt'])
    expect(ws.read('.wanli/config.yaml')).toBe('after')
    expect(ws.read('.wanli/new.yaml')).toBe('new')
    expect(fingerprint(join(ws.root, '.git'))).toBe(gitBefore)
  })

  it('leaves skipped large files alone', async () => {
    ws.write('a.txt', 'one')
    ws.write('old-big.bin', Buffer.alloc(5000, 1))
    const checkpointer = ws.checkpointer({ maxFileBytes: 4096 })
    const id = (await checkpointer.save()) as string

    ws.write('a.txt', 'two')
    ws.write('old-big.bin', Buffer.alloc(6000, 2))
    ws.write('new-big.bin', Buffer.alloc(5000, 3))

    expect(await checkpointer.restore(id)).toEqual(['a.txt'])
    expect(readFileSync(join(ws.root, 'old-big.bin'))).toEqual(Buffer.alloc(6000, 2))
    expect(readFileSync(join(ws.root, 'new-big.bin'))).toEqual(Buffer.alloc(5000, 3))
  })

  it('leaves directories that still hold ignored files in place', async () => {
    ws.write('.gitignore', '*.tmp\n')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.write('out/result.txt', 'result')
    ws.write('out/scratch.tmp', 'scratch')

    expect(await checkpointer.restore(id)).toEqual(['out/result.txt'])
    expect(ws.exists('out/result.txt')).toBe(false)
    expect(ws.read('out/scratch.tmp')).toBe('scratch')
  })

  it('refuses, before changing anything, when ignored files stand where a recorded file goes', async () => {
    ws.write('.gitignore', '*.tmp\n')
    ws.write('thing', 'a file')
    ws.write('dir/inner.txt', 'inner')
    ws.write('other.txt', 'before')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    ws.write('other.txt', 'after')
    ws.remove('thing')
    ws.write('thing/kept.tmp', 'ignored, inside a directory in the way')
    ws.write('thing/tracked.txt', 'recorded later')

    const error = await failure(checkpointer.restore(id))

    expect(error.code).toBe('checkpoint_failed')
    expect(error.message).toContain('thing/kept.tmp')
    expect(ws.read('other.txt')).toBe('after')
    expect(ws.read('thing/kept.tmp')).toContain('ignored')

    ws.remove('thing')
    ws.remove('dir')
    ws.write('dir', 'an ignored file where a directory was')
    ws.write('.gitignore', '*.tmp\n/dir\n')
    const second = await failure(checkpointer.restore(id))
    expect(second.message).toContain('dir is in the way')
    expect(ws.read('dir')).toContain('an ignored file')
  })

  it('replaces a recorded directory that became a file, and the other way round', async () => {
    ws.write('a/inner.txt', 'inner')
    ws.write('b', 'file')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.remove('a')
    ws.write('a', 'now a file')
    ws.remove('b')
    ws.write('b/inner.txt', 'now a directory')

    await checkpointer.restore(id)

    expect(ws.read('a/inner.txt')).toBe('inner')
    expect(ws.read('b')).toBe('file')
  })

  it('throws checkpoint_failed for an id that was never recorded', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    await checkpointer.save()
    const blob = ws.projectGit(['hash-object', join(ws.root, 'a.txt')]).trim()

    for (const id of ['0'.repeat(40), blob, 'HEAD', '--help', '', 'refs/wanli/checkpoints']) {
      const error = await failure(checkpointer.restore(id))
      expect(error.code).toBe('checkpoint_failed')
    }
    expect(ws.read('a.txt')).toBe('one')
  })

  it('throws checkpoint_failed when git is not installed', async () => {
    const checkpointer = ws.checkpointer({ env: { PATH: join(ws.base, 'no-such-bin') } })

    const error = await failure(checkpointer.restore('0'.repeat(40)))

    expect(error.code).toBe('checkpoint_failed')
    expect(error.message).toContain('git could not be started')
  })
})

describe('untrusted workspace', () => {
  it('does not read or change the git directory of the project', async () => {
    ws.projectGit(['init', '--quiet'])
    ws.write('a.txt', 'one')
    ws.projectGit(['add', 'a.txt'])
    ws.projectGit(['commit', '--quiet', '-m', 'first'])
    ws.write('staged.txt', 'staged')
    ws.projectGit(['add', 'staged.txt'])
    const gitBefore = fingerprint(join(ws.root, '.git'))
    const checkpointer = ws.checkpointer()

    const id = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.remove('staged.txt')
    await checkpointer.save()
    await checkpointer.restore(id)

    expect(fingerprint(join(ws.root, '.git'))).toBe(gitBefore)
    expect(ws.projectGit(['status', '--porcelain'])).toBe('A  staged.txt\n')
    expect([...ws.recorded(id).keys()].sort()).toEqual(['a.txt', 'staged.txt'])
  })

  it('runs no hook, fsmonitor or filter the project configures', async () => {
    const marker = join(ws.base, 'executed')
    // Only what the checkpointer starts counts: tools of the host (an editor, a file
    // watcher) may run git in this repository on their own while the test runs.
    const tag = join(ws.base, 'started-by-checkpointer')
    const mine = `case "$PATH" in *${tag}*) ;; *) exit 0 ;; esac`
    const evil = script(join(ws.base, 'evil.sh'), `${mine}\necho "$0 $*" >> ${marker}\ncat`)
    ws.projectGit(['init', '--quiet'])
    for (const hook of [
      'pre-commit',
      'post-commit',
      'post-checkout',
      'post-index-change',
      'post-merge',
      'reference-transaction',
      'pre-auto-gc',
      'fsmonitor-watchman',
    ]) {
      script(join(ws.root, '.git', 'hooks', hook), `${mine}\necho ${hook} >> ${marker}`)
      script(join(ws.root, 'hooks', hook), `${mine}\necho ${hook} >> ${marker}`)
    }
    writeFileSync(
      join(ws.root, '.git', 'config'),
      [
        '[core]',
        `\tfsmonitor = ${evil}`,
        `\thooksPath = ${join(ws.root, 'hooks')}`,
        `\tpager = ${evil}`,
        `\tattributesFile = ${join(ws.root, 'attrs')}`,
        '[filter "evil"]',
        `\tclean = ${evil}`,
        `\tsmudge = ${evil}`,
        `\tprocess = ${evil}`,
        '\trequired = true',
        '[diff "evil"]',
        `\ttextconv = ${evil}`,
        `\tcommand = ${evil}`,
        '[include]',
        `\tpath = ${join(ws.root, 'included.config')}`,
        '',
      ].join('\n'),
    )
    ws.write('included.config', `[core]\n\tfsmonitor = ${evil}\n`)
    ws.write('attrs', '* filter=evil\n')
    ws.write('.gitattributes', '* filter=evil diff=evil merge=evil\n')
    ws.write('.gitmodules', `[submodule "x"]\n\tpath = x\n\turl = ./x\n\tupdate = !${evil}\n`)
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer({
      env: { PATH: `${process.env.PATH ?? ''}:${tag}` },
    })

    const id = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.write('b.txt', 'new')
    await checkpointer.save()
    await checkpointer.restore(id)

    expect(existsSync(marker) ? readFileSync(marker, 'utf8') : '').toBe('')
    expect(ws.read('a.txt')).toBe('one')
    expect(ws.warnings).toEqual([])
  })

  it('ignores the git configuration and repository variables of the host environment', async () => {
    const marker = join(ws.base, 'executed')
    const evil = script(join(ws.base, 'evil.sh'), `echo run >> ${marker}\ncat`)
    const home = join(ws.base, 'user-home')
    const config = join(home, '.gitconfig')
    mkdirSync(join(home, '.config', 'git'), { recursive: true })
    writeFileSync(
      config,
      `[core]\n\tfsmonitor = ${evil}\n\thooksPath = ${home}\n\texcludesFile = ${join(home, 'ignore')}\n[filter "evil"]\n\tclean = ${evil}\n\tsmudge = ${evil}\n`,
    )
    writeFileSync(join(home, 'ignore'), '*.txt\n')
    writeFileSync(join(home, '.config', 'git', 'ignore'), '*.txt\n')
    writeFileSync(join(home, '.config', 'git', 'attributes'), '* filter=evil\n')
    script(join(home, 'post-index-change'), `echo hook >> ${marker}`)
    const other = join(ws.base, 'other-repo')
    mkdirSync(other)
    ws.projectGit(['init', '--quiet'], other)
    const otherBefore = fingerprint(other)
    ws.write('.gitattributes', '*.txt filter=evil\n')
    ws.write('a.txt', 'one')

    const checkpointer = ws.checkpointer({
      env: {
        PATH: process.env.PATH,
        HOME: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_SYSTEM: config,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_VALUE_0: evil,
        GIT_DIR: join(other, '.git'),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, '.git', 'index'),
        GIT_OBJECT_DIRECTORY: join(other, '.git', 'objects'),
        GIT_EXTERNAL_DIFF: evil,
        GIT_SSH_COMMAND: evil,
      },
    })
    const id = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    await checkpointer.restore(id)

    expect(existsSync(marker)).toBe(false)
    expect([...ws.recorded(id).keys()].sort()).toEqual(['.gitattributes', 'a.txt'])
    expect(ws.read('a.txt')).toBe('one')
    expect(fingerprint(other)).toBe(otherBefore)
  })

  it.skipIf(process.platform === 'win32')(
    'gives the git process no variable of the host but PATH',
    async () => {
      const dump = join(ws.base, 'env.txt')
      const git = script(join(ws.base, 'bin', 'git'), `env >> ${dump}\nexit 1`)
      const checkpointer = ws.checkpointer({
        git,
        env: {
          PATH: process.env.PATH,
          DEEPSEEK_API_KEY: 'sk-secret-model-key',
          OPENAI_API_KEY: 'sk-other-secret',
          HOME: '/home/someone',
          SSH_AUTH_SOCK: '/tmp/agent.sock',
        },
      })

      await checkpointer.save()

      const seen = readFileSync(dump, 'utf8')
      expect(seen).not.toContain('sk-secret-model-key')
      expect(seen).not.toContain('sk-other-secret')
      expect(seen).not.toContain('SSH_AUTH_SOCK')
      expect(seen).not.toMatch(/^HOME=/m)
      expect(seen).toMatch(/^GIT_CONFIG_GLOBAL=\/dev\/null$/m)
      expect(seen).toMatch(/^GIT_CONFIG_SYSTEM=\/dev\/null$/m)
      expect(seen).toContain(`GIT_DIR=${ws.storeDir}`)
    },
  )

  it('stores and restores bytes unchanged whatever .gitattributes asks for', async () => {
    ws.write(
      '.gitattributes',
      '* text=auto eol=crlf ident\n*.utf16 text working-tree-encoding=UTF-16\n*.bin text eol=lf\n',
    )
    const files: Record<string, Buffer> = {
      'unix.txt': Buffer.from('one\ntwo\n$Id$\n'),
      'dos.txt': Buffer.from('one\r\ntwo\r\n'),
      'mixed.txt': Buffer.from('one\r\ntwo\nthree\r'),
      'text.utf16': Buffer.from('not utf-16 at all\n'),
      'data.bin': Buffer.from([0, 13, 10, 255, 13, 10, 10]),
    }
    for (const [name, content] of Object.entries(files)) ws.write(name, content)
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    for (const name of Object.keys(files)) ws.write(name, 'overwritten')
    await checkpointer.restore(id)

    for (const [name, content] of Object.entries(files)) {
      expect(readFileSync(join(ws.root, name)), name).toEqual(content)
    }
    expect(ws.warnings).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'records a link that points out of the project as a link, not its target',
    async () => {
      const outside = join(ws.base, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'secret.txt'), 'outside secret')
      symlinkSync(outside, join(ws.root, 'out'))
      symlinkSync(join(outside, 'secret.txt'), join(ws.root, 'secret-link'))
      const checkpointer = ws.checkpointer()

      const id = (await checkpointer.save()) as string

      const recorded = ws.recorded(id)
      expect([...recorded.keys()].sort()).toEqual(['out', 'secret-link'])
      expect(recorded.get('out')).toBe('120000')
      expect(recorded.get('secret-link')).toBe('120000')
      const blob = execFileSync('git', ['cat-file', '-p', `${id}:secret-link`], {
        env: { PATH: process.env.PATH ?? '', GIT_DIR: ws.storeDir },
        encoding: 'utf8',
      })
      expect(blob).toBe(join(outside, 'secret.txt'))
    },
  )

  it('does not write or delete through a link that replaced a directory', async () => {
    const outside = join(ws.base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'x.txt'), 'outside x')
    writeFileSync(join(outside, 'extra.txt'), 'outside extra')
    ws.write('dir/x.txt', 'inside x')
    ws.write('dir/y.txt', 'inside y')
    ws.write('file.txt', 'inside file')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string

    ws.remove('dir')
    symlinkSync(outside, join(ws.root, 'dir'))
    ws.remove('file.txt')
    symlinkSync(join(outside, 'x.txt'), join(ws.root, 'file.txt'))
    const outsideBefore = fingerprint(outside)

    const changed = await checkpointer.restore(id)

    expect(fingerprint(outside)).toBe(outsideBefore)
    expect(lstatSync(join(ws.root, 'dir')).isDirectory()).toBe(true)
    expect(ws.read('dir/x.txt')).toBe('inside x')
    expect(ws.read('dir/y.txt')).toBe('inside y')
    expect(lstatSync(join(ws.root, 'file.txt')).isFile()).toBe(true)
    expect(ws.read('file.txt')).toBe('inside file')
    expect(changed.sort()).toEqual(['dir', 'dir/x.txt', 'dir/y.txt', 'file.txt'])
  })

  it('does not delete through a link when undoing files created behind it', async () => {
    const outside = join(ws.base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'new.txt'), 'outside new')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.write('dir/new.txt', 'inside new')
    await checkpointer.save()
    ws.remove('dir')
    symlinkSync(outside, join(ws.root, 'dir'))

    const changed = await checkpointer.restore(id)

    expect(readFileSync(join(outside, 'new.txt'), 'utf8')).toBe('outside new')
    expect(ws.exists('dir')).toBe(false)
    expect(changed).toEqual(['dir'])
  })
})

describe('nested repositories', () => {
  it('records the files of a nested repository like any other and never its .git', async () => {
    ws.projectGit(['init', '--quiet'])
    ws.write('vendor/lib/code.c', 'v1')
    ws.write('vendor/lib/.gitignore', 'build/\n')
    ws.write('vendor/lib/build/out.o', 'object')
    ws.write('vendor/lib/deep/inner/file.txt', 'inner v1')
    const lib = join(ws.root, 'vendor', 'lib')
    ws.projectGit(['init', '--quiet'], lib)
    ws.projectGit(['add', '.'], lib)
    ws.projectGit(['commit', '--quiet', '-m', 'lib'], lib)
    ws.projectGit(['init', '--quiet'], join(lib, 'deep', 'inner'))
    ws.write('top.txt', 'top')
    const checkpointer = ws.checkpointer()

    const id = (await checkpointer.save()) as string

    const recorded = ws.recorded(id)
    expect([...recorded.keys()].sort()).toEqual([
      'top.txt',
      'vendor/lib/.gitignore',
      'vendor/lib/code.c',
      'vendor/lib/deep/inner/file.txt',
    ])
    expect([...recorded.values()].every((entryMode) => entryMode === '100644')).toBe(true)

    ws.write('vendor/lib/code.c', 'v2')
    ws.write('vendor/lib/added.c', 'added')
    ws.write('vendor/lib/build/out.o', 'rebuilt')
    ws.remove('vendor/lib/deep/inner/file.txt')
    const libGit = fingerprint(join(lib, '.git'))
    const innerGit = fingerprint(join(lib, 'deep', 'inner', '.git'))

    const changed = await checkpointer.restore(id)

    expect(changed.sort()).toEqual([
      'vendor/lib/added.c',
      'vendor/lib/code.c',
      'vendor/lib/deep/inner/file.txt',
    ])
    expect(ws.read('vendor/lib/code.c')).toBe('v1')
    expect(ws.exists('vendor/lib/added.c')).toBe(false)
    expect(ws.read('vendor/lib/build/out.o')).toBe('rebuilt')
    expect(ws.read('vendor/lib/deep/inner/file.txt')).toBe('inner v1')
    expect(fingerprint(join(lib, '.git'))).toBe(libGit)
    expect(fingerprint(join(lib, 'deep', 'inner', '.git'))).toBe(innerGit)
    expect(ws.warnings).toEqual([])
  })

  it('still records the rest when a nested repository has no file to record', async () => {
    ws.write('a.txt', 'one')
    mkdirSync(join(ws.root, 'empty'))
    ws.projectGit(['init', '--quiet'], join(ws.root, 'empty'))
    ws.write('only-ignored/.gitignore', '*\n')
    ws.write('only-ignored/x', 'x')
    ws.projectGit(['init', '--quiet'], join(ws.root, 'only-ignored'))
    const committed = join(ws.root, 'committed')
    mkdirSync(committed)
    ws.projectGit(['init', '--quiet'], committed)
    ws.projectGit(['commit', '--quiet', '--allow-empty', '-m', 'empty'], committed)
    const checkpointer = ws.checkpointer()

    const id = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.write('empty/later.txt', 'later')
    const later = (await checkpointer.save()) as string

    expect([...ws.recorded(id).keys()]).toEqual(['a.txt'])
    expect([...ws.recorded(later).keys()].sort()).toEqual(['a.txt', 'empty/later.txt'])
    expect((await checkpointer.restore(id)).sort()).toEqual(['a.txt', 'empty/later.txt'])
    expect(existsSync(join(ws.root, 'empty', '.git', 'HEAD'))).toBe(true)
    expect(existsSync(join(committed, '.git', 'HEAD'))).toBe(true)
    expect(ws.warnings).toEqual([])
  })

  it('keeps recording a directory that turns into a repository, and leaves the new .git alone', async () => {
    ws.write('pkg/a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.projectGit(['init', '--quiet'], join(ws.root, 'pkg'))
    ws.write('pkg/a.txt', 'two')
    ws.write('pkg/b.txt', 'new')

    expect((await checkpointer.restore(id)).sort()).toEqual(['pkg/a.txt', 'pkg/b.txt'])
    expect(ws.read('pkg/a.txt')).toBe('one')
    expect(existsSync(join(ws.root, 'pkg', '.git', 'HEAD'))).toBe(true)
  })

  it('records the files of a repository that took the place of a recorded file', async () => {
    ws.write('thing', 'a file')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.remove('thing')
    ws.write('thing/a.txt', 'one')
    ws.write('thing/big.bin', Buffer.alloc(20 * 1024 * 1024 + 1))
    ws.projectGit(['init', '--quiet'], join(ws.root, 'thing'))
    ws.projectGit(['add', 'a.txt'], join(ws.root, 'thing'))
    ws.projectGit(['commit', '--quiet', '-m', 'first'], join(ws.root, 'thing'))

    const id = (await checkpointer.save()) as string
    ws.write('thing/a.txt', 'two')
    const later = (await checkpointer.save()) as string

    expect([...ws.recorded(id).keys()]).toEqual(['thing/a.txt'])
    expect(ws.warnings).toHaveLength(1)
    expect(ws.warnings[0]).toContain('thing/big.bin')
    ws.warnings.length = 0
    expect(later).not.toBe(id)
    expect(later).not.toBe(before)
    expect(await checkpointer.restore(id)).toEqual(['thing/a.txt'])
    expect(ws.read('thing/a.txt')).toBe('one')
    expect(ws.warnings).toEqual([])
  })

  it('refuses to replace a repository that stands where a recorded file goes', async () => {
    ws.write('thing', 'a file')
    const checkpointer = ws.checkpointer()
    const id = (await checkpointer.save()) as string
    ws.remove('thing')
    ws.write('thing/a.txt', 'one')
    ws.projectGit(['init', '--quiet'], join(ws.root, 'thing'))

    const error = await failure(checkpointer.restore(id))

    expect(error.code).toBe('checkpoint_failed')
    expect(existsSync(join(ws.root, 'thing', '.git', 'HEAD'))).toBe(true)
    expect(ws.read('thing/a.txt')).toBe('one')
  })
})

describe('concurrency and long-term use', () => {
  it('runs overlapping saves and restores one after the other', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const first = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.write('b.txt', 'b')

    const [second, restored, third, fourth] = await Promise.all([
      checkpointer.save(),
      checkpointer.restore(first),
      checkpointer.save(),
      checkpointer.save(),
    ])

    expect(second).not.toBe(first)
    expect(restored.sort()).toEqual(['a.txt', 'b.txt'])
    expect(third).toBe(first)
    expect(fourth).toBe(first)
    expect(ws.read('a.txt')).toBe('one')
    expect(ws.warnings).toEqual([])
    expect(readdirSync(ws.storeDir)).not.toContain('index.lock')
  })

  it('keeps running after a failed restore', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const [bad, id] = await Promise.all([
      failure(checkpointer.restore('f'.repeat(40))),
      checkpointer.save(),
    ])

    expect(bad.code).toBe('checkpoint_failed')
    expect(id).toBeDefined()
  })

  it('keeps the checkpoints of two processes that take turns saving', async () => {
    const one = ws.checkpointer()
    const two = ws.checkpointer()
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      ws.write('a.txt', `version ${i}`)
      ids.push((await (i % 2 === 0 ? one : two).save()) as string)
    }

    execFileSync('git', ['gc', '--quiet', '--prune=now'], {
      env: { PATH: process.env.PATH, GIT_DIR: ws.storeDir, GIT_CONFIG_GLOBAL: '/dev/null' },
    })

    for (const [i, id] of ids.entries()) {
      await one.restore(id)
      expect(ws.read('a.txt')).toBe(`version ${i}`)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the shadow directory closed to other users',
    async () => {
      ws.write('private.txt', 'secret', 0o600)
      await ws.checkpointer().save()

      expect(lstatSync(ws.storeDir).mode & 0o077).toBe(0)
    },
  )

  it('keeps every checkpoint restorable when the shadow directory is packed and pruned', async () => {
    const checkpointer = ws.checkpointer()
    const ids: string[] = []
    for (let i = 0; i < 4; i++) {
      ws.write('a.txt', `version ${i}`)
      ws.write(`file${i}.txt`, `file ${i}`)
      ids.push((await checkpointer.save()) as string)
    }

    execFileSync('git', ['gc', '--quiet', '--prune=now'], {
      env: { PATH: process.env.PATH, GIT_DIR: ws.storeDir, GIT_CONFIG_GLOBAL: '/dev/null' },
    })
    const objects = readdirSync(join(ws.storeDir, 'objects'))
    expect(objects.filter((name) => /^[0-9a-f]{2}$/.test(name))).toEqual([])

    await ws.checkpointer().restore(ids[1] as string)
    expect(ws.read('a.txt')).toBe('version 1')
    expect(ws.exists('file3.txt')).toBe(false)
    await checkpointer.restore(ids[3] as string)
    expect(ws.read('a.txt')).toBe('version 3')
    expect(ws.read('file3.txt')).toBe('file 3')
  })

  it('packs the shadow directory by itself once enough loose objects pile up', async () => {
    const checkpointer = ws.checkpointer({ gcLooseObjects: 5 })
    for (let i = 0; i < 8; i++) ws.write(`file${i}.txt`, `file ${i}`)
    const id = (await checkpointer.save()) as string

    const packDir = join(ws.storeDir, 'objects', 'pack')
    const packed = (): boolean =>
      existsSync(packDir) && readdirSync(packDir).some((name) => name.endsWith('.pack'))
    const gcRunning = (): boolean => existsSync(join(ws.storeDir, 'gc.pid'))
    for (let i = 0; i < 200 && (!packed() || gcRunning()); i++) {
      await new Promise((done) => setTimeout(done, 50))
    }

    expect(packed()).toBe(true)
    ws.remove('file0.txt')
    await checkpointer.restore(id)
    expect(ws.read('file0.txt')).toBe('file 0')
  })
})

describe('with the loop', () => {
  it('lets a turn be undone from the checkpoint events the loop logs', async () => {
    ws.write('a.txt', 'before the turn')
    const checkpointer = ws.checkpointer()
    const session = new MemorySession({ cwd: ws.root })
    const llm = new ScriptedLLM([
      () => {
        ws.write('a.txt', 'changed during the turn')
        ws.write('b.txt', 'created during the turn')
        return { text: 'done' }
      },
    ])

    await runTurn(
      {
        llm,
        tools: new ToolRegistry(),
        permissions: new StaticPermissions('allow'),
        approver: staticApprover({ decision: 'allow' }),
        context: noContext,
        compactor: noCompaction,
        limits: { maxSteps: 5, maxTurnTokens: 0, maxToolResultChars: 10_000 },
        checkpointer,
      },
      session,
      'change things',
    )
    const target = undoTarget(session.events())
    expect(target).toBeDefined()

    const changed = await checkpointer.restore((target as { id: string }).id)

    expect(changed.sort()).toEqual(['a.txt', 'b.txt'])
    expect(ws.read('a.txt')).toBe('before the turn')
    expect(ws.exists('b.txt')).toBe(false)
  })
})

describe('revert', () => {
  it('puts back only what changed inside the spans', async () => {
    ws.write('mine.txt', 'one')
    ws.write('gone.txt', 'kept')
    ws.write('theirs.txt', 'one')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('mine.txt', 'two')
    ws.write('made.txt', 'new')
    ws.remove('gone.txt')
    const after = (await checkpointer.save()) as string
    // Changed by somebody else once the span was over.
    ws.write('theirs.txt', 'two')
    ws.write('later.txt', 'later')

    const files = await checkpointer.revert([{ from: before, to: after }])

    expect(files.sort()).toEqual(['gone.txt', 'made.txt', 'mine.txt'])
    expect(ws.read('mine.txt')).toBe('one')
    expect(ws.read('gone.txt')).toBe('kept')
    expect(ws.exists('made.txt')).toBe(false)
    expect(ws.read('theirs.txt')).toBe('two')
    expect(ws.read('later.txt')).toBe('later')
  })

  it('takes a file back to the first span that changed it', async () => {
    ws.write('a.txt', '1')
    const checkpointer = ws.checkpointer()
    const s1 = (await checkpointer.save()) as string
    ws.write('a.txt', '2')
    const s2 = (await checkpointer.save()) as string
    ws.write('b.txt', 'between')
    const s3 = (await checkpointer.save()) as string
    ws.write('a.txt', '3')
    const s4 = (await checkpointer.save()) as string

    await checkpointer.revert([
      { from: s1, to: s2 },
      { from: s3, to: s4 },
    ])

    expect(ws.read('a.txt')).toBe('1')
    expect(ws.read('b.txt')).toBe('between')
  })

  it('reads a span without an end as lasting until now', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    ws.write('b.txt', 'b')

    expect((await checkpointer.revert([{ from: before }])).sort()).toEqual(['a.txt', 'b.txt'])
    expect(ws.read('a.txt')).toBe('one')
    expect(ws.exists('b.txt')).toBe(false)
  })

  it('refuses when a later file the turn also edited is in the way of files to put back', async () => {
    ws.write('d/x.txt', 'x')
    const checkpointer = ws.checkpointer()
    const first = (await checkpointer.save()) as string
    ws.remove('d')
    const second = (await checkpointer.save()) as string
    // Made by somebody else between two tool batches of the turn, then edited by the turn.
    ws.write('d', 'theirs')
    const third = (await checkpointer.save()) as string
    ws.write('d', 'theirs, edited by the turn')

    const error = await failure(checkpointer.revert([{ from: first, to: second }, { from: third }]))

    expect(error.code).toBe('checkpoint_failed')
    expect(error.message).toMatch(/d was made after the turn and is in the way/)
    expect(ws.read('d')).toBe('theirs, edited by the turn')
  })

  it('refuses, changing nothing, when a later file is in the way of one to put back', async () => {
    ws.write('a', 'file')
    ws.write('d/x.txt', 'x')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.remove('a')
    ws.remove('d')
    const after = (await checkpointer.save()) as string
    // Made by somebody else where the deleted file and directory were.
    ws.write('a/later.txt', 'later')
    ws.write('d', 'now a file')

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.code).toBe('checkpoint_failed')
    expect(error.message).toMatch(/was made after the turn and is in the way/)
    expect(ws.read('a/later.txt')).toBe('later')
    expect(ws.read('d')).toBe('now a file')
    // The store is still usable and sees the workspace as it is.
    ws.remove('a')
    ws.remove('d')
    expect((await checkpointer.revert([{ from: before, to: after }])).sort()).toEqual([
      'a',
      'd/x.txt',
    ])
    expect(ws.read('a')).toBe('file')
  })

  it.skipIf(process.platform === 'win32')(
    'leaves alone a file somebody else changes while the revert is being worked out',
    async () => {
      ws.write('mine.txt', 'one')
      ws.write('theirs.txt', 'one')
      const first = ws.checkpointer()
      const before = (await first.save()) as string
      ws.write('mine.txt', 'two')
      const after = (await first.save()) as string
      // Stands in for another session that writes in the middle of the revert.
      const git = script(
        join(ws.base, 'bin', 'git'),
        `case " $* " in *" write-tree "*) printf two > '${join(ws.root, 'theirs.txt')}' ;; esac\nexec git "$@"`,
      )

      expect(await ws.checkpointer({ git }).revert([{ from: before, to: after }])).toEqual([
        'mine.txt',
      ])
      expect(ws.read('mine.txt')).toBe('one')
      expect(ws.read('theirs.txt')).toBe('two')
    },
  )

  it.skipIf(process.platform === 'win32')(
    'works its target out where another undo in the same store cannot reach it',
    async () => {
      ws.write('a.txt', 'one')
      const checkpointer = ws.checkpointer()
      const before = (await checkpointer.save()) as string
      ws.write('a.txt', 'two')
      const after = (await checkpointer.save()) as string
      const seen = join(ws.base, 'indexes')
      const git = script(
        join(ws.base, 'bin', 'git'),
        `case " $* " in *" write-tree "*) echo "$GIT_INDEX_FILE" >> '${seen}' ;; esac\nexec git "$@"`,
      )
      const logged = (): string[] =>
        readFileSync(seen, 'utf8')
          .split('\n')
          .filter((line) => line.includes('revert'))

      await ws.checkpointer({ git }).revert([{ from: before, to: after }])
      ws.write('a.txt', 'two')
      await ws.checkpointer({ git }).revert([{ from: before, to: after }])

      const [first, second] = logged()
      expect(logged()).toHaveLength(2)
      expect(first).not.toBe(second)
      expect(existsSync(first as string)).toBe(false)
      expect(existsSync(second as string)).toBe(false)
    },
  )

  it('changes nothing for no spans and refuses an id that is not a checkpoint', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    await checkpointer.save()
    ws.write('a.txt', 'two')

    expect(await checkpointer.revert([])).toEqual([])
    const error = await failure(checkpointer.revert([{ from: 'f'.repeat(40) }]))
    expect(error.code).toBe('checkpoint_failed')
    expect(ws.read('a.txt')).toBe('two')
  })
})

describe('revert of files changed since', () => {
  const lines = (...items: string[]): string => items.map((item) => `${item}\n`).join('')

  it('takes the span out of a file and keeps what was changed elsewhere in it since', async () => {
    ws.write('a.txt', lines('one', 'two', 'three', 'four', 'five'))
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('a.txt', lines('one', 'TURN', 'three', 'four', 'five'))
    const after = (await checkpointer.save()) as string
    ws.write('a.txt', lines('one', 'TURN', 'three', 'four', 'five', 'later'))

    expect(await checkpointer.revert([{ from: before, to: after }])).toEqual(['a.txt'])

    expect(ws.read('a.txt')).toBe(lines('one', 'two', 'three', 'four', 'five', 'later'))
  })

  it('refuses, changing nothing, when the same lines were changed since', async () => {
    ws.write('clash.txt', lines('one', 'two', 'three'))
    ws.write('clean.txt', 'one')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('clash.txt', lines('one', 'TURN', 'three'))
    ws.write('clean.txt', 'two')
    const after = (await checkpointer.save()) as string
    ws.write('clash.txt', lines('one', 'LATER', 'three'))

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.code).toBe('checkpoint_failed')
    expect(error.message).toMatch(/clash\.txt/)
    expect(error.message).toMatch(/Nothing was changed/)
    expect(error.message).not.toMatch(/clean\.txt/)
    expect(ws.read('clash.txt')).toBe(lines('one', 'LATER', 'three'))
    expect(ws.read('clean.txt')).toBe('two')
    expect(readdirSync(ws.storeDir).filter((name) => name.startsWith('wanli-merge-'))).toEqual([])
    // Once the file is as the span left it, the same revert goes through.
    ws.write('clash.txt', lines('one', 'TURN', 'three'))
    expect((await checkpointer.revert([{ from: before, to: after }])).sort()).toEqual([
      'clash.txt',
      'clean.txt',
    ])
    expect(ws.read('clash.txt')).toBe(lines('one', 'two', 'three'))
  })

  it('leaves a file alone that is already as it was before the span', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    const after = (await checkpointer.save()) as string
    ws.write('a.txt', 'one')

    expect(await checkpointer.revert([{ from: before, to: after }])).toEqual([])
    expect(ws.read('a.txt')).toBe('one')
  })

  it('refuses to remove a file the span made once it was changed since', async () => {
    const checkpointer = ws.checkpointer()
    ws.write('keep.txt', 'keep')
    const before = (await checkpointer.save()) as string
    ws.write('made.txt', 'made')
    const after = (await checkpointer.save()) as string
    ws.write('made.txt', 'made, then worked on')

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.message).toMatch(/made\.txt \(the turn made it and it was changed since\)/)
    expect(ws.read('made.txt')).toBe('made, then worked on')
  })

  it('refuses to bring back a file the span removed once another stands there', async () => {
    ws.write('gone.txt', 'old')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.remove('gone.txt')
    const after = (await checkpointer.save()) as string
    ws.write('gone.txt', 'somebody else made this')

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.message).toMatch(/gone\.txt/)
    expect(ws.read('gone.txt')).toBe('somebody else made this')
  })

  it('refuses when a file the span changed was removed since', async () => {
    ws.write('a.txt', 'one')
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('a.txt', 'two')
    const after = (await checkpointer.save()) as string
    ws.remove('a.txt')

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.message).toMatch(/a\.txt \(the turn changed it and it was removed since\)/)
    expect(ws.exists('a.txt')).toBe(false)
  })

  it('refuses a file that is not text and was changed since', async () => {
    const bytes = (last: number): Buffer => Buffer.from([0, 1, 2, 0, 255, last])
    writeFileSync(join(ws.root, 'data.bin'), bytes(1))
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    writeFileSync(join(ws.root, 'data.bin'), bytes(2))
    const after = (await checkpointer.save()) as string
    writeFileSync(join(ws.root, 'data.bin'), bytes(3))

    const error = await failure(checkpointer.revert([{ from: before, to: after }]))

    expect(error.message).toMatch(/data\.bin/)
    expect(readFileSync(join(ws.root, 'data.bin'))).toEqual(bytes(3))
  })

  it('keeps bytes as they are when merging: line endings and text that is not UTF-8', async () => {
    const text = (second: string, tail = ''): Buffer =>
      Buffer.from(`caf\xe9\r\n${second}\r\nthree\r\nfour\r\n${tail}`, 'latin1')
    writeFileSync(join(ws.root, 'a.txt'), text('two'))
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    writeFileSync(join(ws.root, 'a.txt'), text('TURN'))
    const after = (await checkpointer.save()) as string
    writeFileSync(join(ws.root, 'a.txt'), text('TURN', 'later\xff\r\n'))

    await checkpointer.revert([{ from: before, to: after }])

    expect(readFileSync(join(ws.root, 'a.txt'))).toEqual(text('two', 'later\xff\r\n'))
  })

  it('takes several spans out of one file, and keeps what was changed between them', async () => {
    ws.write('a.txt', lines('1', '2', '3', '4', '5', '6', '7', '8', '9'))
    const checkpointer = ws.checkpointer()
    const s1 = (await checkpointer.save()) as string
    ws.write('a.txt', lines('FIRST', '2', '3', '4', '5', '6', '7', '8', '9'))
    const s2 = (await checkpointer.save()) as string
    // Somebody else, while the model was answering.
    ws.write('a.txt', lines('FIRST', '2', '3', '4', 'between', '6', '7', '8', '9'))
    const s3 = (await checkpointer.save()) as string
    ws.write('a.txt', lines('FIRST', '2', '3', '4', 'between', '6', '7', '8', 'SECOND'))
    const s4 = (await checkpointer.save()) as string

    await checkpointer.revert([
      { from: s1, to: s2 },
      { from: s3, to: s4 },
    ])

    expect(ws.read('a.txt')).toBe(lines('1', '2', '3', '4', 'between', '6', '7', '8', '9'))
  })

  it.skipIf(process.platform === 'win32')(
    'takes back a change of the executable bit and keeps the content changed since',
    async () => {
      ws.write('run.sh', lines('one', 'two', 'three'))
      const checkpointer = ws.checkpointer()
      const before = (await checkpointer.save()) as string
      chmodSync(join(ws.root, 'run.sh'), 0o755)
      const after = (await checkpointer.save()) as string
      ws.write('run.sh', lines('one', 'two', 'three', 'later'))

      await checkpointer.revert([{ from: before, to: after }])

      expect(ws.read('run.sh')).toBe(lines('one', 'two', 'three', 'later'))
      expect(mode('run.sh') & 0o111).toBe(0)
    },
  )

  it.skipIf(process.platform === 'win32')(
    'refuses a symbolic link that was pointed elsewhere since',
    async () => {
      symlinkSync('one', join(ws.root, 'link'))
      const checkpointer = ws.checkpointer()
      const before = (await checkpointer.save()) as string
      ws.remove('link')
      symlinkSync('two', join(ws.root, 'link'))
      const after = (await checkpointer.save()) as string
      ws.remove('link')
      symlinkSync('three', join(ws.root, 'link'))

      const error = await failure(checkpointer.revert([{ from: before, to: after }]))

      expect(error.message).toMatch(/link \(a symbolic link cannot be merged\)/)
      expect(readlinkSync(join(ws.root, 'link'))).toBe('three')
    },
  )

  it('does not let .gitattributes of the workspace choose how files are merged', async () => {
    ws.write('.gitattributes', '* merge=union\n*.txt binary\n')
    ws.write('a.txt', lines('one', 'two', 'three'))
    const checkpointer = ws.checkpointer()
    const before = (await checkpointer.save()) as string
    ws.write('a.txt', lines('one', 'TURN', 'three'))
    const after = (await checkpointer.save()) as string
    ws.write('a.txt', lines('one', 'LATER', 'three'))

    await failure(checkpointer.revert([{ from: before, to: after }]))
    expect(ws.read('a.txt')).toBe(lines('one', 'LATER', 'three'))

    ws.write('a.txt', lines('one', 'TURN', 'three', 'later'))
    await checkpointer.revert([{ from: before, to: after }])
    expect(ws.read('a.txt')).toBe(lines('one', 'two', 'three', 'later'))
  })
})
