/**
 * 信箱（v3·推送优先 + 事件驱动）
 *
 * 参照 DSH 原生写法（`dsh-agent-teams` 的 mailbox.js / scheduler.js）：
 *   - 消息是**状态文件里的记录**，不再用文件夹当状态机；
 *   - 投递 = prompt，文本带回执标记；只有真的进了对方某一轮（`agent/pre-step` 放行）才算"对方知道了"；
 *   - 对方忙 = 回执迟迟不出现，而不是投递报错；
 *   - 唤醒靠 **idle 边**（`agent/status`）+ 每封信一个一次性定时器，**没有每秒扫描**。
 *
 * 状态：pending(已写) → pushed(已入队) → delivered(已进对方一轮) → acked(对方回了回执) → blocked(待办) → done
 *
 * 磁盘（v6，一切按工作区走）：
 *   <工作区>/.dsh-mail/_letters.json   该工作区的信件状态
 *   <工作区>/.dsh-mail/envelope/<id>.<side>.md  两侧各一份信封本体
 *   <工作区>/.dsh-mail/_index.json     状态索引（A/P/R/B/D 路径）
 *   <工作区>/.dsh-mail/_ledger.json    每次动作的留痕
 *   <工作区>/.dsh-mail/group.json      会话群路由表
 */

/**
 * ── 信封标准格式与状态字母表（v6 定稿；旧脚本 mail_send.py / 邮箱模板 不在本机，本表为自定并落码）──
 *
 * 一封信只有一个本体，但**两侧各留一份**（发信方 / 收信方），用 side 字段区分：
 *
 *   <工作区根>/.dsh-mail/envelope/<mail_id>.<side>.md
 *
 * 信封正文 = YAML 头 + 空行 + Markdown 正文：
 *
 *   ---
 *   mail_id: M-YYYYMMDD-NNNN
 *   type: S-PROGRESS            # 取值见 VALID_TYPES
 *   from: <发信方注册名>
 *   to: <收信方注册名>
 *   timestamp: 2026-11-17T09:00:00.000Z
 *   status: awaiting_ack        # 见下表，目录与它严格绑定
 *   side: from                  # from | to，标明这份留痕属于哪一侧
 *   dir_owner: session-xxxx     # 该侧会话 ID，归档/已处理时用它区分
 *   ack_of: M-...               # 仅 S-ACK
 *   path: S>P>D                 # 状态索引：这封信到目前为止走过的路径
 *   ---
 *   <正文>
 *
 * 状态 ↔ 目录 ↔ 字母（字母只用于 path 索引，便于一眼看出过程）：
 *
 *   取字母规则：**一律取状态英文名首字母**（pending=P、awaiting_ack=A、running=R、blocked=B、done=D）。
 *
 *   status        目录     字母   含义
 *   pending       Inbox       P      到了对端，未读未动
 *   awaiting_ack  Sent        A      已出手，等回执
 *   running       Processing  R      对端已开始处理
 *   blocked       Todo        B      投不出去 / 超时没人回 / 显式阻塞
 *   expired       Expired     E      被 S-EXPIRE 撤销（终态）
 *   done          Resolved    D      闭环
 *
 * path 规则：只追加不回退；分支照实记（如 A>B>D）。典型：发信方 A>R>D，收信方 P>R>D。
 */
/** 字母 = 状态英文名首字母（人类 10:26 定）；同一状态的多种内部写法归一 */
export const STATUS_CODES = {
  pending: 'P',
  awaiting_ack: 'A',
  pushed: 'A',
  delivered: 'R',
  running: 'R',
  acked: 'R',
  blocked: 'B',
  expired: 'E',
  done: 'D',
}

/** 字母 → 目录名（五件套；同一状态的多种内部写法归一） */
/**
 * 状态 → 目录名。**固定英文，不做本地化、不做配置**：
 * 这个映射会同时出现在信封头、索引、工具返回值和 README 表格里，
 * 任何一处改名都会让另外三处对不上，agent 会把状态当成别的东西。
 */
export const STATUS_DIRS = {
  pending: 'Inbox',
  awaiting_ack: 'Sent',
  pushed: 'Sent',
  delivered: 'Processing',
  running: 'Processing',
  acked: 'Processing',
  blocked: 'Todo',
  expired: 'Expired',
  done: 'Resolved',
}
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const VALID_TYPES = new Set([
  'S-PROJ-INIT', 'S-HANDOVER', 'S-PROGRESS', 'S-ACK', 'S-TODO-NOTICE', 'S-EXPIRE',
  'T-ASSIGN', 'T-ACCEPT-REQ', 'T-ACCEPT-RES',
  'I-PLAN-FUSE', 'I-CODE-FUSE',
  'R-PLAN-PROPOSAL', 'R-HUMAN-DECISION', 'R-REJECT', 'R-CLOSEOUT', 'R-ALERT',
  // 与 dsh-safe-restart 的联动（2026-12-15）：申请单 / 回执单
  'S-RESTART-REQUEST', 'S-RESTART-RESULT',
])

// 导出是为了让工具层 schema 测试能交叉验证：
// **后端要求的每个必填字段，工具 schema 必须也能传。**
// 2026-11-20 两次同一形状的 bug（evidence、S-TODO-NOTICE 三字段）都是
// 「后端加了 / 工具层没跟上」，靠人记不住，只能靠这个交叉检查兜住。
export const REQUIRED_EXTRA = {
  'S-ACK': ['ack_of'],
  'S-TODO-NOTICE': ['todo_of', 'stuck_since', 'elapsed_minutes', 'reason'],
  'S-EXPIRE': ['expire_of', 'reason'],
}

const TODO_VAGUE = new Set(['卡住了', '没进展', '有问题'])
const MARK = /〔信箱·(M-\d{8}-\d{4})〕/g

/** 旧送达节拍（v6 遗留）；v0.2 起不再重推，保留常量只为读旧账本时不炸。 */
const SENTINEL_DELAYS = [10000, 5000, 3000, 2000]

/**
 * 信使通道默认参数（v0.2 §5–§8）。
 *   intervalMs    通道节奏：一条一条投，投完等这么久再取下一条
 *   maxAttempts   单条投递失败重试上限，超过即 dropped
 *   busyHoldMs    目标持续在任务中超过这么久 → 信转待办（holding）
 *   staleAfterMs  信封静置超过这么久仍未处理 → 允许补一次催收（看门狗）
 *   digestGapMs   形态 B 摘要的最小间隔；数字没变不重发
 *   maxNoticeA    单封最多催收次数（含首次）
 */
const COURIER_DEFAULTS = { intervalMs: 5000, maxAttempts: 3, busyHoldMs: 180000, staleAfterMs: 1800000, digestGapMs: 600000, maxNoticeA: 2 }

/** 背压豁免：这两类是对已有信的动作，不该被它自己挡住。 */
const BACKPRESSURE_EXEMPT = new Set(['S-ACK', 'S-TODO-NOTICE', 'S-EXPIRE'])

/** 同一封信在两份文件里出现（历史重复）时，按这个顺序取更靠后的那份。 */
const STATUS_RANK = { pending: 0, pushed: 1, delivered: 2, blocked: 3, acked: 4, done: 5, expired: 6 }

/** 真正「还在途、对方还没见过」的状态。门控与在途闸门只认这三种；
    历史版本留下的 `running` 之类未知状态不许把通道和唤醒永久堵死（实盘遇到过 5 封）。 */
const LIVE_STATUS = new Set(['pending', 'pushed', 'delivered'])

/** controller.prompt 的 signal 参数必传（0.5.0 复验：缺参数会抛 throwIfAborted）。 */
const signalNow = () => new AbortController().signal

/**
 * 回执标记。0.3.1 起索引文本不再带它（省 token 与 KV cache），
 * 但仍作为 export 保留：第三方看板/脚本可能用它做匹配。
 */
export function receiptOf(mailId) {
  return '〔信箱·' + mailId + '〕'
}

/** 信件 id 只允许这套字符：它会被直接拼进信封文件名，放行 `..` 就等于允许写到工作区外。 */
const SAFE_MAIL_ID = /^[A-Za-z0-9._-]{1,80}$/

export function isSafeMailId(value) {
  if (typeof value !== 'string') return false
  if (!SAFE_MAIL_ID.test(value)) return false
  if (value.includes('..')) return false
  if (value.startsWith('.')) return false
  return true
}

export function validateLetter(meta) {
  const issues = []
  for (const key of ['mail_id', 'type', 'from', 'to']) if (!meta[key]) issues.push('缺必填字段: ' + key)
  if (meta.mail_id && !isSafeMailId(String(meta.mail_id))) issues.push('mail_id 含非法字符（只允许字母数字 . _ -，且不能含 .. 或以 . 开头）: ' + meta.mail_id)
  if (meta.type && !VALID_TYPES.has(meta.type)) issues.push('type 不在清单: ' + meta.type)
  for (const key of REQUIRED_EXTRA[meta.type] || []) if (!meta[key]) issues.push(meta.type + ' 缺必填字段: ' + key)
  if (meta.type === 'S-TODO-NOTICE') {
    const reason = String(meta.reason || '')
    if (reason.length < 4 || TODO_VAGUE.has(reason)) issues.push('S-TODO-NOTICE 的 reason 太短或是空话：' + reason)
  }
  return issues
}

/**
 * 粗略 token 估算（人类 2026-12-09 决定的「信件 token 消耗记录」用）。
 * 只做消耗量级记录，不是精确计费：CJK 约 1.5 字/token，其余约 4 字符/token。
 */
export function estimateTokens(text) {
  const s = String(text || '')
  if (!s) return 0
  let cjk = 0
  let other = 0
  for (const ch of s) {
    const c = ch.codePointAt(0)
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk += 1
    } else {
      other += 1
    }
  }
  return Math.ceil(cjk / 1.5 + other / 4)
}

/** 从一条消息的 text 块里捞出所有信箱回执标记（给 agent/pre-step 用）。 */
export function mailIdsInMessages(messages) {
  const found = new Set()
  for (const message of messages || []) {
    for (const block of message && Array.isArray(message.content) ? message.content : []) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        for (const match of block.text.matchAll(MARK)) found.add(match[1])
      }
    }
  }
  return [...found]
}

export function createMailbox(options) {
  if (options.mailDirName) setMailDirName(options.mailDirName)
  const ackTimeoutMs = options.ackTimeoutMs
  // 本实例的平台标识（人类 2026-12-09：token 消耗要按平台分类，如 DSH / Claude Code）
  const platformName = typeof options.platformName === 'string' && options.platformName.trim() ? options.platformName.trim() : 'dsh'
  // 提醒节奏（阶段 4）：deliveredAt 之后对收信方的分级 steer 提醒。
  //   reminderIntervalMs  送达后这么久没「真读过」→ 提醒一次
  //   escalateAfterMs     再这么久还没读 → 强提醒一次（最多两次，然后交给 ack-timeout 链）
  // 「真读过」= openedAt（mail_read）/ inbox-pull / acked；noteStep 的 in-turn 不算——
  // 那只说明索引卡进了上下文，正是提醒要覆盖的场景。
  const reminderCfg = {
    // 下限 50ms：短间隔（测试、急性子工作流）必须真按间隔走，不能被默认值吞掉；
    // 设置页的 zod/sanitize 另有 1s 下限挡手滑。
    reminderIntervalMs: Number(options.reminderIntervalMs) >= 50 ? Number(options.reminderIntervalMs) : 120000,
    escalateAfterMs: Number(options.escalateAfterMs) >= 50 ? Number(options.escalateAfterMs) : 240000,
  }
  const service = options.service
  const log = options.log || (() => {})

  const cwdOf = options.cwdOf || (async () => undefined)
  /**
   * 外部平台虚拟角色的信箱目录：它们没有 DSH 会话，cwdOf(sessionId) 永远解析不到，
   * 只能由 Host 侧从好友表里查（external: 前缀的那一行带 cwd）。
   */
  const peerCwdOf = options.peerCwdOf || (async () => undefined)
  /**
   * 对端能力：由 Host 侧注入（好友表 + connectors.json）。
   * 以前这里是隐含假设（external: 落盘、其余 prompt），0.4.0 起改成问一次能力；
   * 拿不到就退回老规则，行为不变。
   */
  const capabilitiesOfPeer =
    typeof options.capabilitiesOfPeer === 'function'
      ? options.capabilitiesOfPeer
      : async (id) => (isExternalId(id) ? { cli: false, hooks: false, pull: 'file', wake: 'none' } : { cli: true, hooks: true, pull: 'prompt', wake: 'prompt' })
  const listedCwds = options.cwds || (async () => [])
  const fallbackCwd = options.fallbackCwd
  /** 自动建群阈值：A↔B 往返回信达到这么多封就建群（v6 补，默认 3）。 */
  const groupThreshold = Math.max(2, Number(options.groupAutoThreshold) || 3)
  /** 软释放：对方一直不 ack 时，等这么久就放行下一封（0 = 关闭，只认显式 ack）。 */
  const releaseMs = Number.isFinite(Number(options.backpressureReleaseMs)) ? Math.max(0, Number(options.backpressureReleaseMs)) : 600000
  /** 专用通道闲置多久退休：以前三处硬编码 600000，配置里声明了却没人用。 */
  const taskChannelIdleMs = Number.isFinite(Number(options.taskChannelIdleMs)) ? Math.max(0, Number(options.taskChannelIdleMs)) : 600000
  /** 会话是否已归档（由 Host 侧注入；缺省视为未归档）。 */
  const isArchived = typeof options.isArchived === 'function' ? options.isArchived : async () => false
  /** 好友表读取（Host 注入）。mail.js 自己没有磁盘路径，不能自己读。 */
  const friendsOf = typeof options.friendsOf === 'function' ? options.friendsOf : async () => ({})

  /** 平台标识规范化：已知写法归一（dsh→DSH, claude code→Claude Code），未知保留原样。 */
  function canonicalPlatform(raw) {
    const v = String(raw || '').trim()
    if (!v) return canonicalPlatform(platformName)
    const k = v.toLowerCase().replace(/[\s_]+/g, '-')
    if (k === 'dsh' || k === 'deepseek-harness' || k === 'deepseek') return 'DSH'
    if (k === 'claude-code' || k === 'claudecode' || k === 'cc' || k === 'claude') return 'Claude Code'
    if (k === 'muse') return 'Muse'
    if (k === 'external') return 'external'
    return v
  }

  /**
   * 身份 → 平台：先看好友表里登记的平台字段；否则本实例兜底 platformName。
   * 好友表行形如 { name, sessionId, platform?, cwd? }。
   */
  async function platformOfIdentity(name, sessionId) {
    try {
      const table = await friendsOf()
      let row = sessionId ? Object.values(table).find((r) => r && r.sessionId === sessionId) : null
      if (!row && name) row = table[String(name).trim()]
      if (row && row.platform) return canonicalPlatform(row.platform)
      // 未显式登记：external: 前缀的外部身份，若无平台字段则记 external（可后续在注册时补）
      if (typeof sessionId === 'string' && sessionId.startsWith('external:') && !row) return 'external'
    } catch {}
    return canonicalPlatform(platformName)
  }
  /** mailId → timer */
  const timers = new Map()
  /** 聚合缓存：每封信都带 _cwd（它落盘的工作区根） */
  let letters = []
  let seq = {}
  let loaded = false
  /** cwd → { box, loaded }；letters 由聚合缓存按 _cwd 分片写回 */
  const boxes = new Map()
  function boxOf(cwd) {
    let st = boxes.get(cwd)
    if (!st) {
      st = { box: workspaceBox(cwd), loaded: false }
      boxes.set(cwd, st)
    }
    return st
  }

  /** 汇总各工作区的 _letters.json；第一次把已注册会话的工作区都拉一遍。 */
  async function load() {
    if (loaded) return
    const cwds = new Set(boxes.keys())
    try {
      for (const cwd of (await listedCwds()) || []) if (typeof cwd === 'string' && cwd) cwds.add(cwd)
    } catch (error) {
      log('listedCwds failed', error && error.message)
    }
    for (const cwd of cwds) await loadOne(cwd)
    // 通道跟信件同批加载：重启后排队条目直接从 _courier.json 续上
    for (const cwd of cwds) await courierOf(cwd)
    loaded = true
  }

  async function loadOne(cwd) {
    const state = boxOf(cwd)
    if (state.loaded) return
    try {
      const raw = JSON.parse(await readFile(state.box.state, 'utf8'))
      for (const letter of Array.isArray(raw.letters) ? raw.letters : []) {
        // 落盘文件也可能被改过：非法 id（含 .. / 盘符 / 路径分隔符）直接丢弃，
        // 否则它会被拼进信封路径，读到就等于允许穿越。
        if (!letter || !letter.id || !isSafeMailId(String(letter.id))) continue
        letter._cwd = cwd
        const dup = letters.find((existing) => existing.id === letter.id)
        if (dup) {
          // 历史遗留的重复副本：取状态更靠前的那份（acked/done 盖过 delivered），
          // 否则一次 ack 落在哪份文件上，重启后就取决于加载顺序。
          const mine = STATUS_RANK[letter.status] ?? -1
          const theirs = STATUS_RANK[dup.status] ?? -1
          if (mine > theirs) {
            // ⚠️ `_cwd` 不能被覆盖，而且要把两个工作区都记下来。
            //
            // 一封信在物理上可以属于两个工作区（跨区发信时两侧各存一份），
            // 但 `_cwd` 是单值字段 —— 整份覆盖之后，只有胜出的那份 `_cwd`
            // 留在内存里，saveNow() 按 `_cwd` 分组就只会写一侧，
            // **另一侧的磁盘永远停在旧状态**。
            //
            // 实盘后果（使用方 lead 报的缺陷 2）：M-20261117-0066 在
            // E 侧 `delivered`、D 侧 `done`，ack 返回 done 但待办里还在。
            // 它扫出 4 封同类冲突，其中 3 封就是「清不掉的 running 僵尸信」。
            const keepCwds = new Set()
            for (const c of [...(dup._cwds || []), dup._cwd, ...(letter._cwds || []), letter._cwd]) {
              if (typeof c === 'string' && c) keepCwds.add(c)
            }
            // 只合并已知字段，别让落盘文件里的 __proto__ 之类键改掉对象原型
            for (const [key, value] of Object.entries(letter)) {
              if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
              if (key === '_cwd' || key === '_cwds') continue
              dup[key] = value
            }
            dup._cwds = [...keepCwds]
          } else {
            // 这一份状态更低，但它的工作区仍要记住，否则同样只写一侧
            const keepCwds = new Set()
            for (const c of [...(dup._cwds || []), dup._cwd, ...(letter._cwds || []), letter._cwd]) {
              if (typeof c === 'string' && c) keepCwds.add(c)
            }
            dup._cwds = [...keepCwds]
          }
          continue
        }
        letter._cwds = [cwd]
        letters.push(letter)
      }
      for (const [key, value] of Object.entries(raw.seq || {})) {
        if (Number.isFinite(Number(value))) seq[key] = Math.max(Number(seq[key]) || 0, Number(value))
      }
    } catch {
      // 没有文件 = 空箱
    }
    state.loaded = true
  }

  /** 写入串行化：通道 drain 与定时器会并发落盘，Windows 上 rename 撞锁会 EPERM。 */
  let writeQueue = Promise.resolve()
  function serialize(task) {
    const run = writeQueue.then(task)
    writeQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 按工作区分片写回各自磁盘。
   *
   * ⚠️ 一封跨区信可能同时属于两个工作区（两侧各存一份），
   * 所以按 `_cwds`（复数）分组，**每个工作区都要写**。
   * 旧实现只按 `_cwd`（单值）分组，配合 loadOne 里 `_cwd` 被整份覆盖，
   * 结果是只写胜出的那一侧，另一侧永远停在旧状态 —— ack 返回 done
   * 但那一侧的待办里还在（使用方 lead 报的缺陷 2，实测 M-20261117-0066）。
   */
  async function save() {
    return serialize(saveNow)
  }

  async function saveNow() {
    const groups = new Map()
    for (const letter of letters) {
      const cwds = Array.isArray(letter._cwds) && letter._cwds.length > 0 ? letter._cwds : letter._cwd ? [letter._cwd] : []
      for (const cwd of cwds) {
        if (!cwd) continue
        if (!groups.has(cwd)) groups.set(cwd, [])
        groups.get(cwd).push(letter)
      }
    }
    for (const [cwd, list] of groups) {
      const state = boxOf(cwd)
      let registered = true
      try {
        await readFile(state.box.ledger, 'utf8')
      } catch {
        registered = false
      }
      if (!registered) continue
      await mkdir(dirname(state.box.state), { recursive: true })
      // 与磁盘合并再写：进程里可能只有局部视图（新实例、加载失败、多实例并存），
      // 直接覆盖会把别人的信件整批抹掉。磁盘上的信只要能读到就保留，内存里的更新优先。
      try {
        const raw = JSON.parse(await readFile(state.box.state, 'utf8'))
        for (const [key, value] of Object.entries(raw.seq || {})) {
          if (Number.isFinite(Number(value))) seq[key] = Math.max(Number(seq[key]) || 0, Number(value))
        }
        const memory = new Set(list.map((letter) => letter.id))
        for (const letter of Array.isArray(raw.letters) ? raw.letters : []) {
          if (!letter || !letter.id || memory.has(letter.id)) continue
          letter._cwd = cwd
          list.push(letter)
          letters.push(letter)
          memory.add(letter.id)
        }
      } catch {
        // 磁盘上没有这个文件，或读不动：照常写内存里的这份
      }
      const tmp = state.box.state + '.' + Math.random().toString(16).slice(2, 8) + '.tmp'
      // sentinel.timer 是 Timeout 对象，不能进 JSON；落盘只存可序列化的字段。
      // `_cwds` 必须写进磁盘：它记录「这封信在哪几个工作区各有一份副本」，
      // 只存在内存里的话，重启后 loadOne 又只能拿到单值 `_cwd`，
      // 跨区双副本会再次退化成「只写一侧」（使用方报的缺陷 2 的根因之一）。
      const plain = list.map((letter) => {
        const base = letter.sentinel
          ? (() => {
              const { timer, ...rest } = letter.sentinel
              return { ...letter, sentinel: rest }
            })()
          : { ...letter }
        if (Array.isArray(letter._cwds) && letter._cwds.length > 0) base._cwds = letter._cwds
        return base
      })
      await writeFile(tmp, JSON.stringify({ letters: plain, seq }, null, 2), 'utf8')
      await rename(tmp, state.box.state)
    }
  }

  function nextMailId(now = new Date()) {
    const pad = (value) => String(value).padStart(2, '0')
    const day = String(now.getFullYear()) + pad(now.getMonth() + 1) + pad(now.getDate())
    const key = 'M-' + day
    seq[key] = (Number.isFinite(seq[key]) ? seq[key] : 0) + 1
    return 'M-' + day + '-' + String(seq[key]).padStart(4, '0')
  }

  function find(mailId) {
    return letters.find((letter) => letter.id === mailId)
  }

  /* ── 会话群（v6 补）：group.json 只做路由，不代收回执 ───────────── */

  async function readGroup(cwd) {
    const state = boxOf(cwd)
    try {
      const data = JSON.parse(await readFile(state.box.group, 'utf8'))
      return { groups: Array.isArray(data.groups) ? data.groups : [] }
    } catch {
      return { groups: [] }
    }
  }

  /**
   * 原子写 JSON：先写临时文件再 rename。
   *
   * 为什么必须原子：这些状态文件是 read-modify-write 的（group / ledger / index / courier）。
   * 直接用 writeFile 时，进程在写一半时崩掉会留下半截 JSON，
   * 而读取侧 catch 之后会静默回退成 `{}` —— 整份群表/台账就此丢掉，且没有任何提示。
   * save() 早就是原子的，这几个漏了。
   */
  async function writeJsonAtomicTo(path, value) {
    const tmp = path + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 8) + '.tmp'
    await mkdir(dirname(path), { recursive: true })
    await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
    // Windows 上 rename 覆盖已有文件会被短暂锁住（杀毒/索引/另一个实例正在读），
    // 直接失败会让状态写入偶发丢失。EPERM/EBUSY/EACCES 重试几次即可；
    // 这不是并发正确性的替代品（同一目录仍应只有一个写者），只是把瞬时锁挡掉。
    let lastError
    // Windows 上 rename 覆盖会被杀毒/索引/并发读者瞬时锁住（EPERM/EBUSY/EACCES）。
    // 重试预算拉到 ~4s（含抖动），覆盖长锁；仍失败再退「直写」兜底——直写不是原子
    // 覆盖，但对状态文件来说「写进去」比「保留旧值」更不易丢数据，且下次 save 会再校正。
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        await rename(tmp, path)
        return
      } catch (error) {
        lastError = error
        const code = error && error.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES' && code !== 'ENOENT') throw error
        await new Promise((resolve) => setTimeout(resolve, 25 + attempt * 25 + Math.floor(Math.random() * 40)))
      }
    }
    // 兜底一：直接覆盖写（最坏情况牺牲一次原子性，换「不丢这次状态」）
    try {
      await writeFile(path, JSON.stringify(value, null, 2), 'utf8')
      try { await rm(tmp, { force: true }) } catch {}
      return
    } catch (error) {
      lastError = error
    }
    try { await rm(tmp, { force: true }) } catch {}
    throw lastError
  }

  async function writeGroup(cwd, data) {
    const state = boxOf(cwd)
    await writeJsonAtomicTo(state.box.group, data)
  }

  function isTaskChannel(group) {
    return Boolean(group && group.scope === 'task')
  }

  function groupsOf(groups, sessionId) {
    return groups.filter((group) => Array.isArray(group.members) && group.members.includes(sessionId))
  }

  /** 普通群优先；只剩任务专用通道时也返回它。 */
  function sharedGroup(groups, a, b) {
    const both = groups.filter((group) => Array.isArray(group.members) && group.members.includes(a) && group.members.includes(b))
    return both.find((group) => !isTaskChannel(group)) || both[0]
  }

  /** 任务专用通道不参与交集合并，否则「专用」语义会被并群吃掉。 */
  function mergeableGroupsOf(groups, sessionId) {
    return groupsOf(groups, sessionId).filter((group) => !isTaskChannel(group))
  }

  /** 交集合并：SA、SC 有交集就并成一个群，否则新建 {a,b}。 */
  /** 群 id 必须唯一：只用毫秒时间戳时，同一毫秒建两个群会撞 id，并群时按 id 删除会连无关群一起删。 */
  function nextGroupId(groups) {
    const base = 'G-' + Date.now().toString(36).toUpperCase()
    let id = base
    for (let n = 1; (groups || []).some((g) => g.id === id); n += 1) id = base + '-' + n
    return id
  }

  function planGroup(groups, a, b, auto) {
    const sa = new Set([a])
    const sc = new Set([b])
    const used = new Set()
    for (const group of mergeableGroupsOf(groups, a)) {
      used.add(group.id)
      for (const member of group.members) sa.add(member)
    }
    for (const group of mergeableGroupsOf(groups, b)) {
      used.add(group.id)
      for (const member of group.members) sc.add(member)
    }
    const intersection = [...sa].filter((member) => sc.has(member))
    const id = nextGroupId(groups)
    if (intersection.length > 0) {
      const members = [...new Set([...sa, ...sc])]
      return { action: 'merge', id, members, mergedFrom: [...used], auto }
    }
    return { action: 'new', id, members: [a, b], mergedFrom: [], auto }
  }

  async function upsertPair(cwd, a, b, auto) {
    const data = await readGroup(cwd)
    const existing = sharedGroup(data.groups, a, b)
    if (existing && !isTaskChannel(existing)) return { ok: true, changed: false, group: existing }
    if (existing && isTaskChannel(existing)) {
      // 这对会话原本只有一条任务专用通道 → 提升为普通群，避免同一对人挂两个群
      existing.scope = undefined
      existing.owner = undefined
      existing.expiresAt = undefined
      existing.promotedAt = new Date().toISOString()
      existing.auto = auto === true
      await writeGroup(cwd, data)
      log('task channel promoted', existing.id, existing.members.join(','))
      return { ok: true, changed: true, group: existing, merged: false, promoted: true }
    }
    const plan = planGroup(data.groups, a, b, auto)
    if (plan.action === 'merge') data.groups = data.groups.filter((group) => !plan.mergedFrom.includes(group.id))
    data.groups.push({
      id: plan.id,
      name: '群-' + plan.id.slice(-4),
      members: plan.members,
      createdAt: new Date().toISOString(),
      auto: auto === true,
      mergedFrom: plan.mergedFrom,
    })
    await writeGroup(cwd, data)
    log('group ' + plan.action, plan.id, plan.members.join(','))
    return { ok: true, changed: true, group: data.groups[data.groups.length - 1], merged: plan.action === 'merge' }
  }

  /** 群只做路由：目标在群里时给出群 id，投递仍按成员表查到会话 ID 直投。 */
  async function routeOf(letter) {
    const cwd = letter.toCwd || letter.fromCwd
    if (!cwd || !letter.fromSession || !letter.toSession) return null
    const data = await readGroup(cwd)
    return sharedGroup(data.groups, letter.fromSession, letter.toSession) || null
  }

  /** A↔B 往返达到阈值 → 自动建群，并告知双方。 */
  async function maybeGroup(letter) {
    const a = letter.fromSession
    const b = letter.toSession
    if (!a || !b) return
    const cwd = letter.toCwd || letter.fromCwd
    if (!cwd) return
    const data = await readGroup(cwd)
    if (sharedGroup(data.groups, a, b)) return
    const roundTrips = letters.filter(
      (item) => (item.fromSession === a && item.toSession === b) || (item.fromSession === b && item.toSession === a),
    ).length
    if (roundTrips < groupThreshold) return
    const result = await upsertPair(cwd, a, b, true)
    if (!result.changed) return
    await appendLedger(cwd, {
      at: new Date().toISOString(),
      mail_id: letter.id,
      side: 'to',
      note: 'group:' + (result.merged ? 'merged' : 'created'),
      groupId: result.group.id,
      members: result.group.members,
    }).catch((error) => log('group ledger failed', error && error.message))
    // 建群只记账，不投消息：这是路由变化，不需要谁去响应。
    // 旧版会给双方各发一条 prompt「你们已入群」，在会话里看起来像人说的话。
  }

    /** 某一侧的状态字母：P=已接收 A=已发送 R=处理中 B=待办 D=已解决。 */
  /**
   * 状态字母（对齐真实邮箱的三段语义）：
   *   A 已发出（等对方读）  P 已投递到对方信箱（未读）  R 已读 / 对方已表态
   *   B 待办               D 结案                    E 已撤销
   * 关键：delivered（进了对方上下文、未表态）**两侧都显示 R**。
   * acked（对方明确回过）也是 R。
   *
   * 为什么不再按视角区分：`_index.json` 是**给人看的**一份索引。
   * 之前 delivered 在发信侧是 R、收信侧是 P，于是同一封信的两个视角路径长度不同
   * （A>R>D vs P>D），看索引的人会以为两封信走了不同流程 —— 语义随视角翻转是坏设计。
   * 「送达 ≠ 已读 ≠ 已回」的三段区分靠 `readState` 字段表达（那才是机器读的），
   * 不靠这个单字母。
   */
  function sideCode(letter, side) {
    if (letter.status === 'expired') return 'E'
    if (letter.status === 'blocked') return 'B'
    if (letter.status === 'done') return 'D'
    if (letter.status === 'acked') return 'R'
    // delivered = 已经落到对方上下文但**没表态**：两侧都记 R（已送达/处理中），
    // 保持索引路径在两侧对称。谁读没读、回没回，看 readState。
    if (letter.status === 'delivered') return 'R'
    // 从待办重开、还没被对方消费：两侧都仍算待办 B，路径不因重开多一段字母。
    if (letter.reopened && !letter.deliveredAt && !letter.ackedAt) return 'B'
    return side === 'from' ? 'A' : 'P'
  }

  function sideDir(letter, side) {
    const code = sideCode(letter, side)
    // E 要落到「已过期」，别跟着 done 一起掉进「已解决」——实盘一封被撤销的信就这样显示成了 D
    return code === 'A' ? 'Sent' : code === 'P' ? 'Inbox' : code === 'R' ? 'Processing' : code === 'B' ? 'Todo' : code === 'E' ? 'Expired' : 'Resolved'
  }

  function cwdForSide(letter, side) {
    return side === 'from' ? letter.fromCwd : letter.toCwd
  }

  async function appendLedger(cwd, event) {
    const state = boxOf(cwd)
    let ledger = { events: [] }
    try {
      ledger = JSON.parse(await readFile(state.box.ledger, 'utf8'))
    } catch {
      ledger = { events: [] }
    }
    if (!Array.isArray(ledger.events)) ledger.events = []
    ledger.events.push(event)
    if (ledger.events.length > 500) ledger.events = ledger.events.slice(-500)
    await writeJsonAtomicTo(state.box.ledger, ledger)
    state.loaded = true
  }

  /**
   * 索引写入必须串行：read → mutate → write 三步之间隔着 await，
   * 而 archive() 会被多条路径并发调用（定时器、drain、expireOriginal）。
   *
   * 2026-11-30 复现：同一封信先被 expireOriginal 改成 expired，
   * 再被一条更早开始的 archive 用旧快照覆盖回去 ——
   * 结果 from 侧是 E、to 侧还是 R，测试里表现为「原信转 expired 超时」，
   * 每次跑红的位置还不一样。走插件自己的 serialize 队列即可。
   */
  async function updateIndex(cwd, letter, side) {
    return serialize(() => updateIndexNow(cwd, letter, side))
  }

  async function updateIndexNow(cwd, letter, side) {
    const state = boxOf(cwd)
    const file = join(state.box.dir, '_index.json')
    let index = {}
    try {
      index = JSON.parse(await readFile(file, 'utf8'))
    } catch {
      index = {}
    }
    // ⚠️ `status` 必须写进索引：使用方实测踩到——索引里原本只有
    // type/from/to/sides，**没有 status**。于是外面按它筛状态时：
    //   e.status === 'blocked'  → 永远 0 条（字段不存在）
    //   e.status !== 'done'     → 永远全集（undefined !== 'done' 为真）
    // **两个方向都错，而且都会返回结果**——这是最贵的那种形状：
    // 不是坏了，是用起来会得到结果，而结果是错的。
    const entry = index[letter.id] || { type: letter.type, from: letter.from, to: letter.to, sides: {} }
    // 每次更新都刷新，让索引里的 status 与信件本体一致
    entry.status = letter.status
    const prev = entry.sides[side] && entry.sides[side].path
    const code = sideCode(letter, side)
    const path = prev ? (prev.endsWith(code) ? prev : prev + '>' + code) : code
    entry.sides[side] = {
      sessionId: side === 'from' ? letter.fromSession : letter.toSession,
      dir: sideDir(letter, side),
      code,
      path,
      updatedAt: new Date().toISOString(),
    }
    // __proto__ 之类的键不能污染原型：用无原型对象承接，并且只认合法 mail_id。
    const safeIndex = Object.create(null)
    for (const [key, value] of Object.entries(index)) safeIndex[key] = value
    safeIndex[letter.id] = entry
    index = safeIndex
    letter.paths = letter.paths || {}
    letter.paths[side] = path
    await writeJsonAtomicTo(file, index)
    return path
  }

  /** 两侧各留一份信封 + 状态索引 + 留痕；没有建箱（未注册）的工作区一律不写。 */
  async function archive(letter) {
    letter.paths = letter.paths || {}
    for (const side of ['from', 'to']) {
      const cwd = cwdForSide(letter, side)
      if (!cwd) continue
      try {
        const state = boxOf(cwd)
        let registered = true
        try {
          await readFile(state.box.ledger, 'utf8')
        } catch {
          registered = false
        }
        if (!registered) {
          log('skip envelope (workspace not registered)', letter.id, side, cwd)
          continue
        }
        await mkdir(state.box.envelope, { recursive: true })
        const sidePath = await updateIndex(cwd, letter, side)
        const head = [
          '---',
          'mail_id: ' + letter.id,
          'type: ' + letter.type,
          'from: ' + letter.from,
          'to: ' + letter.to,
          'timestamp: ' + letter.sentAt,
          'now_at: ' + new Date().toISOString(),
          'status: ' + sideDir(letter, side),
          'side: ' + side,
          'dir_owner: ' + ((side === 'from' ? letter.fromSession : letter.toSession) || 'unknown'),
          letter.ackOf ? 'ack_of: ' + letter.ackOf : '',
          letter.expects ? 'expects: ' + letter.expects : '',
          letter.steeredAt ? 'steered_at: ' + letter.steeredAt : '',
          'tier: ' + tierOf(letter),
          'path: ' + sidePath,
          // v0.2：待办与通道状态写进信封头，重启后不用猜
          letter.todoSince ? 'todo_since: ' + letter.todoSince : '',
          'paused: ' + (letter.paused === true ? 'true' : 'false'),
          'notice_a: ' + (letter.noticeA || 0),
          'notice_b: ' + (letter.noticeB || 0),
          letter.queueSeq ? 'queue_seq: ' + letter.queueSeq : '',
          // evidence：纯事实记录，不做价值判断。
          // 带了就写条数与路径，没带而类型是 R-*（实质答复）就写 none。
          // 这不是「我判定你说假话」，是「我如实记下你没提供证据」。
          // 不做词频判定——实测过，一封认真写的技术信里「实测/确认/验证」
          // 这类词大多在描述方法，按词频标记会让每封信都被标，标记就失去意义。
          Array.isArray(letter.evidence) && letter.evidence.length > 0
            ? 'evidence: ' +
              letter.evidence.length +
              '\n' +
              letter.evidence
                .map((entry) => '  - ' + entry.path + (entry.line !== null ? ':' + entry.line : ''))
                .join('\n')
            : /^R-/i.test(String(letter.type || ''))
              ? 'evidence: none'
              : '',
          '---',
          '',
          letter.body,
        ].filter((line) => line !== '')
        await writeFile(join(state.box.envelope, letter.id + '.' + side + '.md'), head.join('\n') + '\n', 'utf8')
        await appendLedger(cwd, {
          at: new Date().toISOString(),
          mail_id: letter.id,
          side,
          dir: sideDir(letter, side),
          code: sideCode(letter, side),
          status: letter.status,
          note: letter.blockReason || null,
        })
      } catch (error) {
        log('archive failed', letter.id, side, error && error.message)
      }
    }
  }

  /**
   * 投递到目标会话：优先走宿主「自动化任务」通道（界面上是一张提醒卡），
   * 不可用时退回 sessionController.prompt。
   */
  async function deliverNotice(letter, text, sessionId) {
    // 分层投递（阶段 4）：P0-P2 steer（下一步骤边界可见），P3 queue（等整轮结束）。
    // 12-04 曾是「一律 steer」；按 2026-12-05 人类拍板改为分层——普通信人人插队
    // 等于人人被打断，只有作废/加急/催收才配「提示 + 自取」。
    const tier = tierOf(letter)
    const mode = tier === 'P3' ? 'queue' : 'steer'
    const result = await sendNotice(sessionId || letter.toSession, text, letter.id, letter.toCwd, mode)
    // steeredAt：steer 已投出但 deliveredAt 还没由 noteStep 确认 = 目标在下一步骤边界前。
    // 长工具调用期间这个差值会拉长——mail_status 靠它显示「已投出，等下一调用」，
    // armTimer 靠它给一次宽限（不把长工具里的目标打成 target-busy）。
    if (mode === 'steer' && result && result.queued) letter.steeredAt = letter.steeredAt || new Date().toISOString()
    return result
  }

  /**
   * 外部平台虚拟角色的判定。
   *
   * 它们不是 DSH 会话（没有 sessionId），靠 `external:` 前缀在好友表里占一个名字。
   * 判定同时接受前缀和好友表里的 external:true 字段——前者是约定，后者显式。
   */
  function isExternalId(id) {
    return typeof id === 'string' && id.startsWith('external:')
  }

  /**
   * 投递分层（阶段 4）。决定两件事：走 steer 还是 queue、忙时是否暂存。
   *
   *   P0  作废类   S-EXPIRE / 带 expireOf 的撤销信        steer，暂停期只排队
   *   P1  加急类   urgent / R-ALERT                       steer，暂停期只排队
   *   P2  升级提醒 S-TODO-NOTICE（对已投递未读信的催收）    steer，遵守暂停
   *   P3  普通信   其余全部                                queue（等整轮结束），忙时照常暂存
   *
   * 语义依据：steer 投进 next-step，对方正在干活也能在下一步骤边界看到（核过
   * dsh-agent-loop：空闲则直接开新回合）；P3 走 queue 等整轮结束，不插队打断——
   * 「提示 + 自取」只对高优先级信成立，普通信人人 steer 就成了人人插队。
   */
  function tierOf(letter) {
    if (!letter) return 'P3'
    if (letter.type === 'S-EXPIRE' || letter.expireOf) return 'P0'
    if (letter.urgent === true || letter.type === 'R-ALERT') return 'P1'
    if (letter.type === 'S-TODO-NOTICE') return 'P2'
    return 'P3'
  }

  /** 「真读过」：openedAt / inbox-pull / read-tool / acked。noteStep 的 in-turn 不算。 */
  function hasEngaged(letter) {
    if (!letter) return false
    if (letter.openedAt || letter.ackedAt) return true
    return letter.readAt && (letter.readSource === 'inbox-pull' || letter.readSource === 'read-tool')
  }

  /**
   * 派生分组（阶段 5）：全部由机械字段推导，顺序判断命中即止。
   * 分组值不落盘——rows 渲染时现算，账本永远是唯一来源。
   * 「等人类」组位预留（action_owner 属阶段 3，等中控台适配后启用判据）。
   */
  function derivedGroup(letter) {
    if (!letter) return '未分类'
    if (letter.status === 'expired' || (letter.sides && letter.sides.to && letter.sides.to.code === 'E')) return '已作废'
    if (letter.ackedAt) return '已处理'
    if (letter.expects === 'none') return letter.openedAt ? '已自动结案' : '仅告知'
    // 预留：if (letter.action_owner === 'human') return '等人类'
    return '待处理'
  }

  /**
   * 外部通道：落盘，不 prompt。
   *
   * 一个投递一个文件，写到对端工作区的 `<peerCwd>/.dsh-mail/external-outbox/`，
   * 由外部桥接自己轮询取走（取走后它负责删或搬）。文件名带 mailId 与时间戳，
   * 天然不覆盖；内容是自包含的 JSON，外部不需要理解内部状态机。
   */
  async function deliverExternal(target, text, label, cwdHint) {
    let cwd = typeof cwdHint === 'string' && cwdHint ? cwdHint : undefined
    if (!cwd) {
      try {
        const fromTable = await peerCwdOf(target)
        if (typeof fromTable === 'string' && fromTable) cwd = fromTable
      } catch (error) {
        log('peerCwdOf failed', target, (error && error.message) || String(error))
      }
    }
    if (!cwd) return { queued: false, reason: 'external-no-cwd' }
    const written = await writeExternalDrop(cwd, { to: target, label: label ? String(label) : null, text: String(text || '') }, label)
    return written.ok ? { queued: true, via: 'external', path: written.path } : { queued: false, reason: written.reason }
  }

  /**
   * MCP 信箱：外部客户端来取件。
   *
   * 只用 pickedAt 判重（人类裁定方案 C），不引入第二套 seen 机制。
   *
   * ⚠️ 关键限制（2026-12-04 实测）：outbox 里的文件不一定在本工作区账本里。
   * 实测 dsh-console：25 个文件里 9 个对不上（36%）。原因是多实例各自落盘，
   * 同一封还可能被不同工作区写过（同 id 出现过两个不同时间戳的文件）。
   *
   * 所以「找不到记录」是常态，不是脏数据：
   *   - 找到记录 → 写 pickedAt/pickedBy，返回
   *   - 找不到   → **不返回该信**，放进 skipped 并说明原因
   *
   * 为什么跳过而不是「按未取返回」：重复投递比漏取严重得多 ——
   * 对方会以为收到两次任务，可能重复执行。宁可让他知道有东西取不到。
   */
  async function mailboxPick(request) {
    const cwd = String(request.cwd || '').trim()
    const client = String(request.client || 'unknown').trim()
    const limit = Math.max(1, Math.min(50, Number(request.limit) || 10))
    if (!cwd) return { ok: false, error: { code: 'BAD_CWD', message: 'cwd is required' } }
    await load()
    const dir = join(workspaceBox(cwd).dir, 'external-outbox')
    let names = []
    try {
      names = (await readdir(dir)).filter((n) => n.endsWith('.json') && !n.startsWith('.'))
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, picked: [], skipped: [], remaining: 0 }
      return { ok: false, error: { code: 'OUTBOX_UNREADABLE', message: (error && error.message) || String(error) } }
    }
    names.sort()
    const picked = []
    const skipped = []
    let changed = false
    for (const name of names) {
      if (picked.length >= limit) break
      const m = /^(M-\d{8}-\d{4})-\d+\.json$/.exec(name)
      const mailId = m ? m[1] : null
      const letter = mailId ? find(mailId) : null
      if (!letter) {
        // 找不到账本记录：跳过，不返回内容（避免重复投递）
        skipped.push({ file: name, mailId, reason: mailId ? 'letter-not-in-this-workspace-ledger' : 'unrecognised-filename' })
        continue
      }
      if (letter.pickedAt) continue           // 已取过，不再返回
      let payload
      try {
        payload = JSON.parse(await readFile(join(dir, name), 'utf8'))
      } catch (error) {
        skipped.push({ file: name, mailId, reason: 'unreadable-json' })
        continue
      }
      letter.pickedAt = new Date().toISOString()
      letter.pickedBy = client
      changed = true
      // ⚠️ outbox 里的 text 只是**索引卡**（「正文见某路径」），不是正文。
      // 外部客户端拿索引卡没用，所以这里补上真正的 body（账本里有）。
      // 信封路径也一并给出，方便它自己读全文。
      picked.push({
        file: name,
        mailId: letter.id,
        type: letter.type || null,
        from: letter.from || null,
        to: letter.to || null,
        body: String(letter.body || ''),
        indexCard: payload && payload.text ? String(payload.text) : null,
        envelope: envelopePathOf(letter),
        evidence: Array.isArray(letter.evidence) ? letter.evidence : null,
        at: payload && payload.at ? String(payload.at) : null,
      })
    }
    if (changed) {
      await save()
      // 只刷新被 pick 的那几封的信封，别把整个账本重写一遍
      for (const id of new Set(picked.map((x) => x.mailId))) {
        const hit = find(id)
        if (hit) await archive(hit)
      }
    }
    const remaining = names.length - picked.length - skipped.length
    return { ok: true, picked, skipped, remaining: Math.max(0, remaining) }
  }

  /**
   * MCP 信箱：外部客户端把结果投回。
   *
   * 落 `<cwd>/.dsh-mail/inbox/`（现有队列入口，插件轮询会捡起来），
   * 形状和普通投递请求一致。**不直接改信件状态** —— 结案仍要发信方自己 mail_ack（决策 1）。
   */
  async function mailboxReply(request) {
    const cwd = String(request.cwd || '').trim()
    const mailId = String(request.mailId || '').trim()
    const body = String(request.body || '').trim()
    const client = String(request.client || 'unknown').trim()
    if (!cwd) return { ok: false, error: { code: 'BAD_CWD', message: 'cwd is required' } }
    if (!mailId) return { ok: false, error: { code: 'BAD_MAIL_ID', message: 'mailId is required' } }
    if (!body) return { ok: false, error: { code: 'EMPTY_BODY', message: 'body is required' } }
    const dir = join(workspaceBox(cwd).dir, 'inbox')
    await mkdir(dir, { recursive: true })
    const id = 'reply-' + randomUUID()
    const payload = {
      id,
      action: 'mail_ack',
      mailId,
      receipt: body,
      source: 'mcp-mailbox',
      client,
      at: new Date().toISOString(),
    }
    const target = join(dir, id + '.json')
    await writeFile(target, JSON.stringify(payload, null, 2), 'utf8')
    return { ok: true, queued: true, path: target, mailId }
  }

  /**
   * 投递到某个会话：只走 sessionController.prompt，不创建宿主「自动化任务」。
   * 这样目标会话不会多出 [SCHEDULE CHANGE] 注入，自动化任务列表也不会堆卡片。
   */
  /**
   * 投递一条提示到会话。
   *
   * mode 决定「什么时候被读到」：
   *   queue → followup → next-turn，等这一轮跑完（默认）
   *   steer → next-step，在下一个步骤边界就读到
   *
   * 信件索引卡用 steer：让正在工作的 agent 立刻知道「收到一封信」，
   * 但正文不注入 —— 它自己决定要不要停下来看。这正是「提示 + 自取」。
   * 信使摘要等其它通知仍用 queue，避免打断。
   */
  async function sendNotice(target, text, label, cwdHint, mode = 'queue') {
    if (!target) return { queued: false, reason: 'no-target-session' }
    // 通道按 peer 自报的能力选，而不是按「是不是 external:」猜：
    //   能叫醒（wake=prompt）        → 推进上下文
    //   叫不醒但能自己拉（mcp/file）  → 落盘等它来取
    //   两条都没有（pull=none）      → 明确失败，别写一封没人会看的信
    let capabilities = null
    try {
      const reported = await capabilitiesOfPeer(target)
      if (reported && typeof reported === 'object') capabilities = reported
    } catch (error) {
      log('capabilitiesOfPeer failed', target, (error && error.message) || String(error))
    }
    if (!capabilities) {
      capabilities = isExternalId(target)
        ? { cli: false, hooks: false, pull: 'file', wake: 'none' }
        : { cli: true, hooks: true, pull: 'prompt', wake: 'prompt' }
    }
    if (capabilities.wake !== 'prompt') {
      if (capabilities.pull === 'none') return { queued: false, reason: 'peer has no pull channel', code: 'E_NO_CHANNEL' }
      return deliverExternal(target, text, label, cwdHint)
    }
    if (await isArchived(target)) return { queued: false, reason: 'target-archived' }
    const controller = service('sessionController')
    if (!controller) return { queued: false, reason: 'no-controller' }
    try {
      await controller.prompt({
        requestId: 'mail-' + (label || target) + '-' + Math.random().toString(16).slice(2, 8),
        sessionId: target,
        mode: mode === 'steer' ? 'steer' : 'queue',
        content: [{ type: 'text', text }],
      }, signalNow())
      return { queued: true, via: 'prompt' }
    } catch (error) {
      return { queued: false, reason: (error && error.message) || String(error) }
    }
  }

  /** 推送信封索引（来源 / 位置 / 状态），不注入正文。 */
  async function push(letter) {
    const text = await indexNotice(letter)
    const result = await deliverNotice(letter, text)
    // token 消耗记录：直接把索引卡推进对方上下文时，累加注入消耗
    if (result && result.queued) {
      letter.injectedChars = (letter.injectedChars || 0) + String(text || '').length
      letter.injectedTokens = (letter.injectedTokens || 0) + estimateTokens(text)
    }
    return result
  }

  /**
   * 待办（held）：信被通道接管，卡片停投，等目标空闲或人工恢复。
   * v0.2 起不再立刻向两侧各投一张卡：收信方的催收与发信方的摘要都进通道排队，
   * 一条一条投；信封落 `paused: true`，重启后仍是暂停态。
   */
  async function block(letter, reason) {
    if (letter.status === 'blocked' || letter.status === 'done' || letter.status === 'acked' || letter.status === 'expired') return
    blockSuppressedIds.delete(letter.id)
    letter.status = 'blocked'
    letter.blockedAt = new Date().toISOString()
    letter.todoSince = letter.todoSince || letter.blockedAt
    letter.paused = true
    letter.blockReason = reason
    clearTimer(letter.id)
    clearHoldTimer(letter.id)
    clearReminderTimers(letter.id)
    clearSentinel(letter)
    await save()
    await archive(letter)
    await enqueueTodo(letter, reason)
    armStaleWatch(letter)
    // 入队后立刻踢一次通道：否则要等下一个 idle 边才有人投，通知会白躺着
    scheduleDrain(0)
    log('mail held', letter.id, reason)
  }

  function clearTimer(mailId) {
    const timer = timers.get(mailId)
    if (timer) {
      clearTimeout(timer)
      timers.delete(mailId)
    }
  }

  /* ── 信使通道（v0.2 §5–§8）────────────────────────────────────
     一个工作区一份 _courier.json，全局串行：取一条、投一条、歇 5 秒。
     投递以「对方消费了上一张卡」为闸门（在途 ≤ 1），不看秒数表。
  */

  const courierCfg = { ...COURIER_DEFAULTS, ...(options.courier || {}) }
  const couriers = new Map()
  const holdTimers = new Map()
  // 抑制在途 holdfire 的 block：按 mailId 键（不用对象字段——load() 会重建对象，
  // 对象上的标记会丢）。noteStatus idle 时加入，running 时移除。
  const blockSuppressedIds = new Set()
  const staleTimers = new Map()
  let draining = false
  let drainTimer = null
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  async function courierOf(cwd) {
    let state = couriers.get(cwd)
    if (!state) {
      state = { cwd, loaded: false, seq: 0, paused: false, items: [], digests: {} }
      couriers.set(cwd, state)
    }
    if (state.loaded) return state
    try {
      const raw = JSON.parse(await readFile(workspaceBox(cwd).courier, 'utf8'))
      state.seq = Number(raw.seq) || 0
      state.paused = raw.paused === true
      state.items = Array.isArray(raw.items) ? raw.items : []
      state.digests = raw.digests && typeof raw.digests === 'object' ? raw.digests : {}
    } catch {
      // 没有文件 = 空通道
    }
    state.loaded = true
    return state
  }

  async function saveCourier(cwd) {
    return serialize(() => saveCourierNow(cwd))
  }

  async function saveCourierNow(cwd) {
    const state = await courierOf(cwd)
    let registered = true
    try {
      await readFile(boxOf(cwd).box.ledger, 'utf8')
    } catch {
      registered = false
    }
    if (!registered) return
    await writeJsonAtomicTo(workspaceBox(cwd).courier, { seq: state.seq, paused: state.paused, items: state.items, digests: state.digests })
  }

  async function enqueue(cwd, item) {
    if (!cwd) return null
    const state = await courierOf(cwd)
    state.seq += 1
    const entry = { seq: state.seq, state: 'queued', attempts: 0, enqueuedAt: new Date().toISOString(), lastNoticeAt: null, ...item }
    state.items.push(entry)
    await saveCourier(cwd)
    return entry
  }

  /** 待办入场：收信方催收（形态 A）＋ 发信方摘要（形态 B）。 */
  async function enqueueTodo(letter, reason) {
    const cwd = letter._cwd
    if (!cwd) return
    // 同一封信在通道里只留一条待投条目：发信时就排过的那条要作废，否则会投两次
    for (const state of couriers.values()) {
      let changed = false
      for (const item of state.items) {
        if (item.mailId !== letter.id) continue
        if (item.state === 'queued' || item.state === 'held') {
          item.state = 'done'
          item.retired = 'duplicate'
          changed = true
        }
      }
      if (changed) await saveCourier(state.cwd)
    }
    if (letter.toSession) {
      const busy = await targetBusy(letter.toSession)
      const entry = await enqueue(cwd, {
        mailId: letter.id,
        sessionId: letter.toSession,
        fromSession: letter.fromSession || null,
        form: 'a',
        urgent: letter.urgent === true,
        expireOf: letter.expireOf || null,
        // 卡还没被消费过：再投一张只是往队列里堆纸，先持有；消费过但没回执的才值得催
        state: busy || !letter.deliveredAt ? 'held' : 'queued',
        reason: reason || null,
      })
      if (entry) letter.queueSeq = entry.seq
    }
    if (letter.expireOf) await expireOriginal(letter)
    if (letter.fromSession) await enqueueDigest(cwd, letter.fromSession)
  }

  /** 形态 B 去重：同一个发信方已有一条在排就不再排；数字没变且未到间隔也不排。 */
  async function enqueueDigest(cwd, sessionId) {
    const state = await courierOf(cwd)
    const pending = state.items.some((item) => item.form === 'b' && item.sessionId === sessionId && (item.state === 'queued' || item.state === 'held'))
    if (pending) return null
    // 「待办快照」判据：blocked（还没重开）或 requeuedAt 有值且未投出（重开途中）。
    // 只认 blocked 会漏掉 promoteHeld 刚重开的信——它们的 status 已变 pushed，
    // 摘要永远查不到（实测「发信方摘要不出现」flake）。
    // 「待办快照」：blocked（未重开）或重开过的（requeuedAt 有值）且未结案。
    // 重开的信投出后 status=pushed、pushedAt 有值，但仍属于「发信方该知道」的
    // 待办事实——摘要要覆盖它（实测：只认 blocked 会漏掉 promote 后的信）。
    const mine = letters.filter(
      (letter) =>
        letter.fromSession === sessionId &&
        letter.status !== 'acked' &&
        letter.status !== 'done' &&
        letter.status !== 'expired' &&
        (letter.status === 'blocked' || Boolean(letter.requeuedAt)),
    )
    if (mine.length === 0) return null
    const last = state.digests[sessionId]
    if (last && Number(last.count) === mine.length && Date.now() - Number(last.at || 0) < courierCfg.digestGapMs) return null
    // 快照：投递时这些信可能已经被重开成 pushed，再查就查不到了
    const names = {}
    for (const letter of mine) names[letter.id] = letter.to
    const oldest = Math.min(...mine.map((letter) => Date.parse(letter.todoSince || letter.blockedAt || '') || Date.now()))
    return enqueue(cwd, { mailId: null, sessionId, form: 'b', state: 'queued', mailIds: mine.map((letter) => letter.id), names, count: mine.length, oldest })
  }

  /**
   * 撤销/过期（S-EXPIRE）：把 expire_of 指向的那封标 expired，并作废它的待投条目。
   * 对事不对人：同一封原信重复撤销时幂等，不重复入队。
   */
  async function expireOriginal(letter) {
    if (!letter.expireOf) return { ok: false, reason: 'no expire_of' }
    const target = find(letter.expireOf)
    if (!target) return { ok: false, reason: 'target-not-found' }
    if (target.status === 'expired' || target.status === 'done') return { ok: true, already: true }
    target.status = 'expired'
    target.expiredAt = new Date().toISOString()
    target.expiredBy = letter.id
    // 已 acked 的信允许撤销（「别做了」是真实需求），但要把「先被接收、再被撤销」留在台账里，
    // 否则事后看只剩 E，分不清是没人理还是有人确认过又被叫停。
    if (target.ackedAt) target.expiredAfterAck = true
    clearTimer(target.id)
    clearHoldTimer(target.id)
    clearStaleTimer(target.id)
    clearSentinel(target)
    await retireItems(target.id, 'expired')
    await save()
    await archive(target)
    await appendLedger(target._cwd, {
      at: new Date().toISOString(),
      mail_id: target.id,
      side: 'to',
      note: 'expire:by:' + letter.id,
      reason: letter.reason || null,
    }).catch(() => {})
    return { ok: true, expired: target.id }
  }

  /** 结案后作废通道里针对这封信的待投条目（已投出去的不管）。 */
  async function retireItems(mailId, reason = 'acked') {
    for (const state of couriers.values()) {
      let changed = false
      for (const item of state.items) {
        if (item.mailId !== mailId) continue
        if (item.state === 'queued' || item.state === 'held') {
          item.state = 'done'
          item.retired = reason
          changed = true
        }
      }
      if (changed) await saveCourier(state.cwd)
    }
  }

  /**
   * 该会话「投了但没被消费」的卡龄（在途 ≤ 1 的那个 1）。
   *
   * tierFilter='P3'：只数 P3 的在途卡。P0/P1/P2 的卡对方在下一步骤边界就消费
   * （或本来就该单独看），它们挂在在途里不该把普通信的投递锁住 30 分钟
   * （实测：P0 撤销信的索引卡在途，把同会话 P3 的待收卡挡到超时——人类
   * 提「真撤回」时顺带暴露）。P0/P1 候选则整体豁免在途闸门（建议 §1：不暂存）。
   */
  /**
   * 在途闸门（C 类根治）：**计数语义**——数「投出未消费」的卡，返回张数。
   *
   * 旧实现返回「最新卡的年龄」，闸门条件 `age < staleAfterMs`——年龄过阈值
   * 就放行，导致 promote 两张 held 时「逐封/齐投/全不投」在边界上概率化
   * （实测 flake）。计数语义下「上一张没被消费就绝不发下一张」是确定性：
   * CARD1 消费（noteStep 写 deliveredAt）→ count 归零 → CARD2 投。
   * 看门狗补催收的放行改**显式 force 标记**（enqueue 带 force: true），
   * nextDeliverable 对 force 条目豁免——看门狗本意不变。
   */
  function inflightCountFor(sessionId, tierFilter) {
    let count = 0
    for (const letter of letters) {
      if (letter.toSession !== sessionId) continue
      if (tierFilter === 'P3' && tierOf(letter) !== 'P3') continue
      // expects=none 的卡不算在途：它没有催收语义，堵住通道毫无意义——
      // 它靠 openedAt 自动结案收尾，期间不该挡任何其它信的投递
      // （实测：none 卡在途把同会话后续信的索引卡全挡到 notify-gate/超时）
      if (letter.expects === 'none') continue
      // 只数「已交给宿主且未被消费」的卡（pushedAt 有值 && deliveredAt 空）。
      // ⚠️ 不能把「promote 重开但还没投」的信也算进来——两张重开的 held 信
      // 互相计数 = 死锁，一张都投不出去（实测）。重开批次的逐封由
      // nextDeliverable 的「同一批次只放一张」保证（见 deliverItem 的
      // justDelivered 标记）。
      if (!letter.pushedAt || letter.deliveredAt) continue
      // 待办信也算在途：它的卡没被消费过，就不许再塞第二张；
      // 但历史未知状态（如 running）不算，否则通道永远打不开
      if (!LIVE_STATUS.has(letter.status) && letter.status !== 'blocked') continue
      count += 1
    }
    return count
  }

  function armHoldTimer(letter) {
    clearHoldTimer(letter.id)
    if (!courierCfg.busyHoldMs) return
    const timer = setTimeout(() => {
      holdTimers.delete(letter.id)
      const live = find(letter.id)
      if (!live || live.deliveredAt || ['acked', 'done', 'blocked'].includes(live.status)) return
      void targetBusy(live.toSession).then((busy) => {
        // 目标已转 idle（noteStatus 打了抑制标记）就不 block——避免与 promote 竞态
        if (busy && !blockSuppressedIds.has(letter.id)) void block(live, 'target-busy').catch((e) => log('holdfire block failed:', e && e.message))
      }).catch((e) => log('holdfire targetBusy failed:', e && e.message))
    }, courierCfg.busyHoldMs)
    if (typeof timer.unref === 'function') timer.unref()
    holdTimers.set(letter.id, timer)
  }

  function clearHoldTimer(mailId) {
    const timer = holdTimers.get(mailId)
    if (timer) {
      clearTimeout(timer)
      holdTimers.delete(mailId)
    }
  }

  /* ── 收件提醒（阶段 4 · 升级提醒节奏）────────────────────────
     deliveredAt 确认后对收信方的分级 steer 提醒：
       第 1 次  reminderIntervalMs 到点没「真读过」→ 普通提醒（带摘要）
       第 2 次  escalateAfterMs 到点还没读      → 强提醒（「先暂停并核实」）
     上限两次；readAt/openedAt/acked 一出现立即清表；两次之后交给
     ack-timeout → blocked → 发信方摘要（现有链路，不重复造）。
     in-turn 的 readAt 不算「真读过」——卡片进了上下文正是提醒要覆盖的状态。 */
  const reminderTimers = new Map()

  function clearReminderTimers(mailId) {
    const pair = reminderTimers.get(mailId)
    if (pair) {
      for (const t of [pair.normal, pair.escalate]) {
        if (t) clearTimeout(t)
      }
      reminderTimers.delete(mailId)
    }
  }

  function armReminderTimers(letter) {
    clearReminderTimers(letter.id)
    if (!letter || isExternalId(letter.toSession)) return
    if (letter.status === 'acked' || letter.status === 'done' || letter.status === 'blocked' || letter.status === 'expired') return
    if (hasEngaged(letter)) return
    const deliveredMs = Date.parse(letter.deliveredAt || '')
    const base = Number.isFinite(deliveredMs) ? deliveredMs : Date.now()
    const interval = reminderCfg.reminderIntervalMs
    const escalateAt = Math.max(base + interval + 1000, base + reminderCfg.escalateAfterMs)
    const make = (dueMs, kind) => {
      // 下限 50ms 而不是 1s：冷启动补发时 dueMs 早已过去，1s 的地板没意义；
      // 短间隔配置（测试/急性子）也要能真按间隔走。
      const timer = setTimeout(() => {
        void fireReminder(letter.id, kind).catch((e) => log('reminder failed:', e && e.message))
      }, Math.max(50, dueMs - Date.now()))
      if (typeof timer.unref === 'function') timer.unref()
      return timer
    }
    reminderTimers.set(letter.id, {
      normal: make(base + interval, 'normal'),
      escalate: make(escalateAt, 'escalate'),
    })
  }

  async function fireReminder(mailId, kind) {
    const live = find(mailId)
    if (!live) return
    if (live.status === 'acked' || live.status === 'done' || live.status === 'expired') return
    if (hasEngaged(live)) return
    if ((live.reminders || 0) >= 2) return
    // 暂停优先于提醒（与暂停优先于加急同一语义）：通道暂停时不催，letter 交给 ack-timeout 链
    const cwd = live._cwd || live.toCwd
    if (cwd && (await courierOf(cwd)).paused === true) return
    const digest = String(live.body || '').replace(/\s+/g, ' ').trim().slice(0, 60)
    const text = [
      receiptOf(live.id),
      kind === 'escalate'
        ? '〔信使·升级提醒〕发信方 ' + regName(live.from, live.fromSession) + ' 的 ' + live.type + ' 信仍未处理。'
        : '〔信使·收件提醒〕发信方 ' + regName(live.from, live.fromSession) + ' 的 ' + live.type + ' 信已送达但未见处理。',
      digest ? '摘要：' + digest : null,
      '用 mail_read 读正文；处理后回信（带 〔信箱·' + live.id + '〕）或 mail_ack。' +
        (kind === 'escalate' ? '请先暂停当前步骤，核实这封信后再决定下一步。' : ''),
      idLine([
        { role: '发信方', id: live.fromSession },
        { role: '收信方', id: live.toSession },
      ]),
    ].filter(Boolean).join('\n')
    const result = await sendNotice(live.toSession, text, live.id + ':reminder' + kind, live.toCwd, 'steer')
    if (result && result.queued) {
      live.reminders = (live.reminders || 0) + 1
      live.injectedChars = (live.injectedChars || 0) + String(text || '').length
      live.injectedTokens = (live.injectedTokens || 0) + estimateTokens(text)
      // 提醒时间戳留痕：外部可视化要「提醒了几次、分别什么时候」，
      // 光有计数不够。只保留最近 20 条，账本不膨胀。
      if (!Array.isArray(live.reminderLog)) live.reminderLog = []
      live.reminderLog.push({ at: new Date().toISOString(), kind })
      if (live.reminderLog.length > 20) live.reminderLog = live.reminderLog.slice(-20)
      await save().catch(() => {})
      log('reminder sent', live.id, kind, 'count=' + live.reminders)
    }
  }

  /** 看门狗：静置超过 staleAfterMs 仍没被处理 → 允许补一次催收（单封上限 maxNoticeA）。 */
  function armStaleWatch(letter) {
    clearStaleTimer(letter.id)
    const timer = setTimeout(() => {
      staleTimers.delete(letter.id)
      const live = find(letter.id)
      if (!live || live.status !== 'blocked') return
      if ((live.noticeA || 0) >= courierCfg.maxNoticeA) return
      if (live.deliveredAt || live.ackedAt) return
      const cwd = live._cwd
      if (!cwd) return
      // force: true —— 计数闸门的显式豁免标记：看门狗补催收必须能穿过
      // 「在途 ≥1 就挡」的确定性闸门（否则 blocked 信的补催收永远出不去）
      void enqueue(cwd, { mailId: live.id, sessionId: live.toSession, fromSession: live.fromSession || null, form: 'a', state: 'queued', force: true, reason: 'stale-watchdog' })
        .then(() => appendLedger(cwd, { at: new Date().toISOString(), mail_id: live.id, side: 'to', note: 'courier:stale-recheck' }).catch(() => {}))
        .then(() => scheduleDrain(0))
        .catch(() => {})
    }, courierCfg.staleAfterMs)
    if (typeof timer.unref === 'function') timer.unref()
    staleTimers.set(letter.id, timer)
  }

  function clearStaleTimer(mailId) {
    const timer = staleTimers.get(mailId)
    if (timer) {
      clearTimeout(timer)
      staleTimers.delete(mailId)
    }
  }

  function scheduleDrain(delay = 0) {
    if (drainTimer) return
    drainTimer = setTimeout(() => {
      drainTimer = null
      void drain()
    }, Math.max(0, delay))
    if (typeof drainTimer.unref === 'function') drainTimer.unref()
  }

  /** 单线程：一次只取一条，投完歇 intervalMs 再取下一条。 */
  async function drain() {
    if (draining) return
    draining = true
    try {
      for (;;) {
        const pick = await nextDeliverable()
        if (!pick) break
        await deliverItem(pick.cwd, pick.item)
        if (courierCfg.intervalMs > 0) await sleepMs(courierCfg.intervalMs)
      }
    } catch (error) {
      log('courier drain failed', error && error.message)
    } finally {
      draining = false
    }
  }

  async function nextDeliverable() {
    await load()
    // 运行期也要清孤儿，不能只靠 sweepAtStart（那只在冷启动跑一次）。
    // 实测：注入一条指向已 done 信的 queued 条目，25 秒后仍卡在 queued —— 
    // 因为清理只在启动时发生，运行期新增的孤儿没人管。
    // 放在这里是因为 nextDeliverable 每次投递前都会跑，天然是个钩子。
    let swept = 0
    for (const state of couriers.values()) {
      let touched = false
      for (const item of state.items) {
        if (item.state !== 'queued' && item.state !== 'held') continue
        const letter = item.mailId ? find(item.mailId) : null
        const orphan =
          (letter && letter.status !== 'blocked') || (!letter && item.mailId)
        if (!orphan) continue
        // 外部角色的 pushed 就是终点（文件已落盘）；内部会话不同，pushed 还要等回执
        const settledExternal =
          letter && isExternalId(letter.toSession) &&
          ['pushed', 'acked', 'done', 'expired'].includes(letter.status)
        if (!letter) {
          item.state = 'done'
          item.retired = 'orphan-letter-gone'
        } else if (settledExternal) {
          item.state = 'done'
          item.retired = 'orphan-target-settled'
        } else if (letter.status === 'acked' || letter.status === 'done' || letter.status === 'expired') {
          item.state = 'done'
          item.retired = 'orphan-target-settled'
        } else {
          continue
        }
        touched = true
        swept += 1
      }
      if (touched) await saveCourier(state.cwd)
    }
    if (swept > 0) log('courier orphan sweep (runtime):', swept)
    const all = []
    for (const state of couriers.values()) {
      if (state.paused) continue
      for (const item of state.items) if (item.state === 'queued') all.push({ cwd: state.cwd, item })
    }
    // 加急优先，同级按入场顺序；加急件是对事不对人的撤销/告知，晚一步就白干
    all.sort((a, b) => (b.item.urgent ? 1 : 0) - (a.item.urgent ? 1 : 0) || a.item.seq - b.item.seq)
    for (const candidate of all) {
      const urgent = candidate.item.urgent === true
      if (!urgent && (await targetBusy(candidate.item.sessionId))) continue
      // 外部虚拟角色豁免「在途 ≤ 1」：它们的卡片永远不会被消费（没有 pre-step），
      // 在途标记也就永远不消。不加这条，migrated 补的条目会永远卡在 queued，
      // attempts 一直是 0（实测：5 条 28 分钟一条没投，reason=migrated）。
      if (isExternalId(candidate.item.sessionId)) return candidate
      // 在途闸门按层分（阶段 4 收口）：P0/P1 候选豁免（建议 §1「不暂存」）；
      // P2/P3 候选只数 P3 的在途卡——高优先级卡不该把普通信锁住（实测：
      // P0 撤销信的在途卡把同会话 P3 待收卡挡到超时）。
      const candidateLetter = candidate.item.mailId ? find(candidate.item.mailId) : null
      const candidateTier = candidateLetter ? tierOf(candidateLetter) : 'P3'
      const candidateExpectsNone = candidateLetter ? candidateLetter.expects === 'none' : false
      // 豁免在途闸门的候选：P0/P1（不暂存）、none（不占在途）、
      // form c 报数卡（不是信——promote 重开的信 pushedAt 已落值，
      // 报数卡若被闸门挡住，重开的信永远等不到报数）。
      const gateExempt = urgent || candidateTier === 'P0' || candidateTier === 'P1' || candidateExpectsNone || !candidate.item.mailId
      const inflightCount = !gateExempt && candidateTier === 'P3' ? inflightCountFor(candidate.item.sessionId, 'P3') : 0
      // 计数闸门：在途 ≥1 就挡。
      // force（看门狗补催收）只豁免「这封信自己已有卡在途」这一条——它的
      // 本意是「blocked 太久，补一次催收」，若这封信的卡已经在途（pushedAt
      // 有值未消费），再投就是同一封信两张卡（实测「逐封 2 张」flake 的
      // 最后来源）。所以 force 条目也要查：自己是否已有一张在途卡。
      if (!gateExempt && candidate.item.force && candidate.item.mailId) {
        const own = find(candidate.item.mailId)
        if (own && own.pushedAt && !own.deliveredAt) continue
      }
      if (!gateExempt && !candidate.item.force && inflightCount >= 1) continue
      return candidate
    }
    return null
  }

  async function deliverItem(cwd, item) {
    const letter = item.mailId ? find(item.mailId) : null
    // 对外部角色，`pushed` 就是终点：文件已经落盘了，再投一次就是重复投递。
    // 对内部会话不能这么做 —— pushed 只是「进了队列」，还要等 delivered/acked。
    // （2026-12-04 实测：sweepAtStart 给 blocked 信补的 migrated 条目，
    //   信后来变成 pushed，条目没人清，会重复落盘。）
    const settledForPeer =
      letter && isExternalId(letter.toSession) && ['pushed', 'acked', 'done', 'expired'].includes(letter.status)
    if (item.mailId && (!letter || settledForPeer || letter.status === 'acked' || letter.status === 'done')) {
      item.state = 'done'
      item.retired = 'target-already-settled'
      await saveCourier(cwd)
      return
    }
    let text = null
    // ── 合并同类项（排队时改内容，人类 2026-12-06 提出）──
    // form a 待收卡投出前，同会话若还有其它 queued 的待收条目，就并成**一张**
    // 聚合卡带走（逐封列明细），兄弟条目一并作废（retired=merged）。
    // 否则两条 queued 会一先一后各投一张「待收」，对方要在下一轮看到两张卡——
    // 明明一句「你有 2 封待收」就够了。合并发生在投递口（drain 单写者循环内），
    // 天然无并发窗口：不存在「改到一半条目被投出」的竞态——门控校验免费获得。
    let mergedSiblings = []
    // 批量重开条目（promote-batch）：整批一次性合并成聚合卡
    if (item.form === 'a' && item.batch && Array.isArray(item.batch) && item.batch.length > 1) {
      const batchLetters = item.batch.map((id) => find(id)).filter(Boolean)
      if (batchLetters.length > 1) {
        text = noticeTextBatch(batchLetters)
        // 批量投出 = 每封都已是「真投出的卡」：清 hold 定时器、转 pushed、
        // 清 paused、重上回执定时器（与合并兄弟分支同一套动作）
        const batchTok = estimateTokens(text)
        const perTok = batchLetters.length > 0 ? Math.ceil(batchTok / batchLetters.length) : 0
        const perChars = batchLetters.length > 0 ? Math.ceil(String(text || '').length / batchLetters.length) : 0
        for (const bl of batchLetters) {
          if (bl.status === 'blocked' || bl.status === 'pending') {
            bl.status = 'pushed'
            bl.paused = false
          }
          bl.deliveredAt = null
          if (!bl.pushedAt) bl.pushedAt = new Date().toISOString()
          bl.queueSeq = item.seq
          bl.injectedChars = (bl.injectedChars || 0) + perChars
          bl.injectedTokens = (bl.injectedTokens || 0) + perTok
          clearHoldTimer(bl.id)
          armTimer(bl)
        }
      }
    }
    if (item.form === 'a' && letter && !text) {
      const state = await courierOf(cwd)
      mergedSiblings = state.items.filter((entry) =>
        entry !== item &&
        // queued 与 held 都要合并：promoteHeld 重开的条目是 queued，但 drain
        // 逐条取时若两条都在队列里，先取的那条投出时另一条还是 queued——
        // 扫 queued 就够了。⚠️ 但 held 条目（未 promote 的）也要合并进来，
        // 否则 blocked 的兄弟信会单独补一张卡（实测「逐封 2 张」flake 主源）。
        (entry.state === 'queued' || entry.state === 'held') &&
        entry.form === 'a' &&
        entry.sessionId === item.sessionId &&
        entry.mailId &&
        (find(entry.mailId) || {}).toSession === item.sessionId &&
        !hasEngaged(find(entry.mailId) || {}) &&
        ['pending', 'pushed', 'delivered'].includes((find(entry.mailId) || {}).status || ''),
      )
      if (mergedSiblings.length > 0) {
        // 按 seq 排序：聚合卡首封必须是最早入队的（drain 取条目的顺序），
        // 否则「本次投的这封」与「兄弟条目」谁先谁后取决于 state.items 顺序，
        // 聚合卡首封随机 → 消费端 noteStep 的 MARK 顺序与信件状态对应错乱
        // （实测「聚合卡消费 → blocked」的 flake 来源之一）。
        const ordered = [{ entry: item, letter }, ...mergedSiblings.map((entry) => ({ entry, letter: find(entry.mailId) }))]
          .filter((row) => row.letter)
          .sort((a, b) => (a.entry.seq || 0) - (b.entry.seq || 0))
        text = noticeTextBatch(ordered.map((row) => row.letter))
      } else {
        text = await noticeTextA(letter)
      }
    } else if (item.form === 'b') text = await noticeTextB(item, cwd)
    else if (item.form === 'c') text = await noticeTextC(item)
    if (!text) {
      item.state = 'done'
      await saveCourier(cwd)
      return
    }
    // 门控第二层：到达投递口时再判一次（状态可能已经变了）。被挡下的不占对话。
    if (letter && item.form === 'a' && hasEngaged(letter)) {
      // 读后不催：收信方已经真读过（mail_read / inbox-pull / ack）——
      // 催收卡的使命（「你还没看」）已经完成，再投就是噪音。
      // 之前只有 ack/expire 会作废条目；mail_read/inbox-pull 这两条路
      // 的信卡在通道里没人管，催收卡照样投出去（实测 M-…-0001 竞态）。
      item.state = 'done'
      item.retired = 'read-already'
      await saveCourier(cwd)
      return
    }
    if (letter && !shouldWake(letter)) {
      item.state = 'done'
      item.retired = 'notify-gated'
      item.filedAt = new Date().toISOString()
      await appendLedger(cwd, {
        at: item.filedAt,
        mail_id: letter.id,
        side: 'to',
        note: 'courier:filed',
        form: item.form,
        sessionId: item.sessionId,
        status: letter.status,
      }).catch(() => {})
      await saveCourier(cwd)
      return
    }
    const result = letter
      ? await deliverNotice(letter, text, item.sessionId)
      : await sendNotice(item.sessionId, text, '信使')
    item.attempts = (item.attempts || 0) + 1
    item.lastNoticeAt = new Date().toISOString()
    if (result.queued) {
      item.state = 'done'
      if (letter) {
        if (item.form === 'a') {
          // 真投出才写 pushedAt——inflightCountFor 靠它判断「在途」。
          // 放在这里（而不是 send）保证「重开未投」不计数。
          if (!letter.pushedAt) letter.pushedAt = new Date().toISOString()
          letter.noticeA = (letter.noticeA || 0) + 1
          // token 消耗记录：这张卡进对方上下文的估算消耗（每次投出都累加）
          const cardTok = estimateTokens(text)
          letter.injectedChars = (letter.injectedChars || 0) + String(text || '').length
          letter.injectedTokens = (letter.injectedTokens || 0) + cardTok
          // 新的一轮催收卡发出去了：等它被消费才算「对方看到」
          letter.deliveredAt = null
          if (letter.status === 'pending') letter.status = 'pushed'
          if (!letter.pushedAt) letter.pushedAt = new Date().toISOString()
          letter.queueSeq = item.seq
          // 卡片投出即重置 stale 看门狗：从**投出时刻**重新计时。
          // 不重置的话，卡片投出前已经跑掉的看门狗（如 held 期间到点）会在
          // 600ms 观察窗内再入一条 queued → 同一封信两张卡连投（实测偶发，
          // 慢机器上 promote 与 watchdog 到点撞车）。重置后语义不变：
          // 投出后 staleAfterMs 仍未消费才补催收——这正是看门狗的本意。
          if (letter.status === 'blocked') armStaleWatch(letter)
          // 合并进来的兄弟条目：同样算「已投出」，等聚合卡被消费一起写 deliveredAt
          for (const sibling of mergedSiblings) {
            sibling.state = 'done'
            sibling.retired = 'merged'
            const siblingLetter = find(sibling.mailId)
            if (siblingLetter) {
              siblingLetter.noticeA = (siblingLetter.noticeA || 0) + 1
              siblingLetter.deliveredAt = null
              // blocked 也要转 pushed：合并卡已把它投出，它不再是「待办」——
              // 状态停在 blocked 会让 armTimer/noteStep 的终态守卫跳过它，
              // deliveredAt 永远不写（实测「聚合卡消费 → blocked」）。
              if (siblingLetter.status === 'pending' || siblingLetter.status === 'blocked') {
                siblingLetter.status = 'pushed'
                siblingLetter.paused = false
              }
              if (!siblingLetter.pushedAt) siblingLetter.pushedAt = new Date().toISOString()
              siblingLetter.queueSeq = item.seq
              // 兄弟信被合并投出 = 它已经是一张真投出的卡：
              //   · 清 busyHoldTimer（否则到点又把它打回 blocked，覆盖 pushed）
              //   · 重上 ack 回执定时器（block() 清过，重开未投时也可能没有）
              // 这是「聚合卡消费 → blocked」flake 的根因：hold timer 在合并后
              // 仍然到点触发 block()，把刚投出的兄弟信打回待办。
              clearHoldTimer(siblingLetter.id)
              armTimer(siblingLetter)
              if (siblingLetter.status === 'blocked') armStaleWatch(siblingLetter)
            }
          }
        } else if (item.form === 'b') {
          letter.noticeB = (letter.noticeB || 0) + 1
        } else {
          letter.noticeC = (letter.noticeC || 0) + 1
        }
        await save()
        await archive(letter)
      }
      // 留痕：卡投给谁、第几次。同一 mail_id 的第二次投递不会进 noteStep（deliveredAt 已存在），
      // 不留这一笔就无从核对「对方到底收没收到催收卡」。
      await appendLedger(cwd, {
        at: new Date().toISOString(),
        mail_id: item.mailId || null,
        side: item.side || 'to',
        note: 'courier:delivered',
        form: item.form,
        sessionId: item.sessionId,
        attempt: item.attempts,
      }).catch(() => {})
      if (item.form === 'b') {
        const state = await courierOf(cwd)
        state.digests[item.sessionId] = {
          at: Date.now(),
          count: letters.filter((entry) => entry.fromSession === item.sessionId && entry.status === 'blocked').length,
        }
      }
      await saveCourier(cwd)
    } else {
      log('courier deliver failed', item.mailId || '-', item.sessionId, result.reason)
      if (item.attempts >= courierCfg.maxAttempts) {
        item.state = 'dropped'
        await appendLedger(cwd, { at: new Date().toISOString(), mail_id: item.mailId || null, side: 'to', note: 'courier:dropped', reason: result.reason || null }).catch(() => {})
      }
      await saveCourier(cwd)
    }
  }

  /**
   * 显示名：**以注册 ID 为准**。
   *
   * 注册名本身带工作区前缀（自动注册名是「工作区-尾号」，人类起的名字也按同一约定），
   * 同区/跨区都能区分，所以正文里只写注册名，不再塞长串 session id。
   * 只有从没注册过的会话才退回写 session id —— 那种情况下没有别的可读标识。
   */
  function regName(name, sessionId) {
    const n = name ? String(name).trim() : ''
    if (n) return n
    return sessionId ? '未注册（' + sessionId + '）' : '未注册'
  }

  /** 末尾的会话 ID 行：所有涉及方的 session id 都带上（去重）。 */
  function idLine(pairs) {
    const seen = new Set()
    const out = []
    for (const pair of pairs || []) {
      if (!pair || !pair.id) continue
      const key = pair.role + ':' + pair.id
      if (seen.has(key)) continue
      seen.add(key)
      out.push(pair.role + ' ' + pair.id)
    }
    return out.length > 0 ? '会话ID：' + out.join(' · ') : null
  }

  /** 当前会话自己的显示名（横幅用）：以注册 ID 为准。 */
  async function selfIdentity(agent) {
    const id = agent && agent.id ? String(agent.id) : ''
    if (!id) return '未注册'
    let name = null
    try {
      const table = await friendsOf()
      for (const [n, row] of Object.entries(table)) {
        if (row && row.sessionId === id) { name = n; break }
      }
    } catch (error) {
      log('selfIdentity friends lookup failed: ', (error && error.message) || String(error))
    }
    return regName(name, id)
  }

  /** 形态 A：收信方催收，一封一张。 */
  async function noticeTextA(letter) {
    let size = ''
    const chars = typeof letter.body === 'string' ? letter.body.length : 0
    if (chars > 0) size = '（' + chars + ' 字）'
    return [
      stampOf(letter),
      (letter.urgent === true ? '🔴 加急 ' : '') + '〔信箱·待收〕' + letter.id,
      // 三方术语：发信方 / 收信方 / 信使，不写「你」「我」；正文只写注册名。
      // 不给文件路径：直读文件绕过 openedAt，「打开正文」就永远观测不到。
      '发信方：' + regName(letter.from, letter.fromSession) + ' · 类型：' + letter.type + ' · 用 mail_read 读全文' + size,
      '收信方：' + regName(letter.to, letter.toSession),
      '状态：待办 B —— 这封信还没进过收信方的任何一轮' + (letter.blockReason ? '（' + letter.blockReason + '）' : ''),
      '（收信方回复时带上 〔信箱·' + letter.id + '〕 即结案）',
      idLine([
        { role: '发信方', id: letter.fromSession },
        { role: '收信方', id: letter.toSession },
      ]),
    ].filter(Boolean).join('\n')
  }

  /**
   * 聚合待收卡（合并同类项）：N 封待收信一张卡，逐封列明细。
   * 每封的首行都有独立的 receiptOf MARK——noteStep 的 mailIdsInMessages
   * 扫全文，聚合卡被消费时 N 封一起写 deliveredAt，不会漏。
   * 文本在投递口（drain 单写者）构建，状态即投出瞬间的最新状态。
   */
  function noticeTextBatch(allLetters) {
    return allLetters
      .map((letter, index) => {
        const chars = typeof letter.body === 'string' ? letter.body.length : 0
        const size = chars > 0 ? '（' + chars + ' 字）' : ''
        const line =
          (letter.urgent === true ? '🔴 加急 ' : '') +
          letter.type + ' · 发信方 ' + regName(letter.from, letter.fromSession) +
          ' · ' + stampAbs(letter.sentAt) +
          ' · 用 mail_read 读全文' + size +
          (letter.expects === 'none' ? ' · 仅告知，读完自动结案' : '')
        return receiptOf(letter.id) + (index === 0 ? '\n（共 ' + allLetters.length + ' 封待收，逐封处理，每封读完回信或 mail_ack）' : '') + '\n' + line
      })
      .join('\n')
  }

  /** 形态 B：发信方摘要，一个发信方一张，数字没变不重发。 */
  async function noticeTextB(item, cwd) {
    const sessionId = item.sessionId
    const ids = Array.isArray(item.mailIds) && item.mailIds.length > 0 ? item.mailIds : letters.filter((letter) => letter.fromSession === sessionId && letter.status === 'blocked').map((letter) => letter.id)
    // 快照只用来拿 id 与对端；投递前按**当前状态**重算，别把已经 ack 的信报成待办。
    const mine = ids
      .map((id) => ({ id, letter: find(id) }))
      .filter((row) => row.letter && row.letter.status === 'blocked')
      // 必须留着 letter：下面要用 letter.toSession 做身份锚点、letter.from 写发信方。
      .map((row) => ({ id: row.id, letter: row.letter, peer: (item.names && item.names[row.id]) || row.letter.to || null }))
      .filter((row) => row.peer)
    if (mine.length === 0) return null
    // 同名的不同收信方要分开统计：键带 session id，不能只按名字聚合。
    const byPeer = new Map()
    for (const row of mine) {
      const key = String(row.peer) + '\u0000' + String(row.letter.toSession || '')
      const entry = byPeer.get(key) || { peer: row.peer, sessionId: row.letter.toSession || null, count: 0 }
      entry.count += 1
      byPeer.set(key, entry)
    }
    const parts = [...byPeer.values()].map((entry) => regName(entry.peer, entry.sessionId) + ' ' + entry.count + ' 封').join('、')
    const oldest = Number(item.oldest) || Date.now()
    const state = await courierOf(cwd)
    const live = state.items.filter((item) => item.state === 'queued' || item.state === 'held').sort((a, b) => a.seq - b.seq)
    const self = live.find((item) => item.form === 'b' && item.sessionId === sessionId)
    const rank = self ? live.findIndex((item) => item.seq === self.seq) + 1 : 1
    const lines = [
      "现在 " + String(new Date().getHours()).padStart(2, "0") + ":" + String(new Date().getMinutes()).padStart(2, "0") + "（本机时区）",
      // 三方术语：这条是给**发信方**的，主体写「发信方状态」，不写「你」。
      // 旧文案「你名下有 N 封待办」被使用方读成自己的收件箱待办（2026-11-29）。
      '〔信使·发件提醒〕发信方：' + regName(mine[0].letter.from, mine[0].letter.fromSession || sessionId) + ' —— ' + mine.length + ' 封已发出、未收到回执；收信方：' + parts + '，最早一封发出于 ' + stampAbs(oldest) + '。',
      '未收到回执不等于收信方不理；是信还没被消费或还没拿到回执。这是发信方状态，无需任何处理动作。',
    ]
    {
      const line = idLine([
        { role: '发信方', id: mine[0].letter.fromSession || sessionId },
        ...[...byPeer.values()].map((entry) => ({ role: '收信方', id: entry.sessionId })),
      ])
      if (line) lines.push(line)
    }
    if (live.length > 1) lines.push('通道排队第 ' + rank + ' 位（共 ' + live.length + ' 条）' + (rank > 1 ? '，前面还有 ' + (rank - 1) + ' 条' : '') + '；信使逐条投递。')
    else lines.push('通道当前仅此一条，即投。')
    lines.push('需要重推时带上 mail_id。')
    return lines.join('\n')
  }

  /** 收信方摘要：目标空闲且持有队列非空时先报数。用入队时的快照，避免重开后查不到。 */
  async function noticeTextC(item) {
    const sessionId = item.sessionId
    const snapshot = Array.isArray(item.mailIds) && item.mailIds.length > 0
      ? item.mailIds
          // 已撤销（E）的信从报数清单剔除：真正的撤回要让「待收」数字也认账，
          // 否则撤销之后报数卡还在给人看一封已经不存在的信（人类 2026-12-06 提出真撤回语义）
          .filter((id) => {
            const letter = find(id)
            return !letter || letter.status !== 'expired'
          })
          .map((id) => {
          const letter = find(id) || {}
          return {
            id,
            from: (item.names && item.names[id]) || letter.from || '?',
            fromSession: letter.fromSession || null,
            to: letter.to || null,
            toSession: letter.toSession || sessionId,
          }
        })
      : letters
          .filter((letter) => letter.toSession === sessionId && letter.status === 'blocked')
          .map((letter) => ({ id: letter.id, from: letter.from, fromSession: letter.fromSession || null, to: letter.to, toSession: letter.toSession }))
    if (snapshot.length === 0) return null
    const receiver = regName(snapshot[0].to, snapshot[0].toSession || sessionId)
    const ids = snapshot
      .slice(0, 8)
      .map((row) => row.id + '（发信方 ' + regName(row.from, row.fromSession) + '）')
      .join('、') + (snapshot.length > 8 ? ' 等' : '')
    // 与发件提醒对称：正文只写注册名，末尾统一给会话 ID。
    const linesC = [
      "现在 " + String(new Date().getHours()).padStart(2, "0") + ":" + String(new Date().getMinutes()).padStart(2, "0") + "（本机时区）",
      '〔信使·收件提醒〕收信方：' + receiver + ' —— ' + snapshot.length + ' 封待处理 —— ' + ids + '。',
      '信使按顺序逐封投递；一封结案后再递下一封。',
    ]
    {
      const line = idLine([
        { role: '收信方', id: snapshot[0].toSession || sessionId },
        ...snapshot.map((row) => ({ role: '发信方', id: row.fromSession })),
      ])
      if (line) linesC.push(line)
    }
    return linesC.join(String.fromCharCode(10))
  }

  /** 目标空闲：把持有队列里的条目重新排队，先报数再逐封。 */
  async function promoteHeld(sessionId) {
    await load()
    let promoted = 0
    for (const state of couriers.values()) {
      if (state.paused) continue
      const held = state.items.filter((item) => item.state === 'held' && item.sessionId === sessionId).sort((a, b) => a.seq - b.seq)
      if (held.length === 0) continue
      const names = {}
      const mailIds = held.map((entry) => {
        const letter = entry.mailId ? find(entry.mailId) : null
        if (letter) names[entry.mailId] = letter.from
        return entry.mailId
      }).filter(Boolean)
      state.seq += 1
      state.items.push({ seq: state.seq, mailId: null, sessionId, form: 'c', state: 'queued', attempts: 0, enqueuedAt: new Date().toISOString(), lastNoticeAt: null, mailIds, names })
      // ── 批量重开 = 一条聚合条目（不是 N 条独立条目）──
      // 之前每封信 enqueue 一条，drain 逐条取：取第一条时其余还在入队路上，
      // 投递口的合并逻辑扫不到它们 → 各投一张单卡（「逐封 2 张」flake 的根本原因）。
      // 现在整批合并成一条 form 'a' 条目（mailId 指向首封、batch 带全量），
      // 投递口一次投一张聚合卡，逐封 MARK 齐全。
      const batchLetters = held.map((entry) => (entry.mailId ? find(entry.mailId) : null)).filter(Boolean)
      for (const item of held) {
        state.seq += 1
        item.seq = state.seq
        // 全部旧条目作废——批量由下面一条聚合条目承载
        item.state = 'done'
        item.retired = 'merged-into-batch'
        promoted += 1
        const letter = item.mailId ? find(item.mailId) : null
        if (letter && letter.status === 'blocked') {
          letter.status = 'pushed'
          letter.reopened = true
          letter.paused = false
          letter.deliveredAt = null
          // 重开即撤销 stale 看门狗：否则它在 staleAfterMs 后仍触发、
          // 注入 force 条目抢在批量卡之前投出单卡（实测「聚合卡 → blocked」/
          // 「逐封 2 张」flake 的真根因）。重开后的超时由 armTimer 管。
          clearStaleTimer(letter.id)
          // pushedAt 保持 null：它由 deliverItem 在**真正投出时**写——
          // 计数闸门（inflightCountFor）数的是「已交给宿主、未被消费」的卡，
          // 重开未投的信不算（否则两封重开互相计数 = 死锁，实测）。
          // requeuedAt 只做审计标记。
          letter.requeuedAt = new Date().toISOString()
          // 重开 = 「目标恢复活跃，这封重新递一次」。既然要重新递，
          // 就得给一个新的完整回执窗口；否则它带着已经过期的 deadline 出去，
          // 投递成功后再进一轮就立刻又被 block —— 重开绕一圈回到原地，
          // 中间还会制造一次「半秒内变回待办」的抖动（实验室实测 1.006 秒）。
          //
          // firstDeliveredAt 一并清掉：它的作用是「防同一投递周期里 deadline
          // 被反复后推」，不是「一封信永远只有一次送达」。重开是明确、有意的
          // 状态转换，不是重复触发，所以这里清是安全的（也是必须的——
          // 不清的话 noteStep 会因为闸门而不给新窗口）。
          letter.firstDeliveredAt = null
          letter.deadline = Date.now() + (Number(letter.windowMs) || ackTimeoutMs)
          // 重开必须重新上表：armTimer 在 blocked 状态是 return 的，
          // 而 block() 已经清掉了原来的定时器。不补这一句，重开后的信
          // 在「被消费」之前是没有任何定时器的（实验室指出）——
          // 万一对方一直不消费，它就永远挂在那儿，没人把它收回待办。
          armTimer(letter)
          await save()
          await archive(letter)
          await appendLedger(letter._cwd, { at: new Date().toISOString(), mail_id: letter.id, side: 'to', note: 'courier:reopen', queueSeq: item.seq }).catch(() => {})
        }
      }
      if (batchLetters.length > 0) {
        state.seq += 1
        state.items.push({
          seq: state.seq,
          mailId: batchLetters[0].id,
          sessionId,
          fromSession: batchLetters[0].fromSession || null,
          form: 'a',
          state: 'queued',
          attempts: 0,
          enqueuedAt: new Date().toISOString(),
          lastNoticeAt: null,
          batch: batchLetters.map((letter) => letter.id),
          reason: 'promote-batch',
        })
        // 发信方摘要：批量重开前的 block/enqueueTodo 可能被抑制（竞态），
        // 这里补生成——发信方必须知道「有信卡在待办」这个事实。
        for (const senderSession of new Set(batchLetters.map((letter) => letter.fromSession).filter(Boolean))) {
          await enqueueDigest(state.cwd, senderSession)
        }
      }
      await saveCourier(state.cwd)
    }
    if (promoted > 0) scheduleDrain(0)
    return promoted
  }

  /* ── 哨兵：送达触发器（v5 §2/§3）────────────────────────────
     空闲 → 直接送达 + 10 秒确认窗
     忙   → 这次推送原地转触发器，等 idle 边；10 秒内又变忙则放弃并把节拍缩到 5s→3s→2s
     每次动作写 _ledger.json，发信方读它就知道「已收到 / 未收到」
  */

  function sentinelOf(letter) {
    if (!letter.sentinel) letter.sentinel = { attempts: 0, delayMs: SENTINEL_DELAYS[0], dueAt: null, state: 'idle', timer: null }
    return letter.sentinel
  }

  function clearSentinel(letter) {
    const sentinel = letter.sentinel
    if (!sentinel) return
    if (sentinel.timer) clearTimeout(sentinel.timer)
    sentinel.timer = null
    sentinel.dueAt = null
    sentinel.state = 'idle'
  }

  async function targetBusy(sessionId) {
    const controller = service('sessionController')
    if (!controller || !sessionId || typeof controller.state !== 'function') return false
    try {
      const state = await controller.state({ sessionId })
      return Boolean(state && (state.running === true || state.active === true))
    } catch (error) {
      log('state failed', sessionId, error && error.message)
      return false
    }
  }

  function envelopePathOf(letter) {
    const cwd = letter.toCwd || letter.fromCwd
    if (!cwd) return null
    return join(workspaceBox(cwd).envelope, letter.id + '.' + (letter.toCwd ? 'to' : 'from') + '.md')
  }

  /**
   * 绝对时刻：给信使/横幅/inbox 用。
   * 只报「什么时候」，不报「多久以前」——延迟投递时相对时间一定会说谎。
   */
  function stampAbs(value) {
    const d = value instanceof Date ? value : new Date(Number(value) || value)
    if (Number.isNaN(d.getTime())) return '时间未知'
    const hhmm = (x) => String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0')
    const off = -d.getTimezoneOffset()
    const sign = off >= 0 ? '+' : '-'
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0')
    const zone = 'UTC' + sign + pad(off / 60) + ':' + pad(off % 60)
    // 跨天时补日期，避免「昨天 23:50」被读成今天
    const today = new Date()
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()
    return (sameDay ? '' : String(d.getMonth() + 1) + '/' + String(d.getDate()) + ' ') + hhmm(d) + '（' + zone + '）'
  }

  /** 所有信箱文案的第一行：让模型有“现在几点、信是几点的”。 */
  /**
   * 时间标注：**只报「本信几时发出」，不报「现在几点」**。
   *
   * 为什么去掉「现在几点 + N 分钟前」：
   *   文本在**生成那一刻**算好，但信可能被背压/限流押后几分钟才真正送达。
   *   对方看到「现在 10:23 · 本信 10:18（5 分钟前）」，可实际投递是 10:28 之后，
   *   那个「现在」和「5 分钟前」全是过时的——比不写更糟。
   *
   * 时间一律用**本机时区**（人看的是自己墙上的钟），但标注成绝对时刻，
   * 不做相对换算，这样延迟多久都不会自相矛盾。
   */
  function stampOf(letter) {
    const sent = new Date(letter.sentAt)
    const valid = !Number.isNaN(sent.getTime())
    const hhmm = (d) => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    if (!valid) return '本信发出时间未知'
    // ISO 偏移让人能一眼看出这是本地时间，不会和 UTC 混
    const off = -sent.getTimezoneOffset()
    const sign = off >= 0 ? '+' : '-'
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0')
    const zone = 'UTC' + sign + pad(off / 60) + ':' + pad(off % 60)
    return '本信发出于 ' + hhmm(sent) + '（' + zone + '，本机时区）'
  }

  /** 只报“现在几点”，给门槛与横幅用。 */
  function stampNow() {
    const now = new Date()
    return String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0")
  }

  /* ── 唤醒门控（v0.3）──────────────────────────────────────────
     对话是稀缺资源：一次 prompt 就等于把对方从别的事里拽出来。
     所以只在「不看就会坏」的场合推：撤销/加急、待办通知、以及
     对方名下当前已经没有别的在途信（首次跨会话＝必须叫醒）。
     其余普通信只落盘排队，由 pre-step 横幅与 mail_inbox 自己来拉。
     注意：门控只挡“发起推送”，不改状态机；四层账本照旧。
  */
  const WAKE_TYPES = new Set(['S-TODO-NOTICE', 'S-EXPIRE'])
  /** 纯回执：只告诉对方“我收到了”，不值得占对方一轮；要催就再用待办通知。 */
  const SILENT_TYPES = new Set(['S-ACK'])

  function shouldWake(letter) {
    if (!letter) return true
    // 外部虚拟角色没有「叫醒谁」这回事：它的推送就是落盘一个文件，
    // 不存在打断、也不需要「一个目标同时只叫醒一次」的节流。
    // 不加这条，第二封起会被 notify-gated 静默扣住（实测踩到）。
    if (isExternalId(letter.toSession)) return true
    if (letter.urgent === true) return true
    // expects=none 总是叫醒：它的投递语义就是「立即告知、打开即结案、不占在途」——
    // 被 notify-gate 扣住的话，卡永远不投、openedAt 永远不写、自动结案永远不发生
    // （实测：none 信被扣 pending，第三封连带 gated，整条通道停摆）。
    if (letter.expects === 'none') return true
    if (SILENT_TYPES.has(letter.type)) return false
    if (WAKE_TYPES.has(letter.type)) return true
    if (letter.status === 'blocked') return true
    // 已经进过对方一轮还没结案：这是催收，必须推
    if ((letter.noticeA || 0) >= 1) return true
    if (!letter.toSession) return true
    // 一个目标同时只叫醒一次：排在前面的那封去叫，后面的老实排队。
    // 之前写成「有别的在途信就不叫」，一批三封全被门控挡掉，等于谁都不叫。
    const older = letters.some((entry) => {
      if (entry.id === letter.id) return false
      if (entry.toSession !== letter.toSession) return false
      if (!LIVE_STATUS.has(entry.status)) return false
      // 静默信（S-ACK）自己永远不会叫醒谁，也就不该把后面那封真信的门控挡住。
      // 实盘：lead 的探针会话遗留一条 S-ACK，就把我寄给他的信全挡了。
      if (SILENT_TYPES.has(entry.type)) return false
      // 已经进过对方一轮的就不算“前面还有人等着”：轮到下一封了
      if (entry.deliveredAt) return false
      const a = Date.parse(entry.sentAt) || 0
      const b = Date.parse(letter.sentAt) || 0
      return a < b || (a === b && String(entry.id) < String(letter.id))
    })
    return !older
  }

  /** 通知只给索引，不注入信封全文（v5 §4）。 */
  /**
   * 投递给对方的索引。**压到最短，因为每一条都会插进对方上下文并打断 KV cache。**
   *
   * 旧版 6 行 / 249 字符，其中：
   *   · 完整 mail_id 出现两次
   *   · 完整 session UUID 占 50 字符（对阅读毫无帮助）
   *   · 「信只有一份，正文在该文件里」是解释性废话
   * 现在 2 行 / ~110 字符。完整 mail_id 保留 —— 能直接复制去 mail_ack，比省 11 字符重要。
   */
  async function indexNotice(letter) {
    // ⚠️ 不再给正文文件路径：给路径 = 引导 agent 直读文件 = 「打开正文」永远观测不到。
    // 读正文一律走 mail_read 工具（记 openedAt）；信封文件保留在磁盘供人类排查，
    // 但面向 agent 的卡片只说工具名。mail_status 仍给路径（那是诊断口，给人用的）。
    const chars = typeof letter.body === 'string' ? letter.body.length : 0
    const size = chars > 0 ? '（' + chars + ' 字）' : ''
    // ⚠️ 首行必须是 receiptOf() 的原样标记 `〔信箱·M-…〕`：
    // noteStep 靠 MARK 正则从对方上下文里认出「这封信送达了」。
    // 压缩时若改成 `〔信箱〕M-…`，正则匹配不到，delivered/read/acked 三层全塌。
    const head = receiptOf(letter.id)
    const line =
      (letter.urgent === true ? '🔴 加急 ' : '') +
      letter.type + ' · 发信方 ' + regName(letter.from, letter.fromSession) +
      ' · ' + stampAbs(letter.sentAt) +
      ' · 用 mail_read 读全文' + size +
      (letter.expects === 'none' ? ' · 仅告知，读完自动结案' : '')
    return head + '\n' + line
  }

  async function writeSentinelNote(letter, phase, extra) {
    const cwd = letter.toCwd || letter.fromCwd
    if (!cwd) return
    try {
      await appendLedger(cwd, {
        at: new Date().toISOString(),
        mail_id: letter.id,
        side: 'to',
        dir: sideDir(letter, 'to'),
        code: sideCode(letter, 'to'),
        status: letter.status,
        note: 'sentinel:' + phase,
        delayMs: sentinelOf(letter).delayMs,
        dueAt: sentinelOf(letter).dueAt,
        ...(extra || {}),
      })
    } catch (error) {
      log('sentinel ledger failed', letter.id, error && error.message)
    }
  }

  /**
   * v0.2 起不再有「缩表重推」：同一会话未消费的卡在途 ≤ 1，
   * 重推只在看门狗（staleAfterMs）到点后由通道放行一次。
   * armSentinel / fireSentinel 已移除，保留 sentinel 状态只为读旧账本与写留痕。
   */

  /** 每封信一个一次性定时器（不是扫描）；进程退出即可丢，冷启动有冷扫兜底。 */
  function armTimer(letter) {
    clearTimer(letter.id)
    // expired 也要跳过：撤销是终态，不该再起回执倒计时把它打成待办
    if (letter.status === 'acked' || letter.status === 'done' || letter.status === 'blocked' || letter.status === 'expired') return
    // deadline 可能是 null / undefined / NaN（老数据、手改过的账本）。
    // 此时 `letter.deadline - Date.now()` 是 NaN，Math.max(1000, NaN) 仍是 NaN，
    // setTimeout 把它当 0 → 定时器立刻触发 → 一封正常的信当场被打成待办。
    //
    // 兜底判据必须是 sentAt，不是 now：deadline 非法**不等于**「这封信刚发出」。
    // 拿 now 当基准会把一封十分钟前就该超时的信续成「现在 + 一个完整窗口」，
    // 那等于凭空放它一马。正确算法是「按发出时刻算它本该何时超时」——
    // 已过期就让它立刻超时（delay 落到下限），没过期才按剩余时间等。
    if (!Number.isFinite(letter.deadline)) {
      const sentMs = Date.parse(letter.sentAt)
      const windowMs = Number(letter.windowMs) || ackTimeoutMs
      // sentAt 也非法时才退到 now（此时没有更好的信息，至少不要立刻 block）
      const base = Number.isFinite(sentMs) ? sentMs : Date.now()
      letter.deadline = base + windowMs
      letter._deadlineRepaired = true
      log(
        'armTimer: repaired invalid deadline from',
        Number.isFinite(sentMs) ? 'sentAt' : 'now',
        letter.id,
        new Date(letter.deadline).toISOString(),
      )
    }
    // ⚠️ 已读就不再倒计时。
    //
    // 人类定的语义：**已读和未读是两个状态；一旦读了，这封信的使命就结束了，
    // 不该继续算它的倒计时。**
    //
    // 为什么必须这样（2026-11-20 实证）：使用方 lead 读了信、正在写回信，
    // 但 5 分钟窗口里没来得及 ack，就被判 `ack-timeout` 转待办。
    // 实测某封：`pushedAt 11:15:26` → `readAt 11:15:27`（1 秒后就读了）
    // → `deadline 11:20:26` → 转 blocked。
    //
    // 也就是说：**「读了」这个动作本身已经证明对方正在处理，
    // 再拿「没回执」去判它超时，是在惩罚「读得慢一点」而不是「不理」**。
    //
    // 判据：`readAt` 有值 = 对方已经看过 = 使命完成，不再计超时。
    // 未读才继续倒计时（那样 blocked 才有意义：提醒「你还没看」）。
    const delay = Math.max(1000, letter.deadline - Date.now())
    const timer = setTimeout(() => {
      const live = find(letter.id)
      if (!live) return
      // 终态不管
      if (live.status === 'acked' || live.status === 'done' || live.status === 'expired') return
      // 已读不管：读过的信不再算超时（这是本轮改动的核心）
      if (live.readAt) return
      // 外部虚拟角色不管：它们不会调 mail_ack，也读不到 readAt，
      // 落盘成功就是「已送达」的全部含义。再拿「没回执」判超时，
      // 只会把每一封都打成待办 —— 实测 8 封测试信全变 blocked。
      //
      // ⚠️ 不要再加 `&& live.pushedAt` 这种附加条件。教训（2026-12-04）：
      // 重启前投递的老信 `pushedAt` 是 null，加了这条件它们照样被判超时，
      // 于是刚修好又集体变回 blocked。外部角色只看 toSession 就够了 ——
      // 它们根本没有回执能力，有没有 pushedAt 都不改变这一点。
      if (isExternalId(live.toSession)) return
      // steered 还没被 noteStep 确认送达（deliveredAt 空缺）：目标多半卡在长工具里。
      // 直接转 blocked 会把「正在长调用」误判成「不理」，且 steered 卡在对方下一步骤
      // 边界就会被消费——所以宽限一个窗口，只宽限一次（steeredGrace 防无限续命）。
      if (live.steeredAt && !live.deliveredAt && !live.steeredGrace) {
        live.steeredGrace = true
        live.deadline = Date.now() + (Number(live.windowMs) || ackTimeoutMs)
        void save().catch(() => {})
        armTimer(live)
        return
      }
      void block(live, 'ack-timeout').catch((e) => log('ack-timeout block failed:', e && e.message))
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    timers.set(letter.id, timer)
  }

  async function send(request) {
    await load()
    const owner = String(request.owner || request.from || '').trim()
    const peer = String(request.peer || request.to || '').trim()
    if (!owner || !peer) return { ok: false, error: { message: 'owner and peer are required', code: 'BAD_MAILBOX' } }
    const type = String(request.type || 'S-PROGRESS').trim()
    const body = String(request.body || '').trim()
    if (!body) return { ok: false, error: { message: 'body is required', code: 'EMPTY_BODY' } }

    // ── expects：发信方声明「这封信要什么」──
    //   none     仅告知：收信方打开正文即自动结案，不占背压名额
    //   ack      需要确认（默认，兼容旧信：不填一律按 ack 处理）
    //   decision 需要实质回复/裁决
    // 声明是**发信方**的事，插件只做两件事：校验合法性 + 校验类型自洽。
    // 不做正文语义分析——机器猜意图必错，声明 + 校验才稳。
    const EXPECTS_VALUES = new Set(['none', 'ack', 'decision'])
    let expects = typeof request.expects === 'string' ? request.expects.trim().toLowerCase() : 'ack'
    if (!EXPECTS_VALUES.has(expects)) {
      return {
        ok: false,
        error: {
          message: "expects must be one of 'none' / 'ack' / 'decision' (got: " + JSON.stringify(request.expects) + ')',
          code: 'MAIL_INVALID',
        },
      }
    }
    // 类型与意图自洽：进度信是「告知进展」，不应夹着请求裁决。
    // 实测踩过：S-PROGRESS 正文写「交你定」「报给你，不自行处置」——实际在等对方回话，
    // 但进度类不要求回复，提醒与背压全跟着错位。拒绝并给出正确出口。
    if (expects === 'decision' && /^S-(PROGRESS|ACK|EXPIRE|TODO-NOTICE)$/i.test(type)) {
      return {
        ok: false,
        error: {
          message:
            type + ' is an informational type and cannot carry expects=decision (this letter asks for a ruling). ' +
            'Use R-PLAN-PROPOSAL (提案) or T-ASSIGN (指派) instead, or drop expects to ack/none.',
          code: 'MAIL_INVALID',
        },
      }
    }

    // 撤销信对事不对人：同一封原信只允许有一件待投/在投的撤销，重复发直接返回已有那件
    if (type === 'S-EXPIRE' && request.expireOf) {
      const dup = letters.find((letter) => letter.expireOf === request.expireOf && ['pending', 'pushed', 'delivered', 'blocked'].includes(letter.status))
      if (dup) return { ok: true, duplicate: true, mailId: dup.id, status: dup.status }
    }

    // ── 背压（v0.2 §5 I1）：上一封没结案就不许再发。S-ACK / S-TODO-NOTICE 豁免。
    //
    // 外部虚拟角色必须整体豁免：它们没有 pre-step、不会调 mail_ack，
    // 「上一封结案」这个前提对它们永远不成立 —— 于是第二封起被永久拒绝
    // （实测：先是一封任务 04 被拒后重发，人以为是「没自动发过去」）。
    // 它们只落盘到 external-outbox，不打断任何人，也没有骚扰风险。
    let prior = null
    let released = null
    // 背压按层豁免（阶段 4）：只有 P3 受 PAIR_OUTSTANDING 限制——
    // P0（撤销）在类型豁免名单、P1（加急）由层豁免（schema 早承诺 urgent
    // "ignores backpressure"，实现没兑现，实测被普通信挡住）、
    // P2（S-TODO-NOTICE）在类型豁免名单。S-ACK 也靠类型豁免保住（tier 是 P3）。
    // expects=none（阶段 2）同样豁免：仅告知信被 PAIR 挡住就永远到不了
    // 「打开即结案」那一步——它不要求回复，占背压名额违背它自己的语义
    // （实测：P3 未结案时 expects=none 发不出去，2026-12-06 运行时抓到）。
    if (!BACKPRESSURE_EXEMPT.has(type) && expects !== 'none' && tierOf({ type, urgent: request.urgent === true, expireOf: request.expireOf || null }) === 'P3' && !isExternalId(request.peerSessionId)) {
      // outstanding 排除两类信：expects=none（打开即结案，不占坑）与
      // 已 opened（openedAt 有值 = 对方已打开正文——「未读债」的阻挡使命
      // 已完成，与「已读留痕后不倒计时」同一精神；实测：P1 已 opened 的信
      // 挡住后续普通信，被挡信正是要测提醒节奏的载体，2026-12-06）。
      // 未 opened 的 delivered 依然挡——加急进了对方上下文还没被看，普通信
      // 插队会稀释告警。
      const outstanding = letters.find((letter) => letter.from === owner && letter.to === peer && letter.expects !== 'none' && !letter.openedAt && ['pending', 'pushed', 'delivered'].includes(letter.status))
      if (outstanding) {
        // ⚠️ 只有「真在途」（pending/pushed，还没落到对方上下文）才允许软释放。
        // delivered 表示信已经进了对方上下文、对方可能已经读过 —— 那是对方的债，
        // 不该由发信方等 10 分钟就单方面翻篇（实验室指出：等于「读过没回就能再发」）。
        // 已经送达的继续挡着；要催收走信使摘要，或者发 S-TODO-NOTICE。
        const releasedEligible = outstanding.status === 'pending' || outstanding.status === 'pushed'

        const since = Math.max(
          (Date.parse(outstanding.pushedAt || '') || 0),
          (Date.parse(outstanding.deliveredAt || '') || 0),
          (Date.parse(outstanding.sentAt || '') || 0),
        )
        const waited = Date.now() - since
        // ── 出口：已经催收过一次，就可以发下一封 ──
        //
        // 使用方 lead 指出的互锁（2026-11-20）：已读不超时让 delivered 永不转 blocked，
        // 而 delivered 又挡新信且不软释放 → 通道永久堵死。
        //
        // 我提议过「挡的时长设 30 分钟上限」，他反驳得对：
        //   「30 分钟和『测试号段 8000+』是同一类——一个『人的耐心有多长』的
        //     经验值，会被真实工作节奏推翻。」
        // 而且 30 分钟后放行 = 「等够久就能无视对方」，与「那是对方的债」直接矛盾。
        //
        // 他的方案 A：出口应该是**「我做过什么」，不是「等了多久」**。
        // 判据：如果我已经针对这封信发过 S-TODO-NOTICE 催收，说明我尽到责任了，
        // 此后允许发新信——但**不放行不改变那封信的状态**，它仍然是对方的债。
        //
        // 为什么这不是「单方面翻篇」：我做了动作（催收信真的发出去了），
        // 而不是仅仅等待。等待不需要对方任何行为，催收需要我主动做。
        const reminderSent = letters.some(
          (letter) =>
            letter.type === 'S-TODO-NOTICE' &&
            letter.todoOf === outstanding.id &&
            letter.from === owner &&
            letter.to === peer,
        )
        if (reminderSent) {
          // 不 return，也不改 outstanding 状态：只是不再用这一条挡新信。
          // 留痕：让审计能看到「这封信被催过，之后放行了」。
          if (outstanding._cwd) {
            const line = JSON.stringify({
              at: new Date().toISOString(),
              action: 'pair-released-after-reminder',
              mailId: outstanding.id,
              from: owner,
              to: peer,
              status: outstanding.status,
            })
            try {
              await appendFile(boxOf(outstanding._cwd).box.ledger, line + '\n', 'utf8')
            } catch (error) {
              log('reminder-release ledger failed', outstanding.id, (error && error.message) || String(error))
            }
          }
        } else if (!(releasedEligible && releaseMs > 0 && waited >= releaseMs)) {
        return {
          ok: false,
          error: {
            message:
              '同一对『发信方→收信方』上一封还没结案（' + outstanding.id + '，状态 ' + outstanding.status + '），等回执后再发；催收可用信使摘要' +
              (outstanding.status === 'delivered'
                ? '。这封信已送达收信方（可能已读），软释放不适用于已送达的信'
                : ''),
            code: 'PAIR_OUTSTANDING',
            mailId: outstanding.id,
            status: outstanding.status,
            waitingMs: Date.now() - (Date.parse(outstanding.sentAt) || Date.now()),
            // ⚠️ 把「下一步该发什么」直接给出来，而不是只给「有出路」。
            //
            // 使用方 lead 指出的互锁（2026-11-20 实证，他被挡了多次）：
            //   「已读不超时」让 delivered 永不转 blocked
            //   「delivered 挡新信且不软释放」让这封永远挡着
            // 两条各自都对，合起来是死锁。
            //
            // 出路确实存在——S-TODO-NOTICE / S-EXPIRE / S-ACK 都豁免背压
            // （BACKPRESSURE_EXEMPT）。但**「知道有出路」和「知道下一步发什么」
            // 之间差一步**，而那一步正是出错的地方。
            //
            // 所以这里直接给出可执行建议：类型 + 要带哪个 id + 一句可直接用的 reason。
            //
            // ⚠️ 必须给全 REQUIRED_EXTRA 要求的字段，否则「照建议填」会被 MAIL_INVALID 拒，
            // 那比不给建议更糟——**它让人以为照着做就行了，结果又失败一次。**
            // S-TODO-NOTICE 要求：todo_of / stuck_since / elapsed_minutes / reason。
            suggestedType: 'S-TODO-NOTICE',
            suggestedFields: {
              todoOf: outstanding.id,
              stuckSince: outstanding.sentAt,
              elapsedMinutes: Math.max(1, Math.round((Date.now() - (Date.parse(outstanding.sentAt) || Date.now())) / 60000)),
              reason:
                '催收：' + outstanding.id + ' 已送达但未见回执（' +
                Math.max(1, Math.round((Date.now() - (Date.parse(outstanding.sentAt) || Date.now())) / 60000)) +
                ' 分钟，状态 ' + outstanding.status + '）',
            },
            suggestedHint:
              '再发同类型的信会被同一条挡。把 suggestedFields 原样填进 mail_send（type 用 suggestedType）即可发出催收——' +
              'S-TODO-NOTICE 在 BACKPRESSURE_EXEMPT 里，不受这条限制。',
          },
        }
        }
        released = { mailId: outstanding.id, status: outstanding.status, waitingMs: waited }
        if (outstanding._cwd) {
          // ⚠️ 这里必须 await，不能 `void ...catch()`：
          // send() 一返回，调用方（或测试）通常紧接着去读 _ledger.json。
          // 不 await 的话留痕可能还没落盘，读到的是「没有这条记录」——
          // 于是「软释放留痕」这条断言会偶发变红（实验室实测出现过一次）。
          // 留痕是审计证据，宁可让这一封慢几十毫秒，也不能让它看起来没发生。
          try {
            await appendLedger(outstanding._cwd, {
              at: new Date().toISOString(),
              mail_id: outstanding.id,
              side: 'to',
              note: 'backpressure:soft-release',
              waitingMs: waited,
              thresholdMs: releaseMs,
            })
          } catch (error) {
            log('soft-release ledger failed', outstanding.id, error && error.message)
          }
        }
      }
      const held = letters.filter((letter) => letter.from === owner && letter.to === peer && letter.status === 'blocked').pop()
      if (held) {
        // 已进待办的一封不挡新信，但要让发信方知道：这封还挂在通道里
        prior = { mailId: held.id, status: 'held', heldMinutes: Math.max(0, Math.round((Date.now() - (Date.parse(held.todoSince || held.blockedAt || '') || Date.now())) / 60000)) }
      }
    }

    // evidence：这封信里的技术断言指向哪些可 diff 的原文位置（使用方提出）。
    //
    // 为什么需要它（实测事故）：一个团队的复核者转发上游结论时，
    // 去自己库里找到一个「像的」文件，把上游给的路径换成了自己的。
    // 转发与转述在动作上看起来一样，而重写之后**无法 diff**——
    // 上游看到的是「一封措辞不同但内容相似的信」，追不到差异点。
    //
    // 形状校验是必须的：这是从队列文件来的任意 JSON，不能原样落盘。
    // 只留 path/line/quote 三个字段，各自截断，最多 20 条。
    const evidence = Array.isArray(request.evidence)
      ? request.evidence
          .slice(0, 20)
          .map((entry) => ({
            path: String((entry && entry.path) || '').slice(0, 500),
            // ⚠️ 不能用 Number.isFinite(Number(x))：`Number('')` 和 `Number(null)`
            // 都是 0，于是空字符串会落成 `line: 0` —— 它会显示出来，但不指向任何位置。
            // 使用方指出：这跟今天那场事故（「看起来对」）是同一类形状，
            // 所以行号必须是**正整数**，否则就是没有。
            line: Number.isInteger(entry && entry.line) && entry.line > 0 ? entry.line : null,
            quote: typeof (entry && entry.quote) === 'string' ? entry.quote.slice(0, 500) : null,
          }))
          .filter((entry) => entry.path)
          // 去重：使用方实测收到过一封带两条完全相同 path 的信（M-20261120-0291），
          // 我看的时候「愣了一下」。那不是 bug，但重复的 evidence 是噪音——
          // 它占位、拉长信封头，却不提供新信息。
          //
          // 判据用 path + line 组合，不是只用 path：
          // **同一个文件的不同行是不同的证据**，不能合并。
          .filter((entry, index, all) => all.findIndex((other) => other.path === entry.path && other.line === entry.line) === index)
      : undefined

    const meta = { mail_id: request.mailId || nextMailId(), type, from: owner, to: peer, ack_of: request.ackOf, todo_of: request.todoOf, stuck_since: request.stuckSince, elapsed_minutes: request.elapsedMinutes, expire_of: request.expireOf, reason: request.reason, evidence }
    const issues = validateLetter(meta)
    if (issues.length > 0) return { ok: false, error: { message: 'letter rejected: ' + issues.join('; '), code: 'MAIL_INVALID', issues } }

    // S-ACK 正文超长的警告：**不拒发**，只在返回里明确告知。
    //
    // 为什么不是拒发（使用方提的方案 A）：S-ACK 超长是他们协议违规，
    // 但插件不知道各方协议，硬拒会打断已经跑通的工作流；
    // 而且「发出去的信被拒绝」比「发出去但没人读」更难在事后追查。
    //
    // 为什么要警告：S-ACK 在 SILENT_TYPES 里，**永远不会被推送**。
    // 使用方实测连续 10 封正文 300-1100 字的 S-ACK 全部 notify-gated，
    // readAt 全为 none —— 发信方以为发了，收信方永远收不到，双方都不报错。
    // 这个失败极难自证：收方主动翻信箱能翻到内容，反而掩盖了推送失败。
    let ackTooLong
    if (type === 'S-ACK' && body.length > 500) {
      ackTooLong = {
        chars: body.length,
        threshold: 500,
        message:
          'S-ACK 正文 ' + body.length + ' 字，超过 ' + 500 + ' 字参考线。S-ACK 是「记录」不是「请求」，' +
          '永远不会被推送；对方大概率不会读到这些内容。要对方读，请改用 R-* 或 S-PROGRESS 另发一封。',
      }
    }

    const now = Date.now()
    const windowMs = Number.isFinite(Number(request.timeoutMs)) ? Math.max(1000, Number(request.timeoutMs)) : ackTimeoutMs
    const letter = {
      id: meta.mail_id,
      type,
      from: owner,
      to: peer,
      fromSession: request.senderSessionId || null,
      toSession: request.peerSessionId || null,
      body,
      ackOf: request.ackOf || null,
      expireOf: request.expireOf || null,
      // todoOf：S-TODO-NOTICE 指向「催的是哪一封」。
      // 原来 meta 里有 todo_of 但 letter 对象里没有这个字段——
      // 于是落盘后查不到（2026-11-20 实测：催收信落盘只有 type/from/to）。
      // 它现在被「催收过就允许发下一封」的出口逻辑依赖，必须落盘。
      todoOf: request.todoOf || null,
      // stuckSince / elapsedMinutes 同理：它们是 S-TODO-NOTICE 的必填，
      // 不落盘的话信封头显示得出来、但账本里查不到。
      stuckSince: request.stuckSince || null,
      elapsedMinutes: Number.isFinite(Number(request.elapsedMinutes)) ? Number(request.elapsedMinutes) : null,
      reason: typeof request.reason === 'string' ? request.reason : null,
      // undefined 才不会写进 JSON；空数组会落成 []，所以在 meta 里已 filter 过
      evidence: evidence && evidence.length > 0 ? evidence : undefined,
      // 加急：撤销信与显式 urgent 才走快车道（对事不对人，同一件事只发一件）
      urgent: type === 'S-EXPIRE' || request.urgent === true,
      // expects：发信方声明的意图（阶段 2）。旧信无此字段，读侧按 'ack' 处理。
      expects,
      status: 'pending',
      // 平台标识（token 消耗按平台分类用）：发信方平台 + 收信方平台
      platform: null,
      toPlatform: null,
      // token 消耗记录（估算）：正文字符数 + 正文 token 估算
      chars: body.length,
      tokensEst: estimateTokens(body),
      injectedChars: 0,
      injectedTokens: 0,
      sentAt: new Date(now).toISOString(),
      pushedAt: null,
      deliveredAt: null,
      ackedAt: null,
      deadline: now + windowMs,
      windowMs,
      push: null,
      reminders: 0,
    }
    letter.toCwd = await cwdOf(letter.toSession).catch(() => undefined)
    letter.fromCwd = await cwdOf(letter.fromSession).catch(() => undefined)
    // 平台标识：发信方平台（消耗归属）+ 收信方平台
    letter.platform = await platformOfIdentity(owner, letter.fromSession)
    letter.toPlatform = await platformOfIdentity(peer, letter.toSession)
    // 无会话的脚本发信：允许显式给 senderCwd，好让发信方也留一份信封与索引；
    // 不给就只有收信方那一份（历史行为），不影响投递。
    if (!letter.fromCwd && typeof request.senderCwd === 'string' && request.senderCwd.trim()) {
      // senderCwd 会让插件在这个路径下建 .dsh-mail/，因此必须是调用方已验证过的绝对路径；
      // 这里再挡一层：含 .. 或 NUL 的一律拒绝，避免把信箱建到别处。
      const raw = request.senderCwd.trim()
      if (raw.includes('..') || raw.includes('\u0000') || !/^[A-Za-z]:[\\/]/.test(raw)) {
        log('senderCwd rejected', JSON.stringify(raw))
      } else {
        letter.fromCwd = raw
      }
    }
    // 外部虚拟角色没有会话：收信方 cwd 允许显式给 peerCwd。
    // 校验和 senderCwd 一致——它同样会让插件在这个路径下建 .dsh-mail/。
    if (!letter.toCwd && typeof request.peerCwd === 'string' && request.peerCwd.trim()) {
      const raw = request.peerCwd.trim()
      if (raw.includes('..') || raw.includes('\u0000') || !/^[A-Za-z]:[\\/]/.test(raw)) {
        log('peerCwd rejected', JSON.stringify(raw))
      } else {
        letter.toCwd = raw
      }
    }
    // 顺手回收过期/闲置的任务通道（发信是低频动作，放这里够用）
    await pruneTaskGroups(letter.toCwd, taskChannelIdleMs).catch(() => [])
    if (letter.fromCwd && letter.fromCwd !== letter.toCwd) await pruneTaskGroups(letter.fromCwd, taskChannelIdleMs).catch(() => [])
    letter._cwd = letter.toCwd || letter.fromCwd || fallbackCwd
    if (!letter._cwd) {
      return { ok: false, error: { message: 'no workspace resolved for this letter (need cwdOf/registered session)', code: 'NO_WORKSPACE' } }
    }
    letter.paths = {}

    // 真实会话的信箱要先建出来：archive() 与 saveCourierNow() 都拿 _ledger.json 当“已注册”判据，
    // 目录不存在就静默跳过，结果信只在内存里、盘上没有信封（实盘 M-20261118-0008 就是这样丢的）。
    // 没有会话的脚本路径不建箱，保留“未注册工作区不长 .dsh-mail”的老规矩。
    for (const [side, cwd] of [['to', letter.toCwd], ['from', letter.fromCwd]]) {
      if (!cwd) continue
      const sessionId = side === 'to' ? letter.toSession : letter.fromSession
      if (!sessionId) continue
      try {
        await ensureWorkspaceBox(cwd)
      } catch (error) {
        log('ensure box failed: ', side, cwd, (error && error.message) || String(error))
      }
    }

    letters.push(letter)
    // 先落盘信封再通知：索引里要能读出真实路径与大小
    await save()
    await archive(letter)

    // 外部角色不走 prompt，不存在「对方忙」这回事，省掉一次无意义的宿主查询。
    const busy = letter.toSession && !isExternalId(letter.toSession) ? await targetBusy(letter.toSession) : false
    // 在途 ≤ 1：该会话还有一张没被消费的卡，就不再塞第二张；通道暂停时也只入队。
    // 在途只数 P3：P0/P1/P2 的卡不该挡普通信（P0/P1 自己整个豁免 defer 的 busy 项；
    // paused 项对全层生效）。

    const pausedNow = letter._cwd ? (await courierOf(letter._cwd)).paused === true : false
    // 外部虚拟角色没有 pre-step，永远不会「消费」一张卡，也就永远不会清在途标记。
    // 若对它们也套「在途 ≤ 1」，第二封起会被永久静默挡下（实测：任务 04 就是这么丢的）。
    // 它们本来就只落盘、不打断任何人，没有骚扰风险，所以不做在途节流。
    const externalPeer = isExternalId(letter.toSession)
    // 分层 defer（阶段 4）：busy 只挡 P3——P0-P2 走 steer，对方在长工具里也能在
    // 下一步骤边界收到，没有「等对方空闲」一说。inflight（在途 ≤ 1 防刷屏）与
    // pausedNow（暂停是人工急停，优先于一切）对所有层保留。
    const sendTier = tierOf(letter)
    // expects=none 与 P0/P1 同权：steer 直达、不占在途、打开即结案——
    // busy/inflight 都不该挡它（paused 仍优先：人工急停压过一切投递）。
    const bypassGate = sendTier !== 'P3' || letter.expects === 'none'
    const defer =
      Boolean(letter.toSession) &&
      !externalPeer &&
      (pausedNow ||
        (!bypassGate && busy) ||
        (!bypassGate && inflightCountFor(letter.toSession, 'P3') >= 1))
    if (defer) {
      letter.push = { queued: false, reason: busy ? 'target-busy' : pausedNow ? 'channel-paused' : 'inflight', deferred: true }
      letter.status = 'pending'
      await enqueue(letter._cwd, { mailId: letter.id, sessionId: letter.toSession, fromSession: letter.fromSession || null, form: 'a', urgent: letter.urgent === true, expireOf: letter.expireOf || null, state: 'queued', reason: letter.push.reason })
      // 持有计时只挂 P3：P0-P2 不因 busy 暂存（steer 直达），挂了反而误伤；
      // 加急件同理（它是 P1，本来就不该被「忙太久」打成待办）。
      if (busy && sendTier === 'P3') armHoldTimer(letter)
      await writeSentinelNote(letter, busy ? 'wait-idle' : 'deferred', { reason: letter.push.reason })
    } else {
      // 唤醒门控：普通信不推，只落盘排队；阻塞场景（加急/待办/首次跨会话）照旧推
      const wake = shouldWake(letter)
      letter.push = wake ? await push(letter) : { queued: false, reason: 'notify-gated', gated: true }
      letter.status = letter.push.queued ? 'pushed' : 'pending'
      if (letter.push.queued) letter.pushedAt = new Date().toISOString()
      else if (letter.toSession && !letter.push.gated) {
        // 推失败不重试轰炸：入通道排队，由通道自己的上限兜底
        await enqueue(letter._cwd, { mailId: letter.id, sessionId: letter.toSession, fromSession: letter.fromSession || null, form: 'a', urgent: letter.urgent === true, expireOf: letter.expireOf || null, state: 'queued', reason: letter.push.reason || 'push-failed' })
      }
      if (!wake) {
        // 不留痕就无从解释“我发了信对方为什么没动静”——留一笔，便于对账
        await appendLedger(letter._cwd, {
          at: new Date().toISOString(),
          mail_id: letter.id,
          side: 'to',
          note: 'notice:gated',
          reason: 'first-wake-gate',
          unread: letters.filter((entry) => entry.toSession === letter.toSession && LIVE_STATUS.has(entry.status)).length,
        }).catch(() => {})
      }
    }
    scheduleDrain(0)
    // 撤销信：落盘前把 expire_of 指向的那封标过期（成功推送路径不经过 enqueueTodo）
    if (letter.expireOf) await expireOriginal(letter)
    await save()
    await archive(letter)
    armTimer(letter)
    // 回执是记录，不是请求：当场结清。否则它会占着这对角色的背压槽位（后面所有信都发不出去）、
    // 5 分钟后又超时转待办，给一封回执发催收卡——实盘探针已验证这条链会真的发生。
    if (SILENT_TYPES.has(letter.type)) {
      clearTimer(letter.id)
      letter.status = 'acked'
      letter.autoSettled = true
      letter.ackedAt = letter.ackedAt || new Date().toISOString()
      letter.deliveredAt = letter.deliveredAt || letter.ackedAt
      await save()
      await archive(letter)
    }
    await maybeGroup(letter)
    const routed = await routeOf(letter)
    if (routed) await appendLedger(letter.toCwd || letter.fromCwd, { at: new Date().toISOString(), mail_id: letter.id, side: 'to', note: 'route:group', groupId: routed.id }).catch(() => {})
    log('mail sent', letter.id, owner, '->', peer, letter.status)
    return { ok: true, mailId: letter.id, status: letter.status, cwd: letter.toCwd || letter.fromCwd || null, deadline: letter.deadline, deadlineIso: new Date(letter.deadline).toISOString(), push: letter.push, peerState: busy ? 'running' : letter.toSession ? 'idle' : 'unknown', ...(prior ? { prior } : {}), ...(released ? { released } : {}), ...(ackTooLong ? { warning: ackTooLong } : {}) }
  }

  /** 对方的「收到／处理中」回执。 */
  async function ack(request) {
    await load()
    if (request.mailId) clearReminderTimers(String(request.mailId).trim())
    const mailId = String(request.mailId || '').trim()
    const letter = find(mailId)
    if (!letter) return { ok: false, error: { message: 'unknown mail: ' + mailId, code: 'MAIL_NOT_FOUND' } }

    // ── 状态守卫 ──
    // 没有守卫时：expired 的信能被 ack 复活（把撤销变成「已处理」），
    // done 的信能被重复 ack 覆盖回执内容。两条都是账本污染。
    if (letter.status === 'expired') {
      return {
        ok: false,
        error: {
          message: '这封信已经被撤销（expired），撤销是终态，不能再 ack。信 ' + mailId,
          code: 'MAIL_EXPIRED',
        },
      }
    }
    if (letter.status === 'done' && request.force !== true) {
      // 幂等：已经是 done 就原样返回，不覆盖 receipt / ackedAt
      return { ok: true, mailId, status: 'done', cwd: letter.toCwd || letter.fromCwd || null, closed: true, already: true }
    }

    const close = request.close === true
    letter.ackedAt = letter.ackedAt || new Date().toISOString()
    letter.status = close ? 'done' : 'acked'
    // 已有回执就别覆盖，除非显式 force
    if (!letter.receipt || request.force === true) {
      letter.receipt = String(request.receipt || (close ? '完成' : '处理中')).slice(0, 200)
    }
    clearTimer(mailId)
    clearHoldTimer(mailId)
    clearStaleTimer(mailId)
    // 回执到了：通道里针对这封信的待投条目作废，别再补催收
    await retireItems(mailId)
    await save()
    await archive(letter)
    return { ok: true, mailId, status: letter.status, cwd: letter.toCwd || letter.fromCwd || null, closed: close }
  }

  async function list(request) {
    await load()
    const owner = String(request.owner || '').trim()
    const peer = request.peer ? String(request.peer).trim() : undefined
    const now = Date.now()
    const rows = letters
      .filter((letter) => (!owner || letter.from === owner || letter.to === owner) && (!peer || letter.from === peer || letter.to === peer))
      .slice(-200)
      .map((letter) => ({
        mailId: letter.id,
        type: letter.type,
        from: letter.from,
        to: letter.to,
        status: letter.status,
        pushed: letter.push ? letter.push.queued === true : false,
        delivered: Boolean(letter.deliveredAt),
        read: Boolean(letter.readAt),
        acked: Boolean(letter.ackedAt),
        // 三段语义的顺序要跟「证据强度」走，不是跟字段有无走。
        //
        // deliveredAt 由 noteStep 在「信进了对方某一轮」时写，**同时**也会写 readAt
        // （readSource='in-turn'）——那是「送进去了」，不是「对方读了」。
        // 只有 readSource==='inbox-pull'（对方主动调 mail_inbox 查未读）才算真读过；
        // readSource==='read-tool'（对方用 mail_read 打开正文）是最强信号，压过两者。
        //
        // 旧顺序 deliveredAt 排在 readAt 前面，导致 read-unanswered 永远不可达：
        // 只要进过一轮就被判成 delivered-unread，「读过没回」和「没读过」分不开。
        readState: letter.ackedAt
          ? 'acknowledged'
          : letter.openedAt
            ? 'opened-unanswered'
            : letter.readAt && letter.readSource === 'inbox-pull'
              ? 'read-unanswered'
            : letter.deliveredAt
              ? 'delivered-unread'
              : 'sent',
        // readSource 要露出来：in-turn（进过上下文）与 inbox-pull（主动来查）
        // 是两种强度不同的已读证据，排障时必须能看到是哪种。
        readSource: letter.readSource || null,
        // evidence：这封信带了几处可 diff 的原文位置（使用方提出）。
        // 只报计数不报内容——想看的自己开信封。
        // evidenceMissing：R-* 类实质答复却没带任何证据，如实记录，不做价值判断。
        evidenceCount: Array.isArray(letter.evidence) ? letter.evidence.length : 0,
        evidenceMissing:
          /^R-/i.test(String(letter.type || '')) && !(Array.isArray(letter.evidence) && letter.evidence.length > 0),
        // 与 status() 同一套警示：这封信从没被推送过。
        // list() 是发信方查「我发出去的信现在怎样」的主入口，所以这里更要有。
        silentlyFiled: letter.push && letter.push.queued === false,
        silentReason: letter.push && letter.push.queued === false ? letter.push.reason || null : null,
        bodyChars: typeof letter.body === 'string' ? letter.body.length : 0,
        deadline: letter.deadline,
        overdue: letter.status !== 'acked' && letter.status !== 'done' && letter.status !== 'blocked' && letter.deadline < now,
        reminders: letter.reminders || 0,
      }))
    return { ok: true, owner: owner || null, peer: peer || null, count: rows.length, rows }
  }

  /**
   * 未读清单（只读，拉取式）：门控之后由 agent 自己来问「我有什么没处理」。
   * 不加急的普通信不会推，但如果它一直没人拉，定时器照样把它打成待办。
   */
  async function inbox(request) {
    await load()
    const sessionId = String(request.sessionId || request.senderSessionId || '').trim() || null
    const now = Date.now()

    // 拉取本身就是一次「读」：对方主动查看了这封信。
    // 这是比「信进了某一轮」更强的证据——后者只能说明索引到了他上下文里，
    // 前者说明他真的在找、真的看到了这条记录。所以在这里补 readAt。
    // 只认「本人来拉」：请求里同时给了 senderSessionId 时，必须是同一个会话。
    // 否则任何 agent 传对端的 id 就能替它签收「已读」，把三段语义污染成假信号。
    const puller = String(request.senderSessionId || '').trim()
    const selfPull = Boolean(sessionId) && (!puller || puller === sessionId)
    if (selfPull) {
      let marked = false
      for (const letter of letters) {
        if (letter.toSession !== sessionId) continue
        // ⚠️ 不能因为「已有 readAt」就跳过：noteStep 写 deliveredAt 时会顺手写
        // readAt 且 readSource='in-turn'——那只说明信进过上下文，不说明人读过。
        // 本人主动来拉是更强的证据，应当**升级**它（in-turn → inbox-pull）。
        // 旧代码 `if (letter.readAt) continue` 让这类信永远停在 delivered-unread，
        // 于是「读过没表态」这个状态实际不可达（实验室指出）。
        if (letter.readAt && letter.readSource === 'inbox-pull') continue
        // blocked 不补 readAt：待办意味着「还没被处理」，不是「读过了」。
        if (!['pending', 'pushed', 'delivered'].includes(letter.status)) continue
        if (!letter.readAt) letter.readAt = new Date().toISOString()
        letter.readSource = 'inbox-pull'
        marked = true
      }
      if (marked) {
        // inbox-pull = 真读过（对方主动来查）→ 收件提醒链停
        for (const letter of letters) {
          if (letter.toSession === sessionId && letter.readSource === 'inbox-pull') clearReminderTimers(letter.id)
        }
        await save()
        // 不在这里 archive：拉取是读信号，不改变五件套目录归属，
        // 免得一次拉取把所有信的索引都重写一遍。
      }
    }
    const rows = letters
      .filter((letter) => {
        if (sessionId && letter.toSession !== sessionId) return false
        // 只列真正待处理的：历史未知状态（running 等）不算未读，免得一拉一屏陈年旧账
        return LIVE_STATUS.has(letter.status) || letter.status === 'blocked'
      })
      .sort((a, b) => (b.urgent ? 1 : 0) - (a.urgent ? 1 : 0) || (Date.parse(a.sentAt) || 0) - (Date.parse(b.sentAt) || 0))
      .map((letter) => {
        const sentMs = Date.parse(letter.sentAt) || now
        const ageMinutes = Math.max(0, Math.round((now - sentMs) / 60000))
        // 优先级：让 agent 一眼知道先看哪封，不用自己算时间差
        //   urgent  加急（发信方标了加急，或撤销信）
        //   stale   放了两小时以上还没动
        //   read    已经读过但没表态（对他而言是「我问过了」）
        //   normal  其它
        const priority = letter.urgent === true
          ? 'urgent'
          : ageMinutes >= 120
            ? 'stale'
            : letter.readAt
              ? 'read'
              : 'normal'
        return {
          mailId: letter.id,
          from: letter.from,
          to: letter.to,
          type: letter.type,
          status: letter.status,
          urgent: letter.urgent === true,
          priority,
          dir: sideDir(letter, 'to'),
          side: sideCode(letter, 'to'),
          sentAt: letter.sentAt,
          sentAtLocal: stampAbs(sentMs),
          ageMinutes,
          delivered: Boolean(letter.deliveredAt),
          read: Boolean(letter.readAt),
          opened: Boolean(letter.openedAt),
          group: derivedGroup(letter),
        }
      })
    // 派生分组（阶段 5）：按组小节输出，组内维持 urgent→时间排序。
    // 组序固定（待处理最前），空组不输出——agent 一眼看出每封信需要自己做什么。
    const GROUP_ORDER = ['待处理', '等人类', '仅告知', '已自动结案', '已处理', '已作废']
    const groupedLines = GROUP_ORDER.map((group) => {
      const inGroup = rows.filter((row) => row.group === group)
      if (inGroup.length === 0) return null
      const header = '── ' + group + '（' + inGroup.length + ' 封）──'
      const body = inGroup.map((row, index) =>
        (index + 1) + '. ' +
          (row.priority === 'urgent' ? '🔴 ' : row.priority === 'stale' ? '🟠 ' : row.priority === 'read' ? '⚪ ' : '') +
          row.mailId + ' · ' + row.type +
          ' · 发信方 ' + row.from +
          ' · ' + row.dir +
          ' · 发出于 ' + row.sentAtLocal +
          (row.priority === 'urgent' ? ' · 加急，先看' : '') +
          (row.priority === 'stale' ? ' · 已放 ' + Math.floor(row.ageMinutes / 60) + ' 小时' : '') +
          (group === '仅告知' ? ' · 仅告知，读完自动结案' : ''),
      ).join('\n')
      return header + '\n' + body
    }).filter(Boolean)
    const lines = groupedLines.length > 0 ? groupedLines : ['（无待处理信件）']
    return {
      ok: true,
      sessionId,
      at: new Date().toISOString(),
      clock: stampNow(),
      count: rows.length,
      unread: rows.filter((row) => !row.delivered).length,
      rows,
      lines,
    }
  }

  /* 横幅没有走 agent/pre-step 注入：UserMessage 必须带 id/content/source，
     造一条就会在对话记录里显示成“人类说的话”，比不提示更糟。拉取口只有 mail_inbox。 */

  /**
   * 读正文：唯一会把一封信记成「已打开」的口（openedAt）。
   *
   * 为什么必须有这个工具：信封 .md 落在磁盘上，agent 直接 read 文件时插件观测不到——
   * 「打开正文」过去只能靠对方自觉 ack 才能间接推断。mail_read 把读正文变成工具调用，
   * openedAt 从此是机械信号：后续的提醒升级、expects=none 自动结案、收件箱派生分组
   * 全部踩在这个字段上，不能再依赖 LLM 自觉。
   *
   * 记账规则（与 inbox 的 selfPull 同源）：
   *   - 只有**收信方本人**（reader === letter.toSession）读才记 openedAt；
   *     发信方复查自己的信、或第三者旁观，都拿得到正文但不留痕。
   *   - opened 蕴含 read：readAt 缺失时补上，readSource='read-tool'（最强信号，
   *     inbox-pull / in-turn 不得覆盖它）。
   *   - openedAt 只增不改：重复读返回同一时间戳，不刷新。
   */
  async function read(request) {
    await load()
    const mailId = String(request.mailId || '').trim()
    if (!mailId) return { ok: false, error: { message: 'mail_read needs mailId', code: 'MAIL_INVALID' } }
    const letter = find(mailId)
    if (!letter) return { ok: false, error: { message: 'unknown mail: ' + mailId, code: 'MAIL_NOT_FOUND' } }
    const reader = String(request.senderSessionId || '').trim()
    const isRecipient = Boolean(reader) && reader === letter.toSession
    if (isRecipient && !letter.openedAt) {
      letter.openedAt = new Date().toISOString()
      letter.openedBy = reader
      if (!letter.readAt || letter.readSource !== 'read-tool') {
        letter.readAt = letter.openedAt
        letter.readSource = 'read-tool'
      }
      // ── expects=none 自动结案 ──
      // 仅告知信打开正文即结案（autoSettled），背压名额当场释放：
      // in-flight 判定只认 LIVE_STATUS（pending/pushed/delivered），acked 不在内。
      // 以前这类信只能靠对方自觉 ack，不 ack 就一直占 PAIR_OUTSTANDING 名额，
      // 同一对会话之间什么都发不出去（实盘 M-…-0044 卡死过的模式）。
      // 与 S-ACK（SILENT_TYPES，发出即结清）语义正交：那是回执信，这是告知信。
      if (letter.expects === 'none' && !letter.ackedAt && letter.status !== 'expired' && letter.status !== 'acked' && letter.status !== 'done') {
        letter.status = 'acked'
        letter.autoSettled = true
        letter.ackedAt = letter.openedAt
        clearTimer(letter.id)
      }
      // 读正文 = 「真读过」→ 收件提醒链立即停
      clearReminderTimers(letter.id)
      await save()
      // 账本留痕：opened 是提醒升级与自动结案的判据，留一行方便事后核对。
      const cwd = letter.toCwd || letter.fromCwd
      if (cwd) {
        await appendLedger(cwd, {
          at: letter.openedAt,
          mail_id: letter.id,
          side: 'to',
          dir: sideDir(letter, 'to'),
          code: sideCode(letter, 'to'),
          status: letter.status,
          note: letter.autoSettled === true ? 'opened+autoclosed' : 'opened',
          by: reader,
        }).catch(() => {})
      }
      // 自动结案后两侧目录状态变化，重写信封与索引（与 ack 的落盘路径一致）。
      if (letter.autoSettled === true) await archive(letter)
    }
    const evidence = Array.isArray(letter.evidence) ? letter.evidence : []
    // token 消耗记录：正文经 mail_read 进对方上下文（一次）
    if (isRecipient && !letter.readTokens) {
      letter.readChars = String(letter.body || '').length
      letter.readTokens = estimateTokens(letter.body)
      await save().catch(() => {})
    }
    return {
      ok: true,
      mailId: letter.id,
      type: letter.type,
      from: letter.from,
      to: letter.to,
      sentAt: letter.sentAt,
      status: letter.status,
      urgent: letter.urgent === true,
      body: String(letter.body || ''),
      evidence,
      openedAt: letter.openedAt || null,
      opened: Boolean(letter.openedAt),
      readState: letter.ackedAt
        ? 'acknowledged'
        : letter.openedAt
          ? 'opened-unanswered'
          : letter.readAt && letter.readSource === 'inbox-pull'
            ? 'read-unanswered'
            : letter.deliveredAt
              ? 'delivered-unread'
              : 'sent',
      // 提醒收信方：正文读完还要表态，否则提醒链不会停——除非发信方声明了仅告知。
      hint: isRecipient && letter.expects === 'none'
        ? '仅告知信（expects=none）：打开即自动结案，无需 ack，背压名额已释放。'
        : isRecipient && !letter.ackedAt && letter.status !== 'expired'
          ? '正文已读完。若需要处理：完成后回信（带 〔信箱·' + letter.id + '〕）或调 mail_ack；若这封信只是告知，也请 ack 一次以免占住在途名额。'
          : null,
    }
  }

  /**
   * pre-step 横幅：只在真有未读且这是本回合第一步时出现一行。
   * 由 index.js 以 `source: {kind:'runtime-context'}` 注入系统上下文，不伪装成人类发言、不唤醒。
   */
  /** 把毫秒差说成人能读的积压时长。超过一天就只说到天，别给秒。 */
  function describeAge(ms) {
    const mins = Math.max(0, Math.round(ms / 60000))
    if (mins < 1) return '不到 1 分钟'
    if (mins < 60) return mins + ' 分钟'
    const hours = Math.floor(mins / 60)
    const restMins = mins % 60
    if (hours < 24) return restMins > 0 ? hours + ' 小时 ' + restMins + ' 分钟' : hours + ' 小时'
    return Math.floor(hours / 24) + ' 天'
  }

  async function stepBanner(agent) {
    if (!agent || !agent.id) return null
    await load()
    // 未读判据必须和 mail_inbox 用同一套，否则两处对「未读」的定义会漂移
    // （实验室指出：这里用取反 `!['acked','done','expired']`，
    //  inbox 用 LIVE_STATUS ∪ {blocked}。前者会把 running 这类未知状态也算成未读，
    //  后者不会 —— 同一封信在两个入口显示不同的数量）。
    const mine = letters.filter(
      (letter) => letter.toSession === agent.id && (LIVE_STATUS.has(letter.status) || letter.status === 'blocked'),
    )

    // 发信方视角：我发出去的信里，有没有「从来没被推送过」的。
    //
    // 为什么需要这一条（使用方 lead 提问）：`send()` 当时会返回 warning，
    // 但如果发信方当时没看、直接过去了，之后**没有任何地方会再提醒他**——
    // stepBanner 在这里之前只看 toSession，等于完全不管发信方。
    // 结果就是使用方踩过的那个失败：「发了、对方永远收不到、双方都不报错」。
    //
    // 只统计「还没结案」的：已 acked/done 的静默信是正常回执，不需要再提。
    // 只统计最近 24 小时的：更早的是历史噪音，反复提示没意义。
    // ⚠️ 关键：S-ACK 本来就该静默（回执是记录不是请求），不能把它算进来 ——
    // 否则每一封回执都会触发这条提醒，噪音比问题本身更烦。
    //
    // 真正该提醒的是「不该静默却静默了」：正文写了实质内容、但类型让它不会被推送。
    // 判据三条同时成立：
    //   1. 是我发出的，且不是 S-ACK（S-ACK 静默是设计）
    //   2. 从没被推送过（push.queued === false）
    //   3. 还没结案（已 acked/done 的说明对方已经处理了）
    const silentOut = letters.filter((letter) => {
      if (letter.fromSession !== agent.id) return false
      if (String(letter.type || '').toUpperCase() === 'S-ACK') return false
      if (letter.push && letter.push.queued !== false) return false
      if (letter.status === 'acked' || letter.status === 'done' || letter.status === 'expired') return false
      const sentMs = Date.parse(letter.sentAt)
      return Number.isFinite(sentMs) && Date.now() - sentMs < 24 * 3600 * 1000
    })

    // 另一类：**类型是 S-ACK 但正文很长**——那说明发信方把该读的内容塞进了回执。
    // 这类信会被当场结清（status=acked），所以上面那个 filter 抓不到它。
    // 单独统计，因为它是使用方踩过的那个真实失败。
    const longAcks = letters.filter((letter) => {
      if (letter.fromSession !== agent.id) return false
      if (String(letter.type || '').toUpperCase() !== 'S-ACK') return false
      if (typeof letter.body !== 'string' || letter.body.length <= 500) return false
      const sentMs = Date.parse(letter.sentAt)
      return Number.isFinite(sentMs) && Date.now() - sentMs < 24 * 3600 * 1000
    })

    if (mine.length === 0) {
      // 没有未读但有「发出去没人读的」：仍要给一行，否则这个失败永远不浮现。
      // 注意 total 要把 silientOut 与 longAcks 都算上 —— 只判 silentOut 会让
      // 「只有超长 S-ACK」这种情况永远不提示（我第一版就是这个错）。
      const total = silentOut.length + longAcks.length
      if (total === 0) return null
      const parts = []
      if (silentOut.length > 0) parts.push(silentOut.length + ' 封从未被推送')
      if (longAcks.length > 0) parts.push(longAcks.length + ' 封 S-ACK 正文超过 500 字（收信方大概率没读到）')
      return (
        '〔信箱·发信检查〕' + stampAbs(Date.now()) + '｜发信方 ' + (await selfIdentity(agent)) + '：' + parts.join('；') +
        '。要让收信方读到，请改用 R-* 或 S-PROGRESS；mail_list 可查详情。'
      )
    }

    const now = Date.now()
    const ages = mine.map((letter) => {
      const sentMs = Date.parse(letter.sentAt)
      return Number.isFinite(sentMs) ? now - sentMs : 0
    })
    const oldestAge = Math.max(...ages)
    const newestAge = Math.min(...ages)
    const stamps = mine.map((letter) => Date.parse(letter.sentAt) || now)
    const oldest = Math.min(...stamps)

    // 形状说明：这条横幅是每回合第一步注入的**唯一**一次汇总，
    // 目的是让模型拿到「一个时间切片」，而不是来一封收一条零散提醒。
    // 所以必须同时给：此刻几点、几封没动、最早那封压了多久。
    //   绝对时刻 → 可核对的锚点（相对时间在投递延迟时会说谎，所以两个都给）
    //   积压时长 → 模型判断「这是刚来的还是要处理的积压」的依据
    // 积压跨度（最早 vs 最新）能区分两种完全不同的局面：
    //   「一封压了很久 + 几封刚来」和「全是同一批刚来」该有不同处理优先级。
    const span =
      mine.length > 1 && oldestAge - newestAge >= 30 * 60 * 1000
        ? '（最早 ' + describeAge(oldestAge) + '，最新 ' + describeAge(newestAge) + '，跨度 ' + describeAge(oldestAge - newestAge) + '）'
        : '（已积压 ' + describeAge(oldestAge) + '）'

    const urgent = mine.filter((letter) => letter.urgent === true)
    const rest = mine.length - urgent.length

    // 加急单独提到最前面：这一行是每回合第一步注入的，agent 必须一眼看到「有急事」。
    // 不提出来就得自己去 mail_inbox 里翻，而大多数回合 agent 不会主动去翻。
    if (urgent.length > 0) {
      const top = urgent
        .slice(0, 2)
        .map((letter) => letter.id.slice(-4) + ' 发信方 ' + letter.from)
        .join('、')
      return (
        '〔信箱〕' + stampAbs(now) + '｜收信方 ' + (await selfIdentity(agent)) + '：🔴 有 ' + urgent.length + ' 封装加急：' + top +
        (urgent.length > 2 ? ' 等' : '') +
        (rest > 0 ? '（另有 ' + rest + ' 封普通）' : '') +
        '。先调 mail_inbox 查看清单。' +
        (silentOut.length + longAcks.length > 0
          ? '（另：发信方有 ' + (silentOut.length + longAcks.length) + ' 封大概率未被收信方读到，mail_list 可查）'
          : '')
      )
    }

    // 末尾那句「别挂循环」是有意放的：这条横幅是 agent 每回合唯一必看的信箱文本，
    // 而「为等待挂循环 → 会话显示 running → 来信全被 defer 成待办」这个坑，
    // 只有在他还没挂上去之前提醒才有用（事后读文档已经晚了）。
    // 用最短形式表达，因为每回合注入都会打断 KV cache，字数有实际代价。
    return (
      '〔信箱·开工检查〕' + stampAbs(now) + '｜收信方 ' + (await selfIdentity(agent)) + '：' + mine.length + ' 封未读未处理' + span + '。' +
      '最早一封 ' + stampAbs(oldest) + ' 发出。' +
      '先调 mail_inbox 查看清单（不会自动唤醒）。' +
      '不要为等待挂 sleep 循环：会话会显示 running，来信会被压成待办。' +
      (silentOut.length + longAcks.length > 0
        ? '（另：发信方有 ' + (silentOut.length + longAcks.length) + ' 封大概率未被收信方读到，mail_list 可查）'
        : '')
    )
  }

  /** `agent/pre-step` 观测：回执标记进了对方这一轮 → 对方知道了。 */
  async function noteStep(agent, messages) {
    const ids = mailIdsInMessages(messages)
    if (ids.length === 0) return
    await load()
    let changed = false
    const touched = []
    for (const id of ids) {
      const letter = find(id)
      // firstDeliveredAt = 「这封信第一次送达」的审计事实，只增不改。
      // 为什么不用 deliveredAt 当闸门：deliveredAt 会被合法清空两次——
      //   mail.js 投出形态 A 催收卡后（等新卡被消费）、promoteHeld 重开待办时。
      // 清空之后闸门就失效，deadline 会被重新算一次，超时窗口又能被重开
      // （实验室按 armStaleWatch → 催收卡 这条真实链路复现过）。
      // 审计字段只增不改：被清空比缺失更难查，因为它看起来像从来没有过。
      if (!letter || letter.firstDeliveredAt) continue
      // 终态守卫：已 acked / done / expired / blocked 的信，回执标记再次进到某一轮上下文里
      // （典型是信使卡片二次投递）不该被当成「首次送达」。
      // 实测脏数据：M-0020 已 done 后 deliveredAt 又被补写，差了 138 秒，还多一条伪造 ledger。
      //
      // blocked 必须算终态：block() 与 armTimer() 都把它当终态（block 自己就拒绝对终态动手），
      // 只有这里漏了。后果是**待办信被投卡后凭空收到「送达」证据**——
      // 实验室实测 M-0034：13:19 超时转 blocked，13:26 持有卡投进上下文，
      // noteStep 把 deliveredAt/readAt 写成 13:26、readSource='in-turn'，
      // 一封从没进过任何一轮的待办信，账本上却多了一条送达记录。
      // blocked 的例外：它已被合并进聚合卡并投出（pushedAt 有值、deliveredAt 空、
      // 且不在待办暂停态）——这时它是一张**真投出去的卡**，noteStep 必须认。
      // 判定用「pushedAt 有值 && !paused」：block() 会置 paused=true，
      // deliverItem 合并兄弟时清 paused 并写 pushedAt，两者互斥。
      const blockedButDelivered = letter.status === 'blocked' && letter.pushedAt && !letter.paused
      if (
        letter.status === 'acked' ||
        letter.status === 'done' ||
        letter.status === 'expired' ||
        (letter.status === 'blocked' && !blockedButDelivered)
      ) {
        continue
      }
      if (agent && letter.toSession && agent.id !== letter.toSession) continue

      // ── 送达 ≠ 已读 ≠ 已回（对齐真实邮箱的三段语义）──
      //
      // 旧实现把「信进了对方某一轮」直接当成 ack，于是：
      //   · 投递       → 立刻 acked
      //   · 对方压根没回 → 发信方看到 acked/done，误以为事情有进展
      // 这就是「机器给了回执，不代表它读了，更不代表它表态了」。
      //
      // 现在分三步：
      //   1) deliveredAt  信落到对方上下文（这里）
      //   2) readAt       对方**真的读了正文**（envelope 被打开，或显式 mail_ack）
      //   3) ackedAt      对方**明确表态**（mail_ack）
      // 只有第 3 步才 = acked 状态。第 1 步只把状态推到 delivered。

      if (!letter.deliveredAt) letter.deliveredAt = new Date().toISOString()
      if (!letter.firstDeliveredAt) letter.firstDeliveredAt = letter.deliveredAt
      if (letter.status === 'pushed' || letter.status === 'pending') letter.status = 'delivered'

      // 进了对方一轮，算「已读」：这是插件能观测到的最强证据（信确实在他的上下文里）。
      // 但**不再**自动升级成 acked —— 那要对方自己表态。
      if (!letter.readAt) {
        letter.readAt = letter.deliveredAt
        letter.readSource = 'in-turn'
      } else if (!letter.readSource) {
        // 老信可能只有 readAt 没有来源，补一个
        letter.readSource = 'in-turn'
      }

      // 只重置回执窗口，等对方真的 ack；不再自动结案。
      // （原来这里 if/else 两个分支体完全相同，是死分支，合并。）
      // deliveredAt 可能是非法值（老数据/手改过）：Date.parse 给 NaN 会让 deadline=NaN，
      // 而 armTimer 里 Math.max(1000, NaN) 仍是 NaN，setTimeout 当 0 处理 → 立刻 block。
      // deadline 只在**还没有合法值**时才计算。已经算过的窗口不再推迟——
      // 否则每投一张催收卡就把截止时间往后挪一次，等于无限续期。
      if (!Number.isFinite(letter.deadline)) {
        const deliveredMs = Date.parse(letter.deliveredAt)
        const base = Number.isFinite(deliveredMs) ? deliveredMs : Date.now()
        letter.deadline = base + (Number(letter.windowMs) || ackTimeoutMs)
      }
      armTimer(letter)
      // 送达确认 → 启动收件提醒节奏（阶段 4）：reminderInterval / escalate 两次 steer 提醒。
      // armReminderTimers 自己会跳过已读/终态；in-turn readAt 不算「真读过」。
      armReminderTimers(letter)
      touched.push(letter)
      changed = true
    }
    if (changed) {
      await save()
      // 送达也是一步，要写进 _index/_ledger，否则路径会跳过 R（处理中）
      for (const letter of touched) await archive(letter)
      // 上一张卡被消费了 → 通道的「在途 ≤ 1」闸门打开，可以递下一条
      scheduleDrain(0)
    }
  }

  /**
   * 会话状态边（v0.2）：
   *   running → 目标在任务中：不投卡，起持有计时器；超过 busyHoldMs 就转待办
   *   idle    → 目标空闲：先把持有队列重新排队（先报数），再逐封递
   */
  async function noteStatus(agent, status) {
    if (!agent) return
    await load()
    const mine = letters.filter((letter) => letter.toSession === agent.id && !['acked', 'done', 'blocked'].includes(letter.status))
    if (status === 'idle') {
      for (const letter of mine) {
        clearHoldTimer(letter.id)
        letter.busySince = null
        // 抑制在途的 holdfire 回调：定时器可能已触发、targetBusy().then 还在路上，
        // 此时目标已转 idle——再 block 就把刚 promote 的信打回待办/造成单卡
        // （实测「聚合卡 → blocked」「逐封 2 张」并发竞态）。
        blockSuppressedIds.add(letter.id)
        if (!letter.deliveredAt) await writeSentinelNote(letter, 'idle', {})
      }
      const promoted = await promoteHeld(agent.id)
      await save()
      if (promoted === 0) scheduleDrain(0)
    } else if (status === 'running' || status === 'busy') {
      for (const letter of mine) {
        if (letter.deliveredAt) continue
        blockSuppressedIds.delete(letter.id)
        if (!letter.busySince) letter.busySince = new Date().toISOString()
        armHoldTimer(letter)
        await writeSentinelNote(letter, 'wait-idle', { busySince: letter.busySince })
      }
      await save()
    }
  }

  /** 冷启动兜底：只扫一次，把跨进程期间过期的信补进待办，并恢复通道。 */
  /**
   * 补齐 `_index.json` 里缺失的 `status` 字段。
   *
   * 为什么需要：0.3.2 之前写出的索引条目只有 type/from/to/sides。
   * 外面按 `e.status !== 'done'` 筛未结案会得到**全集**
   * （`undefined !== 'done'` 为真），而全集和「真的有很多未结」长得一模一样。
   * 使用方 lead 实测：298 条里 295 条无 status，`!=done` 筛出 297 条。
   *
   * **为什么放在冷启动而不是做成外部脚本**：
   * `updateIndex` 是「读文件 → 改 → 原子写回」，没有跨进程锁。
   * 外部脚本在插件正在写的时候跑，会互相覆盖（使用方也提醒了这一点）。
   * 放在这里走的是插件自己的 `serialize` 写入队列，天然不会和自己的写冲突。
   *
   * 幂等：已有 status 的条目不动，所以每次启动跑一遍也不会改坏什么。
   */
  async function backfillIndexStatus() {
    let filled = 0
    for (const cwd of [...boxes.keys()]) {
      const state = boxOf(cwd)
      const file = join(state.box.dir, '_index.json')
      let index
      try {
        index = JSON.parse(await readFile(file, 'utf8'))
      } catch {
        continue
      }
      if (!index || typeof index !== 'object') continue
      let dirty = false
      for (const [mailId, entry] of Object.entries(index)) {
        if (!entry || typeof entry !== 'object') continue
        if (entry.status !== undefined) continue
        const letter = find(mailId)
        if (letter) {
          // 正常路径：信件本体还在，直接照抄状态
          entry.status = letter.status
          dirty = true
          filled += 1
          continue
        }
        // 孤儿索引：信件本体已经不在了（历史残留、或重建过账本）。
        // 这类条目**永远补不到 letter.status**，但留着 undefined 会继续污染
        // `!==` 类筛选。所以按 sides 里已经记下的字母反推。
        //
        // ⚠️ 必须支持「只有一侧」的情况：实测使用方 96 条孤儿里 82 条是
        // `R/?`——只有 from 侧有记录、to 侧空。如果要求「两侧都满足」，
        // 这 82 条会全落进 unknown，而它们其实是可以判的。
        //
        // 判据按「现有证据能推到哪一步」：
        //   任一已记录侧是 E          → expired
        //   所有已记录侧都是 D        → done
        //   已记录侧里有 B            → blocked（待办，不是终态）
        //   已记录侧里有 R/P/A        → 按字母映射回状态
        //   一条都没记录              → 跳过（无从判断）
        const sideCodes = ['from', 'to']
          .map((side) => (entry.sides && entry.sides[side] && entry.sides[side].code) || '')
          .filter(Boolean)
        if (sideCodes.length === 0) continue
        const CODE_TO_STATUS = { A: 'pushed', P: 'pending', R: 'delivered', B: 'blocked', D: 'done', E: 'expired' }
        if (sideCodes.some((c) => c === 'E')) entry.status = 'expired'
        else if (sideCodes.every((c) => c === 'D')) entry.status = 'done'
        else {
          // 取「最靠前」的那个字母对应的状态（状态机里 B 比 R 晚、比 D 早）
          const rank = { P: 0, A: 1, R: 2, B: 3, D: 4, E: 5 }
          const latest = [...sideCodes].sort((a, b) => (rank[b] ?? -1) - (rank[a] ?? -1))[0]
          entry.status = CODE_TO_STATUS[latest] || 'unknown'
        }
        dirty = true
        filled += 1
      }
      if (dirty) {
        try {
          await serialize(() => writeJsonAtomicTo(file, index))
        } catch (error) {
          log('backfillIndexStatus write failed', cwd, (error && error.message) || String(error))
        }
      }
    }
    if (filled > 0) log('backfilled index status for', filled, 'entries')
    return filled
  }

  async function sweepAtStart() {
    await load()
    for (const cwd of [...boxes.keys()]) {
      await pruneTaskGroups(cwd, taskChannelIdleMs).catch(() => [])
      await courierOf(cwd)
    }
    // 索引补 status：放在冷启动，走 serialize 队列，不会和自己的写冲突
    const statusFilled = await backfillIndexStatus().catch(() => 0)
    let blocked = 0
    let repaired = 0
    for (const letter of letters) {
      if (letter.status === 'blocked' || letter.status === 'done' || letter.status === 'acked' || letter.status === 'expired') continue
      // 已读的信不再算超时 —— 与 armTimer 同一判据，冷启动路径也要对齐。
      // 否则重启会"补刀"：一封对方正在写回信的信，重启瞬间被转成待办。
      if (letter.readAt) {
        armTimer(letter)
        continue
      }
      // 外部虚拟角色：落盘即送达，不参与 ack 超时（同 armTimer 的理由）。
      // 判据只用 toSession，不看 pushedAt —— 老信可能没有 pushedAt（见 armTimer 注释）。
      if (isExternalId(letter.toSession)) {
        armTimer(letter)
        continue
      }
      if (Number.isFinite(letter.deadline) && letter.deadline < Date.now()) {
        // 与 armTimer 同一宽限：steered 未确认送达的信重启后同样先宽限一次再判超时
        if (letter.steeredAt && !letter.deliveredAt && !letter.steeredGrace) {
          letter.steeredGrace = true
          letter.deadline = Date.now() + (Number(letter.windowMs) || ackTimeoutMs)
          await save().catch(() => {})
          armTimer(letter)
          continue
        }
        // block() 内部还会再判一次终态；这里只统计真正转过去的
        const before = letter.status
        void block(letter, 'ack-timeout (cold start)').catch((e) => log('cold-start block failed:', e && e.message))
        if (letter.status !== before) blocked += 1
      } else {
        armTimer(letter)
        // armTimer 可能刚把非法 deadline 修好。不落盘的话账本永远是脏的：
        // 每次重启都重算一遍（值还不一样），磁盘上一直留着 null。
        if (letter._deadlineRepaired) {
          letter._deadlineRepaired = false
          repaired += 1
        }
        if (letter.busySince) armHoldTimer(letter)
        // 提醒定时器与回执定时器一样是内存态：重启后按 deliveredAt 重算剩余时间，
        // reminders 计数在账本里（上限两次跨重启有效）。
        if (letter.deliveredAt && letter.status !== 'blocked' && letter.status !== 'done' && letter.status !== 'acked' && letter.status !== 'expired') {
          armReminderTimers(letter)
        }
      }
    }
    if (repaired > 0) await save()
    // 先清孤儿：队列里那些指向「已经不是 blocked」的信的条目。
    // 它们会一直挂着，一旦在途门控放行就会重复投递（实测 5 条 33 分钟没动，
    // 那只是运气 —— 外部角色豁免门控后立刻就会投出去）。
    let orphans = 0
    for (const state of couriers.values()) {
      let touched = false
      for (const item of state.items) {
        if (item.state !== "queued" && item.state !== "held") continue
        const letter = item.mailId ? find(item.mailId) : null
        if (letter && letter.status !== "blocked") {
          item.state = "done"
          item.retired = "orphan-not-blocked"
          touched = true
          orphans += 1
        } else if (!letter && item.mailId) {
          item.state = "done"
          item.retired = "orphan-letter-gone"
          touched = true
          orphans += 1
        }
      }
      if (touched) await saveCourier(state.cwd)
    }
    if (orphans > 0) log("courier orphan cleanup:", orphans)
    // 迁移：升级前就已是待办的信没有通道条目，补一条 held，否则它永远没人捡
    for (const letter of letters) {
      if (letter.status !== "blocked" || !letter.toSession || !letter._cwd) continue
      const state = await courierOf(letter._cwd)
      const present = state.items.some((item) => item.mailId === letter.id && (item.state === "queued" || item.state === "held"))
      if (present) continue
      await enqueue(letter._cwd, { mailId: letter.id, sessionId: letter.toSession, fromSession: letter.fromSession || null, form: "a", state: "held", reason: "migrated" })
    }
    // 冷启动：持有队列里的条目如果目标此刻并不忙，直接放行（不会再有 idle 边了）
    const heldSessions = new Set()
    for (const state of couriers.values()) {
      for (const item of state.items) if (item.state === "held") heldSessions.add(item.sessionId)
    }
    for (const sessionId of heldSessions) {
      if (!(await targetBusy(sessionId))) await promoteHeld(sessionId)
    }
    scheduleDrain(0)
    return { blocked, armed: letters.length, repaired, statusFilled }
  }

  /**
   * 发信方一眼看状态：把 _letters 的内部状态换算成五件套目录 + 字母路径，
   * 再带上「这两个会话是否在同一个群」的信息。不读正文。
   */
  async function status(request) {
    await load()
    const mailId = request.mailId ? String(request.mailId).trim() : undefined
    const owner = request.owner ? String(request.owner).trim() : undefined
    const now = Date.now()
    const picked = letters
      .filter((letter) => (!mailId || letter.id === mailId) && (!owner || letter.from === owner || letter.to === owner))
      .slice(-100)
    const rows = []
    for (const letter of picked) {
      const boxCwd = letter.toCwd || letter.fromCwd
      let entry
      if (boxCwd) {
        try {
          const index = JSON.parse(await readFile(join(boxOf(boxCwd).box.dir, '_index.json'), 'utf8'))
          entry = index[letter.id]
        } catch {
          entry = undefined
        }
      }
      const sides = {}
      for (const side of ['from', 'to']) {
        const indexed = entry && entry.sides ? entry.sides[side] : undefined
        sides[side] = indexed
          ? { sessionId: indexed.sessionId, dir: indexed.dir, code: indexed.code, path: indexed.path }
          : { sessionId: side === 'from' ? letter.fromSession : letter.toSession, dir: sideDir(letter, side), code: sideCode(letter, side), path: sideCode(letter, side) }
      }
      let group = null
      if (boxCwd && letter.fromSession && letter.toSession) {
        try {
          const data = await readGroup(boxCwd)
          const shared = sharedGroup(data.groups, letter.fromSession, letter.toSession)
          if (shared) group = { id: shared.id, members: shared.members.length, auto: shared.auto === true }
        } catch {
          group = null
        }
      }
      rows.push({
        mailId: letter.id,
        type: letter.type,
        from: letter.from,
        to: letter.to,
        status: letter.status,
        // 三段语义一眼看：
        //   delivered  已落到对方上下文，但对方**没有明确表态**
        //   read       同上（readAt 有值）
        //   acknowledged 对方真的 mail_ack 过
        // 判定顺序：acknowledged > delivered-unread > read-unanswered > sent
        // 与 status() 保持同一套顺序（两处漂移过，所以这里也写明理由）。
        // 「对方主动拉取」比「信进了他某一轮」是更强的已读证据：
        // 前者是他主动来查，后者只是上下文里出现过。
        // openedAt（mail_read 打开正文）最强，压过 inbox-pull。
        readState: letter.ackedAt
          ? 'acknowledged'
          : letter.openedAt
            ? 'opened-unanswered'
            : letter.readAt && letter.readSource === 'inbox-pull'
              ? 'read-unanswered'
              : letter.deliveredAt
                ? 'delivered-unread'
                : 'sent',
        // autoSettled：S-ACK 这类纯回执由插件当场结清，不是对方逐字表态
        autoSettled: letter.autoSettled === true,
        // expects：发信方声明的意图。旧信无此字段显示 null，读侧按 ack 处理。
        expects: letter.expects || null,
        evidenceCount: Array.isArray(letter.evidence) ? letter.evidence.length : 0,
        evidenceMissing:
          /^R-/i.test(String(letter.type || '')) && !(Array.isArray(letter.evidence) && letter.evidence.length > 0),
        // silentlyFiled：这封信**从来没有被推送过**，只是落盘归档了。
        // 会被静默的原因：类型在 SILENT_TYPES 里（S-ACK），或门控判定不需唤醒。
        // 用途：让发信方查一下就看得见——否则「发了、对方永远收不到、双方都不报错」，
        // 而且这个失败极难自证（收方主动翻信箱能翻到内容，反而掩盖了推送失败）。
        // 附带 hint：正文长度给出来，超过 500 字说明发信方把内容塞进了不该塞的类型。
        silentlyFiled: letter.push && letter.push.queued === false,
        silentReason: letter.push && letter.push.queued === false ? letter.push.reason || null : null,
        bodyChars: typeof letter.body === 'string' ? letter.body.length : 0,
        // token 消耗记录（估算）：正文 token + 已注入卡片/提醒 token
        tokensEst: Number(letter.tokensEst || 0),
        injectedTokens: Number(letter.injectedTokens || 0),
        readTokens: Number(letter.readTokens || 0),
        silentHint:
          letter.push && letter.push.queued === false
            ? (String(letter.type || '').toUpperCase() === 'S-ACK'
                ? 'S-ACK 是「记录」不是「请求」，永远不会被推送；正文写了 ' +
                  (typeof letter.body === 'string' ? letter.body.length : 0) +
                  ' 字，对方大概率没读到。要对方读，请用 R-* 或 S-PROGRESS。'
                : '此信未被推送（' + (letter.push.reason || 'unknown') + '），只落盘归档。')
            : null,
        readAt: letter.readAt || null,
        readSource: letter.readSource || null,
        openedAt: letter.openedAt || null,
        openedBy: letter.openedBy || null,
        // 投递分层与 steer 观测（阶段 4）
        tier: tierOf(letter),
        steeredAt: letter.steeredAt || null,
        steeredGrace: letter.steeredGrace === true,
        reminders: letter.reminders || 0,
        fromPath: sides.from.path,
        toPath: sides.to.path,
        fromDir: sides.from.dir,
        toDir: sides.to.dir,
        group,
        deadline: letter.deadline,
        overdue: letter.status !== 'acked' && letter.status !== 'done' && letter.status !== 'blocked' && letter.deadline < now,
        blockReason: letter.blockReason || null,
        paused: letter.paused === true,
        todoSince: letter.todoSince || null,
        noticeA: letter.noticeA || 0,
        noticeB: letter.noticeB || 0,
        queueSeq: letter.queueSeq || null,
        reopened: letter.reopened === true,
      })
    }
    const boxCwd = picked.length > 0 ? picked[picked.length - 1].toCwd || picked[picked.length - 1].fromCwd : undefined
    const queue = await queueSummary(boxCwd ? [boxCwd] : [...couriers.keys()])
    return { ok: true, count: rows.length, box: boxCwd ? workspaceBox(boxCwd).dir : null, queue, rows }
  }

  /** 通道一眼看：排了多少条、有没有暂停、最早一条等了多久。 */
  async function queueSummary(cwdList) {
    const list = cwdList && cwdList.length > 0 ? cwdList : [...couriers.keys()]
    let queued = 0
    let held = 0
    let paused = false
    let oldest = null
    for (const cwd of list) {
      const state = await courierOf(cwd)
      paused = paused || state.paused === true
      for (const item of state.items) {
        if (item.state !== 'queued' && item.state !== 'held') continue
        if (item.state === 'queued') queued += 1
        else held += 1
        if (!oldest || String(item.enqueuedAt) < oldest) oldest = item.enqueuedAt || null
      }
    }
    return { pending: queued + held, queued, held, paused, oldest, oldestMinutes: oldest ? Math.max(0, Math.round((Date.now() - (Date.parse(oldest) || Date.now())) / 60000)) : 0 }
  }

  /**
   * 暂停开关（v0.2 §8）：置位后通道只入队不投递，落盘，重启保持。
   * do = pause | resume | status；cwd 缺省用 fallbackCwd。
   */
  async function pause(request) {
    await load()
    const doWhat = String(request.do || 'status').toLowerCase()
    const cwd = (typeof request.cwd === 'string' && request.cwd) || fallbackCwd
    if (!cwd) return { ok: false, error: { message: 'no workspace given', code: 'NO_WORKSPACE' } }
    const state = await courierOf(cwd)
    if (doWhat === 'pause') {
      state.paused = true
      state.pausedAt = new Date().toISOString()
      await saveCourier(cwd)
    } else if (doWhat === 'resume') {
      state.paused = false
      state.pausedAt = null
      await saveCourier(cwd)
      scheduleDrain(0)
    } else if (doWhat !== 'status') {
      return { ok: false, error: { message: 'do must be pause | resume | status: ' + doWhat, code: 'BAD_PAUSE' } }
    }
    const summary = await queueSummary([cwd])
    return { ok: true, cwd, paused: state.paused === true, pausedAt: state.pausedAt || null, ...summary }
  }

  /**
   * 任务专用通道：建会话成功后自动给「创建者 ↔ 新会话」开一条带作用域的通道。
   * - scope='task'，不参与交集合并，只有普通群建立时才会把它提升；
   * - 默认 24 小时 TTL，或被闲置回收；
   * - 两个工作区各写一份，任一侧发信都能路由到。
   */
  async function createTaskChannel(request) {
    const owner = String(request.ownerSessionId || '').trim()
    const member = String(request.memberSessionId || '').trim()
    if (!owner || !member || owner === member) {
      return { ok: false, error: { message: 'owner and member must be two different sessions', code: 'BAD_MEMBERS' } }
    }
    const ttlMs = Math.max(60000, Number(request.ttlMs) || 86400000)
    const expiresAt = new Date(Date.now() + ttlMs).toISOString()
    const cwds = [...new Set([request.memberCwd, request.ownerCwd].filter(Boolean))]
    const channels = []
    for (const cwd of cwds) {
      let registered = true
      try {
        await readFile(boxOf(cwd).box.ledger, 'utf8')
      } catch {
        registered = false
      }
      if (!registered) continue
      const data = await readGroup(cwd)
      const existing = sharedGroup(data.groups, owner, member)
      if (existing) {
        if (isTaskChannel(existing) && !existing.expiresAt) {
          existing.expiresAt = expiresAt
          await writeGroup(cwd, data)
        }
        channels.push({ cwd, id: existing.id, existed: true })
        continue
      }
      const groupId = nextGroupId(data.groups) + Math.random().toString(36).slice(2, 3).toUpperCase()
      data.groups.push({
        id: groupId,
        name: '通道-' + groupId.slice(-4),
        members: [owner, member],
        createdAt: new Date().toISOString(),
        auto: true,
        scope: 'task',
        owner,
        createdFrom: 'session-create',
        expiresAt,
        mergedFrom: [],
      })
      await writeGroup(cwd, data)
      channels.push({ cwd, id: groupId, existed: false })
    }
    if (channels.length === 0) {
      return { ok: false, error: { message: 'no registered mailbox on either side; channel not created', code: 'NO_MAILBOX' } }
    }
    return { ok: true, expiresAt, channels }
  }

  /**
   * 回收任务通道：TTL 到期，或群内信件全部落定后静默超时。
   * 退休只删群记录，不动信件/信封/索引，并在 _ledger.json 留一笔。
   */
  async function pruneTaskGroups(cwd, idleMs) {
    if (!cwd) return []
    let data
    try {
      data = await readGroup(cwd)
    } catch {
      return []
    }
    const now = Date.now()
    const keep = []
    const retired = []
    for (const group of data.groups) {
      if (!isTaskChannel(group)) {
        keep.push(group)
        continue
      }
      let reason = null
      // 成员会话已归档 → 通道立刻退休，不等 TTL
      const memberArchived = (await Promise.all(group.members.map((member) => isArchived(member).catch(() => false)))).some(Boolean)
      if (memberArchived) reason = 'archived'
      if (!reason && group.expiresAt && (Date.parse(group.expiresAt) || 0) <= now) reason = 'ttl'
      if (!reason && idleMs > 0) {
        const pair = letters.filter(
          (letter) =>
            letter.fromSession && letter.toSession && group.members.includes(letter.fromSession) && group.members.includes(letter.toSession),
        )
        const settled = pair.length > 0 && pair.every((letter) => letter.status === 'done' || letter.status === 'blocked')
        const last = pair
          .map((letter) => Date.parse(letter.ackedAt || letter.deliveredAt || letter.pushedAt || letter.sentAt || '') || 0)
          .sort((left, right) => right - left)[0]
        if (settled && last && now - last > idleMs) reason = 'idle'
      }
      if (reason) {
        retired.push({ id: group.id, reason })
        continue
      }
      keep.push(group)
    }
    if (retired.length > 0) {
      data.groups = keep
      await writeGroup(cwd, data)
      for (const item of retired) {
        await appendLedger(cwd, { at: new Date().toISOString(), note: 'channel:retired', groupId: item.id, reason: item.reason }).catch(() => {})
      }
      log('task channels retired', retired.length, 'in', cwd)
    }
    return retired
  }

  /** 显式建群：用户自然语言要求、/拉群 命令、或脚本走队列，都走这里；支持 2..N 人并群。 */
  async function groupCreate(request) {
    const raw = Array.isArray(request.members) && request.members.length > 0 ? request.members : [request.memberA, request.memberB]
    const members = raw.map((item) => String(item || '').trim()).filter(Boolean)
    if (members.length < 2) return { ok: false, error: { message: 'at least two members are required', code: 'BAD_MEMBERS' } }
    let cwd = typeof request.cwd === 'string' && request.cwd ? request.cwd : undefined
    if (!cwd) {
      for (const member of members) {
        const resolved = await cwdOf(member).catch(() => undefined)
        if (resolved) {
          cwd = resolved
          break
        }
      }
    }
    cwd = cwd || fallbackCwd
    if (!cwd) return { ok: false, error: { message: 'no workspace for these members', code: 'NO_WORKSPACE' } }
    let registered = true
    try {
      await readFile(boxOf(cwd).box.ledger, 'utf8')
    } catch {
      registered = false
    }
    if (!registered) return { ok: false, error: { message: 'workspace has no mailbox (nobody registered)', code: 'NO_MAILBOX' } }

    const data = await readGroup(cwd)
    const shared = data.groups.find((group) => members.every((member) => group.members.includes(member)))
    if (shared && !isTaskChannel(shared)) return { ok: true, cwd, changed: false, merged: false, group: shared }
    if (shared && isTaskChannel(shared)) {
      // 这对会话原本只有任务专用通道 → 提升为普通群，避免同一对人挂两个群
      shared.scope = undefined
      shared.owner = undefined
      shared.expiresAt = undefined
      shared.createdFrom = undefined
      shared.promotedAt = new Date().toISOString()
      shared.auto = request.auto === true
      await writeGroup(cwd, data)
      log('task channel promoted (groupCreate)', shared.id, shared.members.join(','))
      return { ok: true, cwd, changed: true, merged: false, promoted: true, group: shared }
    }

    const union = new Set(members)
    const used = new Set()
    for (const group of data.groups) {
      // 任务专用通道不参与并群
      if (isTaskChannel(group)) continue
      if (group.members.some((member) => members.includes(member))) {
        used.add(group.id)
        for (const member of group.members) union.add(member)
      }
    }
    if (used.size > 0) data.groups = data.groups.filter((group) => !used.has(group.id))
    const groupId = nextGroupId(data.groups)
    const group = {
      id: groupId,
      name: '群-' + groupId.slice(-4),
      members: [...union],
      createdAt: new Date().toISOString(),
      auto: request.auto === true,
      mergedFrom: [...used],
    }
    data.groups.push(group)
    await writeGroup(cwd, data)
    return { ok: true, cwd, changed: true, merged: used.size > 0, group }
  }

  /** 列群：给发信方/使用者看路由表。 */
  async function groupList(request) {
    const explicit = typeof request.cwd === 'string' && request.cwd ? request.cwd : undefined
    const cwd = explicit || (request.sessionId ? await cwdOf(request.sessionId).catch(() => undefined) : undefined) || fallbackCwd
    if (!cwd) return { ok: false, error: { message: 'no workspace given', code: 'NO_WORKSPACE' } }
    const data = await readGroup(cwd)
    return { ok: true, cwd, count: data.groups.length, groups: data.groups }
  }

  /**
   * 状态暴露（人类 2026-12-09 提出）：把一个会话的信箱状态做成结构化数据，
   * 供外部网页 / 可视化工具做信息追踪。
   *
   * 全部是**只读派生**：从账本字段现算，不落盘、不改状态机。
   * 关心的指标：收了几封、已读几封、被提醒几次、以及每个事件的时间戳。
   *
   * 返回按会话分组的聚合 + 每封信的明细（含完整时间线），外加通道队列概况。
   */
  async function metrics(request = {}) {
    await load()
    const only = typeof request.sessionId === 'string' && request.sessionId.trim() ? request.sessionId.trim() : null
    const now = Date.now()
    // 平台分类：从好友表拿 sessionId→platform（供 token 消耗按平台汇总）
    let friendsTable = {}
    try { friendsTable = await friendsOf() } catch {}
    const platformBySession = new Map()
    for (const row of Object.values(friendsTable)) {
      if (!row || !row.sessionId) continue
      const p = row.platform || (String(row.sessionId).startsWith('external:') ? 'external' : platformName)
      platformBySession.set(row.sessionId, canonicalPlatform(p))
    }
    const platformOfSession = (sid) => platformBySession.get(sid) || (String(sid).startsWith('external:') ? 'external' : canonicalPlatform(platformName))
    const sessions = new Map()
    const ensure = (sid) => {
      if (!sid) return null
      if (only && sid !== only) return null
      let row = sessions.get(sid)
      if (!row) {
        row = {
          sessionId: sid,
          platform: platformOfSession(sid),
          received: 0,
          unread: 0,
          openedUnanswered: 0,
          acked: 0,
          expired: 0,
          blocked: 0,
          remindersTotal: 0,
          sent: 0,
          awaitingAck: 0,
          tokensReceived: 0,
          tokensSent: 0,
          tokensInjected: 0,
          tokensRead: 0,
          letters: [],
        }
        sessions.set(sid, row)
      }
      return row
    }

    for (const letter of letters) {
      const timeline = {
        sentAt: letter.sentAt || null,
        deliveredAt: letter.deliveredAt || null,
        readAt: letter.readAt || null,
        openedAt: letter.openedAt || null,
        ackedAt: letter.ackedAt || null,
        blockedAt: letter.blockedAt || null,
        steeredAt: letter.steeredAt || null,
        reminderLog: Array.isArray(letter.reminderLog) ? letter.reminderLog : [],
      }
      // 收信侧
      const to = ensure(letter.toSession)
      if (to) {
        to.received += 1
        // 分类顺序按「读没读」优先于「通道卡在哪」：一封被 block 但对方已打开正文，
        // 对外部追踪来说关键事实是「已读未回」，而不是「卡在待办」。
        if (letter.status === 'expired') to.expired += 1
        else if (letter.ackedAt) to.acked += 1
        else if (letter.openedAt) to.openedUnanswered += 1
        else if (letter.status === 'blocked') to.blocked += 1
        else if (!hasEngaged(letter)) to.unread += 1
        to.remindersTotal += Number(letter.reminders || 0)
        to.tokensReceived += Number(letter.tokensEst || 0)
        to.tokensInjected += Number(letter.injectedTokens || 0)
        to.tokensRead += Number(letter.readTokens || 0)
        to.letters.push({
          mailId: letter.id,
          direction: 'in',
          from: letter.from,
          fromSession: letter.fromSession || null,
          type: letter.type,
          tier: tierOf(letter),
          expects: letter.expects || null,
          status: letter.status,
          urgent: letter.urgent === true,
          reminders: Number(letter.reminders || 0),
          noticeA: Number(letter.noticeA || 0),
          noticeB: Number(letter.noticeB || 0),
          chars: Number(letter.chars || String(letter.body || '').length),
          tokensEst: Number(letter.tokensEst || 0),
          injectedTokens: Number(letter.injectedTokens || 0),
          readTokens: Number(letter.readTokens || 0),
          ageMinutes: Math.max(0, Math.round((now - (Date.parse(letter.sentAt) || now)) / 60000)),
          timeline,
        })
      }
      // 发信侧
      const from = ensure(letter.fromSession)
      if (from) {
        from.sent += 1
        from.tokensSent += Number(letter.tokensEst || 0)
        if (!letter.ackedAt && letter.status !== 'expired') from.awaitingAck += 1
        from.letters.push({
          mailId: letter.id,
          direction: 'out',
          to: letter.to,
          toSession: letter.toSession || null,
          type: letter.type,
          tier: tierOf(letter),
          expects: letter.expects || null,
          status: letter.status,
          urgent: letter.urgent === true,
          reminders: Number(letter.reminders || 0),
          ageMinutes: Math.max(0, Math.round((now - (Date.parse(letter.sentAt) || now)) / 60000)),
          timeline,
        })
      }
    }

    // 通道队列概况（每个工作区一份）
    const queues = []
    for (const [cwd, state] of couriers) {
      const items = Array.isArray(state.items) ? state.items : []
      queues.push({
        cwd,
        paused: state.paused === true,
        queued: items.filter((i) => i.state === 'queued').length,
        held: items.filter((i) => i.state === 'held').length,
        digests: state.digests ? Object.keys(state.digests).length : 0,
      })
    }

    const rows = [...sessions.values()].map((row) => ({
      ...row,
      letters: row.letters.sort((a, b) => (Date.parse(b.timeline.sentAt) || 0) - (Date.parse(a.timeline.sentAt) || 0)),
    }))
    const totals = {
      sessions: rows.length,
      received: rows.reduce((n, r) => n + r.received, 0),
      unread: rows.reduce((n, r) => n + r.unread, 0),
      openedUnanswered: rows.reduce((n, r) => n + r.openedUnanswered, 0),
      acked: rows.reduce((n, r) => n + r.acked, 0),
      blocked: rows.reduce((n, r) => n + r.blocked, 0),
      expired: rows.reduce((n, r) => n + r.expired, 0),
      remindersTotal: rows.reduce((n, r) => n + r.remindersTotal, 0),
      sent: rows.reduce((n, r) => n + r.sent, 0),
      awaitingAck: rows.reduce((n, r) => n + r.awaitingAck, 0),
      tokensReceived: rows.reduce((n, r) => n + r.tokensReceived, 0),
      tokensSent: rows.reduce((n, r) => n + r.tokensSent, 0),
      tokensInjected: rows.reduce((n, r) => n + r.tokensInjected, 0),
      tokensRead: rows.reduce((n, r) => n + r.tokensRead, 0),
    }
    // 按平台汇总 token 消耗（人类 2026-12-09：区分 DSH / Claude Code 等各自平台的消耗）
    const byPlatform = {}
    for (const r of rows) {
      const key = r.platform || 'unknown'
      const b = byPlatform[key] || (byPlatform[key] = { platform: key, sessions: 0, received: 0, sent: 0, tokensReceived: 0, tokensSent: 0, tokensInjected: 0, tokensRead: 0 })
      b.sessions += 1
      b.received += r.received
      b.sent += r.sent
      b.tokensReceived += r.tokensReceived
      b.tokensSent += r.tokensSent
      b.tokensInjected += r.tokensInjected
      b.tokensRead += r.tokensRead
    }
    return { ok: true, at: new Date().toISOString(), clock: stampNow(), totals, byPlatform, sessions: rows, queues }
  }

  /**
   * 事件流（只读）：合并各工作区账本里的事件，按时间升序，支持 since 游标增量拉取。
   * 账本每工作区只留最近 500 条，所以这是「近期事件流」而不是全量归档。
   */
  async function events(request = {}) {
    await load()
    const sinceMs = Date.parse(String(request.since || '')) || 0
    const limit = Math.max(1, Math.min(500, Number(request.limit) || 200))
    const onlySession = typeof request.sessionId === 'string' && request.sessionId.trim() ? request.sessionId.trim() : null
    const out = []
    for (const cwd of boxes.keys()) {
      const state = boxOf(cwd)
      let ledger = { events: [] }
      try {
        ledger = JSON.parse(await readFile(state.box.ledger, 'utf8'))
      } catch {
        continue
      }
      const list = Array.isArray(ledger.events) ? ledger.events : []
      for (const event of list) {
        const atMs = Date.parse(String((event && event.at) || '')) || 0
        if (!atMs || atMs <= sinceMs) continue
        if (onlySession && event.mail_id) {
          const letter = find(event.mail_id)
          if (letter && letter.toSession !== onlySession && letter.fromSession !== onlySession) continue
        }
        out.push({ ...event, cwd })
      }
    }
    out.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
    const sliced = out.slice(-limit)
    return { ok: true, at: new Date().toISOString(), count: sliced.length, events: sliced }
  }

  /**
   * 中段通知的原料：只报数，不碰正文、不写 openedAt/readAt。
   *
   * 与 stepBanner 的区别：那条是「回合开头」的完整横幅；这条是回合中每一轮思考前
   * 按需追加的短通知。调用方自己决定「有没有新信」——这里只给当前未读集合的形状。
   */
  async function unreadSummary(agent) {
    if (!agent || !agent.id) return null
    await load()
    const mine = letters.filter((letter) => letter.toSession === agent.id && (LIVE_STATUS.has(letter.status) || letter.status === 'blocked'))
    if (mine.length === 0) return null
    const now = Date.now()
    const sorted = [...mine].sort((a, b) => (Date.parse(b.sentAt) || 0) - (Date.parse(a.sentAt) || 0))
    const newest = sorted[0]
    return {
      count: mine.length,
      urgent: mine.filter((letter) => letter.urgent === true).length,
      ids: mine.map((letter) => letter.id).sort(),
      newest: {
        id: newest.id,
        from: newest.from,
        type: newest.type,
        ageMinutes: Math.max(0, Math.round((now - (Date.parse(newest.sentAt) || now)) / 60000)),
      },
    }
  }

  return { send, ack, list, status, pause, groupCreate, groupList, createTaskChannel, pruneTaskGroups, noteStep, noteStatus, sweepAtStart, inbox, read, stepBanner, unreadSummary, mailboxPick, mailboxReply, metrics, events }
}

/** 一个工作区的信箱路径（工作区为根）。 */
/** 信箱目录名：默认 .dsh-mail；由插件配置注入，第三方可以换名。 */
let mailDirName = '.dsh-mail'

/** 只允许简单目录名，避免把信箱指到工作区外。 */
export function setMailDirName(name) {
  if (typeof name === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(name.trim()) && !name.trim().includes('..')) {
    mailDirName = name.trim()
  }
  return mailDirName
}

// ── 「改了 ≠ 生效」的机检 ────────────────────────────────────────
//
// 放在 mail.js 而不是 index.js 的原因：index.js 依赖宿主的
// `@deepseek-ai/schemastery`，发布端不装 node_modules 时 import 会失败。
// 这个函数只用 node:fs / node:path，没有宿主依赖，放在这里测试才跑得起来。
//
// 判据：**加载时刻早于代码文件 mtime = 未重载。**
// 使用方 lead 指出：断言全绿但运行实例是旧代码——因为断言直接调函数、
// 不经过运行实例，两边都对，中间差一次重载。2026-11-20 这个形状咬了三次。
const MAIL_BOOT_AT = Date.now()

/** 读 lib/ 下三个文件的 mtime，与加载时刻比，判断运行实例是否落后于磁盘代码。 */
export function codeFreshness() {
  // ⚠️ 每次都要重新 stat，不能缓存。
  //
  // 原来的实现有 `if (mailCodeState) return mailCodeState` —— 第一次调用时
  // 把结果缓存住，之后代码再改也不会重新读 mtime。
  //
  // 后果（2026-11-20 使用方 lead 实测踩到）：他重载前查一次 codeFreshness，
  // 之后我推了新代码，他再查仍然得到 `stale: false`——
  // **这个字段本来就是为了回答「现在的运行实例是不是旧的」，
  // 缓存之后它只能回答「第一次问的时候是不是旧的」。**
  //
  // 这比没有这个字段更糟：它给了一个看起来确定、实际过期的答案。
  let newest = 0
  let newestFile = null
  const dir = dirname(fileURLToPath(import.meta.url))
  for (const name of ['index.js', 'mail.js', 'client.js']) {
    try {
      const ms = statSync(join(dir, name)).mtimeMs
      if (ms > newest) {
        newest = ms
        newestFile = name
      }
    } catch {
      // 文件不在（裁剪安装）就跳过
    }
  }
  return {
    loadedAt: new Date(MAIL_BOOT_AT).toISOString(),
    codeMtime: newest ? new Date(newest).toISOString() : null,
    newestFile,
    // 允许 2 秒误差：同一批写入 + 文件系统精度
    stale: newest > 0 && newest > MAIL_BOOT_AT + 2000,
  }
}

export function getMailDirName() {
  return mailDirName
}

/**
 * 外部平台虚拟角色的落盘投递。
 *
 * 一个投递一个文件：`<cwd>/.dsh-mail/external-outbox/<stem>-<ms>.json`。
 * 外部桥接自己轮询这个目录取走（取走后由它负责删/搬）；文件名带毫秒时间戳，
 * 并发写不会互相覆盖。内容自包含，外部不需要理解内部状态机。
 *
 * 单独导出是因为两条路径都要用：信箱推送（mail.js 内部）与即时口信（index.js 的 session_tell）。
 * 一处实现，避免两边各写一份然后慢慢漂。
 */
export async function writeExternalDrop(cwd, payload, stem) {
  if (!cwd) return { ok: false, reason: 'external-no-cwd' }
  try {
    const dir = join(workspaceBox(cwd).dir, 'external-outbox')
    await mkdir(dir, { recursive: true })
    const at = Date.now()
    // 文件名优先用 mail_id，外部桥接按信取件最省事。
    // 三个来源依次试：payload.mailId → payload.label → stem；
    // 都没有时再从正文里抓 `M-YYYYMMDD-NNNN`（信使通道的 label 是「信使」，
    // 直接拿它会把文件名洗成 `__`，实测踩到过）。
    const asMailId = (value) => {
      const text = typeof value === 'string' ? value.trim() : ''
      return /^M-\d{8}-\d{4}$/.test(text) ? text : ''
    }
    const direct = asMailId(payload && payload.mailId) || asMailId(payload && payload.label) || asMailId(stem)
    const fromText = direct
      ? ''
      : (String((payload && payload.text) || '').match(/M-\d{8}-\d{4}/) || [])[0] || ''
    const rawStem = direct || fromText || String(stem || '').trim() || 'msg'
    const safeStem = rawStem.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'msg'
    const file = join(dir, safeStem + '-' + at + '.json')
    await writeFile(file, JSON.stringify({ ...payload, at: new Date(at).toISOString() }, null, 2), 'utf8')
    return { ok: true, path: file }
  } catch (error) {
    return { ok: false, reason: (error && error.message) || String(error) }
  }
}

export function workspaceBox(root) {
  const dir = join(root, mailDirName)
  return {
    root,
    dir,
    state: join(dir, '_letters.json'),
    envelope: join(dir, 'envelope'),
    ledger: join(dir, '_ledger.json'),
    group: join(dir, 'group.json'),
    courier: join(dir, '_courier.json'),
  }
}

/**
 * 注册门控：只有工作区里出现已注册会话时，才建这一套。
 * 没注册就一个文件都不建（机制不存在）。
 */
export async function ensureWorkspaceBox(root) {
  if (!root) return undefined
  const box = workspaceBox(root)
  await mkdir(box.envelope, { recursive: true })
  for (const [path, seed] of [
    [box.ledger, '{}'],
    [box.group, JSON.stringify({ groups: [] }, null, 2)],
    [box.courier, JSON.stringify({ seq: 0, paused: false, items: [], digests: {} }, null, 2)],
  ]) {
    try {
      await readFile(path, 'utf8')
    } catch {
      await writeFile(path, seed, 'utf8')
    }
  }
  return box
}
