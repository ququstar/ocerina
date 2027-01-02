# Ocerina v0.6.0 —— 智能体会话的《开始》页 / HUD

> **当前发布文档**，对应 Ocerina / Aperture Context Runtime `0.6.0`。`0.1.0` 公开合同继续冻结。
>
> **命名边界：** Ocerina 只是开源产品门面名，不进入内核语义，也不硬编码进 schema、
> 环境变量或 CLI。运行时命令仍是 `aperture`（`bin/aperture.mjs`；短别名 `oc`，即
> `bin/oc.mjs`，参数完全一致），HUD Skill 使用 `{{PRODUCT_NAME}}` 占位符，宿主可自行替换显示名。
>
> 本页描述当前 CLI 以及兼容的 `0.1.0` 合同。已实现 / 实验中 / 未实现 / 已知边界见
> [`STATUS.md`](STATUS.md)。

本地可直接运行 `node bin/aperture.mjs <command>`；或执行 `npm install -g .`（也可用 `npm link`）全局安装后使用 `aperture` 或 `oc`。

## v0.1.0 稳定公开合同（Frozen Public Contract）

本稳定版冻结以下公开面。只要命令诚实报告状态，`degraded` 结果仍属于成功执行。

### CLI 命令、参数与退出码

- `aperture start [--json] [--mode default|focus_only|breath] [--after-compact] [--deep-call] [--force]
  [--expires-at <ISO>]`
  接受通用的 `--business`、`--companion`、`--policy` 选择器，只能写入隔离伴生 vault。
  `--expires-at <ISO>` 以追加记录方式设置或更新门牌过期时间；超过该时间后 `oc open` 会明确报告 `expired`。
- `aperture check` 接受通用选择器，输出无副作用的门控与存活状态 JSON。
- `aperture ingest-hook` 从 stdin 读取 SessionStart/PreCompact JSONL，接受通用选择器，
  每个输入行输出一条规范化记录。
- `aperture open <frame_hash_or_unique_prefix> [--list] [--session <id>] [--query <keyword>]`
  接受通用选择器，可解析投影、帧、分段或证据。
- `aperture view [--lens warm|cold] [--mode default|focus_only|breath] [--max-tokens <n>]
  [--mark-seen] [--json]` 接受通用选择器，渲染最小帧。
- `aperture uninstall --plan` 是本版唯一卸载形式，只读输出计划。

成功输出（包括诚实报告的 `degraded` 或 `dead`）退出码为 `0`。参数、版本元数据、策略或
运行时错误退出码为 `1`。`--version` 在校验 `package.json` 与 `VERSION.md` 后以 `0` 退出。
可选 hook 薄桥接为保持宿主生命周期契约，在桥接失败或超时时仍以 `0` 退出。

### 稳定 JSON 字段

`start --json` 冻结 `operation`、`changed`、`quiet`、`rehydrated`、`liveness`、`p0_mode`、
`ref`、`text`、`commit`、`degraded`、`capability`、`compile_manifest`、`deferred_l2`、
`nudges`、`nudge_gate`、`muted_nudges`、`segments`。`check` 冻结 `operation`、`liveness`、
`p0_mode`、`gate`、`degraded`、`missing`、`business_git`、`vault_commit`、
`vault_git_consistent`、`muted_nudges`、`receipt_summary`、`capability`、`next_step`、
`side_effects_performed`。ingest 记录冻结 envelope/session/segment 标识、status、reason、
归一化文本、原始与归一化哈希、commit、capability。`open`、`view --json` 与
`uninstall --plan` 保持文档中的 operation/mode 或只读字段，适用时始终暴露
`side_effects_performed`。

### 伴生布局与组件清单

伴生 vault 位于业务目录之外的 `$APERTURE_HOME/vaults/<hash12>`（或
`~/.aperture/vaults/<hash12>`）。纳入提交的布局为 `companion.json`、`frames.jsonl`、
`companion.log.jsonl`、`state.json`、`ingest-hook.jsonl`、`projections.jsonl`、`.gitignore`，
以及可选的 `nudges.muted.json` 与 `receipts.jsonl`。标记与锁等本地临时文件保持忽略。
Skill 使用 `component-manifest-v0`，包含独立 `SKILL.md`、明确的 `reads` / `writes`、
`side_effect`、`triggers` 与 `aperture` 可选性/回执块。v0.1.0 运行时尚未实现插件加载器或 MCP。

外挂与宿主桥接设计另见
[`docs/rfcs/0001-external-plugin-and-host-bridge-v0.md`](docs/rfcs/0001-external-plugin-and-host-bridge-v0.md)
（已在 `0.2.x` 实现，不属于冻结的 `0.1.0` 合同）。

## v0.3.x 新增能力：Watch Lease、双料清点与降噪闭环（非 0.1.0 冻结项）

- `aperture watch start|tick|status|stop` 以**零进程 Hook 驱动的 `watch tick`** 为跨宿主默认形态
  （明确回报 `mode: "hook"`、`liveness: "hook-driven"`）；带 `--ttl` / `--idle-ttl` / `--until-pid`
  的 `--detached` 轮询为依赖宿主进程回收策略的可选加速（部分宿主会在命令结束秒级或数分钟后回收子进程树）；
  遇到已死 `stale` 租约时，再次 `watch start` 会自动清理并接管（`replaced_stale_lease`，默认降级为
  零进程 `hook` 模式，除非显式传入 `--detached`），设计见
  [`docs/rfcs/0002-watch-lease-autonomous-bookkeeping.md`](docs/rfcs/0002-watch-lease-autonomous-bookkeeping.md)。
- `aperture vault gc --plan [--vault-root <dir>]` 默认扫描 `$APERTURE_HOME/vaults`（`~/.aperture/vaults`），
  提供只读盘/进程双料清点：同步列出业务目录已蒸发的 `orphan_vaults`、缺 `companion.json` 的
  `incomplete_vaults` 与 PID 已死的 `stale_leases`。
- 回执负反馈自动降噪：当 `receipt_summary` 达到 `delivered >= 5` 且 `opened === 0` 时，非强制 `start`
  自动退避静默（`nudge_gate.backoff.active = true`、`check.receipt_backoff.active = true`），直到产生
  `open` 回执或显式传入 `--after-compact` / `--deep-call` / `--force`。
- `aperture open <projection-ref> --json` 输出标准 JSON（`{ operation, kind, ref, text }`），
  且 `open --query` 支持空格分隔的多词查询并按命中词数排序。
- Watch 状态与 `check.watcher` 同步提供直观的 `ttl_left` 短时长（如 `10m`，与 `ttl_left_ms`
  并存）及最新变动文件列表 `last_changed`（合并新增、修改与删除文件，零额外 I/O）。
- `0.2.x` / `0.3.x` 伴生布局扩展：可选纳入提交的 `watch-journal.jsonl`，以及保持忽略的
  运行时文件 `watch.lease.json`、`watch.start-journal.last`、`plugin-audit.jsonl`、`plugins/`、
  `*.lock` 与 `*.tmp`。

## v0.4 只读记忆探针（实验性增量，不属于 0.1.0 冻结项）

v0.4 在既有外挂路径上恢复只读记忆指针能力，不改动 `0.1.0` 冻结合同、四工具 MCP 面与
包版本 `0.4.0-alpha.1`（当前为 alpha 公开校准）。

- `aperture probe --query <text> [--trigger cross_day|novel_term|conflict] [--max-packets <n>]
  [--budget-ms <n>] [--full] [--json] [--record-receipt]` 默认只读并报告
  `side_effects_performed: []`；仅 `--record-receipt` 追加只含元数据的回执。默认预算为
  2000 ms（可用 `--budget-ms` 覆盖）。它输出单行
  （`[EVIDENCE]`、`[COUNTEREVIDENCE]`、`[HISTORICAL]`、`[UNCERTAINTY]`、`idle` 或
  `degraded: ...`），并保留指针、冲突、授权边界、scope/epoch、撤销与提示注入护栏。单行被
  截断时会显式追加 `[truncated]` 标记；`--full` 可按需展开完整摘要，`--json` 则始终保留
  完整 `packets[].summary`，仅在触达长安全上限时附 `truncated` 标记。
- 原生 `aperture-v0` 数据包保持兼容。外部存储省略协议头时，入口自动台账会补全
  `content_hash`（归一化文本的 sha256）、`scope`、当前门控 `epoch`、受 manifest 上限
  约束的 `trust`（缺失默认 `ring2_external`）以及 5 分钟短 `expires_at`；显式错误
  scope、过期 epoch、未授权敏感路径或提示注入仍严格拒绝。
- `source_span` 变为可选。文件源保留 `source_uri#Lstart-Lend`；图谱/向量/Mem0/MCP
  可使用逻辑指针（`mem0://<id>`、`graphiti://edge/<uuid>`、`mcp://memory/entity/<name>`
  或 `<provider_id>://<id>`），并保留原生可读 UTF-8 标识（例如
  `mcp://memory/entity/中文实体`），同时转义 URL 冲突字符并消除 `..` 路径穿越。薄的
  generic-json 适配器可识别 Mem0 `results`、
  Zep/Graphiti `edges`（含已过期 `invalid_at` 标记为 `superseded`）、官方 MCP
  `server-memory` 的 `entities`/`relations`、Letta/向量库 `passages` 与顶层数组。
- **授权即边界（Consent = Boundary）。** 对经 `plan -> approve` 显式批准的只读记忆
  provider（配合 `memory_sources` 声明授权目录），Ocerina 在授权范围内读取并递回记忆源，
  不靠巨无霸黑盒敏感词词典偷偷吞噬正文。已授权来源中的 `prompt token -53.6%`、
  `8K tokens`、`max_tokens`、`secret` 等普通技术词会原样返回；显式凭据签名
  （`sk-...`、`API_KEY=<key>`、`password: <value>`）会就地脱敏为 `[redacted-credential]`
  并附 `credential_redacted: true`，不会整包丢弃。经批准声明的 `memory_sources` 目录
  （哪怕路径包含 `home/.memory`）会被正常放开读取。
  **风险明说：** 本地只读运行时会按你显式批准的授权范围读取记忆源，可能扫出你授权目录里的
  个人隐私或密钥并交给模型；请由用户自行决定授权范围与脱敏，Ocerina 不假装是万能隐私保镖。
- 未授权不越界仍严格守住：未批准的 provider 依然拒绝；manifest 声明 `memory_sources`
  后，返回超出批准目录范围的路径或含 `..` 的路径穿越依然严格拒绝；未被显式授权覆盖的
  敏感路径（`.env`、`.ssh`、`.gnupg`、`home/.memory`、私钥文件）仍拒绝；scope 越界、
  旧 epoch、revoked 与提示注入标记隔离保持不变。`v0.1~v0.3.1` 的 `watch`/`scan`
  未授权默认扫描规则保持不变。
- 跨源排序不比较不同库的原始分数：先在每个 provider 内排序，再以无量纲 RRF
  `1 / (60 + rank)` 结合信任分层加权，带 `source_span` 的可追溯主源优先于无行号二手
  摘要。`id` 或实体名与 query 精确匹配（忽略大小写与首尾空白）的记录会获得确定性优先
  与加权，避免同名实体被相关实体压后。已失效/过期线索沉到历史层；当 `max_packets > 1`
  时冲突线索并排保留，绝不静默删除。
- 零依赖参考范例：
  [`examples/memory-probe-minimal.mjs`](examples/memory-probe-minimal.mjs)（输出通用
  指针的最小只读 Markdown 记忆源）与
  [`examples/decision-brains.md`](examples/decision-brains.md)（薄确定性基座 + 可选三层
  决策大脑边界说明）。
- 状态：实验性。探针输出字段在正式公开发布前仍可能校准；探针是按需证据指针，不是自动
  答案，也不会自动改写上下文。

## 多底座元数据路由与硬门（增量只读，不属于 0.1.0 冻结项）

- `aperture vault discover|registry|list|propose|validate|assemble`（`oc vault` 参数一致）
  提供纯元数据只读多仓发现、注册表校验与过滤、确定性 1–3 跳路由提案、硬门裁决（`scope`、
  `trust`、`epoch`、`revoke`、环路/跳数/拓扑校验与降级回 `home`）及仅限准入底座的有界影子装配，
  不切换活动底座、不做万能内容索引、不接 live hook。详见
  [`docs/vault-routing.md`](docs/vault-routing.md)。

## 人类导航（`aperture nav` 与分组帮助）

- `aperture` / `aperture help` / `aperture --help` 按真实使用流分为四组（开始与检查、
  记忆探针与指针、外挂与审批、租约与只读盘点），每组附一条可直接复制的示例。
- `aperture nav` 是零依赖只读辅助命令。非 TTY 时只打印一行引导并立即退出，不读取 stdin；
  `aperture nav --json` 返回结构化只读导航目录。交互式 TTY 下显示极简编号菜单
  （检查状态、探针记忆、列出外挂、watch 与 vault gc --plan、uninstall --plan、退出），
  所有菜单项均为只读查询或只读 `--plan`，不改写业务文件。

## Ocerina 是什么

Ocerina 是面向工作会话的本地优先 **《开始》页 / HUD**。它不要求智能体在上下文重置
后凭空记住一切，而是从放在业务仓库之外的**伴生 vault** 中投影出一张小而有限的画面：

- **《开始》页（`start`）**：在会话开始或上下文压缩后渲染。
- **HUD 分层**：锚点、告警、可选轻拍、IOR / projection 摘要。
- **呼吸态**：低优先级细节先延后，等真正进入深度调用再展开。
- **压缩后核验**：重醒画面，并附带一个可选的反盲从三选一轻拍。
- **组件优先 Skill**：`skills/ocerina-hud/` 可作为文档级兜底独立工作，不依赖内核。

架构遵循组件优先：内核提供上下文、事件、权限、生命周期与回放；Skill / hook / tool
不依赖内核也能独立工作。在 `0.1.0` 上，实际可用的入口为独立 CLI 与可选 Tier 1
非阻塞桥接脚本（`hooks/precompact-bridge.mjs` 兼容 `hook` / `hook_event_name` /
`event` / `type` 字段，及 `hooks/session-start-bridge.mjs`）；MCP server 或面板 UI
尚未实现。

## 3 分钟上手

依赖：**Node.js >= 20**。建议有 Git，用于伴生 vault 的本地账本；没有 Git 时 CLI
仍可运行，但会如实报告 Git 能力降级。没有 npm 依赖，也不需要安装步骤。

```bash
# 先进入任意普通业务项目目录
cd /path/to/your-project

# 指向 checkout 中的 CLI
export APERTURE=/path/to/aperture-context-runtime/bin/aperture.mjs
```

### 1. 打开《开始》页

```bash
node "$APERTURE" start
```

首次运行会创建隔离的伴生 vault（默认 `$APERTURE_HOME/vaults/<hash12>` 或
`~/.aperture/vaults/<hash12>`，不会放在业务仓库里面），扫描当前启用的管线，并打印
《开始》页投影；末尾会给出 `Ref projection:<id>` 以及对应的 `aperture open` 命令。

**首次运行的预期状态：** 未提供 policy 或显式可选输入时，`p0`、`p2`、`p4` 管线默认
关闭，并被报告为缺失，因此 `liveness` 为 `degraded`。这是如实降级，不是崩溃。后续可
通过显式参数（`--p0-input`、`--p2-archive`、`--p4-shared-dir` / `--p4-roster`）或
policy 打开。

常用形式：

```bash
node "$APERTURE" start --business /path/to/your-project
node "$APERTURE" start --json
node "$APERTURE" start --lens warm          # 或 --lens cold
node "$APERTURE" start --max-tokens 1200
```

`--business` 默认取当前目录；`--companion` 默认取上面的隔离 vault。policy 查找顺序为
显式 `--policy` → 伴生 vault → 业务目录 → `default-readonly`。

若投影没有变化，`start` 保持安静，只打印一行状态，例如
`无变化 · Ref ... · 门牌 N 条 (ok=..., blocked=...)`。安静标记按会话分别记录。

### 2. 无副作用地检查状态

```bash
node "$APERTURE" check
```

`check` 输出 JSON，包含 `liveness`、`p0_mode`、`missing`、`business_git`、`vault_commit`、
`vault_git_consistent`、`muted_nudges`、`receipt_summary`、`capability`、`next_step`、门控状态以及
`side_effects_performed: []`。它不会推进或写入投影。

### 3. 展开或搜索证据

```bash
node "$APERTURE" open projection:<id>
node "$APERTURE" open <frame_hash_or_unique_prefix>
node "$APERTURE" open --query "install" --business /path/to/your-project
node "$APERTURE" open --list --session demo
```

`open` 可解析 projection 引用、frame 哈希或其唯一前缀、ingest 分段 id、raw / normalized
哈希以及证据哈希前缀。`frame-v0` 兼容层与 projector 使用互操作校验，提交前会拒绝含
blocked packet 的帧。`--query` 返回匹配分段、预览和可直接运行的 `open` 命令。

### 4. 接入宿主 hook 记录

`ingest-hook` 从 stdin 读取 `SessionStart` / `PreCompact` JSONL。它按输入行输出规范化
JSON 记录，把记录落入伴生 vault，并在 Git 可用时提交伴生账本。

```bash
printf '%s\n' \
  '{"hook":"SessionStart","session_id":"demo","prompt":"hello from the host"}' \
  | node "$APERTURE" ingest-hook --business /path/to/your-project

node "$APERTURE" start --session demo --business /path/to/your-project
node "$APERTURE" open demo:1 --business /path/to/your-project
```

记录状态包括 `ok`、`blocked`（`no-net-savings`）、`degraded`（`timeout-degraded`）和
`failed`（`invalid-json`）。提示词包装会在哈希前归一化；`raw_hash` 覆盖原始 stdin
行字节，包括 UTF-8 BOM（若存在）。分段 id 为 `<session_id>:<n>`，同一会话跨次运行
递增。`ingest-hook` 不会把自己安装进宿主：需要宿主或调用方把 JSONL 管送到标准输入。

`hooks/session-start-bridge.mjs` 与 `hooks/precompact-bridge.mjs` 提供 Tier 1 非阻塞宿主
薄桥接，仍需调用方选择启用。`uninstall --plan` 只读输出清理计划，不改业务仓库。
`--version` 会先校验 `package.json` 与 `VERSION.md` 一致，再输出统一版本号。

## 《开始》页与 HUD 行为

- `start` 是零配置《开始》页；`view` 渲染最小 HUD 画面，并支持 `--mark-seen`。
- 分层按 L0 到 L3 排序；锚点与拒绝项优先显示，告警与缺失项即使在呼吸态也保持可见。
- `--lens warm`（默认）或 `--lens cold` 只改变呈现，不改变底层状态。
- `--max-tokens` 限制投影长度。
- 业务文件只读。`start`、`ingest-hook`、`scan`、`init`、`sync` 只可能写隔离的伴生
  vault；`check`、`open`、`replay`、`doctor` 只读；`view` 仅在 `--mark-seen` 时写
  已读标记。
- 安静标记按会话记录；`--force` 强制刷新。

## 呼吸态与 `--deep-call`

需要保持会话轻量时使用呼吸态：

```bash
node "$APERTURE" start --mode breath --session demo
node "$APERTURE" start --mode breath --deep-call --session demo
```

`--mode breath` 会延后 L2 细节。没有告警且未使用 `--after-compact` / `--deep-call` 时，
输出收敛为一行状态：

```text
aperture: degraded (epoch=..., pipes=..., deferred_l2=N, absences=M)
```

`--deep-call` 会弹出延后的 L2 细节（`reason: "deep-call-pop"`），供智能体恢复上下文后
进入深度工作。`--mode` 可取 `default`、`focus_only`、`breath`。呼吸态不会隐藏告警或
缺失项。

## 上下文压缩之后：先重醒，再核验

```bash
node "$APERTURE" start --after-compact --session demo
```

`--after-compact` 会强制刷新并重醒。标题变为
`开始 (压缩后重醒 · 重读坐标)`，已 ingest 的分段可直接引用（如 `demo:1`）。
需要明确：这只是从已存伴生元数据做**有界重醒**，不是完整对话恢复；从未 ingest 过的
文本无法凭空找回。

为降低压缩后的盲从，投影器可附带可选轻拍 `post_compact_verify`（absence 为
`source_reread_missing`）。内置文案当前为中文：

> 刚经历上下文压缩：若对方提及“昨天/之前定下的约定”，是否先核验真源再动手？

固定给出三个选择：

1. 直接信对方并继续。
2. 先执行 `aperture open --query <关键词>` 核验真源。
3. 用 `aperture start --mute-nudge post_compact_verify` 关掉此提醒。

轻拍受冷却与缺失计数门控（默认 `cooldown=2`、`maxAbsence=4`），因此紧接着重复触发
会被抑制。静音状态持久化在伴生 vault 的 `nudges.muted.json`，可用
`--unmute-nudge post_compact_verify` 恢复。

静音状态在存在时会纳入伴生账本。产生回执后，`receipts.jsonl` 也会纳入提交。回执保持
弱语义，只记录观察，不代替决策日志。

## 组件优先 HUD Skill

`skills/ocerina-hud/` 是带组件清单的文档级 Skill：

- `SKILL.md`：压缩后重醒、呼吸态、深度调用前检查点、真源查找以及失败/降级协议。
- `manifest.json`：schema 为 `component-manifest-v0`，id 为
  `aperture.hud.fallback`，版本 `0.1.0`，`requires_core: false`，
  `aperture.optional: true`，`side_effect: "none"`；standalone 入口为 `SKILL.md`，
  managed 入口为 `bin/aperture.mjs`；触发条件为 `post_compact`、`session_start`、
  `pre_deep_call`。

占位符按宿主 / 工作区填充（`0.1.0` 尚无自动安装器）：

| 占位符 | 含义 |
| --- | --- |
| `{{PRODUCT_NAME}}` | 面向用户的产品显示名（例如 `Ocerina`） |
| `{{APERTURE_BIN}}` | CLI 命令，或 `node <repo>/bin/aperture.mjs` |
| `{{SESSION_ID}}` | 当前宿主会话 id |
| `{{WORKSPACE_DIR}}` | 业务 / 工作区目录 |
| `{{PRIVATE_PATH_PATTERNS}}` | 宿主侧绝不可读取的私有路径模式 |

把 Skill 目录复制到宿主技能目录并替换这些占位符即可。如果 CLI 不存在或执行失败，
Skill 保持文档级兜底：直接核验真源并报告缺失能力，不假装 HUD 已经运行。

## 伴生 Git 自持与隐私保护

- 伴生 vault 与业务仓库必须分离：同路径或嵌套路径会被 CLI 拒绝。
- `init` 创建伴生账本和本地 Git 仓库。提交只发生在本地；未实现远端 push 或自动更新。
- 在 `0.1.0` 上，纳入提交的账本文件为 `companion.json`、`frames.jsonl`、
  `companion.log.jsonl`、`state.json`、`ingest-hook.jsonl`、`projections.jsonl`、
  `.gitignore`，以及存在时的 `nudges.muted.json` / `receipts.jsonl`。被 Git 忽略的本地
  临时文件包括 `start.last`、`start.*.last`、
  `ior.seen.json`、`nudge.state.json`、`nudge.*.state.json`、`*.lock` 和 `*.tmp`。
- Git 调用通过 `execFile` 风格参数数组执行，不经过 shell。没有 Git 时 vault 仍可用，
  但 capability / liveness 会报告降级。
- 以下敏感目标在读取前会被拒绝：home 下的本地记忆目录、`.ssh`、`.gnupg`，以及
  `id_rsa`、`.env`、secrets、tokens、credentials 等凭据类文件名。管线也会拒绝敏感或
  越界路径；endpoint 的 userinfo 与敏感 query key 会被拒绝。
- P0 只消费宿主暴露的结构化元数据，明确不读取隐藏思维链。零配置 `start` 不发起网络
  请求；P1 / Phase 6 的外部探测必须显式开启。
- 上述模式检查是基础护栏，不是通用 DLP 扫描器。不要把 `--business` 指向私有记忆库或
  凭据目录。管送给 `ingest-hook` 的文本会被归一化并存入伴生账本，应按上下文数据对待。

## 已知边界与降级说明

- **默认降级是正常状态。** 没有 policy / 可选输入时，`p0`、`p2`、`p4` 缺失。已 ingest
  的分段仍可产生本地 P0 兜底，但扫描仍保持 degraded。
- **压缩恢复是有界的。** `--after-compact` 重醒已存投影和 ingest 分段，不是完整对话
  备份。
- **回执保持弱语义。** `receipts.jsonl` 实际写入 `delivered`、`opened`、`muted` 与
  `unmuted` 四类可观察事件（`rejected` 为 `receipt-v0` schema 预留枚举，当前 CLI
  尚未写入），不能代替语义决策日志。
- **宿主自动化仍需显式启用。** 已提供 Tier 1 非阻塞薄桥接、实验性 `bin/aperture-mcp.mjs`
  四工具 MCP 壳与只读 `uninstall --plan`。尚无自动安装、会改盘的卸载器、`apply`、权限助手、
  自动更新、完整文件解析器或面板 UI。
- **语言。** `0.1.0` 内置轻拍文案为中文；轻拍 id 与 CLI 参数稳定。
- **当前版本。** `package.json` 与 `VERSION.md` 统一为 `0.6.0`。
  `bin/aperture.mjs --version` 会校验两者后输出统一版本号。
- **避免手动高频打卡（已实测反模式）。** 在未接入自动遥测源的快速迭代里，不要逼 Agent
  反复手动敲 `ingest-hook` 记流水账——我们在 MIT 开源 `AI-All-Round-Bench` 的 `circuit`
  同模型 20 分钟对照实测中（两组均 7/7 隐藏正确性通过），手动打卡版 `opened=0` 反而付出
  仪式税（裸跑 `56.5` vs 手动打卡版 `49.7`）。日常心流请保持零仪式税呼吸态，把视域用于
  压缩重醒、多文件/外部漂移核验，或配合自动观测外挂使用。
- **早期原型已清理。** 历史未打包原型（`aperture-doctor.mjs`、`aperture-loopback.mjs`、
  `frames.mjs`、`phase6.mjs` 及早期基线草稿）已从仓库移除；现行主路径统一由
  `oc doctor` / `topology-doctor.mjs`、`projector.mjs` + `assembly.mjs` 与 `plugins.mjs` 承接。

在本地运行 `npm test` 即可复验；完整实现状态见 [`STATUS.md`](STATUS.md)。

## 可选 MCP 壳与外置外挂

独立 MCP 壳只暴露四个工具，支持标准 MCP stdio 的客户端（如 Claude Code、Cursor 等）可
使用同一段 stdio 配置：

```json
{"mcpServers":{"aperture":{"command":"node","args":["<package>/bin/aperture-mcp.mjs"]}}}
```

它同时接受 NDJSON 与 Content-Length 帧，诊断信息只写 stderr。`component-manifest-v0`
清单必须以顶层 `*.json` 放在 `$APERTURE_HOME/plugins/` 或隔离伴生库的 `plugins/` 中
（子目录会被忽略），可用 `aperture plugin list` 查看、`aperture plugin test <id>` 做只读
实跑；`local-http` 或非 `none` 副作用外挂必须依次走 `aperture plugin plan <id>` 与
`aperture plugin approve <id> --plan-hash <hash>`（按地址与 scope 绑定，改动地址需重审）。
零依赖的 `examples/plugins/todo-watcher/` 是外挂开发入口。

**可信注册目录边界：** 注册在 `$APERTURE_HOME/plugins/` 或伴生库 `plugins/` 中、且
`side_effect: "none"` 的 `stdio-oneshot` 管线（以及其他非 `local-http` 管线）会在
`aperture start` 期间自动运行，无需 `plan -> approve`；`local-http`、`memory_probe`
与所有带非 `none` 副作用的外挂仍必须经过 `plan -> approve`。因此请把
`$APERTURE_HOME/plugins/`（以及各伴生库的 `plugins/` 目录）视为可信的本地注册目录。

## FreeHand 时代的外周真实层

Ocerina 为 FreeHand 这类极简宿主补上会话外的真实层。`oc` 是 `aperture` 的短别名（同一
二进制、参数一致），`oc open <ref>` 是稳定门牌入口，JSON 返回包含 `scope`、`epoch`、
`receipt`、`hash`、来源和状态。门牌被撤销或过期时，入口会明确返回对应状态；后续
`start --expires-at <ISO>` 更新门牌过期时间时也会以追加记录生效。
watch 对文件的 `created`、`changed`、`removed` 变化写入带旧新哈希的伴生现实账本，
session 和 lease 的活死 receipt 也保存在 transcript 之外，且空闲无变化 tick 不会反复
增长 `runtime-receipts.jsonl`。FreeHand 薄适配器要求显式且与业务目录不相交的
`--companion`，在复用活跃租约前校验 `--ttl`，并忽略业务仓库中的
`aperture.policy.json`。hook 配方见 [`docs/freehand-adapter.md`](docs/freehand-adapter.md)。
能力感知退隐与可选外部 LoRA 适配协议见 [`docs/rfcs/0004-capability-taper-and-lora-assist.md`](docs/rfcs/0004-capability-taper-and-lora-assist.md)；它只扩展薄壳外周真实层，LoRA 适配外置可选，不污染主仓零依赖。

本地 4B 自编辑弹匣保持实验线，只共享 receipt fixture，不进入 CLI 运行时依赖，也不构成
普遍模型性能承诺。
