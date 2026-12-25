/**
 * 浏览器设置页可调用的 host 动作（Typert Remote 源模式）。
 *
 * 这些动作不读过期的 token 文本到浏览器里：状态只回掩码和到期时间；
 * 授权 URL 回给页面展示；验证令牌会真的走一次 MCP 握手。
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'

/** 环境/凭据状态（跨 RPC 只传纯 JSON，不含完整 token）。 */
export interface AiworkStatusView {
  state: string
  reason: string | null
  expiresAt: number | null
  expiresInSeconds: number | null
  tokenHint: string | null
  authFile: string
  mcpUrl: string
  refreshAheadSeconds: number
  refreshIntervalMs: number
  heartbeatActive: boolean
  registeredTools: number
  pendingAuthorization: boolean
  approvalToolCount: number
  unknownToolPolicy: string
}

/** 发起授权后的返回值。 */
export interface AiworkAuthorizeView {
  url: string
  redirectUri: string
}

/** 完成授权后的返回值。 */
export interface AiworkCompleteView {
  ok: boolean
  message: string
  status: AiworkStatusView
}

/** 验证令牌/连接的结果。 */
export interface AiworkVerifyView {
  ok: boolean
  message: string
  durationMs: number
  toolCount: number
  status: AiworkStatusView
}

/** Host 侧提供的动作实现。 */
export interface AiworkAuthActions {
  status: () => AiworkStatusView
  beginAuthorization: (open: boolean) => Promise<AiworkAuthorizeView>
  completeAuthorization: (timeoutSeconds: number) => Promise<AiworkCompleteView>
  verify: () => Promise<AiworkVerifyView>
}

/** 暴露给 DSH 设置页的 Remote 服务，命名空间 `aiworkAuth`。 */
export class AiworkAuthRemote extends TypertRemoteService {
  private readonly actions: AiworkAuthActions

  constructor(ctx: Context, actions: AiworkAuthActions) {
    super(ctx, 'aiworkAuth')
    this.actions = actions
  }

  /** 当前凭据、刷新参数与工具注册数量。 */
  status(): AiworkStatusView {
    return this.actions.status()
  }

  /** 发起 OAuth：返回授权 URL，并按 open 决定是否由 host 打开浏览器。 */
  async beginAuthorization(open: boolean): Promise<AiworkAuthorizeView> {
    return await this.actions.beginAuthorization(open)
  }

  /** 等待浏览器回调并完成 token 落盘；timeoutSeconds 上限 300 秒。 */
  async completeAuthorization(timeoutSeconds: number): Promise<AiworkCompleteView> {
    return await this.actions.completeAuthorization(timeoutSeconds)
  }

  /** 用当前 access token 实际请求一次 MCP（initialize + tools/list）。 */
  async verify(): Promise<AiworkVerifyView> {
    return await this.actions.verify()
  }
}

/**
 * 用 `Remote` 装饰器等价地标记原型方法，但不依赖 TS/打包器转译装饰器语法。
 * `Remote` 的 addInitializer 在实例构造时调用；这里以原型代表实例执行一次即可。
 */
function markRemoteMethods(prototype: object, names: readonly string[]): void {
  for (const name of names) {
    const method = (prototype as Record<string, unknown>)[name]
    if (typeof method !== 'function') continue
    const initializers: ((this: unknown) => void)[] = []
    const context = {
      kind: 'method',
      name,
      static: false,
      private: false,
      addInitializer(initializer: (this: unknown) => void) { initializers.push(initializer) },
    }
    ;(Remote as unknown as (fn: unknown, ctx: unknown) => void)(method, context)
    const instance = Object.create(prototype) as object
    for (const initializer of initializers) initializer.call(instance)
  }
}

markRemoteMethods(AiworkAuthRemote.prototype, [
  'status',
  'beginAuthorization',
  'completeAuthorization',
  'verify',
])
