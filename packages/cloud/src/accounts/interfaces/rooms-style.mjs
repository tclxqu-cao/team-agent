export const roomStyles = `
:root{
  --width:820px;--shadow:0 5px 22px #162f2a0a;
  --sub:color-mix(in srgb,var(--ink) 72%,var(--paper));
  --accent:color-mix(in srgb,var(--base) 72%,var(--ink));
  --tint:color-mix(in srgb,var(--base) 11%,var(--paper));
  --soft:color-mix(in srgb,var(--base) 5%,var(--paper))
}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.65 system-ui,"PingFang SC","Noto Sans SC",sans-serif;height:100vh;height:100dvh;display:flex;flex-direction:column}
body.home{height:auto;min-height:100dvh;background:radial-gradient(ellipse at 90% 0%,color-mix(in srgb,var(--base) 13%,transparent),transparent 53%),var(--bg)}
main{display:flex;flex:1;min-height:0}
#thread{min-width:0;flex:1;display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr) auto}
.wrap{width:min(100% - 40px,var(--width));margin-inline:auto}
header,nav{background:var(--paper);border-bottom:1px solid var(--edge);position:relative;z-index:2}
header{padding:12px 0}
header .wrap{display:flex;align-items:center;gap:18px}
#title{flex:1;min-width:0;margin:0;font-size:16px;font-weight:600;line-height:24px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav{padding:max(12px,env(safe-area-inset-top)) 4vw 12px}
nav,.row,.brand,.link,.info,.meta,.tool,.search,.glyph{display:flex;align-items:center;gap:9px}
.brand{letter-spacing:-.6px;font-size:18px;font-weight:730;color:inherit;text-decoration:none;margin-right:auto}
/* Keep the native menu and a full touch target without a boxed control. */
.skin-picker{position:relative;display:flex;align-items:center;gap:7px;min-height:44px;padding:0 8px;color:var(--ink);font-size:13px;font-weight:550;white-space:nowrap;border-radius:9px}
.skin-picker:before{content:"";width:9px;height:9px;border-radius:50%;background:var(--base)}
.skin-picker:after{content:"";width:6px;height:6px;border:solid var(--sub);border-width:0 1.5px 1.5px 0;transform:translateY(-2px) rotate(45deg)}
#skin{position:absolute;inset:0;width:100%;height:100%;margin:0;padding:0;border:0;opacity:0;cursor:pointer;font-size:16px}
.skin-picker:has(:focus-visible) #skinName{text-decoration:underline;text-underline-offset:4px}
@media(hover:hover){.skin-picker:hover{background:var(--soft)}}
svg{flex:none;vertical-align:middle}
.logo,.avatar{display:grid;place-items:center;width:32px;height:32px;flex:none;border-radius:11px;background:linear-gradient(135deg,#a7f5d5,#4fcca0);color:#093e31}
.logo:before{content:"";width:12px;height:12px;border-radius:50%;background:currentColor}
h1,h2,p{margin:0}
h1{font-size:21px;line-height:1.4;overflow-wrap:anywhere}
h2{font-size:16px;margin:24px 0 12px}
a{color:var(--accent);text-underline-offset:3px}
.link,.room{text-decoration:none;font-weight:550}
.link,.info,button,input{font-size:14px}
.info,small,.meta,time,#quote,.notice{font-size:13px;color:var(--sub)}
.info{flex-wrap:wrap;gap:6px 14px}
#hint{display:flex;align-items:center;gap:7px}
#hint:before{content:"";background:var(--accent);width:7px;height:7px;border-radius:50%}
#choices{position:absolute;border:1px solid var(--edge);border-radius:14px;background:var(--paper);box-shadow:0 10px 38px #102b2820;padding:6px;overflow:auto;max-height:min(290px,36dvh);z-index:3;width:min(310px,88vw)}
#feed{overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable both-edges}
#list{padding:24px 0;overflow-wrap:anywhere}
article{display:flex;gap:12px;margin-bottom:24px}
article:last-child{margin-bottom:0}
article.mine{flex-direction:row-reverse}
.avatar{background:var(--tint);color:var(--accent);font-weight:650}
.content{min-width:0;max-width:calc(100% - 44px)}
.meta{min-height:26px;margin-bottom:5px;flex-wrap:wrap}
.meta b{font-size:14px;color:var(--ink)}
.mine .meta{justify-content:flex-end}
.bubble,.panel,#compose,.room{border:1px solid var(--edge);background:var(--paper);border-radius:17px;box-shadow:var(--shadow)}
.bubble{padding:13px 18px;line-height:1.78;border-top-left-radius:4px}
.mine .bubble{background:color-mix(in srgb,var(--base) 17%,var(--paper));border-color:transparent;border-radius:17px 4px 17px 17px}
.bubble p{white-space:pre-wrap}
.bubble>*+*{margin-top:12px}
.bubble ul,.bubble ol{padding-left:22px;margin-bottom:0}
.bubble h3{margin-bottom:0;font-size:16px}
pre,code,.quote{background:var(--soft);border-radius:6px;padding:2px 5px;font: .92em/1.65 ui-monospace,monospace}
pre,.table{max-width:100%;overflow:auto;margin-bottom:0}
pre,.quote{padding:10px 14px}
.quote{font:inherit;color:var(--sub);border-left:3px solid var(--accent);font-size:13px}
table{border-spacing:0;width:100%;font-size:14px;border:1px solid var(--edge);border-radius:9px;overflow:hidden}
td,th{text-align:left;padding:7px 12px;min-width:6em}
th{background:var(--soft)}
td{border-top:1px solid var(--edge)}
footer{padding:10px 0 max(18px,env(safe-area-inset-bottom))}
button,textarea,input{font:inherit;color:inherit;min-width:0;border:none;background:transparent}
button,.link{cursor:pointer;min-height:40px;font-size:14px;border-radius:10px;padding:6px 12px;font-weight:550}
button:hover,.link:hover,.room:hover{background:var(--soft)}
button:active{opacity:.75}
button:disabled{opacity:.55;cursor:default}
button.primary{background:var(--accent);color:var(--on);padding:0 18px;min-height:44px;white-space:nowrap}
button.primary:hover{filter:brightness(1.1)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.tool{font-size:13px;color:var(--sub);min-height:28px;gap:5px;padding:3px 8px}
.meta .tool{margin-left:2px}
#compose{position:relative;padding:12px;box-shadow:0 4px 24px #052d2610}
#compose:focus-within{border-color:var(--accent);box-shadow:0 0 0 3px var(--tint)}
textarea{display:block;width:100%;font-size:16px;padding:3px 6px;resize:none;outline:none!important;min-height:52px;max-height:20dvh;field-sizing:content}
.shortcut{margin-left:auto}
@media(pointer:coarse){.shortcut{display:none}#send{margin-left:auto}}
#mention,.selected{color:var(--accent);background:var(--tint)}
#choices{bottom:calc(100% + 8px);left:0}
#choices button{width:100%;text-align:left;overflow-wrap:anywhere;min-height:44px}
#choices small{margin-left:auto}
#choices [aria-selected=true]{background:var(--tint);color:var(--accent)}
#quote,#target{margin:0 0 6px 6px;overflow-wrap:anywhere}
#quote:empty,#target:empty,#error:empty{display:none}
#target button{max-height:15dvh;overflow:auto;max-width:100%;overflow-wrap:anywhere;min-height:32px}
#error{color:var(--danger);margin-bottom:8px}
.panel{padding:18px 20px}
input{border:1px solid var(--edge);border-radius:10px;flex:1;background:var(--bg);font-size:16px;padding:10px 12px;height:44px}
#roster{position:static;margin:0;padding:0 12px;border:0;border-left:1px solid var(--edge);background:var(--paper);color:var(--ink);width:clamp(214px,17vw,260px);max-height:none;height:100%;flex:none;overflow:auto;overscroll-behavior:contain}
.roster-head{position:sticky;top:0;background:var(--paper);min-height:52px;padding-left:8px}
.roster-head h2{font-size:15px;margin:0 auto 0 0}
#manage,#openRoster,#closeRoster{font-size:13px;color:var(--accent);padding:4px 8px}
#openRoster,#closeRoster{display:none}
#people .row{gap:2px}
.person{display:flex;align-items:center;gap:9px;flex:1;padding:8px;text-align:left}
.person b{font-weight:550;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.person small{flex:none}
.person:hover b,.sender:hover{color:var(--accent)}
#people .remove{flex:none;color:var(--danger);padding:4px 6px;min-height:40px}
button.avatar,button.sender{padding:0;min-height:0;font-weight:650}
button.sender{overflow-wrap:anywhere}
button.avatar:hover{background:var(--tint);box-shadow:0 0 0 2px var(--accent)}
#enter .row{flex-wrap:wrap}
#enter .row>div{flex:1;min-width:165px}
#locked{flex:1;min-width:150px}
#locked input{width:100%}
#locked span{font-size:13px}
.panel p,.notice{font-size:14px;color:var(--sub)}
#directory{width:290px;flex:none;display:flex;flex-direction:column;gap:14px;padding:20px 14px;overflow:auto;background:var(--paper);border-right:1px solid var(--edge)}
#directory>.row{flex-wrap:wrap;justify-content:space-between}
#directory h1{margin:0 6px}
.search{border:1px solid var(--edge);border-radius:10px;background:var(--paper);padding:0 12px;width:100%;color:var(--sub)}
.search input{background:none;height:38px;border:0;padding:0;font-size:14px;color:var(--ink);width:100%}
.search:focus-within{outline:2px solid var(--accent)}
.search input:focus{outline:none}
#directory .hero{margin-top:auto;order:2}
#invite,.home #thread,.home #inviteLink,.home #back,#recent,.top-download{display:none}
#directory .download{background:linear-gradient(120deg,var(--tint),var(--paper));position:relative;text-align:center;padding:16px}
#directory h2{margin:0 0 5px}
.art{width:120px;color:var(--accent)}
.download .link{margin:14px auto 0;justify-content:center;width:fit-content;border:1px solid var(--edge);background:var(--paper)}
.download .link:hover{border-color:var(--accent)}
.room{display:flex;align-items:center;padding:14px 10px;gap:12px;color:inherit;border:none;border-radius:12px;box-shadow:none}
.room[aria-current]{background:var(--tint);color:var(--accent)}
.glyph{width:36px;height:36px;flex:none;justify-content:center;border-radius:11px;background:var(--tint);color:var(--accent);font-size:16px;font-weight:650}
.room[aria-current] .glyph{background:var(--paper)}
.room .copy{min-width:0;flex:1}
.room b,.room small{display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.room b{font-size:14px}
.room small{font-size:12px;font-weight:400;margin-top:4px}
.badge{color:var(--accent);background:var(--tint);padding:2px 8px;font-size:12px;border-radius:7px}
.home main{width:min(1040px,91%);margin:40px auto}
.home #directory{width:100%;padding:0;overflow:visible;background:none;border:none;gap:0}
.home #directory h1{font-size:29px;margin:0}
.home .search{width:min(50%,200px)}
.home #recent,.home #invite{display:block}
.home #directory .hero{display:grid;grid-template-columns:1.1fr 1fr;gap:18px;margin:22px 0 30px;order:0}
.home .panel,.home .room{background:color-mix(in srgb,var(--paper) 85%,transparent);backdrop-filter:blur(20px)}
.home #directory .panel{padding:24px;text-align:left;min-width:0}
.home .hero h2{font-size:18px}
.home .hero .row,.home .download .link{margin:22px 0 0}
.home .art{position:absolute;right:14px;bottom:12px;width:min(32%,154px)}
.home .download p{max-width:70%}
.home #rooms{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,285px),1fr));gap:16px;margin:12px 0}
.home .room{border:1px solid var(--edge);border-radius:18px;padding:21px;display:flex;flex-direction:column;align-items:stretch;gap:15px;box-shadow:var(--shadow)}
.home .room:hover{border-color:var(--accent);background:var(--paper)}
.home .room .row{justify-content:space-between}
.home .glyph{width:44px;height:44px;border-radius:14px}
.home .room b,.home .room p{font-size:16px;white-space:normal;line-height:1.6;overflow-wrap:anywhere;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.home .room p{font-size:13px;color:var(--sub);font-weight:400;min-height:42px;margin:7px 0 auto}
.home .room small{margin:0}
.room .foot{border-top:1px solid var(--edge);padding-top:13px}
.room time{flex:none}
#inviteError{color:var(--danger)}
#choices .notice{padding:10px}
#choices button small{flex:none}
#target{flex-wrap:wrap}
#send svg{margin-left:4px}
@media(max-width:1080px){
  #openRoster,#closeRoster{display:inline-flex;align-items:center;justify-content:center;min-height:36px}
  #openRoster{margin-left:auto}
  #roster{position:fixed;inset:0 0 0 auto;width:min(300px,88vw);height:100dvh;padding-block:env(safe-area-inset-top) env(safe-area-inset-bottom)}
  #roster::backdrop{background:#09171d52}
}
@media(max-width:900px){
  .home #directory .hero{grid-template-columns:1fr}
  #directory{width:245px}
}
@media(max-width:740px){
  body:not(.home) #directory,.shortcut,nav svg{display:none}
  .top-download{display:flex}
  nav{padding:max(9px,env(safe-area-inset-top)) 12px 9px;gap:6px}
  .brand{font-size:16px;gap:6px;white-space:nowrap}
  .logo{height:27px;width:27px;border-radius:9px}
  .skin-picker{padding:0 3px;gap:5px}
  .link{padding:4px}
  .wrap{width:calc(100% - 28px)}
  header{padding:7px 0}
  header .wrap{display:block}
  #title{font-size:15px;line-height:22px}
  article{gap:7px;margin-bottom:18px}
  .content{max-width:calc(100% - 39px)}
  .bubble{padding:11px 13px}
  .panel,.home #directory .panel,.home .room{padding:15px}
  .home main{margin:22px auto}
  .home #directory .hero{margin:16px 0 22px;gap:12px}
  .home #directory h1{font-size:24px}
  .home .hero .row,.home .download .link{margin-top:12px}
  .home .hero h2{font-size:16px}
  .home .download .link{padding:6px 12px}
  .home .art{width:28%;right:8px}
  .home .room{gap:10px}
  footer{padding:5px 0 max(9px,env(safe-area-inset-bottom))}
  #compose{padding:8px}
  #send{margin-left:auto}
  #mention,.link{min-height:44px}
  #hint{font-size:12px}
  #enter .row>div{flex-basis:100%}
  #locked span{display:none}
  #locked input{font-size:16px}
  .search input{font-size:16px}
}
@media(max-width:385px){.brand{font-size:0;gap:0}.home .brand{font-size:15px;gap:5px}}
@media(max-height:510px){
  body:not(.home) nav{display:none}
  textarea{min-height:32px}
  #choices{max-height:40dvh}
  #enter{max-height:45dvh;overflow:auto}
}
`;
