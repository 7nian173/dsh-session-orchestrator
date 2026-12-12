/** 误建会话的兜底提醒（闲置会话 → 创建者收到一次提醒）集成测试。 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

let failed = 0
const lines = []
const check = (name, ok, detail) => {
  lines.push((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
  if (!ok) failed += 1
}

async function makeRig() {
  const root = await mkdtemp(join(tmpdir(), 'creation-ledger-'))
  const home = join(root, 'home')
  const wsCwd = join(root, 'ws')
  await mkdir(join(wsCwd, '.dsh-mail'), { recursive: true })
  for (const d of ['inbox', 'jumps/links', join('home', 'storages', 'session_projcache', 'sessions'), join('home', 'storages')]) {
    await mkdir(join(root, d), { recursive: true })
  }
  const seen = { prompts: [], tools: [] }
  const controller = {
    async prompt(request) { seen.prompts.push(request); return { ok: true } },
    async state() { return { running: false } },
  }
  const ctx = {
    get: (key) => {
      if (key === 'sessionController') return controller
      if (key === 'sessionPersistence') return { async stat() { return undefined }, async list() { return [] } }
      if (key === 'workspaceRegistry') return { list() { return [] }, async resolveByPath(p) { return { id: 'ws', path: p } } }
      if (key === 'tools') return { register: (def) => { seen.tools.push(def); return () => {} } }
      if (key === 'commands') return { register: () => () => {} }
      return undefined
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  }
  process.env.DSH_HOME = home
  await writeFile(join(root, 'friends.json'), JSON.stringify({}), 'utf8')
  apply(ctx, { dir: root, dispatcher: true, pollMs: 50, creationIdleMinutes: 5 })
  return { root, home, seen, wsCwd }
}

async function seedSession(home, id, blank) {
  const p = join(home, 'storages', 'session_projcache', 'sessions', id + '.json')
  await writeFile(p, JSON.stringify({ version: 7, record: { rows: { sessionListMetadata: { ver: 1, seq: 9, val: { blank } } } } }), 'utf8')
}

async function seedLink(root, id, creator, ageMinutes) {
  const at = new Date(Date.now() - ageMinutes * 60000).toISOString()
  await writeFile(join(root, 'jumps', 'links', id + '.json'), JSON.stringify({ creatorSessionId: creator, workspace: 'D:\\ws', preset: 'standard', createdAt: at }), 'utf8')
}

// 1) 空会话 + 建了 60 分钟 → 提醒创建者一次，并标记 idleNotifiedAt
{
  const rig = await makeRig()
  await seedSession(rig.home, 'session-blank', true)
  await seedLink(rig.root, 'session-blank', 'session-creator', 60)
  await new Promise((r) => setTimeout(r, 1200))
  const hit = rig.seen.prompts.filter((p) => p.sessionId === 'session-creator' && /闲置提醒/.test(JSON.stringify(p.content)))
  check('空会话闲置 → 提醒创建者', hit.length === 1, JSON.stringify(rig.seen.prompts.map((p) => p.sessionId)))
  const link = JSON.parse(await readFile(join(rig.root, 'jumps', 'links', 'session-blank.json'), 'utf8'))
  check('提醒后打上 idleNotifiedAt（不重复打扰）', Boolean(link.idleNotifiedAt), JSON.stringify(link))
  await rm(rig.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

// 2) 已经用过的会话 → 不提醒
{
  const rig = await makeRig()
  await seedSession(rig.home, 'session-used', false)
  await seedLink(rig.root, 'session-used', 'session-creator', 60)
  await new Promise((r) => setTimeout(r, 1200))
  check('用过的会话不提醒', rig.seen.prompts.length === 0, JSON.stringify(rig.seen.prompts))
  await rm(rig.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

// 3) 刚建出来的（未到时限）→ 不提醒
{
  const rig = await makeRig()
  await seedSession(rig.home, 'session-fresh', true)
  await seedLink(rig.root, 'session-fresh', 'session-creator', 1)
  await new Promise((r) => setTimeout(r, 1200))
  check('未到闲置时限不提醒', rig.seen.prompts.length === 0, JSON.stringify(rig.seen.prompts.map((p) => p.sessionId)))
  await rm(rig.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

// 4) 工具描述里要有「子代理 vs 建会话」的判据
{
  const rig = await makeRig()
  const spawned = rig.seen.tools.filter((t) => ['session_init_workspace', 'session_handoff'].includes(t.name))
  check('两个建会话工具都在', spawned.length === 2, JSON.stringify(rig.seen.tools.map((t) => t.name)))
  check(
    '描述里写明一次性任务用 subagent',
    spawned.every((t) => /subagent/.test(t.description || '') && /persistent identity/i.test(t.description || '')),
    spawned.map((t) => t.description.slice(-80)).join(' | '),
  )
  await rm(rig.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
}

console.log(lines.join('\n'))
console.log('')
console.log('闲置会话提醒测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
process.exit(failed ? 1 : 0)
