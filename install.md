# 安装 Claude 订阅插件

从目录项取得固定 ZIP，按目录项提供的 SHA-256 核对后解压。解压目录包含 app-release.json、target.json 和依赖锁文件。检查 target.json 是否支持本机操作系统和 CPU。桌面双平台包支持 macOS arm64 和 Windows x64。

使用 Node.js 24.15 或更新版本，在解压目录执行 node scripts/provision.mjs。脚本以锁文件从 npm 安装本平台的原版 Claude Code SDK 及运行依赖，保存到当前系统用户的插件运行目录。等待 CLAUDE_RUNTIME_READY。

使用 DesireCore AppAuthoring 准备、提交并核验该发布物。核验后在插件设置启用。需要登录时，使用算力页面展示的所选来源命令，由原版 Claude Code 完成登录。
