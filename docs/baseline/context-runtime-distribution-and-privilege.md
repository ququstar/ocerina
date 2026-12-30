# Aperture Context Runtime · 独立运行、模块化分发与权限边界

状态：架构设计 v0.5 草案
日期：2026-12-27

## 重新定义 Orca 的位置

Orca 更像一个外部启动与转接层。它把不同厂商或第三方 Agent 接入到自己的界面和唤醒机制中，再直接唤醒 Codex、Antigravity 等原程序。它有很强的编排参考价值，但不应被视为视域运行所必需的 harness。

视域应当具备自己的运行边界：

- Agent 可以帮助发现、安装和装配视域。
- 装配完成后，视域继续独立运行，不依附 Orca 的会话、线程或唤醒服务。
- Orca 只是一个可选的 `HostBridge`，与其他桌面、命令行、IDE、本地模型和远程模型桥接并列。
- 所有关键状态保存在视域自己的事件账本和配置目录中，可以脱离原宿主回放。

## 产品形态

视域不是一个缺少某个组件就无法启动的单体应用。它是一个可以统一安装、分模块运行、按权限降级的服务集合。

```text
Aperture Distribution
├─ aperture-core          必需，可移植协议内核
├─ aperture-store         必需，本地事件账本与回放
├─ aperture-bootstrap     必需，环境发现与能力探测
├─ aperture-components    必需，tool/hook/skill 合同运行时
├─ aperture-adapters      可选，模型和 harness 连接器
├─ aperture-host-bridges  可选，桌面、IDE、Orca、CLI 等入口
├─ aperture-panel         可选，只读审计与确认面板
├─ aperture-index         可选，FTS/embedding/图索引
└─ aperture-privilege     可选，极小权限代理
```

其中 `core + store + bootstrap + components` 构成最小可运行单元。其他模块缺失时，视域仍然能够接受规范化事件、生成上下文帧、回放日志和运行纯本地组件。

## 两条独立轴

### 通用轴

通用轴跨平台、跨厂商、跨 Agent 保持稳定：

- 事件与组件合同
- Agent 发现和能力图
- task、scope、lifecycle、budget、gate
- proposal/committed frame
- tool、hook、skill、adapter 的调用和回执
- 事件日志、回放、回滚和版本
- 权限请求、授权、撤销和审计
- 安装包和模块清单格式

### 定制轴

定制轴随环境变化：

- Codex、Antigravity、其他 Agent 和本地模型桥
- Orca、桌面应用、IDE、语音和图像宿主
- 开发、研究、陪伴等场景 profile
- 厂商消息格式、工具格式和流式行为
- 平台安装位置、服务管理和系统权限

定制轴可以扩展通用能力，不能降低通用轴的 hard gate。定制桥被卸载后，通用事件和回放仍然可用。

## Agent 协助装配

视域允许其他智能体参与安装，但装配过程必须是结构化的 `join` 协议，不接受一段 prompt 就算安装成功。

```text
agent.join.request
  ↓
发现 Agent / harness / endpoint
  ↓
读取组件 manifest 和权限需求
  ↓
生成 installation proposal
  ↓
用户或已有受信 Agent 确认
  ↓
安装非特权模块
  ↓
逐项申请可选权限
  ↓
执行 capability probe
  ↓
生成 BaselineAdaptationPlan
  ↓
aperture.join.completed
```

`agent.join.request` 至少包含：

```json
{
  "request_id": "join_...",
  "agent_identity": "opaque-agent-id",
  "incarnation_id": "session-or-process-id",
  "endpoint": "opaque-ref",
  "requested_components": ["adapter.messages", "tool.retrieve"],
  "requested_scopes": ["session"],
  "requested_permissions": [],
  "installer": "agent | user | host",
  "evidence_refs": []
}
```

Agent 可以提出安装方案、执行无特权安装、运行自测并报告结果。它不能替主人批准管理员权限、读取秘密或开启外部副作用。

## 安装包设计

### 一个统一安装包，多个可拆模块

分发可以是一个安装包，但安装包内部必须保留模块边界：

```text
aperture-runtime-<version>/
├─ bin/
│  ├─ aperture
│  ├─ aperture-core
│  └─ aperture-privilege-helper (optional)
├─ modules/
│  ├─ core/
│  ├─ store/
│  ├─ bootstrap/
│  ├─ components/
│  ├─ adapters/
│  ├─ hosts/
│  └─ panel/
├─ schemas/
├─ manifests/
├─ source-map/
├─ LICENSES/
└─ install-manifest.json
```

`install-manifest.json` 必须记录：

- 安装版本和协议版本
- 每个模块的文件清单和 hash
- 创建的服务、端口和启动项
- 注册的 adapter、tool、hook、skill
- 申请过的权限及授权结果
- 用户选择的配置范围
- 可逆的卸载动作

安装器不应把所有模块做成一个不可拆分的二进制。用户需要能够只留下核心和事件账本，也需要能单独移除某个 adapter 或 panel。

### 源码级别拆卸

卸载必须支持三个阶段：

1. `uninstall --plan` 只列出将移除的模块、文件、服务、注册项和权限撤销动作。
2. `uninstall --apply` 执行可逆卸载，并保留用户明确选择的事件账本和导出包。
3. `uninstall --purge` 在再次确认后清除剩余本地数据。

每个动作都要基于安装清单，不依赖“扫描整个磁盘找像是视域的文件”。源码目录、模块 manifest、schema 和测试夹具应可单独读取，便于人工拆卸和审计。

## 权限模型

### 默认用户态

视域核心默认在用户权限下运行，只访问：

- 自己的配置和事件目录
- 明确授权的项目目录
- 用户显式连接的端点
- 当前 Agent 声明可读的 scope

核心不默认读取全盘、注入任意进程、修改系统服务或监听所有端口。

### 权限分级

```text
P0 纯计算与本地回放
P1 读取已授权目录和端点
P2 启动本地服务、监听指定本地端口
P3 写入项目文件或修改宿主配置
P4 管理员/root 权限、系统服务、跨用户操作
```

组件 manifest 必须声明最高权限等级和每个具体资源。P3/P4 不能由模型、skill 或普通 Agent 静默授予。

### 独立权限代理

需要 P3/P4 时，视域使用可选的 `aperture-privilege-helper`，它是单独进程，只有窄接口：

```text
request_capability(permission, resource, reason)
execute_allowlisted_action(action, resource)
revoke_capability(grant_id)
```

权限代理不读取模型上下文，不拥有长期记忆，不执行任意 shell。每次调用要记录 requester、resource、reason、approval、result 和可回滚动作。没有权限代理时，视域仍然能以 P0-P2 模式运行。

### 跨平台策略

- Windows 通过用户确认和 UAC 处理 P3/P4。
- Linux 通过用户服务、文件权限和可选 polkit/systemd 入口处理高权限。
- macOS 通过用户授权的 LaunchAgent、系统权限提示和沙盒边界处理高权限。

这些是定制轴。通用轴只看到统一的 capability grant、deny、revoke 和 receipt。

## 不依附 harness 的运行模式

### 1. Standalone daemon

视域自己运行事件服务、组件运行时和本地 endpoint bridge。Agent 通过本地 HTTP、Unix socket、named pipe 或 stdio 连接。

### 2. Sidecar

没有常驻服务时，视域作为单进程旁车包住一个模型调用。每轮读取输入、生成 committed frame、调用端点、记录输出，再退出或保持短期状态。

### 3. Embedded library

宿主直接加载 `aperture-core` 和 `aperture-components`。配置、事件和回放仍由视域格式管理，宿主只提供 transport callbacks。

### 4. Agent-assisted bootstrap

Codex、Antigravity 或其他 Agent 发现视域尚未接入时，可以执行 `join.request`、生成安装方案并跑无特权安装。安装成功后，后续运行转为 standalone 或 sidecar，不再依赖协助它的 Agent。

## 缺组件时的降级

```text
缺 panel
  → CLI、JSONL 和 replay 仍可用

缺 index
  → exact lookup、pointer 和人工选择仍可用

缺 adapter
  → core 仍可接收事件和回放，但不向该端点注入

缺 hook
  → sidecar 或下一回合消息重建

缺 tool call
  → pointer 留在背景，要求显式 retrieve 或 fail closed

缺 privilege helper
  → P0-P2 继续运行，P3/P4 请求保持 pending

缺 store
  → 只允许临时内存会话，并明确标注不可恢复
```

任何核心功能都不能偷偷把“缺组件”解释成“已完成”。降级写入 `capability.degraded`，并显示在面板和回放里。

## 失败与恢复

多服务系统要避免单点失效：

- 事件账本使用 append-only 写入和临时锁文件。
- 组件调用失败不损坏核心状态。
- adapter 崩溃只影响对应 incarnation。
- panel 崩溃不影响 runtime。
- privilege helper 无响应时自动回到无特权模式。
- bootstrap 失败时保留环境快照和失败证据，允许下次继续探测。
- 升级前保留旧模块和安装清单，支持回滚到上一版本。

## 当前最小产品

第一版统一安装包不需要包含所有能力，只要能完成：

```text
aperture-core
  + aperture-store
  + aperture-bootstrap
  + aperture-components
  + loopback adapter
```

它能在没有 Orca、没有桌面 UI、没有高权限 helper 的机器上运行，处理 fake endpoint、生成基础方案、记录事件并回放。之后再按需安装真实 adapter、panel、index 和 host bridge。

## 实施顺序

### v0.4.0

- 给 loopback 增加 `join.request`、environment snapshot 和 component install manifest。
- 实现 `discover`、`probe`、`plan` 三个命令。
- 只支持显式 manifest 和 fake endpoint，不扫描真实进程，不申请提权。

### v0.5.0

- 加入独立的 user-mode standalone daemon。
- 实现一个消息型 EndpointBridge 和一个 stdio/sidecar EndpointBridge。
- 加入安装计划、模块启停、卸载计划和回滚。

### v0.6.0

- 加入最小权限代理的模拟器，再决定是否做真实 OS helper。
- 接入 Agent-assisted bootstrap，要求所有安装动作先形成 proposal。
- 用两个真实宿主测试漂移、崩溃和降级。

## 最终判断

视域的产品形态应当是一个**可被任何 Agent 协助装配、装配后独立运行、缺少模块仍能降级、统一安装又能源码级拆卸的模块化运行时**。

它不属于 Orca，也不需要 固定编排器 才能成立。Orca、Codex、Antigravity、本地模型、IDE 和桌面应用都只是它可以接入的外部环境。视域的真源是自己的协议、事件、组件合同、权限账本和回放系统。