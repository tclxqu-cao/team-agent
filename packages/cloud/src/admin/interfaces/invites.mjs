import { escapeHtml as html } from "../../shared/html.mjs";
import { MAX_INVITE_BATCH, MAX_INVITE_DAYS } from "../application/service";

const states = { available: "未使用", revoked: "已作废", expired: "已过期", used: "已使用" };
const timeFormat = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium" });
function time(value) {
  return value ? `<time datetime="${html(value)}">${html(timeFormat.format(new Date(value)))}</time>` : "—";
}

function historyRow(row) {
  const number = html(row.id.slice(0, 8));
  return `<tr>
    <td><code>#${number}</code></td>
    <td><span class="invite-status ${row.status}">${states[row.status]}</span></td>
    <td data-label="生成时间">${time(row.createdAt)}</td>
    <td data-label="到期时间">${time(row.expiresAt)}</td>
    <td data-label="注册用户">${html(row.usedBy || (row.usedAt ? "账号已删除" : "—"))}</td>
    <td data-label="使用时间">${time(row.usedAt)}</td>
    <td>${row.status === "available" ? `<button type="button" data-revoke="${html(row.id)}" aria-label="作废邀请码 #${number}">作废</button>` : ""}</td>
  </tr>`;
}

export function renderInvites({ invites, total }, pages) {
  return `<h1>邀请码管理</h1><div class="content">
    <section class="card">
      <form id="issue-invites" method="post" action="/cloud-admin?section=invites">
        <label>生成数量<input name="count" type="number" inputmode="numeric" min="1" max="${MAX_INVITE_BATCH}" required value="1"></label>
        <label>有效期（天）<input name="days" type="number" inputmode="numeric" min="1" max="${MAX_INVITE_DAYS}" required value="7"></label>
        <button type="submit">生成邀请码</button>
      </form>
      <p class="sub">每个邀请码仅可注册一次。每次最多生成 ${MAX_INVITE_BATCH} 个，有效期 1 至 ${MAX_INVITE_DAYS} 天。</p>
      <p id="invite-message" role="status"></p>
      <div id="issued" hidden>
        <div class="heading"><h2>本次生成</h2>
          <div class="bulk"><button type="button" data-codes>复制全部邀请码</button><button type="button" data-links>复制全部链接</button></div>
        </div>
        <p class="sub">请及时复制，关闭、刷新或离开页面后将无法再次查看原码。</p>
        <div id="issued-list"></div>
        <button type="button" id="clear-issued">关闭并清除原码</button>
      </div>
      <template id="issued-item"><div class="issued-row">
        <code></code><input readonly aria-label="新生成的邀请码" autocomplete="off">
        <div><button type="button" data-codes>复制邀请码</button><button type="button" data-links>复制注册链接</button></div>
      </div></template>
    </section>
    <section class="card" id="invite-history">
      <div class="heading"><h2>邀请记录</h2><span class="sub">共 ${total} 条 · 北京时间</span></div>
      ${invites.length ? `<div class="scroll"><table>
        <thead><tr>${["编号", "状态", "生成时间", "到期时间", "注册用户", "使用时间", "操作"].map(s => `<th scope="col">${s}</th>`).join("")}</tr></thead>
        <tbody>${invites.map(historyRow).join("")}</tbody>
      </table></div>${pages}` : '<p class="sub">还没有生成过邀请码</p>'}
    </section>
  </div>`;
}

export const inviteStyle = `
#issue-invites{display:flex;gap:14px;align-items:flex-end;flex-wrap:wrap;margin-bottom:10px}
#issue-invites label{display:grid;gap:5px;font-size:13px;font-weight:600}
#issue-invites input,.issued-row input{min-width:0;width:150px;border:1px solid #bdcecc;border-radius:7px;background:white;color:var(--ink);padding:8px 10px;font-size:16px}
#issue-invites button{height:44px;padding-inline:22px;background:var(--accent);color:white;border:0;font-weight:600}
#issue-invites button:hover{background:#105344}
#invite-message:not(:empty){margin-top:10px;color:var(--accent)}
#invite-message.error{color:#a13228}
#issued{margin-top:16px;padding-top:16px;border-top:1px solid var(--line)}
#issued .sub{margin:6px 0 12px}
#issued-list{display:grid;gap:8px;margin-bottom:12px;max-height:42vh;overflow:auto}
.issued-row,.issued-row div,.bulk{display:flex;gap:8px;align-items:center}
.bulk[hidden]{display:none}
.issued-row{padding:8px;background:#f4f8f7;border-radius:6px}
.issued-row input{flex:1;width:100%;font:14px ui-monospace,monospace}
#invite-history .heading{margin-bottom:14px}
.invite-status{font-size:12px;display:inline-block;white-space:nowrap;color:var(--muted);background:var(--bg);border-radius:5px;padding:2px 8px}
.available{background:#ddf4e9;color:#105b44}.used{background:#eaf2ff;color:#254d85}
.revoked,[data-revoke]{color:#a13228}[data-revoke]:hover{background:#fff1ed;border-color:#e6c1b8}
#invite-history td:last-child,#invite-history th:last-child{text-align:right}
@media(max-width:1060px){
  #invite-history .scroll{overflow:visible}
  table,tbody{display:block}thead{position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden}
  tr{display:grid;grid-template-columns:1fr auto auto;gap:6px 10px;align-items:center;border-top:1px solid var(--line);padding:14px 0}
  td{padding:0;border:none;min-width:0;font-size:13px}
  td[data-label]{display:flex;justify-content:space-between;gap:10px;grid-column:1/-1}
  td[data-label]::before{content:attr(data-label);color:var(--muted);flex-shrink:0}
  td:last-child{grid-row:1;grid-column:3}tr:last-child{padding-bottom:0}
}
@media(max-width:760px){
  #issue-invites{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  #issue-invites input{width:100%}#issue-invites button{grid-column:1/-1}
  .issued-row{display:grid;grid-template-columns:auto minmax(0,1fr)}
  .issued-row div{grid-column:1/-1}
  .issued-row button{flex:1}.bulk,.issued-row div{flex-wrap:wrap}
  button{min-height:40px}
}
`;

export const inviteScript = String.raw`
(() => {
  const form = document.getElementById('issue-invites');
  const submit = form.querySelector('button');
  const panel = document.getElementById('issued');
  const list = document.getElementById('issued-list');
  const status = document.getElementById('invite-message');
  const show = (text, error = false) => {
    status.classList.toggle('error', error);
    status.textContent = text;
  };
  function clear() {
    list.replaceChildren();
    panel.hidden = true;
    show('');
  }
  window.addEventListener('pagehide', clear);
  document.getElementById('clear-issued').addEventListener('click', clear);
  function display(issued) {
    clear();
    for (const item of issued) {
      const row = document.getElementById('issued-item').content.firstElementChild.cloneNode(true);
      row.dataset.id = item.id;
      row.querySelector('code').textContent = '#' + item.id.slice(0, 8);
      const input = row.querySelector('input');
      input.value = item.code;
      input.addEventListener('click', () => input.select());
      list.append(row);
    }
    panel.hidden = false;
    panel.querySelector('.bulk').hidden = issued.length === 1;
    list.scrollTop = 0;
    show('已生成 ' + issued.length + ' 个邀请码');
  }
  panel.addEventListener('click', async event => {
    const button = event.target.closest('[data-codes],[data-links]');
    if (!button) return;
    const scope = button.closest('.issued-row') || list;
    const text = Array.from(scope.querySelectorAll('input'), input =>
      button.hasAttribute('data-links') ? location.origin + '/register#invite=' + encodeURIComponent(input.value) : input.value
    ).join('\n');
    try {
      await navigator.clipboard.writeText(text);
      show(button.hasAttribute('data-links') ? '注册链接已复制' : '邀请码已复制');
    } catch {
      const input = scope.querySelector('input');
      input.focus();
      input.select();
      show('浏览器未允许复制，请手动复制邀请码。', true);
    }
  });
  async function submitAction(body) {
    const token = /(?:^|;\s*)customer_agent_csrf=([^;]+)/.exec(document.cookie)?.[1];
    if (!token) throw new Error('登录已失效，请重新登录。');
    const response = await fetch(form.action, {
      method: 'POST', credentials: 'same-origin', redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-csrf-token': decodeURIComponent(token) },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error?.message || '操作失败，请刷新列表。');
    return data;
  }
  async function refresh(url) {
    try {
      const response = await fetch(url, { redirect: 'error' });
      if (!response.ok) throw new Error();
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const updated = doc.getElementById('invite-history');
      if (!updated) throw new Error();
      document.getElementById('invite-history').replaceWith(updated);
      history.replaceState(null, '', url);
    } catch {
      show('操作已完成，列表更新失败。请先复制新码，再刷新页面。', true);
    }
  }
  function busy(value) {
    submit.disabled = value;
    for (const button of document.querySelectorAll('[data-revoke]')) button.disabled = value;
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled || (!panel.hidden && !confirm('再次生成会清除上次显示的原码，已生成的邀请码仍然有效。继续生成？'))) return;
    busy(true);
    submit.textContent = '生成中…';
    try {
      const { issued } = await submitAction({ action: 'create', count: form.elements.count.valueAsNumber, days: form.elements.days.valueAsNumber });
      display(issued);
      await refresh(form.action);
    } catch (error) {
      show(error instanceof TypeError ? '网络异常，请先核对邀请记录再重试。' : error.message, true);
    } finally {
      busy(false);
      submit.textContent = '生成邀请码';
    }
  });
  document.addEventListener('click', async event => {
    const button = event.target.closest('[data-revoke]');
    if (!button || submit.disabled) return;
    const id = button.dataset.revoke;
    if (!confirm('确定作废邀请码 #' + id.slice(0, 8) + '？对应的注册链接也将失效。')) return;
    busy(true);
    try {
      await submitAction({ action: 'revoke', id });
      for (const row of Array.from(list.children)) if (row.dataset.id === id) row.remove();
      if (!list.childElementCount) clear();
      panel.querySelector('.bulk').hidden = list.childElementCount < 2;
      show('邀请码已作废');
      await refresh(location.href);
    } catch (error) {
      show(error.message || '作废失败，请刷新列表。', true);
    } finally {
      busy(false);
    }
  });
})();
`;
