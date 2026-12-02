import { dirname, relative } from 'node:path';
import ts from 'typescript';

const allowed: Record<string, readonly string[]> = {
  'src/contracts': [],
  'src/kernel': ['src/contracts'],
  'src/control': ['src/contracts'],
  'src/adapters': ['src/contracts'],
  plugins: ['src/contracts'],
  web: ['src/contracts'],
  'src/bootstrap': ['src/contracts', 'src/kernel', 'src/control', 'src/adapters', 'plugins'],
};

function layer(file: string) {
  return Object.keys(allowed).find(root => file.startsWith(`${root}/`));
}

export function boundaryViolations(configPath: string): string[] {
  const root = dirname(configPath);
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const moduleCache = ts.createModuleResolutionCache(root, ts.sys.useCaseSensitiveFileNames ? file => file : file => file.toLowerCase());
  const violations = new Set<string>();
  const local = (path: string) => relative(root, path).replaceAll('\\', '/');

  for (const file of program.getSourceFiles()) {
    const from = local(file.fileName);
    const sourceLayer = layer(from);
    if (!sourceLayer || file.isDeclarationFile) continue;
    function visit(node: ts.Node) {
      let specifier: ts.Node | undefined;
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
      if (ts.isExternalModuleReference(node)) specifier = node.expression;
      if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
      if (ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
           (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        specifier = node.arguments[0];
        const localTaskEntry = from === 'src/bootstrap/local-tasks.ts' && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          specifier && ts.isIdentifier(specifier) && specifier.text === 'moduleUrl';
        if (!localTaskEntry && (!specifier || !ts.isStringLiteralLike(specifier))) violations.add(`${from} -> non-literal import`);
      }
      if (specifier && ts.isStringLiteralLike(specifier)) {
        const target = ts.resolveModuleName(specifier.text, file.fileName, parsed.options, ts.sys, moduleCache).resolvedModule;
        if (target && !target.isExternalLibraryImport) {
          const to = local(target.resolvedFileName);
          const targetLayer = layer(to);
          if (!targetLayer || (sourceLayer !== targetLayer && !allowed[sourceLayer!]?.includes(targetLayer))) {
            violations.add(`${from} -> ${to}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  return [...violations].sort();
}
