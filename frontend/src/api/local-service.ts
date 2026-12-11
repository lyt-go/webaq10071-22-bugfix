import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, commitRows, listRows, resetRows, saveAllRows, seedRows, windowId } from '@/data/local-store'
import type {
  ActionResult,
  EntryRow,
  HandoffCheck,
  HoldRule,
  ModuleMeta,
  OverviewResult,
  PageResult,
} from '@/data/types'
import { domainFor } from '@/domain'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

const ENTRY_NO_FIELD = '登记编号'

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  // 每次都从 localStorage 重新读取，另一个标签页刚登记的也不会漏。
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

/**
 * 登记编号按「模块前缀 + 全库最大流水号」生成，并跳过库中已占用的编号。
 * 两个标签页同时登记时会拿到不同编号，不会像原来那样各自算出同一个 id。
 */
function nextEntryNo(key: string, rows: EntryRow[]): string {
  const prefix = key.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4).padEnd(4, 'X')
  const used = new Set(
    rows.map((row) => String(row[ENTRY_NO_FIELD] ?? '').trim()).filter(Boolean),
  )
  let serial = 0
  for (const value of used) {
    const match = value.match(/(\d+)\s*$/)
    if (match) serial = Math.max(serial, Number(match[1]))
  }
  let candidate = ''
  do {
    serial += 1
    candidate = `${prefix}-${String(serial).padStart(4, '0')}`
  } while (used.has(candidate))
  return candidate
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `校验未通过：${missing.join('、')}` }
  }
  // 在写入前一刻才读取并编号：另一个标签页刚登记的数据也会被算进去。
  return commitRows(key, (rows) => {
    const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
    const suppliedNo = values[ENTRY_NO_FIELD]?.trim() ?? ''
    const entryNo = suppliedNo && !rows.some((row) => String(row[ENTRY_NO_FIELD] ?? '').trim() === suppliedNo)
      ? suppliedNo
      : nextEntryNo(key, rows)
    const entry: EntryRow = {
      id,
      ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
      [ENTRY_NO_FIELD]: entryNo,
      status: meta.statuses[0],
      pending: true,
      abnormal: false,
      修订号: 1,
    }
    return {
      rows: [...rows, entry],
      value: { ok: true, message: `${meta.entity}已登记（${entryNo}）`, entryId: id, status: entry.status } as ActionResult,
    }
  })
}

function holdMessage(hold: HoldRule, reason: 'revoked' | 'missing' | 'pending'): string {
  if (reason === 'revoked') return hold.revoked_message
  if (reason === 'pending') return hold.pending_message
  return hold.missing_message
}

/** 按「原编号」定位来源记录；不用地址等共享字段，避免同地址的另一笔测量被顶替。 */
function resolveSource(key: string, hold: HoldRule, row: EntryRow): { row: EntryRow | null; reason: 'ok' | 'missing' | 'pending' | 'revoked' } {
  const ref = String(row[hold.target_field] ?? row[hold.match_field ?? ''] ?? '').trim()
  const sourceRows = listRows(hold.source)
  const byRef = ref
    ? sourceRows.find((item) => String(item[hold.source_field] ?? item[hold.match_field ?? ''] ?? '').trim() === ref)
    : undefined
  const source = byRef ?? (/^\d+$/.test(ref) ? sourceRows.find((item) => Number(item.id) === Number(ref)) : undefined)
  if (!source) return { row: null, reason: 'missing' }
  if (source.status === '已撤回') return { row: source, reason: 'revoked' }
  if (source.status !== hold.source_status) return { row: source, reason: 'pending' }
  return { row: source, reason: 'ok' }
}

/**
 * 办理一个动作。
 * `expectedRevision` 是页面看到这条记录时的修订号；如果另一个窗口已经办理过，
 * 修订号会对不上，这次办理会被拒绝而不是静默覆盖。
 */
export function runAction(
  key: string,
  id: number,
  action: string,
  expectedRevision?: number,
): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    // 有效交接：按原编号在来源模块里定位，而不是在加载序列里按同地址宽松匹配。
    // 先做一次快速核对，让「已撤回」这类不需要竞争的结果尽早返回。
    const rows = listRows(key)
    const index = rows.findIndex((row) => Number(row.id) === id)
    if (index < 0) {
      return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
    }
    const link = String(rows[index][hold.target_field] ?? rows[index][hold.match_field ?? ''] ?? '').trim()
    if (!link) {
      return { ok: false, message: hold.missing_message }
    }
    const preview = resolveSource(key, hold, rows[index])
    if (preview.reason !== 'ok') {
      return { ok: false, message: `${holdMessage(hold, preview.reason)}${preview.row ? `（原编号 ${link} 当前「${preview.row.status}」）` : ''}` }
    }
  }

  if (!listRows(key).some((row) => Number(row.id) === id)) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  // 办理与校验都在写锁内基于最新数据完成：另一个窗口先办过或撤回了来源测量，
  // 这里会以最新状态为准拒绝，而不是按旧快照静默覆盖。
  return commitRows(key, (latest) => {
    const rejected = (message: string) => ({ rows: null, value: { ok: false, message } as ActionResult })
    const index = latest.findIndex((row) => Number(row.id) === id)
    if (index < 0) {
      return rejected(`没有找到编号为 ${id} 的${meta.entity}`)
    }
    const current = latest[index]
    const actualRevision = Number(current.修订号 ?? 0)
    if (expectedRevision !== undefined && expectedRevision !== actualRevision) {
      return rejected(`这条${meta.entity}已被另一个窗口办理（当前状态「${current.status}」，修订号 ${actualRevision}），请先重新读取`)
    }
    if (hold && action === hold.action) {
      const link = String(current[hold.target_field] ?? current[hold.match_field ?? ''] ?? '').trim()
      if (!link) {
        return rejected(hold.missing_message)
      }
      const source = resolveSource(key, hold, current)
      if (source.reason !== 'ok') {
        return rejected(`${holdMessage(hold, source.reason)}${source.row ? `（原编号 ${link} 当前「${source.row.status}」）` : ''}`)
      }
    }
    const lastStatus = meta.statuses[meta.statuses.length - 1]
    const updated: EntryRow = {
      ...current,
      status: target,
      pending: target !== lastStatus && target !== '已确认',
      abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
      修订号: actualRevision + 1,
      最后动作: action,
      办理时刻: new Date().toISOString(),
      办理窗口: windowId(),
    }
    const next = [...latest]
    next[index] = updated
    return {
      rows: next,
      value: {
        ok: true,
        message: `${meta.entity}已${action}，当前状态「${target}」（修订号 ${updated.修订号}）`,
        entryId: id,
        action,
        status: target,
        windowId: updated.办理窗口,
      } as ActionResult,
    }
  })
}

/** 批量办理：全部基于重新读取的最新数据，逐条仍然走同一套校验。 */
export function batchRunAction(key: string, action: string): { success: number; failed: number; message: string } {
  const rows = listRows(key)
  let success = 0
  let failed = 0

  for (const row of rows) {
    const result = runAction(key, Number(row.id), action, Number(row.修订号 ?? 0))
    if (result.ok) {
      success++
    } else {
      failed++
    }
  }
  return {
    success,
    failed,
    message: `批量${action}: 成功${success}条, 失败${failed}条`,
  }
}

export function batchConfirmAll(): { results: { key: string; name: string; confirmed: number; failed: number }[] } {
  const results: { key: string; name: string; confirmed: number; failed: number }[] = []
  for (const meta of MODULE_BY_KEY.values()) {
    const batch = batchRunAction(meta.key, '提交确认')
    results.push({
      key: meta.key,
      name: meta.name,
      confirmed: batch.success,
      failed: batch.failed,
    })
  }
  return { results }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

export function batchResetAll(): void {
  const next: Record<string, EntryRow[]> = {}
  for (const meta of MODULE_BY_KEY.values()) {
    next[meta.key] = seedRows(meta.key)
  }
  saveAllRows(next)
}

// ========== 交接核对 ==========

/** 列出所有阻塞单与原加载序列的交接核对结果，用于复查哪一笔测量有效。 */
/** 列出所有阻塞单与原加载序列的交接核对结果，用于复查哪一笔测量有效。 */
export function checkHandoff(key: string = 'block'): HandoffCheck[] {
  const meta = moduleMeta(key)
  const hold = meta.hold
  const rows = listRows(key)
  if (!hold) return []
  const blocksByRef = new Map<string, number[]>()
  for (const row of rows) {
    const ref = String(row[hold.target_field] ?? row[hold.match_field ?? ''] ?? '').trim()
    // 已撤回的阻塞单不占用原编号，不会影响仍有效的另一笔。
    if (!ref || row.status === '已撤回') continue
    blocksByRef.set(ref, [...(blocksByRef.get(ref) ?? []), Number(row.id)])
  }
  return rows.map((row) => {
    const ref = String(row[hold.target_field] ?? row[hold.match_field ?? ''] ?? '').trim()
    const source = resolveSource(key, hold, row)
    const withdrawn = row.status === '已撤回'
    const duplicates = ref && !withdrawn
      ? (blocksByRef.get(ref) ?? []).filter((id) => id !== Number(row.id))
      : []
    let reason = ''
    if (!ref) reason = hold.missing_message
    else if (withdrawn) reason = `阻塞单本身已撤回，不作为受理结果（原编号 ${ref} 仍为「${source.row?.status ?? '未找到'}」）`
    else if (source.reason === 'missing') reason = `${hold.missing_message}（原编号 ${ref}）`
    else if (source.reason === 'revoked') reason = `${hold.revoked_message}（原编号 ${ref}）`
    else if (source.reason === 'pending') reason = `${hold.pending_message}（原编号 ${ref} 当前「${source.row?.status}」）`
    else if (duplicates.length) reason = `同一原编号 ${ref} 已有多张阻塞单（${duplicates.join('、')}），只有实际受理的那一笔有效`
    else if (row.status !== '已确认') reason = `原编号 ${ref} 仍为「${source.row?.status}」，但本阻塞单尚未办理（当前「${row.status}」）`
    else reason = `原编号 ${ref} 仍为「${source.row?.status}」，交接有效`
    const valid = !withdrawn && row.status === '已确认' && source.reason === 'ok' && duplicates.length === 0
    return {
      blockId: Number(row.id),
      blockNo: String(row[ENTRY_NO_FIELD] ?? ''),
      blockResource: String(row['阻塞资源'] ?? ''),
      blockStatus: String(row.status),
      sourceRef: ref,
      sourceId: source.row ? Number(source.row.id) : null,
      sourceStatus: source.row ? String(source.row.status) : null,
      valid,
      reason,
      duplicateBlockIds: duplicates,
    }
  })
}

/**
 * 跨模块：从一条已确认的加载序列发起阻塞调查，生成指向该「原编号」的阻塞单。
 * 一个原编号只允许存在一张未撤回的阻塞单，同地址的另一笔测量不会被顺带占用。
 */
export function submitToBlock(timelineId: number): ActionResult {
  const timeline = listRows('timeline').find((row) => Number(row.id) === timelineId)
  if (!timeline) {
    return { ok: false, message: `没有找到编号为 ${timelineId} 的加载序列` }
  }
  if (timeline.status !== '已确认') {
    return { ok: false, message: `加载序列当前「${timeline.status}」，需为「已确认」才能提交阻塞清单` }
  }
  const ref = String(timeline[ENTRY_NO_FIELD] ?? '').trim()
  if (!ref) {
    return { ok: false, message: '该加载序列缺少登记编号，无法作为原编号交接' }
  }
  const existing = listRows('block').find(
    (row) => String(row['加载序列原编号'] ?? '').trim() === ref && row.status !== '已撤回',
  )
  if (existing) {
    return { ok: false, message: `原编号 ${ref} 已有阻塞单 ${String(existing[ENTRY_NO_FIELD] ?? existing.id)}，不能重复受理` }
  }
  const start = Number(timeline['起始时刻']) || 0
  const ready = Number(timeline['就绪时刻']) || 0
  const blockTime = Math.max(0, ready - start)
  const path = String(timeline['页面路径'] ?? '')
  return createEntry('block', {
    阻塞资源: path || `/page/${timelineId}`,
    阻塞类型: 'Network-blocking',
    阻塞时长: String(blockTime),
    加载序列原编号: ref,
    负责人: String(timeline['负责人'] ?? ''),
    生效版本: String(timeline['生效版本'] ?? ''),
    附注: `由加载序列 ${ref} 发起阻塞调查`,
  })
}

// ========== 导出 ==========

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

/** 导出用到的列：业务字段 + 状态 + 修订号，另加阻塞单的来源原编号核对结果。 */
function exportColumns(meta: ModuleMeta): string[] {
  const base = ['id', ...meta.fields, 'status', '修订号', '最后动作', '办理时刻']
  if (meta.hold?.source_field) base.push('来源原编号状态')
  return base
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const checks = meta.hold ? new Map(checkHandoff(key).map((c) => [c.blockId, c])) : null
  const header = exportColumns(meta)
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    const check = checks?.get(Number(row.id))
    const values: unknown[] = [
      row.id,
      ...meta.fields.map((field) => row[field] ?? ''),
      row.status,
      row.修订号 ?? 0,
      row.最后动作 ?? '',
      row.办理时刻 ?? '',
    ]
    if (meta.hold?.source_field) values.push(check ? (check.valid ? '有效' : check.reason) : '未核对')
    lines.push(values.map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ========== 跨模块操作 ==========

export interface CrossModuleReport {
  generatedAt: string
  totalModules: number
  totalEntries: number
  moduleSummaries: {
    key: string
    name: string
    total: number
    pending: number
    confirmed: number
    abnormal: number
  }[]
}

export function generateCrossModuleReport(): CrossModuleReport {
  const data = allRows()
  const summaries = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = data[meta.key] ?? []
    return {
      key: meta.key,
      name: meta.name,
      total: entries.length,
      pending: entries.filter((r) => r.pending).length,
      confirmed: entries.filter((r) => r.status === '已确认').length,
      abnormal: entries.filter((r) => r.abnormal).length,
    }
  })
  return {
    generatedAt: new Date().toISOString(),
    totalModules: summaries.length,
    totalEntries: summaries.reduce((s, m) => s + m.total, 0),
    moduleSummaries: summaries,
  }
}

export function downloadCrossModuleReport(): void {
  const report = generateCrossModuleReport()
  const json = JSON.stringify(report, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `cross-module-report-${Date.now()}.json`
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ========== JSON 批量导出 ==========

export interface FullExportData {
  exportVersion: number
  exportedAt: string
  repo: string
  modules: Record<string, EntryRow[]>
  meta: { key: string; name: string; entity: string }[]
}

export function exportAllJson(): FullExportData {
  const data = allRows()
  return {
    exportVersion: 2,
    exportedAt: new Date().toISOString(),
    repo: 'load-timeline',
    modules: data,
    meta: [...MODULE_BY_KEY.values()].map((m) => ({ key: m.key, name: m.name, entity: m.entity })),
  }
}

export function downloadAllJson(): void {
  const exportData = exportAllJson()
  const json = JSON.stringify(exportData, null, 2)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `full-export-load-timeline-${Date.now()}.json`
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ========== 数据导入与校验 ==========

export interface ImportResult {
  ok: boolean
  importedModules: number
  importedEntries: number
  skippedEntries: number
  errors: string[]
}

function validateImportModule(key: string, rows: unknown[]): string[] {
  const errors: string[] = []
  if (!MODULE_BY_KEY.has(key)) {
    errors.push(`模块 ${key} 未在系统中登记`)
    return errors
  }
  if (!Array.isArray(rows)) {
    errors.push(`模块 ${key} 的数据格式无效，需要数组`)
    return errors
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] as Record<string, unknown>
    if (!row || typeof row !== 'object') {
      errors.push(`模块 ${key} 第${i + 1}条数据格式无效`)
      continue
    }
    if (typeof row.id !== 'number') {
      errors.push(`模块 ${key} 第${i + 1}条缺少有效id`)
    }
  }
  return errors
}

function sanitizeRow(row: Record<string, unknown>): EntryRow {
  return {
    id: typeof row.id === 'number' ? row.id : 0,
    status: typeof row.status === 'string' ? row.status : '草稿',
    pending: typeof row.pending === 'boolean' ? row.pending : true,
    abnormal: typeof row.abnormal === 'boolean' ? row.abnormal : false,
    修订号: typeof row.修订号 === 'number' ? row.修订号 : 0,
    ...row,
  }
}

export function importFromJson(jsonStr: string): ImportResult {
  const result: ImportResult = {
    ok: false,
    importedModules: 0,
    importedEntries: 0,
    skippedEntries: 0,
    errors: [],
  }
  try {
    const parsed = JSON.parse(jsonStr)
    if (!parsed || typeof parsed !== 'object') {
      result.errors.push('JSON数据格式无效')
      return result
    }
    const modules = (parsed.modules ?? parsed) as Record<string, unknown>
    // 以文件内容为准整库合并，避免漏掉另一个标签页刚写入的模块。
    const next = allRows()

    for (const [key, rows] of Object.entries(modules)) {
      const validationErrors = validateImportModule(key, rows as unknown[])
      if (validationErrors.length > 0) {
        result.errors.push(...validationErrors)
        result.skippedEntries += Array.isArray(rows) ? (rows as unknown[]).length : 0
        continue
      }
      const existing = next[key] ?? []
      // 同 id 的已存在记录保留本机受理结果；只补入真正新的记录。
      const existingIds = new Set(existing.map((r) => r.id))
      const sanitizedRows = (rows as Record<string, unknown>[]).map(sanitizeRow)
      const newRows = sanitizedRows.filter((r) => !existingIds.has(r.id))
      next[key] = [...existing, ...newRows]
      result.importedModules++
      result.importedEntries += newRows.length
    }
    saveAllRows(next)
    result.ok = result.errors.length === 0
  } catch (err) {
    result.errors.push(`JSON解析异常: ${err instanceof Error ? err.message : String(err)}`)
  }
  return result
}

// ========== 增强导出 ==========

export function downloadCrossModuleCsv(): void {
  const data = allRows()
  const header = ['模块', 'ID', '状态', '待处理', '异常', '修订号', '最后动作', '办理时刻']
  const lines = [header.map(csvCell).join(',')]
  for (const [key, rows] of Object.entries(data)) {
    const meta = MODULE_BY_KEY.get(key)
    const name = meta?.name ?? key
    for (const row of rows) {
      lines.push([
        name,
        row.id,
        String(row.status),
        row.pending ? '是' : '否',
        row.abnormal ? '是' : '否',
        row.修订号 ?? 0,
        row.最后动作 ?? '',
        row.办理时刻 ?? '',
      ].map(csvCell).join(','))
    }
  }
  const blob = new Blob([`﻿${lines.join('\n')}`], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `all-modules-summary-${Date.now()}.csv`
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ========== 跨模块统计 ==========

export interface PageLoadAggregation {
  pagePath: string
  timelineCount: number
  dnsCount: number
  tcpCount: number
  sslCount: number
  ttfbAvg: number
  fcpAvg: number
  lcpAvg: number
  ttiAvg: number
}

export function aggregateByPagePath(): PageLoadAggregation[] {
  const data = allRows()
  const map = new Map<string, {
    timelineCount: number; dnsCount: number; tcpCount: number; sslCount: number
    ttfbSum: number; ttfbCount: number; fcpSum: number; fcpCount: number
    lcpSum: number; lcpCount: number; ttiSum: number; ttiCount: number
  }>()

  const getOrCreate = (key: string) => {
    if (!map.has(key)) {
      map.set(key, {
        timelineCount: 0, dnsCount: 0, tcpCount: 0, sslCount: 0,
        ttfbSum: 0, ttfbCount: 0, fcpSum: 0, fcpCount: 0,
        lcpSum: 0, lcpCount: 0, ttiSum: 0, ttiCount: 0,
      })
    }
    return map.get(key)!
  }

  for (const row of data.timeline ?? []) {
    const path = String(row['页面路径'] ?? '未知')
    getOrCreate(path).timelineCount++
  }
  for (const row of data.ttfb ?? []) {
    const path = String(row['请求URL'] ?? '').split('/').slice(0, 3).join('/') || '未知'
    const bucket = getOrCreate(path)
    bucket.ttfbSum += Number(row['TTFB毫秒']) || 0
    bucket.ttfbCount++
  }
  for (const row of data.fcp ?? []) {
    const path = String(row['绘制元素'] ?? '').split('/').slice(0, 3).join('/') || '未知'
    const bucket = getOrCreate(path)
    bucket.fcpSum += Number(row['绘制时刻']) || 0
    bucket.fcpCount++
  }
  for (const row of data.lcp ?? []) {
    const path = String(row['元素标签'] ?? '').split('/').slice(0, 3).join('/') || '未知'
    const bucket = getOrCreate(path)
    bucket.lcpSum += Number(row['呈现时刻']) || 0
    bucket.lcpCount++
  }
  for (const row of data.tti ?? []) {
    const path = String(row['就绪时刻'] ?? '').split('/').slice(0, 3).join('/') || '未知'
    const bucket = getOrCreate(path)
    bucket.ttiSum += Number(row['就绪时刻']) || 0
    bucket.ttiCount++
  }

  return Array.from(map.entries())
    .map(([path, d]) => ({
      pagePath: path,
      timelineCount: d.timelineCount,
      dnsCount: d.dnsCount,
      tcpCount: d.tcpCount,
      sslCount: d.sslCount,
      ttfbAvg: d.ttfbCount > 0 ? Math.round(d.ttfbSum / d.ttfbCount) : 0,
      fcpAvg: d.fcpCount > 0 ? Math.round(d.fcpSum / d.fcpCount) : 0,
      lcpAvg: d.lcpCount > 0 ? Math.round(d.lcpSum / d.lcpCount) : 0,
      ttiAvg: d.ttiCount > 0 ? Math.round(d.ttiSum / d.ttiCount) : 0,
    }))
    .sort((a, b) => b.timelineCount - a.timelineCount)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
