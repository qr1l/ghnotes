import {
  createBlob,
  createCommit,
  createTree,
  getBranchHead,
  getCommit,
  getFileRaw,
  getTree,
  getTreeRecursive,
  GitHubApiError,
  updateRef,
  type GitHubTreeEntry
} from '../github/api'
import { db, type NoteRecord } from './db'
import { loadSettings, type Settings } from '../settings'
import { assetNameFromRecord } from './asset-ref'

// Синхронизация конспектов с GitHub.
// Правила из раздела «Правила синхронизации» документа этапа 2.
//
// Важная деталь: baseSha — это sha blob'а note.json (а не sha коммита ветки).
// Именно blob sha приходит из дерева репозитория, поэтому только его можно
// сравнить с тем, что мы отправили. После push этот sha известен из ответа
// createBlob, так что лишний запрос за состоянием ветки не нужен.

export type SyncStatus = 'synced' | 'pending' | 'syncing' | 'offline' | 'error' | 'no-connection'

export interface SyncResult {
  status: SyncStatus
  message?: string
  conflict?: boolean
  /** sha blob'а note.json сразу после успешной отправки. */
  sha?: string
}

export interface SyncEvent {
  /** Путь конспекта или темы; если не задан — событие относится ко всему приложению. */
  path?: string
  status: SyncStatus
  message?: string
}

// === Подписка на изменения статуса синхронизации ===
// Нужна, чтобы экраны показывали реальный результат push и удаления,
// а не только результат загрузки списка.

const syncListeners = new Set<(event: SyncEvent) => void>()

export function subscribeSync(listener: (event: SyncEvent) => void): () => void {
  syncListeners.add(listener)
  return () => {
    syncListeners.delete(listener)
  }
}

function emitSync(event: SyncEvent): void {
  for (const listener of syncListeners) {
    try {
      listener(event)
    } catch (error) {
      console.error('[sync] ошибка обработчика статуса', error)
    }
  }
}

function isOnline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine
}

function getErrorMessage(error: unknown): string {
  if (error instanceof GitHubApiError) {
    if (error.gitHubMessage) return error.gitHubMessage
    if (error.gitHubErrors) return error.gitHubErrors
    return error.message
  }
  return error instanceof Error ? error.message : 'Неизвестная ошибка'
}

// === Единая очередь записи в GitHub (mutex на цепочке промисов) ===
// Все операции записи (push, deleteNoteRemote, deleteTopicRemote)
// выполняются строго по одной.
//
// ВАЖНО: внутри задачи очереди нельзя дожидаться другой задачи очереди —
// это взаимное ожидание. Всё, что требует новой задачи, запускается
// после завершения текущей (см. requestPush).

let writeQueue: Promise<unknown> = Promise.resolve()

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn)
  writeQueue = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

// === Склейка пушей: одна активная задача на заметку ===
// Если заметка уже пушится или стоит в очереди — не добавляем вторую параллельную задачу.
const pushingNotes = new Set<string>()
const pendingPushNotes = new Set<string>()

interface PushOutcome {
  /** Был ли успешно отправлен коммит. */
  pushed: boolean
  /** Заметку правили, пока шёл push — нужен ещё один. */
  needsRetry: boolean
}

const NOTHING_TO_PUSH: PushOutcome = { pushed: false, needsRetry: false }

/**
 * Запросить push заметки. Используется ВСЕМИ точками запуска (таймер 10 с, visibilitychange,
 * online, закрытие заметки, кнопка «Синхронизировать»). Гарантирует, что для одной заметки
 * всегда выполняется только один push одновременно.
 */
export function requestPush(notePath: string): void {
  if (pushingNotes.has(notePath) || pendingPushNotes.has(notePath)) return
  pendingPushNotes.add(notePath)

  const task = enqueueWrite<PushOutcome>(async () => {
    try {
      // После получения блокировки заново читаем локальную заметку
      const note = await db.notes.get(notePath)
      if (!note || !note.dirty) return NOTHING_TO_PUSH

      const settings = loadSettings()
      if (!settings.token) {
        emitSync({ path: notePath, status: 'no-connection' })
        return NOTHING_TO_PUSH
      }
      if (!isOnline()) {
        emitSync({ path: notePath, status: 'offline' })
        return NOTHING_TO_PUSH
      }

      pushingNotes.add(notePath)
      try {
        emitSync({ path: notePath, status: 'syncing' })
        const result = await pushNoteInternal(settings, note)
        if (result.status !== 'synced') {
          emitSync({ path: notePath, status: result.status, message: result.message })
          return NOTHING_TO_PUSH
        }

        // После успешного коммита обновляем baseSha и dirty только если заметка не менялась
        const current = await db.notes.get(notePath)
        if (!current) return { pushed: true, needsRetry: false }

        if (current.updatedAt !== note.updatedAt) {
          // Пока шёл push, заметку правили. Запоминаем, что именно мы отправили,
          // и просим повторный push: после этого сработает правило
          // «dirty && remote.sha === baseSha → отправить».
          await db.notes.update(notePath, { baseSha: result.sha ?? current.baseSha })
          return { pushed: true, needsRetry: true }
        }

        await db.notes.update(notePath, { baseSha: result.sha ?? null, dirty: false })
        emitSync({ path: notePath, status: 'synced' })
        return { pushed: true, needsRetry: false }
      } catch (error) {
        console.error('[sync] ошибка отправки', error)
        emitSync({ path: notePath, status: 'error', message: getErrorMessage(error) })
        return NOTHING_TO_PUSH
      } finally {
        pushingNotes.delete(notePath)
      }
    } finally {
      pendingPushNotes.delete(notePath)
    }
  })

  // Отложенные удаления и повторный push запускаем ПОСЛЕ завершения задачи:
  // изнутри очереди это привело бы к взаимному ожиданию.
  void task.then(
    async (outcome) => {
      if (outcome.pushed) await processPendingDeletes(loadSettings())
      if (outcome.needsRetry) requestPush(notePath)
    },
    () => undefined
  )
}

// Внутренняя функция push (без очереди) — используется только через requestPush
async function pushNoteInternal(
  settings: Settings,
  note: NoteRecord
): Promise<SyncResult> {
  const { token, owner, repo } = settings
  const path = `${note.topic}/${note.title}`

  const noteJson = JSON.stringify(note.data, null, 2)
  const assetNames = collectAssetNames(note.data.snapshot)

  const entries: GitHubTreeEntry[] = []
  const uploadedAssets: string[] = []
  let noteSha: string

  try {
    const noteBlob = await createBlob(token, owner, repo, noteJson, 'utf-8')
    noteSha = noteBlob.sha
    entries.push({ path: `${path}/note.json`, mode: '100644', type: 'blob', sha: noteBlob.sha })

    for (const name of assetNames) {
      const asset = await db.assets.get(name)
      if (!asset || asset.pushed) continue
      const base64 = await blobToBase64(asset.blob)
      const assetBlob = await createBlob(token, owner, repo, base64, 'base64')
      entries.push({ path: `${path}/assets/${name}`, mode: '100644', type: 'blob', sha: assetBlob.sha })
      uploadedAssets.push(name)
    }
  } catch (error) {
    console.error('[sync] не удалось создать blob', error)
    return { status: 'error', message: getErrorMessage(error) }
  }

  const result = await commitFiles(settings, `Update ${path}`, entries)
  if (result.status !== 'synced') return result

  // Картинки, которые уехали в этом коммите, больше не нужно отправлять повторно.
  for (const name of uploadedAssets) {
    await db.assets.update(name, { pushed: true })
  }

  return { status: 'synced', sha: noteSha }
}

// Общая функция создания коммита с файлами.
// Цепочка: headSha → baseTreeSha → newTreeSha → newCommitSha → PATCH ref.
// В tree передаём только изменённые пути: base_tree уже содержит всё остальное,
// поэтому пересылать полный листинг репозитория не нужно.
export async function commitFiles(
  settings: Settings,
  message: string,
  entries: GitHubTreeEntry[]
): Promise<SyncResult> {
  if (!isOnline()) {
    return { status: 'offline', message: 'Нет подключения к интернету' }
  }

  const { token, owner, repo, branch } = settings

  const executeCommit = async (): Promise<string> => {
    const head = await getHeadTreeSha(settings)
    const newTree = await createTree(token, owner, repo, head.treeSha, entries)
    const commit = await createCommit(token, owner, repo, message, newTree.sha, [head.headSha])
    return commit.sha
  }

  try {
    const commitSha = await executeCommit()
    await updateRef(token, owner, repo, branch, commitSha, false)
    return { status: 'synced' }
  } catch (error) {
    // 422 — ветка ушла вперёд: заново читаем состояние и повторяем один раз.
    if (error instanceof GitHubApiError && error.status === 422) {
      try {
        const commitSha = await executeCommit()
        await updateRef(token, owner, repo, branch, commitSha, false)
        return { status: 'synced' }
      } catch (retryError) {
        return { status: 'error', message: getErrorMessage(retryError) }
      }
    }
    return { status: 'error', message: getErrorMessage(error) }
  }
}

async function getHeadTreeSha(settings: Settings): Promise<{ headSha: string; treeSha: string }> {
  const { token, owner, repo, branch } = settings
  const headSha = await getBranchHead(token, owner, repo, branch)
  const headCommit = await getCommit(token, owner, repo, headSha)
  return { headSha, treeSha: headCommit.tree.sha }
}

// Получить список конспектов и картинок из GitHub (getTreeRecursive по корню ветки).
export async function fetchRemoteList(settings: Settings): Promise<{
  topics: string[]
  notes: { topic: string; title: string; sha: string }[]
  assets: { name: string; path: string }[]
  truncated: boolean
}> {
  const { token, owner, repo } = settings
  const head = await getHeadTreeSha(settings)
  const tree = await getTreeRecursive(token, owner, repo, head.treeSha)

  const topics = new Set<string>()
  const notes: { topic: string; title: string; sha: string }[] = []
  const assets: { name: string; path: string }[] = []

  for (const node of tree.tree) {
    if (node.type !== 'blob') continue

    if (node.path.endsWith('/note.json')) {
      const segments = node.path.split('/')
      if (segments.length < 3) continue
      const topic = segments[0]
      const title = segments[1]
      topics.add(topic)
      notes.push({ topic, title, sha: node.sha })
      continue
    }

    const asset = /^([^/]+)\/([^/]+)\/assets\/([^/]+)$/.exec(node.path)
    if (asset) {
      assets.push({ name: asset[3], path: node.path })
    }
  }

  return { topics: Array.from(topics), notes, assets, truncated: tree.truncated ?? false }
}

// Кэшировать список из GitHub в Dexie.
export async function cacheRemoteList(
  notes: { topic: string; title: string; sha: string }[],
  assets: { name: string; path: string }[] = []
): Promise<void> {
  await db.transaction('rw', db.remoteNotes, db.remoteAssets, async () => {
    await db.remoteNotes.clear()
    await db.remoteAssets.clear()
    for (const note of notes) {
      await db.remoteNotes.add({
        path: `${note.topic}/${note.title}`,
        topic: note.topic,
        title: note.title,
        sha: note.sha
      })
    }
    for (const asset of assets) {
      await db.remoteAssets.add({ name: asset.name, path: asset.path })
    }
  })
}

// Скачать конспект с GitHub (note.json + недостающие картинки).
// sha передаётся вызывающим: это sha note.json из списка, его же пишем в baseSha.
export async function pullNote(
  settings: Settings,
  topic: string,
  title: string,
  sha: string
): Promise<{ data: string; sha: string } | null> {
  const { token, owner, repo, branch } = settings
  const path = `${topic}/${title}/note.json`
  const blob = await getFileRaw(token, owner, repo, branch, path)
  const text = await blob.text()

  await downloadNoteAssets(settings, topic, title, text)

  return { data: text, sha }
}

// Догрузить картинки, на которые ссылается note.json.
async function downloadNoteAssets(
  settings: Settings,
  topic: string,
  title: string,
  noteText: string
): Promise<void> {
  let snapshot: unknown
  try {
    snapshot = (JSON.parse(noteText) as { snapshot?: unknown }).snapshot
  } catch {
    return
  }

  for (const name of collectAssetNames(snapshot)) {
    if (await db.assets.get(name)) continue
    try {
      await downloadAsset(settings, `${topic}/${title}/assets/${name}`, name)
    } catch (error) {
      console.error('[sync] не удалось скачать картинку', error)
    }
  }
}

async function downloadAsset(settings: Settings, path: string, name: string): Promise<Blob> {
  const { token, owner, repo, branch } = settings
  const blob = await getFileRaw(token, owner, repo, branch, path)
  await db.assets.put({ name, blob, pushed: true })
  return blob
}

/**
 * Вернуть blob картинки, скачав её с GitHub, если локально её нет.
 * Нужно для `TLAssetStore.resolve`: по имени файла находим путь в репозитории
 * через индекс, собранный при загрузке списка.
 */
export async function ensureAssetBlob(name: string): Promise<Blob | null> {
  const existing = await db.assets.get(name)
  if (existing) return existing.blob

  const settings = loadSettings()
  if (!settings.token || !isOnline()) return null

  const index = await db.remoteAssets.get(name)
  if (!index) return null

  try {
    return await downloadAsset(settings, index.path, name)
  } catch (error) {
    console.error('[sync] не удалось скачать картинку', error)
    return null
  }
}

// Удалить конспект на GitHub (отдельный коммит с sha: null).
// Из pendingDeletes убираем только после успешного коммита или если файла уже нет.
export async function deleteNoteRemote(
  settings: Settings,
  topic: string,
  title: string
): Promise<boolean> {
  const path = `${topic}/${title}`

  return enqueueWrite(async () => {
    if (!isOnline()) {
      // Офлайн — запись уже должна быть в pendingDeletes (добавлена перед локальным удалением)
      emitSync({ path, status: 'offline' })
      return false
    }

    try {
      const deletions = await listBlobsUnder(settings, [topic, title])

      // Если ничего не найдено — считаем удалённым
      if (deletions.length === 0) {
        await db.pendingDeletes.delete(path)
        emitSync({ path, status: 'synced' })
        return true
      }

      const result = await commitFiles(settings, `Delete ${path}`, deletions)
      if (result.status !== 'synced') {
        emitSync({ path, status: result.status, message: result.message })
        // При ошибке запись остаётся в pendingDeletes для повтора
        return false
      }

      await db.pendingDeletes.delete(path)
      emitSync({ path, status: 'synced' })
      return true
    } catch (error) {
      console.error('[sync] не удалось удалить конспект', error)
      emitSync({ path, status: 'error', message: getErrorMessage(error) })
      // Запись остаётся в pendingDeletes для повтора
      return false
    }
  })
}

// Удалить тему на GitHub (все её конспекты).
// Из pendingDeletes убираем только после успешного коммита или если файлов уже нет.
export async function deleteTopicRemote(
  settings: Settings,
  topic: string
): Promise<boolean> {
  const key = `${topic}/`

  return enqueueWrite(async () => {
    if (!isOnline()) {
      emitSync({ path: key, status: 'offline' })
      return false
    }

    try {
      const deletions = await listBlobsUnder(settings, [topic])

      if (deletions.length === 0) {
        await db.pendingDeletes.delete(key)
        emitSync({ path: key, status: 'synced' })
        return true
      }

      const result = await commitFiles(settings, `Delete ${topic}`, deletions)
      if (result.status !== 'synced') {
        emitSync({ path: key, status: result.status, message: result.message })
        return false
      }

      await db.pendingDeletes.delete(key)
      emitSync({ path: key, status: 'synced' })
      return true
    } catch (error) {
      console.error('[sync] не удалось удалить тему', error)
      emitSync({ path: key, status: 'error', message: getErrorMessage(error) })
      return false
    }
  })
}

/**
 * Список блобов под папкой, заданной сегментами пути (готовые записи для tree с sha: null).
 * Спускаемся по дереву по одному уровню и запрашиваем рекурсивно только нужную папку:
 * так большой репозиторий не попадает в ответ целиком и не упирается в усечение
 * (`truncated`), из-за которого часть файлов осталась бы неудалённой.
 */
async function listBlobsUnder(settings: Settings, segments: string[]): Promise<GitHubTreeEntry[]> {
  const { token, owner, repo } = settings
  let treeSha = (await getHeadTreeSha(settings)).treeSha

  for (const segment of segments) {
    const level = await getTree(token, owner, repo, treeSha)
    const node = level.tree.find((entry) => entry.type === 'tree' && entry.path === segment)
    if (!node) return []
    treeSha = node.sha
  }

  const tree = await getTreeRecursive(token, owner, repo, treeSha)
  const prefix = segments.join('/')
  return tree.tree
    .filter((entry) => entry.type === 'blob')
    .map((entry) => ({
      path: `${prefix}/${entry.path}`,
      mode: entry.mode,
      type: 'blob' as const,
      sha: null
    }))
}

// Выполнить отложенные удаления через очередь записи.
// Вызывается: при старте, при online, после успешного push, по кнопке «Синхронизировать».
// Повторный вызов во время работы возвращает тот же промис, чтобы не дублировать удаления.
let pendingDeletesRun: Promise<void> | null = null

export function processPendingDeletes(settings: Settings): Promise<void> {
  if (pendingDeletesRun) return pendingDeletesRun

  pendingDeletesRun = (async () => {
    try {
      if (!isOnline()) return
      const pending = await db.pendingDeletes.toArray()
      for (const item of pending) {
        if (item.kind === 'note') {
          const [topic, title] = item.path.split('/')
          await deleteNoteRemote(settings, topic, title)
        } else {
          const topic = item.path.replace(/\/$/, '')
          await deleteTopicRemote(settings, topic)
        }
        // Удаление из pendingDeletes происходит внутри deleteNoteRemote/deleteTopicRemote при успехе
      }
    } finally {
      pendingDeletesRun = null
    }
  })()

  return pendingDeletesRun
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

// Синхронизация при открытии конспекта по правилам из документа.
// Возвращает скачанные данные, если локальную версию заменили удалённой.
export async function syncOnOpen(
  settings: Settings,
  note: NoteRecord,
  onConflict?: (copyTitle: string) => void
): Promise<{ data: string; sha: string } | null> {
  if (!settings.token || !isOnline()) return null

  const path = `${note.topic}/${note.title}`

  try {
    const remote = await db.remoteNotes.get(path)
    if (!remote) {
      // Удалённой версии нет (или список ещё не загружен): отправляем локальную.
      if (note.dirty) requestPush(note.path)
      return null
    }

    // Локально ничего не меняли — подтягиваем удалённую версию.
    if (!note.dirty && remote.sha !== note.baseSha) {
      const pulled = await pullNote(settings, note.topic, note.title, remote.sha)
      if (!pulled) return null
      await db.notes.update(note.path, {
        data: JSON.parse(pulled.data) as NoteRecord['data'],
        baseSha: remote.sha,
        dirty: false
      })
      return pulled
    }

    // Меняли локально, удалённая версия та же — отправляем.
    if (note.dirty && remote.sha === note.baseSha) {
      requestPush(note.path)
      return null
    }

    if (note.dirty && remote.sha !== note.baseSha) {
      // Пустая заготовка конспекта, которого ещё нет локально (первое открытие
      // на новом устройстве): это не конфликт, просто забираем удалённую версию.
      if (note.baseSha === null && isEmptySnapshot(note.data.snapshot)) {
        const pulled = await pullNote(settings, note.topic, note.title, remote.sha)
        if (!pulled) return null
        await db.notes.update(note.path, {
          data: JSON.parse(pulled.data) as NoteRecord['data'],
          baseSha: remote.sha,
          dirty: false
        })
        return pulled
      }

      // Правили на двух устройствах: ничего не затираем,
      // локальную версию сохраняем копией в той же теме.
      const pulled = await pullNote(settings, note.topic, note.title, remote.sha)
      if (!pulled) return null

      const copyTitle = await createConflictCopy(note)

      await db.notes.update(note.path, {
        data: JSON.parse(pulled.data) as NoteRecord['data'],
        baseSha: remote.sha,
        dirty: false
      })

      onConflict?.(copyTitle)
      requestPush(`${note.topic}/${copyTitle}`)
      return pulled
    }
  } catch (error) {
    console.error('[sync] ошибка синхронизации при открытии', error)
    emitSync({ path: note.path, status: 'error', message: getErrorMessage(error) })
  }

  return null
}

// Снимок, в котором ещё нет ни одного объекта (пустая заготовка конспекта).
function isEmptySnapshot(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object') return true
  const store = (snapshot as { store?: unknown }).store
  if (!store || typeof store !== 'object') return true
  return Object.keys(store as Record<string, unknown>).length === 0
}

// Сохранить текущую (неотправленную) версию как копию рядом с оригиналом.
async function createConflictCopy(note: NoteRecord): Promise<string> {
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const time = `${String(now.getHours()).padStart(2, '0')}-${String(now.getMinutes()).padStart(2, '0')}`
  const baseTitle = `${note.title} (копия ${date} ${time})`

  let copyTitle = baseTitle
  let counter = 2
  while (await db.notes.get(`${note.topic}/${copyTitle}`)) {
    copyTitle = `${baseTitle} (${counter})`
    counter++
  }

  const copyData = JSON.parse(JSON.stringify(note.data)) as NoteRecord['data']
  copyData.title = copyTitle

  await db.notes.add({
    path: `${note.topic}/${copyTitle}`,
    topic: note.topic,
    title: copyTitle,
    data: copyData,
    session: {},
    baseSha: null,
    dirty: true,
    updatedAt: now.toISOString()
  })

  return copyTitle
}

// Имена картинок, на которые ссылается снапшот документа.
function collectAssetNames(snapshot: unknown): Set<string> {
  const names = new Set<string>()
  try {
    const store = (snapshot as { store?: Record<string, unknown> } | null)?.store
    if (!store) return names
    for (const record of Object.values(store)) {
      const name = assetNameFromRecord(record)
      if (name) names.add(name)
    }
  } catch {
    // Игнорируем ошибки разбора снимка
  }
  return names
}
