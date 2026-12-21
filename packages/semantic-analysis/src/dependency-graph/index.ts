import { FileId } from '@offlinemesh/contracts';

export interface DependencyEdge {
  fromFileId: FileId;
  toFileId: FileId;
  specifier: string;
}

export class DependencyGraph {
  private readonly edges: DependencyEdge[] = [];

  addEdge(edge: DependencyEdge): void {
    this.edges.push(edge);
  }

  getDependents(targetFileId: FileId): FileId[] {
    return this.edges
      .filter((e) => e.toFileId === targetFileId)
      .map((e) => e.fromFileId);
  }
}
