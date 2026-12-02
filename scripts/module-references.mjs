import { resolve } from 'node:path';
import ts from 'typescript-5.4';

const NODE_NEXT = { module: ts.ModuleKind.NodeNext };
const SCOPE = { allowJs: true, noLib: true, noResolve: true, types: [] };

/** Use the same module classification as tsc, with a package.json cache for this scan. */
export function moduleSourceReader(options = NODE_NEXT) {
  const canonical = ts.sys.useCaseSensitiveFileNames
    ? (file) => file
    : (file) => file.toLowerCase();
  const cache = ts.createModuleResolutionCache(ts.sys.getCurrentDirectory(), canonical, options);
  const setExternalModuleIndicator = ts.getSetExternalModuleIndicator(options);
  return (file, text) => {
    const name = resolve(file).replaceAll('\\', '/');
    const impliedNodeFormat = ts.getImpliedNodeFormatForFile(
      name,
      cache.getPackageJsonInfoCache(),
      ts.sys,
      options,
    );
    return ts.createSourceFile(name, text, {
      languageVersion: ts.ScriptTarget.Latest,
      impliedNodeFormat,
      setExternalModuleIndicator,
    });
  };
}

/** The package that a module specifier names: `@scope/name` or `name`, without a subpath. */
export function moduleName(specifier) {
  const [first, second] = specifier.split('/');
  return first.startsWith('@') ? `${first}/${second}` : first;
}

/** Read literal imports, exports, augmentations, require calls and type references. */
export function moduleReferences(source) {
  const imports = [];
  let checker;
  const isFree = (id) => {
    checker ??= scopeOf(source);
    const symbol = checker.resolveName(id.text, id, ts.SymbolFlags.Value, false);
    return !symbol?.declarations?.some(shadowsCommonJs);
  };
  const visit = (node) => {
    const specifier = moduleSpecifier(node, isFree);
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push(specifier.text);
    ts.forEachChild(node, visit);
  };
  const external = ts.isExternalModule(source);
  for (const statement of source.statements) {
    recordAugmentations(statement, external, imports);
    visit(statement);
  }
  return {
    imports,
    types: source.typeReferenceDirectives.map(({ fileName }) => `@types/${fileName}`),
  };
}

function shadowsCommonJs(declaration) {
  // CommonJS export assignments do not bind a local name.
  if (ts.isIdentifier(declaration)) return false;
  if ((ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Ambient) === 0) return true;
  // An ambient variable is erased, but references to a directly exported one become
  // exports.name in CommonJS (unlike a separate export list).
  return (
    ts.isVariableDeclaration(declaration) &&
    (ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0
  );
}

/** Bind the already parsed file only when a CommonJS identifier needs scope resolution. */
function scopeOf(source) {
  const host = ts.createCompilerHost(SCOPE);
  host.getSourceFile = (file) => (file === source.fileName ? source : undefined);
  return ts.createProgram([source.fileName], SCOPE, host).getTypeChecker();
}

function isNamedModule(node) {
  return ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name);
}

function recordAugmentations(node, external, imports) {
  if (!isNamedModule(node)) return;
  if (external) {
    imports.push(node.name.text);
    return;
  }
  // A top-level declaration in a script defines an ambient module rather than importing it.
  // Only its nested, non-relative module names augment other modules.
  const { body } = node;
  if (!(body && ts.isModuleBlock(body))) return;
  for (const member of body.statements) {
    if (isNamedModule(member) && !ts.isExternalModuleNameRelative(member.name.text)) {
      imports.push(member.name.text);
    }
  }
}

function moduleSpecifier(node, isFree) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  return callee.kind === ts.SyntaxKind.ImportKeyword || isRequire(callee, isFree)
    ? node.arguments[0]
    : undefined;
}

function isRequire(node, isFree) {
  if (ts.isIdentifier(node)) return node.text === 'require';
  if (!(ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression))) return false;
  const receiver = node.expression;
  const native =
    (receiver.text === 'module' && node.name.text === 'require') ||
    (receiver.text === 'require' && node.name.text === 'resolve');
  return native && isFree(receiver);
}
