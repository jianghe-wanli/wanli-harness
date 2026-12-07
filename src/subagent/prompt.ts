import { RunLimitError } from '../core/errors.ts'
import type { TurnEndReason } from '../core/types.ts'

/** One agent as the description of the `task` tool lists it. */
export interface AgentChoice {
  name: string
  readOnly: boolean
  /** Of a defined agent: what it is for, in the words of its definition. */
  description?: string
  /** Of a defined agent that does not get every tool: the ones it gets. */
  tools?: readonly string[]
}

/** Tools of the `explore` agent: it can look, not change anything. */
export const EXPLORE_TOOLS: readonly string[] = ['read', 'grep', 'glob']

export const TASK_TOOL_NAME = 'task'

export function taskDescription(input: {
  agents: readonly AgentChoice[]
  exploreTools: readonly string[]
  /** How many subagents of one step run at the same time. */
  maxConcurrent?: number
  /** Whether a `general` subagent can be given a git worktree of its own. */
  worktrees?: boolean
}): string {
  const code = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ')
  const agents = input.agents.map((agent) => {
    if (agent.name === 'general') {
      return '- `general` (default): has your other tools, so it can change files and run commands when you can.'
    }
    if (agent.name === 'explore') {
      return `- \`explore\`: can only use ${code(input.exploreTools)}. Use it to find and read code when nothing has to change.`
    }
    const has =
      agent.tools === undefined
        ? 'has the tools of `general`'
        : agent.tools.length === 0
          ? 'has no tools'
          : `${agent.readOnly ? 'can only read; ' : ''}has only ${code(agent.tools)}`
    return `- \`${agent.name}\` (${has}): ${agent.description ?? ''}`
  })
  const several = (input.maxConcurrent ?? 1) > 1
  const reading = input.agents.filter((agent) => agent.readOnly).map((agent) => agent.name)
  const together =
    reading.length > 0 && several
      ? [
          '',
          reading.length === 1 && reading[0] === 'explore'
            ? `To run independent investigations at the same time, put several \`task\` calls with \`agent: "explore"\` in one reply and nothing else: up to ${input.maxConcurrent} run at once. With any other call in the same reply they run one after another.`
            : `To run independent investigations at the same time, put several \`task\` calls with an agent that can only read (${code(reading)}) in one reply and nothing else: up to ${input.maxConcurrent} run at once. With any other call in the same reply they run one after another.`,
        ]
      : []
  const writing = input.agents.filter((agent) => !agent.readOnly).map((agent) => agent.name)
  const writers =
    writing.length === 1
      ? '`general` subagent'
      : `subagent that can change files (${code(writing)})`
  const isolated =
    input.worktrees === true
      ? [
          '',
          `With \`worktree: true\` a ${writers} works in a git worktree of its own instead of the workspace. It starts from the workspace as it is now, without ignored files such as installed dependencies and build output, so it may have to install or build before it can run anything. Its changes do not reach the workspace: the result names a branch that holds them and says how to apply it. Only its file tools and commands are kept to the worktree: MCP tools it calls act where they do for you. Use it for changes you want to review before taking them. If no worktree can be made the call fails and nothing runs.`,
          ...(several
            ? [
                `\`task\` calls with \`worktree: true\` also run at the same time when the reply holds nothing but them and calls of ${reading.length > 0 ? `agents that can only read (${code(reading)})` : 'their kind'}, up to ${input.maxConcurrent} at once together. Give them work that does not touch the same files: each returns a branch of its own, and you apply the branches one after another.`,
              ]
            : []),
        ]
      : []
  return [
    'Hands a subtask to a subagent: a separate agent that works in its own conversation and returns one final report. What it reads and runs stays out of your context; you get only the report.',
    '',
    'Use it for:',
    '- an investigation that takes many file reads or searches, when you need the conclusion and not the file contents;',
    '- a self-contained piece of work that can be done and checked without this conversation.',
    '',
    'Do not use it for something one or two tool calls settle, such as reading a known file or searching for one name. Call that tool yourself; it is faster and cheaper.',
    '',
    'The subagent sees nothing of this conversation and cannot ask you or the user anything. `prompt` must carry all the context: the goal, the paths and names involved, what you already know, the constraints, and what the report must contain.',
    '',
    'Agents:',
    ...agents,
    ...together,
    ...isolated,
    '',
    'A subagent cannot start further subagents. Its permissions and sandbox are the same as yours. The call returns when the subagent is finished. The user does not see the report, so pass on what matters, and check a claim the rest of your work depends on. If the subagent stops early, the result is an error that says why and includes what it had written so far.',
  ].join('\n')
}

/** Appended to the system prompt of a subagent session. */
export function subagentInstructions(input: {
  /** The subagent can only read and search. */
  readOnly: boolean
  /** The prompt of a defined agent; it comes before the rules below, which win. */
  definition?: { name: string; prompt: string }
  maxSteps: number
  /** Set when the subagent works in a git worktree at `root` instead of the project at `projectRoot`. */
  worktree?: { root: string; projectRoot: string }
}): string {
  const lines = [
    'You are running as a subagent. Another agent gave you the task in the next message and is waiting for your report. Where this section and the sections above disagree, this section wins.',
    '- Nobody answers questions: neither the other agent nor the user reads your messages while you work. When something is unclear, choose the most reasonable reading, continue, and state the assumption in your report.',
    '- You see nothing of the conversation the task came from. The task message is all the context you have; find out the rest with your tools.',
    '- Do the task as given. Do not widen it.',
    '- If a tool call is denied, do not work around the denial. Continue with what is allowed and say in the report what was denied.',
  ]
  if (input.readOnly) {
    lines.push(
      '- You can only read and search. If the task needs a file changed or a command run, say so in the report instead of trying.',
    )
  }
  if (input.worktree !== undefined) {
    lines.push(
      `- You work in a git worktree at ${input.worktree.root}: a copy of the project at ${input.worktree.projectRoot}, without ignored files such as installed dependencies and build output. Work only in the worktree. Where the task names a path under ${input.worktree.projectRoot}, use the same path under the worktree. Tools whose names start with mcp__ run outside the worktree and may act on the project itself; use them only when the task needs them. Do not commit: your file changes are collected when you finish and handed to the other agent as a branch. Files that git ignores are not collected and are lost; put anything you must hand over in a file git does not ignore, or in the report. In the report, give paths relative to the worktree.`,
    )
  }
  lines.push(
    `- You have at most ${input.maxSteps} model requests, each followed by its tool calls. Write the report before they run out.`,
    '- Your last message is the report, and it is the only thing the other agent receives; your earlier messages are discarded. It must stand on its own: the conclusion first, then the facts that support it with the paths of the files involved (`path:line` where it helps), every file you changed, and anything you could not do or verify. Do not end with a question or an offer.',
  )
  const rules = ['# Subagent', ...lines].join('\n')
  if (input.definition === undefined) return rules
  return `# Agent: ${input.definition.name}\n\n${input.definition.prompt}\n\n${rules}`
}

/** Why the run stopped without a report, and what the calling model should do about it. */
export function stopExplanation(
  reason: Exclude<TurnEndReason, 'done'>,
  limits: { maxSteps: number },
  signal?: AbortSignal,
): string {
  switch (reason) {
    case 'max_steps':
      return `it used all ${limits.maxSteps} of its model requests before writing a report. Give it a narrower task, or finish the work yourself from what it found.`
    case 'token_budget':
      return 'the token budget ran out before it wrote a report. Give it a narrower task, or finish the work yourself from what it found.'
    case 'length':
      return "its last message hit the model's output limit and was cut off. Ask for a shorter report, or split the task."
    case 'empty':
      return 'the model returned neither text nor a tool call, twice in a row. Try once more with a simpler task, or do the work yourself.'
    case 'aborted':
      if (signal?.reason instanceof RunLimitError) {
        return `${signal.reason.message}, which stops the whole run. Do not start it again.`
      }
      return 'the user interrupted it. Do not start it again unless the user asks.'
  }
}
