import { SyntaxDiagnostic, isSupportedLanguage, parseSourceFile } from '../ast/index.js';
import {
  ProjectFileSnapshot,
  SymbolReference,
  analyzeProjectSemantics,
} from '../symbols/index.js';

export interface LanguageAnalyzer {
  readonly languageId: string;
  parseDiagnostics(fileId: string, content: string, filePath?: string): Promise<SyntaxDiagnostic[]>;
  findCrossFileImpacts?(
    changedFileId: string,
    projectFiles: Map<string, string>,
  ): Promise<SymbolReference[]>;
}

/**
 * Placeholder analyzer kept for backwards compatibility with callers that only need a no-op stub.
 */
export class NoopLanguageAnalyzer implements LanguageAnalyzer {
  public readonly languageId = 'typescript';

  async parseDiagnostics(_fileId: string, _content: string): Promise<SyntaxDiagnostic[]> {
    return [];
  }
}

/**
 * TypeScript Compiler API-backed analyzer for JavaScript and TypeScript.
 * Deterministic, in-memory, and zero filesystem side effects.
 */
export class TypeScriptLanguageAnalyzer implements LanguageAnalyzer {
  public readonly languageId: string;

  constructor(languageId: 'typescript' | 'javascript' = 'typescript') {
    this.languageId = languageId;
  }

  async parseDiagnostics(
    fileId: string,
    content: string,
    filePath?: string,
  ): Promise<SyntaxDiagnostic[]> {
    const effectivePath = filePath ?? (this.languageId === 'javascript' ? `${fileId}.js` : `${fileId}.ts`);
    if (!isSupportedLanguage(this.languageId, effectivePath)) {
      return [];
    }
    const parsed = parseSourceFile({
      fileId,
      filePath: effectivePath,
      language: this.languageId,
      content,
    });
    return parsed.diagnostics;
  }

  async findCrossFileImpacts(
    changedFileId: string,
    projectFiles: Map<string, string>,
  ): Promise<SymbolReference[]> {
    const snapshots: ProjectFileSnapshot[] = [];
    for (const [mapKey, content] of projectFiles.entries()) {
      const looksLikePath = mapKey.includes('/') || mapKey.includes('\\') || /\.[a-z0-9]+$/i.test(mapKey);
      const filePath = looksLikePath
        ? mapKey
        : `${mapKey}${this.languageId === 'javascript' ? '.js' : '.ts'}`;
      snapshots.push({
        fileId: mapKey,
        filePath,
        language: filePath.endsWith('.js') || filePath.endsWith('.jsx') ? 'javascript' : 'typescript',
        content,
      });
    }
    const index = analyzeProjectSemantics(snapshots);
    return index.references.filter(
      (r) => r.definedInFileId === changedFileId && r.referencedInFileId !== changedFileId,
    );
  }
}
