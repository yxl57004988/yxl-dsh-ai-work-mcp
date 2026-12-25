/**
 * AI-work 的 OAuth 凭据管理：读、刷新、**落盘**。
 *
 * 这是本插件存在的核心理由。`@deepseek-ai/dsh-mcp-client` 只接受静态
 * `Authorization` 头，而 AI-work 的 access token **只活 30 分钟**、且
 * **refresh_token 每次刷新都会轮换**（用过的旧 token 立刻作废）。
 * 所以必须有东西在进程内持续刷新，并且把轮换后的新 refresh_token 落盘——
 * 否则下一次刷新就会用到一个已作废的 token（本机实测：这样会直接把授权烧掉，
 * 只能让用户重新走浏览器授权）。
 *
 * 落盘策略：**先写临时文件再 rename**。刷新是定时触发的，若在写一半时进程被杀，
 * 半截 JSON 会让凭据文件彻底不可用（连同 refresh_token 一起丢），代价太大。
 *
 * @module
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 凭据文件里 `ai-work` 条目的形状。 */
export interface StoredTokens {
  accessToken: string
  refreshToken: string
  /** Unix 秒。 */
  expiresAt: number
  scope: string
}

/** 凭据文件里本插件关心的部分（其余字段读写时原样保留）。 */
export interface AuthFileShape {
  [key: string]: unknown
}

/** 刷新与读取所需的配置。 */
export interface TokenOptions {
  /** 凭据文件路径（读旧的、写新的同一处）。 */
  authFile: string
  /** token 端点。 */
  tokenEndpoint: string
  /** OAuth 客户端 id（public client，无 secret）。 */
  clientId: string
  /** 凭据文件里的条目名；缺省 `ai-work`。 */
  authKey?: string
  /** 一并写回凭据文件的端点地址（文件不存在时要靠它建条目）。 */
  serverUrl?: string
  /** 刷新时请求的 scope；留空则沿用文件里的。 */
  scope?: string
  /** 提前多久刷新（秒）。默认 600，即到期前 10 分钟。 */
  refreshAheadSeconds?: number
}

/**
 * 从本插件独立的凭据文件里读 tokens。
 *
 * 刷新时会把轮换后的 refresh_token 原子写回同一个文件，并保留 root 里的
 * 其它字段，避免误删未知元数据。
 * @param authFile - 凭据文件路径。
 * @param key - 条目名，默认 `ai-work`。
 * @returns tokens 与整个文件的解析结果（写回时要保留其它条目）。
 */
export function readTokens(authFile: string, key = 'ai-work'): { tokens: StoredTokens; root: AuthFileShape } {
  const root = JSON.parse(readFileSync(authFile, 'utf-8')) as AuthFileShape
  const entry = root[key] as { tokens?: StoredTokens } | undefined
  if (entry?.tokens?.refreshToken === undefined || entry.tokens.refreshToken.length === 0) {
    throw new Error(`${authFile} 的 ${key} 条目里没有 refreshToken——需要重新授权（调用 aiwork_authorize 工具）`)
  }
  return { tokens: entry.tokens, root }
}

/**
 * 宽容版读取：把"文件不存在 / 不是合法 JSON / 缺 refreshToken"都收敛成状态，
 * 而不是抛异常。
 *
 * 为什么需要它：`apply` 阶段就抛错会让插件**什么都不注册**，用户看到的是
 * "工具凭空消失"而没有任何线索（本机实测踩过）。有了状态，插件可以照常注册
 * `aiwork_authorize` / `aiwork_status` 两个工具，把"去重新授权"这条路摆出来。
 * @param authFile - 凭据文件路径。
 * @param key - 条目名。
 * @returns 状态与（可能缺失的）tokens 和文件内容。
 */
export function readTokensSafe(
  authFile: string,
  key = 'ai-work',
): { state: AuthState; tokens?: StoredTokens; root: AuthFileShape; reason?: string } {
  let text: string
  try {
    text = readFileSync(authFile, 'utf-8')
  } catch {
    return { state: 'missing', root: {}, reason: `凭据文件不存在：${authFile}` }
  }

  let root: AuthFileShape
  try {
    root = JSON.parse(text) as AuthFileShape
  } catch {
    return { state: 'invalid', root: {}, reason: `凭据文件不是合法 JSON：${authFile}` }
  }

  const entry = root[key] as { tokens?: StoredTokens } | undefined
  if (entry?.tokens?.refreshToken === undefined || entry.tokens.refreshToken.length === 0) {
    return { state: 'needs-auth', root, reason: `${authFile} 的 ${key} 条目缺少 refreshToken` }
  }

  return { state: 'ok', tokens: entry.tokens, root }
}

/**
 * 原子写回 tokens。
 *
 * 写临时文件 → rename 覆盖。Windows 上 rename 到已存在文件是允许的
 * （Node 的 rename 走 MoveFileEx 语义），所以不需要先删目标文件——先删会制造
 * 一个"文件不存在"的窗口，比覆盖更危险。
 * @param authFile - 凭据文件路径。
 * @param root - 原文件内容（保留其它条目）；空对象表示文件还不存在。
 * @param tokens - 新的 tokens。
 * @param key - 条目名。
 * @param serverUrl - 一并写入的端点地址（文件不存在时要靠它建条目）。
 */
export function writeTokens(
  authFile: string,
  root: AuthFileShape,
  tokens: StoredTokens,
  key = 'ai-work',
  serverUrl?: string,
): void {
  const entry = (root[key] ?? {}) as Record<string, unknown>
  entry.tokens = tokens
  if (serverUrl !== undefined && entry.serverUrl === undefined) entry.serverUrl = serverUrl
  root[key] = entry

  mkdirSync(dirname(authFile), { recursive: true })
  const temp = join(dirname(authFile), `.${Date.now()}.mcp-auth.tmp`)
  writeFileSync(temp, `${JSON.stringify(root, null, 2)}\n`, 'utf-8')
  renameSync(temp, authFile)
}

/** 凭据状态。 */
export type AuthState = 'ok' | 'missing' | 'invalid' | 'needs-auth'

/** 刷新结果，用于日志与状态展示。 */
export interface RefreshOutcome {
  /** 刷新后的 access token。 */
  accessToken: string
  /** 新的 refresh token（服务端轮换时给出；未给则沿用旧的）。 */
  refreshToken: string
  /** 到期时间（Unix 秒）。 */
  expiresAt: number
  /** 服务端给的 `expires_in`（秒）。 */
  expiresIn: number
  /** 本次是否真的换了 token（false 表示提前返回，未打网络）。 */
  refreshed: boolean
}

/** 带自动刷新的 token 持有者。 */
export class TokenManager {
  private readonly options: TokenOptions
  /** 当前凭据状态；`ok` 之外的取值下 `ensureFresh` 会抛可读错误。 */
  private authState: AuthState
  /** 失败原因（`authState !== 'ok'` 时给出）。 */
  private authReason: string | undefined
  private tokens: StoredTokens | undefined
  private root: AuthFileShape
  /** 同一时刻只允许一个刷新在飞；否则并发刷新会互相作废 refresh_token。 */
  private inflight: Promise<RefreshOutcome> | undefined

  /**
   * 构造时**不抛异常**：凭据缺失是正常状态（首次使用 / 授权失效），
   * 插件应当照常加载并把"去授权"这条路摆出来。
   * @param options - 凭据文件与 token 端点。
   */
  constructor(options: TokenOptions) {
    this.options = options
    const read = readTokensSafe(options.authFile, options.authKey)

    this.authState = read.state
    this.authReason = read.reason
    this.tokens = read.tokens
    this.root = read.root
  }

  /** 当前凭据状态。 */
  get state(): AuthState {
    return this.authState
  }

  /** 凭据不可用时的原因。 */
  get stateReason(): string | undefined {
    return this.authReason
  }

  /** 当前 access token；无凭据时为空串。 */
  get accessToken(): string {
    return this.tokens?.accessToken ?? ''
  }

  /** 当前 tokens 的快照；无凭据时为 undefined。 */
  get snapshot(): StoredTokens | undefined {
    return this.tokens === undefined ? undefined : { ...this.tokens }
  }

  /** 距离到期的秒数（可能为负）；无凭据时返回 `-Infinity`（立刻需要授权）。 */
  get secondsToExpiry(): number {
    if (this.tokens === undefined) return Number.NEGATIVE_INFINITY
    return Math.floor(this.tokens.expiresAt - Date.now() / 1000)
  }

  /**
   * 接管一组新 token（授权流程成功后调用），并**立即落盘**。
   *
   * 授权可能发生在凭据文件还不存在时，所以这里要先合并已有内容再写：
   * `root` 在构造时可能是空对象，写回时要靠 `serverUrl` 建出完整条目。
   * @param tokens - 新的 token 组合。
   */
  adopt(tokens: StoredTokens): void {
    writeTokens(this.options.authFile, this.root, tokens, this.options.authKey, this.options.serverUrl)
    this.tokens = tokens
    this.authState = 'ok'
    this.authReason = undefined
  }

  /**
   * 必要时刷新。
   * @param force - true 时无条件刷新（401 后重试用）。
   * @returns 刷新结果；未到刷新窗口时 `refreshed: false`。
   */
  async ensureFresh(force = false): Promise<RefreshOutcome> {
    if (this.tokens === undefined || this.authState !== 'ok') {
      throw new Error(
        `AI-work 凭据不可用（${this.authState}）：${this.authReason ?? '未知原因'}。` +
        '请调用 aiwork_authorize 重新授权。',
      )
    }

    const ahead = this.options.refreshAheadSeconds ?? 600
    const current = this.tokens

    if (!force && this.secondsToExpiry > ahead) {
      return {
        accessToken: current.accessToken,
        refreshToken: current.refreshToken,
        expiresAt: current.expiresAt,
        expiresIn: this.secondsToExpiry,
        refreshed: false,
      }
    }

    // 并发合流：两个请求同时发现过期时，只发一次刷新，避免"第二次用已轮换的
    // refresh_token"这种必然失败的情况。
    this.inflight ??= this.doRefresh().finally(() => {
      this.inflight = undefined
    })
    return await this.inflight
  }

  /** 真正发刷新请求并落盘。 */
  private async doRefresh(): Promise<RefreshOutcome> {
    const current = this.tokens
    if (current === undefined) throw new Error('内部错误：无 token 却走到刷新')
    const scope = (this.options.scope?.trim() ?? '') || current.scope

    const response = await fetch(this.options.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: current.refreshToken,
        client_id: this.options.clientId,
        ...(scope.length > 0 ? { scope } : {}),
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
      throw new Error(`刷新 token 的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`)
    }

    if (!response.ok || payload.access_token === undefined) {
      // invalid_grant 是最坏情况：refresh_token 已死，只能重新授权。
      // 顺手把状态改掉，让后续调用直接提示"去 aiwork_authorize"，而不是反复刷同一条死路。
      if (payload.error === 'invalid_grant') {
        this.authState = 'needs-auth'
        this.authReason = 'refresh_token 已被服务端作废（可能被别处用过）'
      }
      const hint = payload.error === 'invalid_grant'
        ? '——refresh_token 已作废，请调用 aiwork_authorize 重新授权'
        : ''
      throw new Error(
        `刷新 token 失败（HTTP ${response.status}）：${payload.error ?? ''} ${payload.error_description ?? ''}${hint}`,
      )
    }

    const expiresIn = typeof payload.expires_in === 'number' ? payload.expires_in : 1800
    const next: StoredTokens = {
      accessToken: payload.access_token,
      // 服务端轮换时给新的；没给就沿用旧的（**不能置空**）。
      refreshToken: payload.refresh_token ?? current.refreshToken,
      expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
      scope: payload.scope ?? scope,
    }

    // 先落盘再更新内存：万一落盘失败，内存里也别拿着一个"换了但没存"的 token——
    // 那种状态会让下一次刷新用旧 refresh_token 反复失败。
    writeTokens(this.options.authFile, this.root, next, this.options.authKey, this.options.serverUrl)
    this.tokens = next

    return {
      accessToken: next.accessToken,
      refreshToken: next.refreshToken,
      expiresAt: next.expiresAt,
      expiresIn,
      refreshed: true,
    }
  }
}
