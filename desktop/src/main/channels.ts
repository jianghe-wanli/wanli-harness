/** IPC channel names shared by the main process and the preload script. */
export const CALL_CHANNEL = 'wanli:call'
export const MESSAGE_CHANNEL = 'wanli:message'

/** What `CALL_CHANNEL` resolves with: errors travel as data so their message arrives unchanged. */
export type CallOutcome = { ok: true; value: unknown } | { ok: false; message: string }

export const API_METHODS = [
  'environment',
  'getSettings',
  'setSettings',
  'setApiKey',
  'nativeSandbox',
  'acknowledgeNativeSandbox',
  'revokeNativeSandbox',
  'getPricing',
  'setPricing',
  'listProjects',
  'addProject',
  'removeProject',
  'listSessions',
  'memory',
  'connect',
  'request',
  'answer',
  'answerQuestion',
  'disconnect',
  'windowControl',
] as const

export type ApiMethod = (typeof API_METHODS)[number]
