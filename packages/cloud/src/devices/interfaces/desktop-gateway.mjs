import { readCloudNodeAccount } from "../infrastructure/node-heartbeat.mjs";

const ACCOUNT_PATH = "/api/desktop/cloud-account";
const STATUS = { serviceConfigured: true, loggedIn: false, tokenPresent: false };


export function createDesktopCloudAccountGateway({
  dataDir, authenticate, onLogin = () => {}, request = fetch,
  accountServerUrl = process.env.AGENTROAM_CLOUD_ACCOUNT_URL,
  developmentServerUrl,
  loadAccountApi,
}) {
  let changing = false;
  function send(res, status, body) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  async function accountAddress(api) {
    return accountServerUrl?.trim() || await api.readDefaultCloudAccountUrl?.()
      || developmentServerUrl || (await api.readCloudAccount(dataDir))?.serverUrl;
  }

  async function readSignupMethods(api) {
    try {
      const address = await accountAddress(api);
      if (!address) return {};
      const url = new URL("/api/cloud-auth/devices/account", api.normalizeCloudServer(address));
      const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(2500) });
      if (!response.ok) return {};
      const { signupMethods } = await response.json();
      return signupMethods ? { signupMethods: { password: signupMethods.password === true, phone: signupMethods.phone === true } } : {};
    } catch { return {}; }
  }

  async function readStatus(api) {
    const session = await readCloudNodeAccount(dataDir);
    if (!session) return { ...STATUS, ...await readSignupMethods(api) };
    const account = await api.readCloudAccount(dataDir);
    const status = { ...STATUS, loggedIn: true, tokenPresent: true, serverUrl: session.serverUrl,
      accountId: account.accountId, deviceId: account.deviceId, nodeId: account.nodeId,
      deviceName: account.deviceName, platform: account.platform, loggedInAt: account.loggedInAt,
      displayName: typeof account.displayName === "string" ? account.displayName : undefined };
    const headers = { authorization: `Bearer ${session.token}` };
    try {
      const response = await request(new URL("/api/cloud-auth/devices/self/directory", session.serverUrl), {
        headers, redirect: "error", signal: AbortSignal.timeout(4500),
      });
      if (response.ok) {
        const { displayName, devices } = await response.json();
        return { ...status, displayName: displayName || status.displayName, directory: { devices } };
      }
      if (response.status === 401 || response.status === 403) return { ...status, loggedIn: false, error: "这台电脑的服务器授权已失效，请重新登录。" };
    } catch { /* Keep the local binding readable when the server is offline. */ }
    return status;
  }

  async function handle(req, res) {
    if (!authenticate(req)) return send(res, 403, { message: "仅已连接的桌面端可以管理服务器账号" });
    if (!["GET", "POST", "DELETE"].includes(req.method)) return send(res, 405, { message: "请求方式不支持" });
    let api;
    try { api = await loadAccountApi(); }
    catch { return send(res, 501, { message: "网关未安装账号组件" }); }
    if (req.method === "GET") {
      try { return send(res, 200, await readStatus(api)); }
      catch { return send(res, 500, { message: "无法读取本机账号状态" }); }
    }
    if (changing) return send(res, 409, { message: "正在处理本机账号，请稍后重试" });
    changing = true;
    try {
      if (req.method === "DELETE") {
        await api.logoutCloudAccount(dataDir);
        return send(res, 200, await readStatus(api));
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 60 * 1024) { send(res, 413, { message: "登录信息过长" }); return; }
      }
      let values;
      try { values = JSON.parse(body); }
      catch { return send(res, 400, { message: "登录信息格式不正确" }); }
      const operation = values?.operation;
      const sendingCode = operation === "send-phone-code";
      const usingPhone = operation === "login-phone" || operation === "register-phone";
      if (operation !== undefined && operation !== "login" && operation !== "register-password" && !sendingCode && !usingPhone) {
        return send(res, 400, { message: "账号操作无效" });
      }
      if ((usingPhone || sendingCode) && (typeof values.phone !== "string" || !values.phone.trim())) {
        return send(res, 400, { message: "请输入手机号" });
      }
      if (usingPhone && (typeof values.code !== "string" || !/^\d{6}$/.test(values.code))) {
        return send(res, 400, { message: "请输入六位验证码" });
      }
      if (sendingCode && values.purpose !== "login" && values.purpose !== "register") {
        return send(res, 400, { message: "验证码用途无效" });
      }
      if (!usingPhone && !sendingCode && (typeof values?.username !== "string" || !values.username.trim() || typeof values.password !== "string" || !values.password)) {
        return send(res, 400, { message: "请输入用户名和密码" });
      }
      const address = await accountAddress(api);
      if (!address) return send(res, 503, { message: "当前服务尚未配置账号服务器" });
      let serverUrl;
      try { serverUrl = api.normalizeCloudServer(address); }
      catch { return send(res, 400, { message: "账号服务器地址配置无效" }); }
      try {
        if (sendingCode) {
          if (!api.sendCloudPhoneCode) return send(res, 501, { message: "本地网关未安装短信验证码组件" });
          return send(res, 200, await api.sendCloudPhoneCode({ dataDir, serverUrl, phone: values.phone, purpose: values.purpose }));
        }
        const credentials = usingPhone ? { phone: values.phone, code: values.code } : { username: values.username, password: values.password };
        await api.loginCloudDevice({ dataDir, serverUrl, ...credentials, ...(operation ? { operation } : {}) });
      }
      catch (error) {
        if (error instanceof api.CloudDeviceLoginError) return send(res, error.status, { message: error.message });
        return send(res, 502, { message: "无法连接账号服务器，请检查网络" });
      }
      onLogin();
      return send(res, 200, await readStatus(api));
    } catch {
      return send(res, 502, { message: req.method === "POST" ? "无法保存本机设备凭证" : "无法退出服务器账号" });
    } finally { changing = false; }
  }

  return {
    handle(req, res) {
      if (req.url?.split("?")[0] !== ACCOUNT_PATH) return false;
      void handle(req, res);
      return true;
    },
  };
}
