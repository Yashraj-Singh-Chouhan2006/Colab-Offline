import { describe, expect, it } from 'vitest';
import { findSearchMatches, replaceAllMatches } from '../utils/search';

describe('search and replace utilities', () => {
  const sample = ['const alpha = 1;', 'const Alpha = alpha + 2;', 'return alphabet;'].join('\n');

  it('finds case-insensitive literal matches with line numbers', () => {
    const result = findSearchMatches(sample, {
      query: 'alpha',
      replaceWith: '',
      caseSensitive: false,
      useRegex: false,
      wholeWord: false,
    });
    expect(result.error).toBeNull();
    expect(result.matches).toHaveLength(4);
    expect(result.matches.map((m) => m.line)).toEqual([1, 2, 2, 3]);
  });

  it('respects case sensitivity and whole word matching', () => {
    const result = findSearchMatches(sample, {
      query: 'alpha',
      replaceWith: '',
      caseSensitive: true,
      useRegex: false,
      wholeWord: true,
    });
    expect(result.error).toBeNull();
    expect(result.matches).toHaveLength(2);
  });

  it('reports invalid regex errors cleanly', () => {
    const result = findSearchMatches(sample, {
      query: '[unclosed',
      replaceWith: '',
      caseSensitive: false,
      useRegex: true,
      wholeWord: false,
    });
    expect(result.matches).toHaveLength(0);
    expect(result.error).toBeTruthy();
  });

  it('replaces all matches accurately', () => {
    const result = replaceAllMatches(sample, {
      query: 'alpha',
      replaceWith: 'beta',
      caseSensitive: true,
      useRegex: false,
      wholeWord: true,
    });
    expect(result.error).toBeNull();
    expect(result.count).toBe(2);
    expect(result.text).toContain('const beta = 1;');
    expect(result.text).toContain('const Alpha = beta + 2;');
    expect(result.text).toContain('return alphabet;');
  });
});
