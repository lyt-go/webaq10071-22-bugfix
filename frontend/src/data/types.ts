/** 工作台的记录、分页结果与操作回执。 */

export type EntryRow = {
  id: number
  status: string
  pending: boolean
  abnormal: boolean
  /** 记录级修订号：每次成功办理 +1，用来挡住另一个标签页里基于旧快照的办理。 */
  修订号?: number
  /** 最后一次真正落盘的动作与办理者，用于复查「实际哪个动作办结」。 */
  最后动作?: string
  办理时刻?: string
  办理窗口?: string
  [field: string]: string | number | boolean | undefined
}

/**
 * 跨模块交接规则。
 * - 按「原编号」精确关联，绝不用地址之类的共享字段做匹配，
 *   否则同地址的另一笔测量会被当成同一笔。
 */
export type HoldRule = {
  action: string
  source: string
  /** 目标记录里保存来源原编号的字段。 */
  target_field: string
  /** 来源记录里表示原编号的字段；同时允许用数字 id 兜底匹配。 */
  source_field: string
  /** 来源记录必须处于的状态，交接才算有效。 */
  source_status: string
  /** 来源记录已撤回时的提示。 */
  revoked_message: string
  /** 找不到来源记录时的提示。 */
  missing_message: string
  /** 来源记录尚未达到有效状态时的提示。 */
  pending_message: string
  /** 兼容旧字段：未提供 target_field/source_field 时按同名字段匹配。 */
  match_field?: string
}

export type ModuleMeta = {
  key: string
  name: string
  entity: string
  desc: string
  fields: string[]
  statuses: string[]
  actions: string[]
  actionTargets: Record<string, string>
  hold?: HoldRule | null
  metrics: string[]
}

export type PageResult = {
  items: EntryRow[]
  total: number
  page: number
  size: number
}

export type ActionResult = {
  ok: boolean
  message: string
  entryId?: number
  action?: string
  status?: string
  windowId?: string
}

export type OverviewResult = {
  cards: { label: string; value: number }[]
  modules: { name: string; created: number; pending: number; abnormal: number }[]
}

/** 一次阻塞交接的核对结果：阻塞单与来源加载序列是否仍对得上。 */
export type HandoffCheck = {
  blockId: number
  blockNo: string
  blockResource: string
  blockStatus: string
  sourceRef: string
  sourceId: number | null
  sourceStatus: string | null
  valid: boolean
  reason: string
  duplicateBlockIds: number[]
}
