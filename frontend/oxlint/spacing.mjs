function group(statement, testFile) {
  const node = statement.declaration ?? statement;
  switch (node.type) {
    case "ImportDeclaration":
      return "import";
    case "FunctionDeclaration":
      return "function";
    case "TSTypeAliasDeclaration":
    case "TSInterfaceDeclaration":
      return "type";
    case "VariableDeclaration":
      return "declaration";
    case "ReturnStatement":
      return "return";
    case "ExpressionStatement": {
      let expression = node.expression;
      if (expression.type === "AwaitExpression") expression = expression.argument;
      if (expression.type !== "CallExpression") break;
      if (/^use[A-Z]/.test(expression.callee.name)) return "hook";
      if (!testFile) break;
      while (expression.type === "CallExpression" || expression.type === "MemberExpression") {
        expression = expression.callee ?? expression.object;
      }
      if (["assert", "expect"].includes(expression.name)) return "assertion";
      if (expression.name === "test") return "test";
      if (node.expression.type === "AwaitExpression") return "action";
    }
  }

  return "other";
}

function separate(a, b, topLevel) {
  if (["function", "hook", "test"].includes(a) || ["function", "hook", "test"].includes(b)) {
    return true;
  }
  if (a === b) return false;

  return (
    topLevel ||
    a === "assertion" ||
    b === "assertion" ||
    b === "return" ||
    (b === "action" && (a === "declaration" || a === "other"))
  );
}

function create(context) {
  const tests = /\.(spec|unit)\.tsx?$/.test(context.filename);
  const source = context.sourceCode;

  function check({ body, type }) {
    let previous;
    for (const [index, node] of body.entries()) {
      const current = group(node, tests);
      const before = body[index - 1];
      if (before && separate(previous, current, type === "Program")) {
        const comments = source.getCommentsBefore(node);
        const first =
          comments.find((comment) => comment.loc.start.line > before.loc.end.line) ?? node;
        if (first.loc.start.line === before.loc.end.line + 1) {
          context.report({
            node,
            message: "処理のまとまりの間に空行を入れてください。",
            fix: (fixer) =>
              fixer.insertTextBeforeRange(
                [first.range[0] - first.loc.start.column, first.range[0]],
                "\n",
              ),
          });
        }
      }
      previous = current;
    }
  }

  return { Program: check, BlockStatement: check };
}

export default {
  meta: { name: "desk" },
  rules: { spacing: { meta: { type: "layout", fixable: "whitespace" }, create } },
};
