import z from '@deepseek-ai/schemastery'

/**
 * 插件配置的 schema。
 *
 * ⚠️ 实测：DSH **不会**把 schema 的 `.default(...)` 折进 `apply` 收到的 config，
 * 所以下面的默认值只服务于类型与文档，执行期兜底在 `resolveOptions` 里，两处要一起改。
 */

/** 默认的 MCP 端点（AI-work）。 */
export const DEFAULT_MCP_URL = 'https://worklog.xt-central.cn/api/mcp'

/** 默认的 token 端点。 */
export const DEFAULT_TOKEN_ENDPOINT = 'https://worklog.xt-central.cn/api/ai/token'

/** 默认的 OAuth 客户端 id（AI-work 平台注册的 public client）。 */
export const DEFAULT_CLIENT_ID = 'ai-work-mcp'

/** 默认 scope。 */
export const DEFAULT_SCOPE = [
  'report.read',
  'department-daily.read',
  'report.write',
  'report.submit',
  'knowledge.read',
  'knowledge.write',
  'task.read',
  'task.write',
].join(' ')

/**
 * 默认需要人工审批的工具（服务端原始名）。
 *
 * 这份清单是「提交前必须确认」的**执行面**：写操作在这里 → DSH 会真的拦下来问人。
 * 光靠提示词约束是不可靠的，实测模型在长对话里会漏掉。
 */
export const DEFAULT_APPROVAL_TOOLS = [
  'submit_daily_report',
  'update_task_progress',
  'save_my_weekly_report',
  'submit_my_weekly_report',
  'create_knowledge_draft',
  'create_knowledge_library_draft',
  'append_knowledge_document',
  'update_knowledge_document',
]

export const Config = z.object({
  /** 凭据文件路径；`~` 会展开成用户主目录。 */
  authFile: z.string().default('~/.dsh/aiwork-mcp-auth.json'),
  /** 凭据文件里存 token 的条目名。 */
  authKey: z.string().default('ai-work'),
  /** MCP 端点。 */
  mcpUrl: z.string().default(DEFAULT_MCP_URL),
  /** OAuth token 端点。 */
  tokenEndpoint: z.string().default(DEFAULT_TOKEN_ENDPOINT),
  /** OAuth 客户端 id（public client，无 secret）。 */
  clientId: z.string().default(DEFAULT_CLIENT_ID),
  /** 刷新时请求的 scope。 */
  scope: z.string().default(DEFAULT_SCOPE),
  /** 到期前多久刷新（秒）。默认 600。 */
  refreshAheadSeconds: z.number().default(600),
  /** 后台心跳间隔（毫秒）。默认 600000（10 分钟）。 */
  refreshIntervalMs: z.number().default(600_000),
  /** 单次 MCP 请求超时（毫秒）。 */
  requestTimeoutMs: z.number().default(60_000),
  /** 工具名前缀，避免与其它插件撞名。 */
  toolPrefix: z.string().default('aiwork_'),
  /** 需人工审批的工具名（服务端原始名）。 */
  approvalTools: z.array(z.string()).default(DEFAULT_APPROVAL_TOOLS),
  /** 未在 `approvalTools` 里列出的工具如何处理；`ask` 更安全，但会打扰只读操作。 */
  unknownToolPolicy: z.union([z.const('ask'), z.const('allow')]).default('ask'),
  /** 启动时是否连接并注册工具（关掉可以只做排错）。 */
  registerTools: z.boolean().default(true),
})

/** 本插件的配置类型。 */
export type PluginConfig = ReturnType<typeof Config>

/** 执行期真正生效的配置。 */
export interface Options {
  authFile: string
  authKey: string
  mcpUrl: string
  tokenEndpoint: string
  clientId: string
  scope: string
  refreshAheadSeconds: number
  refreshIntervalMs: number
  requestTimeoutMs: number
  toolPrefix: string
  approvalTools: ReadonlySet<string>
  unknownToolPolicy: 'ask' | 'allow'
  registerTools: boolean
}

/**
 * 把 `~` 展开成用户主目录。
 *
 * 为什么不依赖 shell 展开：插件是进程内跑的，没有 shell；而配置里写绝对路径
 * 又不便于换机器。这里显式支持 `~` 与 `~/`。
 * @param path - 可能是 `~` 开头的路径。
 * @returns 绝对路径。
 */
export function expandHome(path: string): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? ''
  if (path === '~') return home
  if (path.startsWith('~/') || path.startsWith('~\\')) return `${home}${path.slice(1)}`
  return path
}

/**
 * 解析执行期配置。
 * @param config - `apply` 收到的原始配置。
 * @returns 生效配置。
 */
export function resolveOptions(config: Partial<PluginConfig> | undefined): Options {
  const num = (value: number | undefined, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback

  const list = config?.approvalTools ?? DEFAULT_APPROVAL_TOOLS

  return {
    authFile: expandHome(config?.authFile?.trim() || '~/.dsh/aiwork-mcp-auth.json'),
    authKey: config?.authKey?.trim() || 'ai-work',
    mcpUrl: config?.mcpUrl?.trim() || DEFAULT_MCP_URL,
    tokenEndpoint: config?.tokenEndpoint?.trim() || DEFAULT_TOKEN_ENDPOINT,
    clientId: config?.clientId?.trim() || DEFAULT_CLIENT_ID,
    scope: config?.scope?.trim() || DEFAULT_SCOPE,
    refreshAheadSeconds: num(config?.refreshAheadSeconds, 600),
    refreshIntervalMs: num(config?.refreshIntervalMs, 600_000),
    requestTimeoutMs: num(config?.requestTimeoutMs, 60_000),
    toolPrefix: config?.toolPrefix ?? 'aiwork_',
    approvalTools: new Set(list),
    unknownToolPolicy: config?.unknownToolPolicy === 'allow' ? 'allow' : 'ask',
    registerTools: config?.registerTools !== false,
  }
}
