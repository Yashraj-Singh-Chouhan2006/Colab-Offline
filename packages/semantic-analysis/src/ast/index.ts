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

const SUPPORTED_LANGUAGES = new Set(['typescript', 'javascript', 'ts', 'tsx', 'js', 'jsx']);

export function isSupportedLanguage(language: string, filePath?: string): boolean {
  const norm = language.toLowerCase().trim();
  if (SUPPORTED_LANGUAGES.has(norm)) return true;
  if (filePath) {
    const ext = filePath.split('.').pop()?.toLowerCase();
    if (ext && ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(ext)) {
      return true;
    }
  }
  return false;
}

function getScriptKind(language: string, filePath: string): ts.ScriptKind {
  const ext = filePath.split('.').pop()?.toLowerCase();
  if (ext === 'tsx') return ts.ScriptKind.TSX;
  if (ext === 'jsx') return ts.ScriptKind.JSX;
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs') return ts.ScriptKind.JS;
  if (ext === 'ts') return ts.ScriptKind.TS;

  const norm = language.toLowerCase().trim();
  if (norm === 'javascript' || norm === 'js') return ts.ScriptKind.JS;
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
 * Deterministic FNV-1a 32-bit hash used to compare declaration contents without
 * retaining duplicate source text in every AST summary.
 */
function hashContent(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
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
 * Parses a JS/TS file deterministically using the TypeScript Compiler API.
 * Extracts syntax diagnostics, declarations, signatures, imports, exports, and identifier references.
 */
export function parseSourceFile(params: {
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

  // Extract parseDiagnostics from internal TypeScript SourceFile property if present
  const parseDiagnosticsRaw =
    (sourceFile as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] })
      .parseDiagnostics ?? [];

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
      } else if (isReExport) {
        exports.push({
          name: '*',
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

  // Walk AST to collect identifier references, call expressions, and unsupported dynamic constructs
  function visit(node: ts.Node, enclosingDeclaration?: string): void {
    let nextEnclosing = enclosingDeclaration;
    if (ts.isFunctionDeclaration(node) && node.name) {
      nextEnclosing = node.name.text;
    } else if (ts.isClassDeclaration(node) && node.name) {
      nextEnclosing = node.name.text;
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      nextEnclosing = node.name.text;
    }

    if (ts.isCallExpression(node)) {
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
          enclosingDeclaration: nextEnclosing,
        });
      }
    } else if (ts.isIdentifier(node)) {
      const parent = node.parent;
      const isDeclName =
        (ts.isFunctionDeclaration(parent) && parent.name === node) ||
        (ts.isClassDeclaration(parent) && parent.name === node) ||
        (ts.isVariableDeclaration(parent) && parent.name === node) ||
        (ts.isParameter(parent) && parent.name === node) ||
        (ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isImportClause(parent) && parent.name === node) ||
        (ts.isNamespaceImport(parent) && parent.name === node) ||
        (ts.isExportSpecifier(parent) && (parent.name === node || parent.propertyName === node)) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node);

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

    ts.forEachChild(node, (child) => visit(child, nextEnclosing));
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
