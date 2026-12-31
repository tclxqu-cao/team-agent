// The sharing protocol accepts one explicit target. A typed name alone must never dispatch a job.
export const mentionPicker = String.raw`
const draft=el("draft"), choices=el("choices"), trigger=el("mention");
let targets=[], selected, matches=[], cursor=0, tokenStart=-1;
function closePicker(){
  choices.hidden=true;
  draft.removeAttribute("aria-activedescendant");
  trigger.setAttribute("aria-expanded","false");
}
function memberPrefix(){
  return selected&&!selected.agent?"@"+selected.name+" ":"";
}
function selectTarget(target){
  const previous=memberPrefix();
  if(previous&&draft.value.startsWith(previous))draft.setRangeText("",0,previous.length,"preserve");
  selected=target;
  clientId=undefined;
  const box=el("target");
  box.replaceChildren();
  if(target&&!target.agent){
    draft.setRangeText(memberPrefix(),0,0,"preserve");
    if(!draft.selectionStart)draft.setSelectionRange(memberPrefix().length,memberPrefix().length);
  }else if(target){
    const chip=make("button","@"+target.name+"  ×",box,"selected");
    chip.type="button";chip.ariaLabel="取消提及 "+target.name;
    chip.onclick=()=>{selectTarget();draft.focus()};
    make("small",state.admin?"将调用原会话 Agent":"需分享者批准后调用",box);
  }
}
function updateTargets(s){
  targets=[
    ...s.agents.map(a=>({id:"a:"+a.id,name:a.name,agent:true})),
    ...s.members.map(m=>({id:"m:"+m.id,name:m.name,agent:false}))
  ];
  if(selected){
    const current=targets.find(t=>t.id===selected.id);
    if(!current){
      selectTarget();
      show(Error("提及对象已离开，请重新选择"));
    }else if(current.name!==selected.name)selectTarget(current);
  }
  if(!choices.hidden)openPicker();
}
function pick(item){
  if(tokenStart>=0)draft.setRangeText("",tokenStart,draft.selectionStart,"end");
  el("error").textContent="";
  selectTarget(item);
  closePicker();
  draft.focus();
}
function highlight(){
  Array.from(choices.children).forEach((option,i)=>option.setAttribute("aria-selected",String(i===cursor)));
  const active=choices.children[cursor];
  if(active){
    draft.setAttribute("aria-activedescendant",active.id);
    active.scrollIntoView({block:"nearest"});
  }
}
function mentionQuery(){
  const before=draft.value.slice(0,draft.selectionStart);
  const token=/(?:^|[^\w@])[@＠]([^\s@＠]*)$/.exec(before);
  tokenStart=token?before.length-token[1].length-1:-1;
  return token?.[1].toLowerCase()||"";
}
function openPicker(manual=false){
  const query=mentionQuery();
  if(!manual&&tokenStart<0)return closePicker();
  matches=targets.filter(t=>(t.name+(t.agent?" Agent":"")).toLowerCase().includes(query));
  cursor=0;
  choices.replaceChildren();
  choices.hidden=false;trigger.setAttribute("aria-expanded","true");
  draft.removeAttribute("aria-activedescendant");
  if(!matches.length){make("div","没有匹配的成员或 Agent",choices,"notice");return}
  matches.forEach((t,i)=>{
    const option=make("button","@"+t.name,choices,"row");
    option.type="button";option.id="option"+i;option.role="option";option.tabIndex=-1;
    make("small",t.agent?(state.admin?"Agent":"需分享者批准"):t.id==="m:"+state.me?"自己":"成员",option);
    option.onclick=()=>pick(t);
  });
  highlight();
}
trigger.onclick=()=>{draft.focus();if(choices.hidden)openPicker(true);else closePicker()};
choices.onmousedown=e=>e.preventDefault();
document.addEventListener("pointerdown",e=>{
  if(!choices.contains(e.target)&&!trigger.contains(e.target)&&!el("send").contains(e.target))closePicker();
});
draft.oninput=e=>{
  clientId=undefined;
  if(memberPrefix()&&!draft.value.startsWith(memberPrefix()))selectTarget();
  if(!e.isComposing)openPicker();
};
draft.oncompositionend=()=>openPicker();
draft.onkeydown=e=>{
  if(e.isComposing||e.keyCode===229)return;
  if(!choices.hidden){
    if(e.key==="Escape"){e.preventDefault();closePicker();return}
    if(e.key==="ArrowDown"||e.key==="ArrowUp"){
      e.preventDefault();
      if(matches.length){cursor=(cursor+(e.key==="ArrowDown"?1:-1)+matches.length)%matches.length;highlight()}
      return;
    }
    if(e.key==="Enter"&&!e.shiftKey){
      e.preventDefault();if(matches[cursor])pick(matches[cursor]);return;
    }
    if(["ArrowLeft","ArrowRight","Tab","Home","End"].includes(e.key))closePicker();
  }
  if(e.key==="Enter"&&!e.shiftKey&&matchMedia("(pointer:fine)").matches){
    e.preventDefault();el("compose").requestSubmit();
  }
};
`;
