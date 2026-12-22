import assert from "node:assert/strict";
import {sandbox} from "./sandbox.ts";
import {ensureDefaultCommonsSpaces} from "../packages/domain/commons.ts";
import {templateIds,capsuleRows} from "../packages/contracts/commons-templates.ts";
import type {Flags,Obj} from "../packages/domain/model.ts";

const s=await sandbox();
const {api:a,http,db}=s;
try {
 const primary="DATA-LAB", related="OFFICE-AUTO";
 const spaces=await a("dev","list_spaces",{spaceKind:"commons"});
 assert.equal(spaces.length,7);
 assert.equal(spaces.find((x:Obj)=>x.id===primary).agentPublish,false);
 await db.tx("upgrade-test",state=>{
   const copy=structuredClone(state);
   delete copy.policies[primary];
   copy.policies[related].archived=true;
   assert.ok(ensureDefaultCommonsSpaces(copy));
   assert.equal(ensureDefaultCommonsSpaces(copy),false);
   assert.ok(copy.policies[related].archived);
   for(const id of [primary,related])state.policies[id].shareMode="light";
   state.policies.system.lastSync=Date.now();
 });
 s.flags.sourceCheck=async(_,refs)=>Object.fromEntries(refs.map(x=>[x.id,true]));
 const create=async(product:string)=>(await a("dev","create_task",{product,release:"通用",title:"公共经验复验"})).id;
 const task=await create(primary), other=await create(related);
 const grant=(publishSpaces?:string[])=>a("dev","delegate",{agent:"seven-test",commonsOnly:true,abilities:["list_spaces","request_status","capture_draft","list_drafts","share_experience","withdraw_experience","search_knowledge"],expires:Date.now()+3600000,publishSpaces});
 const old=await grant();
 await assert.rejects(grant([primary]));
 const guide="对比唯一账号数与事件数";
 const data={task,kind:"case",body:"重复事件会影响未去重的转化率",limits:"只针对当前合成样本",verify:guide,checkGuide:[guide],trigger:"样本变更时复查"};
 const capsule={subtopic:"统计分析",template:"experiment" as const,stack:"通用",symptom:"重复记录是否影响结果",details:"将合成数据复制一份再合并",beforeAfter:"合并后事件翻倍而唯一账号数不变",deadEnds:[],decontextualized:true,relatedSpaces:[related]};
 for(const template of templateIds){
   const cap={...capsule,template,...(template==="method"?{methodLevel:"tested" as const}:{}),deadEnds:template==="troubleshooting"?["排除空值"]:[]};
   assert.ok(capsuleRows(cap).some(([,v])=>v===cap.beforeAfter));
   if(template!=="experiment")await a("dev","capture_draft",{...data,body:template+" 的重复事件会改变统计结果",kind:template==="method"?"method":"lesson",capsule:cap});
 }
 for(const patch of [{beforeAfter:undefined},{relatedSpaces:["A"]},{relatedSpaces:[primary]},{relatedSpaces:[related,related]}])await assert.rejects(a("dev","capture_draft",{...data,capsule:{...capsule,...patch}}));
 await db.tx("enable",state=>{for(const id of [primary,related])state.policies[id].agentPublish=true});
 const single=await grant([primary]), full=await grant([primary,related]);
 const call=async(token:string,action:string,args:Obj,status=200)=>{
  const r=await http(token,action,args);
  assert.equal(r.status,status,action+" "+JSON.stringify(r.body).slice(0,250));
  return r.body;
 };
 for(const g of [old,single,full]){
  const d=await call(g.token,"capture_draft",{...data,capsule,body:g===full?data.body:g===old?"重复事件会增加计数":"重复事件会影响汇总"});
  const pub={task,id:d.id,revision:1,request:"publish-"+d.id};
  const r=await call(g.token,"share_experience",pub,g===full?200:403);
  if(g!==full)continue;
  assert.equal((await call(g.token,"share_experience",pub)).id,r.id);
  const search=()=>call(g.token,"search_knowledge",{task:other,query:"未去重的转化率"});
  const hits=await search();
  assert.equal(hits.length,1,JSON.stringify(hits));
  assert.equal(hits[0].linkedFrom,related);
  const browse=await a("ops","delegate",{agent:"browse",commonsOnly:true,abilities:["search_commons","list_spaces"],expires:Date.now()+3600000});
  const discover=()=>call(browse.token,"search_commons",{query:"未去重的转化率"});
  const cards=await discover();
  assert.equal(cards.length,1,JSON.stringify(cards));
  assert.equal(cards[0].id,r.id);
  assert.equal(cards[0].can_cite,false);
  assert.equal(cards[0].shareTier,"shared");
  assert.equal((await call(browse.token,"search_commons",{product:related})).length,1);
  assert.deepEqual(await call(browse.token,"search_commons",{product:"A"}),[]);
  await call(g.token,"search_commons",{},403);
  const stats = async (token: string, product: string) => {
    const rows = await call(token, "list_spaces", {spaceKind: "commons"});
    return rows.find((x: Obj) => x.id === product)?.stats;
  };
  // Older grants can read counts, not bodies. Cross-listing must not be mistaken for an empty domain.
  assert.equal((await stats(old.token,related)).activeClaims,0);
  assert.equal((await stats(old.token,related)).discoverableClaims,1);
  assert.equal((await stats(browse.token,primary)).discoverableClaims,1);
  assert.equal((await stats(browse.token,related)).discoverableClaims,1);
  const live: Flags["sourceCheck"] = s.flags.sourceCheck;
  s.flags.sourceCheck = async () => ({});
  assert.equal((await stats(browse.token,related)).discoverableClaims,0);
  assert.deepEqual(await discover(),[]);
  s.flags.sourceCheck = async () => {throw new Error("unavailable")};
  assert.equal((await stats(browse.token,primary)).discoverableClaims,null);
  await call(browse.token,"search_commons",{},503);
  s.flags.sourceCheck = live;
  for (const patch of [{restricted:true},{privateTo:"dev"},{limitedInputs:["x"]},{until:1}]) {
    const prev = await db.tx("mask-card", st => {
      const saved=structuredClone(st.claims[r.id]);
      Object.assign(st.claims[r.id],patch);
      return saved;
    });
    assert.equal((await stats(browse.token,related)).discoverableClaims,0);
    assert.deepEqual(await discover(),[]);
    await db.tx("restore-card", st=>{st.claims[r.id]=prev});
  }
  // Count before search pagination, deduplicating each target domain.
  const extra = await db.tx("many-cards",st=>{
    const ids=Array.from({length:31},(_,i)=>"count-test-"+i);
    for (const id of ids) st.claims[id]={...structuredClone(st.claims[r.id]),id,series:id,relatedSpaces:[related,related]};
    return ids;
  });
  assert.equal((await stats(browse.token,related)).discoverableClaims,32);
  assert.equal((await call(browse.token,"search_commons",{product:related,limit:30})).length,30);
  await db.tx("restore-count",st=>{for(const id of extra) delete st.claims[id]});
  for(const policy of [{archived:true},{frozen:true},{openToAll:false},{shareMode:"strict"}]){
   await db.tx("restrict-source",state=>Object.assign(state.policies[primary],policy));
   assert.equal((await search()).length,0);
   assert.equal((await stats(browse.token,related)).discoverableClaims,0);
   await db.tx("restore-source",state=>Object.assign(state.policies[primary],{archived:false,frozen:false,openToAll:true,shareMode:"light"}));
  }
  await call(g.token,"withdraw_experience",{task,id:r.id,reason:"测试复验结束"});
  assert.equal((await search()).length,0);
  assert.deepEqual(await discover(),[]);
  assert.equal((await stats(old.token,related)).discoverableClaims,0);
 }
 console.log("OK seven commons, templates, publication scope, links and withdrawal");
}finally{await s.stop()}
