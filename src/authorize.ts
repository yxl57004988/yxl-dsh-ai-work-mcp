/**
 * 插件内的 OAuth 授权码流程（PKCE）：重新授权不再需要手动跑脚本。
 *
 * 为什么插件要自己实现这一段：`TokenManager` 只能**刷新**。一旦 refresh_token
 * 被服务端作废（例如在别处被用过、轮换时没落盘），刷新会永久失败——
 * 此时唯一的出路是重新走一次 authorization_code。本插件把授权拆成
 * `aiwork_authorize` / `aiwork_authorize_complete` 两个工具，在对话里就能完成。
 *
 * 流程（都对着真实服务端验证过）：
 *   1. 动态注册 public client（`/api/ai/register`），回调用本机回环地址——
 *      RFC 8252 对原生应用的标准做法，实测服务端接受 `http://127.0.0.1:<port>/callback`；
 *   2. 起一个临时 HTTP 服务收回调，256 位随机 `state` 防 CSRF；
 *   3. 拼授权 URL（PKCE S256）→ 打开浏览器；
 *   4. 收到 code → 用 `code_verifier` 换 token → 原子落盘。
 *
 * **为什么拆成"开始 / 完成"两步**：用户在浏览器里输入账号密码可能要几十秒，
 * 而工具调用有超时。开始那步只负责把 URL 交出去并挂上后台监听；完成那步才去
 * 收结果（带自己的超时）。这样中间怎么慢都不会把工具调用拖死。
 *
 * @module
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { spawn } from 'node:child_process'

/** base64url 编码（PKCE 要求，无填充）。 */
const b64url = (buffer: Buffer): string =>
  buffer.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')

/** 授权流程的配置。 */
export interface AuthorizeOptions {
  /** MCP 端点（用于推导保护资源元数据）。 */
  mcpUrl: string
  /** 动态注册端点。 */
  registrationEndpoint: string
  /** 授权端点。 */
  authorizationEndpoint: string
  /** token 端点。 */
  tokenEndpoint: string
  /** 客户端名（注册时用）。 */
  clientName: string
  /** 请求的 scope。 */
  scope: string
  /** 回调监听端口；0 表示让系统分配。 */
  port?: number
}

/** 一次进行中的授权。 */
export interface PendingAuthorization {
  /** CSRF 防护用的 state。 */
  state: string
  /** PKCE code_verifier（只留在内存里）。 */
  verifier: string
  /** 完整授权 URL（交给用户点击）。 */
  url: string
  /** 回调监听地址，如 `http://127.0.0.1:8976/callback`。 */
  redirectUri: string
  /** 已注册/复用的 client_id。 */
  clientId: string
  /** 等待回调的 Promise；收到 code 时解析成 code，超时或出错时 reject。 */
  code: Promise<string>
  /** 关掉回调服务（无论成功失败都要调，否则端口泄漏）。 */
  close: () => void
}

/** token 交换的结果。 */
export interface TokenSet {
  accessToken: string
  refreshToken: string
  /** Unix 秒。 */
  expiresAt: number
  scope: string
  expiresIn: number
}

/**
 * 从 MCP 端点推导 OAuth 元数据地址。
 * @param mcpUrl - MCP 端点。
 * @returns 保护资源元数据 URL 与 issuer。
 */
export function protectedResourceMetadataUrl(mcpUrl: string): { metadataUrl: string; origin: string } {
  const url = new URL(mcpUrl)
  return {
    metadataUrl: `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`,
    origin: url.origin,
  }
}

/**
 * 发现授权服务器元数据。
 *
 * 先问保护资源元数据"谁是授权服务器"（服务端会在 401 里给出这个 URL），
 * 再问授权服务器"token/注册端点在哪个 URL"。两步都留了同域回退。
 * @param mcpUrl - MCP 端点。
 * @returns 三个端点与 issuer。
 */
export async function discoverEndpoints(mcpUrl: string): Promise<{
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint: string
}> {
  const { metadataUrl, origin } = protectedResourceMetadataUrl(mcpUrl)

  let issuer = origin
  try {
    const response = await fetch(metadataUrl, { signal: AbortSignal.timeout(15_000) })
    if (response.ok) {
      const meta = await response.json() as { authorization_servers?: string[] }
      issuer = meta.authorization_servers?.[0] ?? origin
    }
  } catch {
    // 拿不到就用同域回退。
  }

  const base = issuer.replace(/\/$/, '')
  let authorizationEndpoint = `${base}/api/ai/authorize`
  let tokenEndpoint = `${base}/api/ai/token`
  let registrationEndpoint = `${base}/api/ai/register`

  try {
    const response = await fetch(`${base}/.well-known/oauth-authorization-server`, {
      signal: AbortSignal.timeout(15_000),
    })
    if (response.ok) {
      const meta = await response.json() as {
        authorization_endpoint?: string
        token_endpoint?: string
        registration_endpoint?: string
      }
      authorizationEndpoint = meta.authorization_endpoint ?? authorizationEndpoint
      tokenEndpoint = meta.token_endpoint ?? tokenEndpoint
      registrationEndpoint = meta.registration_endpoint ?? registrationEndpoint
    }
  } catch {
    // 同上：回退路径已就绪。
  }

  return { issuer, authorizationEndpoint, tokenEndpoint, registrationEndpoint }
}

/**
 * 动态注册一个 public client。
 *
 * 实测服务端会把 `client_id` 复用成已有的 `ai-work-mcp`（而不是每次造新的），
 * 所以这一步是幂等的、可以放心重复调用。
 * @param registrationEndpoint - 注册端点。
 * @param redirectUri - 本机回调地址。
 * @param options - 客户端名与 scope。
 * @returns 可用的 client_id。
 */
export async function registerClient(
  registrationEndpoint: string,
  redirectUri: string,
  options: { clientName: string; scope: string },
): Promise<string> {
  const response = await fetch(registrationEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: options.clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: options.scope,
    }),
    signal: AbortSignal.timeout(20_000),
  })

  const text = await response.text()
  if (!response.ok) {
    throw new Error(`动态注册客户端失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }

  const payload = JSON.parse(text) as { client_id?: string }
  if (payload.client_id === undefined || payload.client_id.length === 0) {
    throw new Error(`动态注册没有返回 client_id：${text.slice(0, 200)}`)
  }
  return payload.client_id
}

/**
 * 生成“用默认浏览器打开 URL”的进程调用参数。
 *
 * Windows 不能走 `cmd /c start <url>`：OAuth URL 里的 `&scope=...&state=...`
 * 会被 cmd 当成命令分隔符，浏览器只收到第一个参数（`?response_type=code`），
 * 后续 client_id / redirect_uri / state / PKCE 全丢。改为直接 spawn
 * `rundll32 url.dll,FileProtocolHandler <完整 url>`，URL 作为独立参数传给进程，
 * 不经过任何 shell，`&` 等查询串字符原样保留。
 * @param platform - `process.platform`（测试可注入）。
 * @param url - 要打开的完整地址。
 * @returns 要执行的命令与参数。
 */
export function browserLaunchCommand(
  platform: NodeJS.Platform,
  url: string,
): { command: string; args: string[] } {
  if (platform === 'win32') {
    return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] }
  }
  if (platform === 'darwin') return { command: 'open', args: [url] }
  return { command: 'xdg-open', args: [url] }
}

/**
 * 在浏览器里打开一个 URL。
 * @param url - 要打开的地址（必须包含完整查询串）。
 */
export function openBrowser(url: string): void {
  try {
    const launch = browserLaunchCommand(process.platform, url)
    spawn(launch.command, launch.args, { detached: true, stdio: 'ignore' }).unref()
  } catch {
    // 打不开浏览器不算失败：URL 已经返回给调用方了，用户能手动复制授权链接。
  }
}

/**
 * 开始一次授权：注册 client、起回调服务、拼 URL、开浏览器。
 * @param options - 端点与 scope。
 * @returns 进行中的授权句柄（含 URL 与等待 code 的 Promise）。
 */
export async function beginAuthorization(options: AuthorizeOptions): Promise<PendingAuthorization> {
  const port = options.port ?? 0

  // 先起服务拿到真实端口，再拿这个端口去注册 client——注册要求 redirect_uri 精确匹配。
  const server: Server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })

  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('回调服务拿不到端口')
  }
  const redirectUri = `http://127.0.0.1:${address.port}/callback`

  const clientId = await registerClient(options.registrationEndpoint, redirectUri, {
    clientName: options.clientName,
    scope: options.scope,
  })

  const verifier = b64url(randomBytes(32))
  const challenge = b64url(createHash('sha256').update(verifier).digest())
  const state = b64url(randomBytes(16))

  const url = new URL(options.authorizationEndpoint)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('scope', options.scope)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')

  const TIMEOUT_MS = 10 * 60_000

  const code = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      server.close()
      reject(new Error('等待授权超时（10 分钟）——请重跑一次 aiwork_authorize'))
    }, TIMEOUT_MS)
    timer.unref?.()

    server.on('request', (request, response) => {
      const requestUrl = new URL(request.url ?? '/', redirectUri)
      if (requestUrl.pathname !== '/callback') {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('not found')
        return
      }

      const error = requestUrl.searchParams.get('error')
      const returnedState = requestUrl.searchParams.get('state')
      const received = requestUrl.searchParams.get('code')

      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        error !== null
          ? `<h2>授权失败</h2><p>${error}：${requestUrl.searchParams.get('error_description') ?? ''}</p>`
          : '<h2>授权成功</h2><p>可以关闭此页面，回到对话里继续。</p>',
      )

      clearTimeout(timer)
      server.close()

      if (error !== null) {
        reject(new Error(`授权被拒：${error} ${requestUrl.searchParams.get('error_description') ?? ''}`))
      } else if (returnedState !== state) {
        reject(new Error('state 不匹配，可能是 CSRF，已中止本次授权'))
      } else if (received === null) {
        reject(new Error('回调里没有 code'))
      } else {
        resolve(received)
      }
    })
  })

  // 没人收这个 Promise 时不要产生 unhandledRejection：调用方会通过 code 字段取结果，
  // 但我们仍挂一个空的 catch 兜底。
  code.catch(() => {})

  return {
    state,
    verifier,
    url: url.toString(),
    redirectUri,
    clientId,
    code,
    close: () => server.close(),
  }
}

/**
 * 用授权码换 token。
 * @param tokenEndpoint - token 端点。
 * @param params - code / verifier / redirect / clientId。
 * @returns 新的 token 组合。
 */
export async function exchangeCode(
  tokenEndpoint: string,
  params: { code: string; verifier: string; redirectUri: string; clientId: string },
): Promise<TokenSet> {
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: params.redirectUri,
      client_id: params.clientId,
      code_verifier: params.verifier,
    }),
    signal: AbortSignal.timeout(30_000),
  })

  const text = await response.text()
  let payload: {
    access_token?: string
    refresh_token?: string
    expires_in?: number
    scope?: string
    error?: string
    error_description?: string
  }
  try {
    payload = JSON.parse(text) as typeof payload
  } catch {
    throw new Error(`换取 token 的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`)
  }

  if (!response.ok || payload.access_token === undefined) {
    throw new Error(
      `换取 token 失败（HTTP ${response.status}）：${payload.error ?? ''} ${payload.error_description ?? ''}`,
    )
  }

  const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : 1800
  return {
    accessToken: payload.access_token,
    // 极少数服务端首次授权不返回 refresh_token；此时空串会在落盘前被拦下。
    refreshToken: payload.refresh_token ?? '',
    expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
    scope: payload.scope ?? '',
    expiresIn,
  }
}
