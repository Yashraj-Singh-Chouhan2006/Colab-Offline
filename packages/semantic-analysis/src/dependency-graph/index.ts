import { FileId } from '@offlinemesh/contracts';
import { ParsedFileAnalysis } from '../ast/index.js';

export interface DependencyEdge {
  fromFileId: FileId;
  toFileId: FileId;
  specifier: string;
}

export interface SymbolDependencyEdge {
  fromFileId: FileId;
  toFileId: FileId;
  symbolName: string;
  specifier: string;
  kind: 'import' | 'reexport' | 'call';
  line: number;
}

/**
 * Resolves a relative import specifier (e.g. './math', '../utils/calc.js') against a project file path map.
 */
export function resolveModuleSpecifier(
  fromFilePath: string,
  specifier: string,
  pathToFileId: Map<string, FileId>,
): FileId | undefined {
  if (!specifier.startsWith('.')) {
    return undefined;
  }

  const normalizedFrom = fromFilePath.replace(/\\/g, '/');
  const fromParts = normalizedFrom.split('/');
  fromParts.pop(); // remove filename

  const specParts = specifier.replace(/\\/g, '/').split('/');
  const combined = [...fromParts];
  for (const part of specParts) {
    if (part === '.' || part === '') continue;
    if (part === '..') {
      if (combined.length > 0) combined.pop();
    } else {
      combined.push(part);
    }
  }

  const baseCandidate = combined.join('/');
  // Handle ESM .js -> .ts/.tsx mapping as well as extensionless imports
  const stripped = baseCandidate.replace(/\.(js|jsx|mjs|cjs|ts|tsx)$/, '');
  const candidates = [
    baseCandidate,
    `${baseCandidate}.ts`,
    `${baseCandidate}.tsx`,
    `${baseCandidate}.js`,
    `${baseCandidate}.jsx`,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.jsx`,
    `${baseCandidate}/index.ts`,
    `${baseCandidate}/index.tsx`,
    `${baseCandidate}/index.js`,
    `${baseCandidate}/index.jsx`,
  ];

  for (const candidate of candidates) {
    const found = pathToFileId.get(candidate);
    if (found) return found;
  }
  return undefined;
}

export class DependencyGraph {
  private readonly edges: DependencyEdge[] = [];
  private readonly symbolEdges: SymbolDependencyEdge[] = [];

  addEdge(edge: DependencyEdge): void {
    const exists = this.edges.some(
      (e) =>
        e.fromFileId === edge.fromFileId &&
        e.toFileId === edge.toFileId &&
        e.specifier === edge.specifier,
    );
    if (!exists) {
      this.edges.push(edge);
    }
  }

  addSymbolEdge(edge: SymbolDependencyEdge): void {
    this.symbolEdges.push(edge);
  }

  getEdges(): readonly DependencyEdge[] {
    return this.edges;
  }

  getSymbolEdges(): readonly SymbolDependencyEdge[] {
    return this.symbolEdges;
  }

  getDependents(targetFileId: FileId): FileId[] {
    const set = new Set<FileId>();
    for (const e of this.edges) {
      if (e.toFileId === targetFileId) {
        set.add(e.fromFileId);
      }
    }
    return Array.from(set).sort();
  }

  getDependencies(sourceFileId: FileId): FileId[] {
    const set = new Set<FileId>();
    for (const e of this.edges) {
      if (e.fromFileId === sourceFileId) {
        set.add(e.toFileId);
      }
    }
    return Array.from(set).sort();
  }

  /**
   * Returns all files that transitively depend on `targetFileId`, sorted deterministically.
   */
  getTransitiveDependents(targetFileId: FileId): FileId[] {
    const visited = new Set<FileId>();
    const queue: FileId[] = [targetFileId];

    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dep of this.getDependents(current)) {
        if (!visited.has(dep) && dep !== targetFileId) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }

    return Array.from(visited).sort();
  }

  getConsumersOfSymbol(targetFileId: FileId, symbolName: string): SymbolDependencyEdge[] {
    return this.symbolEdges.filter(
      (e) => e.toFileId === targetFileId && e.symbolName === symbolName,
    );
  }
}

/**
 * Builds a deterministic file- and symbol-level dependency graph across parsed project files.
 */
export function buildDependencyGraph(analyses: ParsedFileAnalysis[]): DependencyGraph {
  const graph = new DependencyGraph();
  const pathToFileId = new Map<string, FileId>();

  for (const analysis of analyses) {
    pathToFileId.set(analysis.filePath.replace(/\\/g, '/'), analysis.fileId);
  }

  const sorted = [...analyses].sort((a, b) => a.filePath.localeCompare(b.filePath));
  for (const analysis of sorted) {
    for (const imp of analysis.imports) {
      const targetId = resolveModuleSpecifier(analysis.filePath, imp.moduleSpecifier, pathToFileId);
      if (!targetId) continue;

      graph.addEdge({
        fromFileId: analysis.fileId,
        toFileId: targetId,
        specifier: imp.moduleSpecifier,
      });

      for (const named of imp.namedImports) {
        graph.addSymbolEdge({
          fromFileId: analysis.fileId,
          toFileId: targetId,
          symbolName: named.name,
          specifier: imp.moduleSpecifier,
          kind: 'import',
          line: imp.startLine,
        });
      }
      if (imp.defaultImport) {
        graph.addSymbolEdge({
          fromFileId: analysis.fileId,
          toFileId: targetId,
          symbolName: 'default',
          specifier: imp.moduleSpecifier,
          kind: 'import',
          line: imp.startLine,
        });
      }
      if (imp.namespaceImport) {
        graph.addSymbolEdge({
          fromFileId: analysis.fileId,
          toFileId: targetId,
          symbolName: '*',
          specifier: imp.moduleSpecifier,
          kind: 'import',
          line: imp.startLine,
        });
      }
    }

    for (const exp of analysis.exports) {
      if (exp.isReExport && exp.moduleSpecifier) {
        const targetId = resolveModuleSpecifier(analysis.filePath, exp.moduleSpecifier, pathToFileId);
        if (!targetId) continue;
        graph.addEdge({
          fromFileId: analysis.fileId,
          toFileId: targetId,
          specifier: exp.moduleSpecifier,
        });
        graph.addSymbolEdge({
          fromFileId: analysis.fileId,
          toFileId: targetId,
          symbolName: exp.localName ?? exp.name,
          specifier: exp.moduleSpecifier,
          kind: 'reexport',
          line: exp.startLine,
        });
      }
    }
  }

  return graph;
}
