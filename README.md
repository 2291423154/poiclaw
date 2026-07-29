# PoiClaw — pi-mono 贡献：IM 平台适配与飞书集成

基于 [pi-mono](https://github.com/badlogic/pi-mono)（当前最强开源 AI Coding Agent），贡献了 IM 平台的抽象层和完整的飞书适配器。

## 我的贡献

### 1. ChatProvider 抽象层（`mom/src/providers/types.ts`）

将 Slack 和飞书的共性能力抽象为统一的 `ChatProvider` 接口：
- WebSocket 长连接管理
- 消息接收/解析/发送
- 文件上传与富文本支持
- 指数退避重连

### 2. 飞书适配器（`mom/src/providers/feishu/`）

基于 `ChatProvider` 接口，实现了完整的飞书（Lark）适配器：
- WebSocket 推送事件接收
- 富文本 `post` 格式消息解析与发送
- 图片上传
- 飞书消息格式与编码兼容处理
- 指数退避自动重连

### 3. 跨平台兼容性修复

修复了 Windows 开发环境到 WSL 部署环境下的路径兼容问题。

## 从 pi-mono 学到的工程实践

在贡献过程中，深入理解了以下架构设计：
- **双循环 Agent 引擎**：外层 follow-up 循环 + 内层 tool execution + steering 循环
- **跨 Provider Session 迁移**：Agent 状态可在不同 LLM 间无缝切换
- **beforeToolCall / afterToolCall 钩子**：工具执行的可扩展拦截机制
- **对话压缩（Compaction）**：自动摘要 + 分支管理
- **8 工具极简设计**：read/write/edit/bash/grep/find/ls/search，通过 bash 组合实现无限能力

## 文件结构

```
mom/src/
├── providers/
│   ├── types.ts          ← ChatProvider 抽象接口
│   ├── slack/            ← Slack 适配器
│   └── feishu/           ← 飞书适配器（我的实现）
├── agent.ts              ← Agent 生命周期管理
├── context.ts            ← 上下文管理
├── events.ts             ← 事件总线
├── main.ts               ← 入口
├── sandbox.ts            ← 沙箱环境
└── store.ts              ← 存储管理
```

## 运行

本仓库是 pi-mono 的 `mom` 包独立展示，不可独立运行。完整环境请参见 [pi-mono](https://github.com/badlogic/pi-mono)。

此仓库用于展示我对该开源项目的代码贡献和架构理解。
