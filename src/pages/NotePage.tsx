import { useEffect, useRef, useState, type ComponentProps } from 'react'
import { Tldraw } from 'tldraw'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import { db } from '../storage/db'
import { assetStore } from '../storage/assets'
import { navigate } from '../router'
import { loadSettings } from '../settings'
import {
  fetchNoteHistory,
  requestPush,
  restoreNoteVersion,
  subscribeSync,
  syncOnOpen,
  type NoteVersion,
  type SyncStatus
} from '../storage/sync'
import { ASSET_PREFIX, LEGACY_ASSET_PREFIX, isAssetRecord } from '../storage/asset-ref'
import { loadThemeMode } from '../theme'

type TldrawEditor = Parameters<NonNullable<ComponentProps<typeof Tldraw>['onMount']>>[0]

// Шрифты и иконки tldraw берём из самого приложения, а не из CDN,
// чтобы холст работал без интернета.
const assetUrls = getAssetUrlsByImport()

// Ключ лицензии задаётся переменной окружения VITE_TLDRAW_LICENSE_KEY
// (локально в файле .env.local, на GitHub в Settings → Variables).
// В режим разработки (localhost) ключ не нужен.
const licenseKey = import.meta.env.VITE_TLDRAW_LICENSE_KEY

// Локальное сохранение — через 1 с после правки, отправка на GitHub — через 10 с.
const SAVE_DELAY_MS = 1000
const PUSH_DELAY_MS = 10000

interface NotePageProps {
  topic: string
  note: string
}

// Проверка, что снимок документа имеет валидную форму:
// объект, у которого есть и store (объект), и schema (объект).
function isValidDocumentSnapshot(data: unknown): data is { store: object; schema: object } {
  if (!data || typeof data !== 'object') return false
  const d = data as Record<string, unknown>
  return (
    d.store !== null &&
    typeof d.store === 'object' &&
    d.schema !== null &&
    typeof d.schema === 'object'
  )
}

// Проверка, что сессия валидна: непустой объект.
function isValidSession(session: unknown): boolean {
  return session !== null && typeof session === 'object' && Object.keys(session).length > 0
}

// Миграция старых снимков: замена префикса "ghasset:" на "asset:" у ассетов типа image.
function migrateSnapshotDocument(document: unknown): unknown {
  if (!document || typeof document !== 'object') return document
  const d = document as Record<string, unknown>
  const store = d.store
  if (!store || typeof store !== 'object') return document

  const migrated: Record<string, unknown> = {}
  for (const [id, record] of Object.entries(store)) {
    const r = record as { props?: Record<string, unknown> }
    const props = r?.props
    if (isAssetRecord(record) && typeof props?.src === 'string' && props.src.startsWith(LEGACY_ASSET_PREFIX)) {
      migrated[id] = {
        ...r,
        props: { ...props, src: ASSET_PREFIX + props.src.slice(LEGACY_ASSET_PREFIX.length) }
      }
      continue
    }
    migrated[id] = record
  }
  return { ...d, store: migrated }
}

function formatVersionDate(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })
}

function statusLabel(status: SyncStatus): string {
  switch (status) {
    case 'synced': return 'Синхронизировано'
    case 'pending': return 'Не отправлено'
    case 'syncing': return 'Отправляется…'
    case 'offline': return 'Офлайн'
    case 'error': return 'Ошибка'
    case 'no-connection': return 'Нет подключения'
  }
}

export function NotePage({ topic, note }: NotePageProps) {
  const path = `${topic}/${note}`
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('synced')
  const [syncError, setSyncError] = useState<string | null>(null)
  const [errorDismissed, setErrorDismissed] = useState(false)
  const [initialSnapshot, setInitialSnapshot] = useState<{ document?: unknown; session?: unknown } | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [conflictMessage, setConflictMessage] = useState<string | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [history, setHistory] = useState<NoteVersion[] | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [restoringSha, setRestoringSha] = useState<string | null>(null)
  const saveTimeout = useRef<number | undefined>(undefined)
  const pushTimeout = useRef<number | undefined>(undefined)
  const editorRef = useRef<TldrawEditor | null>(null)
  const pendingSave = useRef(false)
  const cancelled = useRef(false)

  // Статус синхронизации приходит из модуля sync: push и удаление
  // больше не «молчат», ошибку видно в шапке и в плашке.
  useEffect(() => {
    return subscribeSync((event) => {
      if (event.path && event.path !== path) return
      setSyncStatus(event.status)
      setSyncError(event.message ?? null)
      setErrorDismissed(false)
    })
  }, [path])

  // Сохранить снимок холста в Dexie. Вызывается по таймеру и при уходе с экрана.
  const saveSnapshot = async (editor: TldrawEditor): Promise<void> => {
    pendingSave.current = false
    try {
      const snapshot = editor.getSnapshot()
      const now = new Date().toISOString()
      const existing = await db.notes.get(path)
      if (!existing) return
      await db.notes.update(path, {
        data: {
          format: 1,
          title: note,
          createdAt: existing.data.createdAt ?? now,
          updatedAt: now,
          snapshot: snapshot.document
        },
        session: snapshot.session,
        dirty: true,
        updatedAt: now
      })
    } catch (error) {
      console.error('[db] не удалось сохранить конспект', error)
      if (!cancelled.current) {
        setSyncStatus('error')
        setSyncError('Не удалось сохранить конспект в браузере')
      }
    }
  }

  // Сохранить несохранённое немедленно (перед отправкой или закрытием экрана).
  const flushSave = (): Promise<void> => {
    const editor = editorRef.current
    const wasPending = pendingSave.current
    window.clearTimeout(saveTimeout.current)
    window.clearTimeout(pushTimeout.current)
    if (!editor || !wasPending) return Promise.resolve()
    return saveSnapshot(editor)
  }

  // Сразу сохранить и отправить (скрытие вкладки, online, закрытие экрана).
  const saveAndPush = (): void => {
    void flushSave().then(() => requestPush(path))
  }

  // Загрузка существующего конспекта из Dexie + синхронизация при открытии.
  useEffect(() => {
    cancelled.current = false
    void (async () => {
      try {
        let record = await db.notes.get(path)
        if (cancelled.current) return

        // Если записи нет локально — создаём заготовку.
        // Если конспект уже есть на GitHub (например, открыт на новом устройстве),
        // заготовка не считается правкой: иначе получилась бы ложная «копия».
        if (!record) {
          const now = new Date().toISOString()
          const remote = await db.remoteNotes.get(path)
          record = {
            path,
            topic,
            title: note,
            data: { format: 1, title: note, createdAt: now, updatedAt: now, snapshot: {} },
            session: {},
            baseSha: null,
            dirty: !remote,
            updatedAt: now
          }
          await db.notes.add(record)
        }

        // Синхронизация с GitHub при открытии (pull/push/конфликт).
        const settings = loadSettings()
        if (settings.token && navigator.onLine) {
          setSyncStatus('syncing')
          await syncOnOpen(settings, record, (copyTitle) => {
            setConflictMessage(`Создана копия: «${copyTitle}»`)
          })
          // syncOnOpen сам записывает скачанные данные и baseSha.
          if (!cancelled.current) setSyncStatus('synced')
        } else if (!settings.token) {
          if (!cancelled.current) setSyncStatus('no-connection')
        } else if (!cancelled.current) {
          setSyncStatus('offline')
        }

        // Загрузка снимка в Tldraw. Берём актуальную запись: её мог обновить pull.
        const current = await db.notes.get(path)
        if (!cancelled.current && current) {
          const snapshotDocument = current.data.snapshot
          const session = current.session

          if (isValidDocumentSnapshot(snapshotDocument)) {
            const snapshot: Record<string, unknown> = {
              document: migrateSnapshotDocument(snapshotDocument)
            }
            if (isValidSession(session)) {
              snapshot.session = session
            }
            setInitialSnapshot(snapshot)
          } else {
            setInitialSnapshot(null)
            // Заготовка из списка (конспект есть только в GitHub), а скачать не вышло.
            const remote = await db.remoteNotes.get(path)
            if (!cancelled.current && remote && !navigator.onLine) {
              setNotice('Конспект ещё не скачан с GitHub: нет подключения к интернету')
            }
          }
        }
      } catch (error) {
        if (!cancelled.current) {
          console.error('[db] не удалось загрузить конспект', error)
          setLoadError(true)
        }
      }
    })()

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') saveAndPush()
    }
    const onOnline = () => saveAndPush()
    const onPageHide = () => saveAndPush()

    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('online', onOnline)
    window.addEventListener('pagehide', onPageHide)

    return () => {
      cancelled.current = true
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('pagehide', onPageHide)
      // Уходим с экрана: не теряем последнюю правку и отправляем её.
      saveAndPush()
    }
  }, [path, topic, note])

  // Автосохранение (1 с) и отправка (10 с) после последней правки.
  // Подписываемся только на пользовательские изменения документа.
  const onMount = (editor: TldrawEditor) => {
    editorRef.current = editor

    // Холст tldraw следует за темой приложения, а не только за системной.
    try {
      const mode = loadThemeMode()
      editor.user.updateUserPreferences({ colorScheme: mode === 'system' ? 'system' : mode })
    } catch (error) {
      console.error('[theme] не удалось применить тему к холсту', error)
    }

    if (initialSnapshot?.session && isValidSession(initialSnapshot.session)) {
      editor.loadSnapshot({ session: initialSnapshot.session as never })
    }

    const unsubscribe = editor.store.listen(
      () => {
        pendingSave.current = true

        window.clearTimeout(saveTimeout.current)
        saveTimeout.current = window.setTimeout(() => {
          void saveSnapshot(editor)
        }, SAVE_DELAY_MS)

        window.clearTimeout(pushTimeout.current)
        pushTimeout.current = window.setTimeout(() => {
          void flushSave().then(() => requestPush(path))
        }, PUSH_DELAY_MS)
      },
      { source: 'user', scope: 'document' }
    )

    return () => {
      unsubscribe()
      window.clearTimeout(saveTimeout.current)
      window.clearTimeout(pushTimeout.current)
    }
  }

  const doSync = () => {
    saveAndPush()
  }

  // История версий: список коммитов, затрагивавших note.json этого конспекта.
  const openHistory = () => {
    setHistoryOpen(true)
    setHistory(null)
    setHistoryError(null)

    const settings = loadSettings()
    if (!settings.token) {
      setHistoryError('Укажите токен GitHub в настройках')
      return
    }
    if (!navigator.onLine) {
      setHistoryError('Нет подключения к интернету')
      return
    }

    void fetchNoteHistory(settings, topic, note)
      .then((versions) => setHistory(versions))
      .catch((error) => {
        setHistoryError(error instanceof Error ? error.message : 'Не удалось загрузить историю')
      })
  }

  // Откат к выбранной версии: содержимое старого коммита записывается локально
  // и уходит новым коммитом сверху (история не переписывается).
  const handleRestore = async (version: NoteVersion) => {
    const confirmed = window.confirm(
      `Восстановить версию от ${formatVersionDate(version.date)}?\n\n` +
      'Текущее содержимое конспекта будет заменено. Старые версии останутся в истории.'
    )
    if (!confirmed) return

    // Пока идёт восстановление, автосохранение не должно перезаписать его старым холстом.
    window.clearTimeout(saveTimeout.current)
    window.clearTimeout(pushTimeout.current)
    pendingSave.current = false

    setRestoringSha(version.sha)
    setHistoryError(null)

    try {
      const settings = loadSettings()
      const { result, data } = await restoreNoteVersion(settings, topic, note, version.sha)
      if (!data) {
        setHistoryError(result.message ?? 'Не удалось восстановить версию')
        return
      }

      if (isValidDocumentSnapshot(data.snapshot)) {
        const restored = migrateSnapshotDocument(data.snapshot)
        const editor = editorRef.current
        if (editor) {
          // Камеру оставляем текущую, содержимое — из выбранной версии.
          try {
            const session = editor.getSnapshot().session
            editor.loadSnapshot({ document: restored, session } as never)
          } catch (error) {
            console.error('[tldraw] не удалось показать восстановленную версию', error)
          }
        }
        setInitialSnapshot({ document: restored })
      }

      setNotice(
        result.status === 'synced'
          ? `Восстановлена версия ${version.sha.slice(0, 7)}`
          : `Версия восстановлена локально, но не отправлена: ${result.message ?? 'нет связи'}`
      )
      setHistoryOpen(false)
    } finally {
      setRestoringSha(null)
    }
  }

  return (
    <div className="page note-page">
      <header className="topbar">
        <button type="button" className="button button-secondary" onClick={() => navigate('/')}>
          ← Назад
        </button>
        <div className="topbar-heading">
          <span className="eyebrow">{topic}</span>
          <h1 className="topbar-title">{note}</h1>
        </div>
        <button type="button" className="button button-secondary" onClick={doSync}>
          Синхронизировать
        </button>
        <button type="button" className="button button-secondary" onClick={openHistory}>
          История
        </button>
        <span
          className={`sync-indicator sync-${syncStatus === 'syncing' ? 'syncing' : syncStatus === 'synced' ? 'saved' : syncStatus === 'offline' ? 'offline' : syncStatus === 'error' ? 'error' : syncStatus === 'pending' ? 'pending' : 'no-connection'}`}
          title={syncError ?? undefined}
          onClick={() => {
            if (syncStatus === 'no-connection') navigate('/settings')
          }}
        >
          {statusLabel(syncStatus)}
        </span>
      </header>
      <div className="canvas-container">
        <Tldraw
          assetUrls={assetUrls}
          licenseKey={licenseKey}
          snapshot={initialSnapshot as never}
          assets={assetStore}
          onMount={onMount}
        />
        <div className="banner-stack">
          {loadError && (
            <div className="load-error-warning">Не удалось прочитать сохранённые данные заметки</div>
          )}
          {notice && <div className="load-error-warning">{notice}</div>}
          {syncStatus === 'error' && syncError && !errorDismissed && (
            <div className="load-error-warning">
              <span>{syncError}</span>
              <button
                type="button"
                className="button button-secondary button-small"
                onClick={() => setErrorDismissed(true)}
              >
                Скрыть
              </button>
            </div>
          )}
          {conflictMessage && <div className="load-error-warning">{conflictMessage}</div>}
        </div>
      </div>

      {historyOpen && (
        <div
          className="modal-overlay"
          onClick={() => {
            if (!restoringSha) setHistoryOpen(false)
          }}
        >
          <div className="modal modal-wide" onClick={(event) => event.stopPropagation()}>
            <h2>История изменений</h2>
            <p className="history-hint">
              Восстановление создаёт новый коммит — прошлые версии остаются в истории.
            </p>

            {historyError && <div className="load-error-warning">{historyError}</div>}
            {!history && !historyError && <p className="muted">Загрузка…</p>}
            {history && history.length === 0 && (
              <p className="muted">Для этого конспекта коммитов пока нет.</p>
            )}

            {history && history.length > 0 && (
              <ul className="history-list">
                {history.map((version, index) => (
                  <li key={version.sha} className="history-row">
                    <div className="history-meta">
                      <span className="history-date">{formatVersionDate(version.date)}</span>
                      <span className="history-sha">{version.sha.slice(0, 7)}</span>
                      {index === 0 && <span className="history-current">текущая</span>}
                    </div>
                    <div className="history-message">{version.message || 'Без сообщения'}</div>
                    <button
                      type="button"
                      className="button button-secondary button-small"
                      disabled={restoringSha !== null || index === 0}
                      onClick={() => void handleRestore(version)}
                    >
                      {restoringSha === version.sha ? 'Восстанавливаю…' : 'Восстановить'}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="button button-secondary"
                disabled={restoringSha !== null}
                onClick={() => setHistoryOpen(false)}
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
