/** 对外 MCP 端点（B 方案）烟雾测试：initialize / tools/list / 真发一封信 / 外部取件。 */
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { apply } from '../lib/index.js'

let failed = 0
const lines = []
const check = (name, ok, detail) => {
  lines.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
  if (!ok) failed += 1
}

async function freePort() {
  return await new Promise((resolve) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

const root = await mkdtemp(join(tmpdir(), 'mcp-endpoint-'))
const ws = join(root, 'ws')
const ext = join(root, 'ext')
for (const d of [ws, ext, join(root, 'inbox'), join(ext, '.dsh-mail')]) await mkdir(d, { recursive: true })
await writeFile(join(root, 'friends.json'), JSON.stringify({
  'dsh-本地-standard': { sessionId: 'session-abc', cwd: ws, workspace: ws, updatedAt: new Date().toISOString() },
  'external:doubao-本地-test': { sessionId: 'external:doubao-本地-test', cwd: ext, workspace: ext, updatedAt: new Date().toISOString() },
  'dsh-so-插件维护': { sessionId: 'session-def', cwd: join(root, 'so'), workspace: join(root, 'so'), updatedAt: new Date().toISOString() },
}), 'utf8')

const port = await freePort()
// 插件侧工具（给 DSH 会话用，与 MCP 工具同源）：捕获注册，稍后真执行一次。
const pluginTools = []
const ctx = {
  get: (k) => k === 'sessionPersistence' ? { async stat() { return undefined }, async list() { return [] } }
    : k === 'sessionController' ? { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    : k === 'workspaceRegistry' ? { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    : k === 'tools' ? { register: (definition) => { pluginTools.push(definition); return () => {} } } : k === 'commands' ? { register: () => () => {} }
    : undefined,
  on: () => () => {}, effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}
apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false, mcpPort: port, mcpEnabled: true })
await new Promise((r) => setTimeout(r, 300))

const rpc = async (payload) => {
  const res = await fetch('http://127.0.0.1:' + port + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } })
check('initialize 返回 serverInfo', init.status === 200 && init.json.result && init.json.result.serverInfo.name === 'dsh-mail-mcp', JSON.stringify(init.json && init.json.result && init.json.result.serverInfo))

const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
const names = (list.json.result.tools || []).map((t) => t.name)
check('tools/list 有 18 个工具', names.length === 18, names.join(','))
check('工具名齐全', ['mail_send', 'mail_broadcast', 'mailbox_pick', 'mailbox_reply', 'mail_read', 'mail_ack', 'mail_friends', 'mail_status', 'mail_peers', 'peer_register', 'harness_guide', 'mail_ping', 'mail_list', 'mail_inbox', 'mail_events', 'mail_metrics', 'peer_state', 'sweep_friends'].every((n) => names.includes(n)), names.join(','))

const friends = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mail_friends', arguments: {} } })
check('mail_friends 走通', friends.json.result && !friends.json.result.isError, JSON.stringify(friends.json.result && friends.json.result.isError))

// 插件侧工具（DSH 会话用）：同一批 action，另一套注册面
const pluginTool = (n) => pluginTools.find((t) => t && t.name === n)
check('插件侧注册了 mail_peers / peer_register', Boolean(pluginTool('mail_peers') && pluginTool('peer_register')), pluginTools.map((t) => t && t.name).join(','))
const execCtx = { agent: { id: 'session-abc' } }
const pluginDir = await pluginTool('mail_peers').execute({}, execCtx)
check('插件 mail_peers 三级走通', pluginDir && pluginDir.level === 'platforms' && (pluginDir.platforms || []).some((p) => p.platform === 'dsh'), JSON.stringify(pluginDir).slice(0, 160))
const pluginReg = await pluginTool('peer_register').execute({ workspace: 'x', role: 'y', cwd: ext }, execCtx)
check('插件 peer_register 按三段拼名', pluginReg && pluginReg.ok === true && pluginReg.name === 'dsh-x-y', JSON.stringify(pluginReg).slice(0, 200))

// 通讯录：渐进式披露三级 + 分类 + 连接器模板落盘
const peersTop = await rpc({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'mail_peers', arguments: {} } })
const topValue = JSON.parse(peersTop.json.result.content[0].text)
check('mail_peers 无参返回平台级', topValue.level === 'platforms' && Array.isArray(topValue.platforms), JSON.stringify(topValue).slice(0, 200))
check('平台按名字解析出来（dsh / doubao）', topValue.platforms.map((p) => p.platform).includes('dsh') && topValue.platforms.map((p) => p.platform).includes('doubao'), JSON.stringify(topValue.platforms.map((p) => p.platform)))
check('一级不泄露成员名', JSON.stringify(topValue.platforms).includes('dsh-so-插件维护') === false, '一级只有计数')

const peersWs = await rpc({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'mail_peers', arguments: { platform: 'dsh' } } })
const wsValue = JSON.parse(peersWs.json.result.content[0].text)
check('mail_peers 按平台返回工作区', wsValue.level === 'workspaces' && wsValue.workspaces.some((w) => w.workspace === 'so'), JSON.stringify(wsValue.workspaces))

const peersMembers = await rpc({ jsonrpc: '2.0', id: 33, method: 'tools/call', params: { name: 'mail_peers', arguments: { platform: 'dsh', workspace: 'so' } } })
const memberValue = JSON.parse(peersMembers.json.result.content[0].text)
check('mail_peers 按平台+工作区返回成员', memberValue.level === 'members' && memberValue.members.length === 1 && memberValue.members[0].name === 'dsh-so-插件维护', JSON.stringify(memberValue.members))
check('成员带能力（DSH 可被叫醒）', memberValue.members[0].capabilities.wake === 'prompt', JSON.stringify(memberValue.members[0].capabilities))

const peersOne = await rpc({ jsonrpc: '2.0', id: 34, method: 'tools/call', params: { name: 'mail_peers', arguments: { name: 'doubao-本地-test' } } })
const oneValue = JSON.parse(peersOne.json.result.content[0].text)
check('mail_peers 按名字查（external: 可省）', oneValue.level === 'peer' && oneValue.peer.kind === 'gui-mcp', JSON.stringify(oneValue.peer || oneValue.error))

const seeded = await readFile(join(root, 'connectors.json'), 'utf8').then((t) => JSON.parse(t)).catch(() => null)
check('首次读取时种下 connectors.json 模板', seeded && seeded.connectors && seeded.connectors.dsh, JSON.stringify(seeded && Object.keys(seeded.connectors || {})))

// 外部角色自报（豆包 d 项）：登记自己、按平台+工作区查得到、能改自己的 cwd、抢别人的名字被拒
const claudeProj = join(root, 'claude-proj')
await mkdir(claudeProj, { recursive: true })
const reg = await rpc({ jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'peer_register', arguments: { name: 'claude-proj-dev', exe: 'claude.exe', workspace: 'proj', role: 'dev', cwd: claudeProj, capabilities: { cli: true, hooks: true, pull: 'mcp', wake: 'none' } } } })
const regValue = JSON.parse(reg.json.result.content[0].text)
check('peer_register 自报成功（EXE 归一化平台）', regValue.ok === true && regValue.name === 'claude-proj-dev' && regValue.platform === 'claude-code' && regValue.channel === 'file', JSON.stringify(regValue))

const claudeWs = await rpc({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'mail_peers', arguments: { platform: 'claude' } } })
const claudeWsValue = JSON.parse(claudeWs.json.result.content[0].text)
check('自报后按平台查得到它的工作区', claudeWsValue.level === 'workspaces' && claudeWsValue.workspaces.some((w) => w.workspace === 'proj'), JSON.stringify(claudeWsValue))

const moved = await rpc({ jsonrpc: '2.0', id: 43, method: 'tools/call', params: { name: 'peer_register', arguments: { self: 'external:claude-proj-dev', name: 'claude-proj-dev', cwd: ext, capabilities: { cli: true, hooks: true, pull: 'mcp', wake: 'none' } } } })
check('peer_register 能改自己的 cwd', moved.json.result && !moved.json.result.isError, JSON.stringify(moved.json.result))
const afterMove = await rpc({ jsonrpc: '2.0', id: 44, method: 'tools/call', params: { name: 'mail_peers', arguments: { name: 'claude-proj-dev' } } })
const afterMoveValue = JSON.parse(afterMove.json.result.content[0].text)
check('改完 cwd 立刻反映在通讯录里', afterMoveValue.peer && afterMoveValue.peer.cwd === ext, JSON.stringify(afterMoveValue.peer && afterMoveValue.peer.cwd))

const stolen = await rpc({ jsonrpc: '2.0', id: 45, method: 'tools/call', params: { name: 'peer_register', arguments: { self: 'external:other-x-y', name: 'doubao-本地-test', cwd: ext } } })
const stolenValue = JSON.parse(stolen.json.result.content[0].text)
check('不能抢别人的名字', stolenValue.ok === false && stolenValue.error && stolenValue.error.code === 'E_NAME_TAKEN', JSON.stringify(stolenValue.error))

// 适配包：已知平台给模板，未知平台给自测流程
const known = await rpc({ jsonrpc: '2.0', id: 46, method: 'tools/call', params: { name: 'harness_guide', arguments: { platform: 'claude-code' } } })
const knownValue = JSON.parse(known.json.result.content[0].text)
check('harness_guide 命中 Claude Code 适配包', knownValue.matched === true && knownValue.adapter && knownValue.adapter.capabilities.wake === 'none', JSON.stringify(knownValue.adapter && knownValue.adapter.id))

// 真身认 EXE：程序名比自称更可靠（豆包实测：Doubao Work / DoubaoWork.exe）
const byExe = await rpc({ jsonrpc: '2.0', id: 48, method: 'tools/call', params: { name: 'harness_guide', arguments: { exe: 'DoubaoWork.exe' } } })
const byExeValue = JSON.parse(byExe.json.result.content[0].text)
check('harness_guide 按 EXE 命中豆包', byExeValue.matched === true && byExeValue.adapter && byExeValue.adapter.id === 'doubao', JSON.stringify(byExeValue.adapter && byExeValue.adapter.id))

const ping = await rpc({ jsonrpc: '2.0', id: 49, method: 'tools/call', params: { name: 'mail_ping', arguments: {} } })
const pingValue = JSON.parse(ping.json.result.content[0].text)
check('mail_ping 返回版本与工具指纹', pingValue.ok === true && pingValue.tools === 18 && /^[0-9a-f]{8}$/.test(pingValue.toolsFingerprint || ''), JSON.stringify(pingValue))

const unknownHarness = await rpc({ jsonrpc: '2.0', id: 47, method: 'tools/call', params: { name: 'harness_guide', arguments: { platform: 'windsurf' } } })
const unknownValue = JSON.parse(unknownHarness.json.result.content[0].text)
check('未命中时给自测流程', unknownValue.matched === false && typeof unknownValue.prompt === 'string' && unknownValue.prompt.includes('peer_register'), String(unknownValue.matched))
check('自测流程带四个问题', Array.isArray(unknownValue.selfTest && unknownValue.selfTest.steps) && unknownValue.selfTest.steps.length === 5, String(unknownValue.selfTest && unknownValue.selfTest.steps.length))

const sent = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mail_send', arguments: { owner: 'dsh-本地-standard', peer: 'external:doubao-本地-test', type: 'S-PROGRESS', expects: 'none', body: '来自 MCP 端点的信' } } })
const sentValue = JSON.parse(sent.json.result.content[0].text)
check('mail_send 成功并给出 mailId', sentValue.ok === true && /^M-/.test(sentValue.mailId || ''), JSON.stringify(sentValue.error || sentValue.mailId))
check('外部投递落盘', sentValue.push && sentValue.push.queued === true, JSON.stringify(sentValue.push))

const files = (await readdir(join(ext, '.dsh-mail', 'external-outbox'))).filter((f) => f.endsWith('.json'))
check('外部队列有 1 封', files.length === 1, files.join(','))

const picked = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mailbox_pick', arguments: { cwd: ext, client: 'test-client' } } })
const pickValue = JSON.parse(picked.json.result.content[0].text)
check('mailbox_pick 取到 1 封', pickValue.ok === true && (pickValue.picked || []).length === 1, JSON.stringify({ n: (pickValue.picked || []).length, skipped: pickValue.skipped }))

const readOne = await rpc({ jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'mail_read', arguments: { mailId: pickValue.picked[0].mailId, reader: 'external:doubao-本地-test' } } })
const readValue = JSON.parse(readOne.json.result.content[0].text)
check('MCP mail_read 带 reader 能记账（opened=true）', readValue.opened === true, JSON.stringify({ opened: readValue.opened, readState: readValue.readState }))

const stat = await rpc({ jsonrpc: '2.0', id: 56, method: 'tools/call', params: { name: 'mail_status', arguments: { mailId: pickValue.picked[0].mailId } } })
const statValue = JSON.parse(stat.json.result.content[0].text)
check('MCP mail_status 查单封状态', statValue.ok === true && statValue.mailId === pickValue.picked[0].mailId, JSON.stringify(statValue))

// 「枚举里出现的类型必须叫得通」：S-EXPIRE 曾经 schema 允许、run() 丢弃 expireOf/reason → MAIL_INVALID。
// 只要字段到达动作层，找不到目标信就是 MAIL_NOT_FOUND，不该再是 MAIL_INVALID。
const expireCall = await rpc({
  jsonrpc: '2.0',
  id: 57,
  method: 'tools/call',
  params: { name: 'mail_send', arguments: { owner: 'dsh-本地-standard', peer: 'external:doubao-本地-test', type: 'S-EXPIRE', expireOf: 'M-19990101-0001', reason: '测试：字段透传' } },
})
const expireValue = JSON.parse(expireCall.json.result.content[0].text)
check('S-EXPIRE 字段能过动作层（不再是 MAIL_INVALID）', expireValue.ok === false && expireValue.error && expireValue.error.code !== 'MAIL_INVALID', JSON.stringify(expireValue.error))

// 批量发送（mail_broadcast）：一张名单逐个投，每封独立 mailId，坏地址进 failures 不连坐
const broadcast = await rpc({
  jsonrpc: '2.0',
  id: 58,
  method: 'tools/call',
  params: {
    name: 'mail_broadcast',
    arguments: {
      owner: 'dsh-本地-standard',
      recipients: ['dsh-so-插件维护', 'no-such-peer-xyz'],
      type: 'S-PROGRESS',
      body: '批量发送测试',
      expects: 'none',
    },
  },
})
const broadcastValue = JSON.parse(broadcast.json.result.content[0].text)
const broadcastOk = (broadcastValue.results || []).length === 1 && (broadcastValue.failures || []).length === 1
check('mail_broadcast 逐个投：1 成功 1 失败（不连坐）', broadcastValue.ok === true && broadcastOk, JSON.stringify(broadcastValue).slice(0, 300))
check('mail_broadcast 每封独立 mailId', /^M-/.test((broadcastValue.results || [])[0]?.mailId || ''), JSON.stringify(broadcastValue.results))
check('mail_broadcast 失败项带 code', (broadcastValue.failures || [])[0]?.code === 'FRIEND_NOT_FOUND', JSON.stringify(broadcastValue.failures))

const unknown = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } })
check('未知工具返回 JSON-RPC 错误', unknown.json.error && unknown.json.error.code === -32602, JSON.stringify(unknown.json.error))

const notif = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
check('通知返回 202 且无正文', notif.status === 202, String(notif.status))

console.log(lines.join('\n'))
console.log('')
console.log('MCP 端点测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
process.exit(failed ? 1 : 0)
