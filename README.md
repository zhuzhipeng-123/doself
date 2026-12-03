<div align="center">

# DoSelf

**在自己的电脑上运行、检查和修改 Agent 任务。**

![MIT License](https://img.shields.io/badge/license-MIT-15615c)
![Platform: Windows](https://img.shields.io/badge/platform-Windows-15615c)
![Node.js 24](https://img.shields.io/badge/node-24-15615c)

[快速启动](#快速启动) · [能做什么](#能做什么) · [架构](#架构) · [参考项目](#参考项目)

</div>

DoSelf 是一个 Windows 本机、单用户的 Agent 工作台。它把**任务定义、每次运行、模型会话与发布记录**存放在自己掌控的环境里。你可以从一个不需要模型的阅读收藏任务开始，再用工坊修改它，查看独立评测，批准发布或回退。

![DoSelf 工坊正在评测一项阅读规则修订](docs/assets/studio-review.png)

*工坊演示使用 8 篇合成文章。候选将列表缩到 5 篇并把已收藏文章排在最前，评测后等待批准。*

## 能做什么

| 入口 | 当前公开快照 |
| --- | --- |
| **阅读** | 从公开原文导入公众号及文章，按名称、别名或账号标识查找本机已导入及已核验的公众号。也可拉取 AIHOT 公开订阅、收藏和稍后读。阅读运行的模型调用数为零。 |
| **任务** | 登记可信本机模块、创建普通 Agent、为任务配置模型。每个 Run 记录任务修订和执行证据。 |
| **工坊** | 用 `@` 选择任务，修改阅读规则或评测声明式自动化。可启停已登记的改进计划，通过独立评测后由用户批准发布。可配置 DSH、Codex 或直接模型入口。 |
| **记忆与恢复** | 按任务或全局管理记忆，回看和恢复修订。SQLite 支持一致性备份和新目录恢复。 |
| **渠道与活动** | 飞书、微信桥及免费活动核验各有独立配置与验收。真实账号、手机送达和供应商账单需要各自验证。 |

## 快速启动

需要 Windows、Node.js **24.12.0**、npm 和 Python **3.11**。默认阅读收藏可以直接使用，工坊的模型和手机渠道在配置后启用。

```powershell
git clone --branch codex/studio-review https://github.com/zhuzhipeng-123/doself.git
Set-Location doself
npm ci
npm run build
npm run start
```

打开终端显示的工作台地址，默认是 [127.0.0.1:4786](http://127.0.0.1:4786/)。阅读收藏从任务页打开，也可直接进入 [阅读页](http://127.0.0.1:4786/reading)。另开一个 PowerShell 可使用同一服务。

```powershell
npm run cli -- reading run --wait
npm run cli -- reading list --section saved
npm run cli -- reading wechat-search 卡兹克
npm run cli -- tasks list
```

默认数据位于 `data/doself.sqlite`。本机任务模块、备份、原生执行器和 Windows 隔离的配置见 [README.html](README.html)。

## 架构

```mermaid
flowchart LR
    UI["浏览器 · CLI"] --> API["本机 HTTP / SSE"]
    API --> Control["Control · 任务裁决与版本"]
    Control --> Store[("SQLite · 修订 / Run / 事件")]
    Control --> Kernel["Kernel · 能力与生命周期"]
    Kernel --> Plugins["业务插件与执行适配器"]
    API --> Studio["工坊 · 独立评测与审批"]
    Studio --> Control
```

- **状态可查。** 运行开始时冻结任务修订，审计、事件和关联投递由控制层持久化。换版后可以回看旧运行。
- **执行可换。** 确定性工作流、模型执行器和渠道适配器通过窄契约装配。DSH 和 Codex 使用各自的原生会话。
- **审批可追溯。** 工坊将候选摘要、受信评测和批准绑定到任务基线。Windows 隔离配置启用后，阅读候选的写入、评测和运行都进入受限子进程。

代码从 [契约](src/contracts)、[控制层](src/control)、[内核](src/kernel)、[业务插件](plugins) 和 [适配器](src/adapters) 进入。[测试与验证范围](docs/verification.md)

## 参考项目

| 项目 | 在 DoSelf 中的角色 |
| --- | --- |
| [Agent-Autoloop](https://github.com/KKKKhazix/agent-autoloop) | 参考后台任务的决策、恢复和人工确认流程。 |
| [AIHOT](https://github.com/KKKKhazix/AIHOT) | 参考资讯采集、URL 去重和内容筛选，并使用 AIHOT 的公开阅读源。 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 可选原生执行器，兼容 DSH 0.1.0-rc.6 的运行和会话恢复。 |
| [OpenAI Codex](https://github.com/openai/codex) | 可选原生执行器，使用独立会话与 JSONL 事件复验。 |
| [Pi](https://github.com/earendil-works/pi) | 参考代码 Agent 的执行和扩展接口。 |
| [Cordis](https://github.com/cordiverse/cordis) | 直接通过 `@deepseek-ai/cordis` 使用作用域和资源释放。 |

感谢上述项目及其维护者。依赖、素材和服务的权利说明见 [Third-party notices](THIRD_PARTY_NOTICES.md)。

## 许可证

DoSelf 自有源代码使用 [MIT](LICENSE) 许可证。第三方依赖、平台服务和来源内容继续适用各自许可和条款。
