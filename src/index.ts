/**
 * Host 半边：把 AI-work 的远程 MCP 工具接进 DSH，并自己管 OAuth。
 *
 * 为什么不用官方的 `@deepseek-ai/dsh-mcp-client`：
 *   它只接受**静态** `Authorization` 头，不认识 OAuth。而 AI-work 的 access token
 *   只活 30 分钟、refresh_token 每次刷新都轮换。用静态头的结果是：配一次只能用
 *   半小时，然后整条链路静默失效（`failOnStartupError` 默认 false，工具直接不出现）。
 *
 * 本插件把刷新放在进程内：
 *   * 启动时 + 每 `refreshIntervalMs` 检查一次，到期前 `refreshAheadSeconds` 就换新；
 *   * 收到 401 立即强制刷新并重试一次；
 *   * 每次刷新**原子落盘** refresh_token（轮换语义下，不落盘等于烧掉授权）。
 *
 * 另一处刻意设计：**写操作走 DSH 的审批门**（`tools/pre-execute` 返回 `ask`）。
 * 「提交日报前必须人工确认」落到执行面，模型漏读提示词也绕不过去。
 *
 * 硬约定：`name` / `inject` / `apply` 必须具名导出；schema 默认值不会折进 config。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Config, resolveOptions, type Options, type PluginConfig } from './config.js'
import { McpHttpClient, renderResult, type McpTool } from './mcp.js'
import { TokenManager } from './oauth.js'
import {
  AiworkAuthRemote,
  type AiworkAuthActions,
  type AiworkStatusView,
  type AiworkVerifyView,
} from './remote.js'
import {
  beginAuthorization,
  browserLaunchCommand,
  discoverEndpoints,
  exchangeCode,
  openBrowser,
  type PendingAuthorization,
} from './authorize.js'

/** Loader 条目的显示名。 */
export const name = 'yxl-dsh-ai-work-mcp'

/** 需要的服务；DSH 等它们就绪后才执行 apply。 */
export const inject = ['tools']

export { Config }
export type { PluginConfig }
export { expandHome, resolveOptions, DEFAULT_MCP_URL, DEFAULT_TOKEN_ENDPOINT } from './config.js'
export { McpError, McpHttpClient, parseRpcPayload, renderResult } from './mcp.js'
export type { McpTool, McpCallResult, McpContent } from './mcp.js'
export { TokenManager, readTokens, readTokensSafe, writeTokens } from './oauth.js'
export type { StoredTokens, RefreshOutcome, TokenOptions, AuthState } from './oauth.js'
export {
  beginAuthorization,
  browserLaunchCommand,
  discoverEndpoints,
  exchangeCode,
  openBrowser,
  protectedResourceMetadataUrl,
  registerClient,
} from './authorize.js'
export type { TokenSet, PendingAuthorization } from './authorize.js'
export type {
  AiworkAuthActions,
  AiworkAuthorizeView,
  AiworkCompleteView,
  AiworkStatusView,
  AiworkVerifyView,
} from './remote.js'

/** 凭据不可用时也一律注册的工具名（它们不依赖 token）。 */
export const AUTH_TOOL_AUTHORIZE = 'aiwork_authorize'
/** 收敛授权结果（第二段）。 */
export const AUTH_TOOL_AUTHORIZE_COMPLETE = 'aiwork_authorize_complete'
/** 凭据/连接状态自检。 */
export const AUTH_TOOL_STATUS = 'aiwork_status'

/**
 * DSH 的 value schema DSL **认识**的键。
 *
 * 为什么必须白名单化：MCP 给的是完整 JSON Schema，里面有 `pattern`、`format`、
 * `minLength`、`maximum` 这类**校验关键字**，而 DSH 的 DSL 不支持它们——实测
 * 直接搬运会让整条工具注册失败：
 *   `unsupported JSON schema: parameters.date.pattern is not supported by the value schema DSL`
 * 白名单是"宁可少给约束，也不让工具注册不上"：真正的校验在 MCP 服务端那边，
 * 这里少一个 `pattern` 只影响本地预校验，不影响正确性。
 */
const SUPPORTED_VALUE_KEYS = new Set([
  'type',
  'description',
  'title',
  'default',
  'examples',
  'enum',
  'const',
  'oneOf',
  'items',
  'properties',
  'additionalProperties',
])

/**
 * 递归清理一个 JSON Schema 节点，只留下 DSH DSL 支持的键。
 *
 * ⚠️ 关键细节：`required` **只在参数属性位置合法**，不能出现在值位置（尤其是
 * 数组的 `items` 里）。第一版无条件保留它，结果 6 个工具注册失败：
 *   `unsupported JSON schema: parameters.fragment.properties.content.items.required ...`
 * 所以用 `isProperty` 区分位置：只有属性位置的 `required: true` 才保留。
 * @param schema - 服务端给的 schema 节点。
 * @param dropped - 收集被丢掉的键名（去重后用日志报出来）。
 * @param isProperty - 当前节点是否处于"参数属性"位置。
 * @returns 清理后的节点。
 */
export function sanitizeValueSchema(
  schema: unknown,
  dropped: Set<string> = new Set(),
  isProperty = false,
): Record<string, unknown> {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    // 无类型或非法节点：退化成"任意 JSON"，至少保证结构合法。
    return { type: 'json' }
  }

  const source = schema as Record<string, unknown>
  const result: Record<string, unknown> = {}

  /**
   * 取本节点用**数组形式**声明的必需子字段名（JSON Schema 的 `required: [...]`）。
   *
   * ⚠️ 两个坑：
   *   1. 必须**先扫描**再遍历属性——对象字面量的键顺序不保证，实测 `properties`
   *      常常排在 `required` 前面，边遍历边填会在子属性已生成之后才拿到必需项；
   *   2. **不要按位置短路**（第一版写了 `if (!asProperty) return`，于是
   *      `items` 那一层的 required 永远收不到）。数组形式本身不会让注册失败——
   *      它只在 `properties` 分支被消费，值位置没有子属性可标，自然什么也不做。
   * @param node - 当前节点。
   * @returns 必需子字段名集合。
   */
  function collectRequired(node: Record<string, unknown>): Set<string> {
    const declared = node.required
    return Array.isArray(declared) ? new Set(declared.map((item) => String(item))) : new Set()
  }

  const requiredNames = collectRequired(source)

  for (const [key, value] of Object.entries(source)) {
    if (key === 'required') {
      // 位置感知：
      //   * 属性位置的 `true`（DSH 的写法）→ 保留；
      //   * 属性位置的**数组**（JSON Schema 的写法，嵌套对象里很常见）→ 已在上面的
      //     预扫描里取到，在 `properties` 分支摊平成子属性的 `required: true`；
      //   * 值位置（数组 items 等）→ 一律丢弃，带上会让注册整体失败。
      if (!isProperty) dropped.add('required')
      else if (value === true) result.required = true
      continue
    }

    if (!SUPPORTED_VALUE_KEYS.has(key)) {
      dropped.add(key)
      continue
    }

    if (key === 'properties' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const nested: Record<string, unknown> = {}
      for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
        // 对象内部的每个子字段同样是"参数属性"位置。
        const sanitized = sanitizeValueSchema(child, dropped, true)
        if (requiredNames.has(name)) sanitized.required = true
        nested[name] = sanitized
      }
      result.properties = nested
      continue
    }

    if (key === 'items') {
      // 数组元素是**值**位置，不能带 required（会直接让注册失败）。
      result.items = sanitizeValueSchema(value, dropped, false)
      continue
    }

    result[key] = value
  }

  // 没有任何可用键时给个兜底，避免注册出一个空 schema 节点。
  if (Object.keys(result).length === 0) return { type: 'json' }
  return result
}

/**
 * 把 MCP 的 JSON Schema 入参转成 DSH 的 `parameters` 形状。
 *
 * 两步：**位置感知的清理**（DSH DSL 不支持的关键字、以及位置不对的 `required`
 * 都会让注册失败）+ **required 摊平**（MCP 的顶层 `required: string[]` →
 * 每个属性的 `required: boolean`）。
 * @param schema - MCP 工具声明的 inputSchema。
 * @returns DSH 的 parameters 对象与被丢弃的关键字。
 */
export function toParameters(schema: McpTool['inputSchema']): {
  parameters: Record<string, Record<string, unknown>>
  dropped: Set<string>
} {
  const required = new Set(schema?.required ?? [])
  const dropped = new Set<string>()
  const parameters: Record<string, Record<string, unknown>> = {}

  // MCP 的 inputSchema 是一个 JSON Schema 对象：参数表在它的 `properties` 里，
  // 必需项在它的 `required` 数组里。**别把顶层 schema 本身当参数表**——
  // 那样会注册出 `type`/`properties`/`required` 三个假参数（实测踩过）。
  const properties = schema?.properties

  if (properties === undefined || properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
    // 少数工具声明成"无参数"或给了非对象 schema：注册成无参工具，而不是报错。
    return { parameters, dropped }
  }

  for (const [key, rawSchema] of Object.entries(properties as Record<string, unknown>)) {
    const sanitized = sanitizeValueSchema(rawSchema, dropped, true)
    if (required.has(key)) sanitized.required = true
    parameters[key] = sanitized
  }

  return { parameters, dropped }
}

/**
 * 组装一个 MCP 工具对应的 DSH 工具载荷。
 *
 * 拆出来是为了能在测试里断言"注册出来的形状对不对"，不必真连一次 MCP。
 * @param tool - MCP 工具。
 * @param options - 生效配置。
 * @returns `defineTool` 需要的字段（不含 execute）。
 */
export function toolBlueprint(tool: McpTool, options: Options): {
  name: string
  description: string
  parameters: Record<string, Record<string, unknown>>
  dropped: Set<string>
} {
  const title = tool.title !== undefined && tool.title.length > 0 ? `（${tool.title}）` : ''
  const description = tool.description ?? `AI-work 工具 ${tool.name}`
  const { parameters, dropped } = toParameters(tool.inputSchema)

  return {
    name: `${options.toolPrefix}${tool.name}`,
    description:
      `${description}${title}` +
      '【来源】AI-work 平台（远程 MCP）。只读工具可直接调用；写操作执行前会弹确认，需要用户批准。',
    parameters,
    dropped,
  }
}

/**
 * 注册 `yxl-dsh-ai-work-mcp` 插件。
 * @param ctx - 插件上下文（提供 `tools`）。
 * @param config - 部署配置。
 */
export function apply(ctx: Context, config: Partial<PluginConfig> | undefined): void {
  const options = resolveOptions(config)

  /** 已注册工具的 disposer；重连后重新注册前先撤旧的。 */
  let disposers: (() => void)[] = []

  /**
   * 注册一个工具并记住它的 disposer。
   *
   * `ctx.tools.register` 在真实 DSH 里返回 disposer 函数，但**假上下文（冒烟脚本的
   * Proxy）可能返回 undefined**——无条件当函数调用会抛 `dispose is not a function`，
   * 表现为"插件加载失败"（本机实测踩过）。这里只收真函数，其余忽略。
   * @param tool - `defineTool` 的产物。
   */
  const registerTool = (tool: ReturnType<typeof defineTool>): void => {
    const disposer = ctx.tools.register(tool) as unknown
    if (typeof disposer === 'function') disposers.push(disposer as () => void)
  }

  /** 撤掉所有已注册的 MCP 工具。 */
  const disposeTools = (): void => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // 卸载失败不该影响后续重连。
      }
    }
    disposers = []
  }

  // **构造不再抛错**：凭据缺失是正常状态（首次使用 / 授权失效）。插件照常加载，
  // 至少把 aiwork_authorize / aiwork_status 摆出来，否则用户只会看到"工具凭空消失"。
  const tokens = new TokenManager({
    authFile: options.authFile,
    authKey: options.authKey,
    tokenEndpoint: options.tokenEndpoint,
    clientId: options.clientId,
    scope: options.scope,
    serverUrl: options.mcpUrl,
    refreshAheadSeconds: options.refreshAheadSeconds,
  })

  /** 进行中的授权（一次只允许一个，避免多个回调服务抢端口）。 */
  let pending: (PendingAuthorization & { startedAt: number }) | undefined

  /** 定时刷新/重连心跳（凭据就绪后才启动；启动后保持幂等）。 */
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined

  const refreshAfterUnauthorized = async (): Promise<boolean> => {
    try {
      const outcome = await tokens.ensureFresh(true)
      console.warn(
        `[yxl-dsh-ai-work-mcp] 收到 401，已强制刷新 token（新到期 ${new Date(outcome.expiresAt * 1000).toLocaleString()}）`,
      )
      return true
    } catch (error) {
      console.error(`[yxl-dsh-ai-work-mcp] 401 后刷新失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  const makeClient = (): McpHttpClient => new McpHttpClient({
    url: options.mcpUrl,
    timeoutMs: options.requestTimeoutMs,
    getToken: async () => (await tokens.ensureFresh()).accessToken,
    onUnauthorized: refreshAfterUnauthorized,
  })

  const client = makeClient()

  /** 开始一次重新授权（注册 client、起回调、开浏览器）。 */
  const startAuthorization = async (open: boolean): Promise<PendingAuthorization> => {
    // 旧的那次先关掉：回调服务只能有一个占着端口。
    pending?.close()

    const endpoints = await discoverEndpoints(options.mcpUrl)
    const created = await beginAuthorization({
      mcpUrl: options.mcpUrl,
      registrationEndpoint: endpoints.registrationEndpoint,
      authorizationEndpoint: endpoints.authorizationEndpoint,
      tokenEndpoint: endpoints.tokenEndpoint,
      clientName: 'dsh yxl-dsh-ai-work-mcp',
      scope: options.scope,
    })

    pending = { ...created, startedAt: Date.now() }
    if (open) openBrowser(created.url)
    return created
  }

  /** 收 Cаllback 结果并落盘。 */
  const finishAuthorization = async (timeoutMs: number): Promise<{ ok: boolean; message: string }> => {
    const active = pending
    if (active === undefined) {
      return { ok: false, message: '当前没有进行中的授权。请先调用 aiwork_authorize。' }
    }

    const endpoints = await discoverEndpoints(options.mcpUrl)

    let code: string
    try {
      code = await Promise.race([
        active.code,
        new Promise<string>((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs)
          timer.unref?.()
        }),
      ])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message === 'TIMEOUT') {
        return {
          ok: false,
          message:
            `还没收到浏览器回调（已等 ${Math.round(timeoutMs / 1000)} 秒）。` +
            '请确认浏览器里已完成授权；完成后再次调用本工具即可。授权链接 10 分钟内有效。',
        }
      }
      active.close()
      pending = undefined
      return { ok: false, message: `授权失败：${message}` }
    }

    try {
      const set = await exchangeCode(endpoints.tokenEndpoint, {
        code,
        verifier: active.verifier,
        redirectUri: active.redirectUri,
        clientId: active.clientId,
      })

      if (set.refreshToken.length === 0) {
        return { ok: false, message: '服务端没有返回 refresh_token，无法长期使用；请重跑 aiwork_authorize。' }
      }

      // 落盘 + 接管，走的是刷新那条同一条（原子）路径。
      tokens.adopt({
        accessToken: set.accessToken,
        refreshToken: set.refreshToken,
        expiresAt: set.expiresAt,
        scope: set.scope.length > 0 ? set.scope : options.scope,
      })

      active.close()
      pending = undefined

      // 首次使用或重新授权都可能发生在"启动时凭据不可用"的分支里：
      // 这里把定时刷新/重连心跳补起来，否则只能在下次调用工具时被动刷新。
      startHeartbeat()

      // 拿到凭据后立刻把 MCP 工具拉起来，用户不用再做别的。
      void registerAll().catch((error: unknown) => {
        console.error(`[yxl-dsh-ai-work-mcp] 授权后注册工具失败：${error instanceof Error ? error.message : String(error)}`)
      })

      return {
        ok: true,
        message:
          `✅ 授权成功，凭据已写入 ${options.authFile}（有效期 ${set.expiresIn} 秒，插件会自动刷新）。` +
          '正在注册 AI-work 工具，稍后即可使用。',
      }
    } catch (error) {
      active.close()
      pending = undefined
      return { ok: false, message: `换取 token 失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  /** DSH 公开名 → MCP 原始名，供审批门反查（前缀可配置，所以不能靠字符串裁剪）。 */
  const toolNameMap = new Map<string, string>()

  /** 授权/状态类工具名：它们不受审批门约束（本身就是"请用户确认"的动作）。 */
  const authToolNames = new Set([AUTH_TOOL_AUTHORIZE, AUTH_TOOL_AUTHORIZE_COMPLETE, AUTH_TOOL_STATUS])

  /**
   * 注册三个**不依赖 token** 的工具。
   *
   * 为什么要单独注册：凭据失效时其余 24 个工具都不可用，若一个都不注册，
   * 用户看到的是"工具凭空消失"，没有任何自助恢复的入口（本机实测踩过）。
   * 这三个工具直接把"重新授权 / 看状态"摆到模型面前。
   */
  const registerAuthTools = (): void => {
    registerTool(defineTool({
      name: AUTH_TOOL_AUTHORIZE,
      description:
        '重新授权 AI-work（OAuth 授权码 + PKCE）。返回一条授权 URL 并在浏览器里打开；' +
        '用户在浏览器完成登录后，再调用 aiwork_authorize_complete 收尾。' +
        '当 aiwork_* 工具报"凭据不可用/已作废"时用它。',
      parameters: {
        open_browser: {
          type: 'boolean',
          description: '是否自动打开浏览器（默认 true）；无法自动打开时仍会返回 URL 供手工点击。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const open = (args as { open_browser?: boolean }).open_browser !== false
        const created = await startAuthorization(open)

        return [
          '已发起 AI-work 授权，请在浏览器完成登录确认：',
          '',
          created.url,
          '',
          `回调监听：${created.redirectUri}`,
          '完成后调用 `aiwork_authorize_complete` 收尾（链接 10 分钟内有效）。',
          '若浏览器没有自动打开，请手工复制上面的 URL。',
        ].join('\n')
      },
    }))

    registerTool(defineTool({
      name: AUTH_TOOL_AUTHORIZE_COMPLETE,
      description:
        '收敛 AI-work 授权结果：等浏览器回调、换取 token 并落盘，随后自动注册全部 AI-work 工具。' +
        '需先调用 aiwork_authorize 拿到授权链接并由用户在浏览器完成。',
      parameters: {
        timeout_seconds: {
          type: 'number',
          description: '最多等待多少秒（默认 60）。超时不算失败——授权链接仍有效，稍后再调本工具即可。',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const seconds = (args as { timeout_seconds?: number }).timeout_seconds
        const timeoutMs = typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
          ? Math.min(seconds, 300) * 1000
          : 60_000

        const result = await finishAuthorization(timeoutMs)
        return result.message
      },
    }))

    registerTool(defineTool({
      name: AUTH_TOOL_STATUS,
      description:
        '查看 AI-work 连接状态：凭据是否可用、access token 还有多久过期、' +
        '已注册多少工具、刷新参数。排查"工具没出现/调用失败"时先看它。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() {
        const snapshot = tokens.snapshot
        const registeredTools = toolNameMap.size

        return [
          '📡 AI-work MCP 状态',
          `- 端点：${options.mcpUrl}`,
          `- 凭据：${tokens.state}${tokens.stateReason !== undefined ? `（${tokens.stateReason}）` : ''}`,
          `- 凭据文件：${options.authFile}`,
          snapshot === undefined
            ? '- access token：（无）'
            : `- access token：${snapshot.accessToken.slice(0, 4)}…${snapshot.accessToken.slice(-4)}，` +
              `到期 ${new Date(snapshot.expiresAt * 1000).toLocaleString()}（还有 ${tokens.secondsToExpiry} 秒）`,
          `- 刷新策略：到期前 ${options.refreshAheadSeconds} 秒刷新，心跳 ${options.refreshIntervalMs / 1000} 秒`,
          `- 已注册 MCP 工具：${registeredTools} 个`,
          `- 审批门：${options.approvalTools.size} 个写操作需人工确认，未列出的按 ${options.unknownToolPolicy}`,
          pending !== undefined ? '- 进行中的授权：有（等回调）' : '',
          tokens.state === 'ok'
            ? ''
            : '\n⚠️ 凭据不可用，AI-work 工具暂时不可用。调用 `aiwork_authorize` 重新授权。',
        ].filter((line) => line.length > 0).join('\n')
      },
    }))
  }

  /**
   * 连一次 MCP 并把工具注册进 DSH。
   * @returns 注册到的工具数。
   */
  const registerAll = async (): Promise<number> => {
    const info = await client.initialize()
    const tools = await client.listTools()

    // 只撤掉 MCP 工具，**保留**授权/状态三个工具——它们在凭据失效时是唯一的救济入口。
    disposeTools()
    toolNameMap.clear()
    registerAuthTools()

    /** 所有工具累计被丢弃的 JSON Schema 关键字，最后汇总报一次。 */
    const droppedAll = new Set<string>()

    for (const tool of tools) {
      const blueprint = toolBlueprint(tool, options)
      toolNameMap.set(blueprint.name, tool.name)
      for (const key of blueprint.dropped) droppedAll.add(key)

      registerTool(defineTool({
        name: blueprint.name,
        description: blueprint.description,
        parameters: blueprint.parameters as never,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args) {
          const result = await client.callTool(tool.name, (args ?? {}) as Record<string, unknown>)
          // MCP 的 `isError` 是业务失败：必须抛，不能当正常结果返回——
          // 否则模型会把"提交失败"读成"提交成功"。
          if (result.isError === true) {
            throw new Error(`AI-work 工具 ${tool.name} 返回失败：${renderResult(result)}`)
          }
          return renderResult(result)
        },
      }))
    }

    const serverInfo = info.serverInfo as { name?: string; version?: string } | undefined
    console.log(
      `[yxl-dsh-ai-work-mcp] 已注册 ${tools.length} 个工具` +
      `${serverInfo?.name !== undefined ? `（服务端 ${serverInfo.name} ${serverInfo.version ?? ''}）` : ''}` +
      `；审批门覆盖 ${options.approvalTools.size} 个写操作`,
    )
    // `required` 不算"被丢弃"：顶层 `required: [...]` 会被**摊平**成每个属性的
    // `required: true`（正常转换），只有值位置上多余的才真正丢掉。
    droppedAll.delete('required')
    if (droppedAll.size > 0) {
      // 明确说出来：这些约束 DSH 的 DSL 表达不了，校验仍在服务端。
      console.log(
        `[yxl-dsh-ai-work-mcp] 已丢弃 DSH 不支持的 schema 关键字：${[...droppedAll].sort().join(', ')}` +
        '（本地不做这些预校验，服务端仍会校验）',
      )
    }
    return tools.length
  }

  /** 停止定时刷新/重连心跳。 */
  const stopHeartbeat = (): void => {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  /**
   * 启动定时刷新/重连心跳（幂等；registerTools=false 时不启动）。
   *
   * 在启动时凭据已就绪的分支，以及运行中授权成功后的分支都会调用；
   * 避免"先无凭据启动、后授权成功"时漏掉后台自动刷新。
   */
  function startHeartbeat(): void {
    if (!options.registerTools || heartbeatTimer !== undefined) return
    heartbeatTimer = setInterval(() => {
      void (async () => {
        // 凭据失效后不必反复刷（会一直 invalid_grant），等用户重新授权。
        if (tokens.state !== 'ok') return

        try {
          await tokens.ensureFresh()
        } catch (error) {
          console.error(`[yxl-dsh-ai-work-mcp] 定时刷新失败：${error instanceof Error ? error.message : String(error)}`)
        }
        try {
          await registerAll()
        } catch (error) {
          console.error(`[yxl-dsh-ai-work-mcp] 定时重连失败：${error instanceof Error ? error.message : String(error)}`)
        }
      })()
    }, options.refreshIntervalMs)
    // 别让定时器把进程钉住（harness 退出时要能干净结束）。
    heartbeatTimer.unref?.()
  }

  /** 给设置页用的状态快照（不含完整 token）。 */
  const authStatusView = (): AiworkStatusView => {
    const snapshot = tokens.snapshot
    return {
      state: tokens.state,
      reason: tokens.stateReason ?? null,
      expiresAt: snapshot?.expiresAt ?? null,
      expiresInSeconds: snapshot === undefined ? null : tokens.secondsToExpiry,
      tokenHint: snapshot === undefined || snapshot.accessToken.length === 0
        ? null
        : `${snapshot.accessToken.slice(0, 4)}…${snapshot.accessToken.slice(-4)}`,
      authFile: options.authFile,
      mcpUrl: options.mcpUrl,
      refreshAheadSeconds: options.refreshAheadSeconds,
      refreshIntervalMs: options.refreshIntervalMs,
      heartbeatActive: heartbeatTimer !== undefined,
      registeredTools: toolNameMap.size,
      pendingAuthorization: pending !== undefined,
      approvalToolCount: options.approvalTools.size,
      unknownToolPolicy: options.unknownToolPolicy,
    }
  }

  /**
   * 用当前凭据实际请求一次 MCP（initialize + tools/list），不是只看本地到期时间。
   * 失败原因会返回给设置页，不抛到界面上变成无声错误。
   */
  const verifyConnection = async (): Promise<AiworkVerifyView> => {
    const started = Date.now()
    try {
      const verifier = makeClient()
      const info = await verifier.initialize()
      const tools = await verifier.listTools()
      const serverName = (info.serverInfo as { name?: unknown } | undefined)?.name
      return {
        ok: true,
        message:
          `令牌有效，MCP 连接正常` +
          `${typeof serverName === 'string' && serverName.length > 0 ? `（${serverName}）` : ''}`,
        durationMs: Date.now() - started,
        toolCount: tools.length,
        status: authStatusView(),
      }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - started,
        toolCount: 0,
        status: authStatusView(),
      }
    }
  }

  const authActions: AiworkAuthActions = {
    status: authStatusView,
    beginAuthorization: async (open) => {
      const created = await startAuthorization(open === true)
      return { url: created.url, redirectUri: created.redirectUri }
    },
    completeAuthorization: async (timeoutSeconds) => {
      const seconds = typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
        ? Math.min(Math.floor(timeoutSeconds), 300)
        : 60
      const result = await finishAuthorization(seconds * 1000)
      return { ok: result.ok, message: result.message, status: authStatusView() }
    },
    verify: verifyConnection,
  }

  // 真实 Cordis 上下文里注册给设置页的 Remote；单元测试的假上下文不需要它。
  const mountPlugin = (ctx as unknown as { plugin?: (plugin: unknown, config?: unknown) => unknown }).plugin
  if (typeof mountPlugin === 'function') {
    mountPlugin.call(ctx, AiworkAuthRemote, authActions)
  }

  // 审批门：按 MCP 原始名判断，前缀改了也不会漏判。
  ctx.on('tools/pre-execute', async (exec, next) => {
    // 授权/状态工具不拦：它们本身就是"请用户确认"的动作，再问一次纯属噪声。
    if (authToolNames.has(exec.name)) return next()

    const rawName = toolNameMap.get(exec.name)
    if (rawName === undefined) return next()

    if (options.approvalTools.has(rawName)) {
      return { kind: 'ask', reason: `AI-work 写操作 ${rawName}：请确认后再执行` }
    }
    if (options.unknownToolPolicy === 'ask') {
      return { kind: 'ask', reason: `AI-work 工具 ${rawName} 不在审批清单里，按保守策略先询问` }
    }
    return next()
  })

  ctx.effect(() => {
    const snapshot = tokens.snapshot
    console.log(
      `[yxl-dsh-ai-work-mcp] loaded (endpoint: ${options.mcpUrl}, 凭据 ${tokens.state}` +
      `${snapshot !== undefined ? `，token 到期 ${new Date(snapshot.expiresAt * 1000).toLocaleString()}` : ''}，` +
      `提前 ${options.refreshAheadSeconds}s 刷新，心跳 ${options.refreshIntervalMs / 1000}s)`,
    )

    if (!options.registerTools) {
      console.warn('[yxl-dsh-ai-work-mcp] registerTools=false：本次不连接、不注册工具')
      return () => {}
    }

    // 授权/状态工具**无条件**注册：凭据坏了它们是唯一的自助恢复入口。
    registerAuthTools()

    if (tokens.state !== 'ok') {
      console.warn(
        `[yxl-dsh-ai-work-mcp] 凭据不可用（${tokens.state}${tokens.stateReason !== undefined ? `：${tokens.stateReason}` : ''}）；` +
        '只注册了 aiwork_authorize / aiwork_authorize_complete / aiwork_status。' +
        '调用 aiwork_authorize 即可重新授权。',
      )
      return () => {
        stopHeartbeat()
        pending?.close()
        pending = undefined
        disposeTools()
      }
    }

    // 启动即连一次；失败不阻塞插件加载（可能只是 token 过期，去刷新/重授权即可）。
    void registerAll().catch((error: unknown) => {
      console.error(`[yxl-dsh-ai-work-mcp] 连接/注册失败：${error instanceof Error ? error.message : String(error)}`)
    })

    // 心跳：刷新 token + 重新拉工具列表（服务端能力变化要跟上）。
    startHeartbeat()

    return () => {
      stopHeartbeat()
      pending?.close()
      pending = undefined
      disposeTools()
    }
  }, 'yxl-dsh-ai-work-mcp: mcp lifecycle')
}
