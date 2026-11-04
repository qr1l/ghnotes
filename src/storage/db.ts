import Dexie, { type EntityTable } from 'dexie'

// Локальное хранилище конспектов и картинок на Dexie (IndexedDB).
// Всё работает без интернета; GitHub используется только как транспорт
// для синхронизации (см. src/storage/sync.ts).

export interface TopicRecord {
  // Название темы — первичный ключ.
  name: string
  createdAt: string
}

export interface NoteRecord {
  // Уникальный путь вида "<тема>/<конспект>" — первичный ключ.
  path: string
  topic: string
  title: string
  // Содержимое note.json: { format, title, createdAt, updatedAt, snapshot }.
  data: NoteData
  // Локальная сессия tldraw (камера, текущий лист) — на GitHub не отправляется.
  session: unknown
  // SHA файла note.json на момент последней синхронизации (null — ещё не отправлялся).
  baseSha: string | null
  // Есть ли неотправленные правки.
  dirty: boolean
  updatedAt: string
}

export interface NoteData {
  format: number
  title: string
  createdAt: string
  updatedAt: string
  snapshot: unknown
}

export interface AssetRecord {
  // Имя файла: первые 16 символов SHA-256 + ".webp".
  name: string
  blob: Blob
  // Была ли картинка уже отправлена в GitHub.
  pushed: boolean
}

// Кэш списка конспектов из GitHub (для офлайн-режима).
export interface RemoteNoteRecord {
  // Путь вида "<тема>/<конспект>".
  path: string
  topic: string
  title: string
  // SHA файла note.json на GitHub.
  sha: string
}

// Отложенные удаления (когда нет интернета).
export interface PendingDeleteRecord {
  // Путь вида "<тема>/<конспект>" или "<тема>/" для темы.
  path: string
  kind: 'note' | 'topic'
  createdAt: string
}

// Индекс картинок из GitHub: имя файла → путь в репозитории.
// Нужен, чтобы `resolve` мог скачать картинку, которой нет локально,
// не зная, к какому конспекту она относится.
export interface RemoteAssetRecord {
  // Имя файла: первые 16 символов SHA-256 + ".webp".
  name: string
  // Путь вида "<тема>/<конспект>/assets/<имя>".
  path: string
}

class NotesDB extends Dexie {
  topics!: EntityTable<TopicRecord, 'name'>
  notes!: EntityTable<NoteRecord, 'path'>
  assets!: EntityTable<AssetRecord, 'name'>
  remoteNotes!: EntityTable<RemoteNoteRecord, 'path'>
  pendingDeletes!: EntityTable<PendingDeleteRecord, 'path'>
  remoteAssets!: EntityTable<RemoteAssetRecord, 'name'>

  constructor() {
    super('ghnotes')
    this.version(1).stores({
      notes: 'path, topic, updatedAt',
      assets: 'name'
    })
    this.version(2).stores({
      topics: 'name, createdAt',
      notes: 'path, topic, updatedAt',
      assets: 'name'
    })
    this.version(3).stores({
      topics: 'name, createdAt',
      notes: 'path, topic, updatedAt',
      assets: 'name',
      remoteNotes: 'path, topic',
      pendingDeletes: 'path'
    })
    // v4: индекс картинок из GitHub, чтобы resolve мог дотянуть недостающий blob.
    this.version(4).stores({
      topics: 'name, createdAt',
      notes: 'path, topic, updatedAt',
      assets: 'name',
      remoteNotes: 'path, topic',
      pendingDeletes: 'path',
      remoteAssets: 'name, path'
    })
  }
}

export const db = new NotesDB()
