# Claude 订阅 Provider 插件

通过 DesireCore 的 compute.providers 管理本机原版 Claude Code。插件使用已有的 CLI 登录。它提供回环 Anthropic Messages 以及 stdio 管理接口，工具和审批仍由 DesireCore 执行。

## 开发与装配

需要 Node.js 24.15 或更新版本。安装锁定依赖后，运行 `npm run release -- desktop` 生成 Registry 使用的单个 ZIP 和 SHA-256，支持 macOS arm64 和 Windows x64。需要单平台包时，传入具体平台和架构，如 `darwin-arm64`。若改了贡献描述，先运行 `node scripts/manifest.mjs` 重新计算引用摘要。

安装流程见 [install.md](install.md)。发行物包含受核验入口、依赖锁文件及平台描述。原版 CLI 和 npm 依赖由安装程序在用户运行时目录内准备，按平台和锁文件摘要隔离。启动时依赖缺失会明确报错。

## 原生 CLI 冒烟测试

安装本插件的锁定依赖后，在同一目录运行 `npm test -- test/tool-chain.smoke.mjs`。该测试以 Node 测试运行器启动插件和其附带的 CLI，请求发送给本机假上游。

## 登录与模型

自动来源读取 cac 管理脚本的当前环境。固定来源缺失或退出登录时提示重新登录。Claude Code 自身读取登录，插件不读写凭据文件。目录由原版 CLI 探测，插件发布模型规范 ID，宿主按精确 ID 承接旧绑定。

## 上游

Messages 参数校验、HTTP 响应和 MCP 工具桥复用 [claude-code-to-api](https://github.com/saadiqayyum/claude-code-to-api/tree/15b234af34ec7b8ba31da3810eaf4aab584103bb)。MIT 上游许可证见 LICENSE.upstream。逐请求历史物化沿用 ADR-161。

## 发布来源与许可

本仓库的 0.1.3 运行代码来源于 DesireCore 主仓 PR #6991 的合并提交 `244ac4469355cd4feb597ee94c85b81fab995db4`，依赖锁来源于 PR #9646 的合并提交 `b60b14ebddce71d1d49612a5bf3a9203ed2ef6dd`。独立发布归档增加 DesireCore 许可与上游署名，沿用原版插件运行代码。使用或重新分发前请阅读 [DesireCore License](LICENSE) 和 [上游 MIT 许可](LICENSE.upstream)。归档只分发插件源码和锁文件，原版 Claude Code 与 SDK 由安装者从其上游发行渠道准备。
