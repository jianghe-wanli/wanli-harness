#!/usr/bin/env node
// Manual testing aid, not shipped: an OpenAI-compatible endpoint that needs no key and no model.
//   node mock-model.mjs [port]        then set the interface address to http://127.0.0.1:<port>/v1
// A message of the form
//   SCRIPT [{"tool":"bash","args":{"command":"ls"}},{"tool":"write","args":{"path":"a.txt","content":"x"}}]
// makes it call those tools one per step and then answer with plain text; any other message gets text.
import { createServer } from 'node:http'

const port = Number(process.argv[2] ?? 18765)

function steps(text) {
  const at = text.indexOf('SCRIPT')
  if (at < 0) return []
  try {
    const parsed = JSON.parse(text.slice(text.indexOf('[', at), text.lastIndexOf(']') + 1))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

createServer((request, response) => {
  let raw = ''
  request.on('data', (chunk) => (raw += chunk))
  request.on('end', () => {
    let messages = []
    try {
      messages = JSON.parse(raw).messages ?? []
    } catch {
      // Answered as a message without a script.
    }
    const last = messages.findLastIndex((message) => message.role === 'user')
    const content = last < 0 ? '' : messages[last].content
    const text = typeof content === 'string' ? content : JSON.stringify(content)
    const answered = messages.slice(last + 1).filter((m) => m.role === 'assistant').length
    const step = steps(text)[answered]
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (delta, finish = null, usage) =>
      response.write(
        `data: ${JSON.stringify({ id: 'mock', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`,
      )
    const usage = {
      prompt_tokens: 1000 + raw.length,
      completion_tokens: 20,
      total_tokens: 1020 + raw.length,
    }
    if (step && typeof step.tool === 'string') {
      const id = `call_${last}_${answered}`
      send({
        tool_calls: [
          { index: 0, id, type: 'function', function: { name: step.tool, arguments: '' } },
        ],
      })
      const args = JSON.stringify(step.args ?? {})
      for (let i = 0; i < args.length; i += 16) {
        send({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 16) } }] })
      }
      send({}, 'tool_calls', usage)
    } else {
      for (const part of [
        '## Done\n\n',
        'The mock model ran ',
        `**${answered}** scripted step(s).`,
      ]) {
        send({ content: part })
      }
      send({}, 'stop', usage)
    }
    response.end('data: [DONE]\n\n')
  })
}).listen(port, '127.0.0.1', () => console.error(`mock model on http://127.0.0.1:${port}/v1`))
