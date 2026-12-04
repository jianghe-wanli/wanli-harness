import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  BrowserWindow,
  app,
  dialog,
  ipcMain,
  nativeTheme,
  safeStorage,
  screen,
  session,
  shell,
} from 'electron'
import type { IpcMainInvokeEvent } from 'electron'
import type { ConnectionMessage } from '../shared/api.ts'
import { createApiHost } from './api-host.ts'
import { CALL_CHANNEL, MESSAGE_CHANNEL } from './channels.ts'
import type { CallOutcome } from './channels.ts'
import { ConnectionManager } from './connections.ts'
import { Launcher } from './launcher.ts'
import { nodeProcessRunner } from './process-runner.ts'
import { locateNativeRuntime, locateRuntime } from './runtime.ts'
import { SettingsStore } from './settings-store.ts'
import type { Cipher } from './settings-store.ts'
import {
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  WindowStateTracker,
  resolveWindowState,
} from './window-state.ts'

const outDir = dirname(import.meta.dirname)
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL
const pageUrl =
  devUrl !== undefined && devUrl !== ''
    ? new URL(devUrl).href
    : pathToFileURL(join(outDir, 'renderer', 'index.html')).href

let mainWindow: BrowserWindow | undefined
let connections: ConnectionManager | undefined

/** The application's own page: same origin on the dev server, the same file when built. */
function isAppPage(url: string): boolean {
  try {
    const target = new URL(url)
    const page = new URL(pageUrl)
    if (page.protocol === 'file:')
      return target.protocol === 'file:' && target.pathname === page.pathname
    return target.origin === page.origin
  } catch {
    return false
  }
}

const cipher: Cipher = {
  available: () =>
    safeStorage.isEncryptionAvailable() &&
    // Without a keyring Chromium falls back to a fixed password, which protects nothing.
    !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text'),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
}

function createWindow(store: SettingsStore): BrowserWindow {
  const initial = resolveWindowState(
    store.windowState(),
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  )
  const tracker = new WindowStateTracker(initial)
  const window = new BrowserWindow({
    width: initial.width,
    height: initial.height,
    ...(initial.x !== undefined && initial.y !== undefined ? { x: initial.x, y: initial.y } : {}),
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    frame: false,
    show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161616' : '#ffffff',
    webPreferences: {
      preload: join(outDir, 'preload', 'index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      devTools: !app.isPackaged,
    },
  })
  const captureNormalBounds = (): void => {
    tracker.recordNormalBounds({
      bounds: window.getBounds(),
      maximized: window.isMaximized(),
      minimized: window.isMinimized(),
      fullScreen: window.isFullScreen(),
    })
  }
  window.on('resize', captureNormalBounds)
  window.on('move', captureNormalBounds)
  window.on('maximize', () => tracker.setMaximized(true))
  window.on('unmaximize', () => {
    tracker.setMaximized(false)
    captureNormalBounds()
  })
  window.on('restore', () => {
    if (!window.isMinimized()) {
      tracker.setMaximized(window.isMaximized())
      captureNormalBounds()
    }
  })
  const contents = window.webContents
  contents.on('will-navigate', (event, url) => {
    if (!isAppPage(url)) event.preventDefault()
  })
  contents.on('will-redirect', (event, url) => {
    if (!isAppPage(url)) event.preventDefault()
  })
  contents.on('will-attach-webview', (event) => event.preventDefault())
  // A reloaded or crashed page no longer knows its connections; left running, their
  // processes would keep the sessions locked against the page that replaces it.
  const dropConnections = (): void => {
    void connections?.closeAll().catch(() => {})
  }
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) dropConnections()
  })
  contents.on('render-process-gone', dropConnections)
  contents.setWindowOpenHandler(({ url }) => {
    // Links open in the user's browser, never in a window of the application.
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  window.once('ready-to-show', () => {
    captureNormalBounds()
    if (initial.maximized) window.maximize()
    window.show()
  })
  window.on('close', () => {
    captureNormalBounds()
    try {
      store.setWindowState(tracker.state())
    } catch (error) {
      console.error(
        `failed to persist window state: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = undefined
  })
  void window.loadURL(pageUrl)
  return window
}

function fromAppPage(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame
  return (
    mainWindow !== undefined &&
    event.sender === mainWindow.webContents &&
    frame !== null &&
    frame === mainWindow.webContents.mainFrame &&
    isAppPage(frame.url)
  )
}

function start(): void {
  const store = new SettingsStore({
    file: join(app.getPath('userData'), 'settings.json'),
    cipher,
  })
  nativeTheme.themeSource = store.settings().theme

  const launcher = new Launcher({
    platform: process.platform,
    runner: nodeProcessRunner,
    runtime: () =>
      locateRuntime({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        repoRoot: dirname(app.getAppPath()),
      }),
    nativeRuntime: () =>
      locateNativeRuntime({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        repoRoot: dirname(app.getAppPath()),
      }),
  })
  const manager = new ConnectionManager({
    launcher,
    store,
    clientVersion: app.getVersion(),
    emit: (message: ConnectionMessage) => {
      const contents = mainWindow?.webContents
      if (contents !== undefined && !contents.isDestroyed()) contents.send(MESSAGE_CHANNEL, message)
    },
  })
  connections = manager

  const host = createApiHost({
    launcher,
    store,
    connections: manager,
    pickFolder: async () => {
      if (mainWindow === undefined) return undefined
      const picked = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'createDirectory'],
      })
      return picked.canceled ? undefined : picked.filePaths[0]
    },
    confirmNativeSandbox: async (notice) => {
      if (mainWindow === undefined) return false
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Wanli',
        message: '开启原生 Windows 沙箱？沙箱里的程序能截屏。',
        detail: notice,
        buttons: ['不开启', '我已了解，开启'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return answer.response === 1
    },
    windowControl: (action) => {
      const window = mainWindow
      if (window === undefined) return
      if (action === 'minimize') window.minimize()
      else if (action === 'close') window.close()
      else if (window.isMaximized()) window.unmaximize()
      else window.maximize()
    },
    settingsChanged: (settings) => {
      nativeTheme.themeSource = settings.theme
    },
    log: (text) => console.error(text),
  })

  ipcMain.handle(
    CALL_CHANNEL,
    async (event, method: unknown, args: unknown): Promise<CallOutcome> => {
      if (!fromAppPage(event)) return { ok: false, message: 'Refused.' }
      return host(method, args)
    },
  )

  // The interface needs no camera, location, notifications or other grants.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  )
  session.defaultSession.setPermissionCheckHandler(() => false)

  mainWindow = createWindow(store)
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow === undefined) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })
  app.on('web-contents-created', (_event, contents) => {
    // Covers any contents besides the main window, which sets its own stricter handlers.
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  })
  app.on('window-all-closed', () => app.quit())

  let cleaned = false
  app.on('before-quit', (event) => {
    if (cleaned || connections === undefined) return
    event.preventDefault()
    const manager = connections
    const deadline = new Promise<void>((resolve) => setTimeout(resolve, 8000))
    void Promise.race([manager.closeAll(), deadline])
      .catch(() => {})
      .then(() => {
        manager.killAll()
        cleaned = true
        app.quit()
      })
  })
  process.on('exit', () => connections?.killAll())

  // Model and tool output is rendered in the page; it never runs without Chromium's sandbox.
  if (app.commandLine.hasSwitch('no-sandbox') || app.commandLine.hasSwitch('disable-sandbox')) {
    process.stderr.write('Wanli does not run with the Chromium sandbox turned off.\n')
    app.exit(1)
  } else if (
    app.isPackaged &&
    ['remote-debugging-port', 'remote-debugging-pipe', 'inspect', 'inspect-brk'].some((name) =>
      app.commandLine.hasSwitch(name),
    )
  ) {
    // A debugger attached to the page can call everything the page can, approvals included.
    process.stderr.write('Wanli does not run with a debugging port open.\n')
    app.exit(1)
  } else {
    void app.whenReady().then(start)
  }
}
