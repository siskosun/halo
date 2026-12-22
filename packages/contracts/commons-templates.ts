export const templateIds = ["troubleshooting","method","pitfall","experiment","decision"] as const;
export type Template = typeof templateIds[number];
// The same three slots keep old clients able to display the complete content.
export const templates = {
 troubleshooting:["排障","问题与复现症状","解决步骤","修复前后对比"],
 method:["方法","目标与适用场景","操作步骤","实测结果"],
 pitfall:["避坑","常见错误与原因","识别方法","规避方法"],
 experiment:["实验","假设","实验方法","观察结果"],
 decision:["决策","决策问题","备选方案与比较依据","取舍与决策理由"],
} as const;
export function templateOf(c:{template?:Template;methodLevel?:string}):Template{
 return c.template ?? (c.methodLevel ? "method":"troubleshooting");
}
export const needsResult=(t:Template)=>t!=="method" && t!=="troubleshooting";
export const legacyPublishSpaces=["ENG-COMMON","GAME-DEV"] as const;

export function capsuleRows(c:import("../domain/commons.ts").CapsuleData):[string,string][] {
 const [name,scene,steps,result]=templates[templateOf(c)];
 const rows:[string,string][]=[["锦囊类型",name+"锦囊"+(c.methodLevel==="tested"?" · 本人实测":c.methodLevel?" · 实践建议":"")],["子专题",c.subtopic],["环境或版本",c.stack],[scene,c.symptom]];
 if(c.details)rows.push([steps,c.details]);
 if(c.deadEnds.length)rows.push(["已排除方向",c.deadEnds.join("；")]);
 if(c.beforeAfter)rows.push([result,c.beforeAfter]);
 return rows;
}
