// Rule list clean-up and ordering (shared/sorting.js) without a browser. The add-on uses
// the first matching rule, so more specific rules must come before rules that cover them.

import { describe, expect, test } from 'bun:test';
import { findMatchingRule } from '../../shared/containerRules.js';
import { deduplicateRules, mergeOverrideRules, sortRules } from '../../shared/sorting.js';

const lines = (text) => text.split('\n');

describe('deduplicateRules', () => {
  test('drops exact duplicates (pattern case-insensitive), empty and incomplete rules', () => {
    const text = ['a.com, A', 'A.com,A', '', 'b.com, B', 'c.com,', 'a.com, Other'].join('\n');
    expect(lines(deduplicateRules(text))).toEqual(['a.com, A', 'b.com, B', 'a.com, Other']);
  });

  test('normalizes the spacing after the comma', () => {
    expect(deduplicateRules('a.com,A')).toBe('a.com, A');
  });
});

describe('mergeOverrideRules', () => {
  test('merges rules with the same pattern, keeping each container once', () => {
    const text = ['a.com, A', 'A.COM, B, A', 'b.com, C'].join('\n');
    expect(lines(mergeOverrideRules(text))).toEqual(['a.com, A, B', 'b.com, C']);
  });

  test('drops lines without a container', () => {
    expect(mergeOverrideRules('a.com,\nnocomma')).toBe('');
  });
});

describe('sortRules', () => {
  test('a more specific subdomain rule comes before a wildcard rule that covers it', () => {
    const sorted = sortRules(['*.example.com, All', 'mail.example.com, Mail'].join('\n'));
    expect(findMatchingRule('https://mail.example.com/', sorted)?.containerName).toBe('Mail');
  });

  // A domain-only rule matches every path of the domain, so it covers the path rule
  test('a more specific path rule comes before the domain rule that covers it', () => {
    const sorted = sortRules(['google.com, GL', 'google.com/search, Search'].join('\n'));
    expect(lines(sorted)).toEqual(['google.com/search, Search', 'google.com, GL']);
    expect(findMatchingRule('https://google.com/search?q=a', sorted)?.containerName).toBe('Search');
  });

  test('path rules come before wildcard domain rules that cover their domain', () => {
    const family = sortRules(['google.*, GL', 'google.*/search, Search'].join('\n'));
    expect(findMatchingRule('https://google.fr/search', family)?.containerName).toBe('Search');
    const subdomains = sortRules(['*.example.com, All', 'mail.example.com/inbox, Inbox'].join('\n'));
    expect(findMatchingRule('https://mail.example.com/inbox', subdomains)?.containerName).toBe('Inbox');
  });

  test('global patterns go last', () => {
    const sorted = sortRules(['*, Everything', 'b.com, B', 'a.com, A'].join('\n'));
    expect(lines(sorted).at(-1)).toBe('*, Everything');
  });

  test('rules are grouped by base domain in alphabetical order', () => {
    const sorted = sortRules(['zeta.com, Z', 'mail.alpha.com, M', 'beta.com, B', 'alpha.com, A'].join('\n'));
    expect(lines(sorted).map((rule) => rule.split(',')[0])).toEqual([
      'mail.alpha.com',
      'alpha.com',
      'beta.com',
      'zeta.com',
    ]);
  });

  test('override mode merges rules with the same pattern', () => {
    expect(sortRules(['a.com, A', 'a.com, B'].join('\n'), true)).toBe('a.com, A, B');
  });
});
