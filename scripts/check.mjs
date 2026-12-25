#!/usr/bin/env node
/**
 * 轻量单元校验：直接 import 构建产物，断言纯函数行为。
 *
 * 为什么不用 vitest：本机文件策略下 Vite 在 Windows 会 spawn `net use`，
 * 子进程 + 管道 stdio 被拒（EPERM），测试起不来。本脚本只用 node 自身 import。
 *
 * 它和 smoke.mjs 的分工：
 *   smoke.mjs  —— 校验「形状」：manifest、具名导出、apply 能不抛异常
 *   本脚本      —— 校验「行为」：纯函数在给定配置下返回什么
 *
 *   node scripts/check.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
const mod = await import(pathToFileURL(join(pluginDir, manifest.main ?? 'lib/index.js')).href)

let failures = 0

/**
 * 断言一个纯函数调用的结果。
 * @param label - 用例描述。
 * @param actual - 实际值。
 * @param expected - 期望值。
 */
function expectEqual(label, actual, expected) {
  if (Object.is(actual, expected)) {
    console.log(`  \u2713 ${label}`)
  } else {
    failures += 1
    console.log(`  \u2717 ${label}\n      期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
  }
}

console.log(`\n行为校验 ${manifest.name}\n`)

if (typeof mod.resolveGreeting !== 'function') {
  console.log('  \u2139 本插件没有 resolveGreeting，跳过（按需在本脚本里补充自己的纯函数断言）\n')
  process.exit(0)
}

// ⚠️ 兜底值必须和 src/index.ts 里 resolveGreeting 的字面量一致
// ——DSH 不会把 schema 的 .default() 折进 config，兜底写在代码里。
const FALLBACK = mod.resolveGreeting(undefined)

expectEqual('缺省时用代码里的兜底值（非空）', FALLBACK.length > 0, true)
expectEqual('纯空白视作未设置', mod.resolveGreeting({ defaultGreeting: '   ' }), FALLBACK)
expectEqual('剥掉首尾空白', mod.resolveGreeting({ defaultGreeting: '  你好  ' }), '你好')
expectEqual('保留原样', mod.resolveGreeting({ defaultGreeting: 'Hi' }), 'Hi')

expectEqual('mode=upper 转大写', mod.shapeGreeting('hi', 'upper'), 'HI')
expectEqual('mode=direct 原样', mod.shapeGreeting('hi', 'direct'), 'hi')

console.log('')
if (failures > 0) {
  console.log(`行为校验失败：${failures} 项\n`)
  process.exit(1)
}
console.log('行为校验通过。\n')
