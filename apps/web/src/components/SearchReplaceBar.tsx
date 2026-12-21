import React from 'react';
import { SearchOptions } from '../types/ide';
import { ChevronDownIcon, ChevronRightIcon, ReplaceIcon, XIcon } from './Icons';

export interface SearchReplaceBarProps {
  options: SearchOptions;
  matchCount: number;
  activeMatchIndex: number;
  error: string | null;
  showReplace: boolean;
  onChangeOptions: (next: SearchOptions) => void;
  onToggleReplace: () => void;
  onFindNext: () => void;
  onFindPrev: () => void;
  onReplaceOne: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export const SearchReplaceBar: React.FC<SearchReplaceBarProps> = ({
  options,
  matchCount,
  activeMatchIndex,
  error,
  showReplace,
  onChangeOptions,
  onToggleReplace,
  onFindNext,
  onFindPrev,
  onReplaceOne,
  onReplaceAll,
  onClose,
}) => {
  const countLabel = !options.query
    ? 'No query'
    : error
      ? 'Invalid'
      : matchCount === 0
        ? 'No results'
        : `${activeMatchIndex + 1} of ${matchCount}`;

  return (
    <div className="search-bar" role="region" aria-label="Search and replace">
      <div className="search-bar__row">
        <button
          type="button"
          className="tree-action-btn"
          onClick={onToggleReplace}
          aria-label="Toggle replace input"
          title="Toggle Replace"
        >
          {showReplace ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        </button>

        <input
          type="text"
          className={`search-bar__input ${error ? 'is-error' : ''}`}
          placeholder="Find"
          value={options.query}
          onChange={(e) => onChangeOptions({ ...options, query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              if (e.shiftKey) onFindPrev();
              else onFindNext();
            } else if (e.key === 'Escape') {
              onClose();
            }
          }}
          aria-label="Find"
          autoFocus
        />

        <div className="search-bar__toggles">
          <button
            type="button"
            className={`toggle-chip ${options.caseSensitive ? 'is-active' : ''}`}
            onClick={() => onChangeOptions({ ...options, caseSensitive: !options.caseSensitive })}
            title="Match Case"
            aria-pressed={options.caseSensitive}
          >
            Aa
          </button>
          <button
            type="button"
            className={`toggle-chip ${options.wholeWord ? 'is-active' : ''}`}
            onClick={() => onChangeOptions({ ...options, wholeWord: !options.wholeWord })}
            title="Match Whole Word"
            aria-pressed={options.wholeWord}
          >
            W
          </button>
          <button
            type="button"
            className={`toggle-chip ${options.useRegex ? 'is-active' : ''}`}
            onClick={() => onChangeOptions({ ...options, useRegex: !options.useRegex })}
            title="Use Regular Expression"
            aria-pressed={options.useRegex}
          >
            .*
          </button>
        </div>

        <span className="search-bar__count" aria-live="polite">
          {countLabel}
        </span>

        <button
          type="button"
          className="btn btn--ghost btn--xs"
          onClick={onFindPrev}
          disabled={matchCount === 0}
          aria-label="Previous match"
        >
          Prev
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--xs"
          onClick={onFindNext}
          disabled={matchCount === 0}
          aria-label="Next match"
        >
          Next
        </button>
        <button
          type="button"
          className="tree-action-btn"
          onClick={onClose}
          aria-label="Close search bar"
        >
          <XIcon size={13} />
        </button>
      </div>

      {showReplace && (
        <div className="search-bar__row">
          <ReplaceIcon size={13} className="search-bar__replace-icon" />
          <input
            type="text"
            className="search-bar__input"
            placeholder="Replace"
            value={options.replaceWith}
            onChange={(e) => onChangeOptions({ ...options, replaceWith: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onReplaceOne();
              } else if (e.key === 'Escape') {
                onClose();
              }
            }}
            aria-label="Replace"
          />
          <button
            type="button"
            className="btn btn--secondary btn--xs"
            onClick={onReplaceOne}
            disabled={matchCount === 0}
          >
            Replace
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--xs"
            onClick={onReplaceAll}
            disabled={matchCount === 0}
          >
            Replace All
          </button>
        </div>
      )}

      {error && <div className="search-bar__error">{error}</div>}
    </div>
  );
};
