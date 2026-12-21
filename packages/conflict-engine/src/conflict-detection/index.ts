import { ConflictClass } from '@offlinemesh/contracts';
import { LineRange, computeChangedLineRange, rangesOverlap } from '../three-way-merge/index.js';

export const DETECTOR_VERSION = '0.1.0-mvp';

/**
 * Classifies concurrent edits on the same file against a common base (TRD §6.1 & §6.3).
 */
export function classifyFileEditConflict(
  baseText: string,
  localText: string,
  remoteText: string,
): { conflictKind: ConflictClass; overlap: boolean; localRange: LineRange | null; remoteRange: LineRange | null } {
  const localRange = computeChangedLineRange(baseText, localText);
  const remoteRange = computeChangedLineRange(baseText, remoteText);
  const overlap = rangesOverlap(localRange, remoteRange);

  return {
    conflictKind: overlap ? 'text_overlap' : 'non_overlap_same_file',
    overlap,
    localRange,
    remoteRange,
  };
}
