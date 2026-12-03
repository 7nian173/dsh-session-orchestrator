/**
 * 外部平台虚拟角色（无 sessionId）的投递测试。
 *
 * 覆盖：真会话走 prompt 不受影响；外部角色走落盘 external-outbox；名字解析不投错；
 * 外部角色不被好友清扫误删。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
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

const root = await mkdtemp(join(tmpdir(), 'ext-peer-'))
const wsCwd = join(root, 'ws')
const extCwd = join(root, 'ext-ws')
await mkdir(join(root, 'inbox'), { recursive: true })
await mkdir(wsCwd, { recursive: true })
await mkdir(extCwd, { recursive: true })

const prompts = []
const registered = []
const sessions = new Map([['session-real', { header: { id: 'session-real', cwd: wsCwd } }]])
const controller = {
  async prompt(request) { prompts.push(request); return { ok: true } },
  async state() { return { running: false } },
  async resolveAgent(id) { return { agent: { id } } },
}
const persistence = { async stat(id) { return sessions.get(id) }, async list() { return [...sessions.values()] } }
const registry = { list() { return [] }, async resolveByPath(p) { return { id: 'ws', path: p } }, async archiveSession() {} }

await writeFile(
  join(root, 'friends.json'),
  JSON.stringify({
    'dsh-console-leader-plan': { sessionId: 'session-real', cwd: wsCwd, updatedAt: new Date(Date.now() - 3600e3).toISOString() },
    '豆包工作-console-工兵': { sessionId: 'external:doubao-dsh-console', cwd: extCwd, updatedAt: new Date(Date.now() - 3600e3).toISOString() },
  }),
  'utf8',
)

const ctx = {
  get: (key) => {
    if (key === 'sessionController') return controller
    if (key === 'sessionPersistence') return persistence
    if (key === 'workspaceRegistry') return registry
    if (key === 'tools') return { register: (def) => { registered.push(def); return () => {} } }
    if (key === 'commands') return { register: () => () => {} }
    if (key === 'connection') return { requestRejection: () => undefined }
    return undefined
  },
  on: () => () => {},
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}

apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false, allowCrossWorkspace: true, courierIntervalMs: 0 })

const submit = async (payload) => {
  const id = 'ext-' + randomUUID().slice(0, 8)
  await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
  const out = join(root, 'outbox', id + '.json')
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
  }
  return { ok: false, error: { code: 'TEST_TIMEOUT' } }
}

// 1) 真会话：仍然走 prompt
const realSend = await submit({
  action: 'mail_send', owner: 'lead', peer: 'dsh-console-leader-plan',
  type: 'S-PROGRESS', body: '真实会话投递', senderSessionId: 'session-real',
})
check('真会话 mail_send 仍走 prompt', realSend.ok === true && realSend.push && realSend.push.via === 'prompt', JSON.stringify(realSend.push || realSend.error))

// 2) 外部角色：不 prompt，落 external-outbox
prompts.length = 0
const extSend = await submit({
  action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
  type: 'T-ASSIGN', body: '外部虚拟角色投递',
})
check('外部角色 mail_send 成功', extSend.ok === true, JSON.stringify(extSend.error || extSend.ok))
check('外部角色不走 prompt', prompts.length === 0, String(prompts.length))
const outboxDir = join(extCwd, '.dsh-mail', 'external-outbox')
let outboxFiles = []
try { outboxFiles = await readdir(outboxDir) } catch {}
check('落在收信方 external-outbox', outboxFiles.length >= 1, JSON.stringify(outboxFiles))
let payload = null
if (outboxFiles.length > 0) payload = JSON.parse(await readFile(join(outboxDir, outboxFiles[0]), 'utf8'))
// 外部通道与真会话同构：推的是**索引**（mail_id + 信封路径），不注入正文。
// 正文在信封里，外部按路径去读——这样两边语义一致，也避免把 2KB 正文塞进提示。
check('外部投递带目标与 mail_id 索引', Boolean(payload) && payload.to === 'external:doubao-dsh-console' && /〔信箱·M-\d{8}-\d{4}〕/.test(payload.text || ''), JSON.stringify(payload && { to: payload.to, text: String(payload.text || '').slice(0, 40) }))
const envelopeDir = join(extCwd, '.dsh-mail', 'envelope')
let envelopeFiles = []
try { envelopeFiles = await readdir(envelopeDir) } catch {}
check('外部角色也留了信封副本', envelopeFiles.some((f) => f.endsWith('.to.md')), JSON.stringify(envelopeFiles))

// 3) session_tell 到外部角色：工具层直接执行（不经队列），所以直接调工具定义。
prompts.length = 0
const tellTool = registered.find((tool) => tool && tool.name === 'session_tell')
check('session_tell 已注册', Boolean(tellTool), registered.map((t) => t && t.name).join(','))
let extTell = null
if (tellTool) {
  extTell = await tellTool.execute({ name: '豆包工作-console-工兵', text: '口信测试' }, { agent: { id: 'session-real' }, signal: new AbortController().signal })
}
check('外部角色 session_tell 成功且走 external', Boolean(extTell) && extTell.ok === true && extTell.via === 'external', JSON.stringify(extTell && (extTell.error || { via: extTell.via })))
check('外部 session_tell 不调 prompt', prompts.length === 0, String(prompts.length))

// 3.5) 连发两封：第二封不能被 inflight 挡（外部角色永远不会「消费」，挡了就永久丢）
{
  const before = (await readdir(outboxDir).catch(() => [])).length
  const second = await submit({
    action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
    type: 'T-ASSIGN', body: '连发第二封',
  })
  const after = (await readdir(outboxDir).catch(() => [])).length
  check('连发第二封：不在途节流（deferred=false）', second.ok === true && !(second.push && second.push.deferred), JSON.stringify(second.push))
  check('连发第二封：真的多了一个落盘文件', after > before, before + ' -> ' + after)
  prompts.length = 0
}

// 3.6) 外部角色不会因为「没回执」被打成待办（它们永远不回执）
{
  const sent = await submit({
    action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
    type: 'S-PROGRESS', body: '超时豁免测试', timeoutMs: 1000,
  })
  await new Promise((r) => setTimeout(r, 1800))
  const table = JSON.parse(await readFile(join(root, 'friends.json'), 'utf8'))
  const idx = JSON.parse(await readFile(join(extCwd, '.dsh-mail', '_index.json'), 'utf8').catch(() => '{}'))
  const entry = sent && sent.mailId ? idx[sent.mailId] : null
  check('超时后外部角色信不转待办', !entry || entry.status !== 'blocked', JSON.stringify({ status: entry && entry.status, sent: sent && sent.mailId }))
}

// 3.7) 老信没有 pushedAt 时，也不能被判 ack 超时
//      （2026-12-04 实测：加了 && pushedAt 的条件 → 重启后 6 封老信集体变 blocked）
{
  const l = await submit({
    action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
    type: 'S-PROGRESS', body: '无 pushedAt 的老信', timeoutMs: 500,
  })
  // 手动抹掉 pushedAt，模拟重启前投递的老信
  const box = join(extCwd, '.dsh-mail')
  const led = JSON.parse(await readFile(join(box, '_letters.json'), 'utf8'))
  const rows = Array.isArray(led) ? led : led.letters || []
  const rec = rows.find((r) => r.id === l.mailId)
  if (rec) {
    delete rec.pushedAt
    await writeFile(join(box, '_letters.json'), JSON.stringify(led, null, 2), 'utf8')
  }
  await new Promise((r) => setTimeout(r, 1400))
  const after = JSON.parse(await readFile(join(box, '_letters.json'), 'utf8'))
  const rows2 = Array.isArray(after) ? after : after.letters || []
  const rec2 = rows2.find((r) => r.id === l.mailId)
  check('没有 pushedAt 的老信也不被判超时', rec2 && rec2.status !== 'blocked', String(rec2 && rec2.status))
}

// 3.8) 队列里的外部条目不能被「在途 ≤ 1」永远卡住
//      （2026-12-04 实测：5 条 migrated 条目 attempts 一直是 0，28 分钟没投）
{
  const sent = await submit({
    action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
    type: 'S-PROGRESS', body: '队列在途豁免测试', timeoutMs: 800,
  })
  await new Promise((r) => setTimeout(r, 1500))
  const box = join(extCwd, '.dsh-mail')
  const C = JSON.parse(await readFile(join(box, '_courier.json'), 'utf8'))
  const items = C.items || []
  const mine = items.filter((i) => i.mailId === sent.mailId)
  const stuck = mine.filter((i) => i.state === 'queued' && (i.attempts || 0) === 0)
  check('外部条目不会被在途门控卡在 queued', stuck.length === 0, JSON.stringify(mine.map((i) => ({ s: i.state, a: i.attempts }))))
}

// 3.9) 孤儿队列条目不得重复投递：信已 pushed 时，条目应被作废
//      （2026-12-04 实测：sweepAtStart 给 blocked 信补的条目，信变 pushed 后没人清）
//
// 注意：这里不能用 writeFile 直接改 _courier.json —— 插件内存里有缓存，
// 会被它覆盖回去，测试就永远看不到变化。改为走插件自己的入队路径（触发一次真实投递）。
{
  const sent = await submit({
    action: 'mail_send', owner: 'lead', peer: '豆包工作-console-工兵',
    type: 'S-PROGRESS', body: '孤儿条目测试', timeoutMs: 800,
  })
  await new Promise((r) => setTimeout(r, 1200))
  const box = join(extCwd, '.dsh-mail')
  const C2 = JSON.parse(await readFile(join(box, '_courier.json'), 'utf8'))
  const mine = (C2.items || []).filter((i) => i.mailId === sent.mailId)
  // 信已是 pushed，队列里不该留下 queued/held 的活跃条目
  const active = mine.filter((i) => i.state === 'queued' || i.state === 'held')
  check('已 pushed 的信不留活跃队列条目', active.length === 0, JSON.stringify(mine.map((i) => ({ s: i.state, r: i.retired }))))
}

async function readdirSafe(d) { try { const { readdir } = await import('node:fs/promises'); return await readdir(d) } catch { return [] } }

// 4) 外部角色不被好友清扫误删
await submit({ action: 'sweep_friends', force: true })
const tableAfter = JSON.parse(await readFile(join(root, 'friends.json'), 'utf8'))
check('外部角色没被好友清扫删掉', Boolean(tableAfter['豆包工作-console-工兵']), Object.keys(tableAfter).join(','))
check('真会话没被误删', Boolean(tableAfter['dsh-console-leader-plan']), Object.keys(tableAfter).join(','))

// 5) mail_friends 标出 external
const friends = await submit({ action: 'mail_friends' })
const extRow = (friends.friends || []).find((row) => row.name === '豆包工作-console-工兵')
check('mail_friends 标出 external:true', Boolean(extRow && extRow.external === true), JSON.stringify(extRow))
const realRow = (friends.friends || []).find((row) => row.name === 'dsh-console-leader-plan')
check('真会话不带 external 标记', Boolean(realRow && realRow.external === undefined), JSON.stringify(realRow))

console.log(lines.join('\n'))
console.log('')
console.log('外部虚拟角色测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
