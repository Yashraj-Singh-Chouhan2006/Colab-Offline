import { FileId } from '@offlinemesh/contracts';

export interface SymbolDefinition {
  symbolName: string;
  fileId: FileId;
  line: number;
  exported: boolean;
}

export interface SymbolReference {
  symbolName: string;
  definedInFileId: FileId;
  referencedInFileId: FileId;
  line: number;
}
