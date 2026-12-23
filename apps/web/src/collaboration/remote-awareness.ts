import { WorkspaceFileSession } from '../workspace/store';

type RemoteStates = Map<number, Record<string, unknown>>;

/**
 * Each collaboration transport (WebRTC/BroadcastChannel mesh, Hocuspocus cloud
 * provider) publishes its own snapshot of remote awareness states. They are
 * merged per session so one transport refreshing cannot wipe the peers that
 * were discovered through another transport.
 */
const hubs = new WeakMap<WorkspaceFileSession, Map<string, RemoteStates>>();

export function updateRemoteAwareness(
  session: WorkspaceFileSession,
  source: string,
  states: RemoteStates | null,
): void {
  let hub = hubs.get(session);
  if (!hub) {
    hub = new Map();
    hubs.set(session, hub);
  }

  if (states === null) {
    hub.delete(source);
  } else {
    hub.set(source, new Map(states));
  }

  const merged: RemoteStates = new Map();
  for (const sourceStates of hub.values()) {
    sourceStates.forEach((state, clientId) => {
      if (clientId === session.awareness.clientID) return;
      if (!state || typeof state !== 'object') return;
      merged.set(clientId, state);
    });
  }
  session.awareness.applyRemoteStates(merged);
}

export function clearRemoteAwareness(session: WorkspaceFileSession, source: string): void {
  updateRemoteAwareness(session, source, null);
}
