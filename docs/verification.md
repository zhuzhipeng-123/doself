# 测试与验证范围

在 Windows 本机完成依赖安装及构建后执行。

```powershell
npm run typecheck
npm run build
npm test
npm run test:e2e
```

- Windows 的 Edge 用例使用独立测试数据库。设置 `DOSELF_LIVE_TEST=1` 后也会读取公开订阅并打开真实原文。
- `DOSELF_DSH_TEST=1` 启用 DSH 0.1.0-rc.6 的原生工具和恢复测试。另可设置 `DOSELF_CODEX_TEST=1` 验证同一工坊在切换到 Codex 0.130.0 后的历史和续跑。两者均使用本机模型替身。
- Windows 阅读候选测试需要与当前 Node、启动器和候选 worker 匹配的 AppContainer 就绪证明。生成方法见 [启动与配置](../README.html)。
- 真实模型的授权和费用、活动账号与账单、手机收件分别实测。离线、替身或公开信源用例各自提供对应层级的证据。
