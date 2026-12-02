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
  const declarations = (id) => {
    checker ??= scopeOf(source);
    const flags = ts.SymbolFlags.Value | ts.SymbolFlags.Alias;
    return checker.resolveName(id.text, id, flags, false)?.declarations;
  };
  const isFree = (id) => !declarations(id)?.some(shadowsCommonJs);
  const isFactoryCall = (node) => isCreateRequireCall(node, declarations, isFree);
  const isCreatedRequire = (callee) => {
    if (ts.isCallExpression(callee)) return isFactoryCall(callee);
    if (!ts.isIdentifier(callee)) return false;
    // Follow only a const initialized by the factory, not copies or reassignments.
    return (
      declarations(callee)?.some(
        (declaration) => isConstVariable(declaration) && isFactoryCall(declaration.initializer),
      ) ?? false
    );
  };
  const visit = (node) => {
    const specifier = moduleSpecifier(node, isFree, isCreatedRequire);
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

/** Bind the already parsed file only when a loader identifier needs scope resolution. */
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

function moduleSpecifier(node, isFree, isCreatedRequire) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal;
  if (!ts.isCallExpression(node)) return undefined;
  const specifier = node.arguments[0];
  if (!(specifier && ts.isStringLiteralLike(specifier))) return undefined;
  const callee = node.expression;
  return callee.kind === ts.SyntaxKind.ImportKeyword ||
    isRequire(callee, isFree) ||
    isCreatedRequire(callee)
    ? specifier
    : undefined;
}

function isConstVariable(declaration) {
  return (
    ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const) !== 0
  );
}

function isNodeModule(specifier) {
  return (
    specifier &&
    ts.isStringLiteralLike(specifier) &&
    (specifier.text === 'node:module' || specifier.text === 'module')
  );
}

function isNodeModuleRequire(node, isFree) {
  if (!(node && ts.isCallExpression(node) && isNodeModule(node.arguments[0]))) return false;
  const callee = node.expression;
  return ts.isIdentifier(callee) && callee.text === 'require' && isFree(callee);
}

function isCreateRequireProperty(node) {
  return node && ts.isPropertyAccessExpression(node) && node.name.text === 'createRequire';
}

function isCreateRequireCall(node, declarations, isFree) {
  if (!(node && ts.isCallExpression(node))) return false;
  const callee = node.expression;
  if (isCreateRequireProperty(callee)) {
    const receiver = callee.expression;
    return (
      isNodeModuleRequire(receiver, isFree) ||
      (ts.isIdentifier(receiver) &&
        declarations(receiver)?.some((declaration) => isNodeModuleBinding(declaration, isFree)))
    );
  }
  return (
    ts.isIdentifier(callee) &&
    declarations(callee)?.some((declaration) => isCreateRequireImport(declaration, isFree))
  );
}

function isNodeModuleBinding(declaration, isFree) {
  if (ts.isNamespaceImport(declaration)) {
    const clause = declaration.parent;
    return !clause.isTypeOnly && isNodeModule(clause.parent.moduleSpecifier);
  }
  if (ts.isImportClause(declaration)) {
    return !declaration.isTypeOnly && isNodeModule(declaration.parent.moduleSpecifier);
  }
  if (ts.isImportEqualsDeclaration(declaration)) {
    const reference = declaration.moduleReference;
    return (
      !declaration.isTypeOnly &&
      ts.isExternalModuleReference(reference) &&
      isNodeModule(reference.expression)
    );
  }
  return isConstVariable(declaration) && isNodeModuleRequire(declaration.initializer, isFree);
}

function isCreateRequireImport(declaration, isFree) {
  if (ts.isImportSpecifier(declaration)) {
    const clause = declaration.parent.parent;
    return (
      !(declaration.isTypeOnly || clause.isTypeOnly) &&
      (declaration.propertyName ?? declaration.name).text === 'createRequire' &&
      isNodeModule(clause.parent.moduleSpecifier)
    );
  }
  if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)) {
    const variable = declaration.parent.parent;
    return (
      !declaration.dotDotDotToken &&
      (declaration.propertyName ?? declaration.name).text === 'createRequire' &&
      isConstVariable(variable) &&
      isNodeModuleRequire(variable.initializer, isFree)
    );
  }
  return (
    isConstVariable(declaration) &&
    isCreateRequireProperty(declaration.initializer) &&
    isNodeModuleRequire(declaration.initializer.expression, isFree)
  );
}

function isRequire(node, isFree) {
  if (ts.isIdentifier(node)) return node.text === 'require' && isFree(node);
  if (!(ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression))) return false;
  const receiver = node.expression;
  const native =
    (receiver.text === 'module' && node.name.text === 'require') ||
    (receiver.text === 'require' && node.name.text === 'resolve');
  return native && isFree(receiver);
}
