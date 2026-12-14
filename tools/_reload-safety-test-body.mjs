#!/usr/bin/env node
/**
 * 热重载安全测试：apply → dispose → apply 两轮。
 *
 * 为什么必须测：DSH 的刷新按钮（dsh-unlag）是「卸载旧插件实例 → 加载新代码」，
 * 进程不重启。如果旧实例没把 MCP 端口放开，新实例 bind 失败后只会写一行日志，
 * 然后整个信箱通道静默消失——豆包那边表现为「信发了，没人知道」。
 *
 * 断言三件事：
 *   1. 第二轮能重新绑同一个端口（说明 closeAllConnections 生效）
 *   2. 两轮的工具清单一致（说明 apply 幂等，没有重复注册）
 *   3. 重载后还能发信（说明状态在盘上，不在内存里）
 *
 * 用法：node tools/_reload-safety-test-body.mjs
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeCtx() {
  const disposers = []
  const ctx = {
    get: (key) =>
      key === 'sessionPersistence'
        ? { async stat() { return undefined }, async list() { return [] } }
        : key === 'sessionController'
          ? { async prompt() { return { ok: true } }, async state() { return { running: false } } }
          : key === 'workspaceRegistry'
            ? { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
            : key === 'tools'
              ? { register: () => () => {} }
              : key === 'commands'
                ? { register: () => () => {} }
                : undefined,
    on: () => {
      const dispose = () => {}
      disposers.push(dispose)
      return dispose
    },
    effect: (fn) => {
      const result = fn()
      const dispose = typeof result === 'function' ? result : () => {}
      disposers.push(dispose)
      return dispose
    },
  }
  return { ctx, disposers }
}

async function disposeAll(disposers) {
  for (const dispose of [...disposers].reverse()) {
    try {
      await dispose()
    } catch {}
  }
  disposers.length = 0
}

const root = await mkdtemp(join(tmpdir(), 'reload-safety-'))
const ws = join(root, 'ws')
const ext = join(root, 'ext')
for (const dir of [ws, ext, join(root, 'inbox'), join(ext, '.dsh-mail')]) await mkdir(dir, { recursive: true })
await writeFile(
  join(root, 'friends.json'),
  JSON.stringify({
    'dsh-reload-probe': { sessionId: 'session-reload', cwd: ws, workspace: ws, platform: 'dsh', wsLabel: 'reload', role: 'probe' },
    'external:doubao-reload-probe': { sessionId: 'external:doubao-reload-probe', cwd: ext, workspace: ext },
  }),
  'utf8',
)

const port = await freePort()
const config = { dir: root, dispatcher: true, pollMs: 50, mcpPort: port, mcpEnabled: true, ackTimeoutMs: 60000 }

const rpc = async (payload) => {
  const res = await fetch('http://127.0.0.1:' + port + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}
const init = () => rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'reload-probe', version: '0' } } })
const listTools = () => rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' })

// ── 第一轮：正常启动 ──
const first = makeCtx()
apply(first.ctx, config)
await sleep(400)
const firstInit = await init()
check('第一轮 MCP 能起来', firstInit.status === 200 && firstInit.json.result && firstInit.json.result.serverInfo.name === 'dsh-mail-mcp', String(firstInit.status))
const firstTools = (await listTools()).json.result.tools.map((tool) => tool.name)
check('第一轮工具清单 10 个', firstTools.length === 10, firstTools.join(','))

// ── 卸载（模拟按下刷新按钮）──
await disposeAll(first.disposers)
await sleep(250)

// ── 第二轮：同一端口重新起来 ──
const second = makeCtx()
apply(second.ctx, config)
await sleep(400)
const secondInit = await init()
check('卸载后能重新绑同一端口（没有 EADDRINUSE）', secondInit.status === 200 && secondInit.json.result && secondInit.json.result.serverInfo.name === 'dsh-mail-mcp', JSON.stringify(secondInit.json && secondInit.json.error))
const secondTools = (await listTools()).json.result.tools.map((tool) => tool.name)
check('第二轮工具清单仍 10 个（没有重复注册）', secondTools.length === 10 && secondTools.every((name) => firstTools.includes(name)), secondTools.join(','))

// ── 账本连续：重载前后发信都能成功 ──
const sent = await rpc({
  jsonrpc: '2.0',
  id: 3,
  method: 'tools/call',
  params: { name: 'mail_send', arguments: { owner: 'dsh-reload-probe', peer: 'external:doubao-reload-probe', type: 'S-PROGRESS', expects: 'none', body: '重载后仍可投递' } },
})
const sentValue = JSON.parse(sent.json.result.content[0].text)
check('重载后发信成功（状态在盘上）', sentValue.ok === true && /^M-/.test(sentValue.mailId || ''), JSON.stringify(sentValue.error || sentValue.mailId))
check('外部投递仍落到 external-outbox', sentValue.push && sentValue.push.queued === true && sentValue.push.via === 'external', JSON.stringify(sentValue.push))

// ── 再卸载一次，不留后台定时器/监听 ──
await disposeAll(second.disposers)
await sleep(200)
let rebound = false
try {
  const port2 = await freePort()
  const probe = createServer()
  await new Promise((resolve, reject) => {
    probe.once('error', reject)
    probe.listen(port, '127.0.0.1', resolve)
  })
  rebound = probe.listening === true
  await new Promise((resolve) => probe.close(resolve))
  void port2
} catch (error) {
  rebound = false
}
check('全部卸载后端口已释放', rebound, rebound ? '' : '端口仍被占用')

console.log(lines.join('\n'))
console.log('')
console.log('热重载安全测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
process.exit(failed ? 1 : 0)
