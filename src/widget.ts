/**
 * Embeddable support-chat widget for `brosai public`.
 * Served at GET /widget.js — drop into any site:
 *   <script src="https://chat.example.com/widget.js" data-title="Support" async></script>
 * Optional attrs: data-title, data-greeting, data-color, data-api, data-sitekey (Turnstile).
 */
export const WIDGET_JS = `(function(){
"use strict";
var s=document.currentScript||{};
var A=function(n,d){var v=s.getAttribute?s.getAttribute(n):null;return v==null?d:v};
var API=A("data-api",(s.src?new URL(s.src,location.href).origin:""))||location.origin;
var TITLE=A("data-title","Support");
var GREETING=A("data-greeting","Hi! How can we help you?");
var COLOR=A("data-color","#5b5cf0");
var SITEKEY=A("data-sitekey","");
var SITE=A("data-site","");
if(!API)return;
while(API.slice(-1)==="/")API=API.slice(0,-1);

var host=document.createElement("div");
host.setAttribute("data-brosai-widget","1");
document.documentElement.appendChild(host);
var root=host.attachShadow?host.attachShadow({mode:"open"}):host;

root.innerHTML='<style>'+
"#bub{position:fixed;right:20px;bottom:20px;width:56px;height:56px;border-radius:50%;background:"+COLOR+";border:0;cursor:pointer;box-shadow:0 6px 20px #0006;display:grid;place-items:center;z-index:2147483000;transition:transform .15s}"+
"#bub:hover{transform:scale(1.06)}"+
"#bub svg{width:26px;height:26px;fill:#fff}"+
"#panel{position:fixed;right:20px;bottom:88px;width:min(370px,calc(100vw - 32px));height:min(540px,calc(100vh - 120px));background:#0e1524;border:1px solid #26324e;border-radius:14px;box-shadow:0 18px 50px #000a;display:flex;flex-direction:column;overflow:hidden;z-index:2147483000;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}"+
"#hd{display:flex;align-items:center;gap:9px;padding:12px 14px;background:#0b0f1b;border-bottom:1px solid #26324e;color:#e7edf9;font-size:13.5px;font-weight:600}"+
"#hd .dot{width:8px;height:8px;border-radius:50%;background:#35d399}"+
"#msgs{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:9px}"+
".m{max-width:82%;padding:8px 11px;border-radius:11px;font-size:13px;line-height:1.5;white-space:pre-wrap;word-break:break-word}"+
".m.u{align-self:flex-end;background:"+COLOR+"22;border:1px solid "+COLOR+"55;color:#eef2ff}"+
".m.a{align-self:flex-start;background:#16213a;border:1px solid #26324e;color:#dbe4f5}"+
".m.a code{background:#0b0f1b;border:1px solid #26324e;border-radius:4px;padding:0 4px;font-size:12px}"+
".m.sys{align-self:center;background:transparent;color:#8b98b8;font-size:11.5px;border:0;padding:2px}"+
"#typing{align-self:flex-start;color:#8b98b8;font-size:12px;padding:2px 4px}"+
"#inrow{display:flex;gap:8px;padding:10px;border-top:1px solid #26324e;background:#0b0f1b}"+
"#inp{flex:1;min-width:0;height:38px;border-radius:9px;border:1px solid #2c3a56;background:#0e1524;color:#e7edf9;padding:0 11px;font-size:13px;outline:none}"+
"#inp:focus{border-color:"+COLOR+"}"+
"#send{height:38px;padding:0 15px;border-radius:9px;border:0;background:"+COLOR+";color:#fff;font-size:13px;font-weight:600;cursor:pointer}"+
"#send:disabled{opacity:.5;cursor:default}"+
"#cf{display:none;padding:8px 14px 0}"+
"@media(max-width:480px){#panel{right:10px;bottom:76px;width:calc(100vw - 20px);height:calc(100vh - 100px)}}"+
"</style>"+
'<button id="bub" aria-label="Open support chat"><svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2Z"/></svg></button>'+
'<div id="panel" hidden>'+
'<div id="hd"><span class="dot"></span><span></span><span style="margin-left:auto;font-size:10.5px;color:#8b98b8;font-weight:400">AI support</span></div>'+
'<div id="msgs"></div><div id="typing" hidden>typing…</div>'+
'<div id="cf"></div>'+
'<div id="inrow"><input id="inp" placeholder="Type your question…" autocomplete="off" maxlength="4000"><button id="send">Send</button></div>'+
"</div>";

var bub=root.getElementById("bub"),panel=root.getElementById("panel"),
hd=root.getElementById("hd"),msgs=root.getElementById("msgs"),
typing=root.getElementById("typing"),inp=root.getElementById("inp"),
sendBtn=root.getElementById("send"),cf=root.getElementById("cf");
hd.children[1].textContent=TITLE;

var history=[]; // {role,content} — kept client-side only, never stored server-side
var open=false,busy=false,tsToken=null;
var curTitle=TITLE,curGreeting=GREETING;

function esc(t){return String(t).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}
function md(t){var e=esc(t),p=e.split("\`"),o="";for(var i=0;i<p.length;i++){o+=i%2?"<code>"+p[i]+"</code>":p[i]}return o.replace(/\\n/g,"<br>")}
function add(role,text,sys){
  var d=document.createElement("div");
  d.className="m "+(sys?"sys":role);
  d.innerHTML=sys?esc(text):md(text);
  msgs.appendChild(d);msgs.scrollTop=msgs.scrollHeight;return d;
}
function scroll(){msgs.scrollTop=msgs.scrollHeight}

bub.onclick=function(){open=!open;panel.hidden=!open;if(open){inp.focus();if(!msgs.children.length)add("a",curGreeting)}};

// Per-site profile (title/greeting/persona) — server resolves data-site to a
// prompt; the client only sends the site key, never prompt text.
if(SITE&&/^[a-z0-9-]{1,40}$/.test(SITE)){
  fetch(API+"/api/widget/config?site="+encodeURIComponent(SITE))
    .then(function(r){return r.json()})
    .then(function(j){
      if(j&&j.title){curTitle=j.title;hd.children[1].textContent=curTitle;document.title=curTitle}
      if(j&&j.greeting){curGreeting=j.greeting;if(open&&!msgs.children.length)add("a",curGreeting)}
    }).catch(function(){});
}

function loadTs(){
  if(!SITEKEY||window.turnstile)return;
  var sc=document.createElement("script");
  sc.src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  sc.async=true;document.head.appendChild(sc);
}
function renderTs(){
  cf.style.display="block";
  if(window.turnstile&&!cf.dataset.done){
    cf.dataset.done="1";
    window.turnstile.render(cf,{sitekey:SITEKEY,callback:function(t){tsToken=t},"expired-callback":function(){tsToken=null}});
  }
}
if(SITEKEY)loadTs();

function submit(){
  var text=inp.value.trim();
  if(!text||busy)return;
  if(SITEKEY&&!tsToken){add("sys","Please complete the verification first.");return}
  busy=true;sendBtn.disabled=true;inp.value="";
  history.push({role:"user",content:text});
  if(history.length>20)history=history.slice(-20);
  add("u",text);
  typing.hidden=false;scroll();
  var payload={text:text,history:history.slice(0,-1)};
  if(SITE)payload.site=SITE;
  if(tsToken)payload.token=tsToken;
  fetch(API+"/api/widget/ask",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)})
    .then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})})
    .then(function(x){
      typing.hidden=true;
      if(x.ok&&x.j.reply){history.push({role:"assistant",content:x.j.reply});add("a",x.j.reply)}
      else add("sys",(x.j&&x.j.error)||"Sorry, something went wrong — please try again.");
      if(SITEKEY&&window.turnstile){try{window.turnstile.reset(cf)}catch(e){}}
      tsToken=null;
    })
    .catch(function(){typing.hidden=true;add("sys","Connection error — please try again.")})
    .finally(function(){busy=false;sendBtn.disabled=false;inp.focus()});
}
sendBtn.onclick=submit;
inp.addEventListener("keydown",function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();submit()}});
})();
`;
