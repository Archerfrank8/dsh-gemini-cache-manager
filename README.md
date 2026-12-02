# dsh-gemini-cache-manager

为 DeepSeek Harness 的 **Gemini 原生协议路由**（`google-generative-ai`）提供确定性的显式提示词缓存：
本地透明代理把稳定前缀写入 `cachedContents`，后续请求只发未缓存的尾巴，跨停顿也能稳定命中。

- 零第三方依赖（只用 Node 内置模块 + 原生 `fetch`）
- 只监听 `127.0.0.1`，不落盘 API Key
- 任何异常 fail-open：原始请求照发，对话不中断
- 不改 DSH 源码，不修改你已有的模型路由

> 测试环境：DSH 0.2.2-rc.5（Windows / Electron 44）。协议依赖 `google-generative-ai`，Gemini 4 系列不支持显式缓存，会自动跳过。

---

## 安装

### 1. 从 GitHub Release（推荐）

```bash
dsh plugin --profile <profile> add https://github.com/Archerfrank8/dsh-gemini-cache-manager/releases/download/v0.3.1/dsh-gemini-cache-manager-0.3.1.tgz
```

### 2. 从 npm

```bash
dsh plugin --profile <profile> add dsh-gemini-cache-manager
```

### 3. 从本地目录

```bash
dsh plugin --profile <profile> add /path/to/dsh-gemini-cache-manager
```

### 4. 直接装 GitHub 仓库（最新 main）

```bash
dsh plugin --profile <profile> add github:Archerfrank8/dsh-gemini-cache-manager
```

装好后**重启一次对应的 DSH 窗口**，侧栏「设置」里会出现 **Gemini 缓存**。

## 使用

1. 在「设置 → 模型」里配置一个 `google-generative-ai` 服务商（例如 Gemini 网关：Base URL `https://gateway.example.com/gemini/v1beta`）；
2. 给插件配置 `upstreamBaseUrl`（指向同一个网关），或让每条代理路由带 `x-gemini-upstream` 请求头并把主机加入 `upstreamAllowlist`；
3. 打开「设置 → Gemini 缓存」，点「刷新」：
   - 「抓取与选择」列出可镜像的 Gemini 3 路由；
   - 勾选后「启用所选」会生成 `<名字>-proxy` 路由，指向本地代理；
3. 在模型选择器里选带 **`(本地缓存)`** 的模型即启用缓存；选原模型即绕过。
4. 想回滚点「移除代理路由」；原路由始终不动。

冷启动约定：第一个请求按原价发、后台建缓存（约 3 秒后可用），第二个请求开始命中。

## 工作原理

```
DSH → 本地代理 (127.0.0.1:18787) → Gemini 网关 / 任意 Gemini 上游
        │
        ├─ 前缀链命中：加 cachedContent，删 systemInstruction/tools/toolConfig，只发尾巴
        ├─ 未命中：原样转发，后台建缓存
        └─ 400/404：作废记录，原请求重试一次
```

- TTL 默认 2100 秒，剩余不足 300 秒时后台续建；
- 尾巴超过 20000 token 时重建；
- 10 分钟内重建超过 3 次进入 30 分钟退避（防止前缀频繁变化时空转）；
- 生成请求遇到瞬时网络错误自动重试一次；建缓存与生成串行，避免并发大上传。

## 配置

插件配置行（`cordis.patch.yml` 的 `config`）支持：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关，false 时纯透传 |
| `host` / `port` | `127.0.0.1` / `18787` | 监听地址 |
| `upstreamBaseUrl` | （空） | 默认上游；空时必须靠请求头指定 |
| `upstreamHeader` | `x-gemini-upstream` | 路由用该请求头指定上游（需在 allowlist 内） |
| `upstreamAllowlist` | `[]` | 允许头指定上游的主机；空表示不允许覆盖（回环地址除外） |
| `models` | `["google/gemini-3.8-flash"]` | 白名单 |
| `ttlSeconds` | `2100` | 缓存 TTL（网关允许 600–3600） |
| `refreshBeforeSeconds` | `300` | 剩余不足该值时续建 |
| `tailTokens` | `20000` | 尾巴超过该值重建 |
| `minPrefixTokens` | `10000` | 估算前缀低于该值不建缓存 |
| `maxRecords` | `3` | 本地缓存记录上限 |
| `logDir` | `~/.dsh-gemini-cache` | 状态与错误存档目录 |
| `debugTrace` | `false` | 写 trace.jsonl |
| `maxBodyBytes` / `hardMaxBodyBytes` | 8 MiB / 32 MiB | 超限跳过缓存 / 直接 413 |
| `createDelayMs` | `3000` | 建缓存前的让路时间 |
| `upstreamRetries` / `retryDelayMs` | `1` / `800` | 生成请求瞬时错误重试 |

## 经济性估算

缓存不改变输出价格，只降低**输入侧**的重复付费：命中的前缀按"缓存读"计价（通常是输入价的 10%），首次写入另计"缓存写"，缓存存活期间按存储计费。

以下按一组常见单价示例（每 1M token）：输入 **$0.75**、输出 **$3.75**、缓存读 **$0.075**、缓存写 **$0.0415**、存储 **$0.5/小时**。实际以你的网关账单为准。

设稳定前缀 `P` token、每轮新增尾巴 `T` token、TTL 35 分钟（存储约 0.58 小时）：

| 轮次 | 无缓存 | 命中缓存 |
|---|---|---|
| 首轮 | `(P+T) × 输入` | `(P+T) × 输入 + P × 缓存写 + P × 存储 × 0.58` |
| 之后每轮 | `(P+T) × 输入` | `T × 输入 + P × 缓存读` |

每轮节省 ≈ `P × (输入 − 缓存读)` = `P × $0.675/M`；首轮额外成本 ≈ `P × ($0.0415 + $0.5×0.58)/M ≈ P × $0.33/M`，**约半轮就回本**。

示例 `P = 100K`、`T = 3K`：

| 场景 | 每轮输入成本 |
|---|---|
| 无缓存 | `103K × $0.75/M ≈ $0.077` |
| 首轮（含建缓存） | `$0.077 + $0.004 + $0.029`（存储）`≈ $0.110` |
| 之后每轮 | `3K × $0.75/M + 100K × $0.075/M ≈ $0.0098` |

实测数据：

- 一次 7 轮会话（135K 前缀、5 次命中、尾巴 2.3K–11.1K）：输入+缓存费用 **$0.212**，同会话不开缓存约 **$0.663**，省约 **68%**；扣除约 `$0.039` 存储后净省约 **$0.41**；
- 8.2K 前缀的小会话实测省约 **48%**（前缀越小，固定开销占比越高）。

适合缓存的条件：

- 前缀稳定（系统提示词 + 工具 + 历史）且 ≥ 10K token（网关硬门槛 4096）；
- 同一前缀在 TTL 内会被多次使用（连续对话、任务内多轮工具调用、重试）；
- 输出不要太长——输出按原价计费，缓存帮不上。

注意：

- 缓存写通常单独计费，控制台「缓存创建」列有时显示 0，别以为免费；
- 每次重建（前缀变化、TTL 到期）都要重新付一次写 + 存储；
- 失败或 400 会自动回退为原价请求，不额外扣费，但那一轮没有节省。

## 诊断

- 状态：`http://127.0.0.1:18787/__gemini-cache/status`
- 管理页：`http://127.0.0.1:18787/__gemini-cache/ui`
- 存档：`<logDir>/state.json`、`errors.jsonl`、`LAST_ERROR.txt`、`runs/`
- 命令行：`node setup.mjs --profile <profile> --list|--auto|--manual|--uninstall`

常见错误码：`UPSTREAM_ERROR`（网络/代理不可达）、`CACHE_GONE`（上游缓存失效，已自动重试）、`CACHE_CREATE_FAILED`（前缀过小或网关拒绝）、`THRASH_BACKOFF`（前缀变化过频）、`EADDRINUSE`（端口被另一个窗口占用）。

## 回滚 / 卸载

1. 模型选择器切回原模型（立即绕过缓存）；
2. 管理页「移除代理路由」；
3. 彻底卸载：`dsh plugin --profile <profile> remove dsh-gemini-cache-manager`，重启窗口。

插件不写系统文件、不改数据库、无第三方依赖；删除目录即干净回滚。

## 开发

```bash
node --test                # 28 项测试，全部 Mock，不联网
node setup.mjs --help      # 安装/接线脚本
```

发布：打 tag 后 GitHub Actions 会 `npm pack` 并把 `.tgz` 附到 Release；也可以 `npm publish`。

## License

MIT
