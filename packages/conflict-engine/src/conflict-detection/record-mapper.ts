import { ConflictId } from '@offlinemesh/contracts';
import { ProjectFileSnapshot } from '@offlinemesh/semantic-analysis';
import {
  ConflictRecordView,
  ConflictReport,
  DETECTOR_VERSION,
  ThreeWayMergeInput,
} from './types.js';

/**
 * Deterministic 128-bit FNV-style fingerprint formatted as a valid UUID so
 * identical inputs always yield the same conflictId and the value is compatible
 * with the UUID conflict_id column in the persistence schema.
 */
export function deterministicConflictId(input: ThreeWayMergeInput): ConflictId {
  const contextParts: string[] = [];
  const addContext = (label: string, files?: ProjectFileSnapshot[]) => {
    if (!files) return;
    for (const f of [...files].sort((a, b) => a.filePath.localeCompare(b.filePath))) {
      contextParts.push(`${label}:${f.fileId}:${f.filePath}:${f.content}`);
    }
  };
  addContext('base', input.projectContext?.baseFiles);
  addContext('local', input.projectContext?.localFiles);
  addContext('remote', input.projectContext?.remoteFiles);

  const payload = [
    DETECTOR_VERSION,
    input.projectId,
    input.fileId,
    input.filePath,
    input.language,
    input.baseContent,
    input.localContent,
    input.remoteContent,
    String(Boolean(input.localDeleted)),
    String(Boolean(input.remoteDeleted)),
    ...contextParts,
  ].join('\u0000');

  const seeds = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35];
  const lanes = seeds.map((seed) => {
    let hash = seed;
    for (let i = 0; i < payload.length; i++) {
      hash ^= payload.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  });
  const hex = lanes.join('');
  // Set RFC 4122 version (5) and variant (8) nibbles.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Converts a ConflictReport into a canonical @offlinemesh/contracts ConflictRecord
 * for persistence in ConflictJournal and consumption by Developer 1's ConflictPanel.
 *
 * Contract limitation: ConflictClass has no `'none'` member, so clean/possible-risk
 * reports with conflictKind `'none'` fall back to `'non_overlap_same_file'` in the
 * frozen field; the true classification is preserved in the additive
 * `riskClassification` / `hasConflict` fields and as evidence entries.
 */
export function toConflictRecord(report: ConflictReport): ConflictRecordView {
  const startLines = report.affectedRanges
    .map((r) => r.startLine)
    .filter((n) => Number.isFinite(n));
  const endLines = report.affectedRanges
    .map((r) => r.endLine)
    .filter((n) => Number.isFinite(n));
  const affectedRangeStart = startLines.length > 0 ? Math.min(...startLines) : undefined;
  const affectedRangeEnd = endLines.length > 0 ? Math.max(...endLines) : undefined;

  const evidence: string[] = [];
  const seenEvidence = new Set<string>();
  const addEvidence = (entry: string) => {
    if (seenEvidence.has(entry)) return;
    seenEvidence.add(entry);
    evidence.push(entry);
  };
  addEvidence(`hasConflict=${report.hasConflict}`);
  addEvidence(`riskClassification=${report.riskClassification}`);
  addEvidence(`uncertain=${report.uncertain}`);
  if (report.suggestedDeletion) addEvidence('suggestedDeletion=true');
  if (report.conflictKind === 'none') addEvidence('reportConflictKind=none');
  for (const entry of report.evidence) addEvidence(entry);

  return {
    conflictId: report.conflictId,
    projectId: report.projectId,
    fileId: report.fileId,
    baseCheckpointId: report.revisionMetadata?.baseCheckpointId,
    baseStateVector: report.revisionMetadata?.baseStateVector,
    baseContentRef: `snap:${report.conflictId}:base`,
    localContentRef: `snap:${report.conflictId}:local`,
    remoteContentRef: `snap:${report.conflictId}:remote`,
    // Preserve an empty-string merged result (e.g. empty file) rather than
    // dropping the reference via a truthiness check.
    mergedContentRef:
      report.suggestedMergedContent !== undefined
        ? `snap:${report.conflictId}:merged`
        : undefined,
    affectedRangeStart,
    affectedRangeEnd,
    conflictKind: report.conflictKind === 'none' ? 'non_overlap_same_file' : report.conflictKind,
    detectorVersion: report.detectorVersion,
    confidence: report.uncertain ? 0.5 : 1.0,
    evidence,
    status: report.resolutionStatus,
    riskClassification: report.riskClassification,
    hasConflict: report.hasConflict,
    uncertain: report.uncertain,
    suggestedDeletion: report.suggestedDeletion,
  };
}
