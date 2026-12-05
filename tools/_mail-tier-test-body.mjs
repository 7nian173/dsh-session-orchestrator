// 投递分层 + steered 观测 + 提醒节奏测试（阶段 4：状态工程化）。
//
// 验收标准（对齐改造计划 / 建议文档 §1-§3）：
//   1. 分层：P3 普通信 queue；P0 撤销 / P1 加急 / P2 催收 steer
//   2. 忙时：P3 暂存（target-busy），P0-P2 直接 steer（steer 不受 busy 限制）
//   3. steeredAt 在 steer 投出时记录；mail_status 暴露 tier/steeredAt/reminders
//   4. steered 未确认送达（长工具）→ 宽限一个窗口不转 blocked；宽限只给一次
//   5. 提醒节奏：送达后 reminderIntervalMs 没读 → 提醒；escalateAfterMs 还没读 →
//      强提醒；上限 2 次；mail_read（真读过）后立即停
import { mkdir, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createMailbox } from '../lib/mail.js'

const root = join(process.cwd(), '_tmp', 'mail-tier-test')
await rm(root, { recursive: true, force: true })
await mkdir(join(root, 'ws'), { recursive: true })

const lines = []
let failed = 0
const check = (name, ok, detail) => {
  lines.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
  if (!ok) failed += 1
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const ws = join(root, 'ws')
const calls = []
let busy2 = false
const controller = {
  async prompt(req) {
    calls.push({ sessionId: req.sessionId, mode: req.mode || 'queue', text: (req.content && req.content[0] && req.content[0].text) || '' })
    return { ok: true }
  },
  async state(request) {
    const id = request && request.sessionId
    const b = busy2 && (id === 'S-to4' || id === 'S-exp-to')
    return { running: b, active: b }
  },
}
const box = createMailbox({
  ackTimeoutMs: 800,
  reminderIntervalMs: 300,
  escalateAfterMs: 600,
  service: (k) => (k === 'sessionController' ? controller : undefined),
  log: () => {},
  cwdOf: async () => ws,
  courier: { intervalMs: 0, busyHoldMs: 50, staleAfterMs: 500, digestGapMs: 0 },
})
const send = (extra = {}) => box.send({ owner: 'A', peer: 'B', type: 'S-PROGRESS', body: '正文内容', senderSessionId: 'S-from', peerSessionId: 'S-to', ...extra })
const status = async (mailId) => (await box.status({ mailId })).rows[0] || {}
const cards = (id) => calls.filter((c) => c.text.includes(id))
const ack = (mailId) => box.ack({ mailId, close: true })

// ── 1. P3 queue ──
const p3 = await send({ mailId: 'M-20261205-9101' })
check('P3 普通信索引卡走 queue', p3.ok === true && cards('M-20261205-9101').every((c) => c.mode === 'queue'), JSON.stringify(cards('M-20261205-9101').map((c) => c.mode)))
check('P3 层级标 P3', (await status('M-20261205-9101')).tier === 'P3')
await ack('M-20261205-9101')

// ── 2. P1 steer + steeredAt ──
const p1 = await send({ mailId: 'M-20261205-9102', urgent: true, peerSessionId: 'S-to2' })
check('P1 加急索引卡走 steer', p1.ok === true && cards('M-20261205-9102').every((c) => c.mode === 'steer'), JSON.stringify({ ok: p1.ok, push: p1.push, cards: cards('M-20261205-9102').map((c) => c.mode) }))
const p1row = await status('M-20261205-9102')
check('P1 层级标 P1 且记 steeredAt', p1row.tier === 'P1' && Boolean(p1row.steeredAt), JSON.stringify({ tier: p1row.tier, steeredAt: p1row.steeredAt }))
await ack('M-20261205-9102')

// ── 3. P2 催收 steer ──
const p2 = await send({ mailId: 'M-20261205-9103', type: 'S-TODO-NOTICE', todoOf: 'M-20261205-9101', stuckSince: new Date().toISOString(), elapsedMinutes: 1, reason: '催收：验收 P2 层', peerSessionId: 'S-to3' })
check('P2 催收走 steer', p2.ok === true && cards('M-20261205-9103').every((c) => c.mode === 'steer'), JSON.stringify({ ok: p2.ok, cards: cards('M-20261205-9103').map((c) => c.mode) }))
check('P2 层级标 P2', (await status('M-20261205-9103')).tier === 'P2')
await ack('M-20261205-9103')

// ── 4. 忙时：P3 暂存，P0 直接 steer ──
busy2 = true
const busyP3 = await send({ mailId: 'M-20261205-9104', peerSessionId: 'S-to4' })
check('P3 忙时暂存（target-busy）', busyP3.ok === true && busyP3.push && busyP3.push.reason === 'target-busy' && busyP3.push.deferred === true, JSON.stringify(busyP3.push))
const p0 = await box.send({
  owner: 'I', peer: 'J', type: 'S-EXPIRE', body: '撤销', senderSessionId: 'S-exp-from', peerSessionId: 'S-exp-to',
  mailId: 'M-20261205-9105', expireOf: 'M-20261205-9104', reason: '验收：P0 忙时直达',
})
check('P0 忙时直接 steer（不暂存）', p0.ok === true && cards('M-20261205-9105').length >= 1 && cards('M-20261205-9105').every((c) => c.mode === 'steer'), JSON.stringify({ ok: p0.ok, cards: cards('M-20261205-9105').map((c) => c.mode) }))
check('P0 层级标 P0', (await status('M-20261205-9105')).tier === 'P0')
busy2 = false

// ── 5. steered 未确认送达 → 宽限一个窗口（timeoutMs 2000：1.2s 检查未触发，2.4s 宽限已用，4.6s blocked）──
const grace = await send({ mailId: 'M-20261205-9106', urgent: true, peerSessionId: 'S-grace', timeoutMs: 2000 })
check('宽限用例发信成功', grace.ok === true, JSON.stringify({ status: grace.status }))
await sleep(1200)
let row = await status('M-20261205-9106')
check('第一个 deadline 到点不转 blocked（steered 宽限）', row.status !== 'blocked' && row.steeredGrace === false, JSON.stringify({ status: row.status, steeredGrace: row.steeredGrace }))
await sleep(1200)
row = await status('M-20261205-9106')
check('宽限已启动（第二个窗口在跑）', row.status !== 'blocked' && row.steeredGrace === true, JSON.stringify({ status: row.status, steeredGrace: row.steeredGrace }))
await sleep(2200)
row = await status('M-20261205-9106')
check('宽限只有一次：第二个窗口到期转 blocked', row.status === 'blocked', row.status)

// ── 6. 提醒节奏 ──
const rem = await send({ mailId: 'M-20261205-9107', peerSessionId: 'S-rem', timeoutMs: 60000 })
check('提醒用例发信成功', rem.ok === true, JSON.stringify({ status: rem.status }))
await box.noteStep({ id: 'S-rem' }, [{ role: 'user', content: [{ type: 'text', text: '〔信箱·M-20261205-9107〕' }] }])
await sleep(450)
const normalRem = calls.filter((c) => c.text.includes('〔信使·收件提醒〕') && c.text.includes('M-20261205-9107') && c.mode === 'steer')
check('reminderIntervalMs 到点发普通提醒（steer）', normalRem.length >= 1, JSON.stringify({ count: normalRem.length }))
check('普通提醒带摘要', Boolean(normalRem[0] && normalRem[0].text.includes('摘要：')), normalRem[0] && normalRem[0].text.split('\n')[2])
await sleep(1100)
const escRem = calls.filter((c) => c.text.includes('〔信使·升级提醒〕') && c.text.includes('M-20261205-9107') && c.mode === 'steer')
check('escalateAfterMs 到点发强提醒', escRem.length >= 1, JSON.stringify({ count: escRem.length }))
check('强提醒含「先暂停并核实」语义', Boolean(escRem[0] && escRem[0].text.includes('暂停')), escRem[0] && escRem[0].text.split('\n')[1])
const remRow = await status('M-20261205-9107')
check('reminders 计数暴露且 = 2', remRow.reminders === 2, remRow.reminders)
await sleep(500)
const remAfter = calls.filter((c) => /〔信使·(收件提醒|升级提醒)〕/.test(c.text) && c.text.includes('M-20261205-9107')).length
check('提醒上限两次（不再多发）', remAfter === 2, JSON.stringify({ total: remAfter }))
await box.read({ mailId: 'M-20261205-9107', senderSessionId: 'S-rem' })
await sleep(400)
const remAfterRead = calls.filter((c) => /〔信使·(收件提醒|升级提醒)〕/.test(c.text) && c.text.includes('M-20261205-9107')).length
check('真读过之后不再有提醒', remAfterRead === 2, JSON.stringify({ total: remAfterRead }))

try {
  const raw = JSON.parse(await readFile(join(ws, '.dsh-mail', '_letters.json'), 'utf8'))
  const arr = raw.letters || raw
  const g = (Array.isArray(arr) ? arr : Object.values(arr)).find((x) => x && x.id === 'M-20261205-9106')
  check('宽限标记落盘（steeredGrace）', g && g.steeredGrace === true, JSON.stringify({ steeredGrace: g && g.steeredGrace }))
} catch (error) {
  check('宽限标记落盘（steeredGrace）', false, String(error && error.message))
}

await rm(root, { recursive: true, force: true })
console.log(lines.join('\n'))
console.log('---')
console.log(failed === 0 ? 'mail-tier-test 通过' : 'mail-tier-test 失败 ' + failed + ' 项')
process.exit(failed === 0 ? 0 : 1)
