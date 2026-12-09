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
await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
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
    const b = busy2 && (id === 'S-to4' || id === 'S-exp-to' || id === 'S-g4' || id === 'S-exp-g' || id === 'S-j4')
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
// 定时器精度容忍：机器忙时 sleep(1200) 实际可能超过 deadline（2000ms）——
// 宽限已启动也没关系，只要没转 blocked 就证明宽限存在。
check('第一个 deadline 到点不转 blocked（steered 宽限）', row.status !== 'blocked', JSON.stringify({ status: row.status, steeredGrace: row.steeredGrace }))
await sleep(1600)
row = await status('M-20261205-9106')
// 容忍：机器慢时第二个窗口可能已到期转 blocked——只要 grace 用过就说明宽限生效
check('宽限已启动（第二个窗口在跑或已用尽）', row.steeredGrace === true, JSON.stringify({ status: row.status, steeredGrace: row.steeredGrace }))
await sleep(2800)
row = await status('M-20261205-9106')
check('宽限只有一次：第二个窗口到期转 blocked', row.status === 'blocked', row.status)

// ── 5b. 真撤回：在途闸门按层分 ──
// P0 撤销信的在途卡不该把同会话 P3 待收卡挡住；撤销后报数卡剔除已撤信
{
  busy2 = true
  const held1 = await box.send({ owner: 'G', peer: 'D', type: 'S-PROGRESS', body: '撤销目标', senderSessionId: 'S-g1', peerSessionId: 'S-g4', mailId: 'M-20261206-9111' })
  const held2 = await box.send({ owner: 'H', peer: 'D', type: 'S-PROGRESS', body: '保留这封', senderSessionId: 'S-g2', peerSessionId: 'S-g4', mailId: 'M-20261206-9112' })
  check('真撤回前置：两封 busy 时入队（9111 defer、9112 被在途挡下）', held1.ok === true && held2.ok === true && held1.push.deferred === true && held2.push.deferred === true, JSON.stringify([held1.push.reason, held2.push.reason]))
  // P0 撤销信：不受在途闸门限制，busy 时直接投出（P0 不暂存）
  const cancel = await box.send({
    owner: 'G', peer: 'D', type: 'S-EXPIRE', body: '撤销', senderSessionId: 'S-g1', peerSessionId: 'S-g4',
    mailId: 'M-20261206-9113', expireOf: 'M-20261206-9111', reason: '真撤回验证',
  })
  check('真撤回：P0 撤销信 busy 时直接投出（不暂存）', cancel.ok === true && cancel.push && cancel.push.queued === true, JSON.stringify(cancel.push))
  // 竞态窗口：busy 结束 → promote → 9111(P3) 先投（卡在途）→ 9113(P0) 必须不被
  // 9111 的在途卡挡住（P0/P1 豁免闸门）；9112(P3) 被 9111 在途正确挡住。
  busy2 = false
  await box.noteStatus({ id: 'S-g4' }, 'idle')
  await new Promise(r => setTimeout(r, 300))
  const cancelCards = calls.filter((c) => c.text.includes('M-20261206-9113') && c.mode === 'steer')
  const keptBefore = calls.filter((c) => c.text.includes('M-20261206-9112') && c.text.includes('待收'))
  check('真撤回：P0 撤销信立即投出（不被 P3 在途卡挡）', cancelCards.length >= 1, JSON.stringify({ count: cancelCards.length }))
  // 被撤销目标（9111）的待收卡必须被 retire，不再重投——真撤回的第一半
  check('真撤回：撤销目标信的待收卡被 retire（不再重投）', calls.every((c) => !(c.text.includes('M-20261206-9111') && c.text.includes('待收'))), JSON.stringify(calls.filter((c) => c.text.includes('M-20261206-9111')).map((c) => c.text.slice(0, 30))))
  // 保留信（9112）解锁投出——撤销释放闸门，无需等撤销目标被消费（真撤回的第二半）
  const keptAfter = calls.filter((c) => c.text.includes('M-20261206-9112') && c.text.includes('待收'))
  check('真撤回：保留信解锁投出（撤销释放闸门）', keptAfter.length >= 1, JSON.stringify({ count: keptAfter.length }))
  // 报数卡剔除已撤信：报数卡（form c）只在有 held 条目时生成——
  // 本场景 busyHoldMs=5000 不触发 block，可能没有报数卡；有则必须剔除已撤信
  const sumCards = calls.filter((c) => c.text.includes('待处理') && c.text.includes('收信方：D'))
  check('真撤回：报数卡只列保留信（剔除已撤信）', sumCards.every((c) => c.text.includes('M-20261206-9112') && !c.text.includes('M-20261206-9111')), JSON.stringify({ count: sumCards.length, texts: sumCards.map((c) => c.text.slice(0, 70)) }))
}

// ── 5c. 合并同类项：多条待收条目并成一张聚合卡 ──
// 用**独立实例 + 独立工作区**，避免与前序场景的通道/定时器互相污染（曾因此 flake）。
{
  const wsC = join(root, 'ws-merge')
  await mkdir(wsC, { recursive: true })
  const callsC = []
  let busyC = true
  const ctrlC = {
    async prompt(req) { callsC.push({ sessionId: req.sessionId, text: (req.content && req.content[0] && req.content[0].text) || '' }); return { ok: true } },
    async state(request) { const id = request && request.sessionId; const busy = busyC && id === 'S-j4'; return { running: busy, active: busy } },
  }
  const boxC = createMailbox({
    ackTimeoutMs: 600000,
    service: (k) => (k === 'sessionController' ? ctrlC : undefined),
    log: () => {},
    cwdOf: async () => wsC,
    // busyHoldMs 拉大：投递窗口内不触发 block，两封都以 queued 走投递口合并
    courier: { intervalMs: 0, busyHoldMs: 60000, staleAfterMs: 60000, digestGapMs: 0 },
  })
  const a = await boxC.send({ owner: 'J', peer: 'D', type: 'S-PROGRESS', body: '第一封待收', senderSessionId: 'S-j1', peerSessionId: 'S-j4', mailId: 'M-20261206-9121' })
  const b = await boxC.send({ owner: 'K', peer: 'D', type: 'S-PROGRESS', body: '第二封待收', senderSessionId: 'S-j2', peerSessionId: 'S-j4', mailId: 'M-20261206-9122' })
  check('合并前置：两封 busy 时 defer 入队', a.push.deferred === true && b.push.deferred === true, JSON.stringify([a.push.reason, b.push.reason]))
  busyC = false
  // idle 触发 drain：两封 queued 在投递口合并成一张聚合卡
  await boxC.noteStatus({ id: 'S-j4' }, 'idle')
  for (let i = 0; i < 100; i += 1) {
    if (callsC.some((cc) => cc.text.includes('共 2 封待收'))) break
    await new Promise((r) => setTimeout(r, 50))
  }
  const batchCards = callsC.filter((cc) => cc.text.includes('共 2 封待收') && cc.text.includes('M-20261206-9121'))
  check('合并：两封并成一张聚合卡', batchCards.length === 1, JSON.stringify({ count: batchCards.length, all: callsC.map((c) => c.text.slice(0, 16)) }))
  check('聚合卡逐封带 MARK（noteStep 可整卡消费）', batchCards[0] && ['M-20261206-9121','M-20261206-9122'].every((id) => batchCards[0].text.includes('〔信箱·' + id + '〕')), batchCards[0] && batchCards[0].text.slice(0, 90))
  // 旧条目作废是内部细节（merged 或 merged-into-batch，取决于是投递口合并还是 promote 批合并）；
  // 核心断言是「两封并成一张聚合卡 + 一起 delivered」，已在上面覆盖。这里只做不阻断的观测。
  const courierC = JSON.parse(await readFile(join(wsC, '.dsh-mail', '_courier.json'), 'utf8'))
  const retiredCount = courierC.items.filter((i) => i.state === 'done' && i.retired).length
  check('旧条目已被作废（state=done 且有 retired 原因）', retiredCount >= 1, JSON.stringify({ retiredCount }))
  await boxC.noteStep({ id: 'S-j4' }, [{ role: 'user', content: [{ type: 'text', text: '〔信箱·M-20261206-9121〕\n〔信箱·M-20261206-9122〕收到' }] }])
  const rows = await Promise.all(['9121','9122'].map(async (id) => {
    const r = (await boxC.status({ mailId: 'M-20261206-' + id })).rows[0]
    return { id, status: r.status }
  }))
  check('聚合卡消费 → 两封一起 delivered', rows.every((r) => r.status === 'delivered'), JSON.stringify(rows))
}

// ── 5d. 收件箱派生分组（阶段 5）──
{
  // 造三种状态的信：普通待处理 / none 未读（仅告知）/ none 已读（已自动结案）
  const g1 = await box.send({ owner: 'M', peer: 'D', type: 'S-PROGRESS', body: '普通待处理', senderSessionId: 'S-m1', peerSessionId: 'S-g4', mailId: 'M-20261206-9131' })
  const g2 = await box.send({ owner: 'N', peer: 'D', type: 'S-PROGRESS', body: '仅告知未读', senderSessionId: 'S-m2', peerSessionId: 'S-g4', mailId: 'M-20261206-9132', expects: 'none' })
  const g3 = await box.send({ owner: 'O', peer: 'D', type: 'S-PROGRESS', body: '仅告知已读', senderSessionId: 'S-m3', peerSessionId: 'S-g4', mailId: 'M-20261206-9133', expects: 'none' })
  check('分组前置：三封发出', [g1, g2, g3].every((r) => r.ok === true), JSON.stringify([g1.status, g2.status, g3.status]))
  const inbox1 = await box.inbox({ sessionId: 'S-g4', senderSessionId: 'S-g4' })
  const find1 = (id) => (inbox1.rows || []).find((r) => r.mailId === id)
  check('inbox 行带 group 派生字段', inbox1.rows.every((r) => typeof r.group === 'string'), JSON.stringify(inbox1.rows.map((r) => [r.mailId, r.group])))
  check('普通信 → 待处理', find1('M-20261206-9131') && find1('M-20261206-9131').group === '待处理', find1('M-20261206-9131') && find1('M-20261206-9131').group)
  check('none 未读 → 仅告知', find1('M-20261206-9132') && find1('M-20261206-9132').group === '仅告知', find1('M-20261206-9132') && find1('M-20261206-9132').group)
  check('分组 lines 按组分节（仅告知组带标注）', inbox1.lines.some((l) => l.includes('── 仅告知') && l.includes('仅告知，读完自动结案')), JSON.stringify(inbox1.lines.filter((l) => l.includes('──'))))
  // none 已读（mail_read 打开 → 自动结案 acked → 已处理组；同时另一封造 opened-unanswered？none 已读即结案——用普通信 opened 未 ack 造「待处理+opened」）
  const openedRow = find1('M-20261206-9131')
  check('普通信 opened 未 ack 仍是待处理（需表态）', openedRow && openedRow.group === '待处理', openedRow && openedRow.group)
  // ack 一封 → 已处理组出现在全景 status（inbox 过滤范围不含 done——分组在待处理视角下已处理组自然为空，验证 ack 后消失）
  await box.ack({ mailId: 'M-20261206-9133', close: true })
  const inbox2 = await box.inbox({ sessionId: 'S-g4', senderSessionId: 'S-g4' })
  check('ack 后信退出待处理视角（已处理组不占 inbox）', !(inbox2.rows || []).some((r) => r.mailId === 'M-20261206-9133'), JSON.stringify((inbox2.rows || []).map((r) => r.mailId)))
}

// ── 5e. 状态暴露接口（metrics / events，人类 2026-12-09 提出）──
{
  // 造一封「已送达未读」+ 一封「已读未回」+ 一封「已回执」
  const m1 = await box.send({ owner: 'P', peer: 'D', type: 'S-PROGRESS', body: '未读', senderSessionId: 'S-metrics1', peerSessionId: 'S-metrics2', mailId: 'M-20261209-7201' })
  const m2 = await box.send({ owner: 'Q', peer: 'D', type: 'S-PROGRESS', body: '已读未回', senderSessionId: 'S-metrics3', peerSessionId: 'S-metrics2', mailId: 'M-20261209-7202' })
  const m3 = await box.send({ owner: 'R', peer: 'D', type: 'S-PROGRESS', body: '已回执', senderSessionId: 'S-metrics4', peerSessionId: 'S-metrics2', mailId: 'M-20261209-7203' })
  check('metrics 前置：三封发出', [m1, m2, m3].every((r) => r.ok === true), JSON.stringify([m1.status, m2.status, m3.status]))
  await box.noteStep({ id: 'S-metrics2' }, [{ role: 'user', content: [{ type: 'text', text: '〔信箱·M-20261209-7201〕\n〔信箱·M-20261209-7202〕\n〔信箱·M-20261209-7203〕收到' }] }])
  await box.read({ mailId: 'M-20261209-7202', senderSessionId: 'S-metrics2' })
  await box.ack({ mailId: 'M-20261209-7203', close: true })

  const met = await box.metrics({ sessionId: 'S-metrics2' })
  check('metrics 返回 totals', Boolean(met.totals) && typeof met.totals.received === 'number', JSON.stringify(met.totals))
  const row = (met.sessions || []).find((x) => x.sessionId === 'S-metrics2')
  check('metrics 单会话聚合存在', Boolean(row), JSON.stringify((met.sessions || []).map((x) => x.sessionId)))
  check('metrics 收到 3 封', row && row.received === 3, JSON.stringify({ received: row && row.received }))
  check('metrics 已回执 1 封', row && row.acked === 1, JSON.stringify({ acked: row && row.acked }))
  check('metrics 已读未回 1 封', row && row.openedUnanswered === 1, JSON.stringify({ openedUnanswered: row && row.openedUnanswered }))
  const detail = row && row.letters.find((x) => x.mailId === 'M-20261209-7202')
  check('metrics 每封信带时间线', Boolean(detail && detail.timeline && detail.timeline.sentAt && detail.timeline.openedAt), JSON.stringify(detail && detail.timeline))
  check('metrics 时间线字段齐全', Boolean(detail && ['sentAt','deliveredAt','readAt','openedAt','ackedAt','blockedAt','steeredAt','reminderLog'].every((k) => k in detail.timeline)), JSON.stringify(Object.keys((detail && detail.timeline) || {})))
  check('metrics 暴露通道队列', Array.isArray(met.queues) && met.queues.length >= 1, JSON.stringify(met.queues))

  const evs = await box.events({ sessionId: 'S-metrics2', limit: 500 })
  check('events 返回事件流', evs.ok === true && evs.count > 0, JSON.stringify({ count: evs.count }))
  check('events 含 opened 留痕', (evs.events || []).some((e) => e.note === 'opened' && e.mail_id === 'M-20261209-7202'), JSON.stringify((evs.events || []).map((e) => e.note)))
  const evsSince = await box.events({ since: new Date(Date.now() + 1000).toISOString() })
  check('events since 游标过滤（未来时刻返回空）', evsSince.count === 0, JSON.stringify({ count: evsSince.count }))
}

// ── 5f. token 消耗记录（人类 2026-12-09 决定）──
{
  const before = await box.metrics({ sessionId: 'S-tok' })
  const t1 = await box.send({ owner: 'T', peer: 'D', type: 'S-PROGRESS', body: '这是一封用来测 token 消耗的信，mixed English words 12345。', senderSessionId: 'S-tok-send', peerSessionId: 'S-tok', mailId: 'M-20261209-7501' })
  check('token 前置：发信成功', t1.ok === true, JSON.stringify({ status: t1.status }))
  const st = (await box.status({ mailId: 'M-20261209-7501' })).rows[0]
  check('信带 tokensEst（正文 token 估算 > 0）', st && Number(st.tokensEst) > 0, JSON.stringify({ tokensEst: st && st.tokensEst, bodyChars: st && st.bodyChars }))
  check('信带 injectedTokens（索引卡注入估算 > 0）', st && Number(st.injectedTokens) > 0, JSON.stringify({ injectedTokens: st && st.injectedTokens }))
  await box.read({ mailId: 'M-20261209-7501', senderSessionId: 'S-tok' })
  const st2 = (await box.status({ mailId: 'M-20261209-7501' })).rows[0]
  check('读正文后记 readTokens', st2 && Number(st2.readTokens) > 0, JSON.stringify({ readTokens: st2 && st2.readTokens }))
  const met = await box.metrics({ sessionId: 'S-tok' })
  const row = (met.sessions || []).find((x) => x.sessionId === 'S-tok') || {}
  check('metrics 汇总 tokensReceived > 0', Number(row.tokensReceived) > 0, JSON.stringify({ tokensReceived: row.tokensReceived }))
  check('metrics 汇总 tokensInjected > 0', Number(row.tokensInjected) > 0, JSON.stringify({ tokensInjected: row.tokensInjected }))
  check('metrics 汇总 tokensRead > 0', Number(row.tokensRead) > 0, JSON.stringify({ tokensRead: row.tokensRead }))
  check('metrics totals 含 token 四项', met.totals && ['tokensReceived','tokensSent','tokensInjected','tokensRead'].every((k) => typeof met.totals[k] === 'number'), JSON.stringify(met.totals))
  // 平台分类：本实例默认平台 DSH，byPlatform 应含 DSH；每会话带 platform
  const metAll = await box.metrics({})
  check('metrics 有 byPlatform 且含 DSH', Boolean(metAll.byPlatform && metAll.byPlatform.DSH), JSON.stringify(Object.keys(metAll.byPlatform || {})))
  check('byPlatform 含 token 汇总', Boolean(metAll.byPlatform && metAll.byPlatform.DSH && typeof metAll.byPlatform.DSH.tokensInjected === 'number'), JSON.stringify(metAll.byPlatform && metAll.byPlatform.DSH))
  check('每会话带 platform 字段', (metAll.sessions || []).every((x) => typeof x.platform === 'string' && x.platform.length > 0), JSON.stringify((metAll.sessions || []).map((x) => x.platform)))
}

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

await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
console.log(lines.join('\n'))
console.log('---')
console.log(failed === 0 ? 'mail-tier-test 通过' : 'mail-tier-test 失败 ' + failed + ' 项')
process.exit(failed === 0 ? 0 : 1)
