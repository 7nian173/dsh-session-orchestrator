#!/usr/bin/env node
/**
 * mail_read / openedAt 测试（阶段 1：状态工程化）。
 *
 * body 需要 import lib/index.js（依赖 @deepseek-ai/schemastery），
 * 发布端不装依赖——外层探测，缺依赖时 SKIP 并 exit 0（与 gate-test 同形状）。
 * ⚠️ SKIP ≠ 通过：openedAt 这层本次没有被验过。开发端跑：node tools/_mail-read-test-body.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const entry = join(here, '_mail-read-test-body.mjs')

const hasSchema = existsSync(join(root, 'node_modules', '@deepseek-ai', 'schemastery'))
if (!hasSchema) {
  console.log('SKIP mail-read-test — 未安装 @deepseek-ai/schemastery（发布端不装依赖；本测试只在开发端有意义）')
  console.log('  ⚠️ SKIP ≠ 通过：openedAt 信号本次没有被验过。')
  process.exit(0)
}

const result = spawnSync(process.execPath, [entry], { cwd: root, encoding: 'utf8' })
process.stdout.write(result.stdout || '')
process.stderr.write(result.stderr || '')
if (result.error) {
  console.error('mail-read-test: 子进程未能正常启动 —', result.error.message)
  process.exit(1)
}
if (typeof result.status !== 'number') {
  console.error('mail-read-test: 子进程被信号终止 signal=' + String(result.signal))
  process.exit(1)
}
process.exit(result.status)
