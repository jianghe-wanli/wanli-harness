const BOM = '\uFEFF'
const SNIFF_BYTES = 8192

export const MAX_OUTPUT_CHARS = 30_000

export interface DecodedText {
  /** Content without the byte order mark. */
  text: string
  bom: boolean
  /** False when decoding replaced invalid byte sequences. */
  validUtf8: boolean
}

export function isBinary(bytes: Uint8Array): boolean {
  return bytes.subarray(0, SNIFF_BYTES).includes(0)
}

export function decodeText(bytes: Uint8Array): DecodedText {
  let text: string
  let validUtf8 = true
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    validUtf8 = false
    text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
  }
  const bom = text.startsWith(BOM)
  return { text: bom ? text.slice(1) : text, bom, validUtf8 }
}

export function encodeText(text: string, bom: boolean): Buffer {
  const body = text.startsWith(BOM) ? text.slice(1) : text
  return Buffer.from(bom ? BOM + body : body, 'utf8')
}

export function usesCrlf(text: string): boolean {
  let crlf = 0
  let lf = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (i > 0 && text[i - 1] === '\r') crlf += 1
    else lf += 1
  }
  return crlf > lf
}

export function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n')
}

/** Splits into lines without terminators; a final newline adds no empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  if (text.endsWith('\n')) lines.pop()
  return lines
}

export function clipLine(line: string, maxChars: number): string {
  if (line.length <= maxChars) return line
  return `${line.slice(0, maxChars)}… [line truncated, ${line.length} chars total]`
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : noun.endsWith('ch') ? 'es' : 's'}`
}
