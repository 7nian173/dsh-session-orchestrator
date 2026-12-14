#!/usr/bin/env node
/** 热重载安全测试入口；发布端无 schemastery 时 SKIP（SKIP ≠ 通过）。 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
if (!existsSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))) {
  console.log('SKIP reload-safety-test — 未安装 @deepseek-ai/schemastery（发布端不装依赖）')
  console.log('  ⚠️ SKIP ≠ 通过：开发端跑 node tools/reload-safety-test.mjs')
  process.exit(0)
}
const r = spawnSync(process.execPath, [join(here, '_reload-safety-test-body.mjs')], { cwd: root, encoding: 'utf8' })
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || '')
if (r.error) { console.error('reload-safety-test 启动失败:', r.error.message); process.exit(1) }
if (typeof r.status !== 'number') { console.error('reload-safety-test 被信号终止:', String(r.signal)); process.exit(1) }
process.exit(r.status)
