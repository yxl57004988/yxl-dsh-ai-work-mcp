#!/usr/bin/env node
/**
 * 构建浏览器半边。
 *
 * DSH 的客户端 bundle 不是普通 ESM，而是一段脚本：向页面的
 * `window.__ModuleLoader__` 登记一个 lazy-CJS factory：
 *
 *   window.__ModuleLoader__.load({ id: '<包名>', factory: (require) => exports })
 *
 * 因此这里不经过 tsdown：源码就是 `client/client.js`，以 `React.createElement`
 * 写界面（不引 JSX）。本脚本负责：
 *   1. 把它复制到 `lib/client.js`；
 *   2. 在 vm 里执行一遍，确认登记的 id 正好是 `package.json` 的包名、
 *      factory 能返回 `apply` / `inject`（消费方按这个形状挂载）；
 *   3. 不通过时非零退出，避免把坏产物交给 DSH 的模块图。
 *
 * 用法：node scripts/build-client.mjs
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const pluginDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
const source = join(pluginDir, 'client', 'client.js')
const out = join(pluginDir, 'lib', 'client.js')

if (!existsSync(source)) {
  console.log('[build-client] 没有 client/client.js，跳过（纯 host 插件）。')
  process.exit(0)
}

const code = readFileSync(source, 'utf8')

// ---- 1) 执行登记：确认 id 与形状 -------------------------------------------
let registered
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(entry) {
        if (registered !== undefined) throw new Error('__ModuleLoader__.load 被调用了两次')
        registered = entry
      },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  URL,
  URLSearchParams,
}
try {
  vm.runInNewContext(code, sandbox, { filename: 'client/client.js' })
} catch (error) {
  console.error(`[build-client] client.js 执行失败：${error instanceof Error ? error.stack : error}`)
  process.exit(1)
}

if (registered === undefined || typeof registered.factory !== 'function') {
  console.error('[build-client] client.js 没有调用 window.__ModuleLoader__.load({ id, factory })')
  process.exit(1)
}
if (registered.id !== manifest.name) {
  console.error(
    `[build-client] 登记的 id 是 ${JSON.stringify(registered.id)}，` +
    `但 package.json 的 name 是 ${JSON.stringify(manifest.name)}；两者必须一致（模块图按包名挂载）。`,
  )
  process.exit(1)
}

/** 只够 factory 顶层通过的最小 React 替身：组件不在构建期渲染。 */
const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() {},
  useMemo(fn) { return fn() },
  useRef(initial) { return { current: initial } },
  useCallback(fn) { return fn },
  Fragment: 'Fragment',
  Component: class Component {},
}

let loaded
try {
  loaded = registered.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`客户端 factory 顶层只能 require("react")，实际要求了 ${JSON.stringify(id)}`)
  })
} catch (error) {
  console.error(`[build-client] factory 执行失败：${error instanceof Error ? error.stack : error}`)
  process.exit(1)
}

if (loaded === null || typeof loaded !== 'object' || typeof loaded.apply !== 'function') {
  console.error('[build-client] factory 的返回值缺少具名导出 apply')
  process.exit(1)
}
if (!Array.isArray(loaded.inject)) {
  console.error('[build-client] factory 的返回值缺少 inject 数组')
  process.exit(1)
}

// ---- 2) 写出产物 -----------------------------------------------------------
mkdirSync(join(pluginDir, 'lib'), { recursive: true })
writeFileSync(out, code, 'utf8')

const bytes = statSync(out).size
console.log(
  `[build-client] ✓ ${manifest.name} → lib/client.js（${bytes} 字节，id 与包名一致，` +
  `inject: ${loaded.inject.join(', ')}）`,
)
