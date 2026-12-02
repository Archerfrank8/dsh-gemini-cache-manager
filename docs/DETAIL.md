# Gemini 显式缓存

通过本地透明代理，为 DSH 的 `google-generative-ai` 路由（Gemini 网关）提供确定性的显式上下文缓存。

## 解决什么问题

隐式缓存在网关侧是"尽力而为"：实测同一会话 33 次请求里 35% 在 10 分钟内就落空，停顿 8 分钟后完全为 0。显式缓存用 `cachedContents` 句柄保证在 TTL 内命中。

## 行为

- 只处理白名单模型；`gemini-4-*` 跳过（网关不支持）。
- 前缀（systemInstruction + tools + contents）估算不足 10000 token 时不建缓存（网关切 4096 实际 token）。
- 命中时：加 `cachedContent`、删 `systemInstruction`/`tools`/`toolConfig`、只发尾巴。
- 触发重建：前缀不匹配、剩余 TTL ≤ 300 秒、尾巴 ≥ 20000 token；**一律后台建**。
- 上游返回 400/404：作废记录、原请求重试一次、后续后台重建。
- 任何异常 fail-open，绝不中断对话。

## 设置面板

安装后 **设置 → Gemini 缓存** 提供一个管理面板：抓取当前 profile 的 Gemini 3 路由、勾选并生成代理路由、移除全部代理路由、清空本地缓存记录、查看命中与错误统计。

- 路由的读写通过 Host 的配置编辑器完成，**原路由不会被修改**；
- 面板通过本地代理的回环管理接口通信（CORS 仅放行回环来源、POST 需 `x-gemini-cache` 头、校验 Host）；
- 面板不存在时（例如 tavern 未加载该 bundle），可以直接用 `setup.mjs` 或调试接口。

## 配置与接口

见 README；调试接口为 `/__gemini-cache/status|records|errors|config`，仅回环、无 CORS。

## 已知限制

- 远端缓存无法主动删除（网关接口不可用），只能等 TTL 过期，最长 35 分钟。
- 前缀只要中间变化，本轮就整段按原价计费（显式缓存不支持部分匹配）。
- 不做一次性前缀跳过（按用户要求）。
- 错误提示分两档：日志+文件（A），以及后续版本通过 `agent.inject` 在 `turn/end` 边界注入一条固定文案（B）。
