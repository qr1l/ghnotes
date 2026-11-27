import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { db, type NoteRecord } from '../storage/db'
import { buildNotePath, navigate } from '../router'
import { buildSignature } from '../version'
import { loadSettings } from '../settings'
import {
  cacheRemoteList,
  deleteNoteRemote,
  deleteTopicRemote,
  fetchRemoteList,
  processPendingDeletes,
  pushAllDirty,
  subscribeSync,
  type SyncStatus
} from '../storage/sync'

// Правила имён из раздела «Принятые решения»:
// убирать / \ : * ? " < > |, обрезать пробелы, максимум 60 символов,
// кириллица разрешена, при совпадении добавлять « (2)», « (3)».

function sanitizeName(name: string): string {
  return name.replace(/[\/\\:*?"<>|]/g, '').trim().slice(0, 60)
}

function uniqueName(name: string, existing: string[]): string {
  const base = sanitizeName(name)
  if (!base) return ''
  if (!existing.includes(base)) return base
  let counter = 2
  while (existing.includes(`${base} (${counter})`)) counter++
  return `${base} (${counter})`
}

// Русское склонение: 1 конспект, 2 конспекта, 5 конспектов.
function plural(count: number, one: string, few: string, many: string): string {
  const mod10 = count % 10
  const mod100 = count % 100
  if (mod10 === 1 && mod100 !== 11) return one
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few
  return many
}

function pushFailureMessage(failed: number, message?: string): string {
  const base = `${failed} ${plural(failed, 'конспект не отправлен', 'конспекта не отправлено', 'конспектов не отправлено')}`
  return message ? `${base}: ${message}` : base
}

// Заготовка конспекта, который есть на GitHub, но ещё не скачан:
// пустой снимок, нет локальных правок и нет baseSha.
function isRemoteOnlyNote(note: NoteRecord): boolean {
  if (note.dirty || note.baseSha !== null) return false
  const snapshot = note.data.snapshot as { store?: Record<string, unknown> } | null
  return !snapshot?.store || Object.keys(snapshot.store).length === 0
}

type DialogState =
  | { kind: 'none' }
  | { kind: 'new-topic' }
  | { kind: 'new-note'; topic: string }

interface TopicWithNotes {
  name: string
  notes: NoteRecord[]
}

export function ListPage() {
  const [notes, setNotes] = useState<NoteRecord[]>([])
  const [topicNames, setTopicNames] = useState<string[]>([])
  const [selectedTopic, setSelectedTopic] = useState<string | null>(null)
  const [dialog, setDialog] = useState<DialogState>({ kind: 'none' })
  const [inputValue, setInputValue] = useState('')
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('synced')
  const [syncError, setSyncError] = useState<string | null>(null)
  const [truncatedWarning, setTruncatedWarning] = useState(false)

  // Реальный статус операций записи (push/удаление) приходит из модуля sync.
  useEffect(() => {
    return subscribeSync((event) => {
      setSyncStatus(event.status)
      if (event.message) setSyncError(event.message)
    })
  }, [])

  const refresh = useCallback(async () => {
    const allNotes = await db.notes.toArray()
    allNotes.sort((a, b) => a.topic.localeCompare(b.topic, 'ru') || a.title.localeCompare(b.title, 'ru'))

    // Скрываем конспекты, которые в pendingDeletes (удаляются)
    const pending = await db.pendingDeletes.toArray()
    const pendingPaths = new Set(pending.map((p) => p.path))
    const visibleNotes = allNotes.filter((note) => !pendingPaths.has(note.path))

    setNotes(visibleNotes)

    const allTopics = await db.topics.toArray()
    const names = new Set(allTopics.map((topic) => topic.name))
    for (const note of visibleNotes) {
      names.add(note.topic)
    }
    setTopicNames(Array.from(names).sort((a, b) => a.localeCompare(b, 'ru')))
  }, [])

  const listRun = useRef<Promise<void> | null>(null)

  // Загрузка списка из GitHub: без кэша, с обновлением Dexie и сверкой локальных заметок.
  const loadRemoteList = useCallback((options?: { silent?: boolean }): Promise<void> => {
    if (listRun.current) return listRun.current

    const settings = loadSettings()
    if (!settings.token) {
      setSyncStatus('no-connection')
      return Promise.resolve()
    }
    if (!navigator.onLine) {
      setSyncStatus('offline')
      return Promise.resolve()
    }

    if (!options?.silent) setSyncStatus('syncing')

    const run = (async () => {
      try {
        const remote = await fetchRemoteList(settings)
        await cacheRemoteList(remote.notes, remote.assets)

        // Удалённые конспекты (которых нет на GitHub и у которых нет dirty) — убираем.
        // Если список пришёл усечённым (truncated), он неполный: чистить по нему нельзя,
        // иначе локальные конспекты пропадут из-за отсутствия в ответе.
        if (!remote.truncated) {
          const localAll = await db.notes.toArray()
          const remotePaths = new Set(remote.notes.map((n) => `${n.topic}/${n.title}`))
          const localPaths = new Set(localAll.map((note) => note.path))

          for (const local of localAll) {
            if (!remotePaths.has(local.path) && !local.dirty) {
              await db.notes.delete(local.path)
            }
          }

          // Конспекты, которые есть только в GitHub (новое устройство), показываем
          // в списке заготовками: содержимое скачается при открытии. Без этого
          // список на новом устройстве оставался пустым.
          const pending = new Set((await db.pendingDeletes.toArray()).map((item) => item.path))
          const now = new Date().toISOString()
          for (const item of remote.notes) {
            const path = `${item.topic}/${item.title}`
            if (localPaths.has(path) || pending.has(path)) continue
            await db.notes.put({
              path,
              topic: item.topic,
              title: item.title,
              data: { format: 1, title: item.title, createdAt: now, updatedAt: now, snapshot: {} },
              session: {},
              // baseSha намеренно null: при открытии конспект скачается из GitHub.
              baseSha: null,
              dirty: false,
              updatedAt: now
            })
          }
        }

        // Диагностика без токена: видно, что именно вернул GitHub и сколько заметок локально.
        const localCount = await db.notes.count()
        console.info(
          `[sync] list: repo=${settings.owner}/${settings.repo} branch=${settings.branch} ` +
          `remoteNotes=${remote.notes.length} topics=${remote.topics.length} local=${localCount}`
        )

        setTruncatedWarning(remote.truncated)
        setSyncStatus('synced')
        setSyncError(null)
        await refresh()
      } catch (error) {
        console.error('[sync] не удалось загрузить список', error)
        setSyncStatus('error')
        setSyncError(error instanceof Error ? error.message : 'Ошибка GitHub')
      } finally {
        listRun.current = null
      }
    })()

    listRun.current = run
    return run
  }, [refresh])

  // Отложенные удаления → dirty-заметки → свежий список.
  // Ошибки отправки не затираются успешной загрузкой списка.
  const backgroundSync = useCallback(async (options?: { silent?: boolean }) => {
    try {
      const settings = loadSettings()
      await processPendingDeletes(settings)
      const summary = await pushAllDirty(settings)
      await loadRemoteList(options)

      if (summary.failed > 0) {
        setSyncStatus('error')
        setSyncError(pushFailureMessage(summary.failed, summary.message))
      }
    } catch (error) {
      console.error('[sync] ошибка фоновой синхронизации', error)
      setSyncStatus('error')
      setSyncError(error instanceof Error ? error.message : 'Ошибка синхронизации')
    }
  }, [loadRemoteList])

  // Полная синхронизация по кнопке.
  const syncNow = useCallback(async () => {
    const settings = loadSettings()
    if (!settings.token) {
      setSyncStatus('no-connection')
      return
    }
    if (!navigator.onLine) {
      setSyncStatus('offline')
      return
    }

    setSyncStatus('syncing')
    setSyncError(null)
    await backgroundSync({ silent: true })
  }, [backgroundSync])

  // Свежий список: при открытии, при возврате на вкладку, при появлении сети
  // и раз в минуту, пока список открыт. Кэш remoteNotes — только офлайн-запас.
  useEffect(() => {
    void refresh()

    const settings = loadSettings()
    if (!settings.token) {
      setSyncStatus('no-connection')
      return
    }

    void backgroundSync()

    const onOnline = () => {
      void backgroundSync()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void loadRemoteList({ silent: true })
    }

    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibilityChange)
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') void backgroundSync({ silent: true })
    }, 60_000)

    return () => {
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.clearInterval(interval)
    }
  }, [backgroundSync, loadRemoteList, refresh])

  const topics = useMemo<TopicWithNotes[]>(() => {
    const map = new Map<string, NoteRecord[]>()
    for (const note of notes) {
      const list = map.get(note.topic) ?? []
      list.push(note)
      map.set(note.topic, list)
    }
    return topicNames.map((name) => ({ name, notes: map.get(name) ?? [] }))
  }, [notes, topicNames])

  const selectedNotes = useMemo(
    () => (selectedTopic ? (topics.find((topic) => topic.name === selectedTopic)?.notes ?? []) : []),
    [topics, selectedTopic]
  )

  const openNote = (note: NoteRecord) => {
    navigate(buildNotePath(note.topic, note.title))
  }

  const handleCreate = async () => {
    const name = sanitizeName(inputValue)
    if (!name) {
      setDialog({ kind: 'none' })
      setInputValue('')
      return
    }

    if (dialog.kind === 'new-topic') {
      const finalName = uniqueName(name, topicNames)
      if (finalName) {
        await db.topics.add({ name: finalName, createdAt: new Date().toISOString() })
      }
    } else if (dialog.kind === 'new-note') {
      const existing = selectedNotes.map((note) => note.title)
      const finalName = uniqueName(name, existing)
      if (finalName) {
        const now = new Date().toISOString()
        await db.notes.add({
          path: `${dialog.topic}/${finalName}`,
          topic: dialog.topic,
          title: finalName,
          data: { format: 1, title: finalName, createdAt: now, updatedAt: now, snapshot: {} },
          session: {},
          baseSha: null,
          dirty: true,
          updatedAt: now
        })
      }
    }

    setDialog({ kind: 'none' })
    setInputValue('')
    await refresh()
  }

  const handleDeleteNote = async (note: NoteRecord) => {
    if (!window.confirm(`Удалить конспект «${note.title}»?`)) return
    // 1. Сначала записываем в pendingDeletes (надёжность)
    await db.pendingDeletes.add({ path: note.path, kind: 'note', createdAt: new Date().toISOString() })

    // 2. Локальное удаление
    await db.notes.delete(note.path)

    // 3. Попытка удалить на GitHub через общую очередь записи.
    // Статус в шапке обновляет само sync (события подписки).
    const settings = loadSettings()
    if (settings.token) {
      await deleteNoteRemote(settings, note.topic, note.title)
    }
    await refresh()
  }

  const handleDeleteTopic = async (topic: TopicWithNotes) => {
    const message = topic.notes.length > 0
      ? `Удалить тему «${topic.name}» и все её конспекты (${topic.notes.length})?`
      : `Удалить тему «${topic.name}»?`
    if (!window.confirm(message)) return

    // 1. Сначала записываем в pendingDeletes
    await db.pendingDeletes.add({ path: `${topic.name}/`, kind: 'topic', createdAt: new Date().toISOString() })

    // 2. Локальное удаление
    await db.transaction('rw', db.topics, db.notes, async () => {
      await db.topics.delete(topic.name)
      await db.notes.where('topic').equals(topic.name).delete()
    })

    // 3. Попытка удалить на GitHub через общую очередь записи
    const settings = loadSettings()
    if (settings.token) {
      await deleteTopicRemote(settings, topic.name)
    }
    if (selectedTopic === topic.name) setSelectedTopic(null)
    await refresh()
  }

  const openDialog = (kind: DialogState['kind'], topic?: string) => {
    setInputValue('')
    if (kind === 'new-topic') setDialog({ kind: 'new-topic' })
    else if (kind === 'new-note' && topic) setDialog({ kind: 'new-note', topic })
  }

  const cancelDialog = () => {
    setDialog({ kind: 'none' })
    setInputValue('')
  }

  return (
    <div className="page list-page">
      <header className="topbar">
        {selectedTopic && (
          <button type="button" className="button button-secondary" onClick={() => setSelectedTopic(null)}>
            ← Назад
          </button>
        )}
        <div className="topbar-heading">
          <span className="eyebrow">{selectedTopic ? 'тема' : 'библиотека'}</span>
          <h1>{selectedTopic ?? 'Конспекты'}</h1>
        </div>
        <span
          className={`sync-indicator sync-${syncStatus === 'syncing' ? 'syncing' : syncStatus === 'synced' ? 'saved' : syncStatus === 'offline' ? 'offline' : syncStatus === 'error' ? 'error' : syncStatus === 'pending' ? 'pending' : 'no-connection'}`}
          title={syncError ?? undefined}
          onClick={() => navigate('/settings')}
        >
          {syncStatus === 'no-connection' ? 'Нет подключения' :
           syncStatus === 'syncing' ? 'Синхронизация…' :
           syncStatus === 'synced' ? 'Синхронизировано' :
           syncStatus === 'offline' ? 'Офлайн' :
           syncStatus === 'error' ? 'Ошибка' :
           syncStatus === 'pending' ? 'Не отправлено' : ''}
        </span>
        <button
          type="button"
          className="button button-secondary"
          onClick={() => void syncNow()}
          disabled={syncStatus === 'syncing'}
        >
          {syncStatus === 'syncing' ? 'Синхронизируется…' : 'Синхронизировать сейчас'}
        </button>
        <button type="button" className="button button-secondary" onClick={() => navigate('/settings')}>
          Настройки
        </button>
      </header>

      <main className="page-body">
        {truncatedWarning && (
          <div className="load-error-warning">
            Список из GitHub неполный (truncated). Возможно, не все конспекты отображены.
          </div>
        )}

        {!selectedTopic ? (
          <>
            <div className="list-actions">
              <button type="button" className="button" onClick={() => openDialog('new-topic')}>
                + Новая тема
              </button>
            </div>
            <div className="topics-grid">
              {topics.map((topic) => (
                <div
                  key={topic.name}
                  className="topic-card"
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedTopic(topic.name)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      setSelectedTopic(topic.name)
                    }
                  }}
                >
                  <div className="topic-name">{topic.name}</div>
                  <div className="topic-count">
                    {topic.notes.length} {plural(topic.notes.length, 'конспект', 'конспекта', 'конспектов')}
                  </div>
                  <button
                    type="button"
                    className="button button-ghost"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleDeleteTopic(topic)
                    }}
                  >
                    Удалить
                  </button>
                </div>
              ))}
              {topics.length === 0 && (
                <p className="muted">Пока пусто. Начните с темы — например, «Алгебра» или «История».</p>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="list-actions">
              <button type="button" className="button" onClick={() => openDialog('new-note', selectedTopic)}>
                + Новый конспект
              </button>
            </div>
            <div className="notes-list">
              {selectedNotes.map((note) => (
                <div key={note.path} className="note-row" onClick={() => openNote(note)}>
                  <div className="note-title">{note.title}</div>
                  {isRemoteOnlyNote(note) && <span className="note-badge">не скачано</span>}
                  <div className="note-date">{new Date(note.updatedAt).toLocaleDateString('ru-RU')}</div>
                  <span className={`sync-dot ${note.dirty ? 'sync-dot-pending' : 'sync-dot-synced'}`} title={note.dirty ? 'Не отправлено' : 'Синхронизировано'} />
                  <button
                    type="button"
                    className="button button-ghost"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleDeleteNote(note)
                    }}
                  >
                    Удалить
                  </button>
                </div>
              ))}
              {selectedNotes.length === 0 && <p className="muted">В теме пока пусто. Создайте первый конспект.</p>}
            </div>
          </>
        )}
      </main>

      <footer className="version-footer">{buildSignature()}</footer>

      {dialog.kind !== 'none' && (
        <div className="modal-overlay" onClick={cancelDialog}>
          <div className="modal" onClick={(event) => event.stopPropagation()}>
            <h2>{dialog.kind === 'new-topic' ? 'Новая тема' : 'Новый конспект'}</h2>
            <input
              type="text"
              value={inputValue}
              onChange={(event) => setInputValue(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') void handleCreate()
                if (event.key === 'Escape') cancelDialog()
              }}
              placeholder="Название"
              autoFocus
              maxLength={60}
            />
            <div className="modal-actions">
              <button type="button" className="button button-secondary" onClick={cancelDialog}>
                Отмена
              </button>
              <button type="button" className="button" onClick={() => void handleCreate()}>
                Создать
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
