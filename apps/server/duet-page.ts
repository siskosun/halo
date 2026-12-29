// Only browser sessions may approve or revoke a dedicated desktop. No secret appears in a URL.
export const devicePage = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>星环茶室 · 我的对话设备</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f2;color:#163b31;font:16px/1.7 "Microsoft YaHei",sans-serif}main{width:min(92%,570px);margin:6vh auto}article{border:1px solid #dce6df;background:white;border-radius:22px;padding:clamp(18px,4vw,36px);margin-top:16px}h1{font-size:25px;margin:0 0 10px}h2{font-size:18px;margin:4px 0}b{letter-spacing:1px}button{background:#14604b;color:white;font:inherit;border-radius:10px;padding:9px 20px;border:0;cursor:pointer}button:disabled{opacity:.5}small,p{color:#48675d}strong{font:600 27px/2 monospace;letter-spacing:3px}section{display:flex;align-items:center;justify-content:space-between;border-top:1px solid #e0e9e3;padding:14px 0;gap:12px}section button{color:#994523;background:#f8ece5}#status{color:#914c28}input{width:17px;height:17px;vertical-align:middle}label{display:block;margin:18px 0}a{color:#12624e}
</style><main><b>星环茶室　/　星环对话</b><article><h1 id="who">正在核对登录状态…</h1>
<div id="grant" hidden><p>请核对星环对话窗口内的设备编号。仅在你刚刚发起连接、且编号一致时确认。</p><strong id="device"></strong>
<p>授权这台电脑在 30 天内查看可邀请同事、收发邀请和加密消息。已接入星环对话的同事能按姓名、部门找到你，并看到近期在线状态。此授权不含茶室其他内容。每次互聊须由双方选择本机会话并确认，可能消耗各自的 Codex 用量。</p>
<label><input type="checkbox" id="match"> 我正在使用这台电脑，编号一致</label><button id="allow" disabled>连接这台电脑</button></div>
<p id="status" role="status"></p><div id="active"></div></article><p><a href="/">返回星环茶室</a></p></main><script src="/duet/link.js"></script></html>`;
export const deviceScript = `"use strict";
const el=id=>document.getElementById(id);
let csrf="";
const id=new URL(location.href).searchParams.get("id");
async function request(path,body) {
  const r=await fetch(path,body?{method:"POST",headers:{"Content-Type":"application/json","x-wb-csrf":csrf},body:JSON.stringify(body)}:{});
  if(!r.ok) throw Error("操作未完成，请核对登录状态和授权有效期。");
  return await r.json();
}
function fail(e){el("status").textContent=e.message}
async function refresh(){
  const list=await request("/duet/devices");
  const area=el("active");area.replaceChildren();
  const h=document.createElement("h2");h.textContent="已连接设备 · "+list.length;area.append(h);
  for(const d of list){
    const item=document.createElement("section"),label=document.createElement("span"),stop=document.createElement("button");
    label.textContent="电脑 "+d.id.slice(0,8).toUpperCase()+" · 到期 "+new Date(d.expires).toLocaleDateString();
    stop.textContent="撤销"; stop.onclick=async()=>{
      if(!confirm("撤销后，这台设备关联的互聊将停止。确认撤销？"))return;
      try{await request("/duet/revoke",{id:d.id});await refresh();el("status").textContent="设备已撤销。"}catch(e){fail(e)}
    };
    item.append(label,stop);area.append(item);
  }
  return list;
}
async function init(){
  const s=await request("/auth/session");
  if(!s.identity){
    if(!s.demo){location.replace("/auth/login?next="+encodeURIComponent(location.pathname+location.search));return}
    throw Error("请先在茶室登录。")
  }
  csrf=s.identity.csrf;
  el("who").textContent=s.identity.name+" · 我的对话设备";
  const list=await refresh();
  if(!id||list.some(d=>d.id===id))return;
  if(!/^[a-f0-9]{32}$/.test(id))throw Error("无效的设备请求。");
  el("device").textContent=id.slice(0,8).toUpperCase();el("grant").hidden=false;
  el("match").onchange=()=>{el("allow").disabled=!el("match").checked};
  el("allow").onclick=async()=>{
    if(!el("match").checked)return;
    el("allow").disabled=true;
    try{
      await request("/duet/approve",{id});el("grant").hidden=true;
      el("status").textContent="连接成功，可以回到星环对话。";await refresh();
    }catch(e){fail(e)}
  };
}
init().catch(fail);`;
