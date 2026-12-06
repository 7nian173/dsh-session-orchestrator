// expects 字段 + 自动结案测试（阶段 2：状态工程化）。
//
// 验收标准（对齐改造计划 / xlsx 步骤 2）：
//   1. 不填 expects → 旧式行为（按 ack 处理），读正文不结案
//   2. expects=none → 收信方读正文即自动结案（autoSettled），背压名额当场释放
//   3. 发信方/第三者读 expects=none 的信不结案
//   4. S-PROGRESS + expects=decision 被拒（类型与意图自洽校验）
//   5. expects 非法值被拒
//   6. mail_status 暴露 expects；索引卡标注「仅告知」
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const root = join(process.cwd(), '_tmp', 'mail-expects-test')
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
  }),
  'utf8',
)
apply(ctx, { dir, pollMs: 100, toolTimeoutMs: 5000 })
const tool = (name) => registered.find((entry) => entry && entry.name === name)
const exec = (sessionId) => ({ agent: { id: sessionId } })

const mailSend = tool('mail_send')
const mailRead = tool('mail_read')
const mailStatus = tool('mail_status')

// ── 1. 不填 expects：旧式行为 ──
const plain = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '普通进度信，不声明 expects。' },
  exec('session-a'),
)
check('不填 expects 发信成功', plain.ok === true, JSON.stringify({ status: plain.status }))
const st1 = await mailStatus.execute({ mailId: plain.mailId, owner: 'a' }, exec('session-a'))
const row1 = (st1.rows || []).find((r) => r.mailId === plain.mailId)
check('未声明时存显式 ack（默认值）', row1 && row1.expects === 'ack', JSON.stringify({ expects: row1 && row1.expects }))
const readPlain = await mailRead.execute({ mailId: plain.mailId }, exec('session-b'))
check('旧式信读完不自动结案', readPlain.ok === true && readPlain.status !== 'acked' && readPlain.readState === 'opened-unanswered', JSON.stringify({ status: readPlain.status, readState: readPlain.readState }))
// opened-exclusion（阶段 2 语义延伸）：mail_read 打开过的信不再当「未读债」挡新信——
// 与「已读留痕后不倒计时」同一精神。所以占坑验证必须在 mail_read **之前**做。
const blockedPreRead = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '占坑验证（plain 已 opened，应放行）。' },
  exec('session-a'),
)
check('opened 的信不再占背压（读后解锁）', blockedPreRead.ok === true, JSON.stringify(blockedPreRead.error || { status: blockedPreRead.status }))
await tool('mail_ack').execute({ mailId: blockedPreRead.mailId, close: true }, exec('session-b'))
await tool('mail_ack').execute({ mailId: plain.mailId, close: true }, exec('session-b'))

// ── 1b. expects=none 豁免背压（运行时抓到的缺口：P3 未结案时告知信发不出去）──
{
  // 场景 1 里 9121（普通 P3）已 ack 结案，这里发第二封普通信占坑
  const occupy = await mailSend.execute({ owner: 'A', peer: 'B', type: 'S-PROGRESS', body: '普通信占坑', senderSessionId: 'S1', peerSessionId: 'S2', mailId: 'M-20261206-9015' }, exec('session-a'))
  check('占坑信发出', occupy.ok === true, JSON.stringify({ status: occupy.status }))
  const infoEarly = await mailSend.execute({ owner: 'A', peer: 'B', type: 'S-PROGRESS', body: '告知信（none）', senderSessionId: 'S1', peerSessionId: 'S2', mailId: 'M-20261206-9016', expects: 'none' }, exec('session-a'))
  check('expects=none 不被未结案 P3 挡住（背压豁免）', infoEarly.ok === true, JSON.stringify(infoEarly.error || { status: infoEarly.status }))
  // none 信在途不挡后续信：结案占坑的 9005 后，9006（none）还在途，
  // P3 新信应能直接发（none 不算 outstanding——它打开即结案，不占坑）
  await tool('mail_ack').execute({ mailId: occupy.mailId, close: true }, exec('session-b'))
  const nextP3 = await mailSend.execute({ owner: 'A', peer: 'B', type: 'S-PROGRESS', body: 'none 信在途时 P3 照发', senderSessionId: 'S1', peerSessionId: 'S2', mailId: 'M-20261206-9017' }, exec('session-a'))
  check('在途 none 信不挡后续 P3（不占背压）', nextP3.ok === true, JSON.stringify(nextP3.error || { status: nextP3.status }))
  // 清场：1b 的三封信全部结案——否则 notify-gate（一个目标只叫醒一次）会把
  // 场景 2 的信全扣成 pending，索引卡不投，后续断言连锁失败
  for (const id of ['M-20261206-9015', 'M-20261206-9016', 'M-20261206-9017']) {
    await tool('mail_ack').execute({ mailId: id, close: true }, exec('session-b'))
  }
}

// ── 2. expects=none：读完自动结案 + 释放背压 ──
const info = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '纯告知：阶段 2 的 changed 文件清单如下。', expects: 'none' },
  exec('session-a'),
)
check('expects=none 发信成功', info.ok === true, JSON.stringify({ status: info.status, push: info.push }))
if (process.env.DSH_DEBUG_INFLIGHT) console.log('[DBG info.push]', JSON.stringify(info.push))
const card = prompts.map((p) => p.content && p.content[0] && p.content[0].text).find((t) => t && t.includes(info.mailId))
check('索引卡标注「仅告知，读完自动结案」', Boolean(card && card.includes('仅告知，读完自动结案')), card && card.split('\n')[1])
const readInfo = await mailRead.execute({ mailId: info.mailId }, exec('session-b'))
check(
  'expects=none 读正文即自动结案（acked + autoSettled）',
  readInfo.ok === true && readInfo.status === 'acked' && readInfo.readState === 'acknowledged',
  JSON.stringify({ status: readInfo.status, readState: readInfo.readState }),
)
check('结案提示告知无需 ack', Boolean(readInfo.hint && readInfo.hint.includes('自动结案')), readInfo.hint)
// 背压已释放：同一对会话立刻能再发
const after = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '结案后立刻发第三封，应当畅通。' },
  exec('session-a'),
)
check('自动结案当场释放背压（第二封直接发出）', after.ok === true, JSON.stringify({ status: after.status }))
await tool('mail_ack').execute({ mailId: after.mailId, close: true }, exec('session-b'))

// ── 3. 非收信方读 expects=none 不结案 ──
const info2 = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '第二封仅告知。', expects: 'none' },
  exec('session-a'),
)
check('info2 发信成功', info2.ok === true && info2.mailId, JSON.stringify({ status: info2.status }))
const readWrong = await mailRead.execute({ mailId: info2.mailId }, exec('session-a'))
check('发信方读自己的 none 信不结案', readWrong.ok === true && readWrong.status !== 'acked' && !readWrong.openedAt, JSON.stringify({ status: readWrong.status, opened: readWrong.opened }))
// b 读完自动结案，让背压让位给后面的校验用例
const readClose = await mailRead.execute({ mailId: info2.mailId }, exec('session-b'))
check('info2 由收信方读完自动结案', readClose.status === 'acked', JSON.stringify({ status: readClose.status }))

// ── 4. 类型自洽校验 ──
const bad = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: '交你定，这个方案行不行？', expects: 'decision' },
  exec('session-a'),
)
check('S-PROGRESS + decision 被拒', bad.ok === false && bad.error && bad.error.code === 'MAIL_INVALID', JSON.stringify({ code: bad.error && bad.error.code }))
check('拒绝信息给出正确出口', Boolean(bad.error && bad.error.message.includes('R-PLAN-PROPOSAL')), bad.error && bad.error.message)
const good = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'R-PLAN-PROPOSAL', body: '方案 B 与方案 C 的对比与建议，请裁决。', expects: 'decision', evidence: [{ path: 'docs/compare.md' }] },
  exec('session-a'),
)
check('R-* + decision 合法', good.ok === true, JSON.stringify({ status: good.status }))

// ── 5. 非法值 ──
const illegal = await mailSend.execute(
  { owner: 'a', peer: 'b', type: 'S-PROGRESS', body: 'x', expects: 'maybe' },
  exec('session-a'),
)
check('非法 expects 被拒', illegal.ok === false && illegal.error && illegal.error.code === 'MAIL_INVALID', JSON.stringify({ code: illegal.error && illegal.error.code }))

// ── 6. mail_status 暴露 expects ──
const st2 = await mailStatus.execute({ mailId: info.mailId, owner: 'a' }, exec('session-a'))
const row2 = (st2.rows || []).find((r) => r.mailId === info.mailId)
check('mail_status 暴露 expects=none', row2 && row2.expects === 'none', JSON.stringify({ expects: row2 && row2.expects }))
const st3 = await mailStatus.execute({ mailId: good.mailId, owner: 'a' }, exec('session-a'))
const row3 = (st3.rows || []).find((r) => r.mailId === good.mailId)
check('mail_status 暴露 expects=decision', row3 && row3.expects === 'decision', JSON.stringify({ expects: row3 && row3.expects }))

for (const dispose of effects) {
  try {
    dispose()
  } catch {}
}
await rm(root, { recursive: true, force: true })

console.log(lines.join('\n'))
console.log('---')
console.log(failed === 0 ? 'mail-expects-test 通过' : 'mail-expects-test 失败 ' + failed + ' 项')
process.exit(failed === 0 ? 0 : 1)
