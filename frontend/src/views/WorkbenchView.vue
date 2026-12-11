<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export" type="button" @click="exportRows">
          导出{{ meta.name }}清单
        </button>
        <button class="btn" type="button" @click="batchConfirm">
          批量提交确认
        </button>
        <button class="btn" type="button" @click="resetCurrentModule">
          重置本模块
        </button>
      </div>
    </header>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
      <article v-if="domainStats" class="stat-card">
        <span class="stat-label">性能等级</span>
        <strong class="stat-value" :class="perfClass">{{ perfLabel }}</strong>
      </article>
    </div>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <div v-if="domainStatsText" class="tr-summary" style="padding: 12px 16px; border-radius: 8px; margin-bottom: 12px;">
      <p style="margin: 0; font-size: 13px;">{{ domainStatsText }}</p>
    </div>

    <section v-if="handoffChecks.length" class="handoff-panel" data-testid="handoff-panel">
      <h3>交接核对</h3>
      <p class="page-desc">阻塞单按「加载序列原编号」逐条核对；同地址的另一笔测量不能顶替已撤回的原采样。</p>
      <table class="data-table">
        <thead>
          <tr><th>阻塞单</th><th>阻塞资源</th><th>当前状态</th><th>原编号</th><th>原采样状态</th><th>核对结果</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in handoffChecks" :key="item.blockId" :data-testid="`handoff-${item.blockId}`">
            <td>{{ item.blockNo || item.blockId }}</td>
            <td>{{ item.blockResource }}</td>
            <td>{{ item.blockStatus }}</td>
            <td>{{ item.sourceRef || '—' }}</td>
            <td>{{ item.sourceStatus || '—' }}</td>
            <td>
              <span :class="item.valid ? 'pass-tag' : 'fail-tag'">{{ item.valid ? '有效' : '无效' }}</span>
              <span class="handoff-reason">{{ item.reason }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </section>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
            <button
              v-if="meta.key === 'timeline'"
              class="link"
              type="button"
              :data-testid="`blockify-${row.id}`"
              @click="blockify(row)"
            >
              发起阻塞调查
            </button>
            <span v-if="row.办理窗口" class="row-meta" :data-testid="`meta-${row.id}`">
              修订 {{ row.修订号 ?? 0 }} · {{ row.最后动作 }} · {{ row.办理窗口 }}
            </span>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="noticeMessage" class="notice-text" data-testid="notice">{{ noticeMessage }}</span>
      <span v-if="errorMessage" class="error-text" data-testid="error">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

import {
  checkHandoff,
  createEntry,
  downloadEntries,
  listEntries,
  moduleMeta,
  runAction as applyAction,
  batchRunAction,
  resetModule,
  submitToBlock,
} from '@/api/local-service'
import { subscribeRows } from '@/data/local-store'
import type { EntryRow, HandoffCheck } from '@/data/types'
import { domainFor } from '@/domain'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const noticeMessage = ref('')
const handoffChecks = ref<HandoffCheck[]>([])
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})

const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])

const domainStats = computed(() => {
  try {
    const domain = domainFor(meta.key)
    if (typeof domain.calculateStats === 'function') {
      return domain.calculateStats(rows.value)
    }
    return null
  } catch {
    return null
  }
})

const domainStatsText = computed(() => {
  const ds = domainStats.value
  if (!ds) return ''
  const lines: string[] = []
  for (const [key, value] of Object.entries(ds)) {
    if (typeof value === 'number') {
      const label = key.replace(/([A-Z])/g, ' $1').trim()
        .replace(/^./, (s: string) => s.toUpperCase())
      lines.push(`${label}: ${Math.round(value)}`)
    } else if (typeof value === 'string' && value) {
      lines.push(`${key}: ${value}`)
    }
  }
  return lines.slice(0, 5).join(' ｜ ')
})

const perfLabel = computed(() => {
  const ds = domainStats.value as Record<string, unknown> | null
  if (!ds) return '—'
  try {
    const domain = domainFor(meta.key) as Record<string, unknown>
    if (typeof domain.classifyPerformance === 'function' && ds.avgLoadTime !== undefined) {
      const level = (domain.classifyPerformance as (v: number) => string)(ds.avgLoadTime as number)
      const labels: Record<string, string> = { excellent: '优秀', good: '良好', needs_improvement: '需改进', poor: '差' }
      return labels[level] ?? level
    }
    if (typeof domain.classifyLcpPerformance === 'function' && ds.avgLcpTime !== undefined) {
      return (domain.classifyLcpPerformance as (v: number) => string)(ds.avgLcpTime as number)
    }
    if (typeof domain.classifyFcpPerformance === 'function' && ds.avgFcpTime !== undefined) {
      return (domain.classifyFcpPerformance as (v: number) => string)(ds.avgFcpTime as number)
    }
  } catch { /* noop */ }
  return '—'
})

const perfClass = computed(() => {
  const label = perfLabel.value
  if (label === '优秀' || label === 'good') return 'pass-tag'
  if (label === '良好' || label === 'normal' || label === 'needs_improvement') return 'warn-tag'
  if (label === '差' || label === 'poor') return 'fail-tag'
  return ''
})

const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  noticeMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
    noticeMessage.value = `已导出${meta.name}清单，含修订号与办理动作`
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  noticeMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    noticeMessage.value = result.message
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  noticeMessage.value = ''
  try {
    // 带上页面看到的修订号：另一个窗口先办过的话这里会被拒绝，不会静默覆盖。
    const result = await applyAction(meta.key, Number(row.id), action, Number(row.修订号 ?? 0))
    if (!result.ok) throw new Error(result.message)
    noticeMessage.value = result.message
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  } finally {
    // 成功或需重办都以本机最新数据为准重新读取，不重新下载页面脚本。
    await reload()
  }
}

async function batchConfirm() {
  errorMessage.value = ''
  noticeMessage.value = ''
  try {
    const result = await batchRunAction(meta.key, '提交确认')
    noticeMessage.value = result.message
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '批量确认失败'
  }
}

async function blockify(row: EntryRow) {
  errorMessage.value = ''
  noticeMessage.value = ''
  try {
    const result = await submitToBlock(Number(row.id))
    if (!result.ok) throw new Error(result.message)
    noticeMessage.value = `${result.message}，编号 ${String(row['登记编号'] ?? '')}`
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '发起阻塞调查失败'
  }
}

async function resetCurrentModule() {
  if (confirm(`确定要重置${meta.name}模块为初始示例数据吗？`)) {
    resetModule(meta.key)
    noticeMessage.value = `${meta.name}已重置`
    await reload()
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
    handoffChecks.value = meta.hold ? checkHandoff(meta.key) : []
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

let unsubscribe: (() => void) | null = null

onMounted(() => {
  void reload()
  // 同一浏览器的另一个标签页写入后，本页直接读 localStorage 刷新列表，
  // 不整页跳转、不重新下载工作台脚本。
  unsubscribe = subscribeRows(() => { void reload() })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})
</script>