// Browser preview: the renderer on a fake `window.wanli`, with the states of the design mockups.
//   ?scenario=memory|memory-ask|approval|fetch|new|finished|live|env|plan|native-off|native-notice|native-on|native-failed  &theme=dark|light|system  &frame=mock
//   &network=allowlist|unavailable|full
import { start } from '../boot.tsx'
import type { Store } from '../app/store.ts'
import { createFake, type FakeControl } from './fake.ts'
import { MEMORY, PROJECTS, scriptFor, seed, type ScenarioName } from './scenarios.ts'

declare global {
  interface Window {
    /** Handles for trying things from the console and for automated runs of the preview. */
    preview?: { store: Store; control: FakeControl; ready: Promise<void> }
  }
}

const query = new URLSearchParams(location.search)
const NAMES: ScenarioName[] = [
  'memory',
  'memory-ask',
  'approval',
  'fetch',
  'new',
  'finished',
  'live',
  'env',
  'plan',
  'native-off',
  'native-notice',
  'native-on',
  'native-failed',
]
const scenario = NAMES.find((n) => n === query.get('scenario')) ?? 'live'
const theme = (['dark', 'light', 'system'] as const).find((t) => t === query.get('theme')) ?? 'dark'
const NETWORKS = {
  allowlist: { allowedDomains: 2 },
  unavailable: {
    networkUnavailable:
      'sandbox.allowedDomains entry "https://bad/x" is not a host name or a "*.example.com" pattern (no scheme, port, path or IP address)',
  },
  full: { network: true },
}
const network = Object.entries(NETWORKS).find(([name]) => name === query.get('network'))?.[1]
const still = scenario !== 'live' && scenario !== 'env'

if (query.get('frame') === 'mock') {
  document.documentElement.classList.add('mock')
  const note = document.createElement('div')
  note.className = 'note'
  note.textContent = '浏览器预览 · 数据来自假的 window.wanli，不是实际运行的会话'
  document.body.append(note)
}
if (still) document.documentElement.classList.add('still')

// The mockup states are drawn at a fixed moment so that ages and durations come out the same every time.
const base = still ? new Date(2026, 10, 23, 4, 51, 0).getTime() : Date.now()
let offset = 0
const started = Date.now()
const now = (): number => (still ? base + offset : base + (Date.now() - started))

const { api, control } = createFake({
  now,
  projects: PROJECTS,
  sessions: seed(scenario, base),
  script: scriptFor,
  memory: MEMORY,
  settings: { theme },
  pace: still ? 0 : 18,
  elapse: (ms) => (offset += ms),
  ...(network !== undefined ? { sandbox: network } : {}),
  ...(scenario === 'native-on' || scenario === 'native-failed'
    ? { settings: { theme, sandboxEngine: 'native' as const }, native: { acknowledged: true } }
    : {}),
  ...(scenario === 'native-failed'
    ? {
        nativeFailure:
          'The native Windows sandbox did not start: this Windows build has no usable process container. Run wanli in WSL2 instead; commands are not run unconfined.',
      }
    : {}),
  ...(scenario === 'env'
    ? {
        environment: {
          ok: false as const,
          platform: 'win32' as const,
          reason: '没有找到 WSL。Wanli 需要 WSL 2 来运行命令和沙箱。',
          fix: 'wsl --install',
        },
      }
    : {}),
})

window.wanli = api
const store = start(api, now)

async function until(test: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !test(); i++) await new Promise((r) => setTimeout(r, 5))
}

async function stage(store: Store): Promise<void> {
  await until(() => store.state.boot !== 'loading')
  if (still) store.set({ unread: { 's-nav': true } })
  const approve = async (): Promise<void> => {
    await until(() => store.current()?.state.view.approval !== undefined)
    const ask = store.current()?.state.view.approval
    if (ask) await store.answer(ask.requestId, { decision: 'allow' })
  }
  if (scenario === 'memory') {
    await store.openSession('s-format')
    await store.openMemory()
    await store.selectMemory({ scope: 'project' })
  } else if (scenario === 'memory-ask') {
    await store.openSession('s-format')
    void store.send('记住：表格里的金额右对齐，保留两位小数。')
    await until(() => store.current()?.state.view.approval?.request.tool === 'memory')
  } else if (scenario === 'approval') {
    await store.openSession('s-discount')
    void store.send('测试挂了。找到 bug 并修复，然后重跑测试确认。')
    await approve()
    await until(() => store.current()?.state.view.approval?.request.kind === 'write')
  } else if (scenario === 'fetch') {
    await store.openSession('s-discount')
    void store.send('查一下 Python 文档里 os.walk 的 followlinks 参数。')
    await until(() => store.current()?.state.view.approval?.request.kind === 'fetch')
  } else if (scenario === 'new') {
    await store.openSession('s-discount')
    store.goHome()
    store.set({ popover: 'mode' })
  } else if (scenario === 'finished') {
    await store.openSession('s-format')
    const turn = store.send(
      '给 format.js 加一个 percent()。先让子 agent 查一下 money() 在哪些地方被调用。',
    )
    await approve()
    await until(() => store.current()?.state.view.approval === undefined)
    await approve()
    await turn
    store.set({ paneTab: 'snapshots' })
  } else if (scenario === 'native-off' || scenario === 'native-notice') {
    await store.openSession('s-format')
    store.set({ settingsOpen: true })
    await until(() => store.state.native !== undefined)
    if (scenario === 'native-notice') await store.chooseEngine('native')
  } else if (scenario === 'native-on') {
    await store.openSession('s-format')
    store.set({ settingsOpen: true })
    await until(() => store.state.native !== undefined)
  } else if (scenario === 'native-failed') {
    await store.openSession('s-format')
  } else if (scenario === 'plan') {
    await store.openSession('s-plan')
  } else if (scenario === 'live') {
    await store.openSession('s-format')
  }
}

if (store) window.preview = { store, control, ready: stage(store) }
