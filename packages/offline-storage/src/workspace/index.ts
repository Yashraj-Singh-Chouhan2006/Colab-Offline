import { ProjectId } from '@offlinemesh/contracts';

/**
 * Tracks locally cached / pinned offline projects on the current device (PRD §4.1 & §7).
 */
export class OfflineWorkspaceStore {
  private readonly cachedProjects = new Set<ProjectId>();

  markCached(projectId: ProjectId): void {
    this.cachedProjects.add(projectId);
  }

  isCached(projectId: ProjectId): boolean {
    return this.cachedProjects.has(projectId);
  }

  listCached(): ProjectId[] {
    return Array.from(this.cachedProjects);
  }
}
