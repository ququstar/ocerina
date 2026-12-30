# 视域（Aperture Context Runtime）· 第一阶段分支交接单

日期：2026-12-27

用途：交给本机 Orca 的三位伙伴，在不改动当前 Codex 主线的前提下，开新分支并行实现。

## 当前进度

- 视域已经定为独立的上下文运行时与自适配层，不绑定 Orca，也不绑定某一种记忆库。
- Orca、Codex、Antigravity 等是可接入的 Agent/harness；Orca 是外部编排与启动转接层。
- 已形成 harness-neutral bootstrap、组件优先架构、最小权限与缺组件降级原则。
- 已形成 Skill 编译链方向：自然语言 Skill → manifest/权限/依赖 → runtime prompt → fixtures/lint/replay/diff。
- aperture-loopback.mjs 已修复 revoke 终态：revoked 不能 enable，replay 保留 revoked，revoke → enable 拒绝 → invoke 拒绝的回归自测已通过。
- 已有设计文档：context-runtime-harness-neutral-bootstrap.md、context-runtime-distribution-and-privilege.md、context-runtime-component-first.md。

尚未完成：真实 discover/probe/plan CLI、公开 v0 schema、MD/TXT/PDF/MP4 fake adapter、doctor/plan/init 竖切、真实安装器/权限 helper、Skill 编译器、release/签名/自动更新。

## 已确定原则

### 视域与记忆库解耦

记忆库负责长期存储与检索；视域负责本次任务的候选材料、资格判断、上下文装配、提交、回执、撤回和回放。后端可以是 Markdown、向量库、知识图谱、Git、邮件库或本地目录。

### 原子接口

discover → ingest → normalize → extract → query → assemble → commit → receipt → revoke/replay

视域只提交带来源的 ContextFrame，不提交无来源摘要。

### Artifact/Evidence

原文件是不可变 Artifact，抽取结果单独成为 Evidence。PDF 保留页码/段落定位，MP4 保留时间范围/关键帧/转写定位，原始二进制不能直接塞入 context。

### 权限与生命周期

plan 默认只读、无副作用；apply 需要用户确认和匹配的 plan hash；revoked 是终态；expired 不得进入新 frame；superseded 只能作为 provenance pointer；缺 adapter 时输出 degraded frame。

## 第一阶段公开合同

Artifact：来源、MIME、hash、大小、权限、scope、lifecycle、provenance，原件不可变。

Evidence：关联 Artifact、locator、抽取内容或 asset ref、内容 hash、extractor id/version。

Adapter：discover()、capabilities()、ingest(source_ref, options)、extract(artifact_ref, options)、health()。Adapter 只能提供候选和 Evidence，不能自行提交 ContextFrame。

ContextFrame：frame_id、schema_version、session/task ref、时间、expires_at、scope、policy snapshot、entries、selection decisions、mode、frame_hash。只能由 kernel commit。

Receipt：记录 discover、ingest、extract、select、commit、revoke、replay、install，要求 canonical serialization、hash 和可回放。

InstallPlan：环境快照、组件版本/hash、动作、权限、依赖、回滚动作、状态和 receipt refs。写盘、常驻服务、私密目录、提权或外部服务必须先 awaiting_approval。

## 文档规则

- README 只写当前真正可运行的能力。
- STATUS 写已实现/实验中/未实现/已废弃。
- SPEC 和 schemas/v0 是稳定合同真源。
- docs/rfcs 保存 proposed/experimental/accepted/superseded 提案。
- docs/adr 保存架构决策和替代关系。
- 在真实 init/doctor/plan 可运行前，不把一句话安装写进 README。

## 分支任务

请三位本机 Orca 伙伴从当前 Codex 主线的最新稳定状态开新分支/worktree，不要直接修改当前主线。

### 伙伴 A：合同与 fixtures

- 整理 schemas/v0，固定 Artifact、Evidence、Adapter、ContextFrame、Receipt、InstallPlan。
- 增加 MD/TXT/PDF/MP4 fake fixtures。
- 增加 unknown fields round-trip 和 schema migration 测试。

### 伙伴 B：核心 loopback

- 实现或补齐 discover、probe、plan。
- 串起 fake endpoint → discover/probe → plan → join.request → committed frame → receipt → revoke → replay。
- 覆盖 scope mismatch、expired、revoked、other-session，验证 revoke 后 enable/invoke 拒绝。
- 验证相同输入 + policy 的 hash 稳定，缺能力时生成 degraded frame。

### 伙伴 C：CLI/bootstrap/文档

- 实现只读 doctor。
- 实现无副作用的 plan --detect --least-privilege。
- 设计 init：默认展示计划，只有显式确认且 plan hash 匹配才 apply。
- 第一阶段只允许用户态 Skill/文件注册，提权保持 pending。
- 更新 STATUS、SPEC、README 的当前可运行部分。

## 双版本与合并规则

- 当前 Codex 主线保持不动，作为 baseline。
- 新分支建议名：feat/view-first-vertical-slice。
- 每个伙伴使用独立 worktree。
- 先合并 schema/fixtures，再合并 loopback，再合并 CLI/文档。
- 每个分支保留 self-test、回放记录、diff 和未决风险。
- 新架构替代旧架构时新增 ADR，并把旧方案标记 superseded。
- 第一阶段禁止真实提权、常驻系统服务、自动联网安装或追踪 main。

## 验收标准

1. 四种 fake adapter 统一产出 Artifact/Evidence。
2. scope mismatch、expired、revoked、other-session 不能进入 frame。
3. revoke 后 enable/invoke 拒绝。
4. 相同输入和 policy 产生稳定 hash。
5. 缺 adapter 时输出 degraded frame。
6. plan 零副作用；apply 无确认或 hash 不匹配时拒绝。
7. 失败可 rollback，receipt 可审计，replay 可复现。
8. README 只描述已实现内容，SPEC/schema 是稳定真源。

## 给 Orca 协调者的指令

读取本交接单，从当前主线创建独立分支和三个伙伴任务。伙伴完成后先回传 diff、测试结果、receipt/replay 样例和未决风险，再决定是否合并。当前主线必须保持可运行，任何破坏性迁移先写 ADR 并确认。
