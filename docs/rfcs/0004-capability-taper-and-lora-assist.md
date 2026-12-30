# RFC 0004：能力感知退隐与 LoRA 兜底协议

## 状态

- **状态**：Final draft v2（当前为规范定稿，尚未在 v0.4.0-alpha.1 主仓代码实现）
- **版本**：0.2.0
- **范围**：Ocerina 外周协议层、宿主适配器与本地运行时握手
- **核心原语**：Self-Selected Mode + Rollback-to-Decision-Node

## 摘要

本 RFC 定义 Capability-Aware Tapering & LoRA Assist Protocol（CAT-LA）。任务或回合开始时，模型自己在 Decision Node 选择 Ocerina 模式。高阶模型直接选择最薄的 `minimal`，一路成功即可到底。能力不足时，外部硬信号触发惩罚，Ocerina 类 Git 回滚到做出模式决策的 Checkpoint 0，把失败模式加入当前任务的 `excluded_modes`，模型从剩余模式重选。

宿主能力先验、档位和长期统计是可选 hint，不能成为主路径前置。每次模式选择、失败、回滚、排除、LoRA 接管和降级都写入 receipt。编辑动作在快照和尸体分支留存前提下自动提交，不阻塞推理流。只有模式穷尽或预算触顶时才 `escalate`。

## 1. 术语与不变量

### 1.1 模式

| 模式 | 语义 | 默认介入 |
| --- | --- | --- |
| `minimal` | 模型自理上下文，Ocerina 只保留外周真实层 | 一行门牌、外部漂移、活死自证 |
| `guarded` | 模型需要确定性编辑和回滚护栏 | 外周层、容错编辑、决策点快照 |
| `lora_assist` | 模型请求拐点适配器接管困难决策 | `guarded` 全部能力 + LoRA 热塞 |

模式表达当前任务的运行选择，不是模型质量认证。宿主可以提供 `hint` 或 `pin`，但模型仍必须在 Decision Node 产生合法模式选择。`pin` 只限制可选集合，不能代替 Decision Node。

### 1.2 Checkpoint 0 与失败世界线

- **Checkpoint 0（Decision Node）**：任务/回合起手、模型提交模式选择和当时的上下文根哈希。
- **尸体分支**：从 Checkpoint 0 派生、执行失败模式后保留的只读分支，包含失败输出、外部硬信号和 receipt 链。
- **失败世界线**：当前任务的 `excluded_modes`、失败原因、尸体分支和可重选模式集合。

### 1.3 不变量

1. Ocerina 永远保留可验证的外周真实层。`minimal` 也不绕过门牌、外部漂移和活死自证。
2. 模式失败后必须回到 Checkpoint 0，不在失败分支上继续叠加惩罚或隐式修补。
3. 失败模式只在当前任务加入 `excluded_modes`，不会永久拉黑模型或全局模式。
4. 所有编辑、回滚、LoRA 接管和失败降级都必须带 receipt，且保留尸体分支。
5. 兜底动作可撤销。动作只作用于当前重选分支或明确指定快照。
6. 热塞失败、后端缺失、响应不合 schema 或预算耗尽时，不得卡死主循环。

## 2. 模式自决与能力感知退隐

### 2.1 Decision Node 流程

1. Ocerina 建立 Checkpoint 0，记录 `context_root_hash`、任务预算和当前 `excluded_modes`。
2. 模型输出 `mode.select`，选择 `minimal`、`guarded` 或 `lora_assist`，可附带选择理由和预期能力位。
3. Ocerina 只做确定性校验，包括模式白名单、能力位兼容、预算、任务排除清单和 schema。通过后立即执行，不运行必选的能力分档统计。
4. 执行期间出现外部硬信号，生成失败 receipt 和尸体分支，回滚到 Checkpoint 0，将该模式加入 `excluded_modes`。
5. 模型从未排除模式中重新提交 `mode.select`。若模式穷尽、预算触顶或连续失败达到上限，发出 `escalate`。

### 2.2 外部硬信号

以下任一事件足以触发失败收敛：编辑损坏或块索引错配、外部事实硬反证未被修正、连续工具/格式错误、空转或复读达到宿主阈值、窗口预算红线、LoRA 热切失败、死亡回归检测命中。阈值由宿主适配器声明，缺失阈值使用安全默认值，不能由模型在失败后自行放宽。

### 2.3 可选 hint 与后续扩展

宿主可以声明 `declared_tier`、`editable_context`、`kv_branch`、`lora_hotswap`、`strict_json` 和历史 receipt 摘要，作为模式选择 hint 或可选的自动建议。多窗口升降档、滞回统计和自动 pin 不是 v2 主路径，可在后续 RFC 中作为建议器实现。它们不能阻塞模型自决，也不能覆盖当前任务的 `excluded_modes`。

## 3. 模式介入矩阵

| 能力 | `minimal` | `guarded` | `lora_assist` |
| --- | --- | --- | --- |
| 外周真实层 | 常驻，默认折叠 | 常驻，按需展开 | 常驻，按需展开 |
| 容错上下文编辑 | 关闭 | 开启，限于登记块 | 开启，限于登记块 |
| Checkpoint 0 / 类 Git 回滚 | 建立并可用 | 每个任务必用 | 每个任务必用 |
| LoRA 拐点接管 | 关闭 | 失败后可请求 | 选中即请求，仍需校验 |
| 编辑提交 | 不发生编辑 | 快照 + 尸体分支后自动提交 | 快照 + 尸体分支后自动提交 |
| 人类/上游介入 | 模式穷尽或触顶时 | 模式穷尽或触顶时 | 模式穷尽或触顶时 |

`kv_branch=false` 时，回滚使用显式快照重建。`lora_hotswap=false` 时，`lora_assist` 不通过校验，模型必须重选其他模式或 `escalate`。`strict_json=false` 时，动作响应必须经过宿主确定性解析器，不得把自由文本当执行指令。

## 4. 模式选择握手

### 4.1 `mode.select` JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "ocerina://rfc/0004/mode-select-v1",
  "type": "object",
  "required": ["kind", "decision_id", "checkpoint_id", "mode", "context_root_hash"],
  "properties": {
    "kind": {"const": "mode.select"},
    "decision_id": {"type": "string", "minLength": 8},
    "checkpoint_id": {"type": "string", "minLength": 1},
    "mode": {"enum": ["minimal", "guarded", "lora_assist"]},
    "context_root_hash": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
    "reason": {"type": "string", "maxLength": 1000},
    "expected_capabilities": {"type": "array", "items": {"enum": ["editable_context", "kv_branch", "lora_hotswap", "strict_json"]}}
  },
  "additionalProperties": false
}
```

Ocerina 必须拒绝已在当前任务 `excluded_modes` 中的模式，并返回剩余模式列表。拒绝本身不算失败分支，不改变 Checkpoint 0。

## 5. 触发与 LoRA 热塞握手

### 5.1 `assist.request`

当模型选择 `lora_assist`，或 `guarded` 失败后决定请求 LoRA，Ocerina 发出 `assist.request`。触发事件包括 `tool_chain_error`、`loop_detected`、`budget_redline`、`external_contradiction`、`edit_corruption` 和 `death_regression`。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "ocerina://rfc/0004/assist-request-v1",
  "type": "object",
  "required": ["kind", "request_id", "decision_id", "checkpoint_id", "mode", "penalty_level", "worldline", "context_blocks", "adapters", "budget", "receipt_head"],
  "properties": {
    "kind": {"const": "assist.request"},
    "request_id": {"type": "string", "minLength": 8},
    "decision_id": {"type": "string"},
    "checkpoint_id": {"type": "string"},
    "mode": {"enum": ["guarded", "lora_assist"]},
    "penalty_level": {"type": "integer", "minimum": 0, "maximum": 3},
    "worldline": {"type": "object", "required": ["branch_id", "snapshot_id", "summary", "hash"], "properties": {"branch_id": {"type": "string"}, "snapshot_id": {"type": "string"}, "summary": {"type": "string", "maxLength": 4000}, "hash": {"type": "string", "pattern": "^[a-f0-9]{64}$"}}, "additionalProperties": false},
    "context_blocks": {"type": "array", "maxItems": 4096, "items": {"type": "object", "required": ["index", "role", "hash", "editable"], "properties": {"index": {"type": "integer", "minimum": 0}, "role": {"type": "string"}, "hash": {"type": "string"}, "editable": {"type": "boolean"}}, "additionalProperties": false}},
    "adapters": {"type": "array", "items": {"type": "object", "required": ["adapter_id", "purpose", "sha256", "bytes", "mountable"], "properties": {"adapter_id": {"type": "string"}, "purpose": {"enum": ["edit", "rollback", "format_repair", "death_recovery"]}, "sha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"}, "bytes": {"type": "integer", "minimum": 0}, "mountable": {"type": "boolean"}}, "additionalProperties": false}},
    "budget": {"type": "object", "required": ["ms_left", "tokens_left", "retries_left"], "properties": {"ms_left": {"type": "integer", "minimum": 0}, "tokens_left": {"type": "integer", "minimum": 0}, "retries_left": {"type": "integer", "minimum": 0}}, "additionalProperties": false},
    "receipt_head": {"type": "string", "minLength": 1}
  },
  "additionalProperties": false
}
```

### 5.2 `assist.response` 与动作原语

响应只能包含以下动作：`drop_blocks`、`condense_facts`、`rollback_to`、`retry_with_pivot`、`mount_adapter`、`escalate`。动作不得包含代码、未登记块索引、未登记 adapter、隐式循环或自由路径。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "ocerina://rfc/0004/assist-response-v1",
  "type": "object",
  "required": ["kind", "request_id", "decision_id", "actions", "expires_at"],
  "properties": {
    "kind": {"const": "assist.response"},
    "request_id": {"type": "string"},
    "decision_id": {"type": "string"},
    "actions": {"type": "array", "minItems": 1, "maxItems": 8, "items": {"type": "object", "required": ["op"], "properties": {"op": {"enum": ["drop_blocks", "condense_facts", "rollback_to", "retry_with_pivot", "mount_adapter", "escalate"]}, "block_indices": {"type": "array", "items": {"type": "integer", "minimum": 0}}, "snapshot_id": {"type": "string"}, "pivot": {"type": "string", "maxLength": 1000}, "adapter_id": {"type": "string"}, "reason": {"type": "string", "maxLength": 1000}}, "additionalProperties": false}},
    "expires_at": {"type": "string", "format": "date-time"}
  },
  "additionalProperties": false
}
```

### 5.3 确定性执行与失败安全

Ocerina 依次执行 schema、`decision_id`/`checkpoint_id`、worldline hash、块索引、快照存在性、adapter 哈希/用途和预算校验，然后在新分支执行。编辑类动作在提交前必须创建快照并保留尸体分支，校验通过后自动提交，不等待人类实时审批。

- `mount_adapter` 缺失或热切失败：回到 Checkpoint 0，排除 `lora_assist`，重选 `guarded` 或 `minimal`。
- 编辑动作失败：不提交部分结果，保留尸体分支，回到 Checkpoint 0 并排除当前模式。
- `retry_with_pivot` 每个决策点最多一次。再次失败回滚并排除当前模式。
- 预算不足或模式穷尽：停止重试并 `escalate`，携带最近快照、失败原因、receipt 链头和可复现命令。
- LoRA 动作窗口结束或失败后立即卸载 adapter，把控制权交还基座或进入下一次模式选择。

## 6. Receipt 最小字段

所有模式选择、失败、排除、回滚、动作和降级至少记录：`receipt_id`、`session_id`、`task_id`、`event`、`timestamp`、`policy_version`、`decision_id`、`checkpoint_id`、`mode`、`excluded_modes`、`worldline_before`、`worldline_after`、`action`、`adapter_sha256`（若有）、`result`、`failure_code`（若有）、`prev_receipt_hash` 和 `receipt_hash`。尸体分支的内容只读保存，直到任务生命周期结束或按宿主保留策略归档。

## 7. 防膨胀红线与主仓分层

### 7.1 Non-Goals

- 不替前沿模型编排工作流，不接管其推理、规划或长期上下文管理。
- 不把 LoRA 推理框架、训练代码或模型权重塞进 Ocerina 零依赖 CLI 主仓。
- 不静默改写没有 receipt 证据的上下文，不抹平失败世界线。
- 不把单模型、单次公开集或实验性 LoRA 数据写成通用性能承诺。
- 不依据模型名称建立黑名单，也不把 hint 当能力认证。
- 不要求宿主先知道模型智力档位，不把多窗口统计状态机作为首版核心路径。

### 7.2 分层

1. **Ocerina 主仓**只保留模式选择校验、Decision Node/快照接口、失败世界线、schema、receipt 和确定性安全门。
2. **宿主适配层**负责转发请求、执行权限、deadline、进程边界和输出上限。
3. **LoRA 运行时**是外置可选组件，负责 adapter 发现、挂载、卸载和动作提案，不能直接写 Ocerina 状态。
4. **实验仓/报告**保存具体模型和 LoRA 测量结果，不能改变本 RFC 的通用契约。

## 8. v2 定案说明

`drop_blocks` 与 `condense_facts` 在伴生快照和尸体分支已留存、校验通过后自动提交，不设置人类实时叫停或阻塞审批。无损回滚和可审计 receipt 是撤销边界。只有模式穷尽、预算触顶或无法安全回滚时才交还人类或上游强模型。
