import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { build } from "vite";

import { textRule, lengthError } from "../apps/web/formLimits.ts";
import {
  schemas,
  MAX_ATTACHMENT_CONTENT_CHARS,
} from "../packages/contracts/actions.ts";
import { z } from "zod";
const shape = (op: string): z.ZodRawShape => schemas[op].shape;
const rule = (op: string, key: string) =>
  textRule({ op, fields: [] }, { key })!;
for (const [op, keys] of Object.entries({
  create_task: [
    "title",
    "purpose",
    "stage",
    "channel",
    "cohort",
    "metric",
    "release",
  ],
  register_need: ["brief", "decision", "missing", "context"],
  ask: ["title", "body", "brief"],
  propose: ["body", "trigger", "counter", "verify", "limits"],
  share_finding: ["brief", "body", "trigger", "limits", "verify"],
  review: ["neutralTitle", "scenario", "reason"],
  manage_agent: ["nickname", "bio"],
  withdraw_experience: ["reason"],
  bind_artifact: ["artifact", "version"],
  bind_limited: ["artifact"],
  submit_opinion: ["counter"],
  configure_space: ["name", "description"],
  promote_draft: ["title", "locator", "source"],
})) {
  for (const key of keys) {
    const field = shape(op)[key] as z.ZodType;
    const boundary = "字".repeat(rule(op, key).max);
    assert.ok(field.safeParse(boundary).success, op + "." + key);
    assert.ok(!field.safeParse(boundary + "字").success, op + "." + key);
  }
}
assert.equal(rule("reply", "attachmentText").max, MAX_ATTACHMENT_CONTENT_CHARS);
for (const [op, key, target] of [
  ["propose", "capDeadEnds", "deadEnds"],
  ["share_finding", "capDeadEnds", "deadEnds"],
  ["promote_draft", "capsule_deadEnds", "deadEnds"],
  ["promote_draft", "capsule_beforeAfter", "beforeAfter"],
  ["quick_share", "guide", "checkGuide"],
  ["quick_share", "stack", "stack"],
  ["quick_share", "symptom", "symptom"],
  ["quick_share", "beforeAfter", "beforeAfter"],
]) {
  const schema =
    target === "checkGuide"
      ? shape(op).checkGuide
      : (shape(op).capsule as z.ZodOptional<z.ZodObject>).unwrap().shape[
          target
        ];
  const field = rule(op, key);
  const value = "字".repeat(field.items?.size ?? field.max);
  const parse = (s: string) =>
    (schema as z.ZodType).safeParse(
      ["deadEnds", "checkGuide"].includes(target) ? [s] : s,
    ).success;
  assert.ok(parse(value) && !parse(value + "字"), key);
}
for (const [op, key] of [
  ["register_need", "conditions"],
  ["register_need", "targetNames"],
  ["propose", "checkGuide"],
  ["ask", "depts"],
  ["configure_space", "aliases"],
]) {
  const field = rule(op, key),
    { count, size } = field.items!;
  const parts = Array.from({ length: count }, (_, i) =>
    String(i).padStart(size, "字"),
  );
  const join = key === "conditions" ? "\n" : "，";
  const atLimit = parts.join(join);
  assert.equal(atLimit.length, field.max);
  assert.equal(lengthError(field, atLimit), "");
  assert.ok((shape(op)[key] as z.ZodType).safeParse(parts).success);
  assert.ok(
    !(shape(op)[key] as z.ZodType).safeParse([...parts, "新增"]).success,
  );
  assert.ok(
    !(shape(op)[key] as z.ZodType).safeParse([parts[0] + "字"]).success,
  );
  assert.ok(lengthError(field, parts[0] + "字"));
  assert.ok(
    lengthError(
      field,
      Array.from({ length: count + 1 }, (_, i) => "项" + i).join(join),
    ),
  );
}
assert.equal(
  lengthError(rule("register_need", "targetNames"), "甲、乙，丙,甲"),
  "",
);
const entry = "virtual:form-test";
const bundle = await build({
  plugins: [
    {
      name: "form-test",
      resolveId(id) {
        if (id.endsWith(entry)) return "\0" + entry;
      },
      load(id) {
        if (id === "\0" + entry)
          return `
import {createRoot} from 'react-dom/client';
import {createElement} from 'react';
import {Modal,f,memo,adv,pick} from '/apps/web/forms.tsx';
const root=createRoot(document.body.appendChild(document.createElement("div")));
window.calls=[];window.writes=[];
window.mount=(op)=>{
 const fields=op==="register_need"?[f("brief","简述"),memo("conditions","条件"),f("targetNames","对象")]:
 op==="template-test"?[pick("template","模板",["method","troubleshooting"],"method"),memo("symptom","场景"),f("deadEnds","排除方向")]:
 op==="ask"?[f('title','标题'),memo('body','正文'),adv(memo('attachmentText','附件'))]:[memo('body','正文'),memo('limits','范围'),memo('verify','步骤')];
 root.render(createElement(Modal,{key:op,spec:{title:"测试",op,draftScope:op,fields,handle:async data=>writes.push(data)},close:()=>root.unmount(),checking:false,loadPrecheck:async q=>{
 calls.push(q);await new Promise(r=>window.finish=r);
 return [{kind:'topic',title:q,id:'1'}];
 }}))
};
sessionStorage.setItem('wb-form-draft:ask',JSON.stringify({attachmentText:"字".repeat(2001)}));
mount("ask");
`;
      },
    },
  ],
  build: {
    write: false,
    lib: { entry, formats: ["iife"], name: "Fixture", fileName: "fixture" },
  },
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
});
if (!Array.isArray(bundle)) throw Error("Expected library output");
const chunk = bundle[0].output[0];
const executablePath = [
  process.env.WB_BROWSER,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/usr/bin/chromium",
].find((x): x is string => !!x && existsSync(x));
const browser = await chromium.launch({ executablePath });
try {
  const page = await browser.newPage({ viewport: { width: 360, height: 740 } });
  page.setDefaultTimeout(4000);
  await page.route("**/*", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><body></body>",
    }),
  );
  await page.goto("http://localhost/");
  await page.addStyleTag({
    content: readFileSync("apps/web/style.css", "utf8"),
  });
  await page.addScriptTag({ content: chunk.code });
  const title = page.locator("[name=title]"),
    body = page.locator("[name=body]"),
    attachment = page.locator("[name=attachmentText]");
  assert.equal(await title.getAttribute("maxlength"), "120");
  assert.equal(await body.getAttribute("maxlength"), "2000");
  assert.equal(await attachment.inputValue(), "字".repeat(2001));
  const submit = page.locator("footer .primary");
  await title.fill("中".repeat(118) + "😀");
  await page.getByText("已达上限 · 120 / 120").waitFor();
  const paste = async (text: string, start: number, end: number) =>
    title.evaluate(
      (node, args) => {
        const el = node as HTMLInputElement;
        el.setSelectionRange(args.start, args.end);
        const data = new DataTransfer();
        data.setData("text/plain", args.text);
        return el.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: data,
          }),
        );
      },
      { text, start, end },
    );
  assert.equal(await paste("超".repeat(50000), 0, 120), false);
  assert.equal(await title.inputValue(), "中".repeat(118) + "😀");
  await page.getByText(/未粘贴/).waitFor();
  assert.equal(await paste("😀", 118, 120), true);
  assert.equal(await paste("😀", 117, 118), false);
  await title.fill("");
  await body.fill("短问题文本");
  await page.waitForFunction("calls.includes('短问题文本')");
  await body.fill("长".repeat(121));
  await page.evaluate("finish()");
  await page.waitForTimeout(550);
  assert.deepEqual(await page.evaluate("calls.slice(-1)"), ["短问题文本"]);
  assert.equal(await page.getByTestId("dedup-precheck").count(), 0);
  await title.fill("标题测试");
  await title.fill("标题测试二");
  await page.waitForFunction("calls.includes('标题测试二')");
  assert.equal(await page.evaluate("calls.includes('标题测试')"), false);
  await page.evaluate("finish()");
  await page.getByTestId("dedup-precheck").waitFor();
  await page.locator("details summary").click();
  await submit.click();
  await page.waitForFunction("document.activeElement.name==='attachmentText'");
  assert.deepEqual(await page.evaluate("writes"), []);
  assert.ok(
    await page
      .locator(".field-count")
      .evaluateAll((nodes) =>
        nodes.every((el) => el.scrollWidth <= el.clientWidth),
      ),
  );
  await page.waitForFunction(() => {
    const err = document.querySelector(".field-error");
    return (
      err &&
      err.getBoundingClientRect().bottom <=
        document.querySelector("footer")!.getBoundingClientRect().top
    );
  });
  await page.screenshot({ path: ".artifacts/form-limits.png" });
  await attachment.fill("字".repeat(2000));
  await submit.click();
  await page.waitForFunction("writes.length===1");
  await page.waitForTimeout(300);
  assert.equal(
    await page.evaluate(() => sessionStorage.getItem("wb-form-draft:ask")),
    null,
  );
  await page.reload();
  await page.addScriptTag({ content: chunk.code });
  await page.evaluate("mount('quick_share')");
  await page.locator("progress").waitFor();
  await page.evaluate(
    "window.reads=0;document.addEventListener('formdata',()=>reads++,true)",
  );
  await body.evaluate((node) => {
    const el = node as HTMLTextAreaElement;
    for (let i = 0; i < 20; i++) {
      el.value += "中";
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  });
  await page.waitForFunction("document.querySelector('progress').value===1");
  assert.equal(await page.evaluate("reads"), 2, "一次保存，一次进度计算");
  await body.fill("更新草稿");
  await page.evaluate("mount('ask')");
  await title.waitFor();
  assert.equal(
    await page.evaluate(
      () =>
        JSON.parse(sessionStorage.getItem("wb-form-draft:quick_share")!).body,
    ),
    "更新草稿",
  );
  await page.getByText("清空草稿").click();
  assert.equal(await attachment.inputValue(), "");
  await page
    .locator("details")
    .evaluate((el) => ((el as HTMLDetailsElement).open = true));
  await page.getByText("0 / 2000", { exact: true }).last().waitFor();
  await page.evaluate("mount('register_need')");
  await page.locator("[name=brief]").fill("一项需求");
  await page.locator("[name=conditions]").fill("项".repeat(101));
  await page.locator("[name=targetNames]").fill("甲、乙、丙、丁");
  await page.getByText(/每项最多 100/).waitFor();
  await page.getByText(/最多 3 项/).waitFor();
  await submit.click();
  assert.deepEqual(await page.evaluate("writes"), []);
  await page.locator("footer").getByText("取消").click();
  await page.getByText("确认放弃").click();
  await page.waitForTimeout(150);
  assert.equal(
    await page.evaluate(() =>
      sessionStorage.getItem("wb-form-draft:register_need"),
    ),
    null,
  );
  await page.reload();
  await page.addScriptTag({ content: chunk.code });
  await page.evaluate("mount('template-test')");
  await page.locator("[name=symptom]").fill("场景");
  await page.getByText("2 / 400").waitFor();
  await page.locator("[name=template]").selectOption("troubleshooting");
  await page.getByText("0 / 120").waitFor();
  assert.equal(
    await page.locator("[name=deadEnds]").getAttribute("maxlength"),
    "120",
  );
  assert.equal(await page.locator("[name=symptom]").inputValue(), "");
  await page.getByText("0 / 400").waitFor();
  console.log("Form length, paste, draft, precheck and progress tests passed");
} finally {
  await browser.close();
}
