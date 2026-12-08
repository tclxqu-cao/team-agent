# AgentRoam 常用命令

## 安装或更新

默认安装最新 `preview` 通道版本，无需填写版本号。在希望远程访问的文件夹内执行。

**Mac（M 系列芯片）**

```bash
curl -fsSL https://raw.githubusercontent.com/tclxqu-cao/team-agent/main/packages/cli/install/install-agentroam.sh | sh
```

**Windows（x64，PowerShell）**

```powershell
irm https://raw.githubusercontent.com/tclxqu-cao/team-agent/main/packages/cli/install/install-agentroam.ps1 | iex
```

## 日常使用

```bash
agentroam service status    # 查看运行状态和本机授权地址
agentroam service url       # 查看手机访问地址
agentroam pair              # 为通过局域网或公网访问的新设备生成配对码和授权二维码
agentroam pair --no-qr      # 只生成需由这台电脑批准的数字配对码
agentroam devices           # 查看已配对设备
agentroam service restart   # 重启服务
agentroam service stop      # 停止服务
agentroam service start     # 启动服务
```

在运行 AgentRoam 的电脑上，用 `agentroam service status` 显示的 `127.0.0.1` 地址直接进控制台。局域网和公网入口首次访问需要配对。手机扫描授权二维码可直接连接。手输配对码时，在电脑核对短语后输入 `yes` 批准。

**Mac 远程桌面授权** 在本机打开状态命令显示的授权地址，点击顶部显示器图标，打开直播标题旁的“远程授权”盾牌。授予屏幕录制和辅助功能权限后开启共享。
