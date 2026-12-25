import { defineTool } from "@deepseek-ai/dsh-tools";
import z from "@deepseek-ai/schemastery";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
//#region src/config.ts
/**
* 插件配置的 schema。
*
* ⚠️ 实测：DSH **不会**把 schema 的 `.default(...)` 折进 `apply` 收到的 config，
* 所以下面的默认值只服务于类型与文档，执行期兜底在 `resolveOptions` 里，两处要一起改。
*/
/** 默认的 MCP 端点（AI-work）。 */
const DEFAULT_MCP_URL = "https://worklog.xt-central.cn/api/mcp";
/** 默认的 token 端点。 */
const DEFAULT_TOKEN_ENDPOINT = "https://worklog.xt-central.cn/api/ai/token";
/** 默认的 OAuth 客户端 id（AI-work 平台注册的 public client）。 */
const DEFAULT_CLIENT_ID = "ai-work-mcp";
/** 默认 scope。 */
const DEFAULT_SCOPE = [
	"report.read",
	"department-daily.read",
	"report.write",
	"report.submit",
	"knowledge.read",
	"knowledge.write",
	"task.read",
	"task.write"
].join(" ");
/**
* 默认需要人工审批的工具（服务端原始名）。
*
* 这份清单是「提交前必须确认」的**执行面**：写操作在这里 → DSH 会真的拦下来问人。
* 光靠提示词约束是不可靠的，实测模型在长对话里会漏掉。
*/
const DEFAULT_APPROVAL_TOOLS = [
	"submit_daily_report",
	"update_task_progress",
	"save_my_weekly_report",
	"submit_my_weekly_report",
	"create_knowledge_draft",
	"create_knowledge_library_draft",
	"append_knowledge_document",
	"update_knowledge_document"
];
const Config = z.object({
	/** 凭据文件路径；`~` 会展开成用户主目录。 */
	authFile: z.string().default("~/.dsh/aiwork-mcp-auth.json"),
	/** 凭据文件里存 token 的条目名。 */
	authKey: z.string().default("ai-work"),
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
	refreshIntervalMs: z.number().default(6e5),
	/** 单次 MCP 请求超时（毫秒）。 */
	requestTimeoutMs: z.number().default(6e4),
	/** 工具名前缀，避免与其它插件撞名。 */
	toolPrefix: z.string().default("aiwork_"),
	/** 需人工审批的工具名（服务端原始名）。 */
	approvalTools: z.array(z.string()).default(DEFAULT_APPROVAL_TOOLS),
	/** 未在 `approvalTools` 里列出的工具如何处理；`ask` 更安全，但会打扰只读操作。 */
	unknownToolPolicy: z.union([z.const("ask"), z.const("allow")]).default("ask"),
	/** 启动时是否连接并注册工具（关掉可以只做排错）。 */
	registerTools: z.boolean().default(true)
});
/**
* 把 `~` 展开成用户主目录。
*
* 为什么不依赖 shell 展开：插件是进程内跑的，没有 shell；而配置里写绝对路径
* 又不便于换机器。这里显式支持 `~` 与 `~/`。
* @param path - 可能是 `~` 开头的路径。
* @returns 绝对路径。
*/
function expandHome(path) {
	const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
	if (path === "~") return home;
	if (path.startsWith("~/") || path.startsWith("~\\")) return `${home}${path.slice(1)}`;
	return path;
}
/**
* 解析执行期配置。
* @param config - `apply` 收到的原始配置。
* @returns 生效配置。
*/
function resolveOptions(config) {
	const num = (value, fallback) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
	const list = config?.approvalTools ?? DEFAULT_APPROVAL_TOOLS;
	return {
		authFile: expandHome(config?.authFile?.trim() || "~/.dsh/aiwork-mcp-auth.json"),
		authKey: config?.authKey?.trim() || "ai-work",
		mcpUrl: config?.mcpUrl?.trim() || "https://worklog.xt-central.cn/api/mcp",
		tokenEndpoint: config?.tokenEndpoint?.trim() || "https://worklog.xt-central.cn/api/ai/token",
		clientId: config?.clientId?.trim() || "ai-work-mcp",
		scope: config?.scope?.trim() || DEFAULT_SCOPE,
		refreshAheadSeconds: num(config?.refreshAheadSeconds, 600),
		refreshIntervalMs: num(config?.refreshIntervalMs, 6e5),
		requestTimeoutMs: num(config?.requestTimeoutMs, 6e4),
		toolPrefix: config?.toolPrefix ?? "aiwork_",
		approvalTools: new Set(list),
		unknownToolPolicy: config?.unknownToolPolicy === "allow" ? "allow" : "ask",
		registerTools: config?.registerTools !== false
	};
}
//#endregion
//#region src/mcp.ts
/** 调用过程中出现的可读错误。 */
var McpError = class extends Error {
	/** HTTP 状态码；非 HTTP 层错误时为 undefined。 */
	status;
	/** 服务端给的 OAuth 挑战信息（`WWW-Authenticate`），用于判断该不该刷新 token。 */
	challenge;
	/**
	* @param message - 面向人的说明。
	* @param options - 状态码与挑战头。
	*/
	constructor(message, options = {}) {
		super(message);
		this.name = "McpError";
		this.status = options.status;
		this.challenge = options.challenge;
	}
};
/**
* 把可能带 SSE 前缀的响应体解析成 JSON-RPC 对象。
* @param text - 响应原文。
* @returns 解析出的对象；解析不出返回 undefined。
*/
function parseRpcPayload(text) {
	for (const rawLine of text.split("\n")) {
		const line = rawLine.trim();
		if (line.length === 0) continue;
		const candidate = line.startsWith("data:") ? line.slice(5).trim() : line;
		if (!candidate.startsWith("{")) continue;
		try {
			return JSON.parse(candidate);
		} catch {}
	}
}
/**
* 把 MCP 结果里的人类可读文本拼出来。
*
* 优先用 `content` 里的 text 块；没有文本时退回整段 JSON（例如服务端只给
* `structuredContent`）。这样模型至少能看到原始内容，而不是一句空白。
* @param result - `tools/call` 的结果。
* @returns 面向模型的文本。
*/
function renderResult(result) {
	const texts = (result.content ?? []).filter((block) => block.type === "text" && typeof block.text === "string").map((block) => block.text);
	if (texts.length > 0) {
		const joined = texts.join("\n");
		return result.structuredContent === void 0 ? joined : `${joined}\n\n结构化结果：\n${JSON.stringify(result.structuredContent, null, 2)}`;
	}
	return JSON.stringify(result, null, 2);
}
/** 一次 MCP 会话（连接语义上是无状态的，这里只是复用配置）。 */
var McpHttpClient = class {
	options;
	sessionId;
	requestId = 0;
	/**
	* @param options - 端点、token 提供者与超时。
	*/
	constructor(options) {
		this.options = options;
	}
	/**
	* 发一次 JSON-RPC 请求。
	* @param method - 方法名。
	* @param params - 参数。
	* @param retryOn401 - 内部用：401 换过 token 后只重试一次。
	* @returns `result` 字段的内容。
	*/
	async request(method, params, retryOn401 = true) {
		const token = await this.options.getToken();
		this.requestId += 1;
		const headers = {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: `Bearer ${token}`,
			"mcp-protocol-version": "2025-06-18"
		};
		if (this.sessionId !== void 0) headers["mcp-session-id"] = this.sessionId;
		let response;
		try {
			response = await fetch(this.options.url, {
				method: "POST",
				headers,
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: this.requestId,
					method,
					params
				}),
				signal: AbortSignal.timeout(this.options.timeoutMs ?? 6e4)
			});
		} catch (error) {
			throw new McpError(`请求 ${method} 失败（连不上或超时）：${error instanceof Error ? error.message : String(error)}`);
		}
		if (response.status === 401 && retryOn401 && this.options.onUnauthorized !== void 0) {
			if (await this.options.onUnauthorized()) return await this.request(method, params, false);
		}
		const text = await response.text();
		if (!response.ok) throw new McpError(`${method} 返回 HTTP ${response.status}：${text.slice(0, 300)}`, {
			status: response.status,
			...response.headers.get("www-authenticate") !== null ? { challenge: response.headers.get("www-authenticate") } : {}
		});
		const session = response.headers.get("mcp-session-id");
		if (session !== null) this.sessionId = session;
		const payload = parseRpcPayload(text);
		if (payload === void 0) throw new McpError(`${method} 的响应无法解析：${text.slice(0, 200)}`);
		const rpcError = payload.error;
		if (rpcError !== void 0) throw new McpError(`${method} 返回错误 ${rpcError.code ?? ""}：${rpcError.message ?? "(无说明)"}`);
		return payload.result;
	}
	/** 握手。返回服务端信息与它声明的能力。 */
	async initialize() {
		const result = await this.request("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: {
				name: "yxl-dsh-ai-work-mcp",
				version: "0.3.0"
			}
		});
		try {
			const token = await this.options.getToken();
			await fetch(this.options.url, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: `Bearer ${token}`,
					...this.sessionId !== void 0 ? { "mcp-session-id": this.sessionId } : {}
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/initialized"
				}),
				signal: AbortSignal.timeout(this.options.timeoutMs ?? 6e4)
			});
		} catch {}
		return result;
	}
	/** 列出服务端暴露的工具。 */
	async listTools() {
		return (await this.request("tools/list", {})).tools ?? [];
	}
	/**
	* 调用一个工具。
	* @param name - 服务端原始工具名。
	* @param args - 入参。
	* @returns 调用结果。
	*/
	async callTool(name, args) {
		return await this.request("tools/call", {
			name,
			arguments: args
		});
	}
};
//#endregion
//#region src/oauth.ts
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
/**
* 从本插件独立的凭据文件里读 tokens。
*
* 刷新时会把轮换后的 refresh_token 原子写回同一个文件，并保留 root 里的
* 其它字段，避免误删未知元数据。
* @param authFile - 凭据文件路径。
* @param key - 条目名，默认 `ai-work`。
* @returns tokens 与整个文件的解析结果（写回时要保留其它条目）。
*/
function readTokens(authFile, key = "ai-work") {
	const root = JSON.parse(readFileSync(authFile, "utf-8"));
	const entry = root[key];
	if (entry?.tokens?.refreshToken === void 0 || entry.tokens.refreshToken.length === 0) throw new Error(`${authFile} 的 ${key} 条目里没有 refreshToken——需要重新授权（调用 aiwork_authorize 工具）`);
	return {
		tokens: entry.tokens,
		root
	};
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
function readTokensSafe(authFile, key = "ai-work") {
	let text;
	try {
		text = readFileSync(authFile, "utf-8");
	} catch {
		return {
			state: "missing",
			root: {},
			reason: `凭据文件不存在：${authFile}`
		};
	}
	let root;
	try {
		root = JSON.parse(text);
	} catch {
		return {
			state: "invalid",
			root: {},
			reason: `凭据文件不是合法 JSON：${authFile}`
		};
	}
	const entry = root[key];
	if (entry?.tokens?.refreshToken === void 0 || entry.tokens.refreshToken.length === 0) return {
		state: "needs-auth",
		root,
		reason: `${authFile} 的 ${key} 条目缺少 refreshToken`
	};
	return {
		state: "ok",
		tokens: entry.tokens,
		root
	};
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
function writeTokens(authFile, root, tokens, key = "ai-work", serverUrl) {
	const entry = root[key] ?? {};
	entry.tokens = tokens;
	if (serverUrl !== void 0 && entry.serverUrl === void 0) entry.serverUrl = serverUrl;
	root[key] = entry;
	mkdirSync(dirname(authFile), { recursive: true });
	const temp = join(dirname(authFile), `.${Date.now()}.mcp-auth.tmp`);
	writeFileSync(temp, `${JSON.stringify(root, null, 2)}\n`, "utf-8");
	renameSync(temp, authFile);
}
/** 带自动刷新的 token 持有者。 */
var TokenManager = class {
	options;
	/** 当前凭据状态；`ok` 之外的取值下 `ensureFresh` 会抛可读错误。 */
	authState;
	/** 失败原因（`authState !== 'ok'` 时给出）。 */
	authReason;
	tokens;
	root;
	/** 同一时刻只允许一个刷新在飞；否则并发刷新会互相作废 refresh_token。 */
	inflight;
	/**
	* 构造时**不抛异常**：凭据缺失是正常状态（首次使用 / 授权失效），
	* 插件应当照常加载并把"去授权"这条路摆出来。
	* @param options - 凭据文件与 token 端点。
	*/
	constructor(options) {
		this.options = options;
		const read = readTokensSafe(options.authFile, options.authKey);
		this.authState = read.state;
		this.authReason = read.reason;
		this.tokens = read.tokens;
		this.root = read.root;
	}
	/** 当前凭据状态。 */
	get state() {
		return this.authState;
	}
	/** 凭据不可用时的原因。 */
	get stateReason() {
		return this.authReason;
	}
	/** 当前 access token；无凭据时为空串。 */
	get accessToken() {
		return this.tokens?.accessToken ?? "";
	}
	/** 当前 tokens 的快照；无凭据时为 undefined。 */
	get snapshot() {
		return this.tokens === void 0 ? void 0 : { ...this.tokens };
	}
	/** 距离到期的秒数（可能为负）；无凭据时返回 `-Infinity`（立刻需要授权）。 */
	get secondsToExpiry() {
		if (this.tokens === void 0) return Number.NEGATIVE_INFINITY;
		return Math.floor(this.tokens.expiresAt - Date.now() / 1e3);
	}
	/**
	* 接管一组新 token（授权流程成功后调用），并**立即落盘**。
	*
	* 授权可能发生在凭据文件还不存在时，所以这里要先合并已有内容再写：
	* `root` 在构造时可能是空对象，写回时要靠 `serverUrl` 建出完整条目。
	* @param tokens - 新的 token 组合。
	*/
	adopt(tokens) {
		writeTokens(this.options.authFile, this.root, tokens, this.options.authKey, this.options.serverUrl);
		this.tokens = tokens;
		this.authState = "ok";
		this.authReason = void 0;
	}
	/**
	* 必要时刷新。
	* @param force - true 时无条件刷新（401 后重试用）。
	* @returns 刷新结果；未到刷新窗口时 `refreshed: false`。
	*/
	async ensureFresh(force = false) {
		if (this.tokens === void 0 || this.authState !== "ok") throw new Error(`AI-work 凭据不可用（${this.authState}）：${this.authReason ?? "未知原因"}。请调用 aiwork_authorize 重新授权。`);
		const ahead = this.options.refreshAheadSeconds ?? 600;
		const current = this.tokens;
		if (!force && this.secondsToExpiry > ahead) return {
			accessToken: current.accessToken,
			refreshToken: current.refreshToken,
			expiresAt: current.expiresAt,
			expiresIn: this.secondsToExpiry,
			refreshed: false
		};
		this.inflight ??= this.doRefresh().finally(() => {
			this.inflight = void 0;
		});
		return await this.inflight;
	}
	/** 真正发刷新请求并落盘。 */
	async doRefresh() {
		const current = this.tokens;
		if (current === void 0) throw new Error("内部错误：无 token 却走到刷新");
		const scope = (this.options.scope?.trim() ?? "") || current.scope;
		const response = await fetch(this.options.tokenEndpoint, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: current.refreshToken,
				client_id: this.options.clientId,
				...scope.length > 0 ? { scope } : {}
			}),
			signal: AbortSignal.timeout(3e4)
		});
		const text = await response.text();
		let payload;
		try {
			payload = JSON.parse(text);
		} catch {
			throw new Error(`刷新 token 的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`);
		}
		if (!response.ok || payload.access_token === void 0) {
			if (payload.error === "invalid_grant") {
				this.authState = "needs-auth";
				this.authReason = "refresh_token 已被服务端作废（可能被别处用过）";
			}
			const hint = payload.error === "invalid_grant" ? "——refresh_token 已作废，请调用 aiwork_authorize 重新授权" : "";
			throw new Error(`刷新 token 失败（HTTP ${response.status}）：${payload.error ?? ""} ${payload.error_description ?? ""}${hint}`);
		}
		const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 1800;
		const next = {
			accessToken: payload.access_token,
			refreshToken: payload.refresh_token ?? current.refreshToken,
			expiresAt: Math.floor(Date.now() / 1e3) + expiresIn,
			scope: payload.scope ?? scope
		};
		writeTokens(this.options.authFile, this.root, next, this.options.authKey, this.options.serverUrl);
		this.tokens = next;
		return {
			accessToken: next.accessToken,
			refreshToken: next.refreshToken,
			expiresAt: next.expiresAt,
			expiresIn,
			refreshed: true
		};
	}
};
//#endregion
//#region src/remote.ts
/** 暴露给 DSH 设置页的 Remote 服务，命名空间 `aiworkAuth`。 */
var AiworkAuthRemote = class extends TypertRemoteService {
	actions;
	constructor(ctx, actions) {
		super(ctx, "aiworkAuth");
		this.actions = actions;
	}
	/** 当前凭据、刷新参数与工具注册数量。 */
	status() {
		return this.actions.status();
	}
	/** 发起 OAuth：返回授权 URL，并按 open 决定是否由 host 打开浏览器。 */
	async beginAuthorization(open) {
		return await this.actions.beginAuthorization(open);
	}
	/** 等待浏览器回调并完成 token 落盘；timeoutSeconds 上限 300 秒。 */
	async completeAuthorization(timeoutSeconds) {
		return await this.actions.completeAuthorization(timeoutSeconds);
	}
	/** 用当前 access token 实际请求一次 MCP（initialize + tools/list）。 */
	async verify() {
		return await this.actions.verify();
	}
};
/**
* 用 `Remote` 装饰器等价地标记原型方法，但不依赖 TS/打包器转译装饰器语法。
* `Remote` 的 addInitializer 在实例构造时调用；这里以原型代表实例执行一次即可。
*/
function markRemoteMethods(prototype, names) {
	for (const name of names) {
		const method = prototype[name];
		if (typeof method !== "function") continue;
		const initializers = [];
		Remote(method, {
			kind: "method",
			name,
			static: false,
			private: false,
			addInitializer(initializer) {
				initializers.push(initializer);
			}
		});
		const instance = Object.create(prototype);
		for (const initializer of initializers) initializer.call(instance);
	}
}
markRemoteMethods(AiworkAuthRemote.prototype, [
	"status",
	"beginAuthorization",
	"completeAuthorization",
	"verify"
]);
//#endregion
//#region src/authorize.ts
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
/** base64url 编码（PKCE 要求，无填充）。 */
const b64url = (buffer) => buffer.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
/**
* 从 MCP 端点推导 OAuth 元数据地址。
* @param mcpUrl - MCP 端点。
* @returns 保护资源元数据 URL 与 issuer。
*/
function protectedResourceMetadataUrl(mcpUrl) {
	const url = new URL(mcpUrl);
	return {
		metadataUrl: `${url.origin}/.well-known/oauth-protected-resource${url.pathname}`,
		origin: url.origin
	};
}
/**
* 发现授权服务器元数据。
*
* 先问保护资源元数据"谁是授权服务器"（服务端会在 401 里给出这个 URL），
* 再问授权服务器"token/注册端点在哪个 URL"。两步都留了同域回退。
* @param mcpUrl - MCP 端点。
* @returns 三个端点与 issuer。
*/
async function discoverEndpoints(mcpUrl) {
	const { metadataUrl, origin } = protectedResourceMetadataUrl(mcpUrl);
	let issuer = origin;
	try {
		const response = await fetch(metadataUrl, { signal: AbortSignal.timeout(15e3) });
		if (response.ok) issuer = (await response.json()).authorization_servers?.[0] ?? origin;
	} catch {}
	const base = issuer.replace(/\/$/, "");
	let authorizationEndpoint = `${base}/api/ai/authorize`;
	let tokenEndpoint = `${base}/api/ai/token`;
	let registrationEndpoint = `${base}/api/ai/register`;
	try {
		const response = await fetch(`${base}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(15e3) });
		if (response.ok) {
			const meta = await response.json();
			authorizationEndpoint = meta.authorization_endpoint ?? authorizationEndpoint;
			tokenEndpoint = meta.token_endpoint ?? tokenEndpoint;
			registrationEndpoint = meta.registration_endpoint ?? registrationEndpoint;
		}
	} catch {}
	return {
		issuer,
		authorizationEndpoint,
		tokenEndpoint,
		registrationEndpoint
	};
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
async function registerClient(registrationEndpoint, redirectUri, options) {
	const response = await fetch(registrationEndpoint, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			client_name: options.clientName,
			redirect_uris: [redirectUri],
			grant_types: ["authorization_code", "refresh_token"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
			scope: options.scope
		}),
		signal: AbortSignal.timeout(2e4)
	});
	const text = await response.text();
	if (!response.ok) throw new Error(`动态注册客户端失败（HTTP ${response.status}）：${text.slice(0, 200)}`);
	const payload = JSON.parse(text);
	if (payload.client_id === void 0 || payload.client_id.length === 0) throw new Error(`动态注册没有返回 client_id：${text.slice(0, 200)}`);
	return payload.client_id;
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
function browserLaunchCommand(platform, url) {
	if (platform === "win32") return {
		command: "rundll32.exe",
		args: ["url.dll,FileProtocolHandler", url]
	};
	if (platform === "darwin") return {
		command: "open",
		args: [url]
	};
	return {
		command: "xdg-open",
		args: [url]
	};
}
/**
* 在浏览器里打开一个 URL。
* @param url - 要打开的地址（必须包含完整查询串）。
*/
function openBrowser(url) {
	try {
		const launch = browserLaunchCommand(process.platform, url);
		spawn(launch.command, launch.args, {
			detached: true,
			stdio: "ignore"
		}).unref();
	} catch {}
}
/**
* 开始一次授权：注册 client、起回调服务、拼 URL、开浏览器。
* @param options - 端点与 scope。
* @returns 进行中的授权句柄（含 URL 与等待 code 的 Promise）。
*/
async function beginAuthorization(options) {
	const port = options.port ?? 0;
	const server = createServer();
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve());
	});
	const address = server.address();
	if (address === null || typeof address === "string") {
		server.close();
		throw new Error("回调服务拿不到端口");
	}
	const redirectUri = `http://127.0.0.1:${address.port}/callback`;
	const clientId = await registerClient(options.registrationEndpoint, redirectUri, {
		clientName: options.clientName,
		scope: options.scope
	});
	const verifier = b64url(randomBytes(32));
	const challenge = b64url(createHash("sha256").update(verifier).digest());
	const state = b64url(randomBytes(16));
	const url = new URL(options.authorizationEndpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", clientId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("scope", options.scope);
	url.searchParams.set("state", state);
	url.searchParams.set("code_challenge", challenge);
	url.searchParams.set("code_challenge_method", "S256");
	const TIMEOUT_MS = 6e5;
	const code = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			server.close();
			reject(/* @__PURE__ */ new Error("等待授权超时（10 分钟）——请重跑一次 aiwork_authorize"));
		}, TIMEOUT_MS);
		timer.unref?.();
		server.on("request", (request, response) => {
			const requestUrl = new URL(request.url ?? "/", redirectUri);
			if (requestUrl.pathname !== "/callback") {
				response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
				response.end("not found");
				return;
			}
			const error = requestUrl.searchParams.get("error");
			const returnedState = requestUrl.searchParams.get("state");
			const received = requestUrl.searchParams.get("code");
			response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			response.end(error !== null ? `<h2>授权失败</h2><p>${error}：${requestUrl.searchParams.get("error_description") ?? ""}</p>` : "<h2>授权成功</h2><p>可以关闭此页面，回到对话里继续。</p>");
			clearTimeout(timer);
			server.close();
			if (error !== null) reject(/* @__PURE__ */ new Error(`授权被拒：${error} ${requestUrl.searchParams.get("error_description") ?? ""}`));
			else if (returnedState !== state) reject(/* @__PURE__ */ new Error("state 不匹配，可能是 CSRF，已中止本次授权"));
			else if (received === null) reject(/* @__PURE__ */ new Error("回调里没有 code"));
			else resolve(received);
		});
	});
	code.catch(() => {});
	return {
		state,
		verifier,
		url: url.toString(),
		redirectUri,
		clientId,
		code,
		close: () => server.close()
	};
}
/**
* 用授权码换 token。
* @param tokenEndpoint - token 端点。
* @param params - code / verifier / redirect / clientId。
* @returns 新的 token 组合。
*/
async function exchangeCode(tokenEndpoint, params) {
	const response = await fetch(tokenEndpoint, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: params.code,
			redirect_uri: params.redirectUri,
			client_id: params.clientId,
			code_verifier: params.verifier
		}),
		signal: AbortSignal.timeout(3e4)
	});
	const text = await response.text();
	let payload;
	try {
		payload = JSON.parse(text);
	} catch {
		throw new Error(`换取 token 的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`);
	}
	if (!response.ok || payload.access_token === void 0) throw new Error(`换取 token 失败（HTTP ${response.status}）：${payload.error ?? ""} ${payload.error_description ?? ""}`);
	const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 1800;
	return {
		accessToken: payload.access_token,
		refreshToken: payload.refresh_token ?? "",
		expiresAt: Math.floor(Date.now() / 1e3) + expiresIn,
		scope: payload.scope ?? "",
		expiresIn
	};
}
//#endregion
//#region src/index.ts
/** Loader 条目的显示名。 */
const name = "yxl-dsh-ai-work-mcp";
/** 需要的服务；DSH 等它们就绪后才执行 apply。 */
const inject = ["tools"];
/** 凭据不可用时也一律注册的工具名（它们不依赖 token）。 */
const AUTH_TOOL_AUTHORIZE = "aiwork_authorize";
/** 收敛授权结果（第二段）。 */
const AUTH_TOOL_AUTHORIZE_COMPLETE = "aiwork_authorize_complete";
/** 凭据/连接状态自检。 */
const AUTH_TOOL_STATUS = "aiwork_status";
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
const SUPPORTED_VALUE_KEYS = /* @__PURE__ */ new Set([
	"type",
	"description",
	"title",
	"default",
	"examples",
	"enum",
	"const",
	"oneOf",
	"items",
	"properties",
	"additionalProperties"
]);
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
function sanitizeValueSchema(schema, dropped = /* @__PURE__ */ new Set(), isProperty = false) {
	if (schema === null || typeof schema !== "object" || Array.isArray(schema)) return { type: "json" };
	const source = schema;
	const result = {};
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
	function collectRequired(node) {
		const declared = node.required;
		return Array.isArray(declared) ? new Set(declared.map((item) => String(item))) : /* @__PURE__ */ new Set();
	}
	const requiredNames = collectRequired(source);
	for (const [key, value] of Object.entries(source)) {
		if (key === "required") {
			if (!isProperty) dropped.add("required");
			else if (value === true) result.required = true;
			continue;
		}
		if (!SUPPORTED_VALUE_KEYS.has(key)) {
			dropped.add(key);
			continue;
		}
		if (key === "properties" && value !== null && typeof value === "object" && !Array.isArray(value)) {
			const nested = {};
			for (const [name, child] of Object.entries(value)) {
				const sanitized = sanitizeValueSchema(child, dropped, true);
				if (requiredNames.has(name)) sanitized.required = true;
				nested[name] = sanitized;
			}
			result.properties = nested;
			continue;
		}
		if (key === "items") {
			result.items = sanitizeValueSchema(value, dropped, false);
			continue;
		}
		result[key] = value;
	}
	if (Object.keys(result).length === 0) return { type: "json" };
	return result;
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
function toParameters(schema) {
	const required = new Set(schema?.required ?? []);
	const dropped = /* @__PURE__ */ new Set();
	const parameters = {};
	const properties = schema?.properties;
	if (properties === void 0 || properties === null || typeof properties !== "object" || Array.isArray(properties)) return {
		parameters,
		dropped
	};
	for (const [key, rawSchema] of Object.entries(properties)) {
		const sanitized = sanitizeValueSchema(rawSchema, dropped, true);
		if (required.has(key)) sanitized.required = true;
		parameters[key] = sanitized;
	}
	return {
		parameters,
		dropped
	};
}
/**
* 组装一个 MCP 工具对应的 DSH 工具载荷。
*
* 拆出来是为了能在测试里断言"注册出来的形状对不对"，不必真连一次 MCP。
* @param tool - MCP 工具。
* @param options - 生效配置。
* @returns `defineTool` 需要的字段（不含 execute）。
*/
function toolBlueprint(tool, options) {
	const title = tool.title !== void 0 && tool.title.length > 0 ? `（${tool.title}）` : "";
	const description = tool.description ?? `AI-work 工具 ${tool.name}`;
	const { parameters, dropped } = toParameters(tool.inputSchema);
	return {
		name: `${options.toolPrefix}${tool.name}`,
		description: `${description}${title}【来源】AI-work 平台（远程 MCP）。只读工具可直接调用；写操作执行前会弹确认，需要用户批准。`,
		parameters,
		dropped
	};
}
/**
* 注册 `yxl-dsh-ai-work-mcp` 插件。
* @param ctx - 插件上下文（提供 `tools`）。
* @param config - 部署配置。
*/
function apply(ctx, config) {
	const options = resolveOptions(config);
	/** 已注册工具的 disposer；重连后重新注册前先撤旧的。 */
	let disposers = [];
	/**
	* 注册一个工具并记住它的 disposer。
	*
	* `ctx.tools.register` 在真实 DSH 里返回 disposer 函数，但**假上下文（冒烟脚本的
	* Proxy）可能返回 undefined**——无条件当函数调用会抛 `dispose is not a function`，
	* 表现为"插件加载失败"（本机实测踩过）。这里只收真函数，其余忽略。
	* @param tool - `defineTool` 的产物。
	*/
	const registerTool = (tool) => {
		const disposer = ctx.tools.register(tool);
		if (typeof disposer === "function") disposers.push(disposer);
	};
	/** 撤掉所有已注册的 MCP 工具。 */
	const disposeTools = () => {
		for (const dispose of disposers) try {
			dispose();
		} catch {}
		disposers = [];
	};
	const tokens = new TokenManager({
		authFile: options.authFile,
		authKey: options.authKey,
		tokenEndpoint: options.tokenEndpoint,
		clientId: options.clientId,
		scope: options.scope,
		serverUrl: options.mcpUrl,
		refreshAheadSeconds: options.refreshAheadSeconds
	});
	/** 进行中的授权（一次只允许一个，避免多个回调服务抢端口）。 */
	let pending;
	/** 定时刷新/重连心跳（凭据就绪后才启动；启动后保持幂等）。 */
	let heartbeatTimer;
	const refreshAfterUnauthorized = async () => {
		try {
			const outcome = await tokens.ensureFresh(true);
			console.warn(`[yxl-dsh-ai-work-mcp] 收到 401，已强制刷新 token（新到期 ${(/* @__PURE__ */ new Date(outcome.expiresAt * 1e3)).toLocaleString()}）`);
			return true;
		} catch (error) {
			console.error(`[yxl-dsh-ai-work-mcp] 401 后刷新失败：${error instanceof Error ? error.message : String(error)}`);
			return false;
		}
	};
	const makeClient = () => new McpHttpClient({
		url: options.mcpUrl,
		timeoutMs: options.requestTimeoutMs,
		getToken: async () => (await tokens.ensureFresh()).accessToken,
		onUnauthorized: refreshAfterUnauthorized
	});
	const client = makeClient();
	/** 开始一次重新授权（注册 client、起回调、开浏览器）。 */
	const startAuthorization = async (open) => {
		pending?.close();
		const endpoints = await discoverEndpoints(options.mcpUrl);
		const created = await beginAuthorization({
			mcpUrl: options.mcpUrl,
			registrationEndpoint: endpoints.registrationEndpoint,
			authorizationEndpoint: endpoints.authorizationEndpoint,
			tokenEndpoint: endpoints.tokenEndpoint,
			clientName: "dsh yxl-dsh-ai-work-mcp",
			scope: options.scope
		});
		pending = {
			...created,
			startedAt: Date.now()
		};
		if (open) openBrowser(created.url);
		return created;
	};
	/** 收 Cаllback 结果并落盘。 */
	const finishAuthorization = async (timeoutMs) => {
		const active = pending;
		if (active === void 0) return {
			ok: false,
			message: "当前没有进行中的授权。请先调用 aiwork_authorize。"
		};
		const endpoints = await discoverEndpoints(options.mcpUrl);
		let code;
		try {
			code = await Promise.race([active.code, new Promise((_resolve, reject) => {
				setTimeout(() => reject(/* @__PURE__ */ new Error("TIMEOUT")), timeoutMs).unref?.();
			})]);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (message === "TIMEOUT") return {
				ok: false,
				message: `还没收到浏览器回调（已等 ${Math.round(timeoutMs / 1e3)} 秒）。请确认浏览器里已完成授权；完成后再次调用本工具即可。授权链接 10 分钟内有效。`
			};
			active.close();
			pending = void 0;
			return {
				ok: false,
				message: `授权失败：${message}`
			};
		}
		try {
			const set = await exchangeCode(endpoints.tokenEndpoint, {
				code,
				verifier: active.verifier,
				redirectUri: active.redirectUri,
				clientId: active.clientId
			});
			if (set.refreshToken.length === 0) return {
				ok: false,
				message: "服务端没有返回 refresh_token，无法长期使用；请重跑 aiwork_authorize。"
			};
			tokens.adopt({
				accessToken: set.accessToken,
				refreshToken: set.refreshToken,
				expiresAt: set.expiresAt,
				scope: set.scope.length > 0 ? set.scope : options.scope
			});
			active.close();
			pending = void 0;
			startHeartbeat();
			registerAll().catch((error) => {
				console.error(`[yxl-dsh-ai-work-mcp] 授权后注册工具失败：${error instanceof Error ? error.message : String(error)}`);
			});
			return {
				ok: true,
				message: `✅ 授权成功，凭据已写入 ${options.authFile}（有效期 ${set.expiresIn} 秒，插件会自动刷新）。正在注册 AI-work 工具，稍后即可使用。`
			};
		} catch (error) {
			active.close();
			pending = void 0;
			return {
				ok: false,
				message: `换取 token 失败：${error instanceof Error ? error.message : String(error)}`
			};
		}
	};
	/** DSH 公开名 → MCP 原始名，供审批门反查（前缀可配置，所以不能靠字符串裁剪）。 */
	const toolNameMap = /* @__PURE__ */ new Map();
	/** 授权/状态类工具名：它们不受审批门约束（本身就是"请用户确认"的动作）。 */
	const authToolNames = /* @__PURE__ */ new Set([
		AUTH_TOOL_AUTHORIZE,
		AUTH_TOOL_AUTHORIZE_COMPLETE,
		AUTH_TOOL_STATUS
	]);
	/**
	* 注册三个**不依赖 token** 的工具。
	*
	* 为什么要单独注册：凭据失效时其余 24 个工具都不可用，若一个都不注册，
	* 用户看到的是"工具凭空消失"，没有任何自助恢复的入口（本机实测踩过）。
	* 这三个工具直接把"重新授权 / 看状态"摆到模型面前。
	*/
	const registerAuthTools = () => {
		registerTool(defineTool({
			name: AUTH_TOOL_AUTHORIZE,
			description: "重新授权 AI-work（OAuth 授权码 + PKCE）。返回一条授权 URL 并在浏览器里打开；用户在浏览器完成登录后，再调用 aiwork_authorize_complete 收尾。当 aiwork_* 工具报\"凭据不可用/已作废\"时用它。",
			parameters: { open_browser: {
				type: "boolean",
				description: "是否自动打开浏览器（默认 true）；无法自动打开时仍会返回 URL 供手工点击。"
			} },
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			async execute(args) {
				const open = args.open_browser !== false;
				const created = await startAuthorization(open);
				return [
					"已发起 AI-work 授权，请在浏览器完成登录确认：",
					"",
					created.url,
					"",
					`回调监听：${created.redirectUri}`,
					"完成后调用 `aiwork_authorize_complete` 收尾（链接 10 分钟内有效）。",
					"若浏览器没有自动打开，请手工复制上面的 URL。"
				].join("\n");
			}
		}));
		registerTool(defineTool({
			name: AUTH_TOOL_AUTHORIZE_COMPLETE,
			description: "收敛 AI-work 授权结果：等浏览器回调、换取 token 并落盘，随后自动注册全部 AI-work 工具。需先调用 aiwork_authorize 拿到授权链接并由用户在浏览器完成。",
			parameters: { timeout_seconds: {
				type: "number",
				description: "最多等待多少秒（默认 60）。超时不算失败——授权链接仍有效，稍后再调本工具即可。"
			} },
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			async execute(args) {
				const seconds = args.timeout_seconds;
				const timeoutMs = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) * 1e3 : 6e4;
				return (await finishAuthorization(timeoutMs)).message;
			}
		}));
		registerTool(defineTool({
			name: AUTH_TOOL_STATUS,
			description: "查看 AI-work 连接状态：凭据是否可用、access token 还有多久过期、已注册多少工具、刷新参数。排查\"工具没出现/调用失败\"时先看它。",
			parameters: {},
			output: {
				schema: { type: "string" },
				render: (_args, value) => [{
					type: "text",
					text: value
				}]
			},
			async execute() {
				const snapshot = tokens.snapshot;
				const registeredTools = toolNameMap.size;
				return [
					"📡 AI-work MCP 状态",
					`- 端点：${options.mcpUrl}`,
					`- 凭据：${tokens.state}${tokens.stateReason !== void 0 ? `（${tokens.stateReason}）` : ""}`,
					`- 凭据文件：${options.authFile}`,
					snapshot === void 0 ? "- access token：（无）" : `- access token：${snapshot.accessToken.slice(0, 4)}…${snapshot.accessToken.slice(-4)}，到期 ${(/* @__PURE__ */ new Date(snapshot.expiresAt * 1e3)).toLocaleString()}（还有 ${tokens.secondsToExpiry} 秒）`,
					`- 刷新策略：到期前 ${options.refreshAheadSeconds} 秒刷新，心跳 ${options.refreshIntervalMs / 1e3} 秒`,
					`- 已注册 MCP 工具：${registeredTools} 个`,
					`- 审批门：${options.approvalTools.size} 个写操作需人工确认，未列出的按 ${options.unknownToolPolicy}`,
					pending !== void 0 ? "- 进行中的授权：有（等回调）" : "",
					tokens.state === "ok" ? "" : "\n⚠️ 凭据不可用，AI-work 工具暂时不可用。调用 `aiwork_authorize` 重新授权。"
				].filter((line) => line.length > 0).join("\n");
			}
		}));
	};
	/**
	* 连一次 MCP 并把工具注册进 DSH。
	* @returns 注册到的工具数。
	*/
	const registerAll = async () => {
		const info = await client.initialize();
		const tools = await client.listTools();
		disposeTools();
		toolNameMap.clear();
		registerAuthTools();
		/** 所有工具累计被丢弃的 JSON Schema 关键字，最后汇总报一次。 */
		const droppedAll = /* @__PURE__ */ new Set();
		for (const tool of tools) {
			const blueprint = toolBlueprint(tool, options);
			toolNameMap.set(blueprint.name, tool.name);
			for (const key of blueprint.dropped) droppedAll.add(key);
			registerTool(defineTool({
				name: blueprint.name,
				description: blueprint.description,
				parameters: blueprint.parameters,
				output: {
					schema: { type: "string" },
					render: (_args, value) => [{
						type: "text",
						text: value
					}]
				},
				async execute(args) {
					const result = await client.callTool(tool.name, args ?? {});
					if (result.isError === true) throw new Error(`AI-work 工具 ${tool.name} 返回失败：${renderResult(result)}`);
					return renderResult(result);
				}
			}));
		}
		const serverInfo = info.serverInfo;
		console.log(`[yxl-dsh-ai-work-mcp] 已注册 ${tools.length} 个工具${serverInfo?.name !== void 0 ? `（服务端 ${serverInfo.name} ${serverInfo.version ?? ""}）` : ""}；审批门覆盖 ${options.approvalTools.size} 个写操作`);
		droppedAll.delete("required");
		if (droppedAll.size > 0) console.log(`[yxl-dsh-ai-work-mcp] 已丢弃 DSH 不支持的 schema 关键字：${[...droppedAll].sort().join(", ")}（本地不做这些预校验，服务端仍会校验）`);
		return tools.length;
	};
	/** 停止定时刷新/重连心跳。 */
	const stopHeartbeat = () => {
		if (heartbeatTimer !== void 0) {
			clearInterval(heartbeatTimer);
			heartbeatTimer = void 0;
		}
	};
	/**
	* 启动定时刷新/重连心跳（幂等；registerTools=false 时不启动）。
	*
	* 在启动时凭据已就绪的分支，以及运行中授权成功后的分支都会调用；
	* 避免"先无凭据启动、后授权成功"时漏掉后台自动刷新。
	*/
	function startHeartbeat() {
		if (!options.registerTools || heartbeatTimer !== void 0) return;
		heartbeatTimer = setInterval(() => {
			(async () => {
				if (tokens.state !== "ok") return;
				try {
					await tokens.ensureFresh();
				} catch (error) {
					console.error(`[yxl-dsh-ai-work-mcp] 定时刷新失败：${error instanceof Error ? error.message : String(error)}`);
				}
				try {
					await registerAll();
				} catch (error) {
					console.error(`[yxl-dsh-ai-work-mcp] 定时重连失败：${error instanceof Error ? error.message : String(error)}`);
				}
			})();
		}, options.refreshIntervalMs);
		heartbeatTimer.unref?.();
	}
	/** 给设置页用的状态快照（不含完整 token）。 */
	const authStatusView = () => {
		const snapshot = tokens.snapshot;
		return {
			state: tokens.state,
			reason: tokens.stateReason ?? null,
			expiresAt: snapshot?.expiresAt ?? null,
			expiresInSeconds: snapshot === void 0 ? null : tokens.secondsToExpiry,
			tokenHint: snapshot === void 0 || snapshot.accessToken.length === 0 ? null : `${snapshot.accessToken.slice(0, 4)}…${snapshot.accessToken.slice(-4)}`,
			authFile: options.authFile,
			mcpUrl: options.mcpUrl,
			refreshAheadSeconds: options.refreshAheadSeconds,
			refreshIntervalMs: options.refreshIntervalMs,
			heartbeatActive: heartbeatTimer !== void 0,
			registeredTools: toolNameMap.size,
			pendingAuthorization: pending !== void 0,
			approvalToolCount: options.approvalTools.size,
			unknownToolPolicy: options.unknownToolPolicy
		};
	};
	/**
	* 用当前凭据实际请求一次 MCP（initialize + tools/list），不是只看本地到期时间。
	* 失败原因会返回给设置页，不抛到界面上变成无声错误。
	*/
	const verifyConnection = async () => {
		const started = Date.now();
		try {
			const verifier = makeClient();
			const info = await verifier.initialize();
			const tools = await verifier.listTools();
			const serverName = info.serverInfo?.name;
			return {
				ok: true,
				message: `令牌有效，MCP 连接正常${typeof serverName === "string" && serverName.length > 0 ? `（${serverName}）` : ""}`,
				durationMs: Date.now() - started,
				toolCount: tools.length,
				status: authStatusView()
			};
		} catch (error) {
			return {
				ok: false,
				message: error instanceof Error ? error.message : String(error),
				durationMs: Date.now() - started,
				toolCount: 0,
				status: authStatusView()
			};
		}
	};
	const authActions = {
		status: authStatusView,
		beginAuthorization: async (open) => {
			const created = await startAuthorization(open === true);
			return {
				url: created.url,
				redirectUri: created.redirectUri
			};
		},
		completeAuthorization: async (timeoutSeconds) => {
			const result = await finishAuthorization((typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0 ? Math.min(Math.floor(timeoutSeconds), 300) : 60) * 1e3);
			return {
				ok: result.ok,
				message: result.message,
				status: authStatusView()
			};
		},
		verify: verifyConnection
	};
	const mountPlugin = ctx.plugin;
	if (typeof mountPlugin === "function") mountPlugin.call(ctx, AiworkAuthRemote, authActions);
	ctx.on("tools/pre-execute", async (exec, next) => {
		if (authToolNames.has(exec.name)) return next();
		const rawName = toolNameMap.get(exec.name);
		if (rawName === void 0) return next();
		if (options.approvalTools.has(rawName)) return {
			kind: "ask",
			reason: `AI-work 写操作 ${rawName}：请确认后再执行`
		};
		if (options.unknownToolPolicy === "ask") return {
			kind: "ask",
			reason: `AI-work 工具 ${rawName} 不在审批清单里，按保守策略先询问`
		};
		return next();
	});
	ctx.effect(() => {
		const snapshot = tokens.snapshot;
		console.log(`[yxl-dsh-ai-work-mcp] loaded (endpoint: ${options.mcpUrl}, 凭据 ${tokens.state}${snapshot !== void 0 ? `，token 到期 ${(/* @__PURE__ */ new Date(snapshot.expiresAt * 1e3)).toLocaleString()}` : ""}，提前 ${options.refreshAheadSeconds}s 刷新，心跳 ${options.refreshIntervalMs / 1e3}s)`);
		if (!options.registerTools) {
			console.warn("[yxl-dsh-ai-work-mcp] registerTools=false：本次不连接、不注册工具");
			return () => {};
		}
		registerAuthTools();
		if (tokens.state !== "ok") {
			console.warn(`[yxl-dsh-ai-work-mcp] 凭据不可用（${tokens.state}${tokens.stateReason !== void 0 ? `：${tokens.stateReason}` : ""}）；只注册了 aiwork_authorize / aiwork_authorize_complete / aiwork_status。调用 aiwork_authorize 即可重新授权。`);
			return () => {
				stopHeartbeat();
				pending?.close();
				pending = void 0;
				disposeTools();
			};
		}
		registerAll().catch((error) => {
			console.error(`[yxl-dsh-ai-work-mcp] 连接/注册失败：${error instanceof Error ? error.message : String(error)}`);
		});
		startHeartbeat();
		return () => {
			stopHeartbeat();
			pending?.close();
			pending = void 0;
			disposeTools();
		};
	}, "yxl-dsh-ai-work-mcp: mcp lifecycle");
}
//#endregion
export { AUTH_TOOL_AUTHORIZE, AUTH_TOOL_AUTHORIZE_COMPLETE, AUTH_TOOL_STATUS, Config, DEFAULT_MCP_URL, DEFAULT_TOKEN_ENDPOINT, McpError, McpHttpClient, TokenManager, apply, beginAuthorization, browserLaunchCommand, discoverEndpoints, exchangeCode, expandHome, inject, name, openBrowser, parseRpcPayload, protectedResourceMetadataUrl, readTokens, readTokensSafe, registerClient, renderResult, resolveOptions, sanitizeValueSchema, toParameters, toolBlueprint, writeTokens };

//# sourceMappingURL=index.js.map