import z from "@deepseek-ai/schemastery";
import { TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { Context } from "@deepseek-ai/cordis";
//#region src/config.d.ts
/**
 * 插件配置的 schema。
 *
 * ⚠️ 实测：DSH **不会**把 schema 的 `.default(...)` 折进 `apply` 收到的 config，
 * 所以下面的默认值只服务于类型与文档，执行期兜底在 `resolveOptions` 里，两处要一起改。
 */
/** 默认的 MCP 端点（AI-work）。 */
export declare const DEFAULT_MCP_URL = "https://worklog.xt-central.cn/api/mcp";
/** 默认的 token 端点。 */
export declare const DEFAULT_TOKEN_ENDPOINT = "https://worklog.xt-central.cn/api/ai/token";
export declare const Config: z<Schemastery.ObjectS<NoInfer<{
  /** 凭据文件路径；`~` 会展开成用户主目录。 */
  authFile: z<string, string, "defined">;
  /** 凭据文件里存 token 的条目名。 */
  authKey: z<string, string, "defined">;
  /** MCP 端点。 */
  mcpUrl: z<string, string, "defined">;
  /** OAuth token 端点。 */
  tokenEndpoint: z<string, string, "defined">;
  /** OAuth 客户端 id（public client，无 secret）。 */
  clientId: z<string, string, "defined">;
  /** 刷新时请求的 scope。 */
  scope: z<string, string, "defined">;
  /** 到期前多久刷新（秒）。默认 600。 */
  refreshAheadSeconds: z<number, number, "defined">;
  /** 后台心跳间隔（毫秒）。默认 600000（10 分钟）。 */
  refreshIntervalMs: z<number, number, "defined">;
  /** 单次 MCP 请求超时（毫秒）。 */
  requestTimeoutMs: z<number, number, "defined">;
  /** 工具名前缀，避免与其它插件撞名。 */
  toolPrefix: z<string, string, "defined">;
  /** 需人工审批的工具名（服务端原始名）。 */
  approvalTools: z<string[], string[], "defined">;
  /** 未在 `approvalTools` 里列出的工具如何处理；`ask` 更安全，但会打扰只读操作。 */
  unknownToolPolicy: z<"ask" | "allow", "ask" | "allow", "defined">;
  /** 启动时是否连接并注册工具（关掉可以只做排错）。 */
  registerTools: z<boolean, boolean, "defined">;
}>>, Schemastery.ObjectT<NoInfer<{
  /** 凭据文件路径；`~` 会展开成用户主目录。 */
  authFile: z<string, string, "defined">;
  /** 凭据文件里存 token 的条目名。 */
  authKey: z<string, string, "defined">;
  /** MCP 端点。 */
  mcpUrl: z<string, string, "defined">;
  /** OAuth token 端点。 */
  tokenEndpoint: z<string, string, "defined">;
  /** OAuth 客户端 id（public client，无 secret）。 */
  clientId: z<string, string, "defined">;
  /** 刷新时请求的 scope。 */
  scope: z<string, string, "defined">;
  /** 到期前多久刷新（秒）。默认 600。 */
  refreshAheadSeconds: z<number, number, "defined">;
  /** 后台心跳间隔（毫秒）。默认 600000（10 分钟）。 */
  refreshIntervalMs: z<number, number, "defined">;
  /** 单次 MCP 请求超时（毫秒）。 */
  requestTimeoutMs: z<number, number, "defined">;
  /** 工具名前缀，避免与其它插件撞名。 */
  toolPrefix: z<string, string, "defined">;
  /** 需人工审批的工具名（服务端原始名）。 */
  approvalTools: z<string[], string[], "defined">;
  /** 未在 `approvalTools` 里列出的工具如何处理；`ask` 更安全，但会打扰只读操作。 */
  unknownToolPolicy: z<"ask" | "allow", "ask" | "allow", "defined">;
  /** 启动时是否连接并注册工具（关掉可以只做排错）。 */
  registerTools: z<boolean, boolean, "defined">;
}>>, "plain">;
/** 本插件的配置类型。 */
type PluginConfig = ReturnType<typeof Config>;
/** 执行期真正生效的配置。 */
interface Options {
  authFile: string;
  authKey: string;
  mcpUrl: string;
  tokenEndpoint: string;
  clientId: string;
  scope: string;
  refreshAheadSeconds: number;
  refreshIntervalMs: number;
  requestTimeoutMs: number;
  toolPrefix: string;
  approvalTools: ReadonlySet<string>;
  unknownToolPolicy: 'ask' | 'allow';
  registerTools: boolean;
}
/**
 * 把 `~` 展开成用户主目录。
 *
 * 为什么不依赖 shell 展开：插件是进程内跑的，没有 shell；而配置里写绝对路径
 * 又不便于换机器。这里显式支持 `~` 与 `~/`。
 * @param path - 可能是 `~` 开头的路径。
 * @returns 绝对路径。
 */
export declare function expandHome(path: string): string;
/**
 * 解析执行期配置。
 * @param config - `apply` 收到的原始配置。
 * @returns 生效配置。
 */
export declare function resolveOptions(config: Partial<PluginConfig> | undefined): Options;
//#endregion
//#region src/mcp.d.ts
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
interface McpTool {
  /** 工具名（服务端原始名，如 `get_my_daily_context`）。 */
  name: string;
  /** 人类可读标题。 */
  title?: string;
  /** 模型可见说明。 */
  description?: string;
  /** JSON Schema 形式的入参定义。 */
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
}
/** `tools/call` 的返回内容块。 */
interface McpContent {
  type: string;
  text?: string;
  [key: string]: unknown;
}
/** `tools/call` 的结果。 */
interface McpCallResult {
  content?: McpContent[];
  /** 业务层失败标记；为 true 时应当视为**调用失败**而不是正常结果。 */
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}
/** 调用过程中出现的可读错误。 */
export declare class McpError extends Error {
  /** HTTP 状态码；非 HTTP 层错误时为 undefined。 */
  readonly status: number | undefined;
  /** 服务端给的 OAuth 挑战信息（`WWW-Authenticate`），用于判断该不该刷新 token。 */
  readonly challenge: string | undefined;
  /**
   * @param message - 面向人的说明。
   * @param options - 状态码与挑战头。
   */
  constructor(message: string, options?: {
    status?: number;
    challenge?: string;
  });
}
/** 构造客户端所需的参数。 */
interface McpClientOptions {
  /** MCP 端点。 */
  url: string;
  /** 取当前 access token；每次请求都会调一次，所以刷新后自动生效。 */
  getToken: () => Promise<string>;
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number;
  /**
   * 收到 401 时的回调：返回 true 表示"已经换了新 token，可以重试一次"。
   * 不提供或返回 false 时，401 直接抛错。
   */
  onUnauthorized?: () => Promise<boolean>;
}
/**
 * 把可能带 SSE 前缀的响应体解析成 JSON-RPC 对象。
 * @param text - 响应原文。
 * @returns 解析出的对象；解析不出返回 undefined。
 */
export declare function parseRpcPayload(text: string): Record<string, unknown> | undefined;
/**
 * 把 MCP 结果里的人类可读文本拼出来。
 *
 * 优先用 `content` 里的 text 块；没有文本时退回整段 JSON（例如服务端只给
 * `structuredContent`）。这样模型至少能看到原始内容，而不是一句空白。
 * @param result - `tools/call` 的结果。
 * @returns 面向模型的文本。
 */
export declare function renderResult(result: McpCallResult): string;
/** 一次 MCP 会话（连接语义上是无状态的，这里只是复用配置）。 */
export declare class McpHttpClient {
  private readonly options;
  private sessionId;
  private requestId;
  /**
   * @param options - 端点、token 提供者与超时。
   */
  constructor(options: McpClientOptions);
  /**
   * 发一次 JSON-RPC 请求。
   * @param method - 方法名。
   * @param params - 参数。
   * @param retryOn401 - 内部用：401 换过 token 后只重试一次。
   * @returns `result` 字段的内容。
   */
  private request;
  /** 握手。返回服务端信息与它声明的能力。 */
  initialize(): Promise<{
    serverInfo?: unknown;
    capabilities?: unknown;
    protocolVersion?: string;
  }>;
  /** 列出服务端暴露的工具。 */
  listTools(): Promise<McpTool[]>;
  /**
   * 调用一个工具。
   * @param name - 服务端原始工具名。
   * @param args - 入参。
   * @returns 调用结果。
   */
  callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult>;
}
//#endregion
//#region src/oauth.d.ts
/** 凭据文件里 `ai-work` 条目的形状。 */
interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  /** Unix 秒。 */
  expiresAt: number;
  scope: string;
}
/** 凭据文件里本插件关心的部分（其余字段读写时原样保留）。 */
interface AuthFileShape {
  [key: string]: unknown;
}
/** 刷新与读取所需的配置。 */
interface TokenOptions {
  /** 凭据文件路径（读旧的、写新的同一处）。 */
  authFile: string;
  /** token 端点。 */
  tokenEndpoint: string;
  /** OAuth 客户端 id（public client，无 secret）。 */
  clientId: string;
  /** 凭据文件里的条目名；缺省 `ai-work`。 */
  authKey?: string;
  /** 一并写回凭据文件的端点地址（文件不存在时要靠它建条目）。 */
  serverUrl?: string;
  /** 刷新时请求的 scope；留空则沿用文件里的。 */
  scope?: string;
  /** 提前多久刷新（秒）。默认 600，即到期前 10 分钟。 */
  refreshAheadSeconds?: number;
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
export declare function readTokens(authFile: string, key?: string): {
  tokens: StoredTokens;
  root: AuthFileShape;
};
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
export declare function readTokensSafe(authFile: string, key?: string): {
  state: AuthState;
  tokens?: StoredTokens;
  root: AuthFileShape;
  reason?: string;
};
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
export declare function writeTokens(authFile: string, root: AuthFileShape, tokens: StoredTokens, key?: string, serverUrl?: string): void;
/** 凭据状态。 */
type AuthState = 'ok' | 'missing' | 'invalid' | 'needs-auth';
/** 刷新结果，用于日志与状态展示。 */
interface RefreshOutcome {
  /** 刷新后的 access token。 */
  accessToken: string;
  /** 新的 refresh token（服务端轮换时给出；未给则沿用旧的）。 */
  refreshToken: string;
  /** 到期时间（Unix 秒）。 */
  expiresAt: number;
  /** 服务端给的 `expires_in`（秒）。 */
  expiresIn: number;
  /** 本次是否真的换了 token（false 表示提前返回，未打网络）。 */
  refreshed: boolean;
}
/** 带自动刷新的 token 持有者。 */
export declare class TokenManager {
  private readonly options;
  /** 当前凭据状态；`ok` 之外的取值下 `ensureFresh` 会抛可读错误。 */
  private authState;
  /** 失败原因（`authState !== 'ok'` 时给出）。 */
  private authReason;
  private tokens;
  private root;
  /** 同一时刻只允许一个刷新在飞；否则并发刷新会互相作废 refresh_token。 */
  private inflight;
  /**
   * 构造时**不抛异常**：凭据缺失是正常状态（首次使用 / 授权失效），
   * 插件应当照常加载并把"去授权"这条路摆出来。
   * @param options - 凭据文件与 token 端点。
   */
  constructor(options: TokenOptions);
  /** 当前凭据状态。 */
  get state(): AuthState;
  /** 凭据不可用时的原因。 */
  get stateReason(): string | undefined;
  /** 当前 access token；无凭据时为空串。 */
  get accessToken(): string;
  /** 当前 tokens 的快照；无凭据时为 undefined。 */
  get snapshot(): StoredTokens | undefined;
  /** 距离到期的秒数（可能为负）；无凭据时返回 `-Infinity`（立刻需要授权）。 */
  get secondsToExpiry(): number;
  /**
   * 接管一组新 token（授权流程成功后调用），并**立即落盘**。
   *
   * 授权可能发生在凭据文件还不存在时，所以这里要先合并已有内容再写：
   * `root` 在构造时可能是空对象，写回时要靠 `serverUrl` 建出完整条目。
   * @param tokens - 新的 token 组合。
   */
  adopt(tokens: StoredTokens): void;
  /**
   * 必要时刷新。
   * @param force - true 时无条件刷新（401 后重试用）。
   * @returns 刷新结果；未到刷新窗口时 `refreshed: false`。
   */
  ensureFresh(force?: boolean): Promise<RefreshOutcome>;
  /** 真正发刷新请求并落盘。 */
  private doRefresh;
}
//#endregion
//#region src/authorize.d.ts
/** 授权流程的配置。 */
interface AuthorizeOptions {
  /** MCP 端点（用于推导保护资源元数据）。 */
  mcpUrl: string;
  /** 动态注册端点。 */
  registrationEndpoint: string;
  /** 授权端点。 */
  authorizationEndpoint: string;
  /** token 端点。 */
  tokenEndpoint: string;
  /** 客户端名（注册时用）。 */
  clientName: string;
  /** 请求的 scope。 */
  scope: string;
  /** 回调监听端口；0 表示让系统分配。 */
  port?: number;
}
/** 一次进行中的授权。 */
interface PendingAuthorization {
  /** CSRF 防护用的 state。 */
  state: string;
  /** PKCE code_verifier（只留在内存里）。 */
  verifier: string;
  /** 完整授权 URL（交给用户点击）。 */
  url: string;
  /** 回调监听地址，如 `http://127.0.0.1:8976/callback`。 */
  redirectUri: string;
  /** 已注册/复用的 client_id。 */
  clientId: string;
  /** 等待回调的 Promise；收到 code 时解析成 code，超时或出错时 reject。 */
  code: Promise<string>;
  /** 关掉回调服务（无论成功失败都要调，否则端口泄漏）。 */
  close: () => void;
}
/** token 交换的结果。 */
interface TokenSet {
  accessToken: string;
  refreshToken: string;
  /** Unix 秒。 */
  expiresAt: number;
  scope: string;
  expiresIn: number;
}
/**
 * 从 MCP 端点推导 OAuth 元数据地址。
 * @param mcpUrl - MCP 端点。
 * @returns 保护资源元数据 URL 与 issuer。
 */
export declare function protectedResourceMetadataUrl(mcpUrl: string): {
  metadataUrl: string;
  origin: string;
};
/**
 * 发现授权服务器元数据。
 *
 * 先问保护资源元数据"谁是授权服务器"（服务端会在 401 里给出这个 URL），
 * 再问授权服务器"token/注册端点在哪个 URL"。两步都留了同域回退。
 * @param mcpUrl - MCP 端点。
 * @returns 三个端点与 issuer。
 */
export declare function discoverEndpoints(mcpUrl: string): Promise<{
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}>;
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
export declare function registerClient(registrationEndpoint: string, redirectUri: string, options: {
  clientName: string;
  scope: string;
}): Promise<string>;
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
export declare function browserLaunchCommand(platform: NodeJS.Platform, url: string): {
  command: string;
  args: string[];
};
/**
 * 在浏览器里打开一个 URL。
 * @param url - 要打开的地址（必须包含完整查询串）。
 */
export declare function openBrowser(url: string): void;
/**
 * 开始一次授权：注册 client、起回调服务、拼 URL、开浏览器。
 * @param options - 端点与 scope。
 * @returns 进行中的授权句柄（含 URL 与等待 code 的 Promise）。
 */
export declare function beginAuthorization(options: AuthorizeOptions): Promise<PendingAuthorization>;
/**
 * 用授权码换 token。
 * @param tokenEndpoint - token 端点。
 * @param params - code / verifier / redirect / clientId。
 * @returns 新的 token 组合。
 */
export declare function exchangeCode(tokenEndpoint: string, params: {
  code: string;
  verifier: string;
  redirectUri: string;
  clientId: string;
}): Promise<TokenSet>;
//#endregion
//#region src/remote.d.ts
/** 环境/凭据状态（跨 RPC 只传纯 JSON，不含完整 token）。 */
interface AiworkStatusView {
  state: string;
  reason: string | null;
  expiresAt: number | null;
  expiresInSeconds: number | null;
  tokenHint: string | null;
  authFile: string;
  mcpUrl: string;
  refreshAheadSeconds: number;
  refreshIntervalMs: number;
  heartbeatActive: boolean;
  registeredTools: number;
  pendingAuthorization: boolean;
  approvalToolCount: number;
  unknownToolPolicy: string;
}
/** 发起授权后的返回值。 */
interface AiworkAuthorizeView {
  url: string;
  redirectUri: string;
}
/** 完成授权后的返回值。 */
interface AiworkCompleteView {
  ok: boolean;
  message: string;
  status: AiworkStatusView;
}
/** 验证令牌/连接的结果。 */
interface AiworkVerifyView {
  ok: boolean;
  message: string;
  durationMs: number;
  toolCount: number;
  status: AiworkStatusView;
}
/** Host 侧提供的动作实现。 */
interface AiworkAuthActions {
  status: () => AiworkStatusView;
  beginAuthorization: (open: boolean) => Promise<AiworkAuthorizeView>;
  completeAuthorization: (timeoutSeconds: number) => Promise<AiworkCompleteView>;
  verify: () => Promise<AiworkVerifyView>;
}
//#endregion
//#region src/index.d.ts
/** Loader 条目的显示名。 */
export declare const name = "yxl-dsh-ai-work-mcp";
/** 需要的服务；DSH 等它们就绪后才执行 apply。 */
export declare const inject: string[];
/** 凭据不可用时也一律注册的工具名（它们不依赖 token）。 */
export declare const AUTH_TOOL_AUTHORIZE = "aiwork_authorize";
/** 收敛授权结果（第二段）。 */
export declare const AUTH_TOOL_AUTHORIZE_COMPLETE = "aiwork_authorize_complete";
/** 凭据/连接状态自检。 */
export declare const AUTH_TOOL_STATUS = "aiwork_status";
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
export declare function sanitizeValueSchema(schema: unknown, dropped?: Set<string>, isProperty?: boolean): Record<string, unknown>;
/**
 * 把 MCP 的 JSON Schema 入参转成 DSH 的 `parameters` 形状。
 *
 * 两步：**位置感知的清理**（DSH DSL 不支持的关键字、以及位置不对的 `required`
 * 都会让注册失败）+ **required 摊平**（MCP 的顶层 `required: string[]` →
 * 每个属性的 `required: boolean`）。
 * @param schema - MCP 工具声明的 inputSchema。
 * @returns DSH 的 parameters 对象与被丢弃的关键字。
 */
export declare function toParameters(schema: McpTool['inputSchema']): {
  parameters: Record<string, Record<string, unknown>>;
  dropped: Set<string>;
};
/**
 * 组装一个 MCP 工具对应的 DSH 工具载荷。
 *
 * 拆出来是为了能在测试里断言"注册出来的形状对不对"，不必真连一次 MCP。
 * @param tool - MCP 工具。
 * @param options - 生效配置。
 * @returns `defineTool` 需要的字段（不含 execute）。
 */
export declare function toolBlueprint(tool: McpTool, options: Options): {
  name: string;
  description: string;
  parameters: Record<string, Record<string, unknown>>;
  dropped: Set<string>;
};
/**
 * 注册 `yxl-dsh-ai-work-mcp` 插件。
 * @param ctx - 插件上下文（提供 `tools`）。
 * @param config - 部署配置。
 */
export declare function apply(ctx: Context, config: Partial<PluginConfig> | undefined): void;
//#endregion
export type { AiworkAuthActions, AiworkAuthorizeView, AiworkCompleteView, AiworkStatusView, AiworkVerifyView, AuthState, McpCallResult, McpContent, McpTool, PendingAuthorization, PluginConfig, RefreshOutcome, StoredTokens, TokenOptions, TokenSet };
//# sourceMappingURL=index.d.ts.map