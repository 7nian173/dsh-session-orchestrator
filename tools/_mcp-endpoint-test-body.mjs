/** 对外 MCP 端点（B 方案）烟雾测试：initialize / tools/list / 真发一封信 / 外部取件。 */
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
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
  'external:test-peer': { sessionId: 'external:test-peer', cwd: ext, workspace: ext, updatedAt: new Date().toISOString() },
}), 'utf8')

const port = await freePort()
const ctx = {
  get: (k) => k === 'sessionPersistence' ? { async stat() { return undefined }, async list() { return [] } }
    : k === 'sessionController' ? { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    : k === 'workspaceRegistry' ? { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    : k === 'tools' ? { register: () => () => {} } : k === 'commands' ? { register: () => () => {} }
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
check('tools/list 有 7 个工具', names.length === 7, names.join(','))
check('工具名齐全', ['mail_send', 'mailbox_pick', 'mailbox_reply', 'mail_read', 'mail_ack', 'mail_friends', 'mail_status'].every((n) => names.includes(n)), names.join(','))

const friends = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mail_friends', arguments: {} } })
check('mail_friends 走通', friends.json.result && !friends.json.result.isError, JSON.stringify(friends.json.result && friends.json.result.isError))

const sent = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'mail_send', arguments: { owner: 'dsh-本地-standard', peer: 'external:test-peer', type: 'S-PROGRESS', expects: 'none', body: '来自 MCP 端点的信' } } })
const sentValue = JSON.parse(sent.json.result.content[0].text)
check('mail_send 成功并给出 mailId', sentValue.ok === true && /^M-/.test(sentValue.mailId || ''), JSON.stringify(sentValue.error || sentValue.mailId))
check('外部投递落盘', sentValue.push && sentValue.push.queued === true, JSON.stringify(sentValue.push))

const files = (await readdir(join(ext, '.dsh-mail', 'external-outbox'))).filter((f) => f.endsWith('.json'))
check('外部队列有 1 封', files.length === 1, files.join(','))

const picked = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'mailbox_pick', arguments: { cwd: ext, client: 'test-client' } } })
const pickValue = JSON.parse(picked.json.result.content[0].text)
check('mailbox_pick 取到 1 封', pickValue.ok === true && (pickValue.picked || []).length === 1, JSON.stringify({ n: (pickValue.picked || []).length, skipped: pickValue.skipped }))

const readOne = await rpc({ jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'mail_read', arguments: { mailId: pickValue.picked[0].mailId, reader: 'external:test-peer' } } })
const readValue = JSON.parse(readOne.json.result.content[0].text)
check('MCP mail_read 带 reader 能记账（opened=true）', readValue.opened === true, JSON.stringify({ opened: readValue.opened, readState: readValue.readState }))

const stat = await rpc({ jsonrpc: '2.0', id: 56, method: 'tools/call', params: { name: 'mail_status', arguments: { mailId: pickValue.picked[0].mailId } } })
const statValue = JSON.parse(stat.json.result.content[0].text)
check('MCP mail_status 查单封状态', statValue.ok === true && statValue.mailId === pickValue.picked[0].mailId, JSON.stringify(statValue))

const unknown = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'nope', arguments: {} } })
check('未知工具返回 JSON-RPC 错误', unknown.json.error && unknown.json.error.code === -32602, JSON.stringify(unknown.json.error))

const notif = await fetch('http://127.0.0.1:' + port + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
check('通知返回 202 且无正文', notif.status === 202, String(notif.status))

console.log(lines.join('\n'))
console.log('')
console.log('MCP 端点测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
process.exit(failed ? 1 : 0)
