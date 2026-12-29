import { z } from "zod";

/** What to do with a part or field that is in neither list (#608): every failure ends with this, written here alone. */
export const LIST_IT =
  "답변에 그림, 차트, 지도, 카드처럼 보이는 요소이면 규약(docs/decisions/answer-components.md)대로 ANSWER_COMPONENTS에 먼저 올리고, " +
  "요소가 아니면 packages/shared/src/answer-components.ts의 NOT_COMPONENTS에 까닭을 한 줄 적는다.";

/** `teach`: how to have the shape read — in the walk, unless said otherwise. */
export const unknownShape = (
  at: string,
  what: string,
  teach = "아는 꼴로 바꾸거나 apps/server/test/answer-catalog.test.ts에 읽는 법을 더하고",
) => new Error(`이 시험이 모르는 스키마 꼴: ${at}의 ${what} — ${teach}, 그 이름을 목록에 올린다: ${LIST_IT}`);

/** A part's or field's name as it is — never one with a character the walk writes its places with, nor an empty one. */
export function named(name: unknown, at: string): string {
  if (typeof name === "string" && /^[^.[\]]+$/.test(name)) return name;
  throw new Error(
    `쓸 수 없는 이름: ${at}의 ${JSON.stringify(name) ?? String(name)} — 빈 이름과 \`.\`, \`[\`, \`]\`가 든 이름은 다른 자리와 구별되지 않는다. 이름을 바꾸고 목록에 올린다: ${LIST_IT}`,
  );
}

/** Every name a part's `type` may have: one literal, several, or an enum. */
export function partNames(part: z.ZodType, at = "파트"): string[] {
  const type = part instanceof z.ZodObject ? (part.shape as Record<string, z.ZodType>).type : undefined;
  const names: readonly unknown[] =
    type instanceof z.ZodLiteral ? [...type.values] : type instanceof z.ZodEnum ? type.options : [];
  if (!names.length)
    throw unknownShape(
      at,
      `\`type\`(\`${(type ?? part).def.type}\`)`,
      "`literal`이나 `enum`으로 바꾸거나 apps/server/test/helpers/answer-parts.ts의 `partNames`에 읽는 법을 더하고",
    );
  return names.map((name) => named(name, `${at}의 \`type\``));
}
