/** auto_succession 的队列层集成测试（桩宿主服务）。 */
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

async function makeRig(overrides) {
  const root = await mkdtemp(join(tmpdir(), 'auto-succ-'))
  const wsCwd = join(root, 'ws')
  await mkdir(join(wsCwd, '.dsh-mail'), { recursive: true })
  await mkdir(join(root, 'inbox'), { recursive: true })
  const seen = { created: [], prompts: [], titles: [] }
  const sessions = new Map([
    ['session-old', { header: { id: 'session-old', cwd: wsCwd, agentPreset: 'preset-x' } }],
    ['session-new', { header: { id: 'session-new', cwd: wsCwd } }],
  ])
  const controller = {
    async create(request) { seen.created.push(request); return { sessionId: 'session-new' } },
    async prompt(request) { seen.prompts.push(request); return { ok: true } },
    async resolveAgent(id) { return { agent: { id } } },
    async state() { return { running: false } },
  }
  const persistence = { async stat(id) { return sessions.get(id) }, async list() { return [...sessions.values()] } }
  const registry = { list() { return [] }, async resolveByPath(p) { return { id: 'ws', path: p } }, async archiveSession() {} }
  const titleService = { rename(agent, title) { seen.titles.push({ id: agent && agent.id, title }); return { title } } }
  const agentsSvc = { get(id) { return sessions.has(id) ? { id } : undefined } }
  const ctx = {
    get: (key) => {
      if (key === 'sessionController') return controller
      if (key === 'sessionPersistence') return persistence
      if (key === 'workspaceRegistry') return registry
      if (key === 'sessionTitle') return titleService
      if (key === 'agents') return agentsSvc
      if (key === 'tools') return { register: () => () => {} }
      if (key === 'commands') return { register: () => () => {} }
      if (key === 'connection') return { requestRejection: () => undefined }
      return undefined
    },
    on: () => () => {},
    effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
  }
  await writeFile(join(root, 'friends.json'), JSON.stringify({}), 'utf8')
  apply(ctx, { dir: root, dispatcher: true, pollMs: 50, sweepFriends: false, ...overrides })
  const submit = async (payload) => {
    const id = 'as-' + randomUUID().slice(0, 8)
    await writeFile(join(root, 'inbox', id + '.json'), JSON.stringify({ id, action: 'auto_succession', ...payload }), 'utf8')
    const out = join(root, 'outbox', id + '.json')
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      try { return JSON.parse(await readFile(out, 'utf8')) } catch { await new Promise((r) => setTimeout(r, 40)) }
    }
    return { ok: false, error: { code: 'TEST_TIMEOUT' } }
  }
  return { root, wsCwd, seen, submit }
}

// 1) 两个开关只开一个 → 拒绝
{
  const rig = await makeRig({ autoSuccession: true, allowAgentCreateSession: false })
  const res = await rig.submit({ callerSessionId: 'session-old' })
  check('只开自动接替、未开新建会话 → AUTO_SUCCESSION_DISABLED', res.ok === false && res.error && res.error.code === 'AUTO_SUCCESSION_DISABLED', JSON.stringify(res.error && res.error.code))
  check('被拒时不建会话', rig.seen.created.length === 0, String(rig.seen.created.length))
  await rm(rig.root, { recursive: true, force: true })
}

// 2) 两个都开 → 成功
{
  const rig = await makeRig({ autoSuccession: true, allowAgentCreateSession: true })
  const res = await rig.submit({ callerSessionId: 'session-old' })
  check('两开关都开 → ok', res.ok === true && res.newSessionId === 'session-new', JSON.stringify(res.error || res.newSessionId))
  check('新会话沿用原预设', rig.seen.created.length === 1 && rig.seen.created[0].agentPreset === 'preset-x', JSON.stringify(rig.seen.created[0]))
  check('旧会话标题标 [旧]', rig.seen.titles.some((t) => t.id === 'session-old' && t.title.startsWith('[旧]')), JSON.stringify(rig.seen.titles))
  const newTitle = rig.seen.titles.find((t) => t.id === 'session-new')
  check('新会话标题改成注册身份 id', Boolean(newTitle) && Boolean(res.newName) && newTitle.title === res.newName, JSON.stringify(newTitle))
  check('给新会话发了接手提示', rig.seen.prompts.some((p) => p.sessionId === 'session-new' && /archive_session/.test(JSON.stringify(p.content)) && JSON.stringify(p.content).includes('session-old')), JSON.stringify(rig.seen.prompts.map((p) => p.sessionId)))
  check('结果声明归档交给接替会话', res.archive === 'deferred-to-successor', String(res.archive))
  let pairs = {}
  try { pairs = JSON.parse(await readFile(join(rig.root, 'succession-pairs.json'), 'utf8')) } catch {}
  check('写入自动交接配对记录', Boolean(pairs['session-old']) && pairs['session-old'].newId === 'session-new', JSON.stringify(pairs))
  await rm(rig.root, { recursive: true, force: true })
}

// 3) 调用方会话不存在 → CALLER_NOT_FOUND
{
  const rig = await makeRig({ autoSuccession: true, allowAgentCreateSession: true })
  const res = await rig.submit({ callerSessionId: 'session-ghost' })
  check('调用方不存在 → CALLER_NOT_FOUND', res.ok === false && res.error && res.error.code === 'CALLER_NOT_FOUND', JSON.stringify(res.error && res.error.code))
  await rm(rig.root, { recursive: true, force: true })
}

console.log(lines.join('\n'))
console.log('')
console.log('auto_succession 测试：' + (lines.length - failed) + ' 通过 / ' + failed + ' 失败')
process.exit(failed ? 1 : 0)
