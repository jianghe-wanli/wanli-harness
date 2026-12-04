import { createContext, useContext, useSyncExternalStore } from 'react'
import type { AppState, Store } from '../app/store.ts'

export const StoreContext = createContext<Store | undefined>(undefined)

export function useStore(): Store {
  const store = useContext(StoreContext)
  if (!store) throw new Error('StoreContext is missing')
  return store
}

export function useApp(): AppState {
  const store = useStore()
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}

export const MODE_TEXT = {
  plan: {
    icon: 'list',
    chip: '计划模式',
    name: '计划',
    about: '只读调查，先给出计划；你批准后回到原来的权限模式再动手。',
  },
  'read-only': {
    icon: 'eye',
    chip: '只读',
    name: '只读',
    about: '只能读文件和搜索；写入、命令和 MCP 调用一律拒绝。',
  },
  default: {
    icon: 'shield',
    chip: '默认权限',
    name: '默认',
    about: '写文件、执行命令、调用 MCP 之前，逐次请你批准。',
  },
  'accept-edits': {
    icon: 'pencil',
    chip: '自动接受编辑',
    name: '自动接受编辑',
    about: '项目内的文件编辑直接放行，命令和 MCP 仍然询问。',
  },
  yolo: {
    icon: 'zap',
    chip: '全部放行',
    name: '全部放行',
    about: '不再询问，只有写项目之外的文件时仍然询问。命令仍在沙箱里执行。',
  },
} as const
