/**
 * 定时任务随会话迁移 + 自查 的测试。
 *
 * 关键契约（已核 dsh-schedule 源码）：
 *   target 在 request.patch.target 里，不在顶层 —— 写顶层会静默无效。
 *   这条测试的核心价值就是「把 target 放错位置会被抓出来」。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { apply } from '../lib/index.js'

let failed = 0
const lines = []
const check = (name, ok, detail) => {
  lines.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
  if (!ok) failed += 1
}

const root = await mkdtemp(join(tmpdir(), 'sched-'))
const ws = join(root, 'ws')
await mkdir(join(root, 'inbox'), { recursive: true })
await mkdir(ws, { recursive: true })

// ── 假 schedule 服务：忠实记录 edit 的请求形状 ──
const edits = []
const tasks = [
  { id: 'S-1', title: '日总结', status: 'active', scheduledAt: '2026-12-05T01:00:00.000Z', target: { kind: 'session', sessionId: 'session-old' }, prompt: '写日总结' },
  { id: 'S-2', title: '周总结', status: 'active', scheduledAt: '2026-12-07T01:00:00.000Z', target: { kind: 'session', sessionId: 'session-old' }, prompt: '写周总结' },
  { id: 'S-3', title: '别人的任务', status: 'active', scheduledAt: '2026-12-05T02:00:00.000Z', target: { kind: 'session', sessionId: 'session-other' }, prompt: '别的' },
  { id: 'S-4', title: '新建会话型', status: 'active', scheduledAt: '2026-12-05T03:00:00.000Z', target: { kind: 'new_once', sessionId: 'session-reserved' }, prompt: 'new' },
  { id: 'S-5', title: '已结束', status: 'ended', scheduledAt: '2026-12-01T01:00:00.000Z', target: { kind: 'session', sessionId: 'session-old' }, prompt: 'x' },
]
const schedule = {
  async list({ offset = 0, limit = 100 }) {
    return { items: tasks.slice(offset, offset + limit), total: tasks.length }
  },
  async edit(request) {
    edits.push(JSON.parse(JSON.stringify(request)))
    const patch = request.patch || {}
    if (request.action === 'update' && Object.keys(patch).length === 0) {
      throw new Error('invalid_rule: An update patch requires at least one field.')
    }
    const t = tasks.find((x) => x.id === request.id)
    if (!t) return { id: request.id, code: 'schedule_not_found' }
    if (patch.target) t.target = patch.target
    return { id: request.id, code: 'schedule_updated', record: t }
  },
}

const sessions = new Map([
  ['session-old', { header: { id: 'session-old', cwd: ws } }],
  ['session-other', { header: { id: 'session-other', cwd: ws } }],
])
const persistence = {
  async stat(id) { return sessions.get(id) },
  async list() { return [...sessions.values()] },
}

const ctx = {
  get: (key) => {
    if (key === 'schedule') return schedule
    if (key === 'sessionPersistence') return persistence
    if (key === 'sessionController') return { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    if (key === 'workspaceRegistry') return { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    if (key === 'tools') return { register: () => () => {} }
    if (key === 'commands') return { register: () => () => {} }
    if (key === 'connection') return { requestRejection: () => undefined }
    return undefined
  },
  on: () => () => {},
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}
await writeFile(join(root, 'friends.json'), '{}', 'utf8')
apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false })

const submit = async (payload) => {
  const id = 'sc-' + randomUUID().slice(0, 8)
  await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
  const out = join(root, 'outbox', id + '.json')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
  }
  return { ok: false, error: { code: 'TEST_TIMEOUT' } }
}

// 1) 自查：先制造孤儿
sessions.delete('session-other')   // session-other 不存在了 → S-3 变孤儿
const sc1 = await submit({ action: 'schedule_selfcheck', callerSessionId: 'session-old' })
check('自查能发现孤儿任务', sc1.ok === true && sc1.healthy === false, JSON.stringify({ healthy: sc1.healthy, orphaned: (sc1.orphaned || []).map((o) => o.id) }))
check('孤儿里含 S-3（会话已不存在）', (sc1.orphaned || []).some((o) => o.id === 'S-3'), JSON.stringify((sc1.orphaned || []).map((o) => [o.id, o.reason])))
check('自己的任务不算孤儿', (sc1.mine || []).some((m) => m.id === 'S-1'), JSON.stringify((sc1.mine || []).map((m) => m.id)))
check('ended 任务不参与', !(sc1.orphaned || []).some((o) => o.id === 'S-5'), '')
check('new_once 不参与（不绑固定会话）', !(sc1.orphaned || []).some((o) => o.id === 'S-4'), '')

// 2) 健康时 healthy=true
sessions.set('session-other', { header: { id: 'session-other', cwd: ws } })
const sc2 = await submit({ action: 'schedule_selfcheck', callerSessionId: 'session-old' })
check('无孤儿时 healthy=true', sc2.healthy === true, JSON.stringify({ healthy: sc2.healthy, orphaned: (sc2.orphaned || []).length }))

// 3) 迁移：auto_succession 后任务应跟到新会话
{
  // 重置到干净状态
  sessions.clear()
  sessions.set('session-old', { header: { id: 'session-old', cwd: ws, agentPreset: 'sa-leader' } })
  for (const t of tasks) {
    if (t.id === 'S-1' || t.id === 'S-2') t.target = { kind: 'session', sessionId: 'session-old' }
  }
  edits.length = 0

  // 让 create 能造出新会话
  const suctx = ctx
  const origGet = suctx.get
  suctx.get = (key) => {
    if (key === 'sessionController') return {
      async prompt() { return { ok: true } },
      async state() { return { running: false } },
      async create() { return { sessionId: 'session-new' } },
      async resolveAgent(id) { return { agent: { id } } },
    }
    if (key === 'sessionPersistence') return {
      async stat(id) { return sessions.get(id) },
      async list() { return [...sessions.values()] },
    }
    if (key === 'agentPresets') return { async resolve(id) { return { id } }, presetForSession() { return 'sa-leader' } }
    return origGet(key)
  }
  const r2 = await mkdtemp(join(tmpdir(), 'sched2-'))
  await mkdir(join(r2, 'inbox'), { recursive: true })
  await writeFile(join(r2, 'friends.json'), '{}', 'utf8')
  apply(suctx, { dir: r2, dispatcher: true, pollMs: 50, sweepFriends: false, allowAgentCreateSession: true, autoSuccession: true })
  const submit2 = async (payload) => {
    const id = 'sm-' + randomUUID().slice(0, 8)
    await writeFile(join(r2, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
    const out = join(r2, 'outbox', id + '.json')
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
    }
    return { ok: false, error: { code: 'TEST_TIMEOUT' } }
  }
  const succ = await submit2({ action: 'auto_succession', callerSessionId: 'session-old' })
  check('交接成功', succ.ok === true, JSON.stringify(succ.error || succ.newSessionId))
  const mig = succ.schedules || {}
  check('迁移了 2 个任务', mig.migrated === 2, JSON.stringify({ migrated: mig.migrated, failed: mig.failed }))
  check('迁移后 S-1 指向新会话', tasks.find((t) => t.id === 'S-1').target.sessionId === 'session-new', JSON.stringify(tasks.find((t) => t.id === 'S-1').target))
  check('迁移后 S-2 指向新会话', tasks.find((t) => t.id === 'S-2').target.sessionId === 'session-new', JSON.stringify(tasks.find((t) => t.id === 'S-2').target))
  // 最关键：target 必须在 patch 里
  const okShape = edits.length > 0 && edits.every((e) => e.patch && e.patch.target)
  check('edit 请求把 target 放在 patch 里', okShape, JSON.stringify(edits.map((e) => Object.keys(e))))
  check('没有把 target 放在顶层', edits.every((e) => e.target === undefined), JSON.stringify(edits.map((e) => e.target)))
  await rm(r2, { recursive: true, force: true })
}

console.log(lines.join('\n'))
console.log('')
console.log('定时任务自查/迁移测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
