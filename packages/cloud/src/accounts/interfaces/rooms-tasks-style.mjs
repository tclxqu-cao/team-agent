export const taskStyles = `
:root{
  --wait:light-dark(#965511,#ffce8e);--work:light-dark(#3064b2,#9ebcff);--done:light-dark(#217659,#8fddbd);
}
#roster{
  width:clamp(350px,28vw,420px);padding-inline:0;overflow-wrap:anywhere;scrollbar-width:thin;
}
#roster.member-view{width:310px}
#roster .roster-head{padding:0 12px 0 18px;min-height:54px;gap:6px;z-index:2;border-bottom:1px solid var(--edge)}
.task-tabs{display:flex;gap:clamp(12px,1.45vw,22px);align-self:stretch;flex:1}
.task-tabs button{font-size:14px;padding:0;border-radius:0;color:var(--sub);position:relative;white-space:nowrap}
.task-tabs button[aria-pressed=true]{color:var(--accent);font-weight:650}
.task-tabs button[aria-pressed=true]:after{content:"";position:absolute;inset:auto 0 -1px;height:3px;background:var(--accent);border-radius:3px}
#itemsTab.has-tasks:before{content:"";position:absolute;right:-7px;top:16px;width:6px;height:6px;border-radius:50%;background:#dc903b}
#backToBoard,#newTask{color:var(--accent);padding-inline:5px}
#openRoster:not([hidden]),#closeRoster{display:inline-flex;align-items:center;justify-content:center;margin-left:auto}
#memberPanel,#taskPanel{padding:16px 18px 24px}
#memberPanel h2{margin:0 auto 0 0}
#people .person{min-width:0}
.member-count{font-size:12px;white-space:nowrap;color:var(--accent)}
#boardError{color:var(--danger);font-size:13px;padding:10px 16px}
#boardError:empty{display:none}
.task-btn,.task-chip,.task-group,.task-controls,.task-row,.task-segment{min-width:0}
.task-btn{font-size:13px;min-height:34px;line-height:1.5;padding:6px 10px;border-radius:8px}
.task-btn.primary{font-size:13px;min-height:36px;padding:6px 12px}
.task-btn.quiet{color:var(--accent);padding-inline:4px}
.task-btn.outline,.task-segment .task-btn[aria-pressed=true]{border:1px solid var(--edge);background:var(--paper)}
.task-btn.outline:hover,.task-row:hover{border-color:var(--accent);color:var(--accent)}
.task-btn.push,#taskPanel .push{margin-left:auto}
.task-segment{padding:3px;gap:2px;border-radius:10px;background:var(--soft)}
.task-segment button{border:1px solid transparent;min-height:29px;padding:4px 10px;white-space:nowrap}
.task-segment button[aria-pressed=true]{font-weight:650;color:var(--accent);box-shadow:0 1px 4px #132d3b12}
.task-counts{margin:14px 0;justify-content:space-between;gap:2px;flex-wrap:wrap}
.task-counts button{font-size:12px;padding:4px;min-height:29px}
.task-counts button[aria-pressed=true],.member-filter{background:var(--tint);color:var(--accent)}
.member-filter{margin-top:12px}
.task-state,.task-counts .task-btn:not(.all){display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.task-state{color:var(--sub);font-size:12px;flex:none}
.task-state:before,.task-counts .task-btn:not(.all):before{content:"";width:6px;height:6px;background:var(--dot,var(--sub));border-radius:50%;flex:none}
.wait{--dot:var(--wait)}.run{--dot:var(--work)}.done{--dot:var(--done)}
.task-state{color:var(--dot,var(--sub))}
.task-group{width:100%;display:flex;align-items:center;gap:8px;text-align:left;margin:15px 0 8px;padding:0;font-size:14px}
.task-group .avatar{height:27px;width:27px;font-size:13px;border-radius:9px}
.task-group small,.task-row small{font-size:12px;font-weight:400;white-space:nowrap}
.task-group b,.task-row b,.task-meta small:first-child,.task-chip>span:first-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.task-row{display:block;width:100%;text-align:left;margin-bottom:9px;padding:12px 13px;border:1px solid var(--edge);border-radius:12px;box-shadow:var(--shadow)}
.task-row b{font-size:14px;flex:1;display:block}
.task-row .task-meta{margin-top:7px;gap:6px;color:var(--sub)}
.task-meta small:first-child{flex:1}
.task-row .task-wait{margin-top:8px;display:block;color:var(--wait);padding:5px 9px;border-radius:6px;white-space:normal;background:color-mix(in srgb,var(--wait) 8%,var(--paper))}
.task-meta progress,.task-steps progress{appearance:none;border:0;background:var(--edge);height:6px;accent-color:var(--accent);width:54px;border-radius:4px;overflow:hidden}
#taskPanel progress::-webkit-progress-bar{background:var(--edge)}
#taskPanel progress::-webkit-progress-value{background:var(--dot,var(--accent))}
#taskPanel progress::-moz-progress-bar{background:var(--dot,var(--accent))}
.task-steps{margin-top:10px}
.task-chip>span:last-child{white-space:nowrap;flex:none}
.task-option-summary{display:block;margin-top:4px}
.task-chip>span:first-child{min-width:0}
.task-actions p,.task-event p{white-space:pre-wrap}
.task-form .quote{max-height:100px;overflow:auto}
.task-row.wait{border-color:color-mix(in srgb,var(--wait) 24%,var(--edge))}
.task-steps progress{flex:1}
.task-controls{flex-wrap:wrap;margin:8px 0 0;gap:6px}
.task-controls:empty{display:none}
.task-chip{display:flex;gap:7px;align-items:center;max-width:100%;margin-top:6px;min-height:28px;padding:3px 9px;border:1px solid var(--edge);color:var(--accent);background:var(--paper);font-size:12px}
.mine .task-chip,.mine .task-ballot{margin-left:auto}
.task-focus .bubble{outline:2px solid var(--accent);outline-offset:3px}
#taskPanel .task-title{margin:12px 0 8px;font-size:18px}
.task-actions,.task-ballot{border-radius:12px;padding:12px;font-size:14px}
.task-actions{margin:14px 0;background:var(--soft)}
.task-ballot{margin-top:8px;background:var(--paper);border:1px solid var(--edge);width:min(100%,420px)}
.task-actions .task-ballot{margin:0;padding:0;border:none;background:none}
.task-ballot p{margin:6px 0;white-space:pre-wrap}
.task-ballot .row{justify-content:space-between;flex-wrap:wrap}
.task-ballot .option{width:100%;display:block;text-align:left;border:1px solid var(--edge);margin:6px 0;padding:10px;white-space:pre-wrap}
.task-ballot .option[aria-pressed=true]{color:var(--accent);background:var(--tint);border-color:var(--accent)}
.task-result{padding:12px;border:1px solid var(--edge);border-radius:10px;max-height:35dvh;overflow:auto;font-size:14px}
.task-result ul,.task-result ol{padding-left:20px}
.task-result pre{white-space:pre-wrap}
.task-event{border-left:1px solid var(--edge);padding:0 0 18px 16px;margin-left:5px;position:relative}
.task-event:before{content:"";position:absolute;top:6px;left:-5px;width:7px;height:7px;border:1px solid var(--accent);border-radius:50%;background:var(--paper);box-shadow:0 0 0 3px var(--paper)}
.task-event:last-child{border-left-color:transparent}
.task-event:last-child:before{background:var(--accent)}
.task-event .row{font-size:13px;flex-wrap:wrap;gap:5px}
.task-event time{margin-left:auto;font-size:12px}
.task-event p{font-size:13px;color:var(--sub);margin-top:4px;white-space:pre-wrap}
.task-form h2{margin-top:0}
.task-form label{display:block;font-size:13px;margin:14px 0;min-width:0;color:var(--sub)}
.task-form label:has([type=checkbox]){display:flex;align-items:center;gap:8px}
.task-form label input[type=checkbox]{width:17px;height:17px;accent-color:var(--accent);flex:none;margin:0}
.task-form input,.task-form textarea,.task-form select{display:block;margin-top:5px;width:100%;padding:8px 10px;font:inherit;font-size:15px;color:var(--ink);border-radius:9px;border:1px solid var(--edge);background:var(--paper)}
.task-form select{min-height:44px}
.task-form textarea{min-height:84px}
.task-form textarea:focus{border-color:var(--accent)}
.task-form .primary{margin-top:16px;width:100%}
@media(max-width:1280px){.shortcut{display:none}#send{margin-left:auto}#taskPanel{padding-inline:14px}}
@media(max-width:1080px){
  #roster,#roster.member-view{width:min(420px,100vw);max-width:100vw;max-height:100dvh}
  .task-tabs{gap:20px}
  .task-btn,.task-btn.primary{min-height:40px}
  .task-counts .task-btn{min-height:35px}
  .task-form input,.task-form textarea,.task-form select{font-size:16px}
}
@media(max-width:400px){
  .task-segment button{padding-inline:7px}
  #roster .roster-head{padding-inline:12px}
  .task-tabs{gap:15px}
  #compose>.row{gap:4px}
  #compose button{font-size:13px;padding-inline:8px}
  .task-row{padding:10px}
}
`;
