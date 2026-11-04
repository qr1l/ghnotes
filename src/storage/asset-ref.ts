// Ссылки на картинки в снапшоте tldraw выглядят как "asset:<имя файла>".
// Константа и разбор вынесены отдельно, чтобы не было циклических импортов
// между sync.ts и assets.ts.
//
// Вид ассета в tldraw 5 лежит в `record.type` ("image" | "video" | "bookmark"),
// а в старых снапшотах — в `record.props.type` со значением "asset".
// Поддерживаем оба варианта, иначе картинки не находятся вообще.

export const ASSET_PREFIX = 'asset:'
export const LEGACY_ASSET_PREFIX = 'ghasset:'

interface LooseAssetRecord {
  typeName?: string
  type?: string
  props?: { type?: string; src?: unknown }
}

/** Возвращает имя файла картинки из src вида "asset:<имя>" (или null). */
export function assetNameFromSrc(src: unknown): string | null {
  if (typeof src !== 'string') return null
  if (!src.startsWith(ASSET_PREFIX)) return null
  const name = src.slice(ASSET_PREFIX.length)
  return name.length > 0 ? name : null
}

/** Похоже ли значение на запись ассета tldraw (в любом из форматов). */
export function isAssetRecord(record: unknown): record is LooseAssetRecord {
  if (!record || typeof record !== 'object') return false
  const r = record as LooseAssetRecord
  if (r.typeName !== undefined) return r.typeName === 'asset'
  return r.type === 'asset' || r.type === 'image' || r.type === 'video' || r.type === 'bookmark'
}

/** Картинка ли это (а не видео или закладка). */
export function isImageAssetRecord(record: unknown): boolean {
  if (!isAssetRecord(record)) return false
  const r = record as LooseAssetRecord
  return (r.type ?? r.props?.type) === 'image'
}

/** Имя файла картинки по записи ассета. */
export function assetNameFromRecord(record: unknown): string | null {
  if (!isImageAssetRecord(record)) return null
  return assetNameFromSrc((record as LooseAssetRecord).props?.src)
}
