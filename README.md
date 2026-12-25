# yxl-dsh-ai-work-mcp

把 **AI-work 的远程 MCP** 接进 DeepSeek Harness（DSH），并自己管理 OAuth：日报、任务、知识库等工具直接进入模型工具列表，写操作走 DSH 审批门。

## 版本与兼容性

- 插件版本：`0.3.0`
- 支持的 DSH：`>=0.3.0-alpha.1 <0.4.0-0`
- 已验证：DSH `0.3.0-alpha.1`、`0.3.0-rc.1`、`0.3.0-rc.2`、`0.3.0-rc.3`、`0.3.0-rc.4`、`0.3.0-rc.5`
  （官方 0.3.x 全部 6 个公开版本；在独立 `DSH_HOME` 的 web profile 中逐版本挂载插件并用本地模拟 MCP 服务验证，
  确认 host 插件加载成功、24 个工具带 schema 正常注册）
- 依赖：Cordis `4.2.1`、schemastery `3.20.x`、dsh-tools `0.3.0-rc.5`
- 纯 host 插件，不含浏览器端页面；所有配置都在 profile 的 `cordis.patch.yml`

## 安装（GitHub，非 npm）

本插件不发布到 npm，直接用 GitHub 安装：

```powershell
# 在 DSH 插件管理器里填 Git 仓库地址：
# https://github.com/yxl57004988/yxl-dsh-ai-work-mcp

# 或命令行：
dsh plugin --profile <profile> add "github:yxl57004988/yxl-dsh-ai-work-mcp"
```

也可以固定到完整 commit 便于复现：

```powershell
dsh plugin --profile <profile> add "github:yxl57004988/yxl-dsh-ai-work-mcp#<40位commit>"
```

安装后确认：

```powershell
dsh --profile <profile> --dump-config | Select-String "yxl-dsh-ai-work-mcp"
```

- `lib/` 已随仓库入库，GitHub 安装直接使用产物，不需要在安装期执行构建脚本
- 插件未发布 npm，GitHub 安装的更新不会像 npm 包一样自动检测；升级时用新 commit 重新安装
- 凭据缺失或失效时插件仍会加载，并注册三个授权/状态工具，不会让工具"凭空消失"

## 为什么需要这个插件

官方 `dsh-mcp-client` 只接受静态 `Authorization` 头，而 AI-work 的 access token 有效期短（通常 30 分钟），`refresh_token` 每次刷新都会轮换，旧的立即作废。用静态头只能工作半小时；刷新了但不落盘又会烧掉授权。

本插件把刷新放进 DSH 进程内：

```text
启动 / 授权成功 → 读凭据 → 连接 MCP → tools/list → 注册工具
  ├─ 每 refreshIntervalMs（默认 10 分钟）检查一次
  │    到期前 refreshAheadSeconds（默认 600 秒）就刷新
  │    → 临时文件 + rename 原子落盘轮换后的 refresh_token
  ├─ 任何请求收到 401 → 强制刷新 → 重试一次
  ├─ 每轮心跳重新拉 tools/list
  └─ tools/pre-execute → 写操作返回 ask（DSH 弹确认）→ 用户批准才执行
```

### 自动刷新的生命周期

- 启动时凭据可用：马上连接一次，并启动定时心跳
- 启动时凭据缺失/失效：只注册 `aiwork_authorize`、`aiwork_authorize_complete`、`aiwork_status`
- 在对话中完成授权后：写入凭据、**立即启动定时心跳**、注册全部工具（不再等到下次重启才自动刷新）
- 并发请求同时需要刷新时只发一次刷新请求，避免轮换竞态
- `invalid_grant`：状态切到 `needs-auth`，后续请求提示调用 `aiwork_authorize`，不再反复刷死路

## 工具

### MCP 工具（由服务端 tools/list 决定，默认前缀 `aiwork_`）

| 类别 | 工具 |
|---|---|
| 我的日报 | `get_my_daily_context`、`submit_daily_report` ✋ |
| 部门日报 | `list_department_daily_scopes`、`list_department_daily_children`、`get_department_daily_scope`、`get_department_daily_summary`、`list_department_daily_submitted_members`、`list_department_daily_missing_members`、`get_department_daily_log` |
| 周报 | `get_my_weekly_context`、`save_my_weekly_report` ✋、`submit_my_weekly_report` ✋ |
| 知识库 | `list_knowledge_libraries`、`list_knowledge_library_directory`、`search_knowledge_library_documents`、`create_knowledge_library_draft` ✋、`search_knowledge`、`get_knowledge_document_text`、`append_knowledge_document` ✋、`get_knowledge_document`、`create_knowledge_draft` ✋、`update_knowledge_document` ✋ |
| 任务 | `list_my_tasks`、`update_task_progress` ✋ |

带 ✋ 的走审批门。`approvalTools` 可配置，未列出的工具由 `unknownToolPolicy` 决定是否询问。

### 授权 / 状态工具（永远注册，不依赖 token）

| 工具 | 作用 |
|---|---|
| `aiwork_authorize` | 发起 OAuth：动态注册 public client → 启动本地回调服务 → 返回授权 URL 并尝试打开浏览器 |
| `aiwork_authorize_complete` | 等浏览器回调、换取 token、原子落盘，随后注册全部 MCP 工具 |
| `aiwork_status` | 查看凭据状态、token 到期时间、刷新参数、已注册工具数、审批门配置 |

授权采用 OAuth 授权码 + PKCE（S256），回调只监听 `127.0.0.1` 临时端口。`aiwork_authorize` 与 `aiwork_authorize_complete` 拆成两步，是为了避免浏览器登录耗时超过单次工具调用超时；`complete` 超时不算失败，授权链接 10 分钟内有效，可稍后再次调用。

## 配置

在 profile 的 `cordis.patch.yml` 的插件行下写 `config:`（整值替换）。不配置时使用以下默认值：

| 键 | 默认 | 说明 |
|---|---|---|
| `authFile` | `~/.dsh/aiwork-mcp-auth.json` | 凭据文件路径；`~` 会展开成用户主目录 |
| `authKey` | `ai-work` | 凭据文件里的条目名 |
| `mcpUrl` | AI-work MCP 端点 | 远程 MCP 地址 |
| `tokenEndpoint` | AI-work token 端点 | OAuth 刷新 token 端点 |
| `clientId` | `ai-work-mcp` | OAuth public client id |
| `scope` | 8 个 scope | 刷新时请求的 scope |
| `refreshAheadSeconds` | `600` | 到期前多少秒刷新 |
| `refreshIntervalMs` | `600000` | 心跳间隔（同时用于重拉工具列表） |
| `requestTimeoutMs` | `60000` | 单次 MCP 请求超时 |
| `toolPrefix` | `aiwork_` | 注册到 DSH 的工具名前缀 |
| `approvalTools` | 8 个写操作 | 必须人工审批的服务端原始工具名 |
| `unknownToolPolicy` | `ask` | 不在 `approvalTools` 里的工具：`ask` 询问 / `allow` 直接放行 |
| `registerTools` | `true` | 关闭后只注册授权/状态工具，不连接 MCP |

凭据文件只保存本插件自己的 `ai-work` 条目和 token 元数据；刷新写回时保留文件内其它字段。若从别处已有凭据文件迁移，可把 `authFile` 指向它，或调用 `aiwork_authorize` 重新授权生成新文件。

```yaml
- insert:
    - id: yxl-dsh-ai-work-mcp
      name: 'file:///D:/www/dsh-plugins/yxl-dsh-ai-work-mcp/lib/index.js'
      config:
        unknownToolPolicy: allow
```

## MCP JSON Schema 搬运注意点

DSH 的 value schema DSL 只接受 `type`、`enum`、`const`、`items`、`properties`、`additionalProperties`、`oneOf` 以及 `description`、`title`、`default`、`examples` 等注解。MCP 服务端返回的完整 JSON Schema 中，`pattern`、`minLength`、`maximum`、`uniqueItems` 等关键字会被白名单过滤并记录日志（服务端仍会校验）。`required` 只在属性位置合法：顶层/嵌套对象的 `required: [...]` 会摊平成子属性的 `required: true`，数组 `items` 等值位置上的 `required` 会被丢弃。顶层 `inputSchema.properties` 才是工具参数表，不能把整个 `inputSchema` 当成参数表。

## 构建与测试

```powershell
pnpm install
pnpm typecheck
pnpm test        # 38 项（含运行中授权后心跳启动/定时刷新的集成测试）
pnpm build       # 产出 lib/index.js、lib/index.d.ts 与 source map
pnpm smoke       # 校验构建产物形状
node verify-logic.mjs
```

`pnpm build` 由 `tsdown` 生成产物；`lib/` 已入库，GitHub 安装直接使用。修改源码后先 build 再提交 `lib/`。

## 结构

| 文件 | 作用 |
|---|---|
| `src/index.ts` | host 插件入口：注册 MCP 工具、审批门、授权/状态工具与刷新心跳 |
| `src/config.ts` | schemastery 配置 schema 与执行期默认值 |
| `src/oauth.ts` | `TokenManager`：凭据读写、到期前刷新、401 强制刷新、并发合流、原子落盘 |
| `src/authorize.ts` | OAuth 授权码 + PKCE：动态注册、本地回调、换取 token |
| `src/mcp.ts` | Streamable HTTP MCP 客户端、JSON-RPC/SSE 解析、结果渲染 |
| `test/index.test.ts` | 单元/集成测试（假 token 服务、MCP 服务、授权回调） |
| `scripts/smoke.mjs` | 产物形状检查 |
| `scripts/check.mjs`、`scripts/rebuild.mjs` | 辅助校验与本地重载脚本 |

## 安全与限制

- 本插件只在 DSH 进程内做 MCP 调用与 OAuth 刷新；DSH 退出后不会后台刷新，下次启动或首次请求时再刷新
- 刷新失败（网络错误）不会立刻丢凭据；只有 `refresh_token` 被服务端明确判定失效（`invalid_grant`）才标记 `needs-auth`
- 凭据文件含明文 token，请限制文件权限，不要提交到仓库或放进共享目录
- 插件只负责 MCP 桥接与审批标记，不替代 AI-work 服务端的权限控制
- 工具列表以服务端实际 `tools/list` 返回为准；服务端新增/变更工具会在下一轮心跳后同步
