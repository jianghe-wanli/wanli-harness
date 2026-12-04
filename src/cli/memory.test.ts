import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createMemoryStore } from '../app.ts'
import { resolvePaths } from '../core/config.ts'
import { memoryCommand, type MemoryCommandEnv } from './memory.ts'
import { cli, tempDir } from './testkit.test.ts'

/** The directories the fake app of `cli()` keeps memory in. */
function dirsOf(cwd: string): { user: string; project: string } {
  const paths = resolvePaths({ cwd, env: { WANLI_HOME: join(cwd, '.home') } })
  return { user: join(paths.home, 'memory'), project: join(paths.projectStateDir, 'memory') }
}

describe('/memory', () => {
  it('says so when nothing is remembered, and is listed in /help', async () => {
    const t = cli()
    expect(await t.run([], '/memory\n/help\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Nothing is remembered yet')
    expect(t.out()).toMatch(/\/memory\s+long-term memory/)
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('adds notes to the project by default and to the user with --user, then lists and shows them', async () => {
    const t = cli()
    const input = [
      '/memory add tests need docker running',
      '/memory add --user reply in Chinese',
      '/memory',
      '/memory show',
      '/memory show user',
      '/exit',
    ]
    expect(await t.run([], `${input.join('\n')}\n`)).toBe(0)

    const dirs = dirsOf(t.cwd)
    expect(readFileSync(join(dirs.project, 'MEMORY.md'), 'utf8')).toBe(
      '- tests need docker running\n',
    )
    expect(readFileSync(join(dirs.user, 'MEMORY.md'), 'utf8')).toBe('- reply in Chinese\n')
    const out = t.out()
    expect(out).toContain('new sessions see the change')
    expect(out).toContain('MEMORY.md  1/100 lines')
    expect(out).toContain('MEMORY.md  1/60 lines')
    expect(out).toContain('- tests need docker running\n')
    expect(out).toContain('- reply in Chinese\n')
    expect(t.world.llm.requests).toHaveLength(0)
  })

  it('strips terminal control sequences from what it prints of a note', async () => {
    const t = cli()
    const dirs = dirsOf(t.cwd)
    mkdirSync(join(dirs.project, 'topics'), { recursive: true })
    writeFileSync(join(dirs.project, 'MEMORY.md'), '- note\u001b[2J\u001b]0;owned\u0007 end\n')
    writeFileSync(join(dirs.project, 'topics', 'x.md'), 'title\u001b[1A\u001b[2K\nbody\n')
    await t.run([], '/memory\n/memory show\n/memory show x\n/exit\n')
    expect(t.out()).toContain('- note[2J]0;owned end')
    expect(t.out()).not.toMatch(/[\u001b\u0007]/)
  })

  it('refuses a note that looks like a credential', async () => {
    const t = cli()
    await t.run([], '/memory add token = ghp_abcdefghijklmnopqrstuvwxyz0123456789\n/exit\n')
    expect(t.out()).toContain('secrets must not be stored')
    expect(existsSync(dirsOf(t.cwd).project)).toBe(false)
  })

  it('shows and deletes a topic, finding it in the scope that has it', async () => {
    const t = cli()
    const dirs = dirsOf(t.cwd)
    mkdirSync(join(dirs.user, 'topics'), { recursive: true })
    writeFileSync(join(dirs.user, 'topics', 'style.md'), '# Style\nSTYLE-BODY\n')
    await t.run([], '/memory show style\n/memory rm style\n/memory rm style\n/memory rm\n/exit\n')
    expect(t.out()).toContain('STYLE-BODY')
    expect(t.out()).toContain('Deleted the user topic "style"')
    expect(t.out()).toContain('The project topic "style" does not exist.')
    expect(t.out()).toContain('Expected: /memory rm')
    expect(existsSync(join(dirs.user, 'topics', 'style.md'))).toBe(false)
  })

  it('clears a scope only after a yes', async () => {
    const t = cli()
    const input = [
      '/memory add one',
      '/memory add --user mine',
      '/memory clear',
      'n',
      '/memory clear',
      'y',
      '/memory clear',
      '/exit',
    ]
    expect(await t.run([], `${input.join('\n')}\n`)).toBe(0)
    const dirs = dirsOf(t.cwd)
    expect(t.out()).toContain('Nothing was deleted.')
    expect(t.out()).toContain('Deleted 1 file of the project memory')
    expect(t.out()).toContain('The project memory is already empty.')
    expect(existsSync(join(dirs.project, 'MEMORY.md'))).toBe(false)
    expect(readFileSync(join(dirs.user, 'MEMORY.md'), 'utf8')).toBe('- mine\n')
  })

  it('prints the path for /memory edit when there is no editor or no terminal', async () => {
    const t = cli({}, { env: { EDITOR: 'false' } })
    await t.run([], '/memory edit\n/memory edit user notes\n/exit\n')
    const dirs = dirsOf(t.cwd)
    expect(t.out()).toContain(`Edit this file in your editor: ${join(dirs.project, 'MEMORY.md')}`)
    expect(t.out()).toContain(join(dirs.user, 'topics', 'notes.md'))
  })

  it('explains an unknown subcommand and a bad topic name without failing', async () => {
    const t = cli()
    expect(await t.run([], '/memory frobnicate\n/memory show ../../config\n/exit\n')).toBe(0)
    expect(t.out()).toContain('Unknown /memory command "frobnicate"')
    expect(t.out()).toContain('is not a valid topic name')
  })

  it.skipIf(process.platform === 'win32')(
    'does not follow a memory directory that is a link',
    async () => {
      const t = cli()
      const dirs = dirsOf(t.cwd)
      const elsewhere = join(t.cwd, 'elsewhere')
      mkdirSync(elsewhere)
      mkdirSync(join(dirs.project, '..'), { recursive: true })
      symlinkSync(elsewhere, dirs.project)
      expect(await t.run([], '/memory add planted\n/exit\n')).toBe(0)
      expect(t.out()).toContain('is not a plain directory')
      expect(existsSync(join(elsewhere, 'MEMORY.md'))).toBe(false)
    },
  )
})

describe('/memory edit with an editor', () => {
  function setup(edit: (path: string) => number | string) {
    const cwd = tempDir()
    const store = createMemoryStore({
      home: join(cwd, 'home'),
      projectStateDir: join(cwd, 'state'),
    })
    const lines: string[] = []
    const ran: string[] = []
    const env: MemoryCommandEnv = {
      store,
      line: (text) => lines.push(text),
      confirm: async () => false,
      env: { VISUAL: '', EDITOR: 'my-editor --wait' },
      terminal: true,
      edit: (editor, path) => {
        ran.push(editor)
        return edit(path)
      },
    }
    return { store, lines, ran, env }
  }

  it('runs $EDITOR on the file and warns when the result is over budget', async () => {
    const t = setup((path) => {
      writeFileSync(path, 'line\n'.repeat(150))
      return 0
    })
    await memoryCommand('edit', t.env)
    expect(t.ran).toEqual(['my-editor --wait'])
    expect(t.lines.join('\n')).toContain('150 lines; the limit is 100')
    expect(t.lines.join('\n')).toContain('new sessions see the change')
    expect(t.store.snapshot().warnings.join('\n')).toContain('over its budget')
  })

  it.skipIf(process.platform === 'win32')(
    'hands the editor exactly the file, also when a path has spaces',
    async () => {
      const cwd = join(tempDir(), 'with space')
      mkdirSync(cwd, { recursive: true })
      const script = join(cwd, 'editor.sh')
      writeFileSync(
        script,
        'printf "%s|" "$#" "$@" > "$(dirname "$0")/args"\nprintf -- "- edited\\n" >> "$1"\n',
      )
      const store = createMemoryStore({
        home: join(cwd, 'home'),
        projectStateDir: join(cwd, 'state'),
      })
      const lines: string[] = []
      await memoryCommand('edit user style', {
        store,
        line: (text) => lines.push(text),
        confirm: async () => false,
        env: { EDITOR: `sh '${script}'` },
        terminal: true,
      })
      expect(readFileSync(join(cwd, 'args'), 'utf8')).toBe(`1|${store.file('user', 'style')}|`)
      expect(store.read('user', 'style')).toBe('- edited\n')
      expect(lines.join('\n')).not.toContain('did not finish cleanly')
    },
  )

  it('reports an editor that failed and where the file is', async () => {
    const t = setup(() => 3)
    await memoryCommand('edit user style', t.env)
    expect(t.lines.join('\n')).toContain('exited with status 3')
    expect(t.lines.join('\n')).toContain(join('topics', 'style.md'))
  })
})
