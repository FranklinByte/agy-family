# 参与贡献 · Contributing

非常欢迎给 `agy-family` 提 Issue 和 Pull Request！不管是一行 Bug 修复、看板/移动端体验打磨、新客户端兼容，还是文档与测试补充都很欢迎——日常用着哪里不顺手，自己改好（包括用 AI 辅助改动并验证过）直接发出来就行。

## 提 PR 的基本方式

1. **小修复 / 体验优化 / 明确需求**：直接 Fork 仓库、切出独立分支提交 PR 即可，尽量保持 **一个 PR 只聚焦一件事**，方便审阅和合入。
2. **较大功能或协议 / 数据库结构改动**：建议先开一个 [Issue](https://github.com/xy-tuoren/agy-family/issues) 简单对齐方向，免得写完大段代码后再大改。
3. **版本与 Changelog**：PR 中**无需手动改版本号或 `CHANGELOG.md`**，合并后发版时会统一更新。

## 动代码前看一眼项目边界

为了让小体量自托管项目长期好维护，合入 PR 时会尽量守住几条边界：

- **零运行时依赖**：保持纯 ESM JavaScript + Node.js `>= 22.13` 内置能力（如 `node:sqlite`），不新增第三方运行时依赖。
- **隐私底线**：客户端只做只读数值统计（时间桶、模型、Token、参考金额与额度状态），**绝不上传对话文本、代码、文件路径或任何 Google 凭据**。
- **轻量自托管 & 免费层友好**：面向最多 6 人的 Google 家庭组，注意控制 Cloudflare D1 的表结构、读写量和 Cron 次数，新增表或列需兼容旧库平滑迁移（同时维护 `packages/server-core/src/schema.mjs` 与 `packages/worker/migrations/`）。
- **克制引入重运维能力**：不引入自定义 OS 安装包（`.dmg`/`.msi`/`.exe`）、常驻系统服务或独立密钥基础设施。

## 本地开发与提交前检查

```sh
# 1. 运行全套单元、集成与 D1 适配测试（Node.js >= 22.13）
npm test

# 2. 检查空白字符与格式
git diff --check

# 3. 如涉及看板 / 管理后台 UI，建议起一个本地服务实看桌面端 + 移动端 + 明暗主题
HOST=127.0.0.1 npm run serve
```

PR 描述里简单写清「解决了什么问题」「怎么改的」「本地测了哪些项」即可，合并时会使用 merge commit 保留原作者的提交记录与贡献者标记。

---

## English Guide

Issues and Pull Requests are very welcome — whether it's a one-line bug fix, UI/mobile polish, hosted-client compatibility, or docs/tests (AI-assisted PRs are completely fine as long as they're tested and clear).

### Workflow

- **Small fixes & clear improvements**: Fork, branch, and open a focused PR (prefer one topic per PR).
- **Larger features or schema/protocol changes**: Please open an [Issue](https://github.com/xy-tuoren/agy-family/issues) first to align on scope before writing a large patch.
- **Versions & changelog**: No need to bump package versions or edit `CHANGELOG.md` in your PR — maintainers handle releases.

### Project Guardrails

- **Zero runtime dependencies**: Pure ESM JS using Node.js `>= 22.13` built-ins (including `node:sqlite`).
- **Strict privacy**: Local client scanning stays read-only and numeric-only — never upload prompts, replies, code, file paths, or credentials.
- **Lightweight self-hosting**: Keep D1 queries/writes friendly to Cloudflare's free tier and ensure schema changes migrate existing databases cleanly (`packages/server-core/src/schema.mjs` + `packages/worker/migrations/`).

### Before Opening a PR

```sh
npm test                 # Full unit, integration, and Cloudflare D1 adapter suite
git diff --check
HOST=127.0.0.1 npm run serve  # Optional local preview for UI changes
```

PRs are merged preserving original author commits and contributor attribution.
