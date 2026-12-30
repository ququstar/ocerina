# Ocerina v0.4.0-alpha.1 状态清单（STATUS）

> 版本：`0.4.0-alpha.1`（alpha 版）。
> 产品名说明：**Ocerina 只是开源产品门面名**；内核、CLI、schema、环境变量仍是
> `Aperture` / `aperture`。`0.1.0` 是冻结合同，`0.2.x` 与 `0.3.0` 是已实现基础，`0.3.1` 已补齐跨宿主默认语义、自愈、双料清点与降噪闭环；`0.4.0-alpha.1` 增加外周真实层、门牌与 FreeHand 薄适配。本文只把已验证代码写成已实现。

## v0.1.0 稳定公开合同（Frozen Public Contract）

本稳定版冻结以下公开面。只要命令诚实报告状态，`degraded` 结果仍属于成功执行。

### CLI 命令、参数与退出码

- `aperture start [--json] [--mode default|focus_only|breath] [--after-compact] [--deep-call] [--force]`
  接受通用的 `--business`、`--companion`、`--policy` 选择器，只能写入隔离伴生 vault。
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
[`docs/rfcs/0001-external-plugin-and-host-bridge-v0.md`](docs/rfcs/0001-external-plugin-and-host-bridge-v0.md)。
该文档是目标为 `v0.2+` 的 **proposed** 草案，不是 v0.1.0 已实现能力。

## 已实现（在 `0.1.0` 上代码存在且测试/实跑验证）

- **统一 CLI** `bin/aperture.mjs`（`package.json` 声明 `aperture` bin，Node >= 20，无第三方依赖）：
  `start`、`check`、`ingest-hook`、`init`、`scan`、`view`、`open`、`plan`、`approve`、
  `revoke`、`sync`、`replay`、`doctor`。
- **零配置默认**：`--business` 默认为当前目录；`--companion` 默认为
  `$APERTURE_HOME/vaults/<hash12>` 或 `~/.aperture/vaults/<hash12>`；policy 按
  显式 → 伴生 → 业务目录 → `default-readonly` 解析。
- **《开始》页 / HUD**：`start` 输出文本或 `--json`；包含锚点、告警、缺失项、轻拍、
  IOR / projection 摘要；`--lens warm|cold`、`--max-tokens`、安静态与按会话安静标记；
  `view` 支持 `--mark-seen`；`--force` 强制刷新。
- **呼吸态与深度调用**：`--mode breath` 延后 L2；无告警且非压缩后/非深度调用时收敛成
  单行状态（含 `deferred_l2`、`absences`）；`--deep-call` 以 `deep-call-pop` 弹出 L2。
- **上下文压缩重醒**：`--after-compact` 强制刷新并显示
  `开始 (压缩后重醒 · 重读坐标)`；可展示并打开已 ingest 的分段。
- **反盲从三选一轻拍**：`post_compact_verify` / `source_reread_missing`，三选一为直接
  信任、`aperture open --query` 核验、`--mute-nudge` 关闭；带 cooldown / absence 门控
  （默认 `2` / `4`）；`--mute-nudge` 持久化到伴生 `nudges.muted.json`，CLI 也支持
  `--unmute-nudge`；静音文件进入伴生账本。
- **`ingest-hook` v0**：从 stdin 读取 `SessionStart` / `PreCompact` JSONL（兼容
  `hook` / `hook_event_name` / `event` / `type` 字段及大小写变体）；保留 BOM 在
  `raw_hash` 中；包装提示归一化后再哈希；分段 id `<session_id>:<n>` 跨运行递增；状态
  `ok` / `blocked`（`no-net-savings`）/ `degraded`（`timeout-degraded`）/ `failed`
  （`invalid-json`）；统计工具调用；写入伴生 `ingest-hook.jsonl` 并在 Git 可用时提交。
- **`open` 溯源**：支持 projection 引用、frame 全哈希或唯一前缀、ingest 分段 id、
  raw / normalized 哈希、证据哈希前缀；支持 `--list`、`--query`、`--session`。
- **`check`**：无副作用 JSON，报告 `liveness`、`gate`、`missing`、`business_git`、
  `vault_commit`、`vault_git_consistent`、`muted_nudges`、`capability`、`next_step`、
  `p0_mode`、`receipt_summary`、`side_effects_performed: []`。
- **Tier 1 宿主薄桥接**：`hooks/session-start-bridge.mjs` 与
  `hooks/precompact-bridge.mjs` 是非阻塞、显式启用的 JSONL / Start Page 桥接。
- **只读卸载计划**：`uninstall --plan` 只列出伴生 vault 和可选 hook 清理步骤，不修改
  业务目录。
- **组件优先 Skill 模板**：`skills/ocerina-hud/` 含 `SKILL.md` 与 `manifest.json`
  （`component-manifest-v0`、id `aperture.hud.fallback`、`requires_core: false`、
  `side_effect: "none"`、占位符 `{{PRODUCT_NAME}}` / `{{APERTURE_BIN}}` /
  `{{SESSION_ID}}` / `{{WORKSPACE_DIR}}` / `{{PRIVATE_PATH_PATTERNS}}`）。
- **外置意图转译组件**：`skills/intent-translator/` 含通用 `SKILL.md` 与 manifest，
  `requires_core: false`、`side_effect: "none"`，只产 `hook.proposal`，不进入内核。
- **伴生 vault 自持**：业务与伴生路径必须分离；本地 Git 账本、`.gitignore`、无 shell
  的参数数组调用；Git 缺失时如实降级；`replay` 校验账本一致性；`receipts.jsonl` 与
  `nudges.muted.json` 在存在时纳入账本。
- **隐私护栏**：拒绝 home 记忆目录、`.ssh`、`.gnupg`、`id_rsa` / `.env` / 凭据类
  文件名；拒绝越界路径、endpoint userinfo、敏感 query key；P0 只消费宿主暴露的
  结构化元数据，不读取隐藏思维链。
- **policy / gate 基础能力**：`plan`、`approve`（`--save`）、`revoke`、默认
  read-only policy、`doctor` 只读能力探测。
- **旧基础模块与测试**：loopback v0.3 运行时、Phase 2–6 模块、P0–P5 管线、M1/M1.5
  隔离与伴生 reducer 均有代码；全量 `npm test` 通过（含
  `v01-release.test.mjs`，`hooks/` 已纳入版本控制）。

## 实验中 / 可选高级（有实现与测试，但不在 3 分钟主路径或仍需收敛）

- **可选管线输入**：`p0`（`--p0-input`）、`p2`（`--p2-archive`）、`p4`
  （`--p4-shared-dir` / `--p4-roster`）默认关闭；属于需要显式授权的可选路径。
- **P0 本地兜底**：`start` 可从已 ingest 分段生成 `local-segments-fallback` 提案；
  它不是完整 P0 管线，扫描仍会报告 `p0` 缺失与降级。
- **轻拍与静音状态**：功能与测试通过，静音文件纳入伴生 Git 账本；`receipts.jsonl`
  仍是弱语义观察记录。
- **P1 外部探测与 Phase 5/6**：P1 `--probe-url`、Phase 6 adapter 发现 / 探测均为显式
  开启的高级路径；有测试，但不代表已完成安全可用的自动安装或生产级宿主适配。
- **loopback v0.3**：旧命令路径仍可运行、有自测；不属于 Ocerina v0.1 轻量主路径。
- **policy `plan` / `approve` / `revoke`**：已实现并有测试，属于高级门控工作流，
  未列入 3 分钟上手。

## `0.2.x` 已实现基础与实验能力

- **独立 MCP 壳**：`bin/aperture-mcp.mjs` 支持 initialize、initialized、ping、tools/list、
  tools/call 与四个固定工具，带按需自提醒描述，协议 stdout 不混入日志。
- **可用部件自提醒**：`start` 在非呼吸态展开帧输出 `[COMPONENT]` 1 行按需指引，JSON 附带
  `available_component`（明确何时调用与短程静态单文件何时跳过）。
- **外挂加载器**：`plugins.mjs` 支持 `stdio-oneshot`、`stdio-jsonrpc`、`local-http`，并
  对 pipe/advisor、预算、隐私、Hard Gate 与 `plan -> approve --plan-hash` 绑定授权
  （`url`/`command`/`args`/`cwd`/`scope`）做边界校验；清单需以顶层 `*.json` 放在
  `$APERTURE_HOME/plugins/` 或伴生库 `plugins/` 目录（子目录忽略）；安全外挂
  （`side_effect: "none"` 且非 `local-http`）可在 `start` 中自动投影进入帧。
  `$APERTURE_HOME/plugins/` 与伴生 `plugins/` 应视为可信本地注册目录：`stdio-oneshot`
  等 `side_effect: "none"` 管线会在 `start` 自动运行，而 `local-http`、`memory_probe`
  与带副作用外挂仍需 `plan -> approve`。自动外挂默认预算 2000 ms，可用 `--budget-ms`
  覆盖，超时会降级为 `[ABSENCE] degraded`。
- **开发入口**：`examples/plugins/todo-watcher/` 提供零依赖只读扫描示例，CLI 提供
  `plugin list`、`plugin test`、`plugin plan`、`plugin approve --plan-hash`、`plugin revoke`，
  `uninstall --plan` 会列出注册清单。

## 仍未实现（自动安装与宿主绑定仍不在本里程碑）

- 原生 `SessionStart` / `PreCompact` hook 的自动注入、注册或宿主安装；现有 `hooks/`
  只是显式调用的非阻塞薄桥接，`ingest-hook` 仍需调用方主动管送 JSONL。
- 自动安装、MCP 客户端，以及 Orca 或任意宿主的专用 HostBridge 适配器。
- 一行安装、全局安装、会改盘的卸载命令（仅有只读 `uninstall --plan`）、`apply`、
  权限助手、自动更新。
- 自动装配的 `discover → probe → plan → apply` 全链（目前只有分散的显式命令），
  以及完整文件解析器。
- 面板 / Web / 桌面 UI；远端 push / 多机同步 / 托管服务。
- `skill lint` / `test` / `compile` / `diff` 工具链与自动托管装配。
- 完整对话恢复：`--after-compact` 只重醒已存投影与 ingest 分段，不能找回从未写入的
  内容。
- 通用 DLP / 任意密钥格式扫描；隐私护栏是基于路径名与 endpoint 模式的基线防护，
  不是对所有敏感数据的完整拦截。

## `0.3.0` / `0.3.1` 新增实现

- **Watch Lease（默认零进程 Hook 模式）**：`watch start|tick|status|stop` 提供有界租约、隐私过滤的客观
  delta 记账、自动过期、父进程绑定与可选 detached 短轮询；区分 `mode: "hook"|"detached"|"none"` 与
  `liveness: "hook-driven"|"alive"|"stale"|"expired"|"stopped"|"none"`；遇 `stale` 死租约可由新
  `watch start` 自动清理并接管。
- **双料只读清点**：`aperture vault gc --plan` 只读扫描孤儿伴生库、残缺伴生库与死 PID 租约。
- **回执负反馈自动降噪**：`delivered >= 5 && opened === 0` 自动进入退避降噪，记录于 `check.receipt_backoff`
  与 `start.nudge_gate.backoff`。
- **`open <projection-ref> --json` 与多词检索**：展开投影引用时按 `--json` 输出合法 JSON；
  `open --query` 支持空格分词多关键词按命中词数排序。
- **Watch 直观语义字段**：`watch status` 与 `check.watcher` 同步返回短时长 `ttl_left`（如 `10m`）
  与合并新增/修改/删除文件的 `last_changed`（零额外 I/O）。
- **RFC 0002**：记录零进程默认、跨宿主 detached 回收差异、真相与自信平衡、零模型结构开支原则及明确的
  Future / Non-v0.3 边界。

## `0.4.0-alpha.1` 新增实现

- **外周真实层与门牌**：`reality-layer.mjs` 维护追加式 `doorplates.jsonl`、漂移
  `reality-ledger.jsonl` 与 `runtime-receipts.jsonl`；`start` 默认创建门牌，`oc open <ref>`
  返回 `scope`、`epoch`、`receipt`、`hash`、来源与 `active` / `expired` / `revoked` 状态。
  `start --expires-at <ISO>` 会追加更新记录而不是静默复用旧门牌；撤销优先级高于过期。
  空闲无变化的 `watch tick` 不重复写入 runtime receipt。
- **`oc` 短别名**：`bin/oc.mjs` 是 `aperture` 的同参数短别名。
- **FreeHand 薄适配器**：`hooks/freehand-adapter.mjs` 将 `session-start` / `pre-bash` /
  `post-turn` / `stop` 映射到 lease、门控、漂移账本与门牌 receipt；`--companion` 必须显式
  且与业务目录不相交，复用活跃租约前校验 `--ttl`，并忽略业务仓库中的
  `aperture.policy.json`。配方见 `docs/freehand-adapter.md`。
- **RFC 0004（规范定稿，尚未在主仓代码实现）**：能力感知退隐与可选外部 LoRA 适配协议见
  `docs/rfcs/0004-capability-taper-and-lora-assist.md`。
- **发布与测试**：`npm test` 使用 `node --test` 自动发现测试；安全 auto-plugin 默认预算
  调整为 2000 ms，并保留小预算超时降级回归覆盖。

## 显式边界与已知问题

- **默认 `start` 报 `degraded` 是设计内的诚实降级**：无 policy / 可选输入时
  `missing` 包含 `["p0","p2","p4"]`，`p0` 可在有 ingest 分段时本地兜底。`liveness`
  不是“全绿”承诺。
- **回执保持弱语义**：`receipts.jsonl` 实际记录 `delivered`、`opened`、`muted` 与
  `unmuted` 四类观察（`rejected` 为 `receipt-v0` schema 预留枚举，当前 CLI 未写入），
  不能代替语义决策日志。
- **`--after-compact` 不是数据恢复**：只是有界重醒 + 可选轻拍，不能替代真源核验。
- **轻拍文案语言**：`0.1.0` 内置消息与三选项为中文；nudge id、absence 和 CLI
  参数稳定，尚无 i18n 框架。
- **`ingest-hook` 的 `timeoutMs`**：`timeoutMs < 1` 会标记 `timeout-degraded`；
  它不是对慢速 stdin 的实际墙钟中断器，调用方不应依赖它强制超时。
- **版本已统一**：`package.json` 与 `VERSION.md` 为 `0.4.0-alpha.1`，`--version` 会先
  校验两者一致再输出。
- **P3 目录扫描语义**：`dir_scan` 同时报告 `entry_count`、`root_file_count`、
  `root_dir_count`、`has_entries`、`has_files`、`empty_dir` 与无路径细节的
  `sensitive_skipped` 计数。敏感子树被跳过且会留审计痕迹。
- **业务只读与伴生写入**：`start`、`ingest-hook` 等只写伴生 vault；`view --mark-seen`
  会写已读标记；零配置 `start` 不联网，外部探测必须显式开启。不要把 `--business`
  指向私有记忆或凭据目录；`ingest-hook` 会保存归一化提示文本到伴生账本。
- **全量测试验证**：`npm test` 通过（包含
  `v01-release.test.mjs`，以及已纳入版本控制的 `hooks/`、`skills/ocerina-hud/` 与
  `skills/intent-translator/`）。

## 验证记录

```bash
# 在仓库根目录下运行
npm test
# 结果：全量测试通过

# 冒烟验证（临时目录）
node bin/aperture.mjs start --json
node bin/aperture.mjs check
# 观察：首次无 policy 时 missing=["p0","p2","p4"]、liveness="degraded"；
# ingest-hook + start --after-compact 出现 post_compact_verify；
# --mute-nudge 后 check 保持 vault_git_consistent=true；冷启动 check 的 dead 状态给出可执行 next_step。
```

自动化版本一致、隐私护栏、打包白名单与文档自检见 `v01-release.test.mjs`。
