#!/usr/bin/env node
/** 通讯录测试入口：lib/peers.js 是纯函数，不依赖 schemastery，发布端也能直接跑。 */
import { spawnSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const r = spawnSync(process.execPath, [join(here, '_peers-directory-test-body.mjs')], { cwd: root, encoding: 'utf8' })
process.stdout.write(r.stdout || '')
process.stderr.write(r.stderr || '')
if (r.error) {
  console.error('peers-directory-test 启动失败:', r.error.message)
  process.exit(1)
}
if (typeof r.status !== 'number') {
  console.error('peers-directory-test 被信号终止:', String(r.signal))
  process.exit(1)
}
process.exit(r.status)
