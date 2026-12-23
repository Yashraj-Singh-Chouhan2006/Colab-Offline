import * as Y from 'yjs';
import { CollaborativeAwareness } from '@offlinemesh/crdt-engine';

/**
 * `y-codemirror.next` expects a y-protocols Awareness instance and reads
 * `awareness.doc.clientID` directly. The local-first engine uses a lightweight
 * awareness implementation, so this adapter adds the document identity without
 * changing the engine contract.
 */
export interface CodeMirrorAwareness extends CollaborativeAwareness {
  doc: { clientID: number };
}

export function toCodeMirrorAwareness(
  awareness: CollaborativeAwareness,
  doc: Y.Doc,
): CodeMirrorAwareness {
  return {
    clientID: awareness.clientID,
    doc: { clientID: doc.clientID },
    getLocalState: () => awareness.getLocalState(),
    setLocalState: (state) => awareness.setLocalState(state),
    setLocalStateField: (field, value) => awareness.setLocalStateField(field, value),
    getStates: () => awareness.getStates(),
    on: (event, handler) => awareness.on(event, handler),
    off: (event, handler) => awareness.off(event, handler),
  };
}
