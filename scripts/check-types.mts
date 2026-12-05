import ts from 'typescript';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'node:path';

const root = fileURLToPath(new URL('../../', import.meta.url));
const errors: string[] = [];

for (const configName of ['tsconfig.json', 'tsconfig.scripts.json']) {
  const configPath = join(root, configName);
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const { fileNames, options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  if (!options.strict || options.noImplicitAny === false || options.strictNullChecks === false
      || options.useUnknownInCatchVariables === false || options.noCheck) {
    errors.push(configName + ' must retain strict type checking.');
    continue;
  }
  const program = ts.createProgram(fileNames, options);
  const checker = program.getTypeChecker();
  function hasUntypedPart(type: ts.Type, seen = new Set<ts.Type>()): boolean {
    if (seen.has(type)) return false;
    seen.add(type);
    if (type.flags & ts.TypeFlags.Any) return true;
    if (type.isUnionOrIntersection()) return type.types.some((part) => hasUntypedPart(part, seen));
    if (type.flags & ts.TypeFlags.Object && ((type as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) {
      return checker.getTypeArguments(type as ts.TypeReference).some((part) => hasUntypedPart(part, seen));
    }
    return false;
  }
  for (const source of fileNames.map((file) => program.getSourceFile(file))) {
    if (!source) continue;
    const displayName = relative(root, source.fileName);
    const report = (position: number, message: string) => {
      const { line, character } = source.getLineAndCharacterOfPosition(position);
      errors.push(displayName + ':' + (line + 1) + ':' + (character + 1) + ' ' + message);
    };

    // Scan comments so string literals that describe a directive are harmless.
    const scanner = ts.createScanner(options.target ?? ts.ScriptTarget.ES2022, false, ts.LanguageVariant.Standard, source.text);
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      if ((token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia)
          && /@ts-(?:ignore|nocheck|expect-error)\b/.test(scanner.getTokenText())) {
        report(scanner.getTokenStart(), 'TypeScript suppression directives are disallowed.');
      }
    }

    function visit(node: ts.Node): void {
      if (node.kind === ts.SyntaxKind.AnyKeyword) report(node.getStart(), 'Use a concrete type or narrow unknown.');
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) {
        if (hasUntypedPart(checker.getTypeAtLocation(node.name))) {
          report(node.name.getStart(), 'This binding has an untyped value.');
        }
      }
      if (ts.isFunctionLike(node) && 'body' in node && node.body) {
        const signature = checker.getSignatureFromDeclaration(node);
        if (signature && hasUntypedPart(checker.getReturnTypeOfSignature(signature))) {
          report(node.getStart(), 'This function returns an untyped value.');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
