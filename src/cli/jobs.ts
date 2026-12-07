import type { App } from '../app.ts'
import type { BackgroundCommandStatus } from '../core/types.ts'
import { oneLine, visible, type Style } from './style.ts'

function stateText(job: BackgroundCommandStatus, style: Style): string {
  if (job.state === 'running') return style.green('running')
  if (job.state === 'stopped') {
    const by =
      job.stoppedBy === 'model'
        ? 'by the model'
        : job.stoppedBy === 'user'
          ? 'by you'
          : job.stoppedBy === 'abort'
            ? 'turn interrupted'
            : 'session ended'
    return style.dim(`stopped (${by})`)
  }
  if (job.exitCode === 0) return style.dim('exited 0')
  return style.red(
    job.exitCode !== undefined ? `exited ${job.exitCode}` : `killed (${job.signal ?? 'signal'})`,
  )
}

/** Short text for `/status`: how many background commands are running, or nothing when none ever ran. */
export function jobsSummary(jobs: BackgroundCommandStatus[]): string | undefined {
  if (jobs.length === 0) return undefined
  const running = jobs.filter((job) => job.state === 'running').length
  return `${running} running, ${jobs.length - running} ended (/jobs)`
}

/** The lines `/jobs` prints. Commands come from the model: nothing of theirs controls the terminal. */
export function jobLines(jobs: BackgroundCommandStatus[], style: Style): string[] {
  if (jobs.length === 0) return ['No background commands.']
  return jobs.map(
    (job) =>
      `  ${visible(oneLine(job.id, 20)).padEnd(6)} ${stateText(job, style)}  ${visible(oneLine(job.command, 120))}`,
  )
}

/** `/jobs`, `/jobs stop <id>` and `/jobs stop all`. */
export async function jobsCommand(
  arg: string,
  app: App,
  style: Style,
  line: (text: string) => void,
): Promise<void> {
  const words = arg.trim().split(/\s+/).filter(Boolean)
  if (words.length === 0) {
    for (const text of jobLines(app.background(), style)) line(text)
    return
  }
  const target = words[1]
  if (words[0] !== 'stop' || target === undefined || words.length > 2) {
    line('Usage: /jobs, /jobs stop <id>, /jobs stop all')
    return
  }
  const running = app.background().filter((job) => job.state === 'running')
  const ids = target === 'all' ? running.map((job) => job.id) : [target]
  if (ids.length === 0) {
    line('No background command is running.')
    return
  }
  for (const id of ids) {
    const stopped = await app.stopBackground(id)
    line(
      stopped
        ? `stopped ${visible(oneLine(id, 20))}`
        : `No running background command ${visible(oneLine(id, 20))}; /jobs lists them.`,
    )
  }
}
