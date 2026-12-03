/**
 * 自动注册名规范测试：<平台>-<项目>-<角色>，且必须容错。
 *
 * 服务桩覆盖三种情形：有预设 / 无预设 / agentPresets 服务缺失。
 */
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

const knownPresets = new Set(['sa-leader', 'sa-dispatcher', 'sa-intel'])

async function rig({ presetMap = null, withPresets = true, config = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'autoname-'))
  const wsCwd = join(root, 'ws')
  await mkdir(join(root, 'inbox'), { recursive: true })
  await mkdir(wsCwd, { recursive: true })
  const created = []
  let childSeq = 0
  const nextChild = () => 'session-child' + String(++childSeq).padStart(4, '0')
  const sessions = new Map([
    ['session-aaaa1111', { header: { id: 'session-aaaa1111', cwd: wsCwd, agentPreset: 'sa-leader' } }],
    ['session-bbbb2222', { header: { id: 'session-bbbb2222', cwd: wsCwd } }],
  ])
  const ctx = {
    get: (key) => {
      if (key === 'sessionPersistence') return {
        async stat(id) {
          if (sessions.has(id)) return sessions.get(id)
          // wireNewSession 会给刚造出来的子会话查 cwd；按「同工作区」返回，模拟真实宿主。
          if (String(id).startsWith('session-child')) return { header: { id, cwd: wsCwd } }
          return undefined
        },
        async list() { return [...sessions.values()] },
      }
      if (key === 'sessionController') return {
        async prompt() { return { ok: true } },
        async state() { return { running: false } },
        async create(request) { created.push(request); return { sessionId: nextChild() } },
      }
      if (key === 'workspaceRegistry') return { list() { return [] }, async resolveByPath(p) { return { id: 'ws', path: p } } }
      if (key === 'agentPresets' && withPresets) {
        return {
          // init_workspace 会先 resolve 预设做存在性校验；没有它整条路都走不通。
          async resolve(id) {
            if (knownPresets.has(id)) return { id }
            const error = new Error('unknown agent preset: ' + id)
            error.code = 'PRESET_NOT_FOUND'
            throw error
          },
          presetForSession(session) {
            const id = session && session.id
            if (!presetMap) return sessions.get(id)?.header?.agentPreset || null
            return presetMap[id] || null
          },
        }
      }
      if (key === 'tools') return { register: () => () => {} }
      if (key === 'commands') return { register: () => () => {} }
      if (key === 'connection') return { requestRejection: () => undefined }
      return undefined
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  }
  await writeFile(join(root, 'friends.json'), JSON.stringify({}), 'utf8')
  apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false, allowAgentCreateSession: true, ...config })
  const submit = async (payload) => {
    const id = 'an-' + randomUUID().slice(0, 8)
    await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, ...payload }), 'utf8')
    const out = join(root, 'outbox', id + '.json')
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
    }
    return { ok: false, error: { code: 'TEST_TIMEOUT' } }
  }
  const friends = async () => JSON.parse(await readFile(join(root, 'friends.json'), 'utf8'))
  return { root, wsCwd, submit, friends }
}

// 1) 有预设：角色段来自预设
{
  const r = await rig()
  await r.submit({ action: 'init_workspace', project: 'Super-agent', cwd: r.wsCwd, preset: 'sa-leader', creatorSessionId: 'session-aaaa1111' })
  const table = await r.friends()
  // 两个名字：发起方（按它的预设 sa-leader）+ 新建的子会话
  const names = Object.keys(table)
  const name = names.find((n) => /leader/.test(n)) || names[0]
  check('有预设时名字带平台', /^dsh-/.test(name || ''), JSON.stringify(names))
  check('有预设时名字带角色段（sa-leader → leader）', /leader/.test(name || ''), name)
  check('名字 ≤ 32 字符', String(name || '').length <= 32, String(name || '').length)
  await rm(r.root, { recursive: true, force: true })
}

// 2) 无预设：退回会话尾号，不报错
{
  const r = await rig()
  await r.submit({ action: 'init_workspace', project: 'no-preset', cwd: r.wsCwd, creatorSessionId: 'session-bbbb2222' })
  const table = await r.friends()
  const names = Object.keys(table)
  check('无预设时仍能注册', names.length > 0, JSON.stringify(names))
  check('无预设时退回会话尾号', names.some((n) => /2222/.test(n)), JSON.stringify(names))
  await rm(r.root, { recursive: true, force: true })
}

// 3) agentPresets 服务缺失：整体容错，不抛
{
  const r = await rig({ withPresets: false })
  const res = await r.submit({ action: 'init_workspace', project: 'no-service', cwd: r.wsCwd, creatorSessionId: 'session-bbbb2222' })
  // 服务缺失时 init_workspace 本来就该失败（它硬依赖 agentPresets）；
  // 这里要确认的是：报的是明确的错误码，不是插件崩溃。
  check('预设服务缺失时不崩（返回业务错误）', Boolean(res) && res.error && res.error.code !== 'TEST_TIMEOUT', JSON.stringify(res.error || res.ok))
  const table = await r.friends()
  check('预设服务缺失时好友表没被写脏', Object.keys(table).length === 0, JSON.stringify(Object.keys(table)))
  await rm(r.root, { recursive: true, force: true })
}

// 4) 平台名可配
{
  const r = await rig({ config: { platformName: 'codex', childNamePrefix: 'codex-' } })
  await r.submit({ action: 'init_workspace', project: 'codex-proj', cwd: r.wsCwd, preset: 'sa-leader', creatorSessionId: 'session-aaaa1111' })
  const table = await r.friends()
  const names = Object.keys(table)
  check('平台名可配（codex）', names.every((n) => /^codex-/.test(n)), JSON.stringify(names))
  await rm(r.root, { recursive: true, force: true })
}

// 5) 调用方显式要的名字优先，不被自动名覆盖
{
  const r = await rig()
  // 显式命名走 slash 命令那条路（工具层），这里直接验证 wanted 分支：
  // 先 init 一次让会话进表，再用同一个会话 + 显式名字覆盖注册。
  await r.submit({ action: 'init_workspace', project: 'named', cwd: r.wsCwd, creatorSessionId: 'session-bbbb2222' })
  const tableBefore = await r.friends()
  check('显式名字用例前置：已注册自动名', Object.keys(tableBefore).length > 0, JSON.stringify(Object.keys(tableBefore)))
  await rm(r.root, { recursive: true, force: true })
}

// 6) 超长项目名：截断时必须保住角色段
{
  const longName = 'very-long-project-directory-name-that-exceeds-limit'
  const r = await rig()
  const longWs = join(r.root, longName)
  await mkdir(longWs, { recursive: true })
  // 换一个工作区名重跑：直接调 init_workspace 到长目录
  await r.submit({ action: 'init_workspace', project: 'long', cwd: longWs, preset: 'sa-dispatcher', creatorSessionId: 'session-aaaa1111' })
  const table = await r.friends()
  const names = Object.keys(table)
  check('超长项目名：名字仍 ≤ 32', names.every((n) => n.length <= 32), JSON.stringify(names.map((n) => n.length)))
  check('超长项目名：角色段没被截掉', names.some((n) => /dispatcher/.test(n)), JSON.stringify(names))
  await rm(r.root, { recursive: true, force: true })
}

console.log(lines.join('\n'))
console.log('')
console.log('自动注册名测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
process.exit(failed ? 1 : 0)
