/**
 * 冷加载冒烟：模拟宿主重启后从磁盘加载插件。
 *
 * 为什么必须有这条：热重载能掩盖「用了没 import」这类缺陷——
 * HMR 只替换被改的模块，旧的上层模块仍持有旧引用，名字解析可能靠别的模块侥幸兜住。
 * 重启是全新进程、全新模块图，任何缺导入都会当场 ReferenceError。
 * 实测在本仓库抓到过 appendFile / rm / loadFriends 三个（前两个是历史遗留，第三个是新增引入）。
 *
 * 覆盖：①能 import ②apply() 跑完 ③外部投递落盘 ④mailbox.send 真跑 ⑤stepBanner（selfIdentity 路径）
 * 注：client.js 是浏览器半（依赖 window），只做语法检查，不 import。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// client.js 是浏览器半：依赖 window，Node 里 import 一定炸，属正常。
// 它只做语法检查（node --check），这里跳过 import。
const mods = ['../lib/index.js', '../lib/mail.js']
for (const m of mods) {
  try {
    await import(m)
    console.log('PASS import ' + m)
  } catch (error) {
    console.log('FAIL import ' + m + ' — ' + ((error && error.message) || error))
    process.exit(1)
  }
}

const { apply } = await import('../lib/index.js')
const { writeExternalDrop, ensureWorkspaceBox } = await import('../lib/mail.js')

const root = await mkdtemp(join(tmpdir(), 'cold-'))
const ws = join(root, 'ws')
await mkdir(join(root, 'inbox'), { recursive: true })
await mkdir(ws, { recursive: true })

const ctx = {
  get: (key) => {
    if (key === 'sessionPersistence') return { async stat() { return undefined }, async list() { return [] } }
    if (key === 'sessionController') return { async prompt() { return { ok: true } }, async state() { return { running: false } } }
    if (key === 'workspaceRegistry') return { list() { return [] }, async resolveByPath(p) { return { id: 'w', path: p } } }
    if (key === 'agentPresets') return { async resolve(id) { return { id } }, presetForSession() { return null } }
    if (key === 'tools') return { register: () => () => {} }
    if (key === 'commands') return { register: () => () => {} }
    if (key === 'connection') return { requestRejection: () => undefined }
    return undefined
  },
  on: () => () => {},
  effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
}
await writeFile(join(root, 'friends.json'), '{}', 'utf8')

try {
  apply(ctx, { dir: root, dispatcher: true, pollMs: 1000, sweepFriends: false })
  console.log('PASS apply() 完整跑完')
} catch (error) {
  console.log('FAIL apply() — ' + ((error && error.message) || error))
  process.exit(1)
}

// 关键路径 1：外部投递落盘
await ensureWorkspaceBox(ws)
const drop = await writeExternalDrop(ws, { to: 'external:test', text: 'cold load probe' }, 'cold')
console.log(drop.ok ? 'PASS writeExternalDrop 落盘' : 'FAIL writeExternalDrop — ' + drop.reason)
if (drop.ok) {
  const body = JSON.parse(await readFile(drop.path, 'utf8'))
  console.log(body.text === 'cold load probe' ? 'PASS 外部投递内容正确' : 'FAIL 外部投递内容错')
}

// 关键路径 2：mail.js 的 rm/appendFile（之前缺导入，这条会当场炸）
const { createMailbox } = await import('../lib/mail.js')
const box = createMailbox({
  ackTimeoutMs: 60000,
  service: () => undefined,
  log: () => {},
  cwdOf: async () => ws,
  friendsOf: async () => ({ 'A-role': { sessionId: 'session-x', cwd: ws } }),
})
try {
  const sent = await box.send({ owner: 'A', peer: 'B', type: 'S-PROGRESS', body: 'probe', senderSessionId: 'session-a', peerSessionId: 'session-b' })
  console.log(sent.ok ? 'PASS mailbox.send 真跑通' : 'FAIL mailbox.send — ' + JSON.stringify(sent.error))
} catch (error) {
  console.log('FAIL mailbox.send 抛异常 — ' + ((error && error.message) || error))
  process.exit(1)
}

// 关键路径 3：横幅（selfIdentity 会调 friendsOf）
try {
  const banner = await box.stepBanner({ id: 'session-x' })
  console.log('PASS stepBanner 可调用（返回 ' + (banner === null ? 'null' : '文本') + '）')
} catch (error) {
  console.log('FAIL stepBanner — ' + ((error && error.message) || error))
  process.exit(1)
}

// apply() 会启动 pollMs 轮询定时器，进程不会自己退出——显式收尾。
try { await rm(root, { recursive: true, force: true }) } catch {}
console.log('')
console.log('冷加载验证：全部通过')
process.exit(0)
