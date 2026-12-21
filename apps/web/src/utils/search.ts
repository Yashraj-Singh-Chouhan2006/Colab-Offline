import { SearchMatch, SearchOptions } from '../types/ide';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface SearchResult {
  matches: SearchMatch[];
  error: string | null;
}

/**
 * Compiles a search RegExp with safe error reporting for invalid patterns.
 */
export function buildSearchRegex(
  options: Pick<SearchOptions, 'query' | 'caseSensitive' | 'useRegex' | 'wholeWord'>,
): { regex: RegExp | null; error: string | null } {
  if (!options.query) {
    return { regex: null, error: null };
  }

  const basePattern = options.useRegex ? options.query : escapeRegex(options.query);
  const pattern = options.wholeWord ? `\\b(?:${basePattern})\\b` : basePattern;
  const flags = options.caseSensitive ? 'g' : 'gi';

  try {
    return { regex: new RegExp(pattern, flags), error: null };
  } catch (err) {
    return {
      regex: null,
      error: err instanceof Error ? err.message : 'Invalid regular expression.',
    };
  }
}

/**
 * Computes all search match offsets and 1-based line numbers for `text`.
 */
export function findSearchMatches(text: string, options: SearchOptions): SearchResult {
  const { regex, error } = buildSearchRegex(options);
  if (error || !regex) {
    return { matches: [], error };
  }

  const matches: SearchMatch[] = [];
  let line = 1;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      continue;
    }

    for (let i = lastIndex; i < match.index; i++) {
      if (text.charCodeAt(i) === 10) {
        line += 1;
      }
    }
    lastIndex = match.index;

    matches.push({
      from: match.index,
      to: match.index + match[0].length,
      line,
      text: match[0],
    });

    if (matches.length >= 2000) {
      break;
    }
  }

  return { matches, error: null };
}

/**
 * Replaces all matches in `text` using the provided search options.
 */
export function replaceAllMatches(
  text: string,
  options: SearchOptions,
): { text: string; count: number; error: string | null } {
  const { regex, error } = buildSearchRegex(options);
  if (error || !regex) {
    return { text, count: 0, error };
  }

  let count = 0;
  const updated = text.replace(regex, () => {
    count += 1;
    return options.replaceWith;
  });

  return { text: updated, count, error: null };
}
