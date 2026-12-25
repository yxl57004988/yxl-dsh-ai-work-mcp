#!/usr/bin/env node
/**
 * 一条命令完成「构建 + 让运行中的 dsh 免重启加载新代码」。
 *
 * 为什么需要它（实测结论）：
 *   DSH 靠 patch 文件（cordis.patch.yml）的热重载重新挂载插件条目，但**模块 URL 没变**时
 *   Node 会复用 ESM 缓存，新构建的代码根本不会被加载——注册表里仍是旧工具。
 *   给 name 的 URL 加一个变化的 `?v=` 查询参数即可穿透缓存；条目重挂载后，
 *   **连已存在的会话**下一步也能看到新工具（已实测验证）。
 *
 * 用法（在插件目录里跑最省事）：
 *   node scripts\rebuild.mjs                      # 本插件 + web profile
 *   node scripts\rebuild.mjs --profile hello      # 指定 profile
 *   node scripts\rebuild.mjs --patch <patch文件>  # 直接指定 patch 文件（可重复）
 *
 * 干了三件事：
 *   1) 用本插件的依赖解析器跑 pnpm build
 *   2) 在每个 patch 文件里找到引用本插件的 name 行（按包名或入口路径匹配）
 *   3) 把该行更新为「构建产物 file:// URL + 新的 ?v=<时间戳>」
 *
 * 不做什么：不写 profile 的 package.json、不碰 bundles（那是 dsh plugin add 的事）。
 */
import { spawn } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))

/** 本插件目录：脚本在 <插件>/scripts/ 下时即其父目录。 */
const pluginDir = resolve(scriptDir, '..')
const dshHome = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh')

// ------------------------------------------------------------------ 命令行
const patches = []
let profile = 'web'
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '-h' || arg === '--help') {
    console.log(`
用法：node scripts/rebuild.mjs [选项]

  --profile <名字>   目标 profile（默认 web）
  --patch <路径>     patch 文件路径，可重复；默认
                     <DSH_HOME>/profiles/<profile>/cordis.patch.yml，另外自动带上
                     <DSH_HOME>/cordis.patch.yml（若存在）

环境变量：DSH_HOME（默认 %USERPROFILE%\\.dsh）
`)
    process.exit(0)
  }
  if (arg === '--profile') {
    profile = argv[++i] ?? profile
    continue
  }
  if (arg === '--patch') {
    const value = argv[++i]
    if (value === undefined) {
      console.error('错误：--patch 后面缺少路径')
      process.exit(1)
    }
    patches.push(resolve(value))
    continue
  }
  console.error(`错误：未知参数 ${JSON.stringify(arg)}（用 --help 看用法）`)
  process.exit(1)
}

const fail = (message) => {
  console.error(`\n错误：${message}\n`)
  process.exit(1)
}

const exists = async (path) => {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

// ------------------------------------------------------------ 读本插件 manifest
let manifest
try {
  manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
} catch (error) {
  fail(`读不到 ${join(pluginDir, 'package.json')}：${error.message}（本脚本要放在 <插件>/scripts/ 下运行）`)
}

const entryRel = manifest.main ?? 'lib/index.js'
const entryAbs = join(pluginDir, entryRel)
const wantedUrl = pathToFileURL(entryAbs).href

if (!await exists(join(pluginDir, 'node_modules'))) {
  fail(`${pluginDir} 还没装依赖，先跑：\n  pnpm install`)
}

// ------------------------------------------------------------------ 1. 构建
console.log(`\n构建 ${manifest.name}`)
const buildExit = await new Promise((settle) => {
  const child = spawn('pnpm', ['build'], {
    cwd: pluginDir,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  child.on('error', (error) => { console.error(error.message); settle(1) })
  child.on('exit', (code) => settle(code ?? 1))
})
if (buildExit !== 0) fail('build 失败，patch 未改动')
if (!await exists(entryAbs)) fail(`构建后仍找不到入口：${entryAbs}`)

// ------------------------------------------------- 2. 更新 patch 里的 ?v=
const candidates = patches.length > 0
  ? patches
  : [
      join(dshHome, 'profiles', profile, 'cordis.patch.yml'),
      join(dshHome, 'cordis.patch.yml'),
    ]

const version = new Date().toISOString().replace(/[-:TZ.]/gu, '').slice(0, 14)

/**
 * 判断一行 name 是否指向本插件：优先按包名匹配，其次按路径后缀匹配。
 * @param value - name 字段的原始值（可能带 ?v=）。
 * @returns 是否属于本插件。
 */
function isThisPlugin(value) {
  const bare = value.split('?')[0] ?? ''
  if (bare === manifest.name) return true
  const normalized = bare.replaceAll('\\', '/').toLowerCase()
  const normalizedEntry = entryAbs.replaceAll('\\', '/').toLowerCase()
  if (normalized === normalizedEntry) return true
  return normalized.endsWith(`/${entryRel.replaceAll('\\', '/').toLowerCase()}`)
}

let updatedCount = 0
let touchedLines = []

for (const patchPath of candidates) {
  if (!await exists(patchPath)) {
    console.log(`  跳过（不存在）：${patchPath}`)
    continue
  }
  const original = await readFile(patchPath, 'utf8')
  const updated = original.replace(
    // 兼容带引号与不带引号的 name：设置页保存后，DSH 追加的覆盖行是不带引号的。
    /^(\s*)name:\s*(['"]?)(.*?)\2\s*$/gmu,
    (whole, indent, quote, value) => {
      if (!isThisPlugin(value)) return whole
      const line = `${indent}name: ${quote}${wantedUrl}?v=${version}${quote}`
      touchedLines.push(line.trim())
      updatedCount += 1
      return line
    },
  )
  if (updated !== original) {
    await writeFile(patchPath, updated, 'utf8')
    console.log(`  已更新：${patchPath}`)
  } else {
    console.log(`  未包含本插件（保持原样）：${patchPath}`)
  }
}

// ------------------------------------------------------------------ 3. 汇报
if (updatedCount === 0) {
  fail(`没有任何 patch 文件引用本插件。\n` +
    `请先在其中加一条：\n  - insert:\n      - id: ${manifest.name}\n        name: '${wantedUrl}'\n` +
    `然后重跑本命令。`)
}

console.log(`\n更新了 ${updatedCount} 处：`)
for (const line of touchedLines) console.log(`  ${line}`)
console.log(`\n缓存标记 ?v=${version} —— 保存即触发 HMR 重挂载，免重启；`)
console.log('已存在的会话下一步也能看到新工具（实测）。若没生效，确认 dsh 在运行且 patchReload 为 "live"。\n')
