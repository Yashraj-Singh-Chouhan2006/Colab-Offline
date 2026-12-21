/**
 * P1 Semantic & Syntax Analysis interfaces (PRD PR-014/PR-015, TRD §2 & §6.3).
 * Asynchronous analysis must never block local typing or CRDT update application.
 */

export interface SyntaxDiagnostic {
  fileId: string;
  line: number;
  column: number;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

export interface SymbolReference {
  symbolName: string;
  definedInFileId: string;
  referencedInFileId: string;
  line: number;
}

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
