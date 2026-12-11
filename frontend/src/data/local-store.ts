import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
const STORAGE_KEY = 'load-timeline:entries'
// 每次落盘自增的整库版本，用来识别另一个标签页是否已经写过。
const REVISION_KEY = 'load-timeline:revision'
// 同一浏览器里每个标签页的实例编号，写进记录便于复查「哪个窗口办结」。
const WINDOW_KEY = 'load-timeline:window-id'

const CHANGE_EVENT = 'load-timeline:changed'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function hasStorage(): boolean {
  return typeof window !== 'undefined' && !!window.localStorage
}

function emptyRows(): Record<string, EntryRow[]> {
  return clone(SEED_ROWS)
}

/** 每次都以 localStorage 为准重新读取，绝不再用模块级缓存整库覆盖写。 */
function readStorage(): Record<string, EntryRow[]> {
  const fallback = emptyRows()
  if (!hasStorage()) {
    return fallback
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    // 已有模块（含被清空的模块）以真实存储为准，示例数据只补缺失模块。
    return { ...fallback, ...parsed }
  } catch {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
}

export function allRows(): Record<string, EntryRow[]> {
  return readStorage()
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

/** 整库写入（导入/重置全部等场景）。会刷新版本并广播变更。 */
export function saveAllRows(next: Record<string, EntryRow[]>): void {
  acquireLock()
  try {
    writeAllRows(next)
  } finally {
    releaseLock()
  }
}

/** 真正落盘；写锁的获取与释放由调用方负责。 */
function writeAllRows(next: Record<string, EntryRow[]>): void {
  if (!hasStorage()) return
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  window.localStorage.setItem(REVISION_KEY, String(revision() + 1))
  // 同一个标签页里的其他页面/组件也要知道数据变了。
  notifyChanged()
}

// 一个简单的整库写锁：登记/办理期间持有，避免两个标签页读到同一份旧数据后互相覆盖。
const LOCK_KEY = 'load-timeline:write-lock'
const LOCK_TTL = 1500
const TAB_ID = `tab-${Math.random().toString(36).slice(2, 10)}`
let heldLock = false

function lockIsStale(now: number): boolean {
  if (!hasStorage()) return false
  const raw = window.localStorage.getItem(LOCK_KEY)
  if (!raw) return true
  try {
    const lock = JSON.parse(raw) as { owner: string; at: number }
    return lock.owner === TAB_ID ? false : now - lock.at > LOCK_TTL
  } catch {
    return true
  }
}

function acquireLock(): void {
  if (!hasStorage()) return
  const now = Date.now()
  for (let attempt = 0; attempt < 3; attempt++) {
    if (lockIsStale(now)) {
      window.localStorage.setItem(LOCK_KEY, JSON.stringify({ owner: TAB_ID, at: now }))
      const raw = window.localStorage.getItem(LOCK_KEY)
      try {
        if (raw && (JSON.parse(raw) as { owner: string }).owner === TAB_ID) {
          heldLock = true
          return
        }
      } catch { /* retry */ }
    }
  }
}

function releaseLock(): void {
  if (heldLock && hasStorage()) {
    window.localStorage.removeItem(LOCK_KEY)
  }
  heldLock = false
}

/**
 * 只替换一个模块。
 * 读取-修改-写入整库，但读取发生在写入前一刻，因此不会把另一个标签页
 * 同时登记的其他模块数据覆盖掉。
 */
export function saveRows(key: string, rows: EntryRow[]): void {
  commitRows(key, () => ({ rows, value: undefined }))
}

/**
 * 原子地修改一个模块：回调拿到写入前一刻的真实数据，返回新数组。
 * 用于登记/办理这类「基于当前状态再改」的操作，避免沿用旧快照。
 * 返回 null 表示本次不落盘。
 */
export function commitRows<T>(key: string, compute: (rows: EntryRow[]) => { rows: EntryRow[] | null; value: T }): T {
  acquireLock()
  try {
    const current = allRows()
    const { rows, value } = compute(current[key] ?? [])
    if (rows !== null) {
      writeAllRows({ ...current, [key]: rows })
    }
    return value
  } finally {
    releaseLock()
  }
}

export function resetRows(key: string): EntryRow[] {
  const rows = seedRows(key)
  saveRows(key, rows)
  return rows
}

/** 某模块的初始示例数据副本（不落盘）。 */
export function seedRows(key: string): EntryRow[] {
  return clone(SEED_ROWS[key] ?? [])
}

export function storageKey(): string {
  return STORAGE_KEY
}

export function revision(): number {
  if (!hasStorage()) return 0
  return Number(window.localStorage.getItem(REVISION_KEY)) || 0
}

export function windowId(): string {
  if (!hasStorage()) return 'no-window'
  let id = window.localStorage.getItem(WINDOW_KEY)
  if (!id) {
    id = `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    window.localStorage.setItem(WINDOW_KEY, id)
  }
  return id
}

function notifyChanged(): void {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { revision: revision() } }))
}

/**
 * 订阅数据变更：本标签页写入会立刻通知；另一个标签页写入会通过
 * storage 事件到达这里。回调里应重新读取 localStorage 并核对。
 */
export function subscribeRows(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === REVISION_KEY) listener()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener(CHANGE_EVENT, listener)
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener(CHANGE_EVENT, listener)
  }
}
