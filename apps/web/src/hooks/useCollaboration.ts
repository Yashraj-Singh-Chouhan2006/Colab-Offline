import { useEffect, useState } from 'react';
import { FileId, UserId } from '@offlinemesh/contracts';
import { CollaborativeAwareness } from '../adapters/crdtAdapter';
import { CollaboratorPresence } from '../types/ide';

const PRESENCE_COLORS = [
  '#38bdf8',
  '#34d399',
  '#a78bfa',
  '#fbbf24',
  '#fb7185',
  '#2dd4bf',
];

export function pickPresenceColor(userId: UserId): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  return PRESENCE_COLORS[hash % PRESENCE_COLORS.length] ?? '#38bdf8';
}

interface RawAwarenessState {
  user?: {
    userId?: string;
    name?: string;
    color?: string;
  };
  activeFileId?: FileId | null;
  cursor?: {
    line?: number;
    column?: number;
    selectionLength?: number;
  };
  status?: 'active' | 'idle';
}

/**
 * Extracts typed collaborator presence entries from a Yjs-compatible awareness object.
 */
export function extractCollaboratorsFromAwareness(
  awareness: CollaborativeAwareness | null,
  localUser: { userId: UserId; name: string; color: string },
  activeFileId: FileId | null,
): CollaboratorPresence[] {
  const now = new Date().toISOString();

  if (!awareness) {
    return [
      {
        clientId: 0,
        userId: localUser.userId,
        name: localUser.name,
        color: localUser.color,
        activeFileId,
        isLocal: true,
        status: 'active',
        lastSeenAt: now,
      },
    ];
  }

  const states = awareness.getStates();
  const result: CollaboratorPresence[] = [];

  states.forEach((raw, clientId) => {
    const state = raw as RawAwarenessState;
    const isLocal = clientId === awareness.clientID;
    const userId = state.user?.userId ?? (isLocal ? localUser.userId : `peer-${clientId}`);
    result.push({
      clientId,
      userId,
      name: state.user?.name ?? (isLocal ? localUser.name : `Collaborator ${clientId}`),
      color: state.user?.color ?? (isLocal ? localUser.color : pickPresenceColor(userId)),
      activeFileId: state.activeFileId ?? (isLocal ? activeFileId : null),
      cursorLine: state.cursor?.line,
      cursorColumn: state.cursor?.column,
      selectionLength: state.cursor?.selectionLength,
      isLocal,
      status: state.status ?? 'active',
      lastSeenAt: now,
    });
  });

  if (!result.some((entry) => entry.isLocal)) {
    result.unshift({
      clientId: awareness.clientID,
      userId: localUser.userId,
      name: localUser.name,
      color: localUser.color,
      activeFileId,
      isLocal: true,
      status: 'active',
      lastSeenAt: now,
    });
  }

  return result.sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
}

export function useCollaboration(params: {
  awareness: CollaborativeAwareness | null;
  localUser: { userId: UserId; name: string; color: string };
  activeFileId: FileId | null;
}): CollaboratorPresence[] {
  const { awareness, localUser, activeFileId } = params;
  const [collaborators, setCollaborators] = useState<CollaboratorPresence[]>(() =>
    extractCollaboratorsFromAwareness(awareness, localUser, activeFileId),
  );

  useEffect(() => {
    const sync = () => {
      setCollaborators(extractCollaboratorsFromAwareness(awareness, localUser, activeFileId));
    };

    sync();

    if (!awareness) return;

    awareness.setLocalStateField('user', localUser);
    awareness.setLocalStateField('activeFileId', activeFileId);
    awareness.on('change', sync);

    return () => {
      awareness.off('change', sync);
    };
  }, [awareness, localUser, activeFileId]);

  return collaborators;
}
