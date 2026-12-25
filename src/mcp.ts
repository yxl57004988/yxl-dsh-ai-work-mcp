/**
 * MCP（Model Context Protocol）客户端：Streamable HTTP 上的 JSON-RPC 2.0。
 *
 * 为什么自己实现而不用 `@modelcontextprotocol/sdk`：
 *   1. 那是 `@deepseek-ai/dsh-mcp-client` 的**传递**依赖，不在本插件的
 *      node_modules 里；要引它就得把 SDK 加进 dependencies，多一份版本耦合。
 *   2. 本插件只用到三个方法（`initialize` / `tools/list` / `tools/call`），
 *      Streamable HTTP 这层就是「POST JSON、可能回 SSE」，自己写不到 80 行，
 *      还能把 401 与 OAuth 提示原样暴露出来（这正是本插件存在的理由）。
 *
 * 协议要点（对着真实服务端实测的）：
 *   * 请求头必须带 `Accept: application/json, text/event-stream`；
 *   * 响应可能是 `application/json`（裸 JSON），也可能是 `text/event-stream`
 *     （每行 `data: {...}`）；**必须都认**，否则会像早期探针那样"拿到了却解析不出"；
 *   * 可能返回 `mcp-session-id`，后续请求要带上；本服务端实测**无 session**（无状态），
 *     所以 session 头是"有就带、没有就算"。
 *
 * @module
 */

/** MCP 工具的描述与入参 schema（服务端原样给的）。 */
export interface McpTool {
  /** 工具名（服务端原始名，如 `get_my_daily_context`）。 */
  name: string
  /** 人类可读标题。 */
  title?: string
  /** 模型可见说明。 */
  description?: string
  /** JSON Schema 形式的入参定义。 */
  inputSchema?: {
    type?: string
    properties?: Record<string, unknown>
    required?: string[]
    [key: string]: unknown
  }
}

/** `tools/call` 的返回内容块。 */
export interface McpContent {
  type: string
  text?: string
  [key: string]: unknown
}

/** `tools/call` 的结果。 */
export interface McpCallResult {
  content?: McpContent[]
  /** 业务层失败标记；为 true 时应当视为**调用失败**而不是正常结果。 */
  isError?: boolean
  structuredContent?: unknown
  [key: string]: unknown
}

/** 调用过程中出现的可读错误。 */
export class McpError extends Error {
  /** HTTP 状态码；非 HTTP 层错误时为 undefined。 */
  readonly status: number | undefined
  /** 服务端给的 OAuth 挑战信息（`WWW-Authenticate`），用于判断该不该刷新 token。 */
  readonly challenge: string | undefined

  /**
   * @param message - 面向人的说明。
   * @param options - 状态码与挑战头。
   */
  constructor(message: string, options: { status?: number; challenge?: string } = {}) {
    super(message)
    this.name = 'McpError'
    this.status = options.status
    this.challenge = options.challenge
  }
}

/** 构造客户端所需的参数。 */
export interface McpClientOptions {
  /** MCP 端点。 */
  url: string
  /** 取当前 access token；每次请求都会调一次，所以刷新后自动生效。 */
  getToken: () => Promise<string>
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number
  /**
   * 收到 401 时的回调：返回 true 表示"已经换了新 token，可以重试一次"。
   * 不提供或返回 false 时，401 直接抛错。
   */
  onUnauthorized?: () => Promise<boolean>
}

/**
 * 把可能带 SSE 前缀的响应体解析成 JSON-RPC 对象。
 * @param text - 响应原文。
 * @returns 解析出的对象；解析不出返回 undefined。
 */
export function parseRpcPayload(text: string): Record<string, unknown> | undefined {
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line.length === 0) continue

    // SSE 行形如 `data: {...}`；也有服务端直接回裸 JSON。
    const candidate = line.startsWith('data:') ? line.slice(5).trim() : line
    if (!candidate.startsWith('{')) continue

    try {
      return JSON.parse(candidate) as Record<string, unknown>
    } catch {
      // 多行 JSON 或心跳行：继续找下一行。
    }
  }
  return undefined
}

/**
 * 把 MCP 结果里的人类可读文本拼出来。
 *
 * 优先用 `content` 里的 text 块；没有文本时退回整段 JSON（例如服务端只给
 * `structuredContent`）。这样模型至少能看到原始内容，而不是一句空白。
 * @param result - `tools/call` 的结果。
 * @returns 面向模型的文本。
 */
export function renderResult(result: McpCallResult): string {
  const texts = (result.content ?? [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text as string)

  if (texts.length > 0) {
    const joined = texts.join('\n')
    // 有些服务端把结构化结果塞在文本里，也有的两边都给；有 structuredContent 时补一小段。
    return result.structuredContent === undefined
      ? joined
      : `${joined}\n\n结构化结果：\n${JSON.stringify(result.structuredContent, null, 2)}`
  }

  return JSON.stringify(result, null, 2)
}

/** 一次 MCP 会话（连接语义上是无状态的，这里只是复用配置）。 */
export class McpHttpClient {
  private readonly options: McpClientOptions
  private sessionId: string | undefined
  private requestId = 0

  /**
   * @param options - 端点、token 提供者与超时。
   */
  constructor(options: McpClientOptions) {
    this.options = options
  }

  /**
   * 发一次 JSON-RPC 请求。
   * @param method - 方法名。
   * @param params - 参数。
   * @param retryOn401 - 内部用：401 换过 token 后只重试一次。
   * @returns `result` 字段的内容。
   */
  private async request<T>(
    method: string,
    params: Record<string, unknown>,
    retryOn401 = true,
  ): Promise<T> {
    const token = await this.options.getToken()
    this.requestId += 1

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2025-06-18',
    }
    if (this.sessionId !== undefined) headers['mcp-session-id'] = this.sessionId

    let response: Response
    try {
      response = await fetch(this.options.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: this.requestId, method, params }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      })
    } catch (error) {
      throw new McpError(
        `请求 ${method} 失败（连不上或超时）：${error instanceof Error ? error.message : String(error)}`,
      )
    }

    if (response.status === 401 && retryOn401 && this.options.onUnauthorized !== undefined) {
      const refreshed = await this.options.onUnauthorized()
      if (refreshed) return await this.request<T>(method, params, false)
    }

    const text = await response.text()

    if (!response.ok) {
      throw new McpError(
        `${method} 返回 HTTP ${response.status}：${text.slice(0, 300)}`,
        {
          status: response.status,
          // `headers.get` 返回 `string | null`，而 McpError 要 `string | undefined`。
          ...(response.headers.get('www-authenticate') !== null
            ? { challenge: response.headers.get('www-authenticate') as string }
            : {}),
        },
      )
    }

    const session = response.headers.get('mcp-session-id')
    if (session !== null) this.sessionId = session

    const payload = parseRpcPayload(text)
    if (payload === undefined) {
      throw new McpError(`${method} 的响应无法解析：${text.slice(0, 200)}`)
    }

    // JSON-RPC 层错误要显式抛出：MCP 用 error 对象表达"调用没成功"，
    // 当成正常结果返回会让模型以为拿到了数据。
    const rpcError = payload.error as { message?: string; code?: number } | undefined
    if (rpcError !== undefined) {
      throw new McpError(`${method} 返回错误 ${rpcError.code ?? ''}：${rpcError.message ?? '(无说明)'}`)
    }

    return payload.result as T
  }

  /** 握手。返回服务端信息与它声明的能力。 */
  async initialize(): Promise<{ serverInfo?: unknown; capabilities?: unknown; protocolVersion?: string }> {
    const result = await this.request<{
      serverInfo?: unknown
      capabilities?: unknown
      protocolVersion?: string
    }>('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
  clientInfo: { name: 'yxl-dsh-ai-work-mcp', version: '0.3.0' },
    })

    // 按规范，握手后要发一条 initialized 通知；本服务端无状态，失败也不影响后续调用。
    try {
      const token = await this.options.getToken()
      await fetch(this.options.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          ...(this.sessionId !== undefined ? { 'mcp-session-id': this.sessionId } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      })
    } catch {
      // 通知是尽力而为。
    }

    return result
  }

  /** 列出服务端暴露的工具。 */
  async listTools(): Promise<McpTool[]> {
    const result = await this.request<{ tools?: McpTool[] }>('tools/list', {})
    return result.tools ?? []
  }

  /**
   * 调用一个工具。
   * @param name - 服务端原始工具名。
   * @param args - 入参。
   * @returns 调用结果。
   */
  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return await this.request<McpCallResult>('tools/call', { name, arguments: args })
  }
}
