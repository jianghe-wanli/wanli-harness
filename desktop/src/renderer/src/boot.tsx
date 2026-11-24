import '@fontsource-variable/inter'
import '@fontsource/noto-sans-sc/chinese-simplified-400.css'
import '@fontsource/noto-sans-sc/chinese-simplified-500.css'
import '@fontsource/noto-sans-sc/chinese-simplified-600.css'
import '@fontsource/jetbrains-mono/latin-400.css'
import '@fontsource/jetbrains-mono/latin-500.css'
import './styles/app.css'
import { createRoot } from 'react-dom/client'
import type { DesktopApi } from '../../shared/api.ts'
import { Store } from './app/store.ts'
import { App } from './ui/App.tsx'
import { StoreContext } from './ui/context.tsx'

/** Mounts the interface on `api`. Without one there is nothing safe to show but the reason. */
export function start(api: DesktopApi | undefined, clock?: () => number): Store | undefined {
  const root = document.getElementById('root')
  if (!root) return undefined
  if (!api) {
    root.textContent = 'Wanli 无法启动：缺少与主进程的连接（window.wanli）。'
    return undefined
  }
  const store = new Store(api, clock)
  createRoot(root).render(
    <StoreContext.Provider value={store}>
      <App />
    </StoreContext.Provider>,
  )
  void store.init()
  return store
}
