import { FileId } from '@offlinemesh/contracts';
import {
  DeclarationInfo,
  ExportInfo,
  ParsedFileAnalysis,
  parseSourceFile,
} from '../ast/index.js';
import {
  DependencyGraph,
  buildDependencyGraph,
  resolveModuleSpecifier,
} from '../dependency-graph/index.js';

export interface SymbolDefinition {
  symbolName: string;
  fileId: FileId;
  line: number;
  exported: boolean;
  kind?: DeclarationInfo['kind'];
  signature?: string;
}

export interface SymbolReference {
  symbolName: string;
  definedInFileId: FileId;
  referencedInFileId: FileId;
  line: number;
  isCallExpression?: boolean;
  argumentCount?: number;
}

export interface ProjectFileSnapshot {
  fileId: FileId;
  filePath: string;
  language: string;
  content: string;
}

export interface SemanticIssue {
  kind:
    | 'broken_import'
    | 'missing_export'
    | 'signature_mismatch'
    | 'syntax_error'
    | 'unsupported_construct';
  fileId: FileId;
  filePath: string;
  targetFileId?: FileId;
  symbolName?: string;
  line: number;
  message: string;
  uncertain: boolean;
  /** Relative module specifier for import/re-export issues, when applicable. */
  moduleSpecifier?: string;
}

export interface ProjectSemanticIndex {
  files: Map<FileId, ParsedFileAnalysis>;
  definitions: SymbolDefinition[];
  references: SymbolReference[];
  dependencyGraph: DependencyGraph;
  issues: SemanticIssue[];
}

function arityBounds(declaration: DeclarationInfo): { min: number; max: number } | undefined {
  if (!declaration.parameters) return undefined;
  const min = declaration.parameters.filter((p) => !p.optional && !p.hasDefault && !p.rest).length;
  const hasRest = declaration.parameters.some((p) => p.rest);
  const max = hasRest ? Infinity : declaration.parameters.length;
  return { min, max };
}

function formatExpectedRange(min: number, max: number): string {
  return min === max ? String(min) : `${min}..${max === Infinity ? '∞' : max}`;
}

/**
 * Resolves the effective export map for a file, following relative re-export
 * chains (`export { x } from`, `export * from`, `export * as ns from`) and
 * recording broken/missing re-export issues.
 */
function collectEffectiveExports(
  fileId: FileId,
  files: Map<FileId, ParsedFileAnalysis>,
  pathToFileId: Map<string, FileId>,
  cache: Map<FileId, Map<string, ExportInfo>>,
  inProgress: Set<FileId>,
  addIssue: (issue: SemanticIssue) => void,
): Map<string, ExportInfo> {
  const cached = cache.get(fileId);
  if (cached) return cached;
  const analysis = files.get(fileId);
  if (!analysis) return new Map();
  if (inProgress.has(fileId)) {
    return new Map(analysis.exports.filter((e) => !e.isReExport).map((e) => [e.name, e]));
  }
  inProgress.add(fileId);

  const effective = new Map<string, ExportInfo>();
  for (const exp of analysis.exports) {
    if (!exp.isReExport) effective.set(exp.name, exp);
  }

  for (const exp of analysis.exports) {
    if (!exp.isReExport || !exp.moduleSpecifier) continue;
    const targetId = resolveModuleSpecifier(analysis.filePath, exp.moduleSpecifier, pathToFileId);
    if (!targetId) {
      addIssue({
        kind: 'broken_import',
        fileId: analysis.fileId,
        filePath: analysis.filePath,
        line: exp.startLine,
        moduleSpecifier: exp.moduleSpecifier,
        message: `Cannot resolve relative re-export "${exp.moduleSpecifier}" from "${analysis.filePath}".`,
        uncertain: false,
      });
      continue;
    }
    const targetAnalysis = files.get(targetId);
    if (!targetAnalysis || !targetAnalysis.supported) continue;
    const targetExports = collectEffectiveExports(
      targetId,
      files,
      pathToFileId,
      cache,
      inProgress,
      addIssue,
    );

    if (exp.name === '*') {
      for (const [name, targetExport] of targetExports) {
        if (name === 'default' || name === '*') continue;
        if (!effective.has(name)) effective.set(name, targetExport);
      }
      continue;
    }
    if (exp.localName === '*') {
      // `export * as ns from './module'` always provides the namespace object.
      effective.set(exp.name, exp);
      continue;
    }

    const sourceName = exp.localName ?? exp.name;
    if (!targetExports.has(sourceName)) {
      addIssue({
        kind: 'missing_export',
        fileId: analysis.fileId,
        filePath: analysis.filePath,
        targetFileId: targetId,
        symbolName: sourceName,
        line: exp.startLine,
        moduleSpecifier: exp.moduleSpecifier,
        message: `Module "${targetAnalysis.filePath}" does not export "${sourceName}" (re-exported by "${analysis.filePath}").`,
        uncertain: false,
      });
      continue;
    }
    effective.set(exp.name, exp);
  }

  inProgress.delete(fileId);
  cache.set(fileId, effective);
  return effective;
}

function findExportedDeclarations(
  fileId: FileId,
  exportName: string,
  files: Map<FileId, ParsedFileAnalysis>,
  pathToFileId: Map<string, FileId>,
  seen: Set<string>,
): DeclarationInfo[] {
  const key = `${fileId}:${exportName}`;
  if (seen.has(key)) return [];
  seen.add(key);
  const analysis = files.get(fileId);
  if (!analysis) return [];

  const found: DeclarationInfo[] = [];
  const addUnique = (decls: DeclarationInfo[]) => {
    for (const d of decls) {
      if (!found.includes(d)) found.push(d);
    }
  };

  for (const exp of analysis.exports) {
    if (exp.isReExport) continue;
    if (exp.name !== exportName) continue;
    const localName = exp.localName ?? exportName;
    // Preserve all overload declarations that share the exported name.
    addUnique(analysis.declarations.filter((d) => d.name === localName));
    if (exportName === 'default') {
      addUnique(analysis.declarations.filter((d) => d.isDefaultExport));
    }
  }

  // Also support declarations marked as default by `export default foo;`
  // when the export table points at the local name.
  for (const exp of analysis.exports) {
    if (!exp.isReExport && exp.name === 'default' && exp.localName) {
      addUnique(analysis.declarations.filter((d) => d.name === exp.localName));
    }
  }

  if (found.length > 0) return found;

  for (const exp of analysis.exports) {
    if (!exp.isReExport || !exp.moduleSpecifier) continue;
    if (exp.localName === '*') continue; // namespace object is not a callable declaration
    if (exp.name !== exportName && exp.name !== '*') continue;
    if (exp.name === '*' && exportName === 'default') continue;
    const targetId = resolveModuleSpecifier(analysis.filePath, exp.moduleSpecifier, pathToFileId);
    if (!targetId) continue;
    const sourceName = exp.name === '*' ? exportName : exp.localName ?? exp.name;
    addUnique(findExportedDeclarations(targetId, sourceName, files, pathToFileId, seen));
  }
  return found;
}

function issueKey(issue: SemanticIssue): string {
  return [
    issue.kind,
    issue.fileId,
    issue.targetFileId ?? '',
    issue.symbolName ?? '',
    issue.line,
    issue.message,
  ].join('|');
}

/**
 * Analyzes a multi-file JS/TS project snapshot to build symbol definitions,
 * cross-file references, dependency graph, and static semantic issues.
 */
export function analyzeProjectSemantics(
  projectFiles: ProjectFileSnapshot[],
): ProjectSemanticIndex {
  const sortedFiles = [...projectFiles].sort((a, b) => a.filePath.localeCompare(b.filePath));
  const files = new Map<FileId, ParsedFileAnalysis>();
  const pathToFileId = new Map<string, FileId>();
  const definitions: SymbolDefinition[] = [];
  const references: SymbolReference[] = [];
  const issues: SemanticIssue[] = [];
  const issueKeys = new Set<string>();
  const addIssue = (issue: SemanticIssue) => {
    const key = issueKey(issue);
    if (issueKeys.has(key)) return;
    issueKeys.add(key);
    issues.push(issue);
  };

  for (const f of sortedFiles) {
    pathToFileId.set(f.filePath.replace(/\\/g, '/'), f.fileId);
    const parsed = parseSourceFile(f);
    files.set(f.fileId, parsed);

    for (const diag of parsed.diagnostics) {
      addIssue({
        kind: 'syntax_error',
        fileId: f.fileId,
        filePath: f.filePath,
        line: diag.line,
        message: diag.message,
        uncertain: false,
      });
    }

    for (const unsupported of parsed.unsupportedConstructs) {
      addIssue({
        kind: 'unsupported_construct',
        fileId: f.fileId,
        filePath: f.filePath,
        line: 1,
        message: unsupported,
        uncertain: true,
      });
    }

    for (const decl of parsed.declarations) {
      definitions.push({
        symbolName: decl.name,
        fileId: f.fileId,
        line: decl.startLine,
        exported: decl.exported,
        kind: decl.kind,
        signature: decl.signature,
      });
    }
  }

  const dependencyGraph = buildDependencyGraph(Array.from(files.values()));
  const effectiveExportsCache = new Map<FileId, Map<string, ExportInfo>>();
  for (const parsed of files.values()) {
    collectEffectiveExports(
      parsed.fileId,
      files,
      pathToFileId,
      effectiveExportsCache,
      new Set(),
      addIssue,
    );
  }

  const checkCallArity = (
    parsed: ParsedFileAnalysis,
    ref: ParsedFileAnalysis['references'][number],
    targetDecls: DeclarationInfo[],
    targetFileId: FileId | undefined,
    displayName: string,
  ) => {
    if (!ref.isCallExpression || ref.argumentCount === undefined || ref.hasSpreadArgument) return;
    if (targetDecls.length === 0) return;
    const candidates = targetDecls
      .map((decl) => ({ decl, bounds: arityBounds(decl) }))
      .filter((c): c is { decl: DeclarationInfo; bounds: { min: number; max: number } } => Boolean(c.bounds));
    if (candidates.length === 0) return;
    const compatible = candidates.some(
      ({ bounds }) => ref.argumentCount! >= bounds.min && ref.argumentCount! <= bounds.max,
    );
    if (compatible) return;
    const ranges = Array.from(
      new Set(
        candidates.map(({ bounds }) => formatExpectedRange(bounds.min, bounds.max)),
      ),
    );
    const firstDeclName = candidates[0].decl.name;
    const label =
      displayName === 'default' && firstDeclName && firstDeclName !== '<anonymous>'
        ? firstDeclName
        : displayName;
    addIssue({
      kind: 'signature_mismatch',
      fileId: parsed.fileId,
      filePath: parsed.filePath,
      targetFileId,
      symbolName: label,
      line: ref.line,
      message: `Call to "${label}" passes ${ref.argumentCount} argument(s), expected ${ranges.join(' or ')}.`,
      uncertain: false,
    });
  };

  // Resolve cross-file imports, missing exports, and call-site arity checks
  for (const parsed of files.values()) {
    const importedLocalBindings = new Map<
      string,
      { targetFileId: FileId; exportedName: string; line: number }
    >();
    const namespaceBindings = new Map<string, FileId>();

    for (const imp of parsed.imports) {
      if (!imp.moduleSpecifier.startsWith('.')) {
        continue; // External package import; cannot validate without node_modules resolution
      }

      const targetId = resolveModuleSpecifier(parsed.filePath, imp.moduleSpecifier, pathToFileId);
      if (!targetId) {
        addIssue({
          kind: 'broken_import',
          fileId: parsed.fileId,
          filePath: parsed.filePath,
          line: imp.startLine,
          moduleSpecifier: imp.moduleSpecifier,
          message: `Cannot resolve relative import "${imp.moduleSpecifier}" from "${parsed.filePath}".`,
          uncertain: false,
        });
        continue;
      }

      const targetAnalysis = files.get(targetId);
      if (!targetAnalysis || !targetAnalysis.supported) continue;
      const targetExports = effectiveExportsCache.get(targetId) ?? new Map<string, ExportInfo>();

      if (imp.namespaceImport) {
        namespaceBindings.set(imp.namespaceImport, targetId);
        references.push({
          symbolName: '*',
          definedInFileId: targetId,
          referencedInFileId: parsed.fileId,
          line: imp.startLine,
        });
      }

      for (const named of imp.namedImports) {
        const localName = named.alias ?? named.name;
        importedLocalBindings.set(localName, {
          targetFileId: targetId,
          exportedName: named.name,
          line: imp.startLine,
        });

        references.push({
          symbolName: named.name,
          definedInFileId: targetId,
          referencedInFileId: parsed.fileId,
          line: imp.startLine,
        });

        if (!targetExports.has(named.name)) {
          addIssue({
            kind: 'missing_export',
            fileId: parsed.fileId,
            filePath: parsed.filePath,
            targetFileId: targetId,
            symbolName: named.name,
            line: imp.startLine,
            moduleSpecifier: imp.moduleSpecifier,
            message: `Module "${targetAnalysis.filePath}" does not export "${named.name}" (imported by "${parsed.filePath}").`,
            uncertain: false,
          });
        }
      }

      if (imp.defaultImport) {
        importedLocalBindings.set(imp.defaultImport, {
          targetFileId: targetId,
          exportedName: 'default',
          line: imp.startLine,
        });
        references.push({
          symbolName: 'default',
          definedInFileId: targetId,
          referencedInFileId: parsed.fileId,
          line: imp.startLine,
        });
        if (!targetExports.has('default')) {
          addIssue({
            kind: 'missing_export',
            fileId: parsed.fileId,
            filePath: parsed.filePath,
            targetFileId: targetId,
            symbolName: 'default',
            line: imp.startLine,
            moduleSpecifier: imp.moduleSpecifier,
            message: `Module "${targetAnalysis.filePath}" has no default export (imported by "${parsed.filePath}").`,
            uncertain: false,
          });
        }
      }
    }

    // Check call expressions against local declarations & imported functions
    for (const ref of parsed.references) {
      if (ref.isMemberCall) {
        const namespaceTargetId = ref.memberObject
          ? namespaceBindings.get(ref.memberObject)
          : undefined;
        if (!namespaceTargetId) continue;
        const targetAnalysis = files.get(namespaceTargetId);
        if (!targetAnalysis || !targetAnalysis.supported) continue;
        const targetExports = effectiveExportsCache.get(namespaceTargetId) ?? new Map<string, ExportInfo>();
        references.push({
          symbolName: ref.name,
          definedInFileId: namespaceTargetId,
          referencedInFileId: parsed.fileId,
          line: ref.line,
          isCallExpression: ref.isCallExpression,
          argumentCount: ref.argumentCount,
        });
        if (!targetExports.has(ref.name)) {
          addIssue({
            kind: 'missing_export',
            fileId: parsed.fileId,
            filePath: parsed.filePath,
            targetFileId: namespaceTargetId,
            symbolName: ref.name,
            line: ref.line,
            message: `Module "${targetAnalysis.filePath}" does not export "${ref.name}" (accessed through namespace "${ref.memberObject}").`,
            uncertain: false,
          });
        }
        const targetDecls = findExportedDeclarations(
          namespaceTargetId,
          ref.name,
          files,
          pathToFileId,
          new Set(),
        );
        checkCallArity(parsed, ref, targetDecls, namespaceTargetId, ref.name);
        continue;
      }

      const binding = importedLocalBindings.get(ref.name);
      if (binding) {
        references.push({
          symbolName: binding.exportedName,
          definedInFileId: binding.targetFileId,
          referencedInFileId: parsed.fileId,
          line: ref.line,
          isCallExpression: ref.isCallExpression,
          argumentCount: ref.argumentCount,
        });

        const targetDecls = findExportedDeclarations(
          binding.targetFileId,
          binding.exportedName,
          files,
          pathToFileId,
          new Set(),
        );
        checkCallArity(parsed, ref, targetDecls, binding.targetFileId, binding.exportedName);
      } else {
        const localDecls = parsed.declarations.filter((d) => d.name === ref.name);
        if (localDecls.length > 0) {
          references.push({
            symbolName: localDecls[0].name,
            definedInFileId: parsed.fileId,
            referencedInFileId: parsed.fileId,
            line: ref.line,
            isCallExpression: ref.isCallExpression,
            argumentCount: ref.argumentCount,
          });
          checkCallArity(parsed, ref, localDecls, undefined, localDecls[0].name);
        }
      }
    }
  }

  return {
    files,
    definitions,
    references,
    dependencyGraph,
    issues,
  };
}
