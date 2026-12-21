import { SyntaxDiagnostic } from '../ast/index.js';
import { SymbolReference } from '../symbols/index.js';

export interface LanguageAnalyzer {
  readonly languageId: string;
  parseDiagnostics(fileId: string, content: string): Promise<SyntaxDiagnostic[]>;
  findCrossFileImpacts?(
    changedFileId: string,
    projectFiles: Map<string, string>,
  ): Promise<SymbolReference[]>;
}

/**
 * Placeholder analyzer for MVP (P0) before Tree-sitter WASM and TypeScript Compiler API integration (P1).
 */
export class NoopLanguageAnalyzer implements LanguageAnalyzer {
  public readonly languageId = 'typescript';

  async parseDiagnostics(_fileId: string, _content: string): Promise<SyntaxDiagnostic[]> {
    return [];
  }
}
