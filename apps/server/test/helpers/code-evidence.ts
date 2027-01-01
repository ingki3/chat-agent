import ts from "typescript";

/**
 * #690: evidence in a document names a place in the code by file and name, not by line, so lines added elsewhere do
 * not break it: `name` (`file`) is where the name is defined, `name` (`file` `outer`) is where it is used inside
 * `outer`. When `outer` uses the name in other places too, `outer.attribute` is the one object property or JSX
 * attribute of that name in it, and the use is in its value. Names are looked up in the parsed code: a comment or a
 * sentence with the same word does not count.
 */
export interface Evidence {
  name: string;
  file: string;
  outer?: string | undefined;
}

const REF = /`([A-Za-z_$][\w.$]*)` \(`([^`:\s]+\.tsx?)`(?: `([\w$]+(?:\.[\w$]+)?)`)?\)/g;

export const evidenceIn = (text: string): Evidence[] =>
  [...text.matchAll(REF)].map(([, name, file, outer]) => ({ name: name!, file: file!, outer }));

/** The code files `text` names in any other form (the old `file:line` too): nothing would check those. */
export const unreadable = (text: string): string[] =>
  text.replace(REF, "").match(/`[^`]*\.tsx?\b[^`]*`/g) ?? [];

const isDefinition = (n: ts.Node): n is ts.NamedDeclaration =>
  ts.isVariableDeclaration(n) ||
  ts.isClassDeclaration(n) ||
  ts.isInterfaceDeclaration(n) ||
  ts.isTypeAliasDeclaration(n) ||
  // An overload's signature has no body: the function is defined once.
  ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.body !== undefined);

function find(root: ts.Node, wanted: (n: ts.Node) => boolean): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (n: ts.Node): void => {
    if (wanted(n)) found.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

const parse = (file: string, code: string) =>
  ts.createSourceFile(
    file,
    code,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

const definitions = (source: ts.SourceFile, name: string) =>
  find(source, (n) => isDefinition(n) && n.name?.getText() === name);

/** Where a name is introduced (a definition, a parameter, a destructured name), not used. */
const introduces = (parent: ts.Node, n: ts.Node) =>
  (isDefinition(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === n;

/** The values given to `name` in `outer`, as an object property or a JSX attribute. */
const values = (outer: ts.Node, name: string) =>
  find(outer, (n) => (ts.isPropertyAssignment(n) || ts.isJsxAttribute(n)) && n.name.getText() === name).map(
    (n) => (n as ts.PropertyAssignment | ts.JsxAttribute).initializer,
  );

/** A use: the identifier, the dotted access (`files.url`, over several lines too) or the whole string. */
const uses = (outer: ts.Node, name: string) =>
  find(
    outer,
    (n) =>
      (ts.isStringLiteralLike(n) && n.text === name) ||
      ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) &&
        n.getText().replace(/\s+/g, "") === name &&
        !introduces(n.parent, n)),
  );

/** What is wrong with `e`, and how to put it right; undefined when it holds. `code` is undefined for a missing file. */
export function evidenceProblem(e: Evidence, code: string | undefined): string | undefined {
  const where = `\`${e.name}\` (\`${e.file}\`${e.outer === undefined ? "" : ` \`${e.outer}\``})`;
  if (code === undefined) return `${where}: 파일이 없다. 옮긴 파일의 경로로 고친다.`;
  const [defined = e.name, attribute] = e.outer?.split(".") ?? [];
  const at = definitions(parse(e.file, code), defined);
  if (at.length === 0)
    return `${where}: 이 파일에 \`${defined}\`의 정의가 없다. 바뀐 이름이나 옮긴 파일로 고친다.`;
  if (at.length > 1)
    return `${where}: 이 파일에 \`${defined}\`의 정의가 ${at.length}개라 자리를 알 수 없다. 정의가 하나뿐인 바깥 이름으로 적는다.`;
  let place: ts.Node | undefined = at[0]!;
  if (attribute !== undefined) {
    const given = values(place, attribute);
    if (given.length !== 1)
      return `${where}: \`${defined}\` 안에 \`${attribute}\` 속성이 ${given.length}개다. 꼭 하나인 속성으로 적는다.`;
    place = given[0];
  }
  if (e.outer !== undefined && (!place || uses(place, e.name).length === 0))
    return `${where}: \`${e.outer}\` 안에서 \`${e.name}\`을(를) 쓰지 않는다. 지금 쓰는 자리의 바깥 이름으로 고친다.`;
  return undefined;
}

const TEST = ["it", "test"];

/** Whether the file imports `name`, `it` or `test`, from vitest or Playwright. */
const importsTest = (source: ts.SourceFile, name: string) =>
  source.statements.some((s) => {
    if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier)) return false;
    const names = s.importClause?.namedBindings;
    return (
      ["vitest", "@playwright/test"].includes(s.moduleSpecifier.text) &&
      !!names &&
      ts.isNamedImports(names) &&
      names.elements.some((e) => e.name.text === name && TEST.includes((e.propertyName ?? e.name).text))
    );
  });

/** What a call is made of: `it`, `.each`, `.skip` of `it.each(…)`, `describe.skip.each(…)`; its first name last. */
const chain = (n: ts.Node): string[] =>
  ts.isIdentifier(n)
    ? [n.text]
    : ts.isPropertyAccessExpression(n)
      ? [n.name.text, ...chain(n.expression)]
      : ts.isCallExpression(n)
        ? chain(n.expression)
        : ts.isTaggedTemplateExpression(n)
          ? chain(n.tag)
          : [""];

const inSkipped = (n: ts.Node): boolean =>
  !!n.parent &&
  ((ts.isCallExpression(n.parent) && chain(n.parent.expression).some((c) => /^(skip|fixme|todo)$/.test(c))) ||
    inSkipped(n.parent));

/**
 * #725: the whole names of the tests `code` has, as written there (`%s` and `${…}` too): calls of the `it` and `test`
 * it imports from vitest or Playwright, with a table or a condition too (`it.each(…)`, `it.skipIf(…)`) — never
 * `it.skip`, nor one in a `describe.skip`. A file that gives one of the two names to something else as well is refused,
 * whosever a call is. A skip decided while the test runs is not seen.
 */
export function testNames(file: string, code: string): string[] {
  const source = parse(file, code);
  const own = find(
    source,
    (n) =>
      ts.isIdentifier(n) &&
      TEST.includes(n.text) &&
      (introduces(n.parent, n) || (ts.isFunctionExpression(n.parent) && n.parent.name === n)),
  )[0];
  if (own)
    throw new Error(
      `${file}: \`${own.getText()}\`을(를) 이 파일에서 다시 선언해 시험을 가려낼 수 없다. 다른 이름을 쓴다.`,
    );
  const names = TEST.filter((name) => importsTest(source, name));
  const isTest = ([name = "", ...more]: string[]) =>
    names.includes(name) && more.every((m) => /^(each|for|skipIf|runIf|only)$/.test(m));
  return find(
    source,
    (n) => ts.isCallExpression(n) && isTest(chain(n.expression).reverse()) && !inSkipped(n),
  ).flatMap((n) => {
    const name = (n as ts.CallExpression).arguments[0];
    if (!name) return [];
    if (ts.isStringLiteralLike(name)) return [name.text];
    return ts.isTemplateExpression(name) ? [name.getText().slice(1, -1)] : [];
  });
}
