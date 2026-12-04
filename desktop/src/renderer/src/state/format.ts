import type { SandboxInfo } from '../../../../../src/core/protocol.ts'

export function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 100_000) return `${(n / 1000).toFixed(1)}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

export function formatCount(n: number): string {
  return n.toLocaleString('en-US')
}

/** Tool durations: `1.9 s`, `14 s`, `2 分 5 秒`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)} s`
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`
  return formatSpan(ms)
}

/** Turn durations: `41 秒`, `2 分 5 秒`. */
export function formatSpan(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 === 0 ? `${m} 分` : `${m} 分 ${s % 60} 秒`
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`
}

export function formatCost(amount: number, currency: string): string {
  const digits = amount >= 100 ? 0 : amount >= 1 ? 2 : 4
  return `${amount.toFixed(digits)} ${currency}`.trim()
}

/** `4:51`, local time. */
export function formatClock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** Sidebar age of a session: `刚刚`, `6 分钟`, `3 小时`, `昨天`, `周五`, `11/18`. */
export function formatAge(iso: string, now: number): string {
  const d = new Date(iso)
  const t = d.getTime()
  if (Number.isNaN(t)) return ''
  const diff = now - t
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟`
  const today = new Date(now)
  today.setHours(0, 0, 0, 0)
  const days = Math.ceil((today.getTime() - t) / 86_400_000)
  if (days <= 0) return `${Math.floor(diff / 3_600_000)} 小时`
  if (days === 1) return '昨天'
  if (days < 5) return WEEKDAYS[d.getDay()] ?? ''
  const head = d.getFullYear() === today.getFullYear() ? '' : `${d.getFullYear()}/`
  return `${head}${d.getMonth() + 1}/${d.getDate()}`
}

/** `path` relative to `root` when inside it, with forward slashes. */
export function relativePath(path: string, root: string): string {
  const p = path.replaceAll('\\', '/')
  const r = root.replaceAll('\\', '/').replace(/\/+$/, '')
  if (r && p === r) return '.'
  if (r && p.startsWith(`${r}/`)) return p.slice(r.length + 1)
  return p
}

/** The sandbox's network state: for the dock chip, in a few words, and in a sentence. */
export function networkText(sandbox: SandboxInfo): { chip: string; short: string; long: string } {
  if (sandbox.network) return { chip: '联网', short: '联网', long: '可以联网' }
  if (sandbox.networkUnavailable !== undefined) {
    return {
      chip: '断网',
      short: '断网',
      long: `不能联网（域名白名单没有生效：${sandbox.networkUnavailable}）`,
    }
  }
  if (sandbox.allowedDomains !== undefined) {
    return {
      chip: `白名单 · ${sandbox.allowedDomains}`,
      short: `白名单（${sandbox.allowedDomains} 个域名）`,
      long: `只能访问白名单里的 ${sandbox.allowedDomains} 个域名`,
    }
  }
  return { chip: '断网', short: '断网', long: '不能联网' }
}

/** What confines the commands of a connection, as the status bar names it. */
export function engineText(
  sandbox: SandboxInfo,
  engine: 'wsl2' | 'native' | undefined,
): { name: string; refused?: string } {
  const native = sandbox.native
  if (native?.active) return { name: '原生 MXC' }
  if (native?.requested || engine === 'native') {
    return {
      name: '原生 MXC',
      refused: native?.reason ?? sandbox.reason ?? '原生沙箱没有启动。',
    }
  }
  return { name: engine === 'wsl2' ? 'WSL 2' : '沙箱' }
}
