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
