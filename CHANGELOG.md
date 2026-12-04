# Changelog

## 0.3.3 — 2026-12-04

- 修复 0.3.2 引入的回归：`/ui` 响应头里的 `frame-ancestors` 在 DSH 应用内会拦截 iframe（祖先链包含非 http 源），导致设置里的管理界面空白；移除该响应头，保留 `nosniff`。浏览器直接打开一直正常。

## 0.3.2 — 2026-12-03

- 安全：移除管理接口对 `Origin: null` 的放行（管理页改为 iframe 同源加载，不再需要），并给 `/ui` 加 `frame-ancestors` 限制与 `nosniff`。
- 脱敏：`logError` 的 `context.reason` 也会过 `redact()`，避免上游报错回显的 key 落盘。
- 默认日志目录改为 `~/.dsh-gemini-cache`（跨平台可用，不再硬编码本机路径）。
- 修复字节级重复请求会重发最后一条消息的问题：改为跳过缓存、原样透传。
- `minPrefixTokens` 门槛改为按实际可缓存前缀计算（不再把尾部新消息算进去）。
- 移除 `MANAGE_PREFLIGHT` 调试日志，避免污染错误存档。
- 镜像路由时同时复制内联 `apiKey`（不只 `apiKeyEnv`）。
- 非 `generateContent` 的 POST 请求体现在会透传给上游。
- README 增加「经济性估算」章节（公式、回本点与实测数据）。
- 管理页新增「缓存剩余时间」倒计时：每秒走秒、剩余比例进度条、低于续建阈值变黄、过期变红，每 15 秒自动刷新数据。
- 测试 35 项。

## 0.3.1 — 2026-12-03

- 修复设置面板「启用所选 / 移除代理路由」报 `HMR transactions cannot be nested`：代理服务在插件启动时创建，其 socket 继承了 HMR 的 AsyncLocalStorage 标记；现在调用配置编辑器前用 `hmr.executing.exit()` 跳出继承上下文，并对编辑做串行与退避重试。

## 0.3.0 — 2026-12-03

- 插件更名为 `dsh-gemini-cache-manager`：包名、客户端模块 id、设置栏目、调试路径、日志目录同步。
- 上游请求头改为 `x-gemini-upstream`；默认 `upstreamBaseUrl` 置空，必须由配置或请求头指定。
- 管理/调试路径改为 `/__gemini-cache/*`，日志目录改为 `gemini-cache-manager`。
- 包内移除全部厂商专属命名，可对接任意 Gemini 原生协议网关。

## 0.2.0 — 2026-12-03

- 新增设置面板：侧栏「设置 → Gemini 缓存」，内嵌由代理自身提供的管理页面（抓取 / 列表 / 勾选 / 启用 / 移除 / 清空 / 刷新）。
- 新增同源管理页 `http://127.0.0.1:18787/__gemini-cache/ui`，完全不依赖跨域请求。
- 新增 `x-gemini-upstream` 请求头支持：一个代理可服务多个 Gemini 上游，并带主机白名单。
- 新增 `setup.mjs`：一条命令安装、发现 Gemini 3 路由并生成 `<名字>-proxy`，幂等、可回滚。
- 修复建缓存轮与生成长请求并发上传导致的 TLS 重置：建缓存延后 3 秒，生成请求失败自动重试一次。
- 前缀门槛从 6000 估算 token 提到 10000，避免撞网关 4096 实际 token 门槛。
- 路由动作通过 DSH 配置编辑器完成，原始路由不被修改。
- 测试：28 项（单元 / 集成 / 宿主动作）。

## 0.1.0 — 2026-12-02

- 首个可用版本：本地透明代理 + Cordis Host 插件，显式缓存创建、复用、TTL 续期、失败降级、抖动保护。
- 调试接口与错误存档（`state.json`、`errors.jsonl`、`runs/`）。
