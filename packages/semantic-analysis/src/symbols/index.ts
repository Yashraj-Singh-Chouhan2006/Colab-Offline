import { FileId } from '@offlinemesh/contracts';
import {
  DeclarationInfo,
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
}

export interface ProjectSemanticIndex {
  files: Map<FileId, ParsedFileAnalysis>;
  definitions: SymbolDefinition[];
  references: SymbolReference[];
  dependencyGraph: DependencyGraph;
  issues: SemanticIssue[];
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

  for (const f of sortedFiles) {
    pathToFileId.set(f.filePath.replace(/\\/g, '/'), f.fileId);
    const parsed = parseSourceFile(f);
    files.set(f.fileId, parsed);

    for (const diag of parsed.diagnostics) {
      issues.push({
        kind: 'syntax_error',
        fileId: f.fileId,
        filePath: f.filePath,
        line: diag.line,
        message: diag.message,
        uncertain: false,
      });
    }

    for (const unsupported of parsed.unsupportedConstructs) {
      issues.push({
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

  // Resolve cross-file imports, missing exports, and call-site arity checks
  for (const parsed of files.values()) {
    const importedLocalBindings = new Map<
      string,
      { targetFileId: FileId; exportedName: string; line: number }
    >();

    for (const imp of parsed.imports) {
      if (!imp.moduleSpecifier.startsWith('.')) {
        continue; // External package import; cannot validate without node_modules resolution
      }

      const targetId = resolveModuleSpecifier(parsed.filePath, imp.moduleSpecifier, pathToFileId);
      if (!targetId) {
        issues.push({
          kind: 'broken_import',
          fileId: parsed.fileId,
          filePath: parsed.filePath,
          line: imp.startLine,
          message: `Cannot resolve relative import "${imp.moduleSpecifier}" from "${parsed.filePath}".`,
          uncertain: false,
        });
        continue;
      }

      const targetAnalysis = files.get(targetId);
      if (!targetAnalysis || !targetAnalysis.supported) continue;

      const targetExports = new Set(targetAnalysis.exports.map((e) => e.name));
      const hasStarReExport = targetAnalysis.exports.some((e) => e.name === '*');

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

        if (!targetExports.has(named.name) && !hasStarReExport) {
          issues.push({
            kind: 'missing_export',
            fileId: parsed.fileId,
            filePath: parsed.filePath,
            targetFileId: targetId,
            symbolName: named.name,
            line: imp.startLine,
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
          issues.push({
            kind: 'missing_export',
            fileId: parsed.fileId,
            filePath: parsed.filePath,
            targetFileId: targetId,
            symbolName: 'default',
            line: imp.startLine,
            message: `Module "${targetAnalysis.filePath}" has no default export (imported by "${parsed.filePath}").`,
            uncertain: false,
          });
        }
      }
    }

    // Check call expressions against local declarations & imported functions
    for (const ref of parsed.references) {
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

        if (ref.isCallExpression && ref.argumentCount !== undefined) {
          const targetAnalysis = files.get(binding.targetFileId);
          const targetDecl = targetAnalysis?.declarations.find(
            (d) =>
              (d.name === binding.exportedName ||
                (binding.exportedName === 'default' && d.isDefaultExport)) &&
              d.parameters !== undefined,
          );
          if (targetDecl?.parameters) {
            const minArgs = targetDecl.parameters.filter(
              (p) => !p.optional && !p.hasDefault && !p.rest,
            ).length;
            const hasRest = targetDecl.parameters.some((p) => p.rest);
            const maxArgs = hasRest ? Infinity : targetDecl.parameters.length;

            if (ref.argumentCount < minArgs || ref.argumentCount > maxArgs) {
              issues.push({
                kind: 'signature_mismatch',
                fileId: parsed.fileId,
                filePath: parsed.filePath,
                targetFileId: binding.targetFileId,
                symbolName: binding.exportedName,
                line: ref.line,
                message: `Call to "${ref.name}" passes ${ref.argumentCount} argument(s), expected ${minArgs === maxArgs ? minArgs : `${minArgs}..${maxArgs === Infinity ? '∞' : maxArgs}`}.`,
                uncertain: false,
              });
            }
          }
        }
      } else {
        const localDecl = parsed.declarations.find((d) => d.name === ref.name);
        if (localDecl) {
          references.push({
            symbolName: localDecl.name,
            definedInFileId: parsed.fileId,
            referencedInFileId: parsed.fileId,
            line: ref.line,
            isCallExpression: ref.isCallExpression,
            argumentCount: ref.argumentCount,
          });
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
