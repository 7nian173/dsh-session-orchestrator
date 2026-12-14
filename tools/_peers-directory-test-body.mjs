#!/usr/bin/env node
/**
 * 通讯录（lib/peers.js）测试：名字解析、能力推导、渐进式目录。
 *
 * 为什么单独测这一层：它决定「别的 harness 能不能找到、能不能被叫醒」，
 * 又全是纯函数，最适合在改动前把语义钉死。目录三级（平台 → 工作区 → 成员）
 * 是 2026-12-15 定下的渐进式披露，任何一级退回「全表平铺」都算回归。
 *
 * 用法：node tools/_peers-directory-test-body.mjs
 */
import {
  chooseChannel,
  splitAddress,
  buildName,
  capabilitiesOf,
  kindOf,
  normalizeConnectors,
  connectorOf,
  buildDirectory,
  cleanSegment,
  isValidName,
} from '../lib/peers.js'

let passed = 0
const failures = []
function ok(condition, label) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(label)
  console.error('  ✗ ' + label)
}
function eq(actual, expected, label) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  if (!same) console.error('    期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual))
  ok(same, label)
}

console.log('\n== 1. 名字解析：平台-工作区-身份 ==')
{
  const a = splitAddress('dsh-so-插件维护')
  eq([a.platform, a.workspace, a.role], ['dsh', 'so', '插件维护'], '三段式：dsh / so / 插件维护')
  eq(a.external, false, '三段式不是 external')
  eq(a.display, 'dsh-so-插件维护', '显示名与原名一致')

  const b = splitAddress('external:doubao-本地-console')
  eq([b.platform, b.workspace, b.role], ['doubao', '本地', 'console'], 'external: 前缀不参与分段')
  eq(b.external, true, 'external 标记保留')
  eq(b.display, 'doubao-本地-console', 'display 去掉前缀')

  const c = splitAddress('proxy-lead')
  eq([c.platform, c.workspace, c.role], ['proxy', '', 'lead'], '两段式旧名：平台 + 身份')
  eq(c.segments, 2, '两段式段数')

  const d = splitAddress('solo')
  eq([d.platform, d.workspace, d.role], ['', '', 'solo'], '一段式只当身份')

  // 显式字段优先：旧名字不改也能被正确归类
  const e = splitAddress('whatever', { platform: 'claude', wsLabel: 'proj', role: 'dev' })
  eq([e.platform, e.workspace, e.role], ['claude', 'proj', 'dev'], '显式字段优先于名字解析')
}

console.log('\n== 2. 拼名字与截断 ==')
{
  eq(buildName({ platform: 'dsh', workspace: 'so', role: '插件维护' }), 'dsh-so-插件维护', '三段正常拼')
  eq(buildName({ platform: 'dsh', workspace: '', role: 'lead' }), 'dsh-lead', '空工作区不产生双连字符')
  eq(buildName({}), '', '全空返回空串')
  const long = buildName({ platform: 'claude', workspace: 'a-very-long-workspace-name', role: 'reviewer' })
  ok(long.length <= 32, '超长名字截到 32：' + long)
  ok(long.startsWith('claude-'), '截断保住平台段')
  ok(long.endsWith('reviewer'), '截断保住身份段')
  ok(isValidName(long), '截断后仍是合法名字')
  eq(cleanSegment(' a--b  '), 'a-b', '清洗：压缩连字符、去空白')
}

console.log('\n== 3. 能力推导（旧数据免迁移）==')
{
  const external = capabilitiesOf({ sessionId: 'external:doubao-本地-console' }, {})
  eq(external, { cli: false, hooks: false, pull: 'file', wake: 'none' }, 'external 缺省：只能落文件、叫不醒')

  const dsh = capabilitiesOf({ sessionId: 'session-abc' }, {})
  eq(dsh, { cli: true, hooks: true, pull: 'prompt', wake: 'prompt' }, 'DSH 缺省：prompt 送达且能叫醒')

  const declared = capabilitiesOf(
    { sessionId: 'external:x-y-z', capabilities: { cli: true, hooks: false, pull: 'mcp', wake: 'none' } },
    {},
  )
  eq(declared, { cli: true, hooks: false, pull: 'mcp', wake: 'none' }, '自报能力优先')

  const fromConnector = capabilitiesOf({ sessionId: 'external:x-y-z' }, { capabilities: { cli: true, hooks: true, pull: 'mcp', wake: 'none' } })
  eq(fromConnector, { cli: true, hooks: true, pull: 'mcp', wake: 'none' }, '连接器默认能力兜底')
}

console.log('\n== 4. 类型推导 ==')
{
  eq(kindOf({ sessionId: 'session-abc' }, {}, null), 'dsh', 'DSH 会话 → dsh')
  eq(kindOf({ sessionId: 'external:a-b-c' }, {}, { cli: false, hooks: false, pull: 'mcp', wake: 'none' }), 'gui-mcp', '有 MCP 无 CLI → gui-mcp')
  eq(kindOf({ sessionId: 'external:a-b-c' }, {}, { cli: true, hooks: false, pull: 'file', wake: 'none' }), 'cli', '有 CLI → cli')
  eq(kindOf({ sessionId: 'external:a-b-c' }, {}, { cli: false, hooks: false, pull: 'file', wake: 'none' }), 'file', '只能落文件 → file')
  eq(kindOf({ sessionId: 'external:a-b-c' }, { kind: 'gui-mcp' }, null), 'gui-mcp', '连接器指定类型优先')
}

console.log('\n== 4b. 通道选择 ==')
{
  const dsh = chooseChannel({ sessionId: 'session-abc' }, {})
  eq(dsh.channel, 'prompt', '能叫醒 → prompt')

  const mcpPeer = chooseChannel({ sessionId: 'external:a-b-c' }, { capabilities: { cli: false, hooks: false, pull: 'mcp', wake: 'none' } })
  eq(mcpPeer.channel, 'file', '能拉不能醒 → file（落盘等它来取）')

  const filePeer = chooseChannel({ sessionId: 'external:a-b-c' }, {})
  eq(filePeer.channel, 'file', '旧外部角色（未声明能力）→ file')

  const dead = chooseChannel({ sessionId: 'external:a-b-c' }, { capabilities: { cli: false, hooks: false, pull: 'none', wake: 'none' } })
  eq(dead.channel, 'none', '拉不了也叫不醒 → none（应早失败）')

  const declaredPrompt = chooseChannel({ sessionId: 'external:a-b-c', capabilities: { cli: true, hooks: true, pull: 'mcp', wake: 'prompt' } }, {})
  eq(declaredPrompt.channel, 'prompt', '外部角色自报能醒 → prompt')
}

console.log('\n== 5. 连接器表 ==')
{
  const merged = normalizeConnectors({ doubao: { label: '豆包工作', order: 1 } })
  eq(merged.doubao.label, '豆包工作', '扁平写法覆盖默认')
  eq(merged.dsh.label, 'DSH', '未覆盖的默认保留')
  eq(connectorOf('doubao', merged).order, 1, '按平台取连接器')
  eq(connectorOf('nope', merged).kind, undefined, '未知平台返回空对象')
  const nested = normalizeConnectors({ connectors: { claude: { label: 'CC' } } })
  eq(nested.claude.label, 'CC', '嵌套写法也认')
}

console.log('\n== 6. 渐进式目录 ==')
{
  const table = {
    'dsh-so-插件维护': { sessionId: 'session-1', cwd: 'E:\\ws/so', state: 'running' },
    'dsh-本地-standard': { sessionId: 'session-2', cwd: 'E:\\ws/local' },
    'external:doubao-本地-console': { sessionId: 'external:doubao-本地-console', cwd: 'D:\\x' },
    'proxy-lead': { sessionId: 'session-3', cwd: 'E:\\QQBOT\\bata' },
    'dsh-secret-bot': { sessionId: 'session-4', hidden: true },
  }
  const connectors = normalizeConnectors({})

  const l1 = buildDirectory(table, connectors, {})
  eq(l1.level, 'platforms', '一级返回平台')
  eq(l1.platforms.map((p) => p.platform), ['dsh', 'doubao', 'proxy'], '平台按连接器顺序排')
  eq(l1.platforms[0].count, 2, 'dsh 平台 2 人（hidden 不计）')
  eq(l1.platforms[0].workspaceCount, 2, 'dsh 下 2 个工作区')
  eq(l1.platforms[0].label, 'DSH', '平台带标签')

  const l2 = buildDirectory(table, connectors, { platform: 'dsh' })
  eq(l2.level, 'workspaces', '二级返回工作区')
  eq(l2.workspaces.map((w) => w.workspace).sort(), ['本地', 'so'].sort(), '工作区名与人数')
  eq(l2.workspaces.find((w) => w.workspace === 'so').count, 1, 'so 工作区 1 人')

  const l3 = buildDirectory(table, connectors, { platform: 'dsh', workspace: 'so' })
  eq(l3.level, 'members', '三级返回成员')
  eq(l3.count, 1, '成员数')
  eq(l3.members[0].name, 'dsh-so-插件维护', '成员名')
  eq(l3.members[0].role, '插件维护', '成员身份段')
  eq(l3.members[0].capabilities.wake, 'prompt', '成员能力')
  eq(l3.members[0].cwd, 'E:\\ws/so', '成员级才给 cwd')

  const one = buildDirectory(table, connectors, { name: 'doubao-本地-console' })
  eq(one.level, 'peer', '按名字查（external: 可省）')
  eq(one.peer.kind, 'gui-mcp', '外部成员类型')
  eq(one.peer.external, true, '外部标记')

  const missing = buildDirectory(table, connectors, { name: 'nobody' })
  eq(missing.ok, false, '查不到返回 ok:false')
  eq(missing.error.code, 'PEER_NOT_FOUND', '查不到的错误码')

  const byKind = buildDirectory(table, connectors, { kind: 'gui-mcp' })
  eq(byKind.platforms.map((p) => p.platform), ['doubao'], '按类型过滤')

  const withHidden = buildDirectory(table, connectors, { includeHidden: true, platform: 'dsh', workspace: 'secret' })
  eq(withHidden.count, 1, 'includeHidden 才看得到 hidden')

  const hiddenByConnector = buildDirectory(table, normalizeConnectors({ proxy: { hidden: true } }), {})
  ok(!hiddenByConnector.platforms.some((p) => p.platform === 'proxy'), '连接器可整平台隐藏')

  // 平台名归一化：自报 "Doubao Work" 存成什么形状都要能用 doubao 查到
  const mixed = { 'external:doubao-本地-console': { sessionId: 'external:doubao-本地-console', platform: 'Doubao Work' } }
  eq(buildDirectory(mixed, connectors, { platform: 'doubao' }).level, 'workspaces', '平台归一化：doubao 命中 Doubao Work')
  eq(buildDirectory(mixed, connectors, { platform: 'doubao work' }).level, 'workspaces', '平台归一化：带空格也能命中')
}

console.log('\n' + (failures.length === 0 ? '✅ 全部通过' : '❌ 失败 ' + failures.length + ' 项') + '（断言 ' + passed + '）')
if (failures.length > 0) {
  for (const item of failures) console.error(' - ' + item)
  process.exit(1)
}
