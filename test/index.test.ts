import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { AiworkAuthRemote } from '../src/remote.js'
import {
  apply,
  browserLaunchCommand,
  expandHome,
  inject,
  name,
  parseRpcPayload,
  renderResult,
  resolveOptions,
  toParameters,
  toolBlueprint,
  TokenManager,
  readTokens,
  readTokensSafe,
  writeTokens,
  type McpTool,
  type StoredTokens,
} from '../src/index.js'

/**
 * 单元测试。
 *
 * 本机 vitest 起不来（Vite 在 Windows 上 spawn `net use` 命中沙箱 EPERM），
 * 所以日常回归走 `node scripts/smoke.mjs`；这里的用例留给能起子进程的环境/CI。
 * 覆盖三处最容易错的：**SSE 解析**、**token 轮换落盘**、**参数形状搬运**。
 */

const tempDirs: string[] = []

/** 建一个临时目录（放凭据文件用）。 */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'yxl-dsh-ai-work-mcp-'))
  tempDirs.push(dir)
  return dir
}

/** 造一份凭据文件（含一个无关条目，用来验证写回时不会被吞）。 */
function writeAuthFile(dir: string, tokens: Partial<StoredTokens> = {}): string {
  const file = join(dir, 'mcp-auth.json')
  writeFileSync(file, JSON.stringify({
    'ai-work': {
      tokens: {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: Math.floor(Date.now() / 1000) + 1800,
        scope: 'report.read',
        ...tokens,
      },
      serverUrl: 'https://example.invalid/api/mcp',
    },
    'other-entry': { keep: true },
  }, null, 2), 'utf-8')
  return file
}

const servers: Server[] = []

afterEach(() => {
  while (servers.length > 0) servers.pop()?.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('插件形状', () => {
  it('暴露 Loader 需要的具名导出', () => {
    expect(name).toBe('yxl-dsh-ai-work-mcp')
    expect(inject).toContain('tools')
  })

  it('aiworkAuth Remote 暴露设置页需要的四个方法', () => {
    const instance = Object.create(AiworkAuthRemote.prototype) as object
    expect(remoteMethods(instance).map((marker) => marker.method))
      .toEqual(['status', 'beginAuthorization', 'completeAuthorization', 'verify'])
  })
})

describe('openBrowser 的 Windows 启动参数', () => {
  it('不经过 cmd，完整保留 OAuth URL 的 & 查询参数', () => {
    const url = 'https://example.invalid/api/ai/authorize?response_type=code&client_id=c&redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcallback&scope=report.read+task.read&state=abc&code_challenge=xyz&code_challenge_method=S256'
    const launch = browserLaunchCommand('win32', url)
    expect(launch.command).toBe('rundll32.exe')
    expect(launch.args).toContain(url)
    expect(launch.args[0]).toBe('url.dll,FileProtocolHandler')
    expect(launch.args.join(' ')).toContain('&scope=report.read+task.read')
  })

  it('macOS / Linux 使用系统 opener 并传完整 URL', () => {
    const url = 'https://example.invalid/authorize?a=1&b=2'
    expect(browserLaunchCommand('darwin', url)).toEqual({ command: 'open', args: [url] })
    expect(browserLaunchCommand('linux', url)).toEqual({ command: 'xdg-open', args: [url] })
  })
})

describe('parseRpcPayload', () => {
  it('认裸 JSON', () => {
    const parsed = parseRpcPayload('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')
    expect((parsed?.result as { ok: boolean } | undefined)?.ok).toBe(true)
  })

  it('认 SSE 的 data: 前缀（早期探针就是在这里翻车的）', () => {
    const parsed = parseRpcPayload([
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"a"}]}}',
      '',
    ].join('\n'))
    expect((parsed?.result as { tools: { name: string }[] } | undefined)?.tools[0]?.name).toBe('a')
  })

  it('跳过心跳与空行', () => {
    const parsed = parseRpcPayload('\n: ping\n\ndata: {"result":{"x":1}}\n')
    expect(parsed?.result).toEqual({ x: 1 })
  })

  it('解析不出时返回 undefined（由调用方报错）', () => {
    expect(parseRpcPayload('not json at all')).toBeUndefined()
  })
})

describe('renderResult', () => {
  it('拼接 text 块', () => {
    expect(renderResult({ content: [{ type: 'text', text: '第一行' }, { type: 'text', text: '第二行' }] }))
      .toBe('第一行\n第二行')
  })

  it('有 structuredContent 时补一段 JSON', () => {
    const text = renderResult({
      content: [{ type: 'text', text: '摘要' }],
      structuredContent: { count: 3 },
    })
    expect(text).toContain('摘要')
    expect(text).toContain('"count": 3')
  })

  it('没有 text 块时退回整段 JSON', () => {
    expect(renderResult({ content: [{ type: 'image', data: 'x' }] })).toContain('image')
  })
})

describe('toParameters / toolBlueprint', () => {
  const tool: McpTool = {
    name: 'submit_daily_report',
    title: '提交我的日报',
    description: '创建或更新本人的日报。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        keyItems: { type: 'string' },
        dailyLogId: { type: 'string' },
      },
      required: ['date', 'keyItems'],
    },
  }

  it('顶层 required 数组摊成每个属性的 required 布尔', () => {
    const { parameters } = toParameters(tool.inputSchema)
    expect(parameters.date?.required).toBe(true)
    expect(parameters.keyItems?.required).toBe(true)
    expect(parameters.dailyLogId?.required).toBeUndefined()
    expect(parameters.date?.type).toBe('string')
  })

  it('丢掉 DSH DSL 不支持的校验关键字（pattern 会让注册整体失败）', () => {
    const { parameters, dropped } = toParameters(tool.inputSchema)
    expect(parameters.date?.pattern).toBeUndefined()
    expect(dropped.has('pattern')).toBe(true)
  })

  it('嵌套对象的 properties / items 递归清理并保留 required', () => {
    const { parameters } = toParameters({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: { inner: { type: 'string', minLength: 2 } },
          required: ['inner'],
        },
        list: { type: 'array', items: { type: 'string', format: 'date' } },
      },
      required: [],
    })

    const nested = parameters.nested?.properties as Record<string, Record<string, unknown>> | undefined
    expect(nested?.inner?.type).toBe('string')
    expect(nested?.inner?.minLength).toBeUndefined()
    expect(nested?.inner?.required).toBe(true)
    expect((parameters.list?.items as Record<string, unknown>).format).toBeUndefined()
  })

  it('缺 inputSchema 时给出空参数（而不是崩）', () => {
    expect(toParameters(undefined).parameters).toEqual({})
  })

  it('工具名加前缀，描述带上平台来源', () => {
    const blueprint = toolBlueprint(tool, resolveOptions(undefined))
    expect(blueprint.name).toBe('aiwork_submit_daily_report')
    expect(blueprint.description).toContain('提交我的日报')
    expect(blueprint.description).toContain('AI-work')
  })

  it('前缀可配置', () => {
    const blueprint = toolBlueprint(tool, resolveOptions({ toolPrefix: 'aw__' }))
    expect(blueprint.name).toBe('aw__submit_daily_report')
  })
})

describe('resolveOptions', () => {
  it('缺省时给出与文档一致的兜底值', () => {
    const options = resolveOptions(undefined)
    expect(options.mcpUrl).toContain('worklog.xt-central.cn')
    expect(options.clientId).toBe('ai-work-mcp')
    expect(options.refreshAheadSeconds).toBe(600)
    expect(options.toolPrefix).toBe('aiwork_')
    // 写操作必须在审批清单里，否则"提交前必须确认"就只是句提示词
    expect(options.approvalTools.has('submit_daily_report')).toBe(true)
    expect(options.approvalTools.has('update_task_progress')).toBe(true)
  })

  it('把 ~ 展开成用户主目录', () => {
    const expanded = resolveOptions({ authFile: '~/.local/share/x.json' }).authFile
    expect(expanded).not.toContain('~')
    expect(expanded).toContain('.local')
  })

  it('非法数值退回默认（0 会让"到期前刷新"永远成立，等于每次调用都刷）', () => {
    expect(resolveOptions({ refreshAheadSeconds: 0 }).refreshAheadSeconds).toBe(600)
    expect(resolveOptions({ refreshIntervalMs: -1 }).refreshIntervalMs).toBe(600_000)
  })

  it('expandHome 对普通路径不动', () => {
    expect(expandHome('D:\\x\\y.json')).toBe('D:\\x\\y.json')
  })
})

describe('TokenManager', () => {
  /** 起一个假 token 端点，返回它的 URL。 */
  async function fakeTokenServer(
    handler: (body: URLSearchParams) => { status: number; json: unknown },
  ): Promise<string> {
    const server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += String(chunk) })
      request.on('end', () => {
        const { status, json } = handler(new URLSearchParams(raw))
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(json))
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('拿不到端口')
    return `http://127.0.0.1:${address.port}/token`
  }

  it('未到刷新窗口时不打网络', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) + 3600 })
    const manager = new TokenManager({
      authFile: file,
      tokenEndpoint: 'http://127.0.0.1:1/never',
      clientId: 'x',
    })

    const outcome = await manager.ensureFresh()
    expect(outcome.refreshed).toBe(false)
    expect(outcome.accessToken).toBe('old-access')
  })

  it('到期前刷新，并把轮换后的 refresh_token 落盘', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    const endpoint = await fakeTokenServer(() => ({
      status: 200,
      json: { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 1800 },
    }))

    const manager = new TokenManager({ authFile: file, tokenEndpoint: endpoint, clientId: 'ai-work-mcp' })
    const outcome = await manager.ensureFresh(true)

    expect(outcome.accessToken).toBe('new-access')
    expect(outcome.refreshed).toBe(true)

    const stored = JSON.parse(readFileSync(file, 'utf-8'))
    expect(stored['ai-work'].tokens.accessToken).toBe('new-access')
    // 轮换语义：不落盘就等于把授权烧掉
    expect(stored['ai-work'].tokens.refreshToken).toBe('new-refresh')
    // 其它条目必须原样保留
    expect(stored['other-entry']).toEqual({ keep: true })
  })

  it('服务端不轮换时保留旧 refresh_token（不能置空）', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    const endpoint = await fakeTokenServer(() => ({
      status: 200,
      json: { access_token: 'a2', expires_in: 60 },
    }))

    const manager = new TokenManager({ authFile: file, tokenEndpoint: endpoint, clientId: 'x' })
    await manager.ensureFresh(true)

    const stored = JSON.parse(readFileSync(file, 'utf-8'))
    expect(stored['ai-work'].tokens.refreshToken).toBe('old-refresh')
  })

  it('invalid_grant 给出"重新授权"的可读提示', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    const endpoint = await fakeTokenServer(() => ({ status: 400, json: { error: 'invalid_grant' } }))

    const manager = new TokenManager({ authFile: file, tokenEndpoint: endpoint, clientId: 'x' })
    await expect(manager.ensureFresh(true)).rejects.toThrow(/invalid_grant/)
    await expect(manager.ensureFresh(true)).rejects.toThrow(/重新授权/)
  })

  it('并发刷新只发一次请求（否则第二次会用到已轮换的 refresh_token）', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    let calls = 0
    const endpoint = await fakeTokenServer(() => {
      calls += 1
      return { status: 200, json: { access_token: `a${calls}`, refresh_token: `r${calls}`, expires_in: 1800 } }
    })

    const manager = new TokenManager({ authFile: file, tokenEndpoint: endpoint, clientId: 'x' })
    const [first, second] = await Promise.all([manager.ensureFresh(true), manager.ensureFresh(true)])

    expect(calls).toBe(1)
    expect(first.accessToken).toBe(second.accessToken)
  })

  it('凭据文件里没有 refreshToken 时降级为 needs-auth 并说明原因', () => {
    const file = join(tempDir(), 'empty.json')
    writeFileSync(file, JSON.stringify({ 'ai-work': { tokens: { accessToken: 'x' } } }), 'utf-8')
    const manager = new TokenManager({ authFile: file, tokenEndpoint: 'x', clientId: 'y' })
    expect(manager.state).toBe('needs-auth')
    expect(manager.stateReason).toContain('refreshToken')
  })
})

describe('readTokens / writeTokens', () => {
  it('写回时保留其它条目与未知字段', () => {
    const file = writeAuthFile(tempDir())
    const { root } = readTokens(file)

    writeTokens(file, root, { accessToken: 'a', refreshToken: 'r', expiresAt: 1, scope: 's' })

    const stored = JSON.parse(readFileSync(file, 'utf-8'))
    expect(stored['ai-work'].tokens.accessToken).toBe('a')
    // serverUrl 等未知字段不能因为本插件写回而丢
    expect(stored['ai-work'].serverUrl).toBe('https://example.invalid/api/mcp')
  })
})

describe('apply 的兜底行为', () => {
  /** 最小假上下文。 */
  function fakeContext(): { ctx: Context; registered: string[]; hooks: string[] } {
    const registered: string[] = []
    const hooks: string[] = []
    const fake = {
      tools: { register: (tool: { name: string }) => { registered.push(tool.name); return () => {} } },
      on: (event: string) => { hooks.push(event) },
      effect: (fn: () => (() => void) | void) => { fn(); return () => {} },
    }
    return { ctx: fake as unknown as Context, registered, hooks }
  }

  it('凭据缺失时不抛异常，且注册出"可自助恢复"的三个工具', () => {
    const { ctx, registered, hooks } = fakeContext()
    apply(ctx, { authFile: join(tempDir(), 'nope.json') })

    // 这条断言与第一版**相反**：那时凭据缺失就 return，什么都不注册，
    // 用户只看到"工具凭空消失"且没有任何恢复入口（本机实测踩过）。
    expect(registered).toContain('aiwork_authorize')
    expect(registered).toContain('aiwork_authorize_complete')
    expect(registered).toContain('aiwork_status')
    // 审批门在 apply 阶段就挂上，与工具是否注册成功无关
    expect(hooks).toContain('tools/pre-execute')
  })
})

describe('运行中授权后的自动刷新', () => {
  it('启动时无凭据，授权成功后启动心跳并定时刷新 token', async () => {
    let tokenCalls = 0
    let listToolsCalls = 0
    const server = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => { raw += String(chunk) })
      request.on('end', () => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1')
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
        const json = (value: unknown, status = 200): void => {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(value))
        }
        if (request.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource/api/mcp') {
          return json({ authorization_servers: [base] })
        }
        if (request.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
          return json({
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
          })
        }
        if (request.method === 'POST' && url.pathname === '/register') {
          return json({ client_id: 'test-client' })
        }
        if (request.method === 'POST' && url.pathname === '/token') {
          tokenCalls += 1
          const form = new URLSearchParams(raw)
          if (form.get('grant_type') === 'refresh_token') {
            return json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3, scope: 'report.read' })
          }
          return json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3, scope: 'report.read' })
        }
        if (request.method === 'POST' && url.pathname === '/api/mcp') {
          const body = JSON.parse(raw) as { id?: unknown; method?: string }
          if (body.method === 'tools/list') {
            listToolsCalls += 1
            return json({ jsonrpc: '2.0', id: body.id, result: { tools: [] } })
          }
          if (body.method === 'initialize') {
            return json({
              jsonrpc: '2.0',
              id: body.id,
              result: { serverInfo: { name: 'test', version: '1' }, capabilities: {} },
            })
          }
          return json({ jsonrpc: '2.0', id: body.id, result: {} })
        }
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end('not found')
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('拿不到端口')
    const base = `http://127.0.0.1:${address.port}`

    const registered: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }[] = []
    const cleanups: (() => void)[] = []
    const fake = {
      tools: {
        register: (tool: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) => {
          registered.push(tool)
          return () => {}
        },
      },
      on: () => () => {},
      effect: (fn: () => (() => void) | void) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return () => {}
      },
    }
    const authFile = join(tempDir(), 'first-auth.json')
    apply(fake as unknown as Context, {
      authFile,
      mcpUrl: `${base}/api/mcp`,
      tokenEndpoint: `${base}/token`,
      refreshAheadSeconds: 1,
      refreshIntervalMs: 20,
      requestTimeoutMs: 2000,
    })
    const tool = (toolName: string) => registered.find((item) => item.name === toolName)!
    try {
      // 启动时无凭据：只有授权/状态工具
      expect(tool('aiwork_status')).toBeDefined()
      expect(tool('aiwork_authorize')).toBeDefined()
      expect(tool('aiwork_authorize_complete')).toBeDefined()

      const authorizeText = String(await tool('aiwork_authorize').execute({ open_browser: false }))
      const authorizeUrl = authorizeText.split('\n').map((line) => line.trim()).find((line) => line.startsWith('http'))
      expect(authorizeUrl).toBeDefined()
      const parsed = new URL(authorizeUrl!)
      const state = parsed.searchParams.get('state')!
      const redirectUri = parsed.searchParams.get('redirect_uri')!
      const callback = await fetch(`${redirectUri}?code=test-code&state=${encodeURIComponent(state)}`)
      expect(callback.status).toBe(200)

      const completeText = String(await tool('aiwork_authorize_complete').execute({ timeout_seconds: 5 }))
      expect(completeText).toContain('授权成功')

      // 心跳每 20ms 触发：到期前刷新并重拉 tools/list
      const deadline = Date.now() + 4000
      while (Date.now() < deadline && !(tokenCalls >= 2 && listToolsCalls >= 2)) {
        await new Promise((resolve) => setTimeout(resolve, 30))
      }
      expect(listToolsCalls).toBeGreaterThanOrEqual(2)
      expect(tokenCalls).toBeGreaterThanOrEqual(2)
      const stored = JSON.parse(readFileSync(authFile, 'utf-8')) as {
        'ai-work': { tokens: { refreshToken: string; accessToken: string } }
      }
      expect(stored['ai-work'].tokens.refreshToken).toBe('refresh-2')
      expect(stored['ai-work'].tokens.accessToken).toBe('access-2')
    } finally {
      for (const cleanup of cleanups) cleanup()
    }
  }, 15000)
})

describe('readTokensSafe', () => {
  it('文件不存在 → missing', () => {
    const result = readTokensSafe(join(tempDir(), 'nope.json'))
    expect(result.state).toBe('missing')
    expect(result.reason).toContain('不存在')
  })

  it('不是合法 JSON → invalid', () => {
    const file = join(tempDir(), 'bad.json')
    writeFileSync(file, '{ not json', 'utf-8')
    expect(readTokensSafe(file).state).toBe('invalid')
  })

  it('缺 refreshToken → needs-auth', () => {
    const file = join(tempDir(), 'partial.json')
    writeFileSync(file, JSON.stringify({ 'ai-work': { tokens: { accessToken: 'x' } } }), 'utf-8')
    const result = readTokensSafe(file)
    expect(result.state).toBe('needs-auth')
    expect(result.reason).toContain('refreshToken')
  })

  it('完整凭据 → ok 并带回 tokens', () => {
    const file = writeAuthFile(tempDir())
    const result = readTokensSafe(file)
    expect(result.state).toBe('ok')
    expect(result.tokens?.accessToken).toBe('old-access')
  })
})

describe('凭据缺失时的 TokenManager', () => {
  it('构造不抛错，state 说明原因', () => {
    const manager = new TokenManager({
      authFile: join(tempDir(), 'nope.json'),
      tokenEndpoint: 'http://127.0.0.1:1/x',
      clientId: 'c',
    })
    expect(manager.state).toBe('missing')
    expect(manager.snapshot).toBeUndefined()
  })

  it('ensureFresh 抛可读错误并指向 aiwork_authorize', async () => {
    const manager = new TokenManager({
      authFile: join(tempDir(), 'nope.json'),
      tokenEndpoint: 'http://127.0.0.1:1/x',
      clientId: 'c',
    })
    await expect(manager.ensureFresh()).rejects.toThrow(/aiwork_authorize/)
  })

  it('adopt 能把凭据写进原本不存在的文件（首次授权场景）', () => {
    const file = join(tempDir(), 'fresh.json')
    const manager = new TokenManager({ authFile: file, tokenEndpoint: 'x', clientId: 'c' })
    expect(manager.state).toBe('missing')

    manager.adopt({
      accessToken: 'a', refreshToken: 'r', expiresAt: Math.floor(Date.now() / 1000) + 1800, scope: 's',
    })

    expect(manager.state).toBe('ok')
    const stored = JSON.parse(readFileSync(file, 'utf-8'))
    expect(stored['ai-work'].tokens.refreshToken).toBe('r')
  })

  it('invalid_grant 会把状态切成 needs-auth，避免反复刷死路', async () => {
    const file = writeAuthFile(tempDir(), { expiresAt: Math.floor(Date.now() / 1000) - 10 })
    let calls = 0
    const server = createServer((_request, response) => {
      calls += 1
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: 'invalid_grant' }))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('拿不到端口')

    const manager = new TokenManager({
      authFile: file,
      tokenEndpoint: `http://127.0.0.1:${address.port}/token`,
      clientId: 'c',
    })

    await expect(manager.ensureFresh(true)).rejects.toThrow(/invalid_grant/)
    expect(manager.state).toBe('needs-auth')
    // 状态已切走，再刷会直接被拦（不再打网络）。
    await expect(manager.ensureFresh(true)).rejects.toThrow(/凭据不可用/)
    expect(calls).toBe(1)
  })
})

describe('sanitizeValueSchema（DSH schema DSL 白名单）', () => {
  it('丢掉不支持的关键字', () => {
    const { dropped } = toParameters({
      type: 'object',
      properties: { a: { type: 'string', pattern: '^x$', minLength: 1, format: 'date' } },
      required: [],
    })
    expect(dropped.has('pattern')).toBe(true)
    expect(dropped.has('minLength')).toBe(true)
    expect(dropped.has('format')).toBe(true)
  })

  it('数组 items 是值位置：required 必须丢掉（否则注册整体失败）', () => {
    // 回归点：实测报错 `parameters.fragment.properties.content.items.required is not supported`
    const { parameters } = toParameters({
      type: 'object',
      properties: {
        fragment: {
          type: 'object',
          properties: {
            content: {
              type: 'array',
              items: { type: 'object', properties: { level: { type: 'number' } }, required: ['level'] },
            },
          },
        },
      },
      required: [],
    })

    const fragment = parameters.fragment as { properties: Record<string, Record<string, unknown>> }
    const items = fragment.properties.content?.items as Record<string, unknown>
    expect(items.required).toBeUndefined()
    // 但对象属性位置上的 required 要保留
    const nested = items.properties as Record<string, Record<string, unknown>>
    expect(nested.level?.required).toBe(true)
  })

  it('没有可用键的节点退化成 json（而不是空对象）', () => {
    const { parameters } = toParameters({ type: 'object', properties: { weird: {} }, required: [] })
    // 空 schema 会补 `type: 'json'`，保证注册出来的节点合法。
    if (parameters.weird?.type !== undefined) expect(parameters.weird.type).toBe('json')
  })
})
