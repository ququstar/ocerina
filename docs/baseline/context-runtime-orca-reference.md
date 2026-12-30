# Aperture Context Runtime · Orca 调度参考与通用/定制双层架构

状态：架构设计 v0.3
日期：2026-12-27

## 先说观察

我读取了本机 Orca 的调度规范、命令帮助、Agent 注册表、工作列表、编排参考和自动化列表。这里记录的是 2026-12-27 的实现观察，不把它当成永远不变的内部协议。

Orca 的调度能力来自几层机制的组合：

1. **发现层**：bot/agent 注册表提供身份、底座、专长、会话和可达性。
2. **规划层**：Run 提供一次编排的命名空间和收件箱，Task 表示任务节点，依赖关系组成 DAG。
3. **执行层**：Worker Dispatch 把任务交给指定 Agent 和工作区，工作区是文件和工具权限的隔离边界。
4. **协作层**：send、reply、ask、check 传递消息。需要回答的消息会唤醒目标，普通 status 不承担唤醒职责。
5. **决策层**：Gate 暂停任务，等待明确的主人或协调者决定。
6. **时间层**：Automation 由时间或事件触发，选择 bot、会话、结果去向和错过运行策略。
7. **观测层**：worker、task、run、item 和 automation history 记录状态，便于继续、回放和判断是否重试。

这说明 Orca 的关键不是“调度器比模型聪明”，而是把**计划、执行、沟通、权限和时间**分开，使每个状态变化都有可观察的载体。

## Orca 的调度骨架

```text
Bot Registry
  ├─ identity / provider / specialty / chats
  └─ reachable agents
          │
          ▼
Run（一次编排的命名空间和收件箱）
          │
          ▼
Task DAG（目标、依赖、就绪状态）
          │
          ▼
Dispatch（选择 Agent、工作区、模型、超时）
          │
          ▼
Worker（真正执行工具和代码）
          │
   ┌──────┼─────────┬───────────┐
   ▼      ▼         ▼           ▼
 send   ask      gate       automation
   │      │         │           │
   └──────┴─────────┴───────────┘
          │
          ▼
 status / receipt / item / replay
```

Run 不负责替任务做决策，Task 不等于 Agent，Worker 也不等于永久角色。它们是执行期间的对象。这个设计很适合视域，因为它把“谁来做”“现在能不能做”“做完留下什么证据”分开了。

## 抽取到视域的通用调度原语

### 1. Discovery

系统先发现可用 Agent、宿主和组件，再判断能否执行任务。发现结果需要包含：

- 稳定身份和一次运行的 incarnation
- 模型/底座和可用工具
- 专长标签和能力清单
- 可读写的 scope
- 当前忙闲和可达性
- 版本与适配器

Discovery 只说明“可能能做”，不能直接授权它读取私有数据或改变外部状态。

### 2. Plan

用结构化任务图表示目标、依赖、预算、超时和完成条件。自然语言可以作为给模型看的说明，但内核至少要保存：

```json
{
  "task_id": "task_...",
  "goal": "...",
  "deps": ["task_a"],
  "scope": "project-or-session",
  "acceptance": ["test passes", "artifact exists"],
  "budget": {"tokens": 0, "time_ms": 0, "tools": 0},
  "retry_policy": "none | transient | bounded",
  "state": "planned | ready | running | blocked | done | failed"
}
```

模型可以提出任务分解，内核只接受通过格式、scope、预算和依赖校验的计划。

### 3. Placement

把任务绑定到 Agent、宿主和隔离环境。这里要区分：

- **Agent identity** 是谁执行。
- **incarnation** 是哪个会话或进程执行。
- **workspace** 是它能碰到哪些文件和工具。
- **adapter** 是通过哪种厂商或本地接口传输。

同一个 Agent 可以有多个 incarnation。不同 incarnation 不能因为名字相同就共享隐藏状态。

### 4. Execution

Worker 只接收规范化的任务和已经提交的上下文帧，输出工具结果、产物、失败和回执。Worker 不应被迫把自己的内部推理交给调度器，调度器只读取可观察事件。

### 5. Coordination

消息分三类：

- `status` 用于记录进度，不承诺唤醒。
- `question` 需要目标回答，并形成明确的等待关系。
- `handoff/dispatch` 交给对方执行一个动作。

这是一个重要设计。消息的语义应包含“是否需要响应”“响应去哪儿”“超时后怎样处理”，不能只存一段文本。

### 6. Gate

Gate 把决策等待变成一等对象，而不是让模型在自然语言里假装“稍后确认”。Gate 应保存：

- 阻塞的 task
- 问题和选项
- 谁可以决策
- 决策有效期
- 选择后的继续路径
- 被拒绝时的回滚路径

### 7. Automation

Automation 是事件或时间触发器，不是普通 worker 的无限循环。一个自动化至少要声明：

- trigger
- target bot / agent
- runs-in
- results-to
- workspace
- missed-run policy
- timeout and budget

这样“提醒”“定期汇总”“CI 事件触发”都能走统一事件流，而不是各自写一套轮询脚本。

## 视域的通用层与定制层

你提出的拆分是对的，但要把两层的权力边界说清楚。

### 通用层 Common Plane

通用层不依赖具体厂商、角色或产品，提供可执行的最小协议和内核能力：

- `ApertureEvent` 事件合同
- `ContextFrame`、`proposal_frame`、`committed_frame`
- scope、privacy、trust、lifecycle、expiry
- capability discovery 和 negotiation
- Task、dependency、budget、timeout、gate
- tool、hook、skill 的注册与调用合同
- receipt、audit、replay、rollback
- sandbox、idempotency、retry 和失败分类
- 组件版本、协议版本、适配器版本
- 只读审计面板和导出格式

通用层可以拒绝一个请求，可以阻止越权，可以要求回滚。它不负责替 Agent 选择哪条证据最有意义，也不负责写某个厂商的 prompt。

### 定制层 Custom Plane

定制层提供某个厂商、Agent、宿主或业务场景的实现：

- 厂商 API 和本地推理连接器
- 消息、工具、Hook、流式输出的具体渲染器
- Agent 的 persona、工作偏好和任务策略
- 领域 skill 的内容和可执行逻辑
- 项目专用工具和文件权限
- 陪伴、开发、研究等场景的风险 profile
- 桌面界面、声音、图像和交互设备

定制层可以加更严格的限制，不能绕过通用层的 hard gate。它提交的是“我希望这样执行”，内核决定“是否允许以这个 scope 和生命周期执行”。

## Tool、Hook、Skill 的统一组件合同

它们都属于可执行部件，但功能不同，不能混成一个万能插件。

### Tool

Tool 是一次明确调用。它必须声明输入输出 schema、side effect、权限、超时和幂等性。

```json
{
  "kind": "tool",
  "id": "aperture.retrieve",
  "version": "0.3.0",
  "input_schema": {},
  "output_schema": {},
  "reads": ["scope:project"],
  "writes": [],
  "side_effect": "none | local | external",
  "timeout_ms": 30000,
  "idempotent": true
}
```

Tool 返回的不只是文本，还应返回 source refs、evidence time、delivery time、错误类别和可否重试。

### Hook

Hook 是事件订阅或生命周期边界。它不能偷偷改变任务目标，应该返回候选事件或候选 frame。

```json
{
  "kind": "hook",
  "id": "aperture.pre_turn",
  "version": "0.3.0",
  "triggers": ["user.message.sent", "tool.result.available"],
  "reads": ["scope:session"],
  "outputs": ["frame.proposal"],
  "mutates": "none | candidate-only"
}
```

Hook 失败要有明确策略。它可以降级、跳过或 fail closed，不能因为异常就把旧记忆重新注入。

### Skill

Skill 不应只是 prompt 文件。它是可安装、可启停、可回滚的能力包，至少包括：

- skill manifest
- 需要的 tool 和 hook
- 可读的说明和模型提示片段
- 默认 scope 与风险等级
- 版本兼容范围
- 自测和 golden fixtures
- 禁止的副作用
- 卸载和回滚说明

Skill 仍然是定制层的东西，但它只能通过通用合同注册和运行。这样同一个 skill 可以在不同厂商上换 renderer，而不需要重写内核。

### Adapter

Adapter 是平台边界的实现。它把厂商消息、工具、线程、流式事件和 Agent handoff 翻译成通用合同。Adapter 不拥有长期记忆，也不改变 packet 的来源和 scope。

## 统一的组件调用流程

```text
组件 manifest
  ↓
能力与权限检查
  ↓
生成 ComponentInvocation
  ↓
执行 tool / hook / skill
  ↓
规范化 ComponentReceipt
  ↓
写入 ApertureEvent
  ↓
由内核决定是否进入 proposal / committed frame
```

`ComponentReceipt` 至少要有：

```json
{
  "call_id": "call_...",
  "component": "tool-or-hook-id",
  "status": "succeeded | rejected | failed | timed_out",
  "outputs": [],
  "evidence_refs": [],
  "side_effects": [],
  "retryable": false,
  "adapter_version": "0.3.0"
}
```

这让可执行部件和上下文运行时分开。工具可以失败，Hook 可以被拒绝，Skill 可以回滚，但证据和审计不会消失。

## 通用层如何管理自己

你之前问过“管理者如何受管理”。通用层不能靠另一个更高的 Agent 监督自己，应该接受机械性约束：

1. 组件只能访问 manifest 声明的 scope。
2. tool 的写操作必须带 side-effect 级别和明确授权。
3. hook 只能生成候选，不能直接提交模型上下文。
4. skill 安装、启用、升级和卸载都产生事件。
5. 所有重试带 idempotency key，防止重复副作用。
6. 所有调度决定都能从事件流重放。
7. 定制层不能降低通用层的 hard gate。
8. 模型的自然语言建议不能绕过结构化 gate。

大模型可以负责语义计划、候选排序和下一步请求。内核负责执行前的边界验证。两者不是上下级，而是不同类型的责任。

## 典型执行例子

### 开发任务

```text
用户消息
  → Host Adapter 规范化
  → 通用层创建 task 和 scope
  → 定制层选择项目 skill
  → skill 注册文件读取 tool 和测试 hook
  → 模型提出 proposal_frame
  → 内核检查 scope、lifecycle、预算
  → committed_frame 送给 Agent
  → worker 执行工具
  → receipt 和测试结果回流
```

### 研究任务

```text
用户请求
  → 定制层选择研究 profile
  → 通用层要求 source refs 和时效
  → 工具返回原文与摘要
  → 模型提出 focus + pointer
  → 内核阻止跨 scope 或过期摘要
  → Agent 按需调用 retrieve tool
  → 回放保存看过什么、引用什么、没引用什么
```

### 陪伴任务

```text
当前消息
  → 定制层选择低风险 companion profile
  → 通用层只开放当前会话与短期背景
  → 模型可以提出语气和称呼候选
  → 内核禁止关系推断自动升级为永久事实
  → 送达、撤销和修复仍然可回放
```

## Orca 给出的三条直接启发

### 启发一：把“调度”拆成状态对象

Run、Task、Dispatch、Worker、Gate、Automation 各自有生命周期。视域不应只保存一张 `current_context` 表，而应保存任务、帧、组件调用和决策门的独立事件。

### 启发二：把“唤醒”与“记录”分开

Orca 的 status 不一定唤醒，question 和 gate 才建立等待关系。视域也应区分：

- 仅记录
- 要求 Agent 继续
- 要求主人决策
- 触发自动化

否则任何日志都会变成隐性调度指令。

### 启发三：把“可执行”与“可管理”分开

Worker 可以执行工具，协调层可以分派任务，面板可以展示状态，但每一层都不应拥有所有权限。可执行部件应通过合同接入，不能把一个大 prompt 变成万能管理者。

## 实施顺序

1. **协议层**先定义 ComponentManifest、ComponentInvocation、ComponentReceipt 和 ScheduleSpec。
2. **回放层**加入 Run、Task、Dispatch、Gate、Automation 事件的最小模型。
3. **loopback** 先跑通 tool、hook、skill 三种通用件，不接厂商。
4. **两个定制适配器**分别模拟消息型 Agent 和工具/Hooks 型 Agent。
5. **多 Agent handoff**再验证 scope 与公共 Packet 投影。
6. **真实宿主**最后接入低风险开发任务。Ocerina 继续冻结，不参与这一轮验证。

## 最终架构判断

视域应该是一个**通用调度协议与上下文内核**，而不是一套绑死某厂商的 Agent 产品。

- 通用层规定能观察什么、能调用什么、能共享什么、怎样回滚。
- 定制层决定某个 Agent 怎样表达、某个场景怎样工作、某个平台怎样传输。
- tool、hook、skill 和 adapter 都是可执行部件，但都必须通过同一套 manifest、scope、receipt 和 lifecycle 合同。
- 大模型负责提出语义计划和候选，内核负责把它们变成可验证、可撤销的执行。

Orca 最值得借鉴的不是命令名字，而是这套分层方法。