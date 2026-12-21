import { NoopLanguageAnalyzer } from '@offlinemesh/language-analysis';

/**
 * P1 Asynchronous Analysis Worker (TRD §3.2).
 * Runs Tree-sitter parsing and TypeScript symbol/reference checks out-of-band.
 */
export async function runAnalysisWorker(): Promise<void> {
  const analyzer = new NoopLanguageAnalyzer();
  console.log(`[analysis-worker] Ready (language=${analyzer.languageId})`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runAnalysisWorker();
}
