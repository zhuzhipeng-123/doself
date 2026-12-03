---
name: reading-collection
description: Run the DoSelf reading task with fetch-feed@1, inspect source evidence and manage saved, later and read states.
---

# 阅读收藏操作

- 采集能力为 `fetch-feed@1`，实现 `reading-feed@1.2.0`。只使用任务已配置的 HTTP(S) 信源。CLI 从项目根通过 `python plugins/reading/feed_cli.py --url=<feed-url>` 独立验证，支持 `--etag`、`--last-modified` 和 `--original-links`，并回传限流时的 `Retry-After`。
- 结果是单行 JSON。完整更新、空刊和未修改退出 0，失败退出 2。查阅 HTTP 状态、hash 和实际退出码。遇到截断或解析失败时保留之前成功的数据。
- 通过网页的「运行」启动既有任务。通过产物 ID 和条目 ID 记录收藏、稍后读及已读。展示顺序是任务策略，个人阅读状态按文章标识持久化。
- 本机服务运行时，也可通过 `npm run cli -- reading run --wait` 和 `npm run cli -- capabilities check fetch-feed@1 --wait` 触发任务并读取真实 Run 证据。
- 用 `npm run cli -- reading wechat-search "<名称或账号 ID>"` 查询已导入、已核验的公众号。用 `npm run cli -- reading wechat-import "<原文链接>"` 导入并收藏。原文元数据不可读时，可加 `--account "<公众号名称>"` 手动登记。全网公众号可先在微信「搜一搜」定位。
