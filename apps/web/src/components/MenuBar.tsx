import React, { useEffect, useRef, useState } from 'react';

export interface MenuActionItem {
  id: string;
  label: string;
  shortcut?: string;
  divider?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuGroup {
  id: string;
  label: string;
  items: MenuActionItem[];
}

export interface MenuBarProps {
  groups: MenuGroup[];
}

export const MenuBar: React.FC<MenuBarProps> = ({ groups }) => {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openMenuId) return;
    const handleMouseDown = (e: MouseEvent): void => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenuId(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setOpenMenuId(null);
      }
    };
    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenuId]);

  return (
    <nav ref={barRef} className="menubar" aria-label="Application Menu">
      {groups.map((group) => {
        const isOpen = openMenuId === group.id;
        return (
          <div key={group.id} className="menubar__item">
            <button
              type="button"
              className={`menubar__trigger ${isOpen ? 'is-open' : ''}`}
              aria-expanded={isOpen}
              onClick={() => setOpenMenuId((cur) => (cur === group.id ? null : group.id))}
              onMouseEnter={() => {
                if (openMenuId !== null) setOpenMenuId(group.id);
              }}
            >
              {group.label}
            </button>

            {isOpen && (
              <div className="menubar__dropdown" role="menu">
                {group.items.map((item) => (
                  <React.Fragment key={item.id}>
                    {item.divider && <div className="menubar__divider" role="separator" />}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={item.disabled}
                      className="menubar__action"
                      onClick={() => {
                        setOpenMenuId(null);
                        item.onSelect();
                      }}
                    >
                      <span>{item.label}</span>
                      {item.shortcut && <kbd className="menubar__shortcut">{item.shortcut}</kbd>}
                    </button>
                  </React.Fragment>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </nav>
  );
};
