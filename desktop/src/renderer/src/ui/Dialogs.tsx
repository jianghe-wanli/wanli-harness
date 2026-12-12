import { useEffect, useRef, useState } from 'react'
import type { ProviderApiChoice, Settings } from '../../../shared/api.ts'
import { MODES, type RewindConfirm, type UndoConfirm } from '../app/store.ts'
import { formatAge, formatClock } from '../state/format.ts'
import {
  EMPTY_PRICES,
  PRICE_LABEL,
  priceProblem,
  pricePlaceholder,
  pricingForm,
  readPricingForm,
  type PriceFields,
  type PricingForm,
} from '../state/pricing.ts'
import { PRICE_KEYS } from '../../../shared/pricing.ts'
import { MODE_TEXT, useApp, useStore } from './context.tsx'
import { Icon } from './icons.tsx'

/** What stands in for the app while it cannot work: starting, failed to start, or no usable environment. */
export function Guide() {
  const store = useStore()
  const app = useApp()
  if (app.boot === 'loading') {
    return (
      <div className="guide">
        <div className="working">
          <i className="spin" />
          正在检查运行环境…
        </div>
      </div>
    )
  }
  const env = app.env
  const failed = app.boot === 'failed' || !env
  const native = app.settings?.sandboxEngine === 'native'
  return (
    <div className="guide">
      <Icon name="alert" />
      <h2>{failed ? 'Wanli 没能启动' : '这台电脑还不能运行 Wanli'}</h2>
      <p>{failed ? (app.bootError ?? '未知错误') : env.ok ? '' : env.reason}</p>
      {!failed && !env.ok && env.fix && (
        <div className="code fix">
          <div className="code-h">
            修复方法
            <button
              type="button"
              aria-label="复制"
              title="复制"
              onClick={() => void store.copy(env.fix ?? '')}
            >
              <Icon name="copy" size="s" />
            </button>
          </div>
          <pre>{env.fix}</pre>
        </div>
      )}
      {!failed && !env.ok && env.platform === 'win32' && native && (
        <p style={{ fontSize: 12.5 }}>
          沙箱引擎选的是原生 MXC。它不能用的时候 Wanli 不会运行任何命令；可以改回 WSL 2。
        </p>
      )}
      {!failed && !env.ok && env.platform === 'win32' && !native && (
        <p style={{ fontSize: 12.5 }}>Wanli 在 WSL 里运行命令和沙箱。装好之后回到这里重新检查。</p>
      )}
      <div className="acts">
        <button type="button" className="btn" onClick={() => store.set({ settingsOpen: true })}>
          设置
        </button>
        {!failed && !env.ok && native && (
          <button
            type="button"
            className="btn"
            disabled={app.nativeBusy}
            onClick={() => void store.chooseEngine('wsl2')}
          >
            改回 WSL 2
          </button>
        )}
        <button type="button" className="btn p" onClick={() => void store.recheckEnvironment()}>
          重新检查
        </button>
      </div>
    </div>
  )
}

/** Where requests go when the address is left empty; the harness fills in the same hosts. */
const API_CHOICES: readonly { value: ProviderApiChoice; name: string; host: string }[] = [
  { value: '', name: '跟随配置文件', host: '' },
  { value: 'openai', name: 'OpenAI 兼容', host: 'https://api.deepseek.com' },
  { value: 'anthropic', name: 'Anthropic', host: 'https://api.anthropic.com' },
  { value: 'gemini', name: 'Gemini', host: 'https://generativelanguage.googleapis.com/v1beta' },
]

export function SettingsDialog() {
  const store = useStore()
  const app = useApp()
  const settings = app.settings
  const [api, setApi] = useState<ProviderApiChoice>(settings?.provider.api ?? '')
  const [baseUrl, setBaseUrl] = useState(settings?.provider.baseUrl ?? '')
  const [model, setModel] = useState(settings?.provider.model ?? '')
  const [theme, setTheme] = useState<Settings['theme']>(settings?.theme ?? 'system')
  const [mode, setMode] = useState(settings?.permissionMode ?? 'default')
  const [distro, setDistro] = useState(settings?.wslDistro ?? '')
  const [key, setKey] = useState('')
  const [removeKey, setRemoveKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const close = (): void => store.set({ settingsOpen: false })

  const windows = app.env?.platform === 'win32'
  useEffect(() => {
    if (windows) void store.loadNative()
  }, [store, windows])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        // The notice and the prices are on top and close first.
        if (store.state.nativeNotice || store.state.pricingOpen) return
        store.set({ settingsOpen: false })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  // Empty means the address in the harness configuration, as the main process reads it.
  const apiHost = API_CHOICES.find((c) => c.value === api)?.host ?? ''
  const hasKey = settings?.savedApiKeys.includes(api) === true
  const urlOk = baseUrl.trim() === '' || /^https?:\/\/\S+$/i.test(baseUrl.trim())
  const urlPlain = /^http:\/\/(?!(localhost|127\.0\.0\.1|\[::1\])([:/]|$))/i.test(baseUrl.trim())
  const save = async (): Promise<void> => {
    if (!urlOk || saving) return
    setSaving(true)
    const ok = await store.saveSettings(
      {
        theme,
        permissionMode: mode,
        provider: { api, baseUrl: baseUrl.trim(), model: model.trim() },
        ...(app.env?.platform === 'win32' ? { wslDistro: distro.trim() || undefined } : {}),
      },
      removeKey ? '' : key ? key : undefined,
    )
    setSaving(false)
    // The key is dropped from this page's memory as soon as it was handed over.
    setKey('')
    if (ok) {
      store.toast('设置已保存，新开的连接会使用它')
      close()
    }
  }

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg" role="dialog" aria-modal="true" aria-label="设置">
        <div className="dlg-h">
          设置
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <div className="set-sec">
            <div className="set-sec-t">模型与连接</div>
            <label className="fld">
              <span>接口类型</span>
              <select
                value={api}
                onChange={(e) => {
                  setApi(API_CHOICES.find((c) => c.value === e.target.value)?.value ?? '')
                  // What was typed or marked for removal was meant for the other API's key.
                  setKey('')
                  setRemoveKey(false)
                }}
              >
                {API_CHOICES.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.name}
                  </option>
                ))}
              </select>
              <small>
                {api === ''
                  ? '使用 ~/.wanli/config.yaml 里的 provider.api，没有配置时是 OpenAI 兼容接口。'
                  : baseUrl.trim() === ''
                    ? `接口地址留空时，请求和密钥会发往配置文件里的地址；配置文件也没有写时发往 ${apiHost}。`
                    : '请求和密钥会发往下面填写的接口地址。'}
              </small>
            </label>
            <label className="fld">
              <span>接口地址</span>
              <input
                type="url"
                value={baseUrl}
                spellCheck={false}
                placeholder={apiHost || 'https://…/v1'}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
              {!urlOk && (
                <small style={{ color: 'var(--red)' }}>
                  需要以 http:// 或 https:// 开头的地址。
                </small>
              )}
              {urlPlain && (
                <small style={{ color: 'var(--amber)' }}>
                  这个地址不加密，密钥和对话内容会以明文在网络上传输。
                </small>
              )}
            </label>
            <label className="fld">
              <span>模型</span>
              <input
                type="text"
                value={model}
                spellCheck={false}
                onChange={(e) => setModel(e.target.value)}
              />
            </label>
            <label className="fld">
              <span>密钥</span>
              <div className="hrow">
                <input
                  type="password"
                  value={key}
                  autoComplete="off"
                  disabled={removeKey}
                  placeholder={hasKey ? '已保存；输入新密钥会替换它' : '这种接口类型还没有保存密钥'}
                  onChange={(e) => setKey(e.target.value)}
                />
                {hasKey && (
                  <button
                    type="button"
                    className={removeKey ? 'btn danger' : 'btn'}
                    onClick={() => setRemoveKey(!removeKey)}
                  >
                    {removeKey ? '保存时删除' : '删除'}
                  </button>
                )}
              </div>
              <small>
                每种接口类型各存一个密钥，切换接口类型不用重新填写，也不会把一种接口的密钥发给另一种。密钥由系统加密保存，只交给主进程；界面读不到已保存的密钥。
              </small>
            </label>
          </div>
          <div className="set-sec">
            <div className="set-sec-t">外观主题</div>
            <div className="theme-cards" role="radiogroup" aria-label="主题">
              {(['system', 'light', 'dark'] as const).map((t, index, all) => (
                <button
                  type="button"
                  key={t}
                  role="radio"
                  aria-checked={theme === t}
                  tabIndex={theme === t ? 0 : -1}
                  className={theme === t ? `theme-card t-${t} on` : `theme-card t-${t}`}
                  onClick={() => setTheme(t)}
                  onKeyDown={(e) => {
                    const step =
                      e.key === 'ArrowRight' || e.key === 'ArrowDown'
                        ? 1
                        : e.key === 'ArrowLeft' || e.key === 'ArrowUp'
                          ? -1
                          : 0
                    if (step === 0) return
                    e.preventDefault()
                    const nextIndex = (index + step + all.length) % all.length
                    const nextTheme = all[nextIndex]
                    if (nextTheme === undefined) return
                    setTheme(nextTheme)
                    const buttons =
                      e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                        '[role="radio"]',
                      )
                    buttons?.[nextIndex]?.focus()
                  }}
                >
                  <span className="theme-prev" aria-hidden="true">
                    <i className="tp-s" />
                    <i className="tp-m">
                      <b />
                      <b />
                    </i>
                  </span>
                  <span className="theme-lbl">
                    <Icon
                      name={t === 'system' ? 'monitor' : t === 'light' ? 'sun' : 'moon'}
                      size="s"
                    />
                    {t === 'system' ? '跟随系统' : t === 'light' ? '浅色' : '深色'}
                    {theme === t && <Icon name="check" size="xs" className="theme-ck" />}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="set-sec">
            <div className="set-sec-t">权限与运行环境</div>
            <label className="fld">
              <span>新会话的权限模式</span>
              <select
                value={mode}
                onChange={(e) => setMode(MODES.find((m) => m === e.target.value) ?? 'default')}
              >
                {MODES.map((m) => (
                  <option key={m} value={m}>
                    {MODE_TEXT[m].name}
                  </option>
                ))}
              </select>
              <small>{MODE_TEXT[mode].about}</small>
            </label>
            <div className="fld">
              <span>模型单价</span>
              <button type="button" className="btn" onClick={() => void store.openPricing()}>
                查看和修改单价…
              </button>
              <small>
                用量里的费用按这些单价计算。单价保存在内核的用户配置里，项目里的配置改不了它。
              </small>
            </div>
            {windows && <EngineField />}
            {windows && (
              <label className="fld">
                <span>WSL 发行版</span>
                <input
                  type="text"
                  value={distro}
                  spellCheck={false}
                  placeholder="默认发行版"
                  onChange={(e) => setDistro(e.target.value)}
                />
              </label>
            )}
          </div>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={!urlOk || saving}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

const ENGINE_NAME = { wsl2: 'WSL 2', native: '原生 MXC' } as const

/** The engine choice of Windows. It applies at once, apart from the rest of the dialog. */
function EngineField() {
  const store = useStore()
  const app = useApp()
  const engine = app.settings?.sandboxEngine ?? 'wsl2'
  const native = app.native
  const since =
    native?.acknowledgedAt !== undefined ? `（${formatDate(native.acknowledgedAt)}）` : ''
  return (
    <div className="fld">
      <span>沙箱引擎</span>
      <div className="seg" role="radiogroup" aria-label="沙箱引擎">
        {(['wsl2', 'native'] as const).map((e) => (
          <button
            type="button"
            key={e}
            role="radio"
            aria-checked={engine === e}
            className={engine === e ? 'on' : ''}
            disabled={app.nativeBusy || (e === 'native' && native?.available === false)}
            onClick={() => void store.chooseEngine(e)}
          >
            {ENGINE_NAME[e]}
            {e === 'wsl2' ? '（默认）' : ''}
          </button>
        ))}
      </div>
      <small>
        {engine === 'native'
          ? '命令在 Windows 上的 Microsoft MXC 进程容器里运行，不经过 WSL。启动检查没通过时命令会被拒绝，不会不受限制地运行。'
          : '命令在 WSL 2 里的 bubblewrap 沙箱中运行。原生 MXC 不需要 WSL，但隔离比它弱，开启前会先显示告知。'}
      </small>
      {native === undefined ? (
        <small>正在读取原生沙箱的状态…</small>
      ) : !native.available ? (
        <small style={{ color: 'var(--amber)' }}>原生 MXC 不可用：{native.unavailable}</small>
      ) : (
        <div className="ackline">
          <Icon name={native.acknowledged ? 'check' : 'info'} size="s" />
          <span>
            {native.acknowledged
              ? engine === 'native'
                ? `原生模式的告知已确认${since}。`
                : `原生模式现在是关闭的。告知的确认${since}仍然保留，再次开启不会再询问。`
              : '原生模式的告知还没有确认，选择原生 MXC 时会先显示。'}
          </span>
          <button type="button" className="lnk" onClick={() => store.set({ nativeNotice: true })}>
            查看告知
          </button>
          {native.acknowledged && (
            <button
              type="button"
              className="lnk"
              disabled={app.nativeBusy}
              title={engine === 'native' ? '撤回后沙箱引擎改回 WSL 2' : undefined}
              onClick={() => void store.revokeNative()}
            >
              撤回确认
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function PriceInputs(props: {
  label: string
  value: PriceFields
  onChange(next: PriceFields): void
}) {
  return (
    <>
      {PRICE_KEYS.map((key) => (
        <input
          key={key}
          type="text"
          inputMode="decimal"
          spellCheck={false}
          placeholder={pricePlaceholder(key)}
          className={priceProblem(props.value[key]) === undefined ? '' : 'bad'}
          aria-label={`${props.label}：${PRICE_LABEL[key]}`}
          value={props.value[key]}
          onChange={(e) => props.onChange({ ...props.value, [key]: e.target.value })}
        />
      ))}
    </>
  )
}

/** The prices of the kernel's user configuration: one default list and any number of models. */
export function PricingDialog() {
  const store = useStore()
  const app = useApp()
  const loaded = app.pricing
  const [form, setForm] = useState<PricingForm | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const close = (): void => store.set({ pricingOpen: undefined, pricing: undefined })

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        store.set({ pricingOpen: undefined, pricing: undefined })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  // What was read fills the form once; typing is not replaced by a later read.
  const ready = loaded !== undefined && !('error' in loaded) ? loaded : undefined
  useEffect(() => {
    if (ready !== undefined) setForm((now) => now ?? pricingForm(ready.pricing))
  }, [ready])

  const read = form === undefined ? undefined : readPricingForm(form)
  const problem = read !== undefined && 'problem' in read ? read.problem : undefined
  const current = store.current()?.state.info.provider.model || app.settings?.provider.model || ''
  const canAddCurrent =
    form !== undefined && current !== '' && !form.models.some((row) => row.name.trim() === current)
  const addModel = (name: string): void => {
    if (form) setForm({ ...form, models: [...form.models, { name, ...EMPTY_PRICES }] })
  }
  const save = async (): Promise<void> => {
    if (read === undefined || 'problem' in read || saving) return
    setSaving(true)
    const ok = await store.savePricing(read.pricing)
    setSaving(false)
    if (ok) {
      store.toast('单价已保存，费用已按新单价重新计算')
      close()
    }
  }

  return (
    <div className="veil top" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="dlg prices" role="dialog" aria-modal="true" aria-label="模型单价">
        <div className="dlg-h">
          模型单价
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          {loaded === undefined ? (
            <p className="dlg-note">正在读取单价…</p>
          ) : 'error' in loaded ? (
            <p className="dlg-note" style={{ color: 'var(--red)' }} role="alert">
              {loaded.error}
            </p>
          ) : form === undefined ? null : (
            <>
              <label className="fld">
                <span>货币</span>
                <input
                  type="text"
                  value={form.currency}
                  spellCheck={false}
                  placeholder="USD"
                  style={{ width: 120 }}
                  onChange={(e) => setForm({ ...form, currency: e.target.value })}
                />
                <small>只是金额旁边的标记，例如 USD 或 CNY；所有单价用同一种货币。</small>
              </label>
              <div className="fld">
                <span>单价（每百万 token）</span>
                <div className="prices-grid">
                  <i />
                  {PRICE_KEYS.map((key) => (
                    <i key={key}>{PRICE_LABEL[key]}</i>
                  ))}
                  <i />
                  <b>默认</b>
                  <PriceInputs
                    label="默认"
                    value={form.defaults}
                    onChange={(defaults) => setForm({ ...form, defaults })}
                  />
                  <i />
                  {form.models.map((row, index) => {
                    const change = (next: Partial<PricingForm['models'][number]>): void =>
                      setForm({
                        ...form,
                        models: form.models.map((m, i) => (i === index ? { ...m, ...next } : m)),
                      })
                    return (
                      // The index is the identity: a name is being typed and may repeat meanwhile.
                      <div className="prices-row" key={index}>
                        <input
                          type="text"
                          value={row.name}
                          spellCheck={false}
                          placeholder="模型名"
                          aria-label="模型名"
                          onChange={(e) => change({ name: e.target.value })}
                        />
                        <PriceInputs
                          label={row.name || '模型'}
                          value={row}
                          onChange={(next) => change(next)}
                        />
                        <button
                          type="button"
                          className="ib"
                          aria-label={`删除 ${row.name || '这一行'}`}
                          onClick={() =>
                            setForm({ ...form, models: form.models.filter((_, i) => i !== index) })
                          }
                        >
                          <Icon name="x" />
                        </button>
                      </div>
                    )
                  })}
                </div>
                <div className="hrow" style={{ marginTop: 8 }}>
                  <button type="button" className="btn" onClick={() => addModel('')}>
                    添加模型
                  </button>
                  {canAddCurrent && (
                    <button type="button" className="btn" onClick={() => addModel(current)}>
                      添加 {current}
                    </button>
                  )}
                </div>
                <small>
                  有自己一行的模型按那一行计价，其余模型按“默认”计价；留空等于 0，全部为 0
                  时不显示费用。没有“缓存命中”价格的服务填和输入一样的价格。“写入缓存的输入”目前只有
                  Anthropic 接口会报告：留空表示价格未知，暂按输入单价计算并把费用标为约数；填 0
                  表示免费。
                </small>
                {problem !== undefined && (
                  <small style={{ color: 'var(--red)' }} role="alert">
                    {problem}
                  </small>
                )}
              </div>
              <p className="dlg-note">
                保存在
                {ready?.engine === 'native'
                  ? ' Windows '
                  : ready?.engine === 'wsl2'
                    ? ' WSL 里'
                    : ''}
                的用户配置 <code>{ready?.file}</code> 的 pricing
                一节，由内核写入，文件的其余部分不变。 项目里的 .wanli/config.yaml 改不了单价。
                {ready?.engine !== undefined &&
                  'WSL 2 和原生 MXC 各有一份用户配置，这里改的是当前沙箱引擎的那一份。'}
              </p>
            </>
          )}
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={read === undefined || problem !== undefined || saving}
            onClick={() => void save()}
          >
            保存
          </button>
        </div>
      </div>
    </div>
  )
}

function formatDate(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('zh-CN')
}

const NOTICE_POINTS: { title: string; text: string }[] = [
  { title: '能截屏', text: '沙箱里的程序能截取你的屏幕。' },
  { title: '能清空剪贴板', text: '沙箱里的程序能清空剪贴板；在测试过的设置下不能读取或写入。' },
  { title: '能探测窗口', text: '沙箱里的程序能知道某个标题的窗口是否开着。' },
  {
    title: '诊断数据发给 Microsoft',
    text: '每运行一条命令，Microsoft MXC 都会发送它要求的诊断数据。Wanli 无法关闭。',
  },
]

/** The notice of the native sandbox. Accepting it is what turns native mode on. */
export function NativeNoticeDialog() {
  const store = useStore()
  const app = useApp()
  const native = app.native
  const close = (): void => store.set({ nativeNotice: undefined })
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        store.set({ nativeNotice: undefined })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])
  if (!native?.available) return null
  const reading = native.acknowledged
  return (
    <div className="veil top" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        className="dlg notice"
        role="alertdialog"
        aria-modal="true"
        aria-label="原生 Windows 沙箱告知"
      >
        <div className="dlg-h">
          {reading ? '原生 Windows 沙箱的告知' : '开启原生 Windows 沙箱之前'}
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <p className="dlg-lead">
            原生模式用 Microsoft MXC 进程容器代替 WSL 2。它的隔离比 WSL 2 弱：
          </p>
          <ul className="points">
            {NOTICE_POINTS.map((point) => (
              <li key={point.title}>
                <Icon name="alert" size="s" />
                <span>
                  <b>{point.title}</b>
                  {point.text}
                </span>
              </li>
            ))}
          </ul>
          <p className="dlg-note">
            文件、网络、环境变量、凭据和接口密钥仍然按下面的原文受限。以下是内核给出的告知全文，确认记录的就是这一份：
          </p>
          <pre className="notice-text" tabIndex={0}>
            {native.notice}
          </pre>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            {reading ? '关闭' : '不开启，继续用 WSL 2'}
          </button>
          {!reading && (
            <button
              type="button"
              className="btn p"
              disabled={app.nativeBusy}
              onClick={() => void store.acceptNativeNotice()}
            >
              我已了解，开启原生模式
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export function SearchDialog() {
  const store = useStore()
  const app = useApp()
  const [query, setQuery] = useState('')
  const [pick, setPick] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const needle = query.trim().toLowerCase()
  const results = app.projects
    .flatMap((project) => (app.sessions[project.id] ?? []).map((session) => ({ project, session })))
    .filter(
      ({ project, session }) =>
        session.title !== '' &&
        (needle === '' ||
          session.title.toLowerCase().includes(needle) ||
          project.name.toLowerCase().includes(needle)),
    )
    .slice(0, 50)
  const close = (): void => store.set({ searchOpen: false })
  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="find" role="dialog" aria-modal="true" aria-label="搜索会话">
        <div className="find-in">
          <Icon name="search" size="s" />
          <input
            ref={input}
            value={query}
            placeholder="搜索会话标题或项目…"
            onChange={(e) => {
              setQuery(e.target.value)
              setPick(0)
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') {
                e.stopPropagation()
                close()
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const n = Math.max(1, results.length)
                setPick((pick + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
              } else if (e.key === 'Enter') {
                e.stopPropagation()
                const hit = results[pick]
                if (hit) void store.openSession(hit.session.meta.id)
              }
            }}
          />
        </div>
        <div className="res">
          {results.length === 0 && <div className="pane-empty">没有匹配的会话</div>}
          {results.map(({ project, session }, i) => (
            <button
              type="button"
              key={session.meta.id}
              className={i === pick ? 'opt on' : 'opt'}
              onClick={() => void store.openSession(session.meta.id)}
            >
              <span className="t">{session.title}</span>
              <span className="m">
                {project.name} · {formatAge(session.updatedAt, app.now)}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

export function UndoConfirmDialog(props: { confirm: UndoConfirm }) {
  const store = useStore()
  const app = useApp()
  const { confirm } = props
  const dlg = useRef<HTMLDivElement>(null)
  const close = (): void => store.cancelUndo()
  const live = store.current()
  const unavailable =
    !live ||
    live.summary.meta.id !== confirm.sessionId ||
    live.state.running ||
    live.state.closed !== undefined ||
    app.busy !== undefined

  useEffect(() => {
    dlg.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        store.cancelUndo()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dlg}
        className="dlg confirm"
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="undo-confirm-title"
      >
        <div className="dlg-h">
          <span id="undo-confirm-title">确认恢复工作区文件</span>
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <p className="dlg-lead">
            会撤销最近 <b>{confirm.steps}</b> 个回合对文件做的改动；这之后别人对文件做的修改会保留。
          </p>
          <div className="dlg-card">
            <div className="dlg-card-t">
              <Icon name="history" size="s" />
              <span>回合 {confirm.turn} 之前</span>
              <span className="badge mute">回退 {confirm.steps} 个回合</span>
            </div>
            <div className="dlg-card-m" title={confirm.label}>
              {formatClock(confirm.ts)} · {confirm.label}
            </div>
          </div>
          <p className="dlg-note">
            恢复只还原工作区文件，不回退对话记录；恢复后会在对话里告知模型哪些文件被还原了。
            同一个文件之后又被改过时会合并；合并不了就不撤销，任何文件都不会被改动。撤销无法在界面中重做。
          </p>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={unavailable}
            onClick={() => void store.confirmUndo()}
          >
            确认恢复
          </button>
        </div>
      </div>
    </div>
  )
}

/** Same pattern as `UndoConfirmDialog`: nothing is sent until the person confirms one of the two ways back. */
export function RewindConfirmDialog(props: { confirm: RewindConfirm }) {
  const store = useStore()
  const app = useApp()
  const { confirm } = props
  const dlg = useRef<HTMLDivElement>(null)
  const [files, setFiles] = useState(confirm.restorable)
  const close = (): void => store.cancelRewind()
  const live = store.current()
  const unavailable =
    !live ||
    live.summary.meta.id !== confirm.sessionId ||
    live.state.running ||
    live.state.closed !== undefined ||
    app.busy !== undefined
  const snapshotsOff = live !== undefined && !live.state.info.checkpoints

  useEffect(() => {
    dlg.current?.focus({ preventScroll: true })
    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        store.cancelRewind()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [store])

  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div
        ref={dlg}
        className="dlg confirm"
        tabIndex={-1}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="rewind-confirm-title"
      >
        <div className="dlg-h">
          <span id="rewind-confirm-title">回到回合 {confirm.turn} 之前</span>
          <button type="button" className="ib" aria-label="关闭" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="dlg-b">
          <p className="dlg-lead">
            会新建一个会话，只带上回合 <b>{confirm.turn}</b> 之前的对话，并切换过去。
          </p>
          <div className="dlg-card">
            <div className="dlg-card-t">
              <Icon name="branch" size="s" />
              <span>回合 {confirm.turn} 之前</span>
              <span className="badge mute">不带上之后 {confirm.turns} 个回合</span>
            </div>
            <div className="dlg-card-m" title={confirm.user}>
              {formatClock(confirm.ts)} · {confirm.user}
            </div>
          </div>
          <div className="dlg-choices" role="radiogroup" aria-label="回到这里的方式">
            <label className={confirm.restorable ? 'dlg-choice' : 'dlg-choice off'}>
              <input
                type="radio"
                name="rewind-kind"
                checked={files}
                disabled={!confirm.restorable}
                onChange={() => setFiles(true)}
              />
              <span>
                <b>回退：恢复文件并回到这里</b>
                <small>
                  {confirm.restorable
                    ? `先撤销之后 ${confirm.turns} 个回合的文件改动，再从这里继续。之后别人改过的内容会保留；合并不了时停下，不新建会话。`
                    : snapshotsOff
                      ? '这个项目没有开启快照，文件无法恢复，只能分叉对话。'
                      : '这之后有回合没有留下快照，文件无法完整恢复，所以不提供；只能分叉对话。'}
                </small>
              </span>
            </label>
            <label className="dlg-choice">
              <input
                type="radio"
                name="rewind-kind"
                checked={!files}
                onChange={() => setFiles(false)}
              />
              <span>
                <b>分叉：只回到这里的对话</b>
                <small>工作区文件保持现在的样子，不做任何恢复。</small>
              </span>
            </label>
          </div>
          <p className="dlg-note">
            原会话的记录不会被截断或改写，仍在侧栏里，可以随时回去。这一回合的输入会填回输入框，方便修改后重发。
          </p>
        </div>
        <div className="dlg-f">
          <button type="button" className="btn g" onClick={close}>
            取消
          </button>
          <button
            type="button"
            className="btn p"
            disabled={unavailable}
            onClick={() => void store.confirmRewind(files)}
          >
            {files ? '确认回退' : '确认分叉'}
          </button>
        </div>
      </div>
    </div>
  )
}
