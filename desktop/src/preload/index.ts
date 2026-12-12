import { contextBridge, ipcRenderer } from 'electron'
import type { ConnectionMessage, DesktopApi } from '../shared/api.ts'
import { CALL_CHANNEL, MESSAGE_CHANNEL } from '../main/channels.ts'
import type { ApiMethod, CallOutcome } from '../main/channels.ts'

async function call(method: ApiMethod, ...args: unknown[]): Promise<never> {
  const outcome = (await ipcRenderer.invoke(CALL_CHANNEL, method, args)) as CallOutcome
  if (!outcome.ok) throw new Error(outcome.message)
  return outcome.value as never
}

const listeners = new Set<(message: ConnectionMessage) => void>()

ipcRenderer.on(MESSAGE_CHANNEL, (_event, message: ConnectionMessage) => {
  for (const listener of [...listeners]) {
    try {
      listener(message)
    } catch (error) {
      console.error(error)
    }
  }
})

const api: DesktopApi = {
  environment: () => call('environment'),
  getSettings: () => call('getSettings'),
  setSettings: (patch) => call('setSettings', patch),
  setApiKey: (key, api) => call('setApiKey', key, api),
  nativeSandbox: () => call('nativeSandbox'),
  acknowledgeNativeSandbox: () => call('acknowledgeNativeSandbox'),
  revokeNativeSandbox: () => call('revokeNativeSandbox'),
  getPricing: () => call('getPricing'),
  setPricing: (pricing, home) => call('setPricing', pricing, home),
  listProjects: () => call('listProjects'),
  addProject: () => call('addProject'),
  removeProject: (projectId) => call('removeProject', projectId),
  listSessions: (projectId) => call('listSessions', projectId),
  memory: (projectId, method, params) => call('memory', projectId, method, params),
  connect: (input) => call('connect', input),
  request: (connectionId, method, params) => call('request', connectionId, method, params),
  answer: (connectionId, requestId, result) => call('answer', connectionId, requestId, result),
  answerQuestion: (connectionId, requestId, result) =>
    call('answerQuestion', connectionId, requestId, result),
  disconnect: (connectionId) => call('disconnect', connectionId),
  onMessage: (listener) => {
    // Each subscription gets its own identity so subscribing the same function twice works.
    const entry = (message: ConnectionMessage): void => listener(message)
    listeners.add(entry)
    return () => {
      listeners.delete(entry)
    }
  },
  windowControl: (action) => call('windowControl', action),
}

contextBridge.exposeInMainWorld('wanli', api)
