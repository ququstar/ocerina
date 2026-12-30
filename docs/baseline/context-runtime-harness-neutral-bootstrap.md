# Aperture Context Runtime · Harness-neutral Bootstrap

状态：架构设计 v0.4 草案
日期：2026-12-27

## 设计修正

视域不能变成另一个 Orca，也不能依赖 固定编排器、某家 Agent SDK 或某个固定编排器。Orca 只是一个已经实现的 harness 参考，视域应当能够在没有 Orca 的情况下启动、发现当前环境中的 Agent，并生成一份保守的基础适配方案。

“接入一个模型”必须被准确理解为“接入一个模型端点或宿主边界”。裸模型权重本身没有消息、工具、生命周期或进程边界，视域无法凭空把它变成 Agent。最低要求是一个可观测的 `ModelEndpoint`：能够发送输入、接收输出，并且有一个稳定的会话或调用边界。其余能力由探测和降级补齐。

正式系统仍叫 **Aperture Context Runtime / 视域**。自发现和自适配部分叫 **Harness-neutral Bootstrap / 无编排器引导层**。它属于视域的通用层，不是另一个管理平台。

## 核心目标

启动后，视域要能完成以下闭环：

```text
发现环境
  ↓
识别 Agent、模型端点和 harness
  ↓
读取静态能力声明
  ↓
执行无副作用能力探测
  ↓
生成基础适配方案
  ↓
通过硬门检查
  ↓
只启用最小安全组件
  ↓
记录环境快照、方案和降级项
```

它生成的是“当前环境下能安全使用的最小方案”，不是一套永远正确的全能配置。环境、模型、权限和宿主改变时，重新生成新版本，不覆盖旧方案。

## 视域自己的边界

```text
┌──────────────────────────────────────────────────────────────┐
│ Aperture Core · 通用协议内核                                 │
│ event / scope / lifecycle / frame / receipt / replay          │
└──────────────────────────────────────────────────────────────┘
                 ▲                     │
                 │ canonical contract │ committed render plan
                 │                     ▼
┌──────────────────────────────────────────────────────────────┐
│ Harness-neutral Bootstrap · 无编排器引导层                    │
│ discovery / probe / capability graph / plan synthesis         │
└──────────────────────────────────────────────────────────────┘
                 ▲                     │
                 │ observations        │ adapters/components
                 │                     ▼
┌──────────────────────────────────────────────────────────────┐
│ Environment                                                    │
│ model endpoint / harness / tools / hooks / skills / processes  │
└──────────────────────────────────────────────────────────────┘
```

引导层可以发现和提出方案，不能绕过内核直接获得模型上下文提交权，也不能自行安装带副作用的工具。

## 环境发现

### 发现来源的优先级

视域按由明确到模糊的顺序发现环境：

1. **显式注册**，用户或宿主提供 `aperture.manifest.json`、端点地址和权限范围。
2. **标准握手**，端点响应 `aperture.capabilities` 或兼容的能力描述。
3. **已知宿主桥**，例如本地消息循环、工具协议、Hook 注册表或 sidecar 管道。
4. **受限进程和端口观察**，只查看允许的本机进程、监听端口和公开元数据。
5. **安全行为探测**，用无副作用请求验证能力。

视域不扫描任意私密目录，不读取密钥、cookie、token 或完整会话历史来“猜”环境。没有明确授权的来源只产生低可信度候选。

### 发现对象

发现结果至少包括：

```json
{
  "environment_id": "env_...",
  "observed_at": "2026-12-27T00:00:00Z",
  "agents": [
    {
      "agent_id": "agent_...",
      "incarnation_id": "session-or-process-...",
      "endpoint": "opaque-ref",
      "provider": "unknown | named-provider",
      "model": "unknown | model-id",
      "harness": "unknown | named-harness",
      "transport": "messages | tools | hook | stdio | local-http | sidecar",
      "scope": ["session"],
      "evidence_refs": ["probe_..."]
    }
  ],
  "tools": [],
  "hooks": [],
  "skills": []
}
```

`unknown` 是合法状态。自适配不能用猜测填满空白字段。

## 能力探测

静态声明不足以证明模型真的能完成某个协议。视域需要把探测拆成低风险的能力事实。

### 探测分级

#### L0 静态探测

只读取 manifest、命令帮助、端点元数据和已声明的 schema，不向模型发送内容。

#### L1 握手探测

发送无副作用的固定请求，确认端点能否返回结构化的能力响应。这个请求不能包含主人私密内容，也不能要求模型改变文件或外部服务。

#### L2 行为探测

在隔离会话中验证最小行为：

- 普通文本输入是否能稳定返回
- JSON 或等价结构化输出是否可解析
- 只读工具调用是否能往返
- context marker 是否能被明确回指
- 流式开始前是否还有提交机会
- 取消、超时和重试是否可观察

行为探测的结果是证据，不是永久能力。每次换模型、换 harness 或检测到版本变化，都应重新探测。

### 探测不得做的事

- 不调用带外部副作用的工具。
- 不让模型读取主人私有记忆来证明它“认识主人”。
- 不把模型顺口说出的能力当成已验证能力。
- 不读取隐藏推理或要求模型证明内部注意力。
- 不在探测阶段自动安装、启用或升级 skill。

## 能力图而不是厂商标签

视域不把“OpenAI、Anthropic、Google、本地模型”作为主要分支。它维护一张能力图，每个能力带证据、时间和可信度：

```json
{
  "capability": "structured_output",
  "value": true,
  "evidence": "probe_12",
  "observed_at": "2026-12-27T00:00:00Z",
  "confidence": "verified",
  "expires": "session | model-version | time"
}
```

建议的原子能力包括：

- `message_roundtrip`
- `structured_output`
- `tool_call`
- `tool_result`
- `pre_turn_injection`
- `post_turn_observation`
- `hook_registration`
- `streaming`
- `cancellation`
- `token_usage`
- `multimodal_input`
- `context_replacement`
- `isolated_session`
- `handoff`
- `persistent_thread`

某平台“支持 Agent”只能作为搜索提示，不能代替这些原子能力。

## 基础适配方案

引导层根据能力图、任务风险、上下文预算和可用组件生成 `BaselineAdaptationPlan`。

```json
{
  "plan_id": "plan_...",
  "environment_id": "env_...",
  "agent_id": "agent_...",
  "adapter": {
    "transport": "messages | tool | hook | sidecar",
    "renderer_profile": "loopback-v1"
  },
  "delivery": {
    "default_mode": "focus_only",
    "background": "pointer_on_demand",
    "max_packets": 3,
    "max_tokens": 1200
  },
  "components": {
    "tools": ["aperture.retrieve"],
    "hooks": ["aperture.pre_turn", "aperture.post_turn"],
    "skills": []
  },
  "permissions": {
    "reads": ["session"],
    "writes": [],
    "external_side_effects": false
  },
  "degraded_features": [],
  "evidence_refs": [],
  "confidence": "verified | partial | guessed",
  "requires_confirmation": true
}
```

### 基础方案选择规则

```text
有可靠 pre-turn hook 和结构化输出
  → hook + committed frame + post-turn receipt

有工具调用但没有 hook
  → focus_only + aperture.retrieve tool

只有消息端点
  → sidecar 重建消息 + 只读 focus frame

只有文本生成，结构化输出不稳定
  → 严格分隔符 + 解析失败即 fail closed

连稳定输入输出边界都没有
  → 只保存环境候选，不启用自动注入
```

默认方案偏保守。模型越强不等于权限越多，厂商越知名也不等于撤销和回放已经存在。

## 组件如何被自动选中

自动选中不等于自动信任。每个 tool、hook、skill 都要经过：

```text
manifest 读取
  ↓
scope 与 side-effect 检查
  ↓
与 Agent capability 求交集
  ↓
生成候选 plan
  ↓
硬门删除不可安全组件
  ↓
需要确认的组件保留为 pending
  ↓
提交基础方案
```

自动引导阶段允许直接启用的组件只有：

- 无外部副作用
- 读取范围不超过当前 session 或显式 project
- 有稳定 schema
- 有 deterministic self-test
- 可在失败时回滚

写文件、发消息、付款、改外部服务和读取私密记忆的组件默认保持 pending，不能因为模型说“需要”就自动开启。

## 没有 Orca 或固定编排器时怎样工作

视域不要求存在统一的 固定编排器 层。它只要求最小的 `EndpointBridge`：

```text
send(input, session) -> output stream
capabilities() -> static hints
observe(event) -> normalized event
cancel(call_id) -> result
```

如果宿主提供更丰富的能力，视域就使用更高等级的适配。如果宿主只提供 stdin/stdout，视域就降级为 sidecar。如果宿主只提供消息 API，视域就重建回合。如果宿主完全不可观察，视域只生成建议，不自动注入。

Orca、固定编排器 或其他 orchestrator 可以实现 `EndpointBridge`，但它们只是定制层适配器。视域不调用它们的私有调度状态，不把它们的线程和 memory 当真源。

## 主动寻找 Agent 的边界

“主动寻找”需要区分发现和接管：

- 发现公开端点、显式 manifest 和已授权进程属于观察。
- 连接端点做无副作用 handshake 属于探测。
- 注册工具、注入上下文、修改会话或启动任务属于变更。

后两类必须记录来源和授权。视域可以自动生成方案，默认只把方案落成 `proposal`，低风险只读组件可以在明确策略下自动启用，其余等待人类或 Agent 确认。

## 漂移检测

适配方案不能只在启动时生成。视域还要监听：

- 模型版本变化
- harness 重启或会话切换
- tool schema 改变
- stream、token 或 hook 行为变化
- 端点不可达
- 解析失败率上升

漂移发生时，旧 plan 进入 `stale`，新探测生成新 plan。旧 plan 仍可回放，不能静默改写。

## 实现路线

### v0.3.1 · Loopback Bootstrap

在现有 loopback 上增加三个命令：

```text
aperture-loopback discover
aperture-loopback probe <endpoint-manifest>
aperture-loopback plan <environment-snapshot>
```

首版只支持显式 manifest 和本地 fake endpoint，不扫描真实进程，不连接真实厂商。目标是验证探测、能力图和方案生成事件。

### v0.4 · 两种真实宿主

接一个消息型端点和一个工具/Hooks 型端点。比较：

- 同一 canonical frame 的语义完整性
- 适配降级是否可见
- hook 失败后的安全状态
- 版本漂移后的重新探测
- 人工确认与自动启用的差异

### v0.5 · 多 Agent 环境

加入 Agent registry、incarnation、handoff 和公共 Packet 投影。验证视域能发现多个 Agent，却不会把它们合成一个共享大脑，也不会因同名而越过私有 scope。

## 最终判断

你要的不是“把模型接进 Orca”，而是让视域成为一个能在不同环境里找到接入点、测量能力、生成最小方案并保持可回放的运行时。

- Orca 是一个可选 harness 适配器。
- 固定编排器 是一个可选协议或宿主适配器。
- 视域的通用层只依赖自己的事件、能力、组件和回放合同。
- 定制层负责把具体环境翻译到这些合同。
- 自动发现可以自动，自动接管必须保守。

这样任何模型只要有一个可观测端点，就能获得视域的基础能力，同时不会把视域变成另一个平台的附属品。