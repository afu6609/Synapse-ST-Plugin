# SillyTavern Synapse Connector

SillyTavern Synapse Connector 是一个专为 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 设计的第三方扩展，旨在无缝连接并直接在前端管理强大的 [Synapse](https://github.com/afu6609/synapse) 向量与图谱后端服务。

> **⚠️ 重要依赖提示**：
> 本扩展**必须**搭配 [Synapse](https://github.com/afu6609/synapse) 服务端共同使用。请在安装本扩展前，确保您已经成功部署并运行了 Synapse 服务。

## ✨ 核心特性

- **双重原生 UI 模式**：
  - **悬浮窗模式 (FAB)**：在页面右下角显示状态指示器，支持自由拖拽，点击展开配置面板。
  - **顶部菜单模式 (Top Bar)**：无缝且深度地融入 SillyTavern 顶部导航栏，呈现原生风格的居中全宽度下拉配置中心。
- **实时状态感知**：内置 WebSocket 通信，连接状态（已连接/连接中/断开）会通过界面大脑图标的颜色（绿/黄/红）直观反映。
- **动态模型管理**：
  - 一键调用 API 获取远端可用的 Embedding 和 Rerank 模型列表并支持下拉选择。
  - 自动管理与本地持久化长文本 API Key (加密存储，自动回填)。
  - 支持快捷切换为“本地模型”模式（自动隐藏并锁定多余配置）。
- **完整功能调控**：直接在优化的界面上调整：
  - **向量化管理**：分块（Chunking）算法参数、滑动窗口分隔符控制。
  - **知识拓扑**：记忆知识图谱（Graph）修建、衰变阈值及衰变 Cron 计划。
  - **重排序控制**：Rerank 重排序总开关及高级参数直调。
- **即时配置同步**：自动监听 Synapse后端的 `config_changed` 广播事件，实现多端双向配置同步。

## 📦 安装与使用方法

1. 打开并进入您的 SillyTavern 网页界面。
2. 点击上方导航栏的 **扩展模块 (Extensions)** 图标（齿轮积木图标）。
3. 展开 **Install Extension (安装扩展)** 菜单。
4. 将本 Github 仓库的地址粘贴至输入框中并点击安装。
5. 安装完成后重启或刷新 SillyTavern 页面。
6. 点击屏幕右下侧的**紫色大脑悬浮球**（或顶部菜单栏的对应图标），输入您的 Synapse 后端服务地址（Host）和端口（Port），点击“重连”与“保存”即可开始使用整个生态系统。

## 📄 开源协议

本项目保持与宿主后端组件相同的协议，采用 **Cooperative Non-Commercial License (CNC-1.0)** 协议开源。
这意味着本项目仅供**非商业用途**免费使用、修改和分发。如需了解详细条款，请参阅本仓库内的 [LICENSE](./LICENSE) 文件或参考 [Synapse 的原版协议说明](https://github.com/afu6609/synapse/blob/master/LICENSE)。
