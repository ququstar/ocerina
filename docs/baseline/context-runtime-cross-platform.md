# Aperture Context Runtime · 跨平台适配架构

状态：架构设计 v0.3 草案
日期：2026-12-27

## 结论先行

Aperture Context Runtime（视域）不应按厂商分别复制一套记忆系统，也不应把某一家 Agent SDK 当作内核。正确的边界是：

1. **视域内核只处理规范化事件、证据、权限、上下文帧和回放。**
2. **适配层把不同厂商和不同 Agent 实现翻译成同一套协议。**
3. **模型适配器只负责表达和接收，不拥有事实、权限或长期记忆。**
4. **任何能力缺失都走显式降级，并写入事件日志，不允许静默假装支持。**

所以“新的系统”仍然叫 **Aperture Context Runtime / 视域**。跨平台部分叫 **Aperture Adapter Layer / 视域适配层**，它是同一个系统的边界层，不是另一个竞争性的记忆产品。

## 为什么不能从厂商 API 反推架构

不同平台会把相似概念放在不同位置：

- 有的只给消息列表和工具调用。
- 有的提供线程、服务端上下文或托管记忆。
- 有的提供 Agent 生命周期和中间件钩子。
- 有的只提供本地推理接口，需要宿主自己重建完整上下文。
- 多智能体框架还会把 handoff、共享状态和子任务包装成自己的对象。

这些接口的名字不同，生命周期也不同。若把 `thread`、`memory`、`context` 或 `tool result` 直接当成视域的真源，迁移厂商时就会丢掉来源、范围、撤销和回放能力。

视域应当把厂商能力视为**可选传输能力**，把自己的事件和帧视为**规范化真源**。

## 总体分层

```text
                 人类审计面板 / 业务宿主
                             │
                   Host Adapter（宿主适配）
                             │ 规范化事件
                             ▼
 ┌─────────────────────────────────────────────────────────┐
 │ Aperture Core · 视域内核                                │
 │ evidence / scope / lifecycle / proposal / hard gate     │
 │ committed frame / receipt / replay / rollback           │
 └─────────────────────────────────────────────────────────┘
                │                         ▲
       frame render plan              observable receipt
                ▼                         │
 ┌─────────────────────────────────────────────────────────┐
 │ Agent Adapter Layer · 视域适配层                         │
 │ capability negotiation / rendering / parsing / mapping  │
 └─────────────────────────────────────────────────────────┘
                │
       ┌────────┼─────────┬──────────┬─────────────┐
       ▼        ▼         ▼          ▼             ▼
   消息型 API  工具型 API  Hook/中间件  本地推理   多 Agent 框架
```

适配层有两个方向：

- **向内**把用户消息、工具结果、流式事件、Agent handoff、宿主状态规范化为 `ApertureEvent`。
- **向外**把已经通过硬门的 `CommittedFrame` 渲染为目标 Agent 能理解的输入，并把输出解析成可观察的回执。

适配层不能修改内核的事实和权限结果。它只能报告“目标平台无法表达这个结果”或“此能力被降级”。

## 三个规范化合同

### 1. ApertureEvent

所有平台事件先转成统一外壳，内部不以自然语言作为唯一格式。

```json
{
  "event_id": "evt_...",
  "protocol_version": "0.3",
  "event_type": "user.message.sent | tool.result.available | model.output | agent.handoff",
  "actor": {
    "agent_id": "agent-a",
    "provider": "provider-name",
    "model": "model-name",
    "incarnation_id": "session-or-process-id"
  },
  "scope": {
    "owner": "owner-id",
    "project": "project-id",
    "session": "session-id",
    "task": "task-id",
    "privacy": "private | shared | public"
  },
  "source": {
    "kind": "user | tool | model | file | external-service",
    "locator": "opaque-source-ref",
    "trust": "observed | reported | inferred"
  },
  "observed_at": "2026-12-27T00:00:00Z",
  "payload": {},
  "adapter": {
    "adapter_id": "adapter-name",
    "adapter_version": "0.3.0"
  }
}
```

`source.trust` 特别重要。模型说“我记得”只能是 `reported` 或 `inferred`，不能因为它来自高价模型就自动变成 `observed`。

### 2. AdapterManifest

每个适配器启动时声明实际能力和边界。声明必须可记录、可回放，不能只藏在代码分支里。

```json
{
  "adapter_id": "vendor-messages",
  "protocol_versions": ["0.3"],
  "transport": "messages | responses | tools | hook | local-http | sidecar",
  "capabilities": {
    "pre_turn_injection": true,
    "post_turn_receipt": true,
    "tool_call": true,
    "streaming": true,
    "structured_output": true,
    "multimodal": false,
    "context_replacement": false,
    "server_thread": true,
    "cancellation": true,
    "token_usage": true
  },
  "limits": {
    "context_tokens": 0,
    "tool_count": 0,
    "message_roles": []
  },
  "downgrade_policy": "fail_closed | focus_only | pointer_tool"
}
```

厂商说“支持 memory”不等于 `context_replacement`、撤销和回放都支持。能力必须拆成原子项。

### 3. FrameRenderPlan

内核只提交一个语义上的 `CommittedFrame`。适配层再生成目标平台的渲染计划，保留每个 packet 的稳定 ID 和 source refs。

```json
{
  "frame_id": "frame_42",
  "frame_version": 3,
  "mode": "focus_with_halo",
  "deliver": [
    {
      "packet_id": "p_focus",
      "representation": "raw",
      "slot": "focus",
      "source_refs": ["src_1"]
    }
  ],
  "deferred": [
    {
      "packet_id": "p_bg",
      "representation": "pointer",
      "retrieval_tool": "aperture.retrieve"
    }
  ],
  "renderer_profile": "messages-v1",
  "degraded_from": null
}
```

`degraded_from` 不能省略。比如请求了 `focus_with_halo`，目标平台无法安全表达伴随层，最终采用 `focus_only`，这应成为一条可查询事件。

## 适配器不是一个，而是四类

### A. Ingress Adapter

把外部输入转成 `ApertureEvent`，例如：

- 用户已发送的消息
- 工具明确返回的结果
- 模型输出和工具调用
- Agent handoff
- 宿主的会话创建、取消和回退

灰色预填、未发送草稿、另一个会话的内容，不能由适配器伪装成用户消息。输入适配器还要保留原始事件引用，便于回放。

### B. Context Renderer

把 `CommittedFrame` 渲染为目标平台的上下文载荷。它要处理消息角色、工具结果格式、结构化输出、图像/音频附件、上下文上限和流式开始前的提交时机。

渲染器不能把未经确认的候选放到 system/developer 权限层。平台没有独立的低权限 context 通道时，应使用明确的只读边界和来源标记，而不是偷偷提高消息权限。

### C. Output Parser

把模型输出解析成：

- 可观察的文本输出
- 明确的 source citation
- 工具调用请求
- Agent 的上下文请求
- 拒绝、冲突和要求原文的信号

解析器不推断模型“内部注意到了什么”。它只能记录送达、回指、拒绝和配对回放提出的因果候选。

### D. Host Adapter

把桌面应用、命令行、聊天窗口、IDE、工作流编排器或测试回放器接到同一事件合同上。宿主负责窗口、麦克风、网络、文件权限和外部副作用，视域不接管这些能力。

## 四种主要接入模式

### 1. 消息重建模式

适合只提供消息列表的 API。每次回合由宿主重建消息序列，视域只加入已经提交的 frame。优点是普遍可用，缺点是上下文成本和消息角色表达受限。

安全降级：只允许 `focus_only` 或短 `pointer`，不把 halo 假装成模型会忽略的低权重区块。

### 2. 工具取回模式

适合支持工具调用但没有可靠的上下文钩子的 Agent。视域在提交帧中放极少量焦点内容，背景只注册为 `aperture.retrieve` 等受权限控制的只读工具。模型主动请求时才送达原文，并追加新的 delivery 事件。

这是研究、长文档和冲突核验的首选模式。工具返回仍要经过 scope、lifecycle 和 secrets 硬门。

### 3. Hook / Middleware 模式

适合有 pre-turn、post-turn、compaction 或 handoff 生命周期的 Agent 框架。适配器在这些边界接入，而不修改 Agent 内部的记忆对象。每次 hook 都写入 `ApertureEvent`，不能只依赖内存回调。

### 4. Sidecar / Replay 模式

适合本地推理、桌面应用或无法提供钩子的黑盒平台。视域作为旁车，读取输入输出并在下一回合重放提交帧。它不能声称自己拦截了模型内部状态，只能说“本回合向宿主提供了这份载荷”。

## 能力协商与降级

调度流程固定为：

```text
1. 读取 AdapterManifest
2. 读取 Agent 当前请求和任务风险
3. 求能力交集
4. 生成 FrameRenderPlan
5. 通过视域硬门重新验证
6. 送达或拒绝
7. 记录降级、送达、回指和错误
```

推荐的降级序列不是“尽量多塞内容”，而是：

```text
要求 focus_with_halo
  ├─ 有安全的多层载荷 → focus + halo
  ├─ 只有消息注入 → focus_only + pointer 或受限摘要
  ├─ 只有工具 → focus_only + on-demand retrieve
  └─ 连工具都没有 → focus_only 的只读侧载
       若连焦点也无法安全表达 → fail_closed
```

任何降级都必须产生 `capability.degraded` 事件。没有能力时宁可少送达，也不能把未验证的内容混入高权限层。

## 多智能体适配

视域不把四个成员或不同厂商 Agent 变成一个共享大脑。每个 Agent 保留独立的：

- `agent_id` 和 incarnation
- 私有 scope
- 工具权限
- 私有记忆
- 输出和回执

跨 Agent 只通过显式 `agent.handoff` 或共享公共 Packet 发生。一次 handoff 应包含：

```text
来源 Agent
目标 Agent
任务范围
交付物或请求
允许共享的 Packet
有效期
是否允许目标再分发
```

编排器只能负责传递和记录，不能把某个 Agent 的推断升级成全员事实。若目标平台原生提供共享线程或共享 memory，适配器应把它视为外部数据源，并重新标注 scope、trust 和 expiry。

## 对不同 Agent 实现模式的统一映射

| Agent 形态 | 视域接入点 | 默认模式 | 主要风险 |
| --- | --- | --- | --- |
| 单轮聊天 / Chat API | 回合前重建消息 | `focus_only` | 角色权限和上下文上限 |
| 工具型 Agent | 工具注册与工具结果 | `focus + pointer` | 工具返回被误当成事实 |
| 规划器-执行器 | planner/executor handoff | 每个角色独立 frame | 计划污染执行状态 |
| 多 Agent 群 | 显式 handoff | 私有 frame + 公共投影 | 共享线程越权 |
| 本地模型 | sidecar 或本地 HTTP | `focus_only` | 缺少可靠 hook 和 token 统计 |
| 桌面陪伴 / 语音 Agent | pre/post-turn + 流式 | 当前焦点 + 短期背景 | 过度熟悉、打断和关系升级 |
| 开发 IDE Agent | 文件/工具事件 + 回放 | `focus_with_halo` 经确认开启 | 项目 scope 和旧决定复活 |

这张表是默认起点，不是写死的角色等级。每个任务开始时仍然根据能力和风险协商。

## 厂商自带记忆如何处理

厂商线程、服务端 memory、摘要缓存和向量检索都可以作为 `external-service` 证据源，但不能直接成为视域真源。适配器必须：

1. 保存外部引用和读取时间。
2. 标注它是 observed、reported 还是 inferred。
3. 经过 scope 和 lifecycle 检查后才能生成 packet。
4. 不能用厂商的删除或摘要接口替代视域的可回放撤销。
5. 平台切换时可以重放同一份 canonical event，而不依赖原厂 thread 仍然存在。

这样迁移模型不会把 Agent 的人格和主人的长期记录绑死在某一家 API 上。

## 版本与兼容策略

跨平台系统最容易死在“每家都能跑一点，出了问题却无法重现”。因此至少要同时版本化：

- `protocol_version`：事件和帧的语义合同。
- `frame_schema_version`：提案帧和提交帧结构。
- `adapter_version`：某个平台的转换器。
- `renderer_profile`：消息、工具、hook 或 sidecar 的渲染规则。
- `model_identity`：厂商、模型、版本或本地权重标识。

每次送达事件都带上这五项。适配器升级不能覆盖旧日志，只能用新版本重放并比较语义差异。

最低限度的兼容测试包括：

- 同一 canonical frame 在各适配器上都没有丢失 packet_id 和 source_refs。
- blocked、revoked、expired、scope mismatch 在每个平台都不会出现在可消费载荷。
- tool、stream、cancel、retry 和上下文超限都能回放。
- 能力降级被记录，并且不会悄悄改变权限等级。
- 同一任务在不同模型上的差异只作为输出差异，不被伪装成运行时因果。

## 人类面板需要展示什么

面板不应做成“厂商设置中心”，而应展示跨平台事实：

- 当前宿主和适配器 manifest
- 请求的模式与实际降级后的模式
- proposal frame 与 committed frame 的差异
- 每个 packet 的来源、scope、有效期和表示分辨率
- 被硬门拒绝的候选及理由
- provider 线程/工具/事件的外部引用
- 可回放版本、适配器版本和模型身份
- 失败、降级和撤销入口

面板第一版保持只读。确认和回退仍走显式命令，防止审计视图中的点击直接变成外部副作用。

## 实施顺序

### v0.3.0：先做协议和回放

- 定义 `ApertureEvent`、`AdapterManifest`、`FrameRenderPlan` 的 JSON Schema。
- 增加 loopback adapter，不接任何厂商，只验证规范化事件和回放。
- 为消息重建、工具取回和 sidecar 写三组 golden fixtures。
- 把能力降级和渲染失败写进事件日志。

### v0.3.1：接两个差异足够大的宿主

先接一个消息型 API 和一个本地/工具型宿主。目标不是覆盖所有厂商，而是验证同一帧能否被不同传输表达，并且硬门行为一致。先不接 Ocerina。

### v0.3.2：接多 Agent handoff

把 agent 身份、scope、共享公共 Packet 和 handoff 生命周期加入回放。验证目标 Agent 不能通过共享线程自动得到源 Agent 的私有内容。

### v0.4：真实低风险试跑

开发场景先做人工确认和影子模式。研究场景默认指针按需取回。陪伴场景只接当前会话与低风险语气偏好，禁止自动升级关系判断。每个平台保留同一套撤销和导出路径。

## 最终判断

跨平台适配不是把“OpenAI、Anthropic、Google、本地模型”各写一份 prompt。它是一个**能力协商问题**：

- 语义选择可以由大模型提出。
- 事实、scope、生命周期和权限由视域硬门执行。
- 传输形式由适配器根据能力渲染。
- 不支持的能力必须可见地降级或拒绝。
- 任何平台都不能成为长期记忆和回放的唯一真源。

这样系统才能适配不同厂商，也才能适配我们自己的 Orca、多 Agent 群、桌面宿主和未来的 Ocerina，而不会把核心设计重新绑在某一个 API 上。
## Orca 参考与双层扩展

Orca 的调度拆解、通用层/定制层边界以及 tool、hook、skill、adapter 的执行合同见 `context-runtime-orca-reference.md`。该文把本文件的跨平台适配继续细化为可执行组件协议。
## Harness-neutral Bootstrap

视域不依赖 Orca、固定编排器 或其他固定编排器。环境发现、无副作用能力探测、基础适配方案生成和漂移检测见 `context-runtime-harness-neutral-bootstrap.md`。该引导层属于通用层，Orca 只作为一种可选 harness adapter。
## 独立分发与权限边界

视域的 standalone、sidecar、embedded、Agent-assisted bootstrap、统一安装包、源码级卸载和可选权限代理见 `context-runtime-distribution-and-privilege.md`。这些能力让 Orca 保持可选 HostBridge，而不是运行前置依赖。
