/**
 * archive_session 的队列层集成测试。
 *
 * 用桩 workspaceRegistry / sessionPersistence 走真实的 apply() + 队列 + dispatch，
 * 覆盖：拒绝归档自己、缺理由、目标不存在、已归档，以及成功路径的
 * 「归档 → 好友名立即释放 → 审计落盘」。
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

const root = await mkdtemp(join(tmpdir(), 'archive-sess-'))
const wsCwd = join(root, 'ws')
await mkdir(wsCwd, { recursive: true })
await mkdir(join(root, 'inbox'), { recursive: true })

const archived = new Set()
const sessions = new Map([
  ['session-a', { header: { id: 'session-a', cwd: wsCwd } }],
  ['session-b', { header: { id: 'session-b', cwd: wsCwd } }],
])

const registry = {
  list() {
    return [{ id: 'ws', path: wsCwd, title: 'ws', archivedSessionIds: [...archived] }]
  },
  async archiveSession(sessionId, options) {
    if (!sessions.has(sessionId)) throw new Error('no such session')
    archived.add(sessionId)
    calls.push({ sessionId, options })
  },
  async resolveByPath(path) {
    return { id: 'ws', path }
  },
}
const calls = []

const persistence = {
  async stat(id) {
    return sessions.get(id)
  },
  async list() {
    return [...sessions.values()].filter((row) => !archived.has(row.header.id))
  },
}

await writeFile(
  join(root, 'succession-pairs.json'),
  JSON.stringify({ 'session-a': { newId: 'session-b', at: new Date().toISOString() }, 'session-c': { newId: 'session-b', at: new Date().toISOString() } }),
  'utf8',
)
await writeFile(
  join(root, 'friends.json'),
  JSON.stringify({
    'A-role': { sessionId: 'session-a', cwd: wsCwd, updatedAt: new Date(Date.now() - 3600e3).toISOString() },
    'B-role': { sessionId: 'session-b', cwd: wsCwd, updatedAt: new Date().toISOString() },
  }),
  'utf8',
)

const ctx = {
  get: (key) => {
    if (key === 'sessionController') return { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    if (key === 'sessionPersistence') return persistence
    if (key === 'workspaceRegistry') return registry
    if (key === 'connection') return { requestRejection: () => undefined }
    if (key === 'tools') return { register: () => () => {} }
    if (key === 'commands') return { register: () => () => {} }
    return undefined
  },
  on: () => () => {},
  effect: (fn) => {
    const dispose = fn()
    return typeof dispose === 'function' ? dispose : () => {}
  },
}

apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false })

const submit = async (payload) => {
  const id = 'arch-' + randomUUID().slice(0, 8)
  await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, action: 'archive_session', ...payload }), 'utf8')
  const out = join(root, 'outbox', id + '.json')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try {
      return JSON.parse(await readFile(out, 'utf8'))
    } catch {
      await new Promise((r) => setTimeout(r, 40))
    }
  }
  return { ok: false, error: { code: 'TEST_TIMEOUT' } }
}

const codeOf = (value) => value && value.error && value.error.code

// 1) 拒绝归档自己
const selfRes = await submit({ sessionId: 'session-b', reason: 'x', callerSessionId: 'session-b' })
check('拒绝归档自己（CANNOT_ARCHIVE_SELF）', codeOf(selfRes) === 'CANNOT_ARCHIVE_SELF', JSON.stringify(codeOf(selfRes)))

// 2) 缺理由
const noReason = await submit({ sessionId: 'session-a', callerSessionId: 'session-b' })
check('缺理由被拒（BAD_REASON）', codeOf(noReason) === 'BAD_REASON', JSON.stringify(codeOf(noReason)))

// 3) 目标不存在
const missing = await submit({ sessionId: 'session-nope', reason: 'x', callerSessionId: 'session-b' })
check('目标不存在（TARGET_NOT_FOUND）', codeOf(missing) === 'TARGET_NOT_FOUND', JSON.stringify(codeOf(missing)))

// 3.5) 活着的会话没有 [旧] 标记、也没有配对 → 拒绝（授权漏洞的正面用例）
sessions.set('session-live', { header: { id: 'session-live', cwd: wsCwd } })
const liveDenied = await submit({ sessionId: 'session-live', reason: 'x', callerSessionId: 'session-b' })
check('未退役的活会话 → TARGET_NOT_MARKED_RETIRED', codeOf(liveDenied) === 'TARGET_NOT_MARKED_RETIRED', JSON.stringify(codeOf(liveDenied)))
check('被拒时未调用 archiveSession', !archived.has('session-live'), JSON.stringify([...archived]))

// 3.6) 跨工作区 → 拒绝
const otherCwd = join(root, 'other-ws')
await mkdir(otherCwd, { recursive: true })
sessions.set('session-other', { header: { id: 'session-other', cwd: otherCwd } })
const crossDenied = await submit({ sessionId: 'session-other', reason: 'x', callerSessionId: 'session-b' })
check('跨工作区 → CROSS_WORKSPACE_DENIED', codeOf(crossDenied) === 'CROSS_WORKSPACE_DENIED', JSON.stringify(codeOf(crossDenied)))

// 4) 成功路径
const ok = await submit({ sessionId: 'session-a', reason: '会话交接：上下文到顶，已交接给新会话', callerSessionId: 'session-b' })
check('归档成功返回 ok', ok.ok === true && ok.sessionId === 'session-a', JSON.stringify(ok.error || ok.sessionId))
check('归档调用透传 stopActivity 默认 true', calls.length === 1 && calls[0].options && calls[0].options.stopActivity === true, JSON.stringify(calls))
check('名字已立即释放（nameFreed）', ok.nameFreed === true, JSON.stringify(ok.nameFreed))
const friendsAfter = JSON.parse(await readFile(join(root, 'friends.json'), 'utf8'))
check('好友表里已没有 A-role', !('A-role' in friendsAfter), Object.keys(friendsAfter).join(','))
check('好友表仍保留 B-role', 'B-role' in friendsAfter, Object.keys(friendsAfter).join(','))

// 5) 审计落盘
check('返回 auditPath', typeof ok.auditPath === 'string' && ok.auditPath.length > 0, String(ok.auditPath))
let auditText = ''
try {
  auditText = await readFile(ok.auditPath, 'utf8')
} catch {}
check('审计文件在 _施工记录/会话交替/ 下', String(ok.auditPath || '').includes(join('_施工记录', '会话交替', '归档-')), String(ok.auditPath))
check('审计含目标会话与理由', auditText.includes('session-a') && auditText.includes('会话交接'), auditText.split('\n').slice(0, 6).join(' | '))
check('审计含调用方会话', auditText.includes('调用方会话') && auditText.includes('session-b'), '')
check('审计含授权依据', auditText.includes('授权依据'), '')

// 6) 重复归档
const again = await submit({ sessionId: 'session-a', reason: '再来一次', callerSessionId: 'session-b' })
check('重复归档（ALREADY_ARCHIVED）', codeOf(again) === 'ALREADY_ARCHIVED', JSON.stringify(codeOf(again)))

// 7) stopActivity:false 透传
sessions.set('session-c', { header: { id: 'session-c', cwd: wsCwd } })
calls.length = 0
const noStop = await submit({ sessionId: 'session-c', reason: 'y', callerSessionId: 'session-b', stopActivity: false })
check('stopActivity:false 透传', noStop.ok === true && calls[0] && calls[0].options.stopActivity === false, JSON.stringify(calls))

console.log(lines.join('\n'))
await rm(root, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
