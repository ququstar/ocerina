# Context Runtime Protocol v0

这是面向 Decoder 的离线影子运行时最小协议。它不是数据库表的全集，也不承诺读懂模型的内部注意力。它只规定可观察事件、可撤销装配和证据边界。

## 1. 四种边界对象

### Evidence

原始事实在运行时之外保存。Evidence 只追加，不静默覆盖。

```json
{
  "evidence_id": "ev_123",
  "source_uri": "<workspace>/spec.md",
  "span": {"start": 180, "end": 244},
  "captured_at": "2026-12-27T03:00:00+08:00",
  "content_hash": "sha256:...",
  "scope": "project-x",
  "valid_from": "2026-09-14",
  "valid_until": null
}
```

### Packet

Packet 是一次候选上下文载荷。它不能替代原始 Evidence。

```json
{
  "packet_id": "pkt_456",
  "evidence_refs": ["ev_123"],
  "payload": "当前版本阈值为 8",
  "target_slot": "evidence",
  "reason": "phase=verification",
  "expires_at": "2026-12-27T04:00:00+08:00",
  "status": "candidate"
}
```

`payload` 是可注入文本，不是事实源。任何事实句都必须能沿 `evidence_refs` 回到原文 span。

### SchedulerState

SchedulerState 记录阶段、预算、候选排序、排除原因、算法版本和冲突标记。它不能进入事实槽位，也不能自动升级成长期记忆。

### Receipt

Receipt 只记录可观察事件。

```json
{
  "receipt_id": "rcpt_789",
  "packet_id": "pkt_456",
  "events": [
    {"type": "delivered", "turn": 12},
    {"type": "source_cited", "source_ref": "ev_123", "turn": 12},
    {"type": "rejected", "reason": "expired", "turn": 13}
  ],
  "decision_changed": "unknown"
}
```

`source_cited` 表示输出回指原始 Evidence span。另设 `packet_cited` 表示输出采用 Packet ID 或摘要。二者不能合并成一个 `cited` 字段。`decision_changed` 允许 `unknown`、`candidate`、`confirmed`。工作者只能写 `unknown`。`candidate` 由配对回放产生，`confirmed` 需要人工或任务测试确认，不能由单次模型自报。

## 2. 事件顺序

最小事件类型是：

```text
evidence.append
packet.proposed
packet.accepted
packet.revoked
packet.delivered
packet.delivery_blocked
packet.source_cited
packet.packet_cited
packet.cited_without_delivery
packet.revoked_but_cited
packet.rejected
transition.requested
transition.accepted
transition.reverted
run.completed
```

所有事件 append-only。撤销通过新事件表达，不删除旧事件。每个事件带 `run_id`、`actor`、`algorithm_version`、`created_at` 和 `source_refs`。调度器只能追加自己的决策事件，不能伪造 Agent 的消费事件。

## 3. 四槽位与装配顺序

第一版只保留四个稳定槽位：

1. `anchor` 放硬约束、权限和任务完成条件。
2. `state` 放当前目标、已完成项和未决问题。
3. `evidence` 放可核验的原文片段。
4. `tail` 放最近行动结果和工具错误。

装配顺序固定为 `anchor → state → evidence → tail`。每次 Transition 最多改变一个槽位，除非有明确的冲突事件。这样可以把一次大改拆成可回放的小变更，也便于定位是哪个阶段引入了错误。

## 4. 调度循环

```text
读取事件
  → 生成候选 Evidence
  → 按 scope/expiry/privacy 过滤
  → 生成 Packet
  → 估计阶段与预算
  → 写入 packet.proposed
  → 影子模式只记录，不注入
  → 可确认模式等待 Agent/主人接受或拒绝
  → 写入 delivered/rejected
  → 读取输出中的 source span 回指，写入 cited
  → 将未决因果写成 unknown 或 candidate
```

算法可以做分段、去重、实体匹配、时效过滤、排序和预算分配。算法不能决定事实真假、关系归属、身份变更、私有内容共享或长期记忆升级。

## 5. 失败路径

- Evidence 找不到原文：Packet 只能标为 `unverifiable`，不得注入事实句。
- Packet 过期：写 `packet.rejected(expired)`，不静默删除。
- 未获明确接受：写 `packet.delivery_blocked(explicit-acceptance-required)`，不得写 `delivered`。
- 已撤销 Packet：写 `packet.delivery_blocked(packet-revoked)`，不得再次送达。
- 同一接受事件后的重复送达：写 `packet.delivery_blocked(duplicate-delivery-requires-new-acceptance)`，如需再次送达必须产生新的明确接受事件。
- 未送达却出现 Packet 回指：写 `packet.cited_without_delivery`。
- 撤销后仍出现 Packet 回指：写 `packet.revoked_but_cited`，并阻断后续使用。
- 拒绝后输出仍包含被拒绝 Packet 的关键值：写 `rejected_but_leaked`，不能只记普通 `rejected`。
- Agent 要求原文：暂停当前 Transition，先交付 Evidence span。
- 新旧证据冲突：两个 Evidence 都保留，写冲突事件，禁止自动择一。
- 上下文预算不足：按槽位预算缩减候选，不能把排除理由丢掉。
- 调度器崩溃：从 append-only 事件重放 SchedulerState，不从模型输出猜状态。
- 工作者超时：记录 `run.failed(timeout)`，不可把人工补做算进处理组收益。

## 6. 最小实现边界

第一版只需要 SQLite WAL + FTS5、JSONL 事件日志、一个影子调度器和一个可视化回放页。影子调度器不修改工作者上下文，只输出候选 Packet、来源、有效期、排除原因和预算估计。等离线回放在三类任务中稳定后，再允许低风险的人工确认注入。

暂缓向量数据库、知识图谱、自动长期升级、隐式用户画像、KV Cache 优化和陪伴场景自动注入。它们都可能有价值，但会让收益无法归因，也会扩大协调层的权力边界。
