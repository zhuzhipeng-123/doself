# Third-party notices

The repository contains DoSelf source and project-authored test fixtures. The DoSelf source is distributed under the [MIT License](LICENSE).

## Dependencies and integrations

- The runtime installs [Cordis](https://github.com/cordiverse/cordis) through `@deepseek-ai/cordis`, [React and React DOM](https://github.com/facebook/react) and [Zod](https://github.com/colinhacks/zod). See the exact versions in [package-lock.json](package-lock.json) and the license included in each package. The Cordis package carries the copyright notice of Shigma.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), [OpenAI Codex](https://github.com/openai/codex), the [Feishu Node SDK](https://github.com/larksuite/node-sdk), [OpenClaw](https://github.com/openclaw/openclaw) and the Tencent Weixin gateway plugin are optional, separately installed integrations. For the pinned Codex version, see its [Apache-2.0 license](https://github.com/openai/codex/blob/rust-v0.130.0/LICENSE). Each integration and the services it connects to remain under their respective licenses and terms.

## Acknowledgments and linked content

- [Agent-Autoloop](https://github.com/KKKKhazix/agent-autoloop) by 数字生命卡兹克 inspired the handling of background runs, recovery and human confirmation.
- [AIHOT](https://github.com/KKKKhazix/AIHOT) by 数字生命卡兹克 informed the reading-source and URL normalization design. DoSelf's reading feature connects to the [public AIHOT feed](https://aihot.news/feed.xml). Original articles, names, service content and marks retain their own rights. [AIHOT NOTICE](https://github.com/KKKKhazix/AIHOT/blob/b61982fa95786107e75377e33041ff61c301c484/NOTICE)
- [Pi](https://github.com/earendil-works/pi) informed the review of coding-agent execution and extension interfaces.

When redistributing compiled bundles or dependencies, preserve the notices required for the material included in that distribution.
