// Runs inside the nonce-protected room page. All user text goes through textContent.
export const roomClient = String.raw`
const path=location.pathname, home=path==="/rooms", intent="join:"+path;
const next=encodeURIComponent(path), login="/login?next="+next;
const feed=el("feed"), skin=el("skin"), lines=new Map();
const labels={waiting:"等待分享者批准",approved:"等待设备接收",rejected:"已拒绝",failed:"派发失败",queued:"已交给 Agent"};
let state,after=0,reply,loading=false,stopped=false,clientId,rooms=[],directoryReady=false;
let lastMessage,recheckFrom=0,lastChange=0,lastCheck=0;
document.body.classList.toggle("home",home);
function setSkin(id){
  skin.value=id;
  if(!skin.value)skin.value=matchMedia("(prefers-color-scheme: dark)").matches?"graphite":"glass";
  document.documentElement.dataset.skin=skin.value;
  el("skinName").textContent=skin.selectedOptions[0].text;
}
const skinKey="agentroam.rooms.skin";
let saved;
try{saved=localStorage.getItem(skinKey)}catch{}
setSkin(saved);
skin.onchange=()=>{setSkin(skin.value);try{localStorage.setItem(skinKey,skin.value)}catch{}};
window.addEventListener("storage",e=>{if(e.key===skinKey)setSkin(e.newValue)});

function make(tag,text,parent,cls){
  const node=document.createElement(tag);
  node.textContent=text;
  if(cls)node.className=cls;
  parent.append(node);
  return node;
}
function button(parent,text,action){
  const b=make("button",text,parent,"tool");
  b.type="button";b.onclick=action;
  return b;
}
function show(e){el("error").textContent=e.message||String(e)}
function initial(name){return Array.from(name?.trim()||"群")[0].toUpperCase()}
function stamp(ms){
  if(!ms)return "";
  const time=new Date(ms),now=new Date();
  if(time.toDateString()===now.toDateString())return time.toLocaleTimeString("zh-CN",{hour:"2-digit",minute:"2-digit"});
  return time.toLocaleDateString("zh-CN",{month:"short",day:"numeric",year:time.getFullYear()===now.getFullYear()?undefined:"numeric"});
}
async function api(data,route=path,cursor=after,query=""){
  const csrf=document.cookie.split("; ").find(c=>c.startsWith("customer_agent_csrf="))?.split("=")[1]||"";
  const res=await fetch("/api"+route+(route==="/rooms"?"":"?after="+cursor+query),{
    method:data?"POST":"GET",cache:"no-store",
    headers:{"content-type":"application/json","x-csrf-token":decodeURIComponent(csrf)},
    body:JSON.stringify(data)
  });
  const result=await res.json();
  if(!res.ok){
    if(!query&&!data&&route!=="/rooms"&&[403,404].includes(res.status)){
      stopped=true;
      setThreadTitle("共享讨论");
      el("hint").textContent="无法继续访问";
      el("list").replaceChildren();lines.clear();
      hideRoster();
      for(const id of ["compose","enter","snapshot"])el(id).hidden=true;
      void loadDirectory();
    }
    throw Error(result.error?.message||"请求失败");
  }
  return result;
}
function drawRooms(){
  const list=el("rooms"),filter=el("filter").value.trim().toLowerCase();
  list.replaceChildren();
  for(const r of rooms){
    if(![r.title,r.ownerName].some(v=>v?.toLowerCase().includes(filter)))continue;
    const link=make("a","",list,"room");
    link.href="/rooms/"+encodeURIComponent(r.id);
    link.title=r.title;
    if(r.id===state?.room)link.setAttribute("aria-current","page");
    const top=home?make("div","",link,"row"):link;
    const status=r.snapshot?"只读快照":"公开讨论";
    make("span",initial(r.ownerName),top,"glyph").setAttribute("aria-hidden","true");
    if(home)make("span",status,top,"badge");
    const copy=make("div","",link,"copy");
    make("b",r.title,copy);
    if(home){
      make("p",r.lastText||"暂无消息",copy);
      const foot=make("div","",link,"row foot");
      make("small",r.ownerName+" 分享"+(r.snapshot?"":" · "+r.memberCount+" 人"),foot);
      make("time",stamp(r.lastAt),foot);
    }else{
      make("small",[r.ownerName,status,stamp(r.lastAt)].filter(Boolean).join(" · "),copy);
    }
  }
  el("empty").hidden=!!list.childElementCount;
  el("empty").textContent=filter?"没有匹配的群聊":"还没有加入群聊";
}
async function loadDirectory(){
  try{
    const result=await api(undefined,"/rooms");
    rooms=result.rooms;directoryReady=result.loggedIn;
    el("filter").disabled=!directoryReady;
    el("rooms").replaceChildren();
    el("empty").hidden=false;
    if(directoryReady)drawRooms();
    else{
      el("empty").textContent="登录后查看已加入的群聊。";
      make("a","登录 AgentRoam",el("empty")).href=login;
    }
  }catch(e){
    el("empty").hidden=false;el("empty").textContent="群聊加载失败";
    button(el("empty"),"重试",loadDirectory);
  }
}
el("filter").oninput=drawRooms;
el("invite").onsubmit=async e=>{
  e.preventDefault();
  const code=el("code").value.trim(),submit=el("invite").querySelector("button");
  if(submit.disabled)return;
  if(!code){el("inviteError").textContent="请输入群邀请码";return}
  submit.disabled=true;
  try{
    const r=await api({code},"/rooms");
    sessionStorage.setItem("code:"+r.token,code);
    location.assign("/s/"+r.token);
  }catch(e){el("inviteError").textContent=e.message;submit.disabled=false}
};
function quote(m){
  reply=m?.seq;clientId=undefined;
  el("quote").replaceChildren();
  if(m){
    make("span","回复 "+m.author+" · "+m.text.slice(0,40),el("quote"));
    button(el("quote"),"取消",()=>quote());
    draft.focus();
  }
}
function paint(m){
  let n=el("m"+m.seq);
  if(!n){n=make("article","",el("list"));n.id="m"+m.seq}
  const mine=state.me&&m.userId===state.me;
  n.replaceChildren();n.className=mine?"mine":"";
  const name=mine?"我":m.author;
  const member=state.joined&&!state.snapshot&&state.members.find(p=>p.id===m.userId);
  const avatar=make(member?"button":"span",initial(member?.name||m.author),n,"avatar");
  const content=make("div","",n,"content"),meta=make("div","",content,"meta");
  const sender=make(member?"button":"b",name,meta);
  if(member){
    sender.className="sender";
    for(const node of [avatar,sender]){
      node.type="button";node.ariaLabel="提及 "+member.name;
      node.onclick=()=>mentionMember(member.id);
    }
  }else avatar.setAttribute("aria-hidden","true");
  if(m.created)make("time",stamp(m.created),meta).title=new Date(m.created).toLocaleString();
  if(m.target==="m:"+state.me)make("small","提到了你",meta);
  if(!m.draft&&state.joined&&!state.snapshot)button(meta,"回复",()=>quote(m));
  const bubble=make("div","",content,"bubble");
  if(m.reply)make("div","↳ "+(lines.get(m.reply)?.text||"引用消息").slice(0,80),bubble,"quote");
  messageBody(bubble,board.publicText(m));
  if(!m.draft&&state.joined&&!state.snapshot&&board.decorate(m,meta,content))return;
  if(m.status)make("small",labels[m.status]||m.status,content);
  if(m.status==="waiting"&&state.admin)for(const allow of [true,false]){
    button(content,allow?"同意本次调用":"拒绝",async()=>{
      if(allow&&!confirm("允许此请求在原会话执行？后续公开回复对持有链接的人可见。"))return;
      try{await api({op:"decide",seq:m.seq,allow});await refresh()}catch(e){show(e)}
    });
  }
}
const roster=el("roster"),drawer=matchMedia("(max-width:1080px)");
const board=createTaskBoard();
let collapsed=false;
function hideRoster(){
  board.clear();
  roster.close();
  el("openRoster").hidden=true;
  el("people").replaceChildren();
}
function layoutRoster(){
  roster.close();
  if(stopped||!state?.joined||state.snapshot)return;
  if(!drawer.matches&&!collapsed)roster.show();
  el("openRoster").hidden=roster.open;
}
drawer.onchange=layoutRoster;
function showRoster(){
  collapsed=false;
  if(!roster.open){
    if(drawer.matches)roster.showModal();
    else { roster.show();el("openRoster").hidden=true }
  }
}
el("openRoster").onclick=showRoster;
el("closeRoster").onclick=()=>{
  collapsed=!drawer.matches;
  roster.close();
  el("openRoster").hidden=false;
};
roster.onclick=e=>{
  if(drawer.matches&&e.target===roster&&e.clientX<roster.getBoundingClientRect().left)roster.close();
};
function mentionMember(id){
  const target=targets.find(t=>t.id==="m:"+id);
  if(!target||stopped||!state.joined||state.snapshot)return;
  if(drawer.matches)roster.close();
  mentionQuery();
  pick(target);
}
const manage=el("manage");
manage.onclick=()=>{
  const editing=manage.getAttribute("aria-pressed")!=="true";
  manage.setAttribute("aria-pressed",String(editing));
  manage.textContent=editing?"完成":"管理";
  for(const action of roster.querySelectorAll(".remove"))action.hidden=!editing;
};
function members(s){
  updateTargets(s);
  el("people").replaceChildren();
  if(!s.joined||s.snapshot)return hideRoster();
  manage.hidden=!s.admin;
  if(!drawer.matches&&!roster.open&&!collapsed)roster.show();
  el("openRoster").hidden=!drawer.matches&&!collapsed;
  for(const m of s.members){
    const row=make("div","",el("people"),"row");
    const person=button(row,"",()=>mentionMember(m.id));
    person.className="person";person.title="提及 @"+m.name;
    make("span",initial(m.name),person,"avatar").setAttribute("aria-hidden","true");
    make("b",m.name,person);
    if(m.id===s.me)make("small","我",person);
    const count=button(row,"发起 0 项",()=>board.byMember(m.id));
    count.classList.add("member-count");count.dataset.member=m.id;
    if(m.id!==s.me&&s.admin){
      const remove=button(row,"移除",async()=>{
        if(!confirm("移除成员 "+m.name+"？"))return;
        try{await api({op:"remove",userId:m.id});await refresh()}catch(e){show(e)}
      });
      remove.classList.add("remove");remove.ariaLabel="移除 "+m.name;
      remove.hidden=manage.getAttribute("aria-pressed")!=="true";
    }
  }
}
function setThreadTitle(text){
  const title=el("title");
  if(title.textContent===text)return;
  title.textContent=text;
  title.title=text;
}
function configure(s){
  setThreadTitle(s.title);
  el("hint").textContent=s.snapshot?"只读快照":(s.joined?s.members.length+" 位成员 · 公开讨论":"只读预览 · 加入后可发言")+(Date.now()-s.updated>45000?" · 来源暂离线":"");
  el("snapshot").hidden=!s.snapshot;
  el("enter").hidden=s.joined||s.snapshot;
  el("locked").hidden=!s.locked;
  el("joinCode").required=s.locked;
  el("join").textContent=s.loggedIn?"加入群聊":"登录并加入";
  el("register").hidden=s.loggedIn;el("register").href="/register?next="+next;
  el("compose").hidden=!s.joined||s.snapshot;
}
// Older hosts returned the dispatched request as a second user bubble. Keep the
// member's original row, including its approval status and reply anchor.
function isLegacyEcho(m,previous){
  return m.author==="分享者"&&!m.userId&&!m.status&&previous?.status==="queued"&&
    previous.text===m.text&&m.created>=previous.created&&m.created-previous.created<60000;
}
let events,online=false,lastSignal=0,revision=0,retryAt=0;
const previews=new Map();
function discard(id){
  const m=previews.get(id);
  if(!m)return;
  clearTimeout(m.timer);el("m"+m.seq)?.remove();previews.delete(id);
}
function preview(m){
  const bottom=feed.scrollHeight-feed.clientHeight-feed.scrollTop<120;
  const last=lines.get(after);
  if(!m.text||last&&last.author===m.author&&!last.userId&&
      (m.text.startsWith(last.text)||last.text.startsWith(m.text))){discard(m.id);return}
  const seq="draft-"+m.id;
  const old=previews.get(m.id);
  clearTimeout(old?.timer);
  const draft={...m,seq,draft:true,timer:setTimeout(()=>discard(m.id),30000)};
  previews.set(m.id,draft);paint(draft);
  if(bottom)feed.scrollTop=feed.scrollHeight;
}
function disconnect(){
  events?.close();events=undefined;online=false;
  for(const id of previews.keys())discard(id);
}
function fallback(){
  disconnect();retryAt=Date.now()+3000;
  void refresh(true);
}
function stream(){
  if(events||stopped||home||!state||state.snapshot||document.hidden||!("EventSource" in window))return;
  const source=new EventSource("/api"+path+"?after="+(recheckFrom?recheckFrom-1:after));
  events=source;lastSignal=Date.now();
  for(const type of ["room","draft","pulse"])source.addEventListener(type,e=>{
    if(events!==source)return;
    lastSignal=Date.now();
    try{
      if(type==="room"){
        online=true;revision++;
        void apply(JSON.parse(e.data)).catch(fallback);
      }else if(type==="draft"&&online)preview(JSON.parse(e.data));
    }catch{fallback()}
  });
  source.onerror=()=>{if(events===source)fallback()};
}
async function refresh(force=false){
  if(loading||stopped)return;
  loading=true;
  try{
    // Sequence numbers do not change when the host extends a streamed answer.
    // Re-read the active tail, backing off once it has stopped changing.
    const now=Date.now();
    const generation=revision;
    const check=recheckFrom>0&&(force||now-lastChange<45000||now-lastCheck>=30000);
    const s=await api(undefined,path,check?recheckFrom-1:after);
    if(generation!==revision||stopped)return;
    if(check)lastCheck=now;
    await apply(s);
  }catch(e){show(e);if(stopped)disconnect()}finally{loading=false}
}
async function apply(s){
    const old=state,now=Date.now();
    if(old&&(old.me!==s.me||old.loggedIn!==s.loggedIn)){location.reload();return}
    const bottom=!after||feed.scrollHeight-feed.clientHeight-feed.scrollTop<120;
    state=s;
    configure(s);
    if(!old&&directoryReady)drawRooms();
    if(!s.snapshot&&!s.joined&&s.loggedIn&&sessionStorage.getItem(intent)!==null){
      const code=sessionStorage.getItem(intent);
      sessionStorage.removeItem(intent);
      el("joinCode").value=code;
      try{await api({op:"join",code});location.reload();return}catch(e){show(e)}
    }
    if(!old||JSON.stringify([s.members,s.agents,s.joined,s.admin,s.snapshot])!==JSON.stringify([old.members,old.agents,old.joined,old.admin,old.snapshot]))members(s);
    for(const u of s.updates){
      const m=lines.get(u.seq);
      if(m&&m.status!==u.status){m.status=u.status;paint(m)}
    }
    let changed=false;
    for(const m of s.messages){
      const known=lines.get(m.seq);
      if(m.seq>after){
        after=m.seq;
        const echo=isLegacyEcho(m,lastMessage);
        lastMessage=m;
        if(echo)continue;
      }else if(!known||known.text===m.text&&known.status===m.status)continue;
      if(!m.userId&&!m.status){
        for(const d of previews.values())if(d.author===m.author&&
          (m.text.startsWith(d.text)||d.text.startsWith(m.text)))discard(d.id);
      }
      lines.set(m.seq,m);paint(m);changed=true;
      if(!s.snapshot&&!m.status&&!m.userId&&m.author!=="分享者")recheckFrom=m.seq;
    }
    if(s.joined&&!s.snapshot)board.sync(s.taskVersion||0);
    if(changed)lastChange=now;
    if(bottom&&changed)feed.scrollTop=feed.scrollHeight;
    // Never overlap a full page or pagination could keep returning it forever.
    if(s.messages.length===100&&recheckFrom<=s.messages[0].seq)recheckFrom=0;
    if(s.messages.length===100&&!online)setTimeout(()=>refresh(),0);
}
el("enter").onsubmit=async e=>{
  e.preventDefault();
  const code=el("joinCode").value.trim();
  if(!state.loggedIn){sessionStorage.setItem(intent,code);location.assign(login);return}
  el("join").disabled=true;
  try{await api({op:"join",code});location.reload()}
  catch(e){show(e);el("join").disabled=false}
};
el("register").onclick=()=>sessionStorage.setItem(intent,el("joinCode").value.trim());
el("compose").onsubmit=async e=>{
  e.preventDefault();
  if(!draft.value.trim()||el("send").disabled||!state.joined||state.snapshot)return;
  if(!choices.hidden&&tokenStart>=0){show(Error("请先选择提及对象，或按 Esc 关闭候选列表"));draft.focus();return}
  const text=(selected?.agent?"@"+selected.name+" ":"")+draft.value.trim();
  if(text.length>10000){show(Error("消息和提及合计不能超过 10000 个字符"));return}
  closePicker();el("send").disabled=true;
  clientId??=crypto.randomUUID();
  const id=clientId;
  try{
    await api({op:"send",id,target:selected?.id,reply,text});
    if(clientId===id){draft.value="";selectTarget();quote()}
    el("error").textContent="";
    await refresh();feed.scrollTop=feed.scrollHeight;
  }catch(e){show(e)}finally{el("send").disabled=false}
};
// Preserve the bottom edge when the composer grows, without taking over history browsing.
if(!home){
  let pinned=true;
  feed.addEventListener("scroll",()=>{pinned=feed.scrollHeight-feed.clientHeight-feed.scrollTop<24});
  new ResizeObserver(()=>{if(pinned)feed.scrollTop=feed.scrollHeight}).observe(feed);
}
void loadDirectory();
if(home){
  document.title="我的群聊 · AgentRoam";
  if(location.hash==="#invite")el("code").focus();
}else{
  const key="code:"+path.split("/").pop();
  el("joinCode").value=sessionStorage.getItem(key)||"";sessionStorage.removeItem(key);
  const resume=async()=>{await refresh(true);stream()};
  void resume();
  document.addEventListener("visibilitychange",()=>{if(document.hidden)disconnect();else void resume()});
  window.addEventListener("pagehide",disconnect);
  window.addEventListener("pageshow",e=>{if(e.persisted)void resume()});
  setInterval(()=>{
    if(document.hidden||stopped||state?.snapshot)return;
    if(events&&Date.now()-lastSignal>35000){fallback();return}
    if(!online){
      void refresh(true);
      if(Date.now()>=retryAt)stream();
    }
  },1800);
}
`;
