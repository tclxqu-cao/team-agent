# AgentRoam 多账号云端 Bot

同一台 Linux 主机运行账号网关和 Docker。账号网关沿用项目的 `ws-server.mjs`、Next.js 构建及 WebApp 静态产物。按已有 HTTPS 反代方案接入该网关和账号中继。

```bash
docker build -f deploy/cloud/Dockerfile -t agentroam-cloud-workspace:local .
```

把以下参数加入账号网关的服务环境，替换示例路径和域名。网关用户需要可用的本机 Docker CLI 与引擎。该权限只授予网关服务用户。

```dotenv
AGENTROAM_CLOUD_MODE=1
AGENTROAM_CLOUD_WORKSPACE_IMAGE=agentroam-cloud-workspace:local
AGENTROAM_CLOUD_RELAY_URL=https://bot-connect.example.com
AGENT_TRUST_TUNNEL_PROXY=1
AGENT_DATA_DIR=/var/lib/agentroam-cloud
HOST=127.0.0.1
PORT=3100
```

中继另设 `PUBLIC_ORIGIN=https://bot-connect.example.com` 和 `RELAY_ACCOUNT_ORIGIN=http://127.0.0.1:3100`。账号网关与工作区镜像应从同一提交构建。公网应经过 HTTPS，工作区端口动态绑定到宿主机回环。镜像运行时有独立的 Docker 网络、白名单挂载、非 root 用户和资源上限。云主机依照现有网络规则保护私有服务与实例元数据，命令型 MCP 会在该账号工作区内运行并能读取这个账号可访问的数据。

主库 `$AGENT_DATA_DIR/.agent-data/agent.db` 保存登录、邀请和设备授权。每个账号在 `$AGENT_DATA_DIR/workspaces/<account-id>/data/.agent-data/agent.db` 保存会话、Bot、记忆、模型和 MCP 配置，`workspaces/<account-id>/files` 保存文件。备份时包含主库与工作区目录。首次启用会创建空白的账号工作区。已有单管理员工作区继续保存在原数据库中，按账号导入需要单独执行。

`AGENTROAM_CLOUD_MAX_WORKSPACES` 默认 12。工作区在每次网关启动后的首次访问时启动，启动中的同账号请求复用同一容器。定时任务随对应工作区恢复。网关正常停止时关闭工作区容器，数据目录留在磁盘。已有安装可以继续使用原单管理员模式。

验收时用两个测试账号分别保存 Bot、模型和同名 MCP，确认另一账号无法读回或调用其设备。重新启动后回读各自数据，再从一个账号的网页运行 stdio MCP 并检查挂载目录。最后在自己的电脑登录账号并验证 Bot 通过中继派发任务。
