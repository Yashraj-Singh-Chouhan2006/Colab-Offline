import ts from 'typescript';
import { FileId } from '@offlinemesh/contracts';

export interface SyntaxDiagnostic {
  fileId: FileId;
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

export interface AstNodeSummary {
  kind: string;
  name?: string;
  startLine: number;
  endLine: number;
}

export interface ParameterInfo {
  name: string;
  optional: boolean;
  hasDefault: boolean;
  rest: boolean;
  typeAnnotation?: string;
}

export interface MemberSignatureInfo {
  name: string;
  kind: 'method' | 'property' | 'constructor' | 'getter' | 'setter';
  visibility?: 'public' | 'protected' | 'private';
  isStatic: boolean;
  parameters?: ParameterInfo[];
  returnType?: string;
  signature: string;
  startLine: number;
  endLine: number;
  /** Deterministic hash of the full member source text (signature + body). */
  contentHash?: string;
}

export type DeclarationKind =
  | 'function'
  | 'class'
  | 'variable'
  | 'interface'
  | 'type'
  | 'enum';

export interface DeclarationInfo {
  kind: DeclarationKind;
  name: string;
  exported: boolean;
  isDefaultExport: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  parameters?: ParameterInfo[];
  returnType?: string;
  members?: MemberSignatureInfo[];
  initializerKind?: string;
  /** Deterministic hash of the full declaration source text (signature + body/initializer). */
  contentHash?: string;
}

export interface ImportInfo {
  moduleSpecifier: string;
  namedImports: Array<{ name: string; alias?: string }>;
  defaultImport?: string;
  namespaceImport?: string;
  isTypeOnly: boolean;
  isSideEffectOnly: boolean;
  startLine: number;
  endLine: number;
}

export interface ExportInfo {
  name: string;
  localName?: string;
  isDefault: boolean;
  isReExport: boolean;
  moduleSpecifier?: string;
  startLine: number;
  endLine: number;
}

export interface IdentifierReference {
  name: string;
  line: number;
  column: number;
  isCallExpression: boolean;
  argumentCount?: number;
  /** True when the call uses a spread argument, so static arity cannot be proven. */
  hasSpreadArgument?: boolean;
  /** True for `obj.method()` style calls where `name` is a member name, not a local binding. */
  isMemberCall?: boolean;
  /** Identifier text of the receiver for member calls (e.g. `obj` in `obj.method()`). */
  memberObject?: string;
  enclosingDeclaration?: string;
}

export interface ParsedFileAnalysis {
  fileId: FileId;
  filePath: string;
  language: string;
  supported: boolean;
  diagnostics: SyntaxDiagnostic[];
  nodes: AstNodeSummary[];
  declarations: DeclarationInfo[];
  imports: ImportInfo[];
  exports: ExportInfo[];
  references: IdentifierReference[];
  unsupportedConstructs: string[];
}

const SUPPORTED_LANGUAGES = new Set([
  'typescript',
  'javascript',
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
]);
const SUPPORTED_EXTENSIONS = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs']);

function getExtension(filePath: string): string | undefined {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

export function isSupportedLanguage(language: string, filePath?: string): boolean {
  const norm = language.toLowerCase().trim();
  const ext = filePath ? getExtension(filePath) : undefined;
  if (ext && !SUPPORTED_EXTENSIONS.has(ext)) {
    // A known non-JS/TS extension cannot be treated as JS/TS solely because a language label says so.
    return false;
  }
  if (SUPPORTED_LANGUAGES.has(norm)) return true;
  if (norm === '' && ext && SUPPORTED_EXTENSIONS.has(ext)) return true;
  return false;
}

function getScriptKind(language: string, filePath: string): ts.ScriptKind {
  const ext = getExtension(filePath);
  if (ext === 'tsx') return ts.ScriptKind.TSX;
  if (ext === 'jsx') return ts.ScriptKind.JSX;
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return ts.ScriptKind.JS;
  if (ext === 'ts') return ts.ScriptKind.TS;

  const norm = language.toLowerCase().trim();
  if (norm === 'javascript' || norm === 'js' || norm === 'mjs' || norm === 'cjs') {
    return ts.ScriptKind.JS;
  }
  if (norm === 'jsx') return ts.ScriptKind.JSX;
  if (norm === 'tsx') return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function hasDefaultModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const modifiers = ts.getModifiers(node);
  return Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword));
}

function extractParameters(
  params: ts.NodeArray<ts.ParameterDeclaration>,
  sourceFile: ts.SourceFile,
): ParameterInfo[] {
  return params.map((p) => ({
    name: p.name.getText(sourceFile),
    optional: Boolean(p.questionToken),
    hasDefault: Boolean(p.initializer),
    rest: Boolean(p.dotDotDotToken),
    typeAnnotation: p.type ? p.type.getText(sourceFile) : undefined,
  }));
}

function formatParamSignature(params: ParameterInfo[]): string {
  return params
    .map((p) => {
      const prefix = p.rest ? '...' : '';
      const opt = p.optional ? '?' : '';
      const typePart = p.typeAnnotation ? `: ${p.typeAnnotation}` : '';
      const def = p.hasDefault ? ' = ...' : '';
      return `${prefix}${p.name}${opt}${typePart}${def}`;
    })
    .join(', ');
}

/**
 * Deterministic 64-bit FNV-1a-like hash (two 32-bit lanes) used to compare
 * declaration contents without retaining duplicate source text in every AST
 * summary. This is a content fingerprint, not a cryptographic hash.
 */
function hashContent(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function getLineSpan(node: ts.Node, sourceFile: ts.SourceFile): { startLine: number; endLine: number } {
  const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
  return {
    startLine: start.line + 1,
    endLine: Math.max(start.line + 1, end.line + 1),
  };
}

function extractClassMembers(
  classNode: ts.ClassDeclaration,
  sourceFile: ts.SourceFile,
): MemberSignatureInfo[] {
  const members: MemberSignatureInfo[] = [];

  for (const member of classNode.members) {
    const span = getLineSpan(member, sourceFile);
    const contentHash = hashContent(member.getText(sourceFile));
    const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
    const isStatic = Boolean(modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword));
    let visibility: MemberSignatureInfo['visibility'];
    if (modifiers?.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword)) visibility = 'private';
    else if (modifiers?.some((m) => m.kind === ts.SyntaxKind.ProtectedKeyword)) visibility = 'protected';
    else if (modifiers?.some((m) => m.kind === ts.SyntaxKind.PublicKeyword)) visibility = 'public';

    if (ts.isConstructorDeclaration(member)) {
      const params = extractParameters(member.parameters, sourceFile);
      members.push({
        name: 'constructor',
        kind: 'constructor',
        visibility,
        isStatic: false,
        parameters: params,
        signature: `constructor(${formatParamSignature(params)})`,
        contentHash,
        ...span,
      });
    } else if (ts.isMethodDeclaration(member)) {
      const name = member.name.getText(sourceFile);
      const params = extractParameters(member.parameters, sourceFile);
      const returnType = member.type ? member.type.getText(sourceFile) : undefined;
      members.push({
        name,
        kind: 'method',
        visibility,
        isStatic,
        parameters: params,
        returnType,
        signature: `${isStatic ? 'static ' : ''}${name}(${formatParamSignature(params)})${returnType ? `: ${returnType}` : ''}`,
        contentHash,
        ...span,
      });
    } else if (ts.isPropertyDeclaration(member)) {
      const name = member.name.getText(sourceFile);
      const typeAnn = member.type ? member.type.getText(sourceFile) : undefined;
      members.push({
        name,
        kind: 'property',
        visibility,
        isStatic,
        returnType: typeAnn,
        signature: `${isStatic ? 'static ' : ''}${name}${member.questionToken ? '?' : ''}${typeAnn ? `: ${typeAnn}` : ''}`,
        contentHash,
        ...span,
      });
    } else if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
      const name = member.name.getText(sourceFile);
      const kind = ts.isGetAccessorDeclaration(member) ? 'getter' : 'setter';
      const params = extractParameters(member.parameters, sourceFile);
      const returnType = member.type ? member.type.getText(sourceFile) : undefined;
      members.push({
        name,
        kind,
        visibility,
        isStatic,
        parameters: params,
        returnType,
        signature: `${kind === 'getter' ? 'get ' : 'set '}${name}(${formatParamSignature(params)})${returnType ? `: ${returnType}` : ''}`,
        contentHash,
        ...span,
      });
    }
  }

  return members;
}

/**
 * Bounded cache of parsed file analyses. Parsed analyses are treated as
 * immutable by the semantic-analysis package; the cache makes repeated
 * three-way/cross-file analysis over unchanged files cheap for medium/large
 * projects while bounding memory growth.
 */
const MAX_PARSE_CACHE_ENTRIES = 512;
const parseCache = new Map<string, ParsedFileAnalysis>();

export function clearParseCache(): void {
  parseCache.clear();
}

export function getParseCacheSize(): number {
  return parseCache.size;
}

type SourceFileWithParseDiagnostics = ts.SourceFile & {
  parseDiagnostics?: readonly ts.Diagnostic[];
};

/**
 * Returns syntactic diagnostics using the parser's direct diagnostics when
 * available, with a public-API fallback (transpileModule) if the internal
 * property is absent in a future TypeScript version.
 */
function getParseDiagnostics(
  sourceFile: ts.SourceFile,
  filePath: string,
  content: string,
): readonly ts.Diagnostic[] {
  const internal = (sourceFile as SourceFileWithParseDiagnostics).parseDiagnostics;
  if (Array.isArray(internal)) return internal;

  const ext = getExtension(filePath);
  const jsx =
    ext === 'tsx'
      ? ts.JsxEmit.ReactJSX
      : ext === 'jsx'
        ? ts.JsxEmit.Preserve
        : undefined;
  const transpiled = ts.transpileModule(content, {
    fileName: filePath,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      allowJs: true,
      ...(jsx !== undefined ? { jsx } : {}),
    },
  });
  return (transpiled.diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
}

/**
 * Parses a JS/TS file deterministically using the TypeScript Compiler API.
 * Extracts syntax diagnostics, declarations, signatures, imports, exports, and identifier references.
 */
export function parseSourceFile(params: {
  fileId: FileId;
  filePath: string;
  language: string;
  content: string;
}): ParsedFileAnalysis {
  const cacheKey = `${params.fileId}\u0000${params.filePath}\u0000${params.language}\u0000${params.content}`;
  const cached = parseCache.get(cacheKey);
  if (cached) return cached;

  const result = parseSourceFileUncached(params);
  if (parseCache.size >= MAX_PARSE_CACHE_ENTRIES) {
    const oldestKey = parseCache.keys().next().value;
    if (oldestKey !== undefined) parseCache.delete(oldestKey);
  }
  parseCache.set(cacheKey, result);
  return result;
}

function parseSourceFileUncached(params: {
  fileId: FileId;
  filePath: string;
  language: string;
  content: string;
}): ParsedFileAnalysis {
  const { fileId, filePath, language, content } = params;
  if (!isSupportedLanguage(language, filePath)) {
    return {
      fileId,
      filePath,
      language,
      supported: false,
      diagnostics: [],
      nodes: [],
      declarations: [],
      imports: [],
      exports: [],
      references: [],
      unsupportedConstructs: [
        `Language "${language}" (${filePath}) is outside JS/TS semantic analysis support; falling back to text-level analysis.`,
      ],
    };
  }

  const scriptKind = getScriptKind(language, filePath);
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.ES2022,
    true,
    scriptKind,
  );

  const parseDiagnosticsRaw = getParseDiagnostics(sourceFile, filePath, content);

  const diagnostics: SyntaxDiagnostic[] = parseDiagnosticsRaw.map((d) => {
    const pos = d.start !== undefined
      ? sourceFile.getLineAndCharacterOfPosition(d.start)
      : { line: 0, character: 0 };
    return {
      fileId,
      line: pos.line + 1,
      column: pos.character + 1,
      message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
      severity: 'error',
    };
  });

  const nodes: AstNodeSummary[] = [];
  const declarations: DeclarationInfo[] = [];
  const imports: ImportInfo[] = [];
  const exports: ExportInfo[] = [];
  const references: IdentifierReference[] = [];
  const unsupportedConstructs = new Set<string>();

  for (const stmt of sourceFile.statements) {
    const span = getLineSpan(stmt, sourceFile);

    if (ts.isImportDeclaration(stmt)) {
      const moduleSpecifier = ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : stmt.moduleSpecifier.getText(sourceFile);

      const clause = stmt.importClause;
      const namedImports: Array<{ name: string; alias?: string }> = [];
      let defaultImport: string | undefined;
      let namespaceImport: string | undefined;
      const isTypeOnly = Boolean(clause?.isTypeOnly);

      if (clause) {
        if (clause.name) {
          defaultImport = clause.name.text;
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            namespaceImport = clause.namedBindings.name.text;
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              if (spec.propertyName) {
                namedImports.push({
                  name: spec.propertyName.text,
                  alias: spec.name.text,
                });
              } else {
                namedImports.push({ name: spec.name.text });
              }
            }
          }
        }
      }

      imports.push({
        moduleSpecifier,
        namedImports,
        defaultImport,
        namespaceImport,
        isTypeOnly,
        isSideEffectOnly: !clause,
        ...span,
      });

      nodes.push({
        kind: 'ImportDeclaration',
        name: moduleSpecifier,
        ...span,
      });
    } else if (ts.isExportDeclaration(stmt)) {
      const moduleSpecifier = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : undefined;
      const isReExport = Boolean(moduleSpecifier);

      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exports.push({
            name: el.name.text,
            localName: el.propertyName?.text ?? el.name.text,
            isDefault: el.name.text === 'default',
            isReExport,
            moduleSpecifier,
            ...span,
          });
        }
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        exports.push({
          name: stmt.exportClause.name.text,
          localName: '*',
          isDefault: false,
          isReExport: true,
          moduleSpecifier,
          ...span,
        });
      } else if (isReExport) {
        exports.push({
          name: '*',
          localName: '*',
          isDefault: false,
          isReExport: true,
          moduleSpecifier,
          ...span,
        });
      }

      nodes.push({
        kind: 'ExportDeclaration',
        name: moduleSpecifier,
        ...span,
      });
    } else if (ts.isExportAssignment(stmt)) {
      exports.push({
        name: 'default',
        localName: ts.isIdentifier(stmt.expression) ? stmt.expression.text : undefined,
        isDefault: true,
        isReExport: false,
        ...span,
      });
      nodes.push({ kind: 'ExportAssignment', name: 'default', ...span });
    } else if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? '<anonymous>';
      const exported = hasExportModifier(stmt);
      const isDefaultExport = hasDefaultModifier(stmt);
      const params = extractParameters(stmt.parameters, sourceFile);
      const returnType = stmt.type ? stmt.type.getText(sourceFile) : undefined;
      const signature = `function ${name}(${formatParamSignature(params)})${returnType ? `: ${returnType}` : ''}`;

      declarations.push({
        kind: 'function',
        name,
        exported,
        isDefaultExport,
        parameters: params,
        returnType,
        signature,
        contentHash: hashContent(stmt.getText(sourceFile)),
        ...span,
      });
      if (exported) {
        exports.push({
          name: isDefaultExport ? 'default' : name,
          localName: name,
          isDefault: isDefaultExport,
          isReExport: false,
          ...span,
        });
      }
      nodes.push({ kind: 'FunctionDeclaration', name, ...span });
    } else if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? '<anonymous>';
      const exported = hasExportModifier(stmt);
      const isDefaultExport = hasDefaultModifier(stmt);
      const members = extractClassMembers(stmt, sourceFile);
      const heritage = stmt.heritageClauses
        ? stmt.heritageClauses.map((h) => h.getText(sourceFile)).join(' ')
        : '';
      const signature = `class ${name}${heritage ? ` ${heritage}` : ''} { ${members.map((m) => m.signature).join('; ')} }`;

      declarations.push({
        kind: 'class',
        name,
        exported,
        isDefaultExport,
        members,
        signature,
        contentHash: hashContent(stmt.getText(sourceFile)),
        ...span,
      });
      if (exported) {
        exports.push({
          name: isDefaultExport ? 'default' : name,
          localName: name,
          isDefault: isDefaultExport,
          isReExport: false,
          ...span,
        });
      }
      nodes.push({ kind: 'ClassDeclaration', name, ...span });
    } else if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      const declFlags = stmt.declarationList.flags & ts.NodeFlags.Const
        ? 'const'
        : stmt.declarationList.flags & ts.NodeFlags.Let
          ? 'let'
          : 'var';

      for (const decl of stmt.declarationList.declarations) {
        const name = decl.name.getText(sourceFile);
        const typeAnn = decl.type ? decl.type.getText(sourceFile) : undefined;
        let params: ParameterInfo[] | undefined;
        let returnType = typeAnn;
        let initializerKind: string | undefined;

        if (decl.initializer) {
          if (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer)) {
            initializerKind = 'function';
            params = extractParameters(decl.initializer.parameters, sourceFile);
            if (!returnType && decl.initializer.type) {
              returnType = decl.initializer.type.getText(sourceFile);
            }
          } else {
            initializerKind = ts.SyntaxKind[decl.initializer.kind];
          }
        }

        const signature = params
          ? `${declFlags} ${name} = (${formatParamSignature(params)})${returnType ? `: ${returnType}` : ''} => ...`
          : `${declFlags} ${name}${typeAnn ? `: ${typeAnn}` : ''}`;

        declarations.push({
          kind: 'variable',
          name,
          exported,
          isDefaultExport: false,
          parameters: params,
          returnType,
          initializerKind,
          signature,
          contentHash: hashContent(decl.getText(sourceFile)),
          ...span,
        });
        if (exported) {
          exports.push({
            name,
            localName: name,
            isDefault: false,
            isReExport: false,
            ...span,
          });
        }
        nodes.push({ kind: 'VariableDeclaration', name, ...span });
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      const name = stmt.name.text;
      const exported = hasExportModifier(stmt);
      declarations.push({
        kind: 'interface',
        name,
        exported,
        isDefaultExport: false,
        signature: `interface ${name}`,
        contentHash: hashContent(stmt.getText(sourceFile)),
        ...span,
      });
      if (exported) {
        exports.push({ name, localName: name, isDefault: false, isReExport: false, ...span });
      }
      nodes.push({ kind: 'InterfaceDeclaration', name, ...span });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      const name = stmt.name.text;
      const exported = hasExportModifier(stmt);
      declarations.push({
        kind: 'type',
        name,
        exported,
        isDefaultExport: false,
        signature: `type ${name} = ${stmt.type.getText(sourceFile)}`,
        contentHash: hashContent(stmt.getText(sourceFile)),
        ...span,
      });
      if (exported) {
        exports.push({ name, localName: name, isDefault: false, isReExport: false, ...span });
      }
      nodes.push({ kind: 'TypeAliasDeclaration', name, ...span });
    } else if (ts.isEnumDeclaration(stmt)) {
      const name = stmt.name.text;
      const exported = hasExportModifier(stmt);
      declarations.push({
        kind: 'enum',
        name,
        exported,
        isDefaultExport: false,
        signature: `enum ${name}`,
        contentHash: hashContent(stmt.getText(sourceFile)),
        ...span,
      });
      if (exported) {
        exports.push({ name, localName: name, isDefault: false, isReExport: false, ...span });
      }
      nodes.push({ kind: 'EnumDeclaration', name, ...span });
    }
  }

  // Mark the local declaration targeted by `export default foo;` so cross-file
  // default-import arity/symbol checks can resolve it.
  for (const exp of exports) {
    if (exp.isDefault && !exp.isReExport && exp.localName) {
      for (const decl of declarations) {
        if (decl.name === exp.localName) {
          decl.isDefaultExport = true;
        }
      }
    }
  }

  // Walk AST to collect identifier references, call expressions, and unsupported dynamic constructs
  function visit(
    node: ts.Node,
    enclosingDeclaration?: string,
    currentClass?: string,
  ): void {
    let nextEnclosing = enclosingDeclaration;
    let nextClass = currentClass;
    if (ts.isFunctionDeclaration(node) && node.name) {
      nextEnclosing = node.name.text;
    } else if (ts.isClassDeclaration(node) && node.name) {
      nextEnclosing = node.name.text;
      nextClass = node.name.text;
    } else if (ts.isClassExpression(node) && node.name) {
      nextEnclosing = node.name.text;
      nextClass = node.name.text;
    } else if (
      (ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node)) &&
      node.name &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name))
    ) {
      const memberName = node.name.getText(sourceFile);
      nextEnclosing = currentClass ? `${currentClass}.${memberName}` : memberName;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      nextEnclosing = node.name.text;
    }

    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
      unsupportedConstructs.add('new Function() constructor detected; static semantic guarantees do not hold.');
    }

    if (ts.isCallExpression(node)) {
      const hasSpreadArgument = node.arguments.some((arg) => ts.isSpreadElement(arg));
      // Detect dynamic import() or require() with non-literal
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        unsupportedConstructs.add('Dynamic import() expression detected; cross-file target may be unresolved.');
      } else if (ts.isIdentifier(node.expression)) {
        if (node.expression.text === 'eval') {
          unsupportedConstructs.add('eval() call detected; static semantic guarantees do not hold.');
        }
        if (
          node.expression.text === 'require' &&
          (node.arguments.length === 0 || !ts.isStringLiteral(node.arguments[0]))
        ) {
          unsupportedConstructs.add('Dynamic require() call detected; module dependency cannot be statically resolved.');
        }
        const pos = sourceFile.getLineAndCharacterOfPosition(node.expression.getStart(sourceFile));
        references.push({
          name: node.expression.text,
          line: pos.line + 1,
          column: pos.character + 1,
          isCallExpression: true,
          argumentCount: node.arguments.length,
          hasSpreadArgument,
          enclosingDeclaration: nextEnclosing,
        });
      } else if (ts.isPropertyAccessExpression(node.expression)) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.expression.name.getStart(sourceFile));
        references.push({
          name: node.expression.name.text,
          line: pos.line + 1,
          column: pos.character + 1,
          isCallExpression: true,
          argumentCount: node.arguments.length,
          hasSpreadArgument,
          isMemberCall: true,
          memberObject: ts.isIdentifier(node.expression.expression)
            ? node.expression.expression.text
            : undefined,
          enclosingDeclaration: nextEnclosing,
        });
      }
    } else if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isDeclName =
        ((ts.isFunctionDeclaration(parent) ||
          ts.isFunctionExpression(parent) ||
          ts.isClassDeclaration(parent) ||
          ts.isClassExpression(parent) ||
          ts.isInterfaceDeclaration(parent) ||
          ts.isTypeAliasDeclaration(parent) ||
          ts.isEnumDeclaration(parent) ||
          ts.isModuleDeclaration(parent)) &&
          parent.name === node) ||
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node) ||
        (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isMethodSignature(parent) && parent.name === node) ||
        (ts.isPropertyDeclaration(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isGetAccessorDeclaration(parent) && parent.name === node) ||
        (ts.isSetAccessorDeclaration(parent) && parent.name === node) ||
        (ts.isEnumMember(parent) && parent.name === node) ||
        (ts.isTypeParameterDeclaration(parent) && parent.name === node) ||
        (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isImportClause(parent) && parent.name === node) ||
        (ts.isNamespaceImport(parent) && parent.name === node) ||
        (ts.isNamespaceExport(parent) && parent.name === node) ||
        (ts.isExportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isQualifiedName(parent) && parent.right === node) ||
        (ts.isLabeledStatement(parent) && parent.label === node) ||
        ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node);

      const isDirectCallCallee =
        ts.isCallExpression(parent) && parent.expression === node;

      if (!isDeclName && !isDirectCallCallee) {
        const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        references.push({
          name: node.text,
          line: pos.line + 1,
          column: pos.character + 1,
          isCallExpression: false,
          enclosingDeclaration: nextEnclosing,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextEnclosing, nextClass));
  }

  visit(sourceFile);

  return {
    fileId,
    filePath,
    language,
    supported: true,
    diagnostics,
    nodes,
    declarations,
    imports,
    exports,
    references,
    unsupportedConstructs: Array.from(unsupportedConstructs),
  };
}
