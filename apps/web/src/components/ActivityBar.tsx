import React from 'react';
import { ActivityView } from '../types/ide';
import {
  FilesIcon,
  GitConflictIcon,
  SearchIcon,
  SettingsIcon,
  UsersIcon,
} from './Icons';

export interface ActivityBarProps {
  activeView: ActivityView;
  sidebarOpen: boolean;
  conflictCount: number;
  collaboratorCount: number;
  onSelectView: (view: ActivityView) => void;
}

const ITEMS: Array<{
  id: ActivityView;
  label: string;
  Icon: React.FC<{ size?: number }>;
}> = [
  { id: 'explorer', label: 'Explorer', Icon: FilesIcon },
  { id: 'search', label: 'Search', Icon: SearchIcon },
  { id: 'collaboration', label: 'Collaborators', Icon: UsersIcon },
  { id: 'conflicts', label: 'Conflicts', Icon: GitConflictIcon },
  { id: 'settings', label: 'Sync & Info', Icon: SettingsIcon },
];

export const ActivityBar: React.FC<ActivityBarProps> = ({
  activeView,
  sidebarOpen,
  conflictCount,
  collaboratorCount,
  onSelectView,
}) => {
  return (
    <nav className="activity-bar" aria-label="Workspace navigation">
      {ITEMS.map(({ id, label, Icon }) => {
        const isActive = sidebarOpen && activeView === id;
        return (
          <button
            key={id}
            type="button"
            className={`activity-bar__item ${isActive ? 'is-active' : ''}`}
            onClick={() => onSelectView(id)}
            aria-label={label}
            aria-pressed={isActive}
            title={label}
          >
            <Icon size={20} />
            {id === 'conflicts' && conflictCount > 0 && (
              <span className="activity-bar__badge activity-bar__badge--danger">
                {conflictCount}
              </span>
            )}
            {id === 'collaboration' && collaboratorCount > 1 && (
              <span className="activity-bar__badge">{collaboratorCount}</span>
            )}
          </button>
        );
      })}
    </nav>
  );
};
