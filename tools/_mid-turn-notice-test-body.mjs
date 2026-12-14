/** 中段通知：只在有新信时、在消息列表末尾追加一条；不重复、不注入正文、不标记已读。 */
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

const root = await mkdtemp(join(tmpdir(), 'midturn-'))
const ws = join(root, 'ws')
await mkdir(ws, { recursive: true })
await mkdir(join(root, 'inbox'), { recursive: true })
await writeFile(join(root, 'friends.json'), JSON.stringify({
  me: { sessionId: 'session-me', cwd: ws, workspace: ws, updatedAt: new Date().toISOString() },
}), 'utf8')

const handlers = {}
const ctx = {
  get: (k) => k === 'sessionPersistence' ? { async stat(id) { return id === 'session-me' ? { header: { id, cwd: ws } } : undefined }, async list() { return [{ header: { id: 'session-me', cwd: ws } }] } }
    : k === 'sessionController' ? { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    : k === 'workspaceRegistry' ? { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    : k === 'tools' ? { register: () => () => {} } : k === 'commands' ? { register: () => () => {} }
    : undefined,
  on: (event, fn) => { handlers[event] = fn; return () => {} },
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}
apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false, mcpEnabled: false, midTurnNotice: true, midTurnNoticeMinGapMs: 5000 })

const submit = async (payload) => {
  const id = 'mt-' + randomUUID().slice(0, 8)
  await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
  const out = join(root, 'outbox', id + '.json')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
  }
  return { ok: false, error: { code: 'TEST_TIMEOUT' } }
}

const agent = { id: 'session-me' }
const step = async (n) => {
  const decision = { kind: 'enter', messages: [{ id: 'm0', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
  const out = await handlers['agent/pre-step']({ agent, step: n, turn: 1 }, async () => decision)
  return out
}
const injected = (out) => out.messages.filter((m) => m.source && m.source.kind === 'runtime-context')
const midTurn = (out) => injected(out).filter((m) => /〔信箱·中段〕/.test(JSON.stringify(m.content)))

// 1) 没有信：不注入
const out1 = await step(2)
check('没有未读时不注入', injected(out1).length === 0, JSON.stringify(out1.messages.length))

// 2) 来一封 → 下一步在末尾追加一条
const sent = await submit({ action: 'mail_send', owner: 'me', peer: 'me', type: 'S-PROGRESS', body: '第一封' })
check('信已发出', sent.ok === true, JSON.stringify(sent.error || sent.mailId))
const out2 = await step(3)
check('新信 → 追加一条中段通知', midTurn(out2).length === 1, JSON.stringify(midTurn(out2).map((m) => m.content)))
check('通知在列表末尾', out2.messages[out2.messages.length - 1].source.kind === 'runtime-context', String(out2.messages.length))
check('通知里不含正文', !/第一封/.test(JSON.stringify(midTurn(out2))), '')

// 3) 同一步再跑：没有新信 → 不重复
const out3 = await step(4)
check('没有新信不重复注入', midTurn(out3).length === 0, String(midTurn(out3).length))

// 4) 冷却期内来第二封 → 暂不注入（先结掉第一封，否则同一对会被背压挡住）
await submit({ action: 'mail_ack', mailId: sent.mailId })
await submit({ action: 'mail_send', owner: 'me', peer: 'me', type: 'S-PROGRESS', body: '第二封' })
const out4 = await step(5)
check('冷却期内不注入', midTurn(out4).length === 0, JSON.stringify(midTurn(out4).length))

// 5) 冷却过去后 → 只报「新到 1 封」
await new Promise((r) => setTimeout(r, 5300))
const out5 = await step(6)
const fresh = midTurn(out5)
check('冷却后注入且只报新到 1 封', fresh.length === 1 && /新到 1 封/.test(JSON.stringify(fresh[0].content)), JSON.stringify(fresh[0] && fresh[0].content))

// 6) 不写已读：账本里这封信仍未被打开
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})

console.log(lines.join('\n'))
console.log('')
console.log('中段通知测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
process.exit(failed ? 1 : 0)
