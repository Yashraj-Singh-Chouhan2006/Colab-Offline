export interface PresencePeer {
  id: string;
  name: string;
  color: string;
  typing: boolean;
  activeFileId?: string;
  transport?: 'local-tab' | 'webrtc' | 'cloud';
}
