import { describe, expect, it } from 'vitest';
import {
  clearAllDirtyTabs,
  closeTab,
  openTab,
  setTabDirty,
  toggleTabPin,
} from '../utils/tabs';

describe('editor tab utilities', () => {
  it('opens unique tabs keyed by fileId', () => {
    const t1 = openTab([], 'file-1');
    const t2 = openTab(t1, 'file-2');
    const t3 = openTab(t2, 'file-1');

    expect(t3.map((t) => t.fileId)).toEqual(['file-1', 'file-2']);
  });

  it('marks and clears dirty indicators', () => {
    let tabs = openTab([], 'file-1');
    tabs = openTab(tabs, 'file-2');
    tabs = setTabDirty(tabs, 'file-1', true);

    expect(tabs[0]?.isDirty).toBe(true);
    expect(tabs[1]?.isDirty).toBe(false);

    const cleared = clearAllDirtyTabs(tabs);
    expect(cleared.every((t) => !t.isDirty)).toBe(true);
  });

  it('closes active tab and picks adjacent fallback', () => {
    const tabs = openTab(openTab(openTab([], 'a'), 'b'), 'c');

    const closeMiddle = closeTab(tabs, 'b', 'b');
    expect(closeMiddle.tabs.map((t) => t.fileId)).toEqual(['a', 'c']);
    expect(closeMiddle.activeFileId).toBe('c');

    const closeInactive = closeTab(tabs, 'a', 'c');
    expect(closeInactive.tabs.map((t) => t.fileId)).toEqual(['a', 'b']);
    expect(closeInactive.activeFileId).toBe('a');

    const closeLast = closeTab(openTab([], 'only'), 'only', 'only');
    expect(closeLast.tabs).toEqual([]);
    expect(closeLast.activeFileId).toBeNull();
  });

  it('moves pinned tabs before unpinned tabs', () => {
    const tabs = openTab(openTab([], 'a'), 'b');
    const pinned = toggleTabPin(tabs, 'b');
    expect(pinned.map((t) => t.fileId)).toEqual(['b', 'a']);
    expect(pinned[0]?.isPinned).toBe(true);
  });
});
