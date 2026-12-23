import React from 'react';
import { PresencePeer } from '../collaboration/presence';

export interface TypingIndicatorProps {
  peers: PresencePeer[];
}

export const TypingIndicator: React.FC<TypingIndicatorProps> = ({ peers }) => {
  const typing = peers.filter((peer) => peer.typing);
  if (typing.length === 0) return null;

  const label =
    typing.length === 1
      ? `${typing[0]!.name} is typing`
      : typing.length === 2
        ? `${typing[0]!.name} and ${typing[1]!.name} are typing`
        : `${typing[0]!.name} and ${typing.length - 1} others are typing`;

  return (
    <div className="typing-indicator" role="status" aria-live="polite">
      <span className="typing-indicator__avatars" aria-hidden="true">
        {typing.slice(0, 3).map((peer) => (
          <span
            key={peer.id}
            className="typing-indicator__avatar"
            style={{ background: peer.color }}
          >
            {peer.name.slice(0, 1).toUpperCase()}
          </span>
        ))}
      </span>
      <span>{label}</span>
      <span className="typing-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </div>
  );
};
