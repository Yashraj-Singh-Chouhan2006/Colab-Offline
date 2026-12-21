import { FileId } from '@offlinemesh/contracts';
import { EditorTab } from '../types/ide';

/**
 * Opens a tab for `fileId` if not already open, returning the updated tab list.
 * Always keyed by immutable `fileId`.
 */
export function openTab(tabs: EditorTab[], fileId: FileId): EditorTab[] {
  if (tabs.some((t) => t.fileId === fileId)) {
    return tabs;
  }
  return [
    ...tabs,
    {
      fileId,
      isDirty: false,
      isPinned: false,
      openedAt: new Date().toISOString(),
    },
  ];
}

/**
 * Closes a tab and selects the best adjacent tab as the new active file.
 */
export function closeTab(
  tabs: EditorTab[],
  activeFileId: FileId | null,
  targetFileId: FileId,
): { tabs: EditorTab[]; activeFileId: FileId | null } {
  const index = tabs.findIndex((t) => t.fileId === targetFileId);
  if (index === -1) {
    return { tabs, activeFileId };
  }

  const nextTabs = tabs.filter((t) => t.fileId !== targetFileId);
  if (activeFileId !== targetFileId) {
    return { tabs: nextTabs, activeFileId };
  }

  if (nextTabs.length === 0) {
    return { tabs: [], activeFileId: null };
  }

  const nextActive = nextTabs[Math.min(index, nextTabs.length - 1)]?.fileId ?? null;
  return { tabs: nextTabs, activeFileId: nextActive };
}

export function setTabDirty(tabs: EditorTab[], fileId: FileId, isDirty: boolean): EditorTab[] {
  return tabs.map((tab) => (tab.fileId === fileId ? { ...tab, isDirty } : tab));
}

export function clearAllDirtyTabs(tabs: EditorTab[]): EditorTab[] {
  return tabs.map((tab) => (tab.isDirty ? { ...tab, isDirty: false } : tab));
}

export function toggleTabPin(tabs: EditorTab[], fileId: FileId): EditorTab[] {
  const next = tabs.map((tab) => (tab.fileId === fileId ? { ...tab, isPinned: !tab.isPinned } : tab));
  return [...next.filter((t) => t.isPinned), ...next.filter((t) => !t.isPinned)];
}
