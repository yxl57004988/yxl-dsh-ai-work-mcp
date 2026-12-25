import { defineConfig } from 'tsdown'

/**
 * DSH 加载的是 package.json 的 `main` / `exports`，不是源码目录，
 * 因此构建必须产出 lib/index.js（host 半边）。
 *
 * 关于浏览器半边：客户端 bundle 不能是普通 ESM——宿主侧的 client-modules
 * 要求它自带 `window.__ModuleLoader__.load({id, factory})` 包装（lazy CJS 表）。
 * 本模板暂不生成客户端半边，否则会在 Web UI 启动时让整张客户端模块图组装失败
 * （报错形如 "bundle ... loaded without registering ..."）。要加客户端半边时，
 * 先查清官方 client 包的 bundle 产物形态再改这里。
 */
export default defineConfig({
  entry: ['src/index.ts'],
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  dts: true,
  clean: true,
  sourcemap: true,
  outExtensions: () => ({ js: '.js', dts: '.d.ts' }),
})
