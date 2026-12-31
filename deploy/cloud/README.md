# AgentRoam 多账号云端 Bot

独立服务提供登录注册、用户管理、设备管理、云端会话摘要、设备授权和 HTTPS 中继。部署内容由 `@agent/cloud` 构建，使用一个进程监听账号网关和中继两个回环端口。

## 构建和部署

在源码仓库构建独立产物，部署目录为 `deploy/cloud/dist`。产物包含服务入口和锁定的运行依赖清单，目标服务器使用 Node.js 22.22 或以上版本。

```bash
bun install --frozen-lockfile
npm --prefix deploy/cloud run build
```

在服务器的产物目录安装对应平台的依赖。使用进程管理器托管启动命令。

```bash
npm ci --omit=dev
node service.mjs /etc/agentroam/cloud.env
```

也可以构建独立服务镜像。

```bash
docker build -f deploy/cloud/service.Dockerfile -t agentroam-cloud-service:local .
```

在 Linux 上运行服务镜像时使用宿主机网络，让反代访问回环端口。把 `AGENT_DATA_DIR` 按宿主机相同绝对路径挂载到容器，并以可读写该目录的用户运行。将配置文件和中继注册私钥只读挂载到对应路径。启用账号工作区时，还需挂载本机 Docker socket、授予服务进程对应的组权限，并将 `AGENTROAM_CLOUD_DEVICE_BRIDGE_DIR` 指向宿主机与容器共用的短路径，例如数据目录下的 `/var/lib/agentroam-cloud/bridges`。

使用 [配置样例](cloud.env.example) 设置数据目录、私钥路径及中继域名。账号网关默认监听 `127.0.0.1:3100`，中继默认监听 `127.0.0.1:18083`。将账号域名反代到账号网关。将中继域名及其通配子域名反代到中继，保留 Host、WebSocket，并由反代重写转发头。配置公开 HTTPS 后，首次管理员在服务器本机打开 `/login` 初始化，完成后可访问 `/cloud-admin`。账号网关的回环健康检查入口是 `GET /health`。

独立服务直接渲染登录、设备门户和管理后台。用户打开自己的远程桌面时，由目标电脑通过中继提供页面和画面。后台中的会话列表只展示云端 Bot 会话摘要。

## 客户端账号服务器

开发版桌面连接本地网关 `http://127.0.0.1:3000`，本地网关默认把账号请求转发到 `http://127.0.0.1:3001`。本机云端管理后台入口为 `http://localhost:3001/cloud-admin`。需要连接共享开发服务器时，在本地网关的环境中设置 `AGENTROAM_CLOUD_ACCOUNT_URL`。打包时设置 `AGENTROAM_DEFAULT_CLOUD_ACCOUNT_URL`，账号网关的 HTTPS 根地址就会写入桌面与 CLI 共用的安装包。GitHub 的候选构建和发布流程从同名仓库变量读取这个地址。包内账号地址和中继地址分别配置，账号网关与中继可部署到同一台机器，使用各自的 HTTPS 域名。

桌面登录只填用户名和密码，本地网关按配置连接账号服务器。新版 CLI 已配置账号地址时，`agentroam account login` 或交互式 `agentroam service install` 会打开浏览器登入。CLI 仍可通过 `--server` 指定其他地址。仅使用本地服务时，运行 `agentroam service install --local-only`。

## 账号工作区

启用云端 Bot 执行时，在同一台 Linux 主机准备 Docker 和账号工作区镜像。工作区镜像包含 Agent 执行网关、Next.js 构建及 WebApp 静态资源。独立账号网关把已认证账号的工作台请求转发到对应容器，管理员后台仍由账号网关提供。

```bash
docker build -f deploy/cloud/Dockerfile -t agentroam-cloud-workspace:local .
```

在 `cloud.env` 中设置 `AGENTROAM_CLOUD_WORKSPACE_IMAGE=agentroam-cloud-workspace:local`。账号网关与工作区镜像从同一提交构建。工作区端口动态绑定到宿主机回环。每个容器使用独立网络、白名单挂载、非 root 用户和资源上限。

主库 `$AGENT_DATA_DIR/.agent-data/agent.db` 保存登录、邀请和设备授权。每个账号在 `$AGENT_DATA_DIR/workspaces/<account-id>/data/.agent-data/agent.db` 保存会话、Bot、记忆、模型和 MCP 配置，`workspaces/<account-id>/files` 保存文件。备份时包含主库与工作区目录。首次启用会创建空白的账号工作区。已有单管理员工作区继续保存在原数据库中，按账号导入需要单独执行。

`AGENTROAM_CLOUD_MAX_WORKSPACES` 默认 12。工作区在每次网关启动后的首次访问时启动，启动中的同账号请求复用同一容器。定时任务随对应工作区恢复。网关正常停止时关闭工作区容器，数据目录留在磁盘。旧的单管理员模式会话仍可由管理员查看历史摘要。启用独立服务的 Bot 执行时使用账号工作区。

验收时用两个测试账号分别保存 Bot、模型和同名 MCP，确认另一账号无法读回或调用其设备。重新启动后回读各自数据，再从一个账号的网页运行 stdio MCP 并检查挂载目录。最后在自己的电脑登录账号并验证 Bot 通过中继派发任务。
