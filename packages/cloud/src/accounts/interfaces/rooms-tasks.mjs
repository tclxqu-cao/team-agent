// Embedded into the nonce-protected room page alongside the message and mention renderers.
export const taskBoard = String.raw`
function createTaskBoard(){
  const panel=el("taskPanel"),error=el("boardError"),items=new Map(),results=new Map(),folded=new Set();
  const selections=new Map();
  const choiceInstruction="请在最终回复末尾提供一个以三个反引号和 task-choice 开头的代码块，每行一个方案名称，共 2 到 6 个不同选项，每项不超过 160 字。";
  const titles={board:"任务看板",items:"交互物",people:"群成员"};
  const status={pending:"待接手",waiting:"待批准",approved:"待接收",queued:"已派发",running:"执行中",
    input:"待原会话处理",choice:"待确认",completed:"已完成",rejected:"已拒绝",failed:"失败",cancelled:"已取消",interrupted:"已中断"};
  const groups={all:"全部",wait:"待处理",run:"进行中",done:"已完成",stop:"已停止"};
  const bucket=t=>["waiting","input","choice"].includes(t.status)?"wait":
    ["approved","pending","queued","running"].includes(t.status)?"run":t.status==="completed"?"done":"stop";
  const canDecide=t=>state.admin||t.from===state.me;
  const mine=t=>t.status==="pending"?t.target==="m:"+state.me:
    t.status==="choice"?canDecide(t):["waiting","input"].includes(t.status)&&state.admin;
  const key=t=>"#"+t.seq,who=t=>t.from===state.me?"我":t.author;
  const names=id=>state.members.find(m=>m.id===id)?.name||itemsList().find(t=>t.from===id)?.author||"已离群成员";
  const itemsList=()=>Array.from(items.values()).sort((a,b)=>b.version-a.version);
  let tab="board",mode="from",filter="all",person="",detail,editing=false,version=0,wanted=0;
  let fetching=false,historyRequest=0,previousScroll=0,retry,busy=false;
  const row=(node,cls="")=>make("div","",node,"row "+cls);
  const act=(node,label,handler,cls="")=>{
    const b=button(node,label,handler);
    b.className="task-btn "+cls;
    return b;
  };
  const pressed=(b,active)=>b.setAttribute("aria-pressed",String(active));
  const showError=e=>{
    error.textContent=e.message||String(e);
    if(!roster.open)show(e);
  };
  function badge(node,t){make("span",status[t.status],node,"task-state "+bucket(t))}
  function steps(node,t){
    if(!t.total)return;
    const bar=make("progress","",node);
    bar.max=t.total;bar.value=t.done;
    bar.ariaLabel="已完成 "+t.done+" 步，共 "+t.total+" 步";
    make("small",t.done+"/"+t.total+" 步",node);
  }
  function jump(seq){
    const target=el("m"+seq);
    if(!target)return showError(Error("原消息尚未加载，请稍后重试"));
    if(drawer.matches)roster.close();
    target.scrollIntoView({block:"center"});
    target.classList.add("task-focus");
    setTimeout(()=>target.classList.remove("task-focus"),2000);
  }
  function open(t){
    if(!detail)previousScroll=roster.scrollTop;
    editing=false;detail=t.seq;error.textContent="";
    if(tab==="people")tab="board";
    showRoster();draw();roster.scrollTop=0;
  }
  function back(){
    detail=undefined;editing=false;error.textContent="";draw();roster.scrollTop=previousScroll;
  }
  function switchTab(name){
    tab=name;person="";filter="all";folded.clear();previousScroll=0;back();
  }
  for(const name of Object.keys(titles))el(name+"Tab").onclick=()=>switchTab(name);
  el("backToBoard").onclick=back;
  el("newTask").onclick=()=>create();
  async function submit(data,onSaved){
    if(busy)return;
    busy=true;error.textContent="";
    try{
      await api(data);
      if(stopped)return;
      onSaved?.();
      await refresh();
      await sync(wanted,true);
    }catch(e){showError(e);void refresh()}finally{busy=false}
  }
  const update=(t,change,onSaved)=>submit({op:"task",seq:t.seq,version:t.version,change},onSaved);
  function approval(node,t){
    for(const allow of [true,false]){
      act(node,allow?"同意本次调用":"拒绝",()=>{
        if(allow&&!confirm("允许此请求在原会话执行？后续公开回复对持有链接的人可见。"))return;
        void submit({op:"decide",seq:t.seq,allow});
      },allow?"primary":"quiet");
    }
  }
  function ballot(node,t){
    const card=make("div","",node,"task-ballot");
    const top=row(card);make("strong","方案确认 "+key(t),top);badge(top,t);
    make("p",t.summary,card);
    if(t.status!=="choice"){
      for(const [i,option] of t.options.entries())make("small",(t.selected===i?"✓ ":"")+option,card,"task-option-summary");
      return;
    }
    const enabled=canDecide(t);
    card.dataset.task=String(t.seq);
    t.options.forEach((option,i)=>{
      const b=act(card,String.fromCharCode(65+i)+"  "+option,()=>{
        selections.set(t.seq,i);
        for(const view of document.querySelectorAll('.task-ballot[data-task="'+t.seq+'"]')){
          view.querySelectorAll(".option").forEach((other,j)=>pressed(other,j===i));
          view.querySelector(".primary").disabled=false;
        }
      },"option");
      pressed(b,selections.get(t.seq)===i);b.disabled=!enabled;
    });
    const foot=row(card);
    make("small",enabled?"选择一项后确认":"等待发起人或分享者确认",foot);
    const save=act(foot,"确认方案",()=>update(t,{action:"choose",index:selections.get(t.seq)}),"primary");
    save.disabled=!selections.has(t.seq);save.hidden=!enabled;
  }
  function publicText(m){
    if(items.has(m.seq)&&m.text.endsWith(choiceInstruction))
      return m.text.slice(0,-choiceInstruction.length)+"请提供 2 至 6 个备选方案，供群里确认。";
    const task=results.get(m.seq);
    if(!task?.options)return m.text;
    const block=/(?:^|\n)\x60{3}task-choice\r?\n([\s\S]*?)\r?\n\x60{3}(?:\r?\n|$)/;
    const match=block.exec(m.text);
    if(!match||JSON.stringify(match[1].split(/\r?\n/).map(s=>s.trim()))!==JSON.stringify(task.options))return m.text;
    return m.text.replace(block,"\n").trim()||"请查看备选方案";
  }
  function decorate(m,meta,content){
    const t=items.get(m.seq)||results.get(m.seq);
    if(!t){
      if(!m.target?.startsWith("a:"))button(meta,"转任务",()=>create(m));
      return false;
    }
    const chip=act(content,"",()=>open(t),"task-chip");
    make("span",key(t)+" "+t.title,chip);badge(chip,t);make("span","执行脉络 ›",chip);
    if(t.status==="waiting"&&state.admin)approval(row(content,"task-controls"),t);
    if((t.status==="choice"||t.selected!==undefined)&&m.seq===(t.resultSeq||t.seq))ballot(content,t);
    return true;
  }
  function taskRow(node,t){
    const card=act(node,"",()=>open(t),"task-row "+bucket(t));
    const head=row(card);
    make("small",key(t),head);
    make("b",t.title,head);badge(head,t);
    const meta=row(card,"task-meta");
    make("small",(mode==="things"||tab==="items"?who(t)+" → ":"")+t.executor+" 执行",meta);
    steps(meta,t);make("span","›",meta);
    if(tab==="items"&&t.decision){
      make("small",t.decision==="approved"?"已同意本次调用":"已拒绝本次调用",card,"notice");
    }
    if(bucket(t)==="wait"){
      const label=t.status==="input"?"请分享者在原会话处理":t.status==="choice"?
        (mine(t)?"等我确认方案":"等待发起人或分享者确认"):(state.admin?"等我批准本次调用":"等待分享者批准");
      make("small",label,card,"task-wait");
    }
  }
  function section(label,list,id,avatar){
    const toggle=act(panel,"",()=>{if(folded.has(id))folded.delete(id);else folded.add(id);draw()},"task-group");
    if(avatar)make("span",initial(avatar),toggle,"avatar");
    make("b",label,toggle);
    make("small",list.length+" 项",toggle);
    if(avatar)make("small","已完成 "+list.filter(t=>t.status==="completed").length+"/"+list.length,toggle,"push");
    make("span",folded.has(id)?"›":"⌄",toggle,avatar?"":"push");
    toggle.setAttribute("aria-expanded",String(!folded.has(id)));
    if(!folded.has(id))for(const t of list)taskRow(panel,t);
  }
  function boardView(){
    const top=row(panel),selector=row(top,"task-segment");
    for(const [value,label] of [["from","按发起人"],["things","按事项"]]){
      pressed(act(selector,label,()=>{mode=value;folded.clear();draw()}),mode===value);
    }
    act(top,"＋ 新任务",()=>create(),"outline push");
    if(person)act(panel,(state.me===person?"我":names(person))+"发起的任务  ×",()=>switchTab("board"),"member-filter");
    const all=itemsList().filter(t=>!person||t.from===person),counts=row(panel,"task-counts");
    for(const [id,label] of Object.entries(groups)){
      const n=id==="all"?all.length:all.filter(t=>bucket(t)===id).length;
      if(id==="stop"&&!n&&id!==filter)continue;
      pressed(act(counts,label+" "+n,()=>{filter=filter===id?"all":id;folded.clear();draw()},id),id===filter);
    }
    const list=all.filter(t=>filter==="all"||bucket(t)===filter);
    if(!list.length)make("p",all.length?"没有符合条件的任务":"暂无任务。可以新建任务，或将群消息转成任务。",panel,"notice");
    if(mode==="from"){
      const byPerson=new Map();
      for(const t of list){
        if(!byPerson.has(t.from))byPerson.set(t.from,[]);
        byPerson.get(t.from).push(t);
      }
      for(const [id,tasks] of byPerson)section(who(tasks[0])+"发起",tasks,"member:"+id,who(tasks[0]));
    }else{
      for(const id of ["wait","run","stop","done"]){
        const tasks=list.filter(t=>bucket(t)===id);
        if(tasks.length)section(groups[id],tasks,id);
      }
    }
  }
  function interactions(){
    const list=itemsList();
    const pending=list.filter(t=>bucket(t)==="wait"||t.status==="pending");
    const mineOnly=pending.filter(mine),waiting=pending.filter(t=>!mine(t));
    const handled=list.filter(t=>t.selected!==undefined||t.decision&&bucket(t)!=="wait"||t.status==="rejected");
    const results=list.filter(t=>t.result||t.resultSeq);
    if(mineOnly.length)section("待我处理",mineOnly,"mine");
    else make("p","暂无待我处理的请求",panel,"notice");
    if(waiting.length)section("等待他人",waiting,"others");
    if(handled.length)section("已处理",handled,"handled");
    make("h2","交付物 · "+results.length,panel);
    if(!results.length)make("p","还没有共享结果",panel,"notice");
    for(const t of results){
      const file=act(panel,"",()=>open(t),"task-row");
      make("b",t.title,file);make("small",key(t)+" · "+t.executor+" · 查看结果 ›",file);
    }
  }
  function field(form,label,type,value="",limit=2000){
    const wrap=make("label",label,form);
    const input=make(type==="textarea"||type==="select"?type:"input","",wrap);
    if(input.localName==="input")input.type=type;
    input.required=true;input.value=value;
    if(type==="text"||type==="textarea")input.maxLength=limit;
    return input;
  }
  function formShell(title){
    editing=true;error.textContent="";showRoster();draw();
    roster.scrollTop=0;
    const form=make("form","",panel,"task-form");
    make("h2",title,form);
    return form;
  }
  function saveButton(form,text,run){
    const save=make("button",text,form,"primary");
    form.onsubmit=async e=>{
      e.preventDefault();
      if(busy)return;
      save.disabled=true;
      try{await run()}finally{save.disabled=false}
    };
  }
  function create(m){
    detail=undefined;tab="board";previousScroll=0;
    const form=formShell(m?"从消息创建任务":"新建任务");
    const original=m?.text||draft.value.trim();
    if(m)make("p",m.author+" · "+original.slice(0,180),form,"quote");
    const title=field(form,"任务名称","text",original.split("\n")[0].slice(0,120),120);
    const target=field(form,"交给谁执行","select");
    make("option","选择成员或 Agent",target).value="";
    for(const p of targets){
      make("option",p.name+(p.agent?" · Agent":p.id==="m:"+state.me?" · 我":""),target).value=p.id;
    }
    target.value=m?.target||selected?.id||"";
    const desc=field(form,"任务说明或完成标准（可选）","textarea",original.length>120||original.includes("\n")?original:"",9700);
    desc.required=false;
    const hint=make("p","",form,"notice");
    const choose=field(form,"请 Agent 提供可选方案","checkbox");
    choose.required=false;
    target.onchange=()=>{
      const agent=target.value.startsWith("a:");
      choose.parentNode.hidden=!agent;
      hint.textContent="任务消息对持有分享链接的人可见。"+(agent?(state.admin?"将直接调用原会话 Agent。":"需分享者逐次批准。"):"");
    };
    target.onchange();
    let id=crypto.randomUUID();
    form.oninput=()=>{id=crypto.randomUUID()};
    saveButton(form,"创建并发到会话",async()=>{
      const p=targets.find(p=>p.id===target.value);
      if(!p||!title.value.trim())return showError(Error("请填写任务名称并选择执行人"));
      const parts=["@"+p.name+" "+title.value.trim(),desc.value.trim()];
      if(p.agent&&choose.checked)parts.push(choiceInstruction);
      const text=parts.filter(Boolean).join("\n");
      if(text.length>10000)return showError(Error("任务消息不能超过 10000 字"));
      await submit({op:"send",id,text,target:p.id,reply:m?.seq,task:{title:title.value.trim()}},()=>{
        switchTab("board");
        if(!m&&draft.value.trim()===original){draft.value="";selectTarget();quote()}
        if(drawer.matches)roster.close();
        feed.scrollTop=feed.scrollHeight;
      });
    });
    title.focus();
  }
  function edit(t,action){
    const form=formShell({offer:"提交备选方案",progress:"更新进度",finish:"提交结果",cancel:"取消任务"}[action]);
    make("p",t.title,form,"notice");
    let done,total,choices;
    if(action==="progress"){
      const pair=row(form);
      done=field(pair,"已完成步数","number",t.done??0);
      total=field(pair,"总步数","number",t.total??1);
      done.min=0;total.min=1;done.max=total.max=10000;
    }
    const note=field(form,{progress:"进展说明",finish:"交付内容或文档链接",offer:"需要确认的问题",cancel:"取消原因"}[action],"textarea");
    if(action==="offer"){
      choices=field(form,"每行一个方案，填写 2 至 6 项","textarea");
      make("small","由任务发起人或分享者确认。选择后完成任务。",form);
    }
    make("p","此记录仅群成员可见。",form,"notice");
    saveButton(form,"确认提交",async()=>{
      const change={action,note:note.value.trim()};
      if(!change.note)return showError(Error("请填写说明"));
      if(done){
        change.done=Number(done.value);change.total=Number(total.value);
        if(change.done>change.total)return showError(Error("已完成步数不能超过总步数"));
      }
      if(choices){
        change.options=choices.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
        if(change.options.length<2||change.options.length>6||new Set(change.options).size!==change.options.length||change.options.some(o=>o.length>160))
          return showError(Error("需要 2 至 6 个不同方案，每项最多 160 字"));
      }
      await update(t,change,()=>{editing=false;draw()});
    });
    note.focus();
  }
  function renderResult(t){
    if(!t.result&&!t.resultSeq)return;
    const head=row(panel);
    make("h2","交付物",head);
    if(t.resultSeq)act(head,"查看原文 ›",()=>jump(t.resultSeq),"push quiet");
    const text=t.result||lines.get(t.resultSeq)?.text;
    if(!text)return;
    const result=make("div","",panel,"task-result");
    messageBody(result,t.result?text:publicText(lines.get(t.resultSeq)));
    act(panel,"下载结果 .md",()=>{
      const url=URL.createObjectURL(new Blob([text],{type:"text/markdown;charset=utf-8"}));
      const link=document.createElement("a");
      link.href=url;link.download="任务-"+t.seq+".md";link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    },"quiet");
  }
  function detailView(t){
    const top=row(panel);
    make("small",key(t),top);badge(top,t);
    act(top,"定位原消息",()=>jump(t.reply||t.seq),"push quiet");
    make("h2",t.title,panel,"task-title");
    make("p",who(t)+" 发起  →  "+t.executor+" 执行",panel,"notice");
    if(t.total)steps(row(panel,"task-steps"),t);
    const actions=make("div","",panel,"task-actions");
    if(t.status==="choice")ballot(actions,t);
    else make("p",t.result&&t.summary==="提交结果 · "+t.result?"已提交结果":t.summary,actions);
    const manual=t.target.startsWith("m:")&&["pending","running"].includes(t.status);
    const executor=t.target==="m:"+state.me;
    const controls=row(actions,"task-controls");
    if(t.status==="waiting"&&state.admin)approval(controls,t);
    if(manual&&executor){
      act(controls,"更新进度",()=>edit(t,"progress"),"outline");
      act(controls,"提交结果",()=>edit(t,"finish"),"primary");
    }
    if(manual&&executor||t.status==="completed"&&!t.options&&(canDecide(t)||executor))
      act(controls,"提交方案",()=>edit(t,"offer"),"outline");
    if(canDecide(t)&&(manual||t.status==="choice"))act(controls,"取消任务",()=>edit(t,"cancel"),"quiet");
    if(t.selected!==undefined)for(const [i,option] of t.options.entries())
      make("small",(i===t.selected?"✓ ":"")+option,actions,"task-option-summary");
    renderResult(t);
    make("h2","执行脉络",panel);
    const list=make("div","",panel,"task-events");
    const request=++historyRequest;
    async function history(before){
      try{
        const data=await api(undefined,path,0,"&board=1&task="+t.seq+(before?"&before="+before:""));
        if(request!==historyRequest||stopped)return;
        const fragment=document.createDocumentFragment();
        if(data.events.length===100){
          const more=act(fragment,"加载更早的记录",()=>history(data.events.at(-1).id),"quiet");
          more.classList.add("older");
        }
        for(const e of data.events.reverse()){
          const event=make("div","",fragment,"task-event"),head=row(event);
          make("strong",e.actor===state.me?"我":e.name,head);
          badge(head,e);
          const when=new Date(e.created).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
          make("time",when,head);
          make("p",e.note,event);
        }
        if(before)list.querySelector(".older")?.replaceWith(fragment);
        else list.replaceChildren(fragment);
      }catch(e){if(request===historyRequest)showError(e)}
    }
    void history();
  }
  function draw(){
    historyRequest++;
    const sub=editing||!!detail;
    el("boardTabs").hidden=sub;
    el("backToBoard").hidden=!sub;
    el("backToBoard").textContent="‹ "+titles[tab];
    for(const name of Object.keys(titles))pressed(el(name+"Tab"),name===tab);
    panel.hidden=tab==="people"&&!sub;
    el("memberPanel").hidden=!panel.hidden;
    roster.classList.toggle("member-view",panel.hidden);
    panel.replaceChildren();
    if(editing||panel.hidden)return;
    if(detail&&items.has(detail))return detailView(items.get(detail));
    if(tab==="items")interactions();else boardView();
  }
  function counts(){
    let n=0;
    const issued=new Map();
    for(const t of items.values()){
      if(mine(t))n++;
      issued.set(t.from,(issued.get(t.from)||0)+1);
    }
    el("openRoster").textContent="看板"+(n?" · "+n:"");
    el("itemsTab").classList.toggle("has-tasks",n>0);
    for(const button of el("people").querySelectorAll(".member-count"))
      button.textContent="发起 "+(issued.get(button.dataset.member)||0)+" 项";
  }
  async function sync(target,force=false){
    wanted=Math.max(wanted,target);
    counts();
    if(fetching||stopped||!state.joined||state.snapshot||version>=wanted&&!force)return;
    fetching=true;clearTimeout(retry);
    try{
      let more;
      do{
        const data=await api(undefined,path,version,"&board=1");
        if(stopped||!state.joined||state.snapshot)return;
        if(!data.tasks.length)break;
        const pinned=feed.scrollHeight-feed.clientHeight-feed.scrollTop<120;
        let redraw=!detail;
        for(const task of data.tasks){
          items.set(task.seq,task);version=task.version;
          if(task.status!=="choice")selections.delete(task.seq);
          if(task.resultSeq)results.set(task.resultSeq,task);
          if(detail===task.seq)redraw=true;
          for(const seq of [task.seq,task.resultSeq])if(lines.has(seq))paint(lines.get(seq));
        }
        if(!editing&&redraw)draw();
        counts();
        if(pinned)feed.scrollTop=feed.scrollHeight;
        more=data.tasks.length===100;
      }while(more||version<wanted);
    }catch(e){
      showError(e);
      if(!stopped)retry=setTimeout(()=>sync(wanted,true),4000);
    }finally{fetching=false}
  }
  function clear(){
    clearTimeout(retry);historyRequest++;
    items.clear();results.clear();selections.clear();version=wanted=0;detail=undefined;editing=false;
    panel.replaceChildren();error.textContent="";
  }
  draw();
  return { sync,decorate,clear,publicText,byMember(id){switchTab("board");mode="from";person=id;draw()} };
}
`;
