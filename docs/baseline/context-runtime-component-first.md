# Aperture Context Runtime · 组件优先架构

状态：架构设计 v0.6 草案
日期：2026-12-27

## 术语修正

前一版把语音识别误出的一个不存在的产品名当成了真实产品，这是错误记录。当前设计只保留 **Orca** 作为外部编排与启动转接层的参考，不引入额外的固定编排器依赖。

中文工作名按主人最新说法记为 **视域**。英文正式名暂保留 **Aperture Context Runtime**，历史目录和 v0.2/v0.3 原型路径不改，避免破坏回放和迁移。

## 核心判断

视域应当是一个**组件优先的系统内核**。内核提供上下文、事件、权限、生命周期和回放能力，但 tool、skill、hook、CLI、MCP 这些部件在没有内核时也要拥有基础可用性。

```text
没有内核时
Agent / 人类 → skill 文档、tool 咒语、hook 脚本、CLI、MCP → 直接工作

有内核时
Agent / 人类 → 视域内核 → 组件合同 → skill、tool、hook、CLI、MCP
                         ↑
                  增加 scope、回执、回放、撤销和自动装配
```

内核是增强层和协调层，不是所有能力的唯一入口。人类面板也是可选观察界面，不是系统的操作前提。

## Orca 的真实位置

Orca 的价值在于编排。它把不同 AI 厂商和第三方 Agent 接入自己的环境，再直接唤醒 Codex、Antigravity 等原程序。它可以作为视域的一个 `HostBridge`，也可以帮助视域完成发现和装配。

视域不应依附 Orca 的：

- 会话 ID
- 收件箱和唤醒机制
- 私有线程
- 任务状态
- 工作区界面
- 供应商内部 memory

视域自己的事件账本、组件 registry、权限记录和回放文件必须在 Orca 退出后继续可用。

## 两种运行模式

### Standalone mode

组件直接面向 Agent 或人类运行：

- `SKILL.md` 作为 Agent 可读说明
- tool prompt 或 CLI 命令直接执行
- hook 由宿主或脚本事件触发
- MCP server 直接提供工具
- 组件使用本地配置和最小日志

Standalone mode 不要求视域核心、面板或 Orca 存在。

### Managed mode

视域核心在组件外包一层增强能力：

- scope 和 privacy 检查
- 任务阶段和上下文帧
- tool/hook/skill 的调用回执
- 生命周期、撤销、版本和回滚
- Agent 发现与基础方案生成
- 只读审计和配对回放

组件在 Managed mode 中不能绕过硬门，但仍然保留自己的独立入口。内核失效时，可以回到 Standalone mode，明确标注失去的治理能力。

## 组件定义

### Skill

Skill 首先是一份给 Agent 阅读的文字文档。它不应该因为没有运行时就失效。

建议的 skill 包：

```text
skill-name/
├─ SKILL.md              可直接被 Agent 阅读的说明
├─ manifest.json         可选的机器合同
├─ examples/             输入输出例子
├─ tests/                自测夹具
└─ hooks/                可选生命周期脚本
```

`SKILL.md` 负责解释目的、触发条件、步骤、边界和失败处理。`manifest.json` 负责声明读取范围、依赖组件、side-effect 和可选的视域增强能力。

### Tool

Tool 可以是给 AI 念的“咒语”，也可以是有 schema 的函数或 CLI 包装器。两种形式都合法：

```text
text tool
  → prompt template / structured instruction

executable tool
  → command / function / MCP call
```

Tool 包必须说明：

- 输入和输出
- 所需 scope
- 是否产生副作用
- 是否可重复执行
- Standalone 入口
- Managed mode 的 manifest 和 receipt 方式

没有视域时，Agent 可以直接读取 prompt 或运行 CLI。有视域时，内核为它增加权限、来源和回放。

### Hook

Hook 是事件到动作或候选的连接。它可以是脚本，也可以是宿主回调：

```text
input event → hook handler → output event / proposal / receipt
```

Standalone mode 中，hook 由宿主直接调用。Managed mode 中，hook 只能提出候选或规范化事件，不能越过 committed-frame hard gate。

### CLI

CLI 是第一类接口，不是面板的后门。它应当能完成：

```text
aperture component list
aperture component inspect <id>
aperture component run <id> <input>
aperture skill show <id>
aperture hook test <id>
aperture join discover
aperture join plan
aperture replay <log>
aperture uninstall --plan
```

CLI 允许人类、Agent 和自动化使用同一套可审计命令。没有面板时，视域仍可完整操作。

### MCP

MCP 是一个可选的外部工具协议面。它可以把视域工具提供给 Agent，也可以让视域连接外部 MCP server。MCP server 不应被当作视域内核本身：

- 连接信息和工具 schema 进入 registry
- 外部工具结果经过 scope、trust 和 lifecycle 检查
- MCP 不可达时，本地 CLI 和 Standalone tool 仍能工作
- MCP 只能获得 manifest 声明的权限

## 统一组件合同

组件以同一份 manifest 进入视域，也可以只以文档和 CLI 形式存在。

```json
{
  "kind": "skill | tool | hook | mcp | cli",
  "id": "component.name",
  "version": "0.1.0",
  "entry": {
    "standalone": "SKILL.md | command | stdio | http",
    "managed": "optional adapter ref"
  },
  "reads": ["scope:session"],
  "writes": [],
  "side_effect": "none | local | external",
  "input_schema": {},
  "output_schema": {},
  "dependencies": [],
  "aperture": {
    "optional": true,
    "requires_core": false,
    "receipt": "supported"
  }
}
```

这里的关键字段是：

- `standalone` 说明没有内核时怎样用
- `managed` 说明有内核时怎样获得治理能力
- `requires_core` 默认应为 `false`
- `side_effect` 决定是否允许自动装配

内核不能接受一个只有 managed 入口、没有 standalone 解释的普通 skill，除非它明确声明自己是 core-only 系统组件。

## 内核与组件的通信

视域不要求组件直接调用内核内部函数。默认用窄协议交流：

```text
component.describe() -> manifest
component.prepare(context) -> proposal / invocation
component.execute(input) -> output / event
component.receipt() -> observable receipt
component.rollback() -> reversible action or refusal
```

在 Managed mode 中，视域可以把这些调用包成 `ComponentInvocation` 和 `ComponentReceipt`。在 Standalone mode 中，组件可以只返回普通文本、JSON 或退出码。

这样既能让一个 skill 保持“文字文档”的轻盈，也能让同一个 skill 在视域中拥有 scope、回执和回放。

## 核心服务分解

```text
aperture-core          事件、帧、scope、lifecycle、hard gate
aperture-store         append-only log、registry、replay
aperture-components    tool、hook、skill 的合同运行时
aperture-bootstrap     Agent 发现、probe、基础方案生成
aperture-cli            人类和 Agent 的操作入口
aperture-mcp            MCP server/client 可选面
aperture-hostbridge    Orca、IDE、桌面、本地模型桥
aperture-panel         可选的只读审计界面
aperture-privilege     可选的窄权限代理
```

模块可以是同一安装包中的进程、动态库或脚本目录。它们通过事件和本地协议通信，避免一个模块崩溃拖垮所有能力。

## 自动装配的边界

视域可以主动发现 Agent，也可以被 Agent 介绍给当前环境。装配过程保持四步：

```text
discover
  → inspect manifest / endpoint
probe
  → run no-side-effect capability checks
plan
  → generate component and adapter proposal
apply
  → enable only allowed components
```

`apply` 之前仍要有明确授权。Agent 可以执行 `discover`、`probe` 和 `plan`，也可以安装 P0/P1 无副作用组件。P3/P4 权限、写入宿主配置、读取私密目录和外部通信必须单独确认。

## 面板不是必需品

人类面板只负责观察、比较和辅助确认。没有面板时：

- CLI 负责管理
- JSONL 负责审计
- MCP 负责 Agent 接入
- replay 负责回放
- manifest 负责拆卸

面板缺失不会导致内核失效。内核缺失也不会让一个普通 skill、tool 或 hook 完全失效。

## 统一安装与源码级拆卸

统一安装包只负责分发，不把所有模块捆成不可分离的黑盒。安装清单记录：

- 模块路径和 hash
- 入口和依赖
- 注册的 CLI、MCP、hook、tool、skill
- 申请的 scope 与权限
- 创建的服务和端口
- 卸载步骤和回滚版本

拆卸路径：

```text
uninstall --plan
  → 只读列出影响
uninstall --apply
  → 删除选定模块并撤销注册
uninstall --purge
  → 最后确认后清理数据
```

任何组件都可以单独卸载，核心事件账本可以选择保留。源码和 schema 不藏在不可读的安装层里。

## 最小产品形态

第一版可独立运行的视域只需要：

```text
aperture-core
+ aperture-store
+ aperture-components
+ aperture-cli
+ loopback adapter
```

bootstrap、MCP、面板、权限代理和真实 host bridge 都可以后装。这个最小产品能运行文档 skill、文本 tool、简单 hook 和 CLI，并在有内核时逐步增加治理能力。

## 最终判断

视域的灵活性来自这条原则：

> 组件本身先可用，内核再提供协同、边界、回放和自动装配。

Orca 可以帮它找到 Agent，Agent 可以帮它安装组件，CLI 和 MCP 可以提供操作面，面板可以提供观察面。视域不依附这些入口中的任何一个。
## 服务化取舍

未来形态可以采用微服务思路，但服务边界应按权限、故障域、更新频率和运行时差异划分。视域不需要把每个 tool 都变成远程服务。

推荐的默认拓扑是：

```text
本机 aperture-core
  ├─ store             同机，保证事件和回放低延迟
  ├─ component-runner  同机隔离执行，按需启动
  ├─ bootstrap         同机探测，可独立重启
  ├─ host-bridge       按宿主单独进程
  ├─ mcp-gateway       可本机，也可远程
  └─ panel             可选，崩溃不影响核心
```

适合独立进程的边界包括：

- 需要不同语言或运行时的组件
- 拥有不同权限的组件
- 可能崩溃或消耗大量资源的适配器
- 需要单独升级和回滚的宿主桥
- 需要远程部署的 MCP 服务

纯文本 skill、轻量 hook 和无副作用 tool 可以留在同一进程或直接以文件运行。这样既有模块化的可替换性，也保留了本地运行的低延迟、离线能力和可调试性。

## Prompt 不是手工操作面

提示词应该被当作 skill 的源代码的一部分，运行时载荷则由 skill 编译器生成。人不需要反复编辑一坨最终 prompt。

一个可用的 skill 源包可以只要求作者填写：

```text
目标
适用场景
输入字段
必须遵守的边界
允许调用的工具
输出格式
失败时怎么说
三个正例和两个反例
```

视域再生成：

- `SKILL.md`，供 Agent 阅读
- `manifest.json`，供内核检查权限和依赖
- `prompt.rendered.<profile>.md`，供某个模型和 harness 使用
- `fixtures/`，供回归测试
- `receipt schema`，供调用结果解析

作者改动源文件后运行：

```text
aperture skill lint <skill>
aperture skill test <skill>
aperture skill compile <skill> --profile <agent-profile>
aperture skill diff <old> <new>
```

编译器负责拼接上下文槽位、工具说明、失败边界和输出格式。它不能擅自增加权限，也不能把一条正例扩写成永久事实。生成后的 prompt 仍然可读、可 diff、可回滚。

## AI 协助写 Skill

Agent 可以帮助生成初稿，但流程应当是：

```text
自然语言需求
  → skill draft
  → manifest / prompt / fixture 生成
  → lint 和静态权限检查
  → loopback 回放
  → 人工查看 diff
  → enable
```

AI 可以负责把人的意图整理成结构，不能替人批准外部副作用、隐私范围或长期记忆升级。这样“写提示词吃操作”的成本被工具链吸收，skill 又保留了人能读懂的源文件。

## 组件的三种可用级别

为了防止模块化把系统变脆，组件合同分三层：

1. **Document level** 只有 `SKILL.md` 或 tool prompt，任何 Agent 都能阅读和执行。
2. **Protocol level** 额外提供 manifest、schema、CLI 或 MCP，可以被程序发现和调用。
3. **Managed level** 接入视域内核，获得 scope、receipt、回放、撤销和自动装配。

升级到更高层级不应破坏低层级可用性。组件可以只停留在 Document level，也可以逐步增加机器能力。

## ADR-2026-12-27 · 文档分层与未来架构兼容

当前项目仍处于架构铺设期。不得把尚未实现的安装方式、微服务拆分或具体适配器矩阵写死进 README。

### 文档职责

- `README.md` 只描述已经可运行的能力、当前状态和最小示例。
- `STATUS.md` 列出已实现、实验中、未实现和已废弃内容。
- `SPEC.md` 保存稳定的原子合同与 schema 版本。
- `docs/rfcs/` 保存未来提案，必须带 `proposed`、`experimental`、`accepted` 或 `superseded` 状态。
- `docs/adr/` 保存已作出的架构决策及替代关系。
- `schemas/v0/` 保存可机器校验的 `Artifact`、`Adapter`、`ContextFrame`、`Receipt` 和 `InstallPlan`。
- `examples/loopback/` 作为当前唯一可运行的端到端示例。

### 决策

1. README 不是架构真源，不提前承诺一句话安装、自动提权或固定的服务拓扑。
2. 对外稳定性由版本化原子合同保证。实现可以从单进程演进为 sidecar、微服务或嵌入库，只要合同保持兼容或提供迁移版本。
3. 第一阶段只铺 `ContextFrame`、`Artifact`、`Adapter`、`Receipt` 的 v0 schema、fake endpoint、loopback 和 bootstrap 草案。
4. `init`、`doctor`、`plan` 在真实可运行后才进入 README 的安装路径；`apply`、权限 helper、自动更新和完整文件解析器另行分阶段。
5. 任何新架构替代旧架构时，新增 ADR 并将旧文档标记为 `superseded`，保留历史与回放依据，不静默覆盖。

### 验收标准

- 未来更换内核实现时，已有 adapter 和 skill 不需要重写。
- 用户只依赖公开 schema 和 CLI 合同，不依赖内部目录或服务拓扑。
- README 可以由当前 release 状态生成或校验，避免把愿景误写成已实现能力。