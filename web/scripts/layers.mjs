import { dirname, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "../src");

function allowed([layer, slice], [target, name]) {
  if (target === "shared") return true;
  if (layer === "pages" && target === "features") return true;

  return layer === target && slice === name;
}

function create(context) {
  const file = context.filename;
  const from = relative(root, file).split(sep);
  if (from[0] === "..") return {};
  if (!["pages", "features", "shared"].includes(from[0]) || from.length < 3) {
    return {
      Program(node) {
        context.report({
          node,
          message:
            "src 以下のコードは pages、features、shared の各ディレクトリに配置してください。",
        });
      },
    };
  }

  function check(source) {
    if (!source) return;
    const specifier =
      source.type === "TemplateLiteral" && !source.expressions.length
        ? source.quasis[0].value.cooked
        : source.value;
    if (typeof specifier !== "string") {
      context.report({
        node: source,
        message: "依存方向を検査できるようにモジュールのパスは文字列リテラルで指定してください。",
      });

      return;
    }
    if (!specifier.startsWith(".") && !specifier.startsWith("/")) return;
    const path = specifier.split(/[?#]/)[0];
    const resolvedPath = path.startsWith("/src/")
      ? resolve(root, "..", "." + path)
      : resolve(dirname(file), path);
    const to = relative(root, resolvedPath).split(sep);
    if (!allowed(from, to)) {
      context.report({
        node: source,
        message: `${from.slice(0, 2).join("/")} から ${specifier} は参照できません。画面間や機能間の連携は pages で組み立ててください。`,
      });
    }
  }

  return {
    ImportDeclaration: (node) => check(node.source),
    ExportNamedDeclaration: (node) => check(node.source),
    ExportAllDeclaration: (node) => check(node.source),
    ImportExpression: (node) => check(node.source),
    TSImportType: (node) => check(node.source ?? node.parameter),
    TSExternalModuleReference: (node) => check(node.expression),
    CallExpression(node) {
      if (node.callee.name === "require") check(node.arguments[0]);
    },
  };
}

export default {
  meta: { name: "layers" },
  rules: { dependencies: { meta: { type: "problem" }, create } },
};
