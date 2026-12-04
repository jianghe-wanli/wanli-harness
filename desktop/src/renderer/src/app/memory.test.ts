import { expect, test } from 'vitest'
import { createFake } from '../preview/fake.ts'
import { MEMORY, PROJECTS, scriptFor, seed } from '../preview/scenarios.ts'
import { memoryAsk } from '../state/memory.ts'
import { Store } from './store.ts'

const T0 = Date.parse('2026-11-23T04:51:00Z')

async function start(options: { memoryFailure?: string } = {}) {
  const now = (): number => T0
  const fake = createFake({
    now,
    projects: PROJECTS,
    sessions: seed('memory', T0),
    script: scriptFor,
    memory: MEMORY,
    pace: 0,
    ...options,
  })
  const store = new Store(fake.api, now)
  await store.init()
  return { store, ...fake }
}

async function until(test: () => boolean): Promise<void> {
  for (let i = 0; i < 2000 && !test(); i++) await new Promise((r) => setTimeout(r, 0))
  if (!test()) throw new Error('condition never became true')
}

const panel = (store: Store) => {
  const memory = store.state.memory
  if (!memory) throw new Error('the memory panel is closed')
  return memory
}
const memoryCalls = (calls: { method: string }[]): string[] =>
  calls.map((c) => c.method).filter((m) => m.startsWith('memory/'))

test('opens on both scopes of the project, kept apart, with the user index shown', async () => {
  const { store } = await start()
  await store.openMemory('p-cart')
  const shown = panel(store)
  expect(shown.scopes?.map((s) => [s.scope, s.index, s.topics.map((t) => t.slug)])).toEqual([
    ['user', true, []],
    ['project', true, ['discount-rules', 'release']],
  ])
  expect(shown.selected).toEqual({ scope: 'user' })
  expect(shown.file?.content).toContain('回答用中文')

  await store.selectMemory({ scope: 'project', topic: 'release' })
  expect(panel(store).file?.content).toContain('npm version patch')

  // Another project has the same user memory and its own, empty, project memory.
  expect(store.closeMemory()).toBe(true)
  await store.openMemory('p-notes')
  expect(panel(store).scopes?.map((s) => s.index)).toEqual([true, false])
  await store.selectMemory({ scope: 'project' })
  expect(panel(store).file).toEqual({ content: null, revision: null })
})

test('saves an edit as the whole file, based on the revision it was loaded with', async () => {
  const { store, control } = await start()
  await store.openMemory('p-cart')
  await store.selectMemory({ scope: 'project' })
  const loaded = panel(store).file
  store.setMemoryDraft(`${loaded?.content}- 新的一条\n`)
  expect(store.memoryDirty()).toBe(true)
  await store.saveMemory()

  expect(control.calls.find((c) => c.method === 'memory/write')?.params).toEqual({
    projectId: 'p-cart',
    scope: 'project',
    content: `${loaded?.content}- 新的一条\n`,
    ifRevision: loaded?.revision,
  })
  expect(control.memoryFile({ scope: 'project', projectId: 'p-cart' })).toContain('新的一条')
  expect(store.memoryDirty()).toBe(false)
  expect(panel(store).file?.revision).not.toBe(loaded?.revision)
  expect(panel(store).scopes?.[1]?.indexLines).toBe(5)
  expect(control.memoryFile({ scope: 'user' })).toBe(`${MEMORY[0]?.content}\n`)
})

test('creates a topic only when it is saved, and refuses a bad name', async () => {
  const { store, control } = await start()
  await store.openMemory('p-cart')
  expect(store.newMemoryTopic('user', '../config')).toBe(false)
  expect(store.newMemoryTopic('user', 'Style Guide')).toBe(false)
  expect(panel(store).selected).toEqual({ scope: 'user' })

  expect(store.newMemoryTopic('user', 'style')).toBe(true)
  expect(control.memoryFile({ scope: 'user', topic: 'style' })).toBeUndefined()
  store.setMemoryDraft('# 风格\n\n- 少用缩写\n')
  await store.saveMemory()
  expect(control.memoryFile({ scope: 'user', topic: 'style' })).toBe('# 风格\n\n- 少用缩写\n')
  expect(panel(store).scopes?.[0]?.topics.map((t) => t.slug)).toEqual(['style'])
  expect(control.calls.find((c) => c.method === 'memory/write')?.params).toMatchObject({
    ifRevision: null,
  })
})

test('deletes only on the second press, then shows what is left', async () => {
  const { store, control } = await start()
  await store.openMemory('p-cart')
  await store.selectMemory({ scope: 'project', topic: 'release' })
  await store.deleteMemory()
  expect(panel(store).confirmDelete).toBe(true)
  expect(memoryCalls(control.calls)).not.toContain('memory/delete')
  store.discardDeleteConfirm()
  await store.deleteMemory()
  expect(memoryCalls(control.calls)).not.toContain('memory/delete')

  await store.deleteMemory()
  expect(control.memoryFile({ scope: 'project', projectId: 'p-cart', topic: 'release' })).toBe(
    undefined,
  )
  expect(panel(store).scopes?.[1]?.topics.map((t) => t.slug)).toEqual(['discount-rules'])
  expect(panel(store).selected).toEqual({ scope: 'project' })

  await store.deleteMemory()
  await store.deleteMemory()
  expect(panel(store).file).toEqual({ content: null, revision: null })
  expect(panel(store).scopes?.[1]?.index).toBe(false)
  // A file that does not exist has nothing to delete.
  const before = control.calls.length
  await store.deleteMemory()
  await store.deleteMemory()
  expect(control.calls.length).toBe(before)
})

test('shows the kernel refusal and keeps the text that was typed', async () => {
  const { store, control } = await start()
  await store.openMemory('p-cart')
  const original = control.memoryFile({ scope: 'user' })
  const secret = '- key: sk-abcdefghijklmnopqrstuvwxyz\n'
  store.setMemoryDraft(secret)
  await store.saveMemory()
  expect(panel(store).fileError).toContain('secrets must not be stored')
  expect(panel(store).draft).toBe(secret)
  expect(control.memoryFile({ scope: 'user' })).toBe(original)

  store.setMemoryDraft(Array.from({ length: 61 }, (_, i) => `- ${i}`).join('\n'))
  await store.saveMemory()
  expect(panel(store).fileError).toContain('the limit is 60')
  expect(control.memoryFile({ scope: 'user' })).toBe(original)

  store.discardMemoryDraft()
  expect(panel(store).fileError).toBeUndefined()
  expect(store.memoryDirty()).toBe(false)
})

test('does not overwrite a file that changed while it was being edited', async () => {
  const { store, control } = await start()
  await store.openMemory('p-cart')
  store.setMemoryDraft('- mine\n')
  control.writeMemory({ scope: 'user', content: '- written by the model\n' })
  await store.saveMemory()
  expect(panel(store).fileError).toContain('没有保存')
  expect(panel(store).draft).toBe('- mine\n')
  expect(control.memoryFile({ scope: 'user' })).toBe('- written by the model\n')

  await store.selectMemory({ scope: 'project' })
  expect(panel(store).selected).toEqual({ scope: 'user' })
  store.discardMemoryDraft()
  await store.selectMemory({ scope: 'user' })
  expect(panel(store).file?.content).toBe('- written by the model\n')
})

test('unsaved edits keep the panel open and the file selected', async () => {
  const { store } = await start()
  await store.openMemory('p-cart')
  store.setMemoryDraft('- changed\n')
  expect(store.closeMemory()).toBe(false)
  await store.openMemory()
  await store.openMemory('p-notes')
  expect(panel(store).projectId).toBe('p-cart')
  await store.selectMemory({ scope: 'project' })
  expect(store.newMemoryTopic('user', 'other')).toBe(false)
  expect(panel(store).selected).toEqual({ scope: 'user' })
  expect(panel(store).draft).toBe('- changed\n')
  store.discardMemoryDraft()
  expect(store.closeMemory()).toBe(true)
  expect(store.state.memory).toBeUndefined()
})

test('an answer that arrives after another file was picked is dropped', async () => {
  const { store } = await start()
  await store.openMemory('p-cart')
  const slow = store.selectMemory({ scope: 'project', topic: 'release' })
  const fast = store.selectMemory({ scope: 'project', topic: 'discount-rules' })
  await Promise.all([slow, fast])
  expect(panel(store).selected).toEqual({ scope: 'project', topic: 'discount-rules' })
  expect(panel(store).file?.content).toContain('折扣规则')
  expect(panel(store).busy).toBeUndefined()
})

test('says why when the kernel cannot answer, and can be closed', async () => {
  const { store } = await start({ memoryFailure: '内核的版本太旧，不支持这个功能，请更新 Wanli。' })
  await store.openMemory('p-cart')
  expect(panel(store).error).toContain('请更新 Wanli')
  expect(panel(store).scopes).toBeUndefined()
  expect(panel(store).loading).toBe(false)
  expect(store.closeMemory()).toBe(true)
})

test('the panel sends nothing to an open session and changes nothing it shows', async () => {
  const { store, control } = await start()
  await store.openSession('s-format')
  const before = JSON.stringify(store.current()?.state.view.turns)
  await store.openMemory()
  expect(panel(store).projectId).toBe('p-cart')
  store.setMemoryDraft('- changed from the panel\n')
  await store.saveMemory()
  expect(JSON.stringify(store.current()?.state.view.turns)).toBe(before)
  expect(
    control.calls.filter((c) => !c.method.startsWith('memory/') && c.method !== 'connect'),
  ).toEqual([])
})

test('a memory write of the model stops at an approval that names user memory', async () => {
  const { store, control } = await start()
  await store.openSession('s-format')
  const turn = store.send('记住：表格里的金额右对齐，保留两位小数。')
  await until(() => store.current()?.state.view.approval !== undefined)
  const ask = store.current()?.state.view.approval
  if (!ask) throw new Error('no approval')
  expect(memoryAsk(ask.request, ask.verdict)).toEqual({ scope: 'user', file: 'MEMORY.md' })
  expect(store.current()?.state.view.files[0]).toMatchObject({ pending: true, added: 1 })
  expect(control.memoryFile({ scope: 'user' })).toBe(`${MEMORY[0]?.content}\n`)
  await store.answer(ask.requestId, { decision: 'deny' })
  await turn
})
