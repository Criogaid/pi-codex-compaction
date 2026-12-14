import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { isCallExpression, isExportDeclaration, isImportDeclaration, isStringLiteralLikeNode, SyntaxKind, type Node } from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("local imports resolve in the published sources and the compiled tests without explicit any", () => {
  const api = new API();
  try {
    const config = resolve(root, "tsconfig.json");
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    assert.ok(project);
    const sources = new Set(readdirSync(resolve(root, "src")).filter(name => name.endsWith(".ts"))
      .map(name => resolve(root, "src", name)));
    for (const dir of ["src", "tests"]) {
      for (const name of readdirSync(resolve(root, dir))) {
        if (!name.endsWith(".ts")) continue;
        const file = resolve(root, dir, name);
        const source = project.program.getSourceFile(file);
        assert.ok(source, `${file} must participate in the build`);
        function visit(node: Node): void {
          assert.notEqual(node.kind, SyntaxKind.AnyKeyword, `${file} at offset ${node.pos}: narrow unknown at the boundary`);
          const specifier = isImportDeclaration(node) || isExportDeclaration(node) ? node.moduleSpecifier
            : isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
          if (specifier && isStringLiteralLikeNode(specifier) && specifier.text.startsWith(".")) {
            const target = specifier.text;
            if (dir === "src") {
              assert.ok(sources.has(resolve(root, dir, target)), `${file}: ${target} must name a shipped .ts file`);
            } else {
              assert.ok(target.endsWith(".js"), `${file}: ${target} must name a compiled .js file`);
            }
          }
          node.forEachChild(visit);
        }
        visit(source);
      }
    }
  } finally {
    api.close();
  }
});
