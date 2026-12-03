#!/usr/bin/env node
/** MCP 信箱 pick/reply 测试入口；发布端无 schemastery 时 SKIP（SKIP ≠ 通过）。 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
if (!existsSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))) {
  console.log('SKIP mailbox-mcp-test — 未安装 @deepseek-ai/schemastery（发布端不装依赖）')
  process.exit(0)
}
const r = spawnSync(process.execPath, [join(here, '_mailbox-mcp-test-body.mjs')], { cwd: root, encoding: 'utf8', timeout: 120000 })
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '')
if (r.error) { console.error('mailbox-mcp-test 启动失败:', r.error.message); process.exit(1) }
if (typeof r.status !== 'number') { console.error('mailbox-mcp-test 被信号终止/超时:', String(r.signal)); process.exit(1) }
process.exit(r.status)
