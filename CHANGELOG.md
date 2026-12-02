# Changelog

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
