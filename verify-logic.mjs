/**
 * 本机 vitest 跑不起来（vite 会 spawn `net use` 解析路径，撞上沙箱的管道 EPERM），
 * 所以用 plain node 跑一遍 test/index.test.ts 里的关键断言。
 *
 * 只覆盖"逻辑对不对"，不是测试套件的替代；CI 上仍应跑真正的 vitest。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseRpcPayload,
  renderResult,
  resolveOptions,
  toParameters,
  toolBlueprint,
  TokenManager,
  readTokensSafe,
} from './lib/index.js'

let failed = 0
let passed = 0

/** 极简断言。 */
function check(label, condition) {
  if (condition) { passed += 1; console.log(`  ok   ${label}`) }
  else { failed += 1; console.log(`  FAIL ${label}`) }
}

const dirs = []
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'verify-')); dirs.push(d); return d }

const authFileWith = (dir, tokens) => {
  const file = join(dir, 'mcp-auth.json')
  writeFileSync(file, JSON.stringify({
    'ai-work': {
      tokens: { accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: Math.floor(Date.now() / 1000) + 1800, scope: 's', ...tokens },
      serverUrl: 'https://example.invalid/api/mcp',
    },
    'other': { keep: true },
  }, null, 2), 'utf-8')
  return file
}

console.log('\n[1] parseRpcPayload / renderResult')
check('裸 JSON', parseRpcPayload('{"result":{"ok":true}}')?.result?.ok === true)
check('SSE data: 前缀', parseRpcPayload('data: {"result":{"x":1}}')?.result?.x === 1)
check('跳过心跳', parseRpcPayload('\n: ping\ndata: {"result":{"y":2}}')?.result?.y === 2)
check('垃圾返回 undefined', parseRpcPayload('nope') === undefined)
check('text 块拼接', renderResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }) === 'a\nb')

console.log('\n[2] toParameters（DSH schema DSL 兼容）')
const { parameters, dropped } = toParameters({
  type: 'object',
  properties: {
    date: { type: 'string', pattern: '^\\d{4}$' },
    keyItems: { type: 'string' },
    opt: { type: 'string' },
    fragment: { type: 'object', properties: { content: { type: 'array', items: { type: 'object', properties: { level: { type: 'number' } }, required: ['level'] } } } },
  },
  required: ['date', 'keyItems'],
})
check('顶层 required 摊平', parameters.date?.required === true && parameters.keyItems?.required === true)
check('可选参数不带 required', parameters.opt?.required === undefined)
check('pattern 被丢弃', parameters.date?.pattern === undefined && dropped.has('pattern'))
check('数组 items 里的 required 被丢弃', parameters.fragment?.properties?.content?.items?.required === undefined)
check('items 内部属性位置的 required 保留', parameters.fragment?.properties?.content?.items?.properties?.level?.required === true)
check('顶层 schema 不被当成参数表', !('type' in parameters) && !('properties' in parameters))

console.log('\n[3] toolBlueprint / resolveOptions')
const blueprint = toolBlueprint({ name: 'submit_daily_report', title: '提交我的日报', description: 'd', inputSchema: { type: 'object', properties: {}, required: [] } }, resolveOptions(undefined))
check('工具名加前缀', blueprint.name === 'aiwork_submit_daily_report')
check('描述标注来源', blueprint.description.includes('AI-work'))
check('写操作在审批清单里', resolveOptions(undefined).approvalTools.has('submit_daily_report'))
check('非法数值退回默认', resolveOptions({ refreshAheadSeconds: 0 }).refreshAheadSeconds === 600)
check('~ 被展开', !resolveOptions({ authFile: '~/x.json' }).authFile.includes('~'))

console.log('\n[4] readTokensSafe 四种状态')
check('文件不存在 → missing', readTokensSafe(join(tempDir(), 'nope.json')).state === 'missing')
{ const f = join(tempDir(), 'bad.json'); writeFileSync(f, '{oops', 'utf-8'); check('坏 JSON → invalid', readTokensSafe(f).state === 'invalid') }
{ const f = join(tempDir(), 'p.json'); writeFileSync(f, JSON.stringify({ 'ai-work': { tokens: { accessToken: 'x' } } }), 'utf-8'); check('缺 refreshToken → needs-auth', readTokensSafe(f).state === 'needs-auth') }
check('完整凭据 → ok', readTokensSafe(authFileWith(tempDir())).state === 'ok')

console.log('\n[5] TokenManager：无凭据不抛错 / adopt / 轮换落盘 / 并发')
{
  const manager = new TokenManager({ authFile: join(tempDir(), 'nope.json'), tokenEndpoint: 'http://127.0.0.1:1/x', clientId: 'c' })
  check('无凭据时构造不抛错', manager.state === 'missing')
  let message = ''
  try { await manager.ensureFresh() } catch (error) { message = String(error?.message ?? error) }
  check('ensureFresh 指向 aiwork_authorize', message.includes('aiwork_authorize'))

  const fresh = join(tempDir(), 'fresh.json')
  const m2 = new TokenManager({ authFile: fresh, tokenEndpoint: 'x', clientId: 'c' })
  m2.adopt({ accessToken: 'a', refreshToken: 'r', expiresAt: Math.floor(Date.now() / 1000) + 1800, scope: 's' })
  check('adopt 能建出原本不存在的凭据文件', JSON.parse(readFileSync(fresh, 'utf-8'))['ai-work'].tokens.refreshToken === 'r')
  check('adopt 后状态变 ok', m2.state === 'ok')
}
{
  // 假 token 端点：轮换 refresh_token
  let calls = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (c) => { raw += String(c) })
    request.on('end', () => {
      calls += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ access_token: `a${calls}`, refresh_token: `r${calls}`, expires_in: 1800 }))
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const file = authFileWith(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
  const manager = new TokenManager({ authFile: file, tokenEndpoint: `http://127.0.0.1:${port}/t`, clientId: 'c' })

  const [a, b] = await Promise.all([manager.ensureFresh(true), manager.ensureFresh(true)])
  check('并发刷新只打一次网络', calls === 1 && a.accessToken === b.accessToken)
  const stored = JSON.parse(readFileSync(file, 'utf-8'))
  check('轮换后的 refresh_token 已落盘', stored['ai-work'].tokens.refreshToken === 'r1')
  check('写回保留其它条目', stored.other?.keep === true)
  check('写回保留原有 serverUrl', stored['ai-work'].serverUrl === 'https://example.invalid/api/mcp')
  server.close()
}
{
  // invalid_grant：状态切成 needs-auth 且不再重复打网络
  let calls = 0
  const server = createServer((_q, response) => {
    calls += 1
    response.writeHead(400, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: 'invalid_grant' }))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const file = authFileWith(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
  const manager = new TokenManager({ authFile: file, tokenEndpoint: `http://127.0.0.1:${port}/t`, clientId: 'c' })

  try { await manager.ensureFresh(true) } catch { /* 预期 */ }
  check('invalid_grant → needs-auth', manager.state === 'needs-auth')
  try { await manager.ensureFresh(true) } catch { /* 预期 */ }
  check('状态切走后不再重复打网络', calls === 1)
  server.close()
}

for (const d of dirs) rmSync(d, { recursive: true, force: true })
console.log(`\n通过 ${passed} 项，失败 ${failed} 项`)
process.exitCode = failed === 0 ? 0 : 1
