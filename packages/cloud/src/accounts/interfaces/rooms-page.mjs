import { themeOptions, themeStyles } from "./rooms-theme.mjs";
import { roomStyles } from "./rooms-style.mjs";
import { messageRenderer } from "./rooms-message.mjs";
import { mentionPicker } from "./rooms-mentions.mjs";
import { taskBoard } from "./rooms-tasks.mjs";
import { taskStyles } from "./rooms-tasks-style.mjs";
import { roomClient } from "./rooms-client.mjs";

const downloadPage = "https://tclxqu-cao.github.io/team-agent/download.html";
const icon = path => `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const downloadIcon = icon("M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5");
const chatIcon = icon("M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2zm3 5h8m-8 4h5");
const lockIcon = icon("M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 5v2");
const download = `<section class="panel download">
  <svg class="art" viewBox="0 0 175 110" aria-hidden="true">
    <ellipse cx="88" cy="96" rx="73" ry="7" fill="currentColor" opacity=".1"/>
    <g transform="rotate(-6 78 55)" fill="currentColor">
      <rect x="20" y="16" width="120" height="75" rx="8"/>
      <rect x="25" y="21" width="110" height="64" rx="4" fill="var(--paper)"/>
      <path d="M12 91H148Q148 99 140 99H20Q12 99 12 91"/>
      <rect x="31" y="26" width="28" height="54" rx="3" fill="var(--tint)"/>
      <circle cx="38" cy="34" r="4"/>
      <path d="M36 43h18m-18 7h12m-12 7h15M69 33h39m-39 6h29m-29 23h51m-51 6h35" stroke="currentColor" opacity=".4" stroke-width="3" stroke-linecap="round"/>
      <rect x="92" y="45" width="36" height="10" rx="5" fill="var(--tint)"/>
    </g>
    <g transform="rotate(8 136 67)" fill="currentColor">
      <rect x="117" y="37" width="38" height="66" rx="8"/><rect x="120" y="40" width="32" height="60" rx="6" fill="var(--paper)"/>
      <rect x="129" y="41" width="14" height="3" rx="2"/><rect x="125" y="58" width="22" height="22" rx="7" fill="#72deba"/><circle cx="136" cy="69" r="4.5" fill="#154633"/>
    </g>
  </svg>
  <h2>把 AgentRoam 装到你的设备</h2><p>在电脑上运行 Agent，手机上接着聊。</p>
  <a class="link" href="${downloadPage}" target="_blank" rel="noreferrer">${downloadIcon} 下载 AgentRoam</a>
</section>`;

// Session data only enters the page via the permission-filtered JSON projections.
export function renderRooms(nonce) {
  return `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover,interactive-widget=resizes-content">
<title>AgentRoam · 共享讨论</title>
<style nonce="${nonce}">${themeStyles}\n${roomStyles}\n${taskStyles}</style></head><body>
<nav><a class="brand" href="/rooms"><span class="logo"></span>AgentRoam</a>
  <a class="link" id="back" href="/rooms">${chatIcon}我的群聊</a>
  <a class="link top-download" href="${downloadPage}" target="_blank" rel="noreferrer">${downloadIcon}下载</a>
  <label class="skin-picker" title="切换皮肤">
    <span id="skinName" aria-hidden="true"></span>
    <select id="skin" aria-label="选择皮肤">${themeOptions}</select>
  </label>
</nav>
<main>
  <section id="directory" aria-label="群聊列表">
    <div class="row"><h1>我的群聊</h1><a class="link" id="inviteLink" href="/rooms#invite">＋ 邀请码</a>
      <label class="search">${icon("M17 17l5 5M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 1 1 17 0")}<input type="search" id="filter" aria-label="搜索群聊或分享者" placeholder="搜索群聊"></label>
    </div>
    <div class="hero">
      <form class="panel" id="invite"><h2><label for="code">使用群邀请码</label></h2><p>先预览内容，再决定是否加入。</p>
        <div class="row"><input id="code" maxlength="64" placeholder="粘贴群邀请码" required><button class="primary">打开分享 →</button></div>
        <div role="alert" id="inviteError"></div>
      </form>
      ${download}
    </div>
    <h2 id="recent">最近消息</h2>
    <div id="rooms"></div><p id="empty" class="notice" role="status">正在加载…</p>
  </section>
  <section id="thread" aria-label="共享讨论">
    <header><div class="wrap">
      <h1 id="title">共享讨论</h1>
      <div class="info"><span id="hint">正在连接…</span>
        <button type="button" id="openRoster" aria-haspopup="dialog" aria-controls="roster" hidden>任务看板</button>
      </div>
    </div></header>
    <div id="feed" tabindex="0" aria-label="消息记录"><section class="wrap" id="list"></section></div>
    <footer><div class="wrap">
      <div id="error" role="alert"></div>
      <div id="snapshot" class="panel" hidden><strong>${lockIcon} 只读快照</strong><p>邀请码只能打开快照。如需发言，请联系分享者获取讨论链接。</p></div>
      <form id="enter" class="panel" hidden>
        <div class="row"><div><strong>加入后即可发言和 @ 成员</strong><p>消息对持有链接的人可见。</p></div>
        <label id="locked"><span>群邀请码</span><input id="joinCode" maxlength="64" placeholder="输入群邀请码"></label>
        <button class="primary" id="join">加入群聊</button><a id="register" hidden>注册账号</a></div>
      </form>
      <form id="compose" hidden>
        <div id="choices" role="listbox" aria-label="提及对象" hidden></div>
        <div id="quote"></div><div class="row" id="target"></div>
        <textarea aria-label="群消息" id="draft" maxlength="10000" rows="2" aria-autocomplete="list" aria-controls="choices" placeholder="发消息，输入 @ 提及成员或 Agent…"></textarea>
        <div class="row"><button id="mention" type="button" aria-haspopup="listbox" aria-expanded="false" aria-controls="choices">@ 提及</button>
          <button id="newTask" type="button">＋ 新建任务</button>
          <small class="shortcut">Enter 发送 · Shift + Enter 换行</small><button class="primary" id="send">发送 ${icon("M12 4v16M5 11l7-7 7 7")}</button>
        </div>
      </form>
    </div></footer>
  </section>
  <dialog id="roster" aria-label="群聊侧栏">
    <div class="row roster-head">
      <div class="task-tabs" id="boardTabs">
        <button type="button" id="boardTab">任务看板</button>
        <button type="button" id="itemsTab">交互物</button>
        <button type="button" id="peopleTab">群成员</button>
      </div>
      <button type="button" hidden id="backToBoard">‹ 任务看板</button>
      <button type="button" id="closeRoster" aria-label="收起侧栏">${icon("M6 6l12 12M6 18 18 6")}</button>
    </div>
    <p id="boardError" role="alert"></p>
    <div id="taskPanel"></div>
    <section id="memberPanel" hidden>
      <div class="row"><h2 id="rosterTitle">群成员</h2>
        <button type="button" hidden id="manage" aria-pressed="false">管理</button>
      </div>
      <div id="people"></div>
    </section>
  </dialog>
</main>
<script nonce="${nonce}">(() => {
const el=id=>document.getElementById(id);
${messageRenderer}
${mentionPicker}
${taskBoard}
${roomClient}
})();</script></body></html>`;
}
