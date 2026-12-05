// mail_read / openedAt 的独立测试（阶段 1：状态工程化第一步）。
//
// 验收标准（对齐改造计划）：
//   1. mail_inbox 拉取只记「看过摘要」（inbox-pull），不产生 openedAt
//   2. mail_read 记 openedAt + openedBy（仅收信方本人）；readAt 升级为 read-tool
//   3. 发信方/第三者读正文不留痕；openedAt 只增不改
//   4. mail_status 暴露 openedAt/openedBy，readState 出现 opened-unanswered
//   5. 索引卡与催收卡不再给文件路径，指引改为 mail_read；inbox 行不再带 path
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const root = join(process.cwd(), '_tmp', 'mail-read-test')
await rm(root, { recursive: true, force: true })
await mkdir(root, { recursive: true })

const lines = []
let failed = 0
const check = (name, ok, detail) => {
  lines.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
  if (!ok) failed += 1
}

const wsA = join(root, 'ws-a')
const wsB = join(wsA, 'nested-b')
await mkdir(wsB, { recursive: true })

const registered = []
const prompts = []
const effects = []
const sessions = {
  'session-a': { header: { id: 'session-a', cwd: wsA } },
  'session-b': { header: { id: 'session-b', cwd: wsB } },
  'session-b2': { header: { id: 'session-b2', cwd: join(wsB, 'b2') } },
}
const controller = {
  async prompt(request) {
    prompts.push(request)
    return { ok: true, messageId: 'test-' + prompts.length }
  },
  async state() {
    return { running: false, active: false }
  },
}
const ctx = {
  logger: { info() {}, warn() {}, error() {}, debug() {} },
  on() {},
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') effects.push(dispose)
    return dispose
  },
  get(name) {
    if (name === 'tools') return { register(d) { registered.push(d); return () => {} } }
    if (name === 'sessionPersistence') {
      return {
        async stat(id) { return sessions[id] || null },
        async list() { return Object.values(sessions) },
      }
    }
    if (name === 'sessionController') return controller
    if (name === 'connection') return { on() {}, requestRejection() { return undefined } }
    return undefined
  },
  plugin() {},
  emit() {},
  async start() {},
}

const dir = join(root, 'run')
await mkdir(dir, { recursive: true })
await writeFile(
  join(dir, 'friends.json'),
  JSON.stringify({
    a: { sessionId: 'session-a', cwd: wsA },
    b: { sessionId: 'session-b', cwd: wsB },
    b2: { sessionId: 'session-b2', cwd: join(wsB, 'b2') },
  }),
  'utf8',
)
apply(ctx, { dir, pollMs: 100, toolTimeoutMs: 5000 })
const tool = (name) => registered.find((entry) => entry && entry.name === name)
const exec = (sessionId) => ({ agent: { id: sessionId } })

const mailSend = tool('mail_send')
const mailInbox = tool('mail_inbox')
const mailRead = tool('mail_read')
const mailStatus = tool('mail_status')

check('mail_read 工具已注册', Boolean(mailRead), registered.map((t) => t.name).filter((n) => n.startsWith('mail')).join(', '))

// A → B 发一封普通信
const sent = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '这是需要读的正文内容。' },
  exec('session-a'),
)
check('发信成功', sent.ok === true && sent.mailId, JSON.stringify({ status: sent.status }))
const mailId = sent.mailId

// B 先拉摘要：inbox-pull，不得产生 openedAt
const inbox1 = await mailInbox.execute({}, exec('session-b'))
const row1 = (inbox1.rows || []).find((r) => r.mailId === mailId)
check('mail_inbox 能看到这封信', Boolean(row1), JSON.stringify(row1))
check('inbox 行不再带文件路径', row1 && !('path' in row1), row1 && JSON.stringify(Object.keys(row1)))
check('inbox 行带 opened 标记', row1 && row1.opened === false, row1 && String(row1.opened))
const status1 = await mailStatus.execute({ mailId, owner: 'a' }, exec('session-a'))
const rowS1 = (status1.rows || []).find((r) => r.mailId === mailId)
check(
  '拉取后 readState=read-unanswered（in-turn 之外本人来拉）',
  rowS1 && rowS1.readState === 'read-unanswered',
  rowS1 && JSON.stringify({ readState: rowS1.readState, readSource: rowS1.readSource }),
)
check('拉取后没有 openedAt', rowS1 && !rowS1.openedAt, rowS1 && JSON.stringify({ openedAt: rowS1.openedAt }))

// 第三者（同工作区另一个会话）读正文：拿得到 body，不留痕
const read3 = await mailRead.execute({ mailId }, exec('session-b2'))
check('第三者拿得到正文', read3.ok === true && typeof read3.body === 'string' && read3.body.includes('需要读的正文'), JSON.stringify({ ok: read3.ok, bodyLen: read3.body && read3.body.length }))
check('第三者读不记 opened', read3.opened === false && !read3.openedAt, JSON.stringify({ opened: read3.opened, openedAt: read3.openedAt }))

// 发信方复查自己的信：同样不留痕
const readSelf = await mailRead.execute({ mailId }, exec('session-a'))
check('发信方复查不留 opened', readSelf.opened === false && !readSelf.openedAt, JSON.stringify({ opened: readSelf.opened }))

// 收信方本人读正文：记 openedAt + openedBy，readAt 升级为 read-tool
const read1 = await mailRead.execute({ mailId }, exec('session-b'))
check('收信方读正文 ok', read1.ok === true, JSON.stringify({ ok: read1.ok }))
check('openedAt 已记录', read1.opened === true && Boolean(read1.openedAt), JSON.stringify({ openedAt: read1.openedAt }))
check('readState=opened-unanswered', read1.readState === 'opened-unanswered', read1.readState)
check('带 ack 提示（未表态）', Boolean(read1.hint), read1.hint)

const openedOnce = read1.openedAt
const read2 = await mailRead.execute({ mailId }, exec('session-b'))
check('openedAt 只增不改（重复读不刷新）', read2.openedAt === openedOnce, JSON.stringify({ first: openedOnce, second: read2.openedAt }))
check('重复读无重复提示？仍有 hint（未 ack）', Boolean(read2.hint), read2.hint)

const status2 = await mailStatus.execute({ mailId, owner: 'a' }, exec('session-a'))
const rowS2 = (status2.rows || []).find((r) => r.mailId === mailId)
check('mail_status 暴露 openedAt/openedBy', rowS2 && rowS2.openedAt === openedOnce && rowS2.openedBy === 'session-b', JSON.stringify({ openedAt: rowS2 && rowS2.openedAt, openedBy: rowS2 && rowS2.openedBy }))
check(
  'mail_status readState=opened-unanswered',
  rowS2 && rowS2.readState === 'opened-unanswered',
  rowS2 && rowS2.readState,
)
check(
  'readAt 被 read-tool 升级（不会被降级）',
  rowS2 && rowS2.readSource === 'read-tool',
  rowS2 && rowS2.readSource,
)

// 索引卡：不发路径，指引 mail_read；首行 MARK 保持原样
const card = (prompts.find((p) => /〔信箱·/.test(p && p.content && p.content[0] && p.content[0].text) || '') || {}).content
check('索引卡已投出（steer/queue 至少一条）', Boolean(card), prompts.map((p) => p.mode).join(','))
const cardText = card && card[0] && card[0].text
check('索引卡首行是原样标记', Boolean(cardText && cardText.startsWith('〔信箱·' + mailId)), cardText && cardText.split('\n')[0])
check('索引卡指引 mail_read 而非文件路径', Boolean(cardText && cardText.includes('mail_read') && !cardText.includes('正文 ')), cardText && cardText.split('\n')[1])

// ack 后 readState=acknowledged 压过 opened
const ack = await tool('mail_ack').execute({ mailId, receipt: '已读已处理' }, exec('session-b'))
check('ack 结案成功', ack.ok === true, JSON.stringify({ ok: ack.ok }))
const status3 = await mailStatus.execute({ mailId, owner: 'a' }, exec('session-a'))
const rowS3 = (status3.rows || []).find((r) => r.mailId === mailId)
check('ack 后 readState=acknowledged（压过 opened）', rowS3 && rowS3.readState === 'acknowledged', rowS3 && rowS3.readState)

for (const dispose of effects) {
  try {
    dispose()
  } catch {}
}
await rm(root, { recursive: true, force: true })

console.log(lines.join('\n'))
console.log('---')
console.log(failed === 0 ? 'mail-read-test 通过' : 'mail-read-test 失败 ' + failed + ' 项')
process.exit(failed === 0 ? 0 : 1)
