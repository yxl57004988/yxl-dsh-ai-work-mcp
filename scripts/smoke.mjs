#!/usr/bin/env node
/**
 * 产物冒烟校验：直接 import 构建产物，断言 Loader 需要的形状。
 *
 * 为什么需要它：本机文件策略下 vitest 起不来——Vite 在 Windows 上会 spawn
 * `net use` 解析真实路径，子进程 + 管道 stdio 被拒（EPERM）。本脚本只用
 * node 自身的 import，不起子进程，因此在本机始终可跑。
 *
 * 它校验的是【构建产物】而不是源码，所以能抓住最危险的一类错误：
 * 源码对但 build 配置错（例如 inject 被 tree-shake、default 导出吞掉具名导出）。
 *
 *   node scripts/smoke.mjs              # 校验当前目录
 *   node scripts/smoke.mjs <插件目录>   # 校验指定插件
 *   node hello-plugin/scripts/smoke.mjs # 在仓库根跑也行：默认锚定脚本上两级
 */
import { pathToFileURL } from 'node:url'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginDir = process.argv[2]
  ? resolve(process.argv[2])
  : await detectPluginDir()

/**
 * 选定要校验的插件目录：优先当前目录（若它有 package.json），
 * 否则回退到脚本所在位置的上两级（即 <插件>/scripts/ → <插件>）。
 * @returns 插件目录的绝对路径。
 */
async function detectPluginDir() {
  if (await hasManifest(process.cwd())) return process.cwd()
  const fromScript = resolve(scriptDir, '..')
  if (await hasManifest(fromScript)) return fromScript
  return process.cwd()
}

/** 判断目录下是否有 package.json。 */
async function hasManifest(dir) {
  try {
    await stat(join(dir, 'package.json'))
    return true
  } catch {
    return false
  }
}

const failures = []
const notes = []

const ok = (message) => console.log(`  \u2713 ${message}`)
const bad = (message) => { failures.push(message); console.log(`  \u2717 ${message}`) }

/** 读取 package.json，失败即终止（后续断言都依赖它）。 */
let manifest
try {
  manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
} catch (error) {
  console.error(`读不到 ${join(pluginDir, 'package.json')}：${error.message}`)
  process.exit(1)
}

console.log(`\n插件：${manifest.name}  (${pluginDir})\n`)

// --- 1. manifest 层 -------------------------------------------------------
console.log('manifest')

const bundlePatch = manifest.dsh?.bundle?.patch
if (!bundlePatch) {
  bad('缺少 dsh.bundle.patch —— 装进 profile 时不会被激活为组合包层')
} else if (!await exists(join(pluginDir, bundlePatch))) {
  bad(`dsh.bundle.patch 指向的文件不存在：${bundlePatch}`)
} else {
  ok(`dsh.bundle.patch → ${bundlePatch}`)
}

if (!manifest.type?.includes('module')) {
  bad('package.json 缺少 "type": "module" —— DSH 插件是 ESM')
} else {
  ok('type: module')
}

if (!manifest.files?.includes('cordis.patch.yml')) {
  bad('files 里没有 cordis.patch.yml —— 打包后会丢掉组合包层')
} else if (manifest.files?.includes('src')) {
  bad('files 里含 src —— 源码不该发布')
} else {
  ok(`files: ${manifest.files.join(', ')}`)
}

for (const [field, label] of [['peerDependencies', 'peer'], ['devDependencies', 'dev']]) {
  const deps = manifest[field] ?? {}
  const dshDeps = Object.keys(deps).filter((key) => key.startsWith('@deepseek-ai/'))
  if (dshDeps.length === 0) notes.push(`${label}Dependencies 里没有 DSH 包`)
  else ok(`${field}: ${dshDeps.length} 个 DSH 包`)
}

const peers = Object.keys(manifest.peerDependencies ?? {}).filter((k) => k.startsWith('@deepseek-ai/'))
const devs = new Set(Object.keys(manifest.devDependencies ?? {}))
const missingDev = peers.filter((key) => !devs.has(key))
if (missingDev.length > 0) {
  bad(`这些 DSH peer 没同时进 devDependencies（类型检查会失败）：${missingDev.join(', ')}`)
}

// --- 2. host 半边 ---------------------------------------------------------
console.log('\nhost 入口')

const hostEntry = join(pluginDir, manifest.main ?? 'lib/index.js')
if (!await exists(hostEntry)) {
  bad(`host 入口不存在：${manifest.main}（先跑 pnpm build）`)
} else {
  const host = await import(pathToFileURL(hostEntry).href)

  if (typeof host.apply !== 'function') bad('host 缺具名导出 apply —— Loader 无法加载')
  else ok('具名导出 apply')

  if (typeof host.name !== 'string' || host.name.length === 0) bad('host 缺具名导出 name')
  else ok(`name = ${host.name}`)

  if (!Array.isArray(host.inject)) {
    notes.push('host 未声明 inject（无外部服务依赖时正常）')
  } else if (host.inject.length === 0) {
    notes.push('host 的 inject 是空数组')
  } else {
    ok(`inject = [${host.inject.join(', ')}]`)
  }

  if (host.default !== undefined && typeof host.default === 'object') {
    notes.push('同时存在 default 导出；确认 Loader 读的是具名导出而不是它')
  }

  // 用假上下文跑一次 apply，确认它对 ctx 的用法不会立刻炸。
  if (typeof host.apply === 'function') {
    const calls = []
    const probe = new Proxy({}, {
      get: (_target, key) => {
        if (key === 'effect') return (fn) => { try { fn() } catch { /* 忽略 */ } return () => {} }
        if (key === 'then') return undefined
        return new Proxy(function () {}, {
          get: (_t, inner) => (inner === 'then' ? undefined : () => {}),
          apply: () => { calls.push(String(key)); return undefined },
        })
      },
    })
    try {
      await host.apply(probe, undefined)
      ok('apply(ctx) 在假上下文下未抛异常')
    } catch (error) {
      bad(`apply(ctx) 抛异常：${error.message}`)
    }
  }
}

// --- 3. client 半边 -------------------------------------------------------
console.log('\nclient 入口')

const clientEntry = manifest.exports?.['./client']?.default
if (!clientEntry) {
  notes.push('未声明 exports["./client"]（纯 host 插件正常）')
} else if (!await exists(join(pluginDir, clientEntry))) {
  bad(`client 入口不存在：${clientEntry}`)
} else {
  const code = await readFile(join(pluginDir, clientEntry), 'utf8')
  let registered
  try {
    vm.runInNewContext(code, {
      window: { __ModuleLoader__: { load(entry) { registered = entry } } },
      console, setTimeout, clearTimeout, URL, URLSearchParams,
    })
  } catch (error) {
    bad(`client bundle 执行失败：${error.message}`)
  }
  if (registered === undefined || typeof registered.factory !== 'function') {
    bad('client 没有调用 window.__ModuleLoader__.load({ id, factory })')
  } else if (registered.id !== manifest.name) {
    bad(`client bundle id 与包名不一致：${registered.id} !== ${manifest.name}`)
  } else {
    ok(`client bundle id = ${manifest.name}`)
    const fakeReact = {
      createElement: () => ({}),
      useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
      useEffect: () => {},
      useRef: (value) => ({ current: value }),
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
      Fragment: 'Fragment',
    }
    try {
      const client = registered.factory((id) => {
        if (id === 'react') return fakeReact
        throw new Error(`client top-level required unsupported module ${id}`)
      })
      if (typeof client.apply !== 'function') bad('client 缺具名导出 apply')
      else ok('具名导出 apply')
      if (!Array.isArray(client.inject)) bad('client 缺 inject 数组')
      else ok(`client inject = [${client.inject.join(', ')}]`)
      if (!manifest.dsh?.client) notes.push('有 client 入口但 manifest 未声明 dsh.client')
      else ok(`dsh.client.platform = ${manifest.dsh.client.platform ?? '(未写)'}`)
    } catch (error) {
      bad(`client factory 执行失败：${error.message}`)
    }
  }
}

// --- 汇总 ----------------------------------------------------------------
console.log('')
for (const note of notes) console.log(`  \u2139 ${note}`)

if (failures.length > 0) {
  console.log(`\n冒烟校验失败：${failures.length} 项\n`)
  process.exit(1)
}

console.log('\n冒烟校验通过。\n')

/** 判断路径是否存在。 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
