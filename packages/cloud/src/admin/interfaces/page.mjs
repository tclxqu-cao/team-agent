import { passwordMenuItem, renderPasswordDialog } from "../../accounts/interfaces/password-dialog.mjs";
import { escapeHtml as html } from "../../shared/html.mjs";
import { CLOUD_ADMIN_DETAIL_LIMIT } from "../application/service";
import { inviteScript, inviteStyle, renderInvites } from "./invites.mjs";

const style = `
:root{color-scheme:light;--bg:#f1f5f5;--paper:#fff;--ink:#19292b;--muted:#51686d;--line:#dce7e7;--accent:#176757;--selection:#e1f0e9}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;background:var(--bg);color:var(--ink);font:14px/1.6 system-ui,sans-serif;display:grid;grid-template-columns:214px minmax(0,1fr);grid-template-rows:auto 1fr}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}button,input{font:inherit}button{cursor:pointer}a:focus-visible,button:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
aside{grid-row:1/-1;border-right:1px solid var(--line);background:var(--paper)}.brand{display:flex;align-items:center;gap:10px;min-height:65px;padding:0 18px;border-bottom:1px solid var(--line);font-weight:680;white-space:nowrap}.brand i{display:grid;place-items:center;width:27px;height:27px;border-radius:7px;color:var(--accent);background:var(--selection);font:650 13px system-ui}
.menu button{border:0}.menu{padding:14px 10px;display:grid;gap:4px}.menu :is(a,button){display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:7px;color:var(--ink);white-space:nowrap}.menu :is(a,button) span{width:17px;color:var(--accent);text-align:center}.menu :is(a,button)[aria-current]{background:var(--selection);color:var(--accent);font-weight:650}
header{min-width:0;min-height:65px;background:var(--paper);border-bottom:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;padding:12px 28px;gap:12px}header a{white-space:nowrap}.crumbs{min-width:0;overflow-wrap:anywhere;color:var(--muted)}
main{width:100%;min-width:0;max-width:1460px;padding:26px 28px 44px}.content{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}.card{background:var(--paper);border:1px solid var(--line);border-radius:10px;padding:18px}.heading{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px}.heading h2{margin:0}h1{font-size:27px;line-height:1.3;margin:0 0 14px;overflow-wrap:anywhere}h2{font-size:16px;margin:0 0 12px}p{margin:0}.sub{color:var(--muted);font-size:13px}.role,.good{color:var(--accent)}
.search{display:flex;gap:8px;margin:10px 0 14px;max-width:330px}.search input{min-width:0;width:100%;border:1px solid var(--line);border-radius:7px;padding:7px 10px;background:white;color:var(--ink)}button{border:1px solid var(--line);border-radius:7px;background:white;color:var(--accent);padding:5px 10px;white-space:nowrap}button:hover{background:var(--selection)}button:disabled{opacity:.65;cursor:wait}
.pages{display:flex;justify-content:flex-end;align-items:center;gap:16px;margin-top:12px}.scroll{max-width:100%;overflow:auto}table{width:100%;border-collapse:collapse;text-align:left}td,th{padding:10px 12px;border-top:1px solid var(--line);vertical-align:middle;overflow-wrap:anywhere}td:first-child,th:first-child{padding-left:0}td:last-child,th:last-child{padding-right:0}th{font-weight:550;font-size:12px;color:var(--muted);white-space:nowrap}time{font-variant-numeric:tabular-nums;white-space:nowrap}.message{color:var(--muted);margin-top:8px}.phone{display:flex;align-items:center;gap:6px}.phone a{max-width:32ch;min-width:14ch;overflow-wrap:anywhere;font-size:12px}.phone .sub{white-space:normal;overflow-wrap:anywhere;min-width:12ch}.phone button{white-space:nowrap;font-size:12px;padding:3px 8px}.start-list{display:grid;gap:8px;margin:8px 0 0;padding:0;list-style:none}.start-list li{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
@media(max-width:720px){body{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto 1fr}aside{grid-row:auto;border-right:0;border-bottom:1px solid var(--line)}.brand{min-height:44px;padding:0 12px;border:0}.menu{display:flex;overflow:auto;padding:4px 8px 8px}header{min-height:44px;padding:8px 12px}main{padding:16px 12px}.card{padding:12px}td,th{min-width:78px;padding-right:8px}h1{font-size:22px}}
`;

function table(labels, rows, empty) {
  if (!rows.length) return `<p class="sub">${html(empty)}</p>`;
  return `<div class="scroll" tabindex="0"><table><thead><tr>${labels.map(label => `<th scope="col">${html(label)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function date(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "—";
  return `<time datetime="${html(value)}">${html(new Date(value).toISOString().slice(0, 16).replace("T", " "))} UTC</time>`;
}

const sessionStates = { idle: "空闲", running: "运行中", active: "进行中", completed: "已完成", failed: "失败", queued: "排队中", cancelled: "已取消" };
const sessionStatus = value => html(Object.hasOwn(sessionStates, value) ? sessionStates[value] : value || "—");
function onlineText(item) {
  if (item.revokedAt) return "已撤销";
  if (item.connection === "ready") return '<span class="good">公网已连接</span>';
  if (item.connection === "awaiting-relay") return "在线，公网未连接";
  return "离线";
}
const deviceLabel = item => html(item.name || "未命名设备");

function phoneLink(device, owner, viewerId) {
  if (device.revokedAt) return "—";
  const path = html(`/cloud-device/${encodeURIComponent(device.id)}`);
  const own = owner.id === viewerId;
  const target = own
    ? `<a href="${path}" data-phone>${path}</a>`
    : `<span class="sub">仅限账号 <bdi>${html(owner.username)}</bdi> 登录后连接</span>`;
  return `<div class="phone">${target}<button type="button" data-copy="${path}" aria-label="复制手机链接">${own ? "复制" : "复制链接"}</button></div>`;
}

function pagination(page, pages, pageUrl) {
  if (pages <= 1) return "";
  return `<nav class="pages" aria-label="分页">${page > 1 ? `<a href="${pageUrl(page - 1)}">上一页</a>` : ""}<span>${page} / ${pages}</span>${page < pages ? `<a href="${pageUrl(page + 1)}">下一页</a>` : ""}</nav>`;
}

function activityTable(events, showAccount) {
  const columns = ["时间（北京时间）", ...(showAccount ? ["账号"] : []), "操作", "来源", "IP 地址", "结果"];
  const rows = events.map(event => [
    `<time datetime="${html(event.occurredAt)}">${html(new Date(event.occurredAt).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }))}</time>`,
    ...(showAccount ? [html(event.username || "未知账号")] : []),
    html(event.operation), html(event.source), html(event.ip),
    event.status >= 200 && event.status < 300 ? '<span class="good">成功</span>' : `失败（${html(event.status)}）`,
  ]);
  return table(columns, rows, showAccount ? "暂无匹配的记录" : "暂无记录");
}

export function renderAccountActivityPage({ events, page, pages, total }, section, username, admin) {
  const title = section === "configuration" ? "我的配置记录" : "我的登录记录";
  const pagesNav = pagination(page, pages, n => `/account/activity?section=${section}&amp;page=${n}`);
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · AgentRoam</title><style>${style}
.heading{margin-bottom:14px}.heading h1{margin:0}.menu :is(a,button){justify-content:flex-start}
@media(max-width:720px){
  .menu{gap:2px}.menu :is(a,button){flex:1;justify-content:center;padding:8px 4px}.menu :is(a,button) span{display:none}
  .scroll{overflow:visible}table,tbody{display:block}thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  tr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:3px 10px;padding:12px 0;border-bottom:1px solid var(--line)}
  tr:first-child{padding-top:0}tr:last-child{padding-bottom:0;border-bottom:0}
  td{border:0;min-width:0;padding:0;color:var(--muted);font-size:13px}
  td:nth-child(2){grid-row:1;grid-column:1;color:var(--ink);font-size:15px;font-weight:600}
  td:last-child{grid-row:1;grid-column:2;text-align:right}
  td:nth-child(3){text-align:right}
  td:nth-child(4){grid-column:1/-1}td:nth-child(4)::before{content:"IP 地址  "}
  time::after{content:" 北京时间";font-size:11px}
}
</style>
<aside><div class="brand"><i aria-hidden="true">A</i>AgentRoam 账号</div><nav class="menu" aria-label="个人账号">
<a href="/account/activity?section=login" ${section === "login" ? 'aria-current="page"' : ""}><span aria-hidden="true">◷</span>登录记录</a>
<a href="/account/activity?section=configuration" ${section === "configuration" ? 'aria-current="page"' : ""}><span aria-hidden="true">☷</span>配置记录</a>
${passwordMenuItem}</nav></aside>
<header><div class="crumbs">${html(username)}</div><a href="/web">返回会话</a></header>
<main><div class="heading"><h1>${title}</h1><span class="sub">共 ${total} 条</span></div>
<section class="card">${activityTable(events, false)}${pagesNav}</section></main>
${renderPasswordDialog(username, admin)}</html>`;
}

export function renderCloudAdminPage(state, section = "users", { userId: viewerId, username }) {
  const { query, page, pages, total, users, selected, selectedDevice, devices, deviceSessions, deviceSessionsAvailable,
    logins, cloudSessions, unreadWorkspaces } = state;
  const sectionName = { bots: "云端会话", login: "登录记录", configuration: "配置记录", users: "用户管理", invites: "邀请码管理" }[section];
  const url = (patch = {}) => `/cloud-admin?${html(new URLSearchParams({ q: query, page: String(page), section, ...patch }))}`;
  const search = `<form class="search" action="/cloud-admin"><input type="hidden" name="section" value="${section}"><input type="search" aria-label="搜索用户名" name="q" maxlength="64" value="${html(query)}" placeholder="搜索用户名"><button>搜索</button></form>`;
  const pagesNav = pagination(page, pages, page => url({ page }));
  let content;
  if (section === "invites") {
    content = renderInvites(state, pagination(page, pages, n => `/cloud-admin?section=invites&amp;page=${n}`));
  } else if (state.events) {
    content = `<h1>${sectionName}</h1><section class="card"><div class="heading">
      ${search}<span class="sub">共 ${total} 条</span></div>
      ${activityTable(state.events, true)}
      ${pagesNav}</section>`;
  } else if (section === "bots") {
    content = `<h1>云端会话</h1><div class="content"><section class="card"><div class="heading"><h2>会话列表</h2><span class="sub">每个账号最近 ${CLOUD_ADMIN_DETAIL_LIMIT} 条</span></div>${search}
      ${table(["会话", "所属账号", "发起设备", "状态", "最近更新"], cloudSessions.map(item => [html(item.title || "未命名会话"), html(item.owner), html(item.device), sessionStatus(item.status), date(item.updated)]), "当前没有可读取的云端会话")}${pagesNav}</section>
      ${unreadWorkspaces.length ? `<section class="card"><h2>未读取会话的账号</h2><ul class="start-list">${unreadWorkspaces.map(item => `<li>${html(item.user.username)} ${item.stopped ? `<button type="button" data-workspace="${html(item.user.id)}">启动工作区并查看</button>` : '<span class="sub">工作区不可用</span>'}</li>`).join("")}</ul><p class="message" role="status" id="workspace-message"></p></section>` : ""}</div>`;
  } else if (selected && selectedDevice) {
    const sessions = deviceSessionsAvailable
      ? table(["会话", "状态", "最近更新"], deviceSessions.map(item => [
        html(item.title || "未命名会话"), sessionStatus(item.status), date(item.updated),
      ]), `账号最近 ${CLOUD_ADMIN_DETAIL_LIMIT} 条云端会话中没有这台设备发起的记录`)
      : '<p class="sub">暂时无法读取该账号的云端会话</p>';
    content = `<h1>${deviceLabel(selectedDevice)}</h1><div class="content"><section class="card"><div class="heading"><h2>设备信息</h2><span class="sub">${html(selected.username)} · ${onlineText(selectedDevice)}</span></div>${phoneLink(selectedDevice, selected, viewerId)}</section>
      <section class="card"><h2>此设备发起的云端会话</h2>${sessions}</section></div>`;
  } else if (selected && state.showUser) {
    content = `<h1>${html(selected.username)}</h1><div class="content"><section class="card"><h2>设备</h2>${table(["设备", "平台", "状态", "手机链接", "最近在线"], devices.map(item => [`<a href="${url({ user: selected.id, device: item.id })}">${deviceLabel(item)}</a>`, html(item.platform), onlineText(item), phoneLink(item, selected, viewerId), date(item.lastSeenAt)]), "没有登记设备")}</section>
      <section class="card"><div class="heading"><h2>登录会话</h2>
        <a href="${url({ section: "login", q: selected.username, page: 1 })}">登录记录</a>
        <a href="${url({ section: "configuration", q: selected.username, page: 1 })}">配置记录</a></div>
        ${table(["来源", "状态", "最近访问", "到期时间"], logins.map(item => [html(item.device || "浏览器"), item.revokedAt ? "已退出" : item.active ? '<span class="good">有效</span>' : "已过期", date(item.lastSeenAt), date(item.expiresAt)]), "没有登录记录")}</section></div>`;
  } else {
    content = `<h1>用户管理</h1><section class="card"><div class="heading"><h2>用户列表</h2><span class="sub">${total} 人</span></div>${search}
      ${table(["用户名", "角色", "注册时间"], users.map(user => [`<a href="${url({ user: user.id })}">${html(user.username)}</a>`, user.admin ? '<span class="role">管理员</span>' : "用户", date(user.createdAt)]), "没有匹配的用户")}${pagesNav}</section>`;
  }
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentRoam 管理后台</title><style>${style}${section === "invites" ? inviteStyle : ""}</style>
<aside><div class="brand"><i aria-hidden="true">A</i>AgentRoam 管理后台</div><nav class="menu" aria-label="后台菜单">
<a href="/cloud-admin" ${section === "users" ? 'aria-current="page"' : ""}><span aria-hidden="true">◎</span>用户管理</a>
<a href="/cloud-admin?section=invites" ${section === "invites" ? 'aria-current="page"' : ""}><span aria-hidden="true">✉</span>邀请码管理</a>
<a href="/cloud-admin?section=bots" ${section === "bots" ? 'aria-current="page"' : ""}><span aria-hidden="true">▤</span>云端会话</a>
<a href="/cloud-admin?section=login" ${section === "login" ? 'aria-current="page"' : ""}><span aria-hidden="true">◷</span>登录记录</a>
<a href="/cloud-admin?section=configuration" ${section === "configuration" ? 'aria-current="page"' : ""}><span aria-hidden="true">☷</span>配置记录</a>
${passwordMenuItem}</nav></aside>
<header><div class="crumbs">${state.showUser && selected ? `<a href="${url()}">用户管理</a> / ${selectedDevice ? `<a href="${url({ user: selected.id })}">${html(selected.username)}</a> / ${deviceLabel(selectedDevice)}` : html(selected.username)}` : sectionName}</div><a href="/web">返回会话</a></header>
<main>${content}</main>
${renderPasswordDialog(username, true)}
<script>
${section === "invites" ? inviteScript : ""}
for (const link of document.querySelectorAll('[data-phone]')) {
  if (location.protocol === 'http:' || location.protocol === 'https:') link.textContent = new URL(link.getAttribute('href'), location.origin).href;
}
for (const button of document.querySelectorAll('[data-copy]')) button.addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(new URL(button.dataset.copy, location.origin).href); button.textContent = '已复制'; }
  catch { button.textContent = '复制失败'; }
});
for (const button of document.querySelectorAll('[data-workspace]')) button.addEventListener('click', async () => {
  button.disabled = true;
  const status = document.getElementById('workspace-message');
  status.textContent = '正在启动工作区…';
  try {
    const token = document.cookie.split('; ').find(item => item.startsWith('customer_agent_csrf='))?.split('=')[1] || '';
    const response = await fetch('/api/cloud-auth/admin/workspace', {method:'POST',headers:{'content-type':'application/json','x-csrf-token':decodeURIComponent(token)},body:JSON.stringify({userId:button.dataset.workspace})});
    if (!response.ok) throw new Error();
    location.reload();
  } catch {
    status.textContent = '工作区启动失败。请确认登录状态后重试。';
    button.disabled = false;
  }
});
</script></html>`;
}
