// Also used by the web form. Dynamic permissions are always rechecked on write.
export function cardIssues(body: string) {
  const issues: { field: string; code: string; hint: string }[] = [];
  if (!body.trim() || /[。；;]\s*\S/.test(body.trim()))
    issues.push({
      field: "body",
      code: "MULTIPLE_CLAIMS",
      hint: "一张卡只提交一句可核实的结论，请把操作步骤移到详细说明或核实方法",
    });
  if (body.trim().length > 340)
    issues.push({
      field: "body",
      code: "CLAIM_TOO_LONG",
      hint: "一张卡只提交一句可核实的结论，最多 340 字，详细说明请单独填写",
    });
  return issues;
}
export function cardReadiness(body: string) {
  const issues = cardIssues(body);
  return { publishable: !issues.length, issues };
}
