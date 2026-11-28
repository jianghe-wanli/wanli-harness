import { describe, expect, it } from 'vitest'
import { UsageError, parseArgs } from './args.ts'

function run(...argv: string[]) {
  const parsed = parseArgs(argv)
  if (parsed.kind !== 'run') throw new Error(`expected a run, got ${parsed.kind}`)
  return parsed.options
}

describe('parseArgs', () => {
  it('defaults to an interactive run', () => {
    expect(run()).toEqual({ print: false, json: false, continue: false, denyTools: [] })
  })

  it('reads every option, in both "--flag value" and "--flag=value" form', () => {
    expect(
      run('--model', 'm1', '--mode=read-only', '--sandbox', 'off', '--cwd=/tmp', '--resume', 'abc'),
    ).toMatchObject({ model: 'm1', mode: 'read-only', sandbox: 'off', cwd: '/tmp', resume: 'abc' })
    expect(run('-c').continue).toBe(true)
    expect(run('--continue').continue).toBe(true)
  })

  it('takes the headless prompt from -p, or leaves it to stdin', () => {
    expect(run('-p', 'fix it')).toMatchObject({ print: true, prompt: 'fix it' })
    expect(run('--print=fix it')).toMatchObject({ print: true, prompt: 'fix it' })
    expect(run('-p').prompt).toBeUndefined()
    expect(run('-p', '-').prompt).toBeUndefined()
    expect(run('-p', '--json')).toMatchObject({ print: true, json: true })
    expect(run('-p', '--json').prompt).toBeUndefined()
  })

  it('recognises help and version anywhere on the line', () => {
    expect(parseArgs(['--model', 'x', '--help'])).toEqual({ kind: 'help' })
    expect(parseArgs(['-h'])).toEqual({ kind: 'help' })
    expect(parseArgs(['--version'])).toEqual({ kind: 'version' })
    expect(parseArgs(['-v'])).toEqual({ kind: 'version' })
  })

  it.each([
    [['--nope'], /unknown option --nope/],
    [['stray'], /unexpected argument "stray"/],
    [['--model'], /--model needs a value/],
    [['--resume', '--json'], /--resume needs a value/],
    [['--mode', 'root'], /--mode must be one of default, accept-edits, read-only, yolo/],
    [['--sandbox', 'maybe'], /--sandbox must be one of off, read-only, workspace-write/],
    [['--json'], /--json requires -p/],
    [['--continue', '--resume', 'x'], /cannot be combined/],
    [['--help=yes'], /does not take a value/],
    [['-p', 'a', '-p', 'b'], /more than once/],
    [['--model='], /--model must not be empty/],
  ])('rejects %j as a usage error', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(UsageError)
    expect(() => parseArgs(argv)).toThrow(message)
  })
})
