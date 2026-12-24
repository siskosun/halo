import { check, values, type Ctx, type State } from "./model.ts";

export function assertProfileNickname(
  s: State,
  c: Ctx,
  raw: string,
): string {
  const nickname = String(raw || "").trim();
  check(nickname.length >= 1 && nickname.length <= 24, "请填写 1 至 24 字昵称");
  const clashPerson = values(s.people).find(
    (p) =>
      p.active !== false &&
      p.id !== c.uid &&
      String(p.name || "").trim() === nickname,
  );
  check(
    !clashPerson,
    `昵称「${nickname}」与同事「${clashPerson?.name}」的飞书姓名相同，容易造成混淆或冒名误解，请换一个名字`,
  );
  return nickname;
}
