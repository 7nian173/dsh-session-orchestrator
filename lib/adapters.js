/**
 * adapters.js — 适配包：每个 harness 一份 JSON，告诉它「怎么连上这个信箱」。
 *
 * 和语言文件一个道理：识别到是谁，就载入哪一份。没有匹配的，给一段
 * 通用自测流程（问四件事 → 回一张能力卡 → peer_register），测完再补一份。
 *
 * 目录：repo/adapters/*.json
 * 结构见 adapters/dsh.json；只有 id / label / match / capabilities 是必需的。
 */

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ADAPTER_DIR = fileURLToPath(new URL('../adapters/', import.meta.url))

/** 通用自测：未知 harness 先照着问，回一张能力卡就能接。 */
export const SELF_TEST = {
  goal: '让这个 harness 能被寻址、能收信、能回信；做不到的部分如实标 none，不要猜。',
  steps: [
    {
      id: 'exe',
      question: '启动你的程序叫什么？（进程 / EXE 名，或命令名）',
      how: 'Windows 任务管理器或 Get-Process 能看到真实程序名；只有拿到它才算确认了平台。',
      why: '适配包按 EXE 匹配：DoubaoWork.exe → doubao，DeepSeek Harness.exe → dsh。自称的产品名可能和程序对不上。',
    },
    {
      id: 'cli',
      question: '你能在这台机器上跑 shell 命令吗（node / curl / 写文件）？',
      how: '跑一条 echo，或读一个已知文件；能就是 cli:true。',
    },
    {
      id: 'mcp',
      question: '你能加自定义 MCP server 吗？配置写在哪里？',
      how: '找设置里的 MCP / connector 入口，或配置文件路径（~/.xxx.json、settings.json）。',
      snippet: { "dsh-mail": { "type": "http", "url": "http://127.0.0.1:25860/mcp" } },
    },
    {
      id: 'hooks',
      question: '你能注册「每个工具调用后 / 每步之前」的钩子吗？事件名叫什么？',
      how: 'DSH 叫 agent/pre-step，Claude Code 叫 PostToolUse，别照抄，以你自己宿主为准。',
      why: '只有钩子才可能做到「不打断但及时」；没有就老实记 wake:none。',
    },
    {
      id: 'identity',
      question: '你的平台名、工作区绝对路径、身份名分别是什么？',
      how: '名字拼成 <platform>-<workspace>-<role>，最长 32 字符。',
    },
  ],
  replyCard: {
    platform: 'string',
    exe: 'program or command name (the real one, e.g. DoubaoWork.exe)',
    workspace: 'string',
    role: 'string',
    cwd: 'absolute path',
    cli: 'boolean',
    capabilities: { cli: 'boolean', hooks: 'boolean', pull: 'mcp|file|prompt|none', wake: 'prompt|none' },
    mcp: { supported: 'boolean', configPath: 'string', snippet: 'object' },
    hooks: { supported: 'boolean', event: 'string', how: 'string' },
  },
  then: '把这张卡通过 MCP 工具 peer_register 发回来（self 用 external:<platform>-<workspace>-<role>），目录里立刻就有你这一行。',
}

let cache = null

/** 读全部适配包；目录不存在或某份坏了都只跳过，不影响信箱本身。 */
export async function loadAdapters({ refresh = false } = {}) {
  if (cache && !refresh) return cache
  let names = []
  try {
    names = (await readdir(ADAPTER_DIR)).filter((name) => name.endsWith('.json'))
  } catch {
    names = []
  }
  const list = []
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(join(ADAPTER_DIR, name), 'utf8'))
      if (parsed && typeof parsed === 'object' && parsed.id) list.push(parsed)
    } catch {
      // 坏一份不影响其它
    }
  }
  const byId = Object.fromEntries(list.map((adapter) => [adapter.id, adapter]))
  cache = { list, byId }
  return cache
}

/** 平台名命中：双向包含，忽略大小写与空格。 */
/**
 * 真身靠 EXE：从程序名（或完整路径）里取前缀，去掉扩展名与空白后比较。
 * 「DoubaoWork.exe」→ doubwork；「豆包工作」→ 豆包工作。
 * 自定义显示名只在匹配不到 EXE 时兜底——先认程序，再认自称。
 */
export function exeKey(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim()
  if (!raw) return ''
  const base = raw.split(/[\\/]/).pop() || raw
  return base
    .replace(/\.(exe|cmd|bat|app|sh|ps1)$/i, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '')
}

export function matchAdapter(platformOrExe, adapters) {
  const asked = exeKey(platformOrExe)
  if (!asked) return null
  const bag = adapters && Array.isArray(adapters.list) ? adapters.list : []
  for (const adapter of bag) {
    const keys = [
      adapter.id,
      adapter.label,
      ...(Array.isArray(adapter.match) ? adapter.match : []),
      // EXE 优先：只有拿到真实程序名，才算确认了平台
      ...(Array.isArray(adapter.executables) ? adapter.executables : []),
    ]
      .filter(Boolean)
      .map((key) => exeKey(key))
      .filter(Boolean)
    if (keys.some((key) => key === asked || asked.includes(key) || key.includes(asked))) return adapter
  }
  return null
}

/** 给未知平台的一段可直接粘贴的自测 prompt。 */
export function selfTestPrompt(platform) {
  const name = String(platform || '').trim() || '<你的平台名>'
  return [
    '你要接入一台本机信箱（MCP）。先别发信，按顺序自测四件事，然后回一张能力卡。',
    '',
    '1) 能不能跑 shell 命令（node / curl / 写文件）？',
    '2) 能不能加自定义 MCP server？配置文件在哪、片段长什么样？',
    '   现成的地址：http://127.0.0.1:25860/mcp（type: http）',
    '3) 能不能注册「每工具后 / 每步前」的钩子？事件名叫什么？',
    '   别照抄别的宿主：DSH 是 agent/pre-step，Claude Code 是 PostToolUse。',
    '4) 你的平台名、工作区绝对路径、身份名是什么？',
    '',
    '回信格式（JSON）：',
    JSON.stringify(
      {
        platform: name,
        workspace: '<工作区短名>',
        role: '<身份>',
        cwd: '<绝对路径>',
        cli: false,
        mcp: { supported: false, configPath: '', snippet: {} },
        hooks: { supported: false, event: '', how: '' },
      },
      null,
      2,
    ),
    '',
    '然后把这张卡用 MCP 工具 peer_register 发回来：',
    '  { "self": "external:<platform>-<workspace>-<role>", "platform": "...", "workspace": "...", "role": "...", "cwd": "...", "capabilities": { "cli": false, "hooks": false, "pull": "mcp", "wake": "none" } }',
    '',
    '做不到的项写 false，不要猜——猜错的成本是「信发出去了，没人收到」。',
  ].join('\n')
}
