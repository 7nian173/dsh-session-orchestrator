#!/usr/bin/env node
/**
 * 发布前自检（healthcheck）。exit 0 才允许 push。
 *
 *   node tools/healthcheck.mjs
 *
 * 三段：
 *   1) 语法：node --check 三个 lib 文件
 *   2) 断言：tools/mail-push-test.mjs + tools/permit-window-test.mjs
 *   3) 清单：package.json 的 files 逐条存在 + bundle patch 存在
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const node = process.execPath
const results = []

function run(name, args) {
  const res = spawnSync(node, args, { cwd: root, encoding: 'utf8' })
  // 子进程根本没起来 ≠ 断言失败。沙箱/受限令牌下 spawn node 会 EPERM，
  // 之前这里一律记 FAIL，结果 20 项全红、把真正的断言失败淹在里面
  // （2026-12-13 实测：同一棵树逐个直跑 body 全绿，healthcheck 却报 18 项失败）。
  // 现在单独记 SKIP，并且保持「SKIP ≠ 通过」：它们会让 exit code 变成 2，照样不许 push。
  if (res.error) {
    const code = res.error.code || 'unknown'
    const environment = ['EPERM', 'EACCES', 'ENOENT', 'EMFILE', 'EAGAIN', 'ENOSPC'].includes(code)
    results.push({
      name,
      ok: false,
      skipped: environment,
      out:
        '子进程没起来（' + code + '）：' + (res.error.message || '') +
        (environment ? '\n这是执行环境不允许 spawn node，不是断言失败；请在普通终端重跑。' : ''),
    })
    return false
  }
  if (typeof res.status !== 'number') {
    results.push({ name, ok: false, out: '被信号终止: ' + String(res.signal) })
    return false
  }
  const ok = res.status === 0
  results.push({ name, ok, out: (res.stdout || '') + (res.stderr || '') })
  return ok
}

for (const file of ['lib/index.js', 'lib/mail.js', 'lib/client.js']) {
  run('语法 ' + file, ['--check', join(root, file)])
}

run('断言 mail-push-test', [join(root, 'tools/mail-push-test.mjs')])
// 跨工作区门控：session_tell 与 mail_send（含 peerSessionId）必须走同一道门。
run('断言 gate-test', [join(root, 'tools/gate-test.mjs')])
// openedAt 机械信号（阶段 1）：mail_read 是唯一可观测的「打开正文」口。
run('断言 mail-read-test', [join(root, 'tools/mail-read-test.mjs')])
// expects 意图声明 + 自动结案（阶段 2）：信息信不再占背压名额。
run('断言 mail-expects-test', [join(root, 'tools/mail-expects-test.mjs')])
// 投递分层 + steered 观测 + 提醒节奏（阶段 4）。
run('断言 mail-tier-test', [join(root, 'tools/mail-tier-test.mjs')])
// archive_session：新工具的队列层集成测试（拒绝自己 / 缺理由 / 不存在 / 成功 + 审计 + 名字释放）。
run('断言 archive-session-test', [join(root, 'tools/archive-session-test.mjs')])
run('断言 auto-succession-test', [join(root, 'tools/auto-succession-test.mjs')])
// 误建会话的兜底：空会话闲置 N 分钟后提醒创建者一次，且不重复打扰。
run('断言 creation-ledger-test', [join(root, 'tools/creation-ledger-test.mjs')])
// 通讯录：名字解析（平台-工作区-身份）、能力推导、渐进式目录三级。
run('断言 peers-directory-test', [join(root, 'tools/peers-directory-test.mjs')])
// 对外 MCP 端点：initialize / tools-list / 真发一封 / 外部取件（B 方案的单写者入口）。
run('断言 mcp-endpoint-test', [join(root, 'tools/mcp-endpoint-test.mjs')])
// 热重载：apply→dispose→apply，端口能重绑、工具不重复、账本不丢。
run('断言 reload-safety-test', [join(root, 'tools/reload-safety-test.mjs')])
// 中段通知：只在有新信时于消息末尾追加一条（不改前缀、不注入正文、不标记已读）。
run('断言 mid-turn-notice-test', [join(root, 'tools/mid-turn-notice-test.mjs')])
// 外部平台虚拟角色（无 sessionId）：投递走落盘通道，真会话仍走 prompt。
run('断言 external-peer-test', [join(root, 'tools/external-peer-test.mjs')])
// 自动注册名：<平台>-<项目>-<角色>，且三级容错。
run('断言 auto-name-test', [join(root, 'tools/auto-name-test.mjs')])
// 冷加载冒烟：模拟重启后的全新模块图，抓「用了没 import」这类热重载掩盖的缺陷。
run('断言 cold-load-test', [join(root, 'tools/cold-load-test.mjs')])
// 定时任务随会话迁移 + 自查（target 必须在 patch 里）
run('断言 schedule-migrate-test', [join(root, 'tools/schedule-migrate-test.mjs')])
run('断言 mailbox-mcp-test', [join(root, 'tools/mailbox-mcp-test.mjs')])
// 授权窗口翻页：这段逻辑失效是静默的（长会话里人类自己的请求被门控拦掉），
// 必须进自检，否则单靠 mail-push-test 全绿也发现不了。
run('断言 permit-window-test', [join(root, 'tools/permit-window-test.mjs')])
// 工具层 schema 测试：验证「模型能传进来的参数」覆盖后端实际需要的字段。
//
// 为什么单列一个文件：断言跑在后端（直接调 submitLocal），而 bug 在工具层。
// 2026-11-20 两次同一形状 —— evidence 与 S-TODO-NOTICE 三字段，
// 都是「后端写了、工具 schema 没放行」，模型传不进去，后端逻辑是死代码。
run('断言 tool-schema-test', [join(root, 'tools/tool-schema-test.mjs')])
// 隐私与可移植性：扫本机绝对路径、真实会话/信件 id、主机名。
// 为什么进自检：这类东西一旦进了文档就跟着发布出去，而且没人会回头再看。
// 实测（2026-11-20）：一处本机路径跟着 Release 正文和 tag message 一起上了 GitHub。
run('隐私本机硬编码', [join(root, 'tools/privacy-check.mjs')])

let manifestOk = true
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const missing = (pkg.files || []).filter((f) => !existsSync(join(root, f)))
  manifestOk = missing.length === 0
  results.push({ name: '清单 files', ok: manifestOk, out: missing.length ? 'missing: ' + missing.join(', ') : 'ok' })
  const patch = pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch
  const patchOk = Boolean(patch) && existsSync(join(root, patch))
  results.push({ name: 'bundle patch', ok: patchOk, out: patch ? (patchOk ? 'ok' : 'missing: ' + patch) : 'dsh.bundle.patch 未声明' })
} catch (error) {
  results.push({ name: '清单 files', ok: false, out: 'package.json 读取失败: ' + (error && error.message) })
}

let failed = 0
let skipped = 0
for (const row of results) {
  if (row.skipped) {
    skipped += 1
    console.log('SKIP ' + row.name)
    const tail = row.out.trim().split(/\r?\n/).slice(-3).join('\n')
    if (tail) console.log(tail.replace(/^/gm, '    '))
    continue
  }
  console.log((row.ok ? 'PASS ' : 'FAIL ') + row.name)
  if (!row.ok) {
    failed += 1
    const tail = row.out.trim().split(/\r?\n/).slice(-6).join('\n')
    if (tail) console.log(tail.replace(/^/gm, '    '))
  }
}

console.log('')
if (failed > 0) {
  console.log('healthcheck 失败 ' + failed + ' 项' + (skipped > 0 ? '（另有 ' + skipped + ' 项因环境跳过）' : '') + '，不许 push')
  process.exit(1)
}
if (skipped > 0) {
  // SKIP ≠ 通过：环境跑不了的断言不能算过，但也不该冒充代码失败。
  console.log('healthcheck：' + skipped + ' 项断言因执行环境无法 spawn 而跳过（SKIP ≠ 通过），请在普通终端重跑')
  process.exit(2)
}
console.log('healthcheck 通过，可以 push')
process.exit(0)
