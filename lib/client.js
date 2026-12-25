window.__ModuleLoader__.load({
  id: "yxl-dsh-ai-work-mcp",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    /**
     * 设置页（浏览器半边）：设置 → AI-work。
     * 状态读取、发起/完成 OAuth 授权、验证令牌都通过 host 的 `aiworkAuth` Remote；
     * 页面不接触完整 access/refresh token。
     */
    const React = require("react");
    const h = React.createElement;

    const NS = "settings.aiworkMcp";

    /**
     * Host 侧 `aiworkAuth` Remote 的客户端声明。
     * 只做参数直传（参数 codec 标 strict 是 $mount 的协议要求；值本身是 JSON）；
     * 结果由 host 返回纯 JSON，客户端无需额外解码。
     */
    const strictCodec = (typeSymbol) => ({
      mode: "strict",
      typeSymbol,
      create: () => ({ parse: (value) => value }),
    });
    const REMOTE_CONTRIBUTION = {
      package: "yxl-dsh-ai-work-mcp",
      descriptors: [
        {
          id: "yxl-dsh-ai-work-mcp#aiworkAuth/status",
          service: "aiworkAuth", namespace: "aiworkAuth", method: "status",
          invocation: { kind: "direct" }, parameters: [],
          result: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/status:result"),
        },
        {
          id: "yxl-dsh-ai-work-mcp#aiworkAuth/beginAuthorization",
          service: "aiworkAuth", namespace: "aiworkAuth", method: "beginAuthorization",
          invocation: { kind: "direct" },
          parameters: [{
            name: "open", wire: "open", source: "json",
            codec: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/beginAuthorization:open"),
          }],
          result: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/beginAuthorization:result"),
        },
        {
          id: "yxl-dsh-ai-work-mcp#aiworkAuth/completeAuthorization",
          service: "aiworkAuth", namespace: "aiworkAuth", method: "completeAuthorization",
          invocation: { kind: "direct" },
          parameters: [{
            name: "timeoutSeconds", wire: "timeoutSeconds", source: "json",
            codec: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/completeAuthorization:timeoutSeconds"),
          }],
          result: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/completeAuthorization:result"),
        },
        {
          id: "yxl-dsh-ai-work-mcp#aiworkAuth/verify",
          service: "aiworkAuth", namespace: "aiworkAuth", method: "verify",
          invocation: { kind: "direct" }, parameters: [],
          result: strictCodec("yxl-dsh-ai-work-mcp#aiworkAuth/verify:result"),
        },
      ],
    };

    const zh = {
      title: "AI-work MCP",
      description: "管理 AI-work 的 OAuth 授权、令牌有效性与 MCP 连接。",
      loading: "正在读取 AI-work 状态…",
      loadFailed: "读取状态失败：{message}",
      refresh: "刷新状态",
      refreshing: "刷新中…",
      statusTitle: "连接状态",
      stateLabel: "凭据状态",
      stateOk: "正常",
      stateMissing: "未授权",
      stateNeedsAuth: "需要重新授权",
      stateInvalid: "凭据文件无效",
      tokenLabel: "access token",
      tokenNone: "（无）",
      tokenExpires: "{hint} · 到期 {time}（剩余 {seconds} 秒）",
      tokenExpired: "已过期",
      authFile: "凭据文件",
      endpoint: "MCP 端点",
      refreshPolicy: "刷新策略",
      refreshPolicyValue: "到期前 {ahead} 秒刷新，心跳 {interval} 秒",
      heartbeatOn: "心跳运行中",
      heartbeatOff: "心跳未启动",
      toolsLabel: "已注册工具",
      toolsValue: "{n} 个",
      approvalLabel: "审批门",
      approvalValue: "{n} 个写操作需人工确认；未列出的按 {policy}",
      pendingLabel: "进行中的授权",
      pendingYes: "是（等待浏览器回调）",
      pendingNo: "无",
      reasonLabel: "原因",
      verifyTitle: "验证令牌",
      verifyHint: "用当前凭据实际请求一次 MCP（initialize + tools/list），不只看本地到期时间。",
      verifyButton: "验证令牌",
      verifying: "验证中…",
      verifyOk: "验证通过",
      verifyFailed: "验证失败",
      verifyResult: "{message}（耗时 {ms} ms，发现 {tools} 个工具）",
      verifyNever: "尚未验证",
      authTitle: "重新授权",
      authHint: "OAuth 授权码 + PKCE。点击「重新授权」会打开浏览器，登录确认后再点「完成授权」。",
      authButton: "重新授权",
      authStarting: "发起授权中…",
      authUrlLabel: "授权链接（在浏览器打开并完成登录）",
      copyLink: "复制链接",
      copied: "授权链接已复制",
      copyFailed: "复制失败，请手动选择链接复制。",
      authCompleteButton: "完成授权",
      authCompleting: "等待授权回调…",
      authPendingHint: "授权已发起：请先在浏览器完成登录，再点击「完成授权」。链接 10 分钟内有效。",
      authDone: "授权已完成，凭据已保存。",
      authFailed: "授权未完成：{message}",
      pendingFromStatus: "已有进行中的授权：浏览器完成后点击「完成授权」。",
      footerNote: "凭据只保存在本机；此页面不显示完整 token。插件未发布 npm，更新请按 GitHub 版本重新安装。",
      actionError: "操作失败：{message}",
      unknownState: "未知状态",
    };

    const en = {
      title: "AI-work MCP",
      description: "Manage AI-work OAuth authorization, token validity and the MCP connection.",
      loading: "Loading AI-work status…",
      loadFailed: "Failed to load status: {message}",
      refresh: "Refresh status",
      refreshing: "Refreshing…",
      statusTitle: "Connection status",
      stateLabel: "Credential state",
      stateOk: "OK",
      stateMissing: "Not authorized",
      stateNeedsAuth: "Re-authorization required",
      stateInvalid: "Invalid credential file",
      tokenLabel: "Access token",
      tokenNone: "(none)",
      tokenExpires: "{hint} · expires {time} ({seconds}s left)",
      tokenExpired: "expired",
      authFile: "Credential file",
      endpoint: "MCP endpoint",
      refreshPolicy: "Refresh policy",
      refreshPolicyValue: "Refresh {ahead}s before expiry, heartbeat every {interval}s",
      heartbeatOn: "heartbeat running",
      heartbeatOff: "heartbeat not started",
      toolsLabel: "Registered tools",
      toolsValue: "{n}",
      approvalLabel: "Approval gate",
      approvalValue: "{n} write tools need approval; unlisted tools use {policy}",
      pendingLabel: "Authorization in progress",
      pendingYes: "Yes (waiting for browser callback)",
      pendingNo: "None",
      reasonLabel: "Reason",
      verifyTitle: "Verify token",
      verifyHint: "Makes a real MCP request (initialize + tools/list) with the current token instead of trusting local expiry.",
      verifyButton: "Verify token",
      verifying: "Verifying…",
      verifyOk: "Verification passed",
      verifyFailed: "Verification failed",
      verifyResult: "{message} ({ms} ms, {tools} tools discovered)",
      verifyNever: "Not verified yet",
      authTitle: "Re-authorize",
      authHint: "OAuth authorization code + PKCE. “Re-authorize” opens the browser; click “Complete authorization” after logging in.",
      authButton: "Re-authorize",
      authStarting: "Starting authorization…",
      authUrlLabel: "Authorization URL (open in browser and sign in)",
      copyLink: "Copy link",
      copied: "Authorization link copied",
      copyFailed: "Copy failed; select the link and copy it manually.",
      authCompleteButton: "Complete authorization",
      authCompleting: "Waiting for browser callback…",
      authPendingHint: "Authorization started: finish login in the browser, then click “Complete authorization”. The link is valid for 10 minutes.",
      authDone: "Authorization complete; credentials saved.",
      authFailed: "Authorization not complete: {message}",
      pendingFromStatus: "Authorization in progress: finish in the browser and click “Complete authorization”.",
      footerNote: "Credentials stay on this machine; the full token is never shown here. This plugin is not on npm; update by reinstalling the GitHub version.",
      actionError: "Action failed: {message}",
      unknownState: "Unknown state",
    };

    /** 极简 store：满足 useSyncExternalStore 所需的 getSnapshot/subscribe。 */
    function createStore(initial) {
      let snapshot = initial;
      const listeners = new Set();
      return {
        getSnapshot: () => snapshot,
        subscribe: (listener) => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        set: (next) => {
          snapshot = next;
          for (const listener of listeners) listener();
        },
      };
    }

    function errorMessage(error) {
      if (error === null || error === undefined) return "unknown";
      if (typeof error === "string") return error;
      if (typeof error.message === "string") return error.message;
      try { return JSON.stringify(error); } catch { return String(error); }
    }

    /** 调 host Remote；非 ok 的 RemoteResult 转成普通 Error。 */
    async function unwrapRemote(call) {
      const result = await call();
      if (result !== null && typeof result === "object" && typeof result.ok === "boolean") {
        if (result.ok) return result.value;
        throw new Error(errorMessage(result.error));
      }
      return result;
    }

    function stateLabel(t, state) {
      if (state === "ok") return t("stateOk");
      if (state === "missing") return t("stateMissing");
      if (state === "needs-auth") return t("stateNeedsAuth");
      if (state === "invalid") return t("stateInvalid");
      return state ? String(state) : t("unknownState");
    }

    function formatTime(seconds) {
      if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "-";
      try { return new Date(seconds * 1000).toLocaleString(); } catch { return String(seconds); }
    }

    function Row(props) {
      return h("div", { className: "aw-row" },
        h("span", { className: "aw-row-label" }, props.label),
        h("span", { className: "aw-row-value" }, props.children),
      );
    }

    function AiworkSettingsPage(props) {
      const t = typeof props.t === "function" ? props.t : (key, vars) => {
        let text = key;
        if (vars) for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v));
        return text;
      };
      const [status, setStatus] = React.useState(null);
      const [loading, setLoading] = React.useState(true);
      const [busy, setBusy] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [notice, setNotice] = React.useState(null);
      const [authUrl, setAuthUrl] = React.useState(null);
      const [verifyResult, setVerifyResult] = React.useState(null);
      const mounted = React.useRef(true);

      const refresh = async (silent) => {
        if (!silent) setLoading(true);
        try {
          const next = await props.loadStatus();
          if (!mounted.current) return;
          setStatus(next);
          setError(null);
        } catch (e) {
          if (!mounted.current) return;
          if (!silent) setError(t("loadFailed", { message: errorMessage(e) }));
        } finally {
          if (mounted.current && !silent) setLoading(false);
        }
      };

      React.useEffect(() => {
        mounted.current = true;
        void refresh(false);
        return () => { mounted.current = false; };
      }, []);

      const beginAuth = async () => {
        setBusy("begin");
        setNotice(null);
        setVerifyResult(null);
        try {
          const started = await props.beginAuthorization(true);
          if (!mounted.current) return;
          setAuthUrl(started && typeof started.url === "string" ? started.url : null);
          setNotice({ kind: "info", text: t("authPendingHint") });
          await refresh(true);
        } catch (e) {
          if (mounted.current) setNotice({ kind: "error", text: t("actionError", { message: errorMessage(e) }) });
        } finally {
          if (mounted.current) setBusy(null);
        }
      };

      const completeAuth = async () => {
        setBusy("complete");
        setNotice({ kind: "info", text: t("authCompleting") });
        try {
          const result = await props.completeAuthorization(120);
          if (!mounted.current) return;
          if (result && result.status) setStatus(result.status);
          if (result && result.ok) {
            setAuthUrl(null);
            setNotice({ kind: "ok", text: t("authDone") });
            setVerifyResult(null);
          } else {
            setNotice({ kind: "error", text: t("authFailed", { message: result && result.message ? result.message : "unknown" }) });
          }
        } catch (e) {
          if (mounted.current) setNotice({ kind: "error", text: t("actionError", { message: errorMessage(e) }) });
        } finally {
          if (mounted.current) setBusy(null);
        }
      };

      const verify = async () => {
        setBusy("verify");
        setNotice(null);
        try {
          const result = await props.verify();
          if (!mounted.current) return;
          setVerifyResult(result);
          if (result && result.status) setStatus(result.status);
          setNotice({ kind: result && result.ok ? "ok" : "error", text: result && result.ok ? t("verifyOk") : t("verifyFailed") });
        } catch (e) {
          if (mounted.current) setNotice({ kind: "error", text: t("actionError", { message: errorMessage(e) }) });
        } finally {
          if (mounted.current) setBusy(null);
        }
      };

      const copyLink = async () => {
        if (!authUrl) return;
        try {
          await navigator.clipboard.writeText(authUrl);
          setNotice({ kind: "ok", text: t("copied") });
        } catch {
          setNotice({ kind: "error", text: t("copyFailed") });
        }
      };

      if (loading && status === null) {
        return h("div", { className: "aw-page" },
          h("h2", { className: "aw-title" }, t("title")),
          h("p", { className: "aw-hint" }, t("loading")),
        );
      }

      const s = status || {};
      const tokenText = s.tokenHint
        ? t("tokenExpires", { hint: s.tokenHint, time: formatTime(s.expiresAt), seconds: s.expiresInSeconds ?? "-" })
        : t("tokenNone");

      return h("div", { className: "aw-page" },
        h("header", { className: "aw-head" },
          h("div", null,
            h("h2", { className: "aw-title" }, t("title")),
            h("p", { className: "aw-sub" }, t("description")),
          ),
          h("button", {
            type: "button", className: "aw-btn", disabled: loading || busy !== null,
            onClick: () => { void refresh(false); },
          }, loading ? t("refreshing") : t("refresh")),
        ),

        error ? h("p", { className: "aw-error" }, error) : null,
        notice ? h("p", { className: notice.kind === "error" ? "aw-error" : "aw-ok" }, notice.text) : null,

        h("section", { className: "aw-card" },
          h("div", { className: "aw-card-head" },
            h("h3", { className: "aw-card-title" }, t("statusTitle")),
            h("span", { className: `aw-badge aw-badge-${s.state || "unknown"}` }, stateLabel(t, s.state)),
          ),
          h("div", { className: "aw-rows" },
            h(Row, { label: t("stateLabel") }, stateLabel(t, s.state)),
            s.reason ? h(Row, { label: t("reasonLabel") }, s.reason) : null,
            h(Row, { label: t("tokenLabel") }, tokenText),
            h(Row, { label: t("authFile") }, h("span", { className: "aw-mono" }, s.authFile || "-")),
            h(Row, { label: t("endpoint") }, h("span", { className: "aw-mono" }, s.mcpUrl || "-")),
            h(Row, { label: t("refreshPolicy") }, `${t("refreshPolicyValue", { ahead: s.refreshAheadSeconds ?? "-", interval: Math.round((s.refreshIntervalMs || 0) / 1000) })} · ${s.heartbeatActive ? t("heartbeatOn") : t("heartbeatOff")}`),
            h(Row, { label: t("toolsLabel") }, t("toolsValue", { n: s.registeredTools ?? 0 })),
            h(Row, { label: t("approvalLabel") }, t("approvalValue", { n: s.approvalToolCount ?? 0, policy: s.unknownToolPolicy ?? "-" })),
            h(Row, { label: t("pendingLabel") }, s.pendingAuthorization ? t("pendingYes") : t("pendingNo")),
          ),
        ),

        h("section", { className: "aw-card" },
          h("h3", { className: "aw-card-title" }, t("verifyTitle")),
          h("p", { className: "aw-hint" }, t("verifyHint")),
          h("div", { className: "aw-actions" },
            h("button", {
              type: "button", className: "aw-btn aw-btn-primary", disabled: busy !== null,
              onClick: () => { void verify(); },
            }, busy === "verify" ? t("verifying") : t("verifyButton")),
          ),
          verifyResult
            ? h("p", { className: verifyResult.ok ? "aw-ok" : "aw-error" },
                t("verifyResult", {
                  message: verifyResult.message,
                  ms: verifyResult.durationMs,
                  tools: verifyResult.toolCount,
                }))
            : h("p", { className: "aw-hint" }, t("verifyNever")),
        ),

        h("section", { className: "aw-card" },
          h("h3", { className: "aw-card-title" }, t("authTitle")),
          h("p", { className: "aw-hint" }, t("authHint")),
          h("div", { className: "aw-actions" },
            h("button", {
              type: "button", className: "aw-btn aw-btn-primary", disabled: busy !== null,
              onClick: () => { void beginAuth(); },
            }, busy === "begin" ? t("authStarting") : t("authButton")),
            h("button", {
              type: "button", className: "aw-btn", disabled: busy !== null || (!authUrl && !s.pendingAuthorization),
              onClick: () => { void completeAuth(); },
            }, busy === "complete" ? t("authCompleting") : t("authCompleteButton")),
          ),
          (s.pendingAuthorization && !authUrl && !notice)
            ? h("p", { className: "aw-hint" }, t("pendingFromStatus"))
            : null,
          authUrl
            ? h("div", { className: "aw-url-box" },
                h("p", { className: "aw-hint" }, t("authUrlLabel")),
                h("div", { className: "aw-url-row" },
                  h("input", { className: "aw-input aw-mono", readOnly: true, value: authUrl }),
                  h("button", { type: "button", className: "aw-btn", onClick: () => { void copyLink(); } }, t("copyLink")),
                ),
              )
            : null,
        ),

        h("p", { className: "aw-hint aw-foot" }, t("footerNote")),
      );
    }

    function injectStyles() {
      if (typeof document === "undefined") return () => {};
      const id = "yxl-dsh-ai-work-mcp/settings.css";
      const existing = document.querySelector(`style[data-plugin-css="${id}"]`);
      if (existing !== null) existing.remove();
      const style = document.createElement("style");
      style.dataset.plugin = "yxl-dsh-ai-work-mcp";
      style.dataset.pluginCss = id;
      style.textContent = `
.aw-page{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.55;color:var(--dsw-alias-label-primary,#f9fafb)}
.aw-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.aw-title{margin:0;font-size:16px;font-weight:600}
.aw-sub{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-tertiary,#8b909a)}
.aw-card{border:1px solid var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,#ffffff1f));border-radius:10px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,#1f2023));padding:14px;display:flex;flex-direction:column;gap:10px}
.aw-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.aw-card-title{margin:0;font-size:14px;font-weight:600}
.aw-badge{padding:2px 8px;border-radius:999px;font-size:11px;border:1px solid var(--dsw-alias-border-l2,#ffffff1f)}
.aw-badge-ok{color:#4ade80;border-color:#4ade8055}
.aw-badge-missing,.aw-badge-needs-auth,.aw-badge-invalid,.aw-badge-unknown{color:#f87171;border-color:#f8717155}
.aw-rows{display:flex;flex-direction:column;gap:5px}
.aw-row{display:flex;gap:12px;align-items:baseline;min-width:0}
.aw-row-label{flex:0 0 110px;color:var(--dsw-alias-label-tertiary,#8b909a);font-size:12px}
.aw-row-value{flex:1;min-width:0;overflow-wrap:anywhere}
.aw-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}
.aw-hint{margin:0;color:var(--dsw-alias-label-tertiary,#8b909a);font-size:12px}
.aw-error{margin:0;color:var(--dsw-alias-state-error-primary,#ff6b6b);font-size:12px;white-space:pre-wrap}
.aw-ok{margin:0;color:var(--dsw-alias-state-success-primary,#4ade80);font-size:12px;white-space:pre-wrap}
.aw-actions{display:flex;gap:8px;flex-wrap:wrap}
.aw-btn{font:inherit;font-size:12px;line-height:20px;padding:5px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,#ffffff1f);background:var(--dsw-alias-bg-layer-2,#1f2023);color:var(--dsw-alias-label-primary,#f9fafb);cursor:pointer;white-space:nowrap}
.aw-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-3,#2a2b2f)}
.aw-btn:disabled{opacity:.5;cursor:not-allowed}
.aw-btn-primary{background:var(--dsw-alias-button-info-fill,#2b6cf6);border-color:transparent;color:#fff}
.aw-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-info-hover,#1d5ce0)}
.aw-url-box{display:flex;flex-direction:column;gap:4px}
.aw-url-row{display:flex;gap:8px;align-items:center}
.aw-input{box-sizing:border-box;flex:1;min-width:0;padding:6px 8px;border:1px solid var(--dsw-alias-border-l2,#ffffff1f);border-radius:6px;background:var(--dsw-alias-bg-layer-1,#151517);color:var(--dsw-alias-label-primary,#f9fafb);font:inherit}
.aw-foot{margin-top:2px}
`;
      document.head.appendChild(style);
      return () => { style.remove(); };
    }

    const inject = ["slots", "locale", "remote"];

    async function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "aiwork-mcp: dictionaries");
      try {
        await ctx.remote.$mount(REMOTE_CONTRIBUTION);
      } catch (error) {
        console.error("[aiwork-mcp] remote mount failed:", error && error.stack ? error.stack : error);
        throw error;
      }
      // $mount 之后才存在 `remote.aiworkAuth`，因此要通过 ctx.inject 等它可用再注册页面。
      ctx.inject(["remote.aiworkAuth"], (scope) => {
        const api = scope.remote.aiworkAuth;
        scope.effect(() => scope.slots.inject("settings.section", () => scope.slots.register({
          name: "settings.section",
          id: "yxl-dsh-ai-work-mcp",
          order: 75,
          label: () => t("title"),
          locale: NS,
          inject: () => ({
            loadStatus: () => unwrapRemote(() => api.status()),
            beginAuthorization: (open) => unwrapRemote(() => api.beginAuthorization(open)),
            completeAuthorization: (seconds) => unwrapRemote(() => api.completeAuthorization(seconds)),
            verify: () => unwrapRemote(() => api.verify()),
          }),
        }, AiworkSettingsPage)), "aiwork-mcp: settings page");
      });
      ctx.effect(() => injectStyles(), "aiwork-mcp: styles");
    }

    exports.NS = NS;
    exports.apply = apply;
    exports.inject = inject;

    return module.exports;
  },
});
