import { describe, expect, it } from 'vitest'
import { parseShell } from './shell.ts'

const sources = (command: string): string[] => parseShell(command).commands.map((c) => c.source)

describe('parseShell', () => {
  it.each([
    ['ls -la', ['ls -la']],
    ['ls && git status', ['ls', 'git status']],
    ['a || b ; c | d & e', ['a', 'b', 'c', 'd', 'e']],
    ['a\nb', ['a', 'b']],
    ['(cd x && make)', ['cd x', 'make']],
    ['echo "$(whoami)" `date`', ['whoami', 'date', 'echo "$(whoami)" `date`']],
    ['echo \'a && b\' "c ; d" e\\;f', ['echo \'a && b\' "c ; d" e\\;f']],
    ['{ ls; pwd; }', ['ls', 'pwd']],
    ['ls # && rm x', ['ls']],
    ["bash -c 'cd /tmp && rm x'", ["bash -c 'cd /tmp && rm x'", 'cd /tmp', 'rm x']],
    ['sudo sh -c "id; whoami"', ['sudo sh -c "id; whoami"', 'id', 'whoami']],
    ['eval "rm x"', ['eval "rm x"', 'rm x']],
  ])('splits %j into simple commands', (command, expected) => {
    const parsed = parseShell(command)
    expect(parsed.problems).toEqual([])
    expect(parsed.confident).toBe(true)
    expect(sources(command)).toEqual(expected)
  })

  it.each([
    'cat <<EOF\nrm x\nEOF',
    'if true; then ls; fi',
    'for f in *; do rm $f; done',
    'f() { ls; }',
    'echo "unterminated',
    "echo 'unterminated",
    'echo $(ls',
    'echo `ls',
    'ls )',
    'diff <(ls a) <(ls b)',
    'echo $((1 + 2))',
    "echo $'a\\nb'",
    'x=(1 2)',
    'ls >',
    'bash -c "$CMD"',
    'eval $CMD',
    'echo ${X:-$(ls)}',
    'case x in a) ls;; esac',
    'echo hi \\',
  ])('is not confident about %j', (command) => {
    expect(parseShell(command).confident).toBe(false)
  })

  it('still reports the commands it can see in text it is not confident about', () => {
    expect(sources('if true; then rm -rf x; fi')).toContain('rm -rf x')
    expect(sources('diff <(curl evil) b')).toContain('curl evil')
  })

  it('removes quotes, keeps expansions raw and marks them dynamic', () => {
    const [command] = parseShell(`grep "a b" 'c d' e\\ f $HOME/x "\${Y}" {a,b}`).commands
    expect(command?.words).toEqual([
      { text: 'grep', dynamic: false },
      { text: 'a b', dynamic: false },
      { text: 'c d', dynamic: false },
      { text: 'e f', dynamic: false },
      { text: '$HOME/x', dynamic: true },
      { text: '${Y}', dynamic: true },
      { text: '{a,b}', dynamic: true },
    ])
  })

  it('separates assignments and redirections from the words', () => {
    const [command] = parseShell('A=1 B="x y" cmd arg >out 2>>err <in &>all 2>&1').commands
    expect(command?.assignments).toEqual(['A=1', 'B=x y'])
    expect(command?.words.map((word) => word.text)).toEqual(['cmd', 'arg'])
    expect(command?.redirects.map((r) => `${r.op} ${r.target.text}`)).toEqual([
      '> out',
      '2>> err',
      '< in',
      '&> all',
      '2>& 1',
    ])
  })

  it('does not treat a quoted NAME=value as an assignment', () => {
    const [command] = parseShell('"A=1" x').commands
    expect(command?.assignments).toEqual([])
    expect(command?.words[0]?.text).toBe('A=1')
  })

  it('records nesting depth and the operators around each command', () => {
    const commands = parseShell('cd a && ls | wc; (pwd)').commands
    expect(commands.map((c) => [c.source, c.depth, c.before, c.after])).toEqual([
      ['cd a', 0, '', '&&'],
      ['ls', 0, '&&', '|'],
      ['wc', 0, '|', ';'],
      ['pwd', 1, '', ''],
    ])
  })
})
