import { ResolutionStrategy } from '@offlinemesh/contracts';

export interface ResolutionOption {
  strategy: ResolutionStrategy;
  label: string;
  preservesCandidates: true;
}

export const RECOVERY_OPTIONS: ResolutionOption[] = [
  { strategy: 'keep_local', label: 'Keep Local', preservesCandidates: true },
  { strategy: 'keep_remote', label: 'Keep Remote', preservesCandidates: true },
  { strategy: 'manual_merge', label: 'Manual Merge', preservesCandidates: true },
  { strategy: 'keep_both', label: 'Keep Both', preservesCandidates: true },
];
