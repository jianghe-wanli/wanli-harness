/**
 * Incremental Server-Sent Events decoder. Feed it text in arbitrary pieces; it
 * returns the `data` payload of every event completed so far.
 */
export class SseDecoder {
  #buffer = ''
  #data: string[] = []
  #started = false
  #skipLf = false

  feed(text: string): string[] {
    if (!this.#started && text !== '') {
      this.#started = true
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    }
    if (this.#skipLf && text !== '') {
      this.#skipLf = false
      if (text.charCodeAt(0) === 10) text = text.slice(1)
    }
    this.#buffer += text
    const events: string[] = []
    let start = 0
    for (;;) {
      const end = this.#lineEnd(start)
      if (end === undefined) break
      this.#line(this.#buffer.slice(start, end.at), events)
      start = end.next
    }
    this.#buffer = this.#buffer.slice(start)
    return events
  }

  /** Call once at end of input: servers often omit the final blank line. */
  flush(): string[] {
    const events: string[] = []
    if (this.#buffer !== '') this.#line(this.#buffer, events)
    this.#buffer = ''
    this.#dispatch(events)
    return events
  }

  #lineEnd(from: number): { at: number; next: number } | undefined {
    for (let i = from; i < this.#buffer.length; i++) {
      const char = this.#buffer.charCodeAt(i)
      if (char === 10) return { at: i, next: i + 1 }
      if (char === 13) {
        if (i + 1 === this.#buffer.length) {
          // End the line now so the event is not held back; the LF of a CRLF
          // split across chunks is dropped when the next chunk arrives.
          this.#skipLf = true
          return { at: i, next: i + 1 }
        }
        return { at: i, next: this.#buffer.charCodeAt(i + 1) === 10 ? i + 2 : i + 1 }
      }
    }
    return undefined
  }

  #line(line: string, events: string[]): void {
    if (line === '') return this.#dispatch(events)
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    if (field !== 'data') return
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    this.#data.push(value)
  }

  #dispatch(events: string[]): void {
    if (this.#data.length === 0) return
    events.push(this.#data.join('\n'))
    this.#data = []
  }
}
