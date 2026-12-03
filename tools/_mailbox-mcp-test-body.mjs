/** MCP 信箱 pick/reply 测试。核心：pickedAt 只读标记 + 找不到账本记录就跳过。 */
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

const root = await mkdtemp(join(tmpdir(), 'mcpmail-'))
const ws = join(root, 'ws'); const ext = join(root, 'ext')
await mkdir(join(root, 'inbox'), { recursive: true })
await mkdir(ws, { recursive: true }); await mkdir(ext, { recursive: true })

const friends = {}
await writeFile(join(root, 'friends.json'), JSON.stringify(friends), 'utf8')

const ctx = {
  get: (k) => k === 'sessionPersistence' ? { async stat() { return undefined }, async list() { return [] } }
    : k === 'sessionController' ? { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    : k === 'workspaceRegistry' ? { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    : k === 'tools' ? { register: () => () => {} } : k === 'commands' ? { register: () => () => {} }
    : k === 'connection' ? { requestRejection: () => undefined } : undefined,
  on: () => () => {}, effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}
apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false })

const submit = async (payload) => {
  const id = 'pm-' + randomUUID().slice(0, 8)
  await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
  const out = join(root, 'outbox', id + '.json')
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
  }
  return { ok: false, error: { code: 'TEST_TIMEOUT' } }
}

// 造一封真实的外部信：注册好友 + 发信
await writeFile(join(root, 'friends.json'), JSON.stringify({
  '豆包工作-console-工兵': { sessionId: 'external:test', cwd: ext, updatedAt: new Date().toISOString() },
}), 'utf8')
const sent = await submit({ action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵', type: 'T-ASSIGN', body: '给外部的一封信' })
check('外部信发成功', sent.ok === true, JSON.stringify(sent.error || sent.status))

const outbox = join(ext, '.dsh-mail', 'external-outbox')
const before = (await readdirSafe(outbox)).filter((f) => !f.startsWith('.') && f.endsWith('.json'))
check('落盘 1 个文件', before.length === 1, before.join(','))

// 1) pick：应返回这封，并写 pickedAt
const pick1 = await submit({ action: 'mailbox_pick', cwd: ext, client: 'test-client' })
check('pick 返回 1 封', pick1.ok === true && pick1.picked.length === 1, JSON.stringify({ ok: pick1.ok, n: (pick1.picked || []).length, skipped: pick1.skipped }))
check('pick 内容与信件一致', pick1.picked && pick1.picked[0] && pick1.picked[0].body.includes('给外部的一封信'), JSON.stringify(pick1.picked && pick1.picked[0] && pick1.picked[0].body))

check('pick 带出信封路径', Boolean(pick1.picked && pick1.picked[0] && pick1.picked[0].envelope && pick1.picked[0].envelope.endsWith('.to.md')), String(pick1.picked && pick1.picked[0] && pick1.picked[0].envelope))

// 2) 再 pick：不应重复返回
const pick2 = await submit({ action: 'mailbox_pick', cwd: ext, client: 'test-client' })
check('已取过的不再返回', pick2.ok === true && pick2.picked.length === 0, JSON.stringify({ n: (pick2.picked || []).length }))

// 3) 找个不存在账本记录的文件：应进 skipped，不返回内容
await writeFile(join(outbox, 'M-20991231-9999-123.json'), JSON.stringify({ to: 'x', text: '野文件', at: '2099-01-01T00:00:00Z' }), 'utf8')
const pick3 = await submit({ action: 'mailbox_pick', cwd: ext, client: 'test-client' })
const skip = (pick3.skipped || []).find((s) => s.mailId === 'M-20991231-9999')
check('账本里没有的信进 skipped', Boolean(skip), JSON.stringify(pick3.skipped))
check('跳过的信不返回内容', (pick3.picked || []).every((p) => p.mailId !== 'M-20991231-9999'), '')

// 4) reply：写进 inbox，不改信件状态
const reply = await submit({ action: 'mailbox_reply', mailId: 'M-20261204-0001', body: '我的结果', cwd: ext, client: 'test-client' })
check('reply 成功', reply.ok === true && reply.queued === true, JSON.stringify(reply))

// 5) 关键：pickedAt 写了，但 status 不变
const box = join(ext, '.dsh-mail')
const led = JSON.parse(await readFile(join(box, '_letters.json'), 'utf8'))
const rows = Array.isArray(led) ? led : led.letters || []
const rec = rows.find((r) => r.toSession === 'external:test')
check('pickedAt 已写入', Boolean(rec && rec.pickedAt), JSON.stringify({ pickedAt: rec && rec.pickedAt, pickedBy: rec && rec.pickedBy }))
check('pickedBy 记录客户端', rec && rec.pickedBy === 'test-client', String(rec && rec.pickedBy))
check('status 没被改动', rec && rec.status !== 'acked' && rec.status !== 'done', String(rec && rec.status))
check('deliveredAt 没被改动', !rec || !rec.deliveredAt, String(rec && rec.deliveredAt))
check('readAt 没被改动', !rec || !rec.readAt, String(rec && rec.readAt))

async function readdirSafe(d) {
  try { const { readdir } = await import('node:fs/promises'); return await readdir(d) } catch { return [] }
}

console.log(lines.join('\n'))
console.log('')
console.log('MCP 信箱 pick/reply 测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
