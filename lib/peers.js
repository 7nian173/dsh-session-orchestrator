/**
 * peers.js — 通讯录：名字解析、能力推导、渐进式目录。
 *
 * 为什么单独一层：好友表里每条记录的「能怎么被找到、能怎么被叫醒」
 * 不该由调用方各写一遍。这里只做纯计算（不读盘、不写盘、不发信），
 * 读盘由 index.js 负责（friends.json / connectors.json）。
 *
 * 名字约定（2026-12-15 定）：`<平台>-<工作区>-<身份>`，最长 32 字符。
 *   dsh-so-插件维护         → dsh / so / 插件维护
 *   external:doubao-本地-console → doubao / 本地 / console（external: 只是寻址命名空间）
 *   proxy-lead              → proxy / (未指定) / lead（两段式旧名，按平台+身份解）
 *
 * 渐进式披露（目录三级，像查组织架构）：
 *   {}                       → 平台列表
 *   { platform }             → 该平台下的工作区
 *   { platform, workspace }  → 该工作区里的成员
 *   { name }                 → 单个成员详情
 */

export const MAX_NAME = 32
export const SEGMENT_JOIN = '-'
export const EXTERNAL_PREFIX = 'external:'

const PULL_VALUES = ['prompt', 'mcp', 'file', 'none']
const WAKE_VALUES = ['prompt', 'none']

/** 平台级连接器默认值：只描述「这个平台通常怎么被叫醒」，可有可无。 */
export const DEFAULT_CONNECTORS = {
  dsh: {
    label: 'DSH',
    kind: 'dsh',
    order: 10,
    capabilities: { cli: true, hooks: true, pull: 'prompt', wake: 'prompt' },
  },
  doubao: {
    label: '豆包',
    kind: 'gui-mcp',
    order: 20,
    capabilities: { cli: false, hooks: false, pull: 'mcp', wake: 'none' },
  },
  claude: {
    label: 'Claude Code',
    kind: 'cli',
    order: 30,
    capabilities: { cli: true, hooks: true, pull: 'mcp', wake: 'none' },
  },
  chatgpt: {
    label: 'ChatGPT',
    kind: 'gui-mcp',
    order: 40,
    capabilities: { cli: false, hooks: false, pull: 'mcp', wake: 'none' },
  },
  antigravity: {
    label: '反重力',
    kind: 'cli',
    order: 50,
    capabilities: { cli: true, hooks: false, pull: 'mcp', wake: 'none' },
  },
}

/** 名字里允许的字符，与 FRIEND_NAME 保持一致。 */
const VALID_NAME = /^[\w一-龥-]{1,32}$/

export function isValidName(name) {
  return typeof name === 'string' && VALID_NAME.test(name)
}

/** 单个段落的清洗：去掉不允许的字符、压缩连字符、去掉首尾连字符。 */
export function cleanSegment(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/[^\w一-龥-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_NAME)
}

/**
 * 拆名字。显式字段优先（row.platform / row.wsLabel / row.role），
 * 其次是三段式解析；两段式按「平台 + 身份」，一段式只当身份。
 * 旧名字（proxy-lead 这类）不会因此被拒绝，只是工作区显示为未指定。
 */
export function splitAddress(name, row) {
  const raw = String(name === undefined || name === null ? '' : name)
  const external = raw.startsWith(EXTERNAL_PREFIX)
  const body = external ? raw.slice(EXTERNAL_PREFIX.length) : raw
  const segments = body.split(SEGMENT_JOIN).filter(Boolean)
  const declared = row && typeof row === 'object' ? row : {}
  const fromSegments = (() => {
    if (segments.length >= 3) {
      return {
        platform: segments[0],
        workspace: segments.slice(1, -1).join(SEGMENT_JOIN),
        role: segments[segments.length - 1],
      }
    }
    if (segments.length === 2) return { platform: segments[0], workspace: '', role: segments[1] }
    if (segments.length === 1) return { platform: '', workspace: '', role: segments[0] }
    return { platform: '', workspace: '', role: '' }
  })()
  return {
    name: raw,
    display: body,
    external,
    segments: segments.length,
    platform: cleanSegment(declared.platform || fromSegments.platform),
    workspace: cleanSegment(declared.wsLabel || declared.workspaceLabel || fromSegments.workspace),
    role: cleanSegment(declared.role || fromSegments.role),
  }
}

/**
 * 拼名字：`平台-工作区-身份`，超长时先压工作区、再压身份，不切平台。
 * 返回空串表示三段都为空（调用方应退回旧逻辑）。
 */
export function buildName(parts) {
  const source = parts && typeof parts === 'object' ? parts : {}
  const platform = cleanSegment(source.platform)
  const workspace = cleanSegment(source.workspace)
  const role = cleanSegment(source.role)
  const head = [platform, workspace, role].filter(Boolean)
  if (head.length === 0) return ''
  let name = head.join(SEGMENT_JOIN)
  if (name.length <= MAX_NAME) return name
  // 平台和身份是辨认所必需，先牺牲工作区宽度。
  const suffix = role ? SEGMENT_JOIN + role : ''
  const budget = MAX_NAME - platform.length - suffix.length
  const shortWorkspace = budget > 1 && workspace ? workspace.slice(0, budget) : ''
  name = [platform, shortWorkspace, role].filter(Boolean).join(SEGMENT_JOIN)
  if (name.length <= MAX_NAME) return name
  // 还是超长：压身份尾巴，但保住最后一段的可读性。
  const keep = Math.max(2, MAX_NAME - (platform ? platform.length + 1 : 0))
  const shortRole = role.slice(-keep)
  name = [platform, workspace.slice(0, 4), shortRole].filter(Boolean).join(SEGMENT_JOIN)
  return name.slice(0, MAX_NAME).replace(/-+$/, '')
}

function normalizePull(value) {
  return PULL_VALUES.includes(value) ? value : null
}

function normalizeWake(value) {
  return WAKE_VALUES.includes(value) ? value : null
}

/**
 * 能力推导：自报 > 连接器默认 > 按类型兜底。
 * 兜底规则沿用 0.3.x 的隐含假设，旧数据不需要迁移：
 *   external: 前缀 → 不能跑命令、没有钩子、只能自己来拉文件、叫不醒
 *   其余（DSH 会话）→ 有 CLI、有钩子、靠 prompt 送达、能叫醒
 */
export function capabilitiesOf(row, connector) {
  const declared = (row && row.capabilities) || (connector && connector.capabilities) || null
  if (declared && typeof declared === 'object') {
    const pull = normalizePull(declared.pull)
    const wake = normalizeWake(declared.wake)
    return {
      cli: declared.cli === true,
      hooks: declared.hooks === true,
      pull: pull || (declared.cli === true ? 'file' : 'none'),
      wake: wake || 'none',
    }
  }
  const external = isExternal(row)
  if (external) return { cli: false, hooks: false, pull: 'file', wake: 'none' }
  return { cli: true, hooks: true, pull: 'prompt', wake: 'prompt' }
}

function isExternal(row) {
  const id = row && row.sessionId
  return typeof id === 'string' && id.startsWith(EXTERNAL_PREFIX)
}

/** 类型：连接器说了算，否则按能力推。 */
export function kindOf(row, connector, caps) {
  if (connector && typeof connector.kind === 'string' && connector.kind) return connector.kind
  const capabilities = caps || capabilitiesOf(row, connector)
  if (!isExternal(row) && capabilities.wake === 'prompt' && capabilities.hooks) return 'dsh'
  if (capabilities.cli) return 'cli'
  if (capabilities.pull === 'mcp') return 'gui-mcp'
  if (capabilities.pull === 'file') return 'file'
  return 'unknown'
}

/** 连接器表兼容三种写法：{connectors:{...}} / 扁平 {...} / 含 "*" 兜底。 */
export function normalizeConnectors(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const nested = source.connectors && typeof source.connectors === 'object' ? source.connectors : null
  const table = nested || source
  const merged = {}
  for (const [key, value] of Object.entries(DEFAULT_CONNECTORS)) merged[key] = { ...value }
  for (const [key, value] of Object.entries(table)) {
    if (key === 'connectors' || key.startsWith('$')) continue
    if (!value || typeof value !== 'object') continue
    const base = merged[key] || {}
    merged[key] = {
      ...base,
      ...value,
      capabilities: { ...(base.capabilities || {}), ...(value.capabilities || {}) },
    }
  }
  return merged
}

/** 某个平台用哪条连接器；找不到时用 "*"，再找不到用空对象。 */
export function connectorOf(platform, connectors) {
  const table = connectors && typeof connectors === 'object' ? connectors : DEFAULT_CONNECTORS
  if (platform && table[platform]) return table[platform]
  if (platform) {
    const want = normalizePlatform(platform)
    for (const [key, value] of Object.entries(table)) {
      const norm = normalizePlatform(key)
      if (norm === want || (want && norm.startsWith(want))) return value
    }
  }
  return table['*'] || {}
}

function connectorOrder(platform, connectors) {
  const order = connectorOf(platform, connectors).order
  return typeof order === 'number' && Number.isFinite(order) ? order : 9999
}

function connectorLabel(platform, connectors) {
  const label = connectorOf(platform, connectors).label
  return typeof label === 'string' && label ? label : platform || '(未分类)'
}

/** 表里一行 → 目录条目（不给 cwd 等路径，除非查到了成员级）。 */
export function entryOf(name, row, connectors) {
  const parts = splitAddress(name, row)
  const connector = connectorOf(parts.platform, connectors)
  const caps = capabilitiesOf(row, connector)
  return {
    name,
    display: parts.display,
    platform: parts.platform,
    platformLabel: connectorLabel(parts.platform, connectors),
    workspace: parts.workspace,
    role: parts.role,
    kind: kindOf(row, connector, caps),
    external: parts.external,
    capabilities: caps,
    hidden: connector.hidden === true || (row && row.hidden === true),
    order: connectorOrder(parts.platform, connectors),
    row: row || {},
  }
}

function byPosition(a, b) {
  return (
    a.order - b.order ||
    a.platform.localeCompare(b.platform) ||
    a.workspace.localeCompare(b.workspace) ||
    a.role.localeCompare(b.role) ||
    a.name.localeCompare(b.name)
  )
}

function memberOf(entry) {
  const row = entry.row || {}
  return {
    name: entry.name,
    role: entry.role,
    kind: entry.kind,
    platform: entry.platform,
    workspace: entry.workspace,
    capabilities: entry.capabilities,
    external: entry.external,
    state: row.state || null,
    cwd: row.cwd || null,
    updatedAt: row.updatedAt || null,
    // 身份交接关系（自动交接写进好友表）：谁接了谁的班，一眼可查
    ...(row.predecessor ? { predecessor: true } : {}),
    ...(row.successor ? { successor: true } : {}),
    ...(row.predecessorName ? { predecessorName: row.predecessorName } : {}),
    ...(row.successorName ? { successorName: row.successorName } : {}),
  }
}

/**
 * 渐进式目录。query 支持：
 *   name / platform / workspace / kind / includeHidden / verbose
 * 返回 { ok, level, ... }，level ∈ platforms|workspaces|members|peer。
 */
export function buildDirectory(table, connectors, query) {
  const store = table && typeof table === 'object' ? table : {}
  const options = query && typeof query === 'object' ? query : {}
  const includeHidden = options.includeHidden === true
  const all = Object.entries(store)
    .filter(([, row]) => row && row.sessionId)
    .map(([name, row]) => entryOf(name, row, connectors))
    .filter((entry) => includeHidden || !entry.hidden)

  // 单个成员：名字可以带 external: 也可以不带。
  if (options.name) {
    const asked = String(options.name).trim()
    const hit =
      all.find((entry) => entry.name === asked) ||
      all.find((entry) => entry.display === asked) ||
      all.find((entry) => entry.name === EXTERNAL_PREFIX + asked)
    if (!hit) return { ok: false, level: 'peer', error: { code: 'PEER_NOT_FOUND', message: 'unknown peer: ' + asked } }
    return { ok: true, level: 'peer', peer: memberOf(hit) }
  }

  const kind = typeof options.kind === 'string' && options.kind ? options.kind : null
  const platform = typeof options.platform === 'string' && options.platform ? options.platform.toLowerCase() : null
  const workspace = typeof options.workspace === 'string' ? options.workspace : null
  let rows = all
  if (kind) rows = rows.filter((entry) => entry.kind === kind)
  if (platform) rows = rows.filter((entry) => platformMatches(platform, entry.platform, entry.platformLabel))

  // 一级：平台
  if (!platform) {
    const map = new Map()
    for (const entry of rows) {
      const key = entry.platform || ''
      if (!map.has(key)) {
        map.set(key, {
          platform: key,
          label: entry.platformLabel,
          kinds: new Set(),
          workspaces: new Set(),
          count: 0,
          order: entry.order,
        })
      }
      const bucket = map.get(key)
      bucket.count += 1
      bucket.kinds.add(entry.kind)
      bucket.workspaces.add(entry.workspace || '')
    }
    const platforms = [...map.values()]
      .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
      .map((bucket) => ({
        platform: bucket.platform,
        label: bucket.label,
        count: bucket.count,
        kinds: [...bucket.kinds].sort(),
        workspaceCount: bucket.workspaces.size,
      }))
    return { ok: true, level: 'platforms', count: platforms.length, peers: rows.length, platforms }
  }

  // 二级：工作区
  if (workspace === null || workspace === undefined) {
    const map = new Map()
    for (const entry of rows) {
      const key = entry.workspace || ''
      if (!map.has(key)) map.set(key, { workspace: key, count: 0, roles: [] })
      const bucket = map.get(key)
      bucket.count += 1
      bucket.roles.push(entry.role || entry.name)
    }
    const workspaces = [...map.values()]
      .sort((a, b) => a.workspace.localeCompare(b.workspace))
      .map((bucket) => ({ workspace: bucket.workspace, count: bucket.count, roles: bucket.roles.sort() }))
    return {
      ok: true,
      level: 'workspaces',
      platform,
      label: connectorLabel(platform, connectors),
      count: workspaces.length,
      peers: rows.length,
      workspaces,
    }
  }

  // 三级：成员
  const members = rows
    .filter((entry) => (entry.workspace || '') === (workspace || ''))
    .sort(byPosition)
    .map((entry) => memberOf(entry))
  return { ok: true, level: 'members', platform, workspace, count: members.length, members }
}

/**
 * 通道选择：一封信该怎么送到这个 peer。
 *
 *   能叫醒（wake=prompt）        → 'prompt'：直接推进它的上下文
 *   叫不醒但能自己拉（mcp/file）  → 'file'  ：落盘，等它下次来取
 *   两条都没有（pull=none）      → 'none'  ：别写账本，早失败（E_NO_CHANNEL）
 *
 * 早失败比「写进去然后谁也不看」好：后者会让发信方以为已送达。
 */
export function chooseChannel(row, connector) {
  const capabilities = capabilitiesOf(row, connector)
  if (capabilities.wake === 'prompt') return { channel: 'prompt', capabilities }
  if (capabilities.pull === 'mcp' || capabilities.pull === 'file') return { channel: 'file', capabilities }
  return { channel: 'none', capabilities }
}

/** 平台名归一化：大小写、空格、连字符、下划线都不算区别（Doubao Work / doubao-work / 豆包 各自保留语义）。 */
export function normalizePlatform(value) {
  return String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
}

/** 平台是否命中查询：完全相等，或一方是另一方的前缀（doubao 命中 doubao-work）。 */
export function platformMatches(asked, candidate, label) {
  const want = normalizePlatform(asked)
  if (!want) return true
  const values = [normalizePlatform(candidate), normalizePlatform(label)].filter(Boolean)
  return values.some((value) => value === want || value.startsWith(want) || (want.length > 1 && want.startsWith(value)))
}
