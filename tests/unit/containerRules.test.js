// Rule matching (shared/containerRules.js) without a browser: which rule applies to a URL.
// Expectations follow the rule help text on the Options page.

import { describe, expect, test } from 'bun:test';
import {
  findMatchingRule,
  findOverrideContainers,
  getDomain,
  getIsolationKey,
  getSite,
  matchesRule,
} from '../../shared/containerRules.js';

/** Whether the pattern matches the URL, as the add-on checks it */
const matches = (pattern, url) => matchesRule(url, getDomain(url), pattern);

describe('getDomain', () => {
  test('hostname without www.', () => {
    expect(getDomain('https://www.example.com/a?b=1')).toBe('example.com');
    expect(getDomain('https://mail.example.com/')).toBe('mail.example.com');
  });

  test('empty for blank pages and add-on pages', () => {
    expect(getDomain('about:blank')).toBe('');
    expect(getDomain('about:newtab')).toBe('');
    expect(getDomain('moz-extension://abc/page.html')).toBe('');
    expect(getDomain('')).toBe('');
  });
});

describe('getSite / getIsolationKey', () => {
  test('site: the registrable domain by the Public Suffix List', () => {
    expect(getSite('mail.example.com')).toBe('example.com');
    expect(getSite('example.com')).toBe('example.com');
    expect(getSite('a.b.example.co.uk')).toBe('example.co.uk');
    expect(getSite('a.b.example.com.tr')).toBe('example.com.tr');
    expect(getSite('a.user1.github.io')).toBe('user1.github.io');
  });

  test('IP addresses and single-label hosts stay as they are', () => {
    expect(getSite('192.168.1.10')).toBe('192.168.1.10');
    expect(getSite('localhost')).toBe('localhost');
  });

  test('isolation key: the domain, or the site when isolating by site', () => {
    expect(getIsolationKey('https://login.example.com/x', false)).toBe('login.example.com');
    expect(getIsolationKey('https://login.example.com/x', true)).toBe('example.com');
    expect(getIsolationKey('about:blank', true)).toBe('');
  });
});

describe('domain patterns', () => {
  test('exact domain: the domain and its www. form, no subdomains, no other endings', () => {
    expect(matches('google.com', 'https://google.com/x')).toBe(true);
    expect(matches('google.com', 'https://www.google.com/')).toBe(true);
    expect(matches('google.com', 'https://mail.google.com/')).toBe(false);
    expect(matches('google.com', 'https://google.fr/')).toBe(false);
  });

  test('subdomain: mail.google.com matches only that subdomain', () => {
    expect(matches('mail.google.com', 'https://mail.google.com/')).toBe(true);
    expect(matches('mail.google.com', 'https://google.com/')).toBe(false);
  });

  test('google.* matches google with any single-label ending', () => {
    expect(matches('google.*', 'https://google.com/')).toBe(true);
    expect(matches('google.*', 'https://google.fr/')).toBe(true);
    expect(matches('google.*', 'https://mail.google.com/')).toBe(false);
  });

  // The trailing ".*" stands for the domain's public suffix, which can have several labels
  test('google.* matches google with a multi-part ending (google.co.uk)', () => {
    expect(matches('google.*', 'https://google.co.uk/')).toBe(true);
  });

  test('*.google.com matches subdomains', () => {
    expect(matches('*.google.com', 'https://mail.google.com/')).toBe(true);
    expect(matches('*.google.com', 'https://a.b.google.com/')).toBe(true);
    expect(matches('*.google.com', 'https://notgoogle.com/')).toBe(false);
  });

  test('*.google.com does not match google.com itself', () => {
    expect(matches('*.google.com', 'https://google.com/')).toBe(false);
  });

  test('*.google.* matches subdomains of google with any ending, not google itself', () => {
    expect(matches('*.google.*', 'https://docs.google.com/')).toBe(true);
    expect(matches('*.google.*', 'https://mail.google.co.uk/')).toBe(true);
    expect(matches('*.google.*', 'https://google.com/')).toBe(false);
  });

  test('* and *.* match every domain', () => {
    expect(matches('*', 'https://anything.example/')).toBe(true);
    expect(matches('*.*', 'https://anything.example/')).toBe(true);
  });
});

describe('path and query patterns', () => {
  test('path: the path itself, sub-paths and query strings, not longer path segments', () => {
    expect(matches('google.com/search', 'https://google.com/search')).toBe(true);
    expect(matches('google.com/search', 'https://google.com/search/')).toBe(true);
    expect(matches('google.com/search', 'https://google.com/search/images')).toBe(true);
    expect(matches('google.com/search', 'https://google.com/search?q=a')).toBe(true);
    expect(matches('google.com/search', 'https://google.com/searching')).toBe(false);
    expect(matches('google.com/search', 'https://google.com/')).toBe(false);
  });

  test('path with a domain wildcard: google.*/search', () => {
    expect(matches('google.*/search', 'https://google.fr/search?q=a')).toBe(true);
    expect(matches('google.*/search', 'https://google.fr/maps')).toBe(false);
  });

  test('path with a wildcard segment', () => {
    expect(matches('example.com/user/*/settings', 'https://example.com/user/42/settings')).toBe(true);
    expect(matches('example.com/user/*/settings', 'https://example.com/user/42/profile')).toBe(false);
  });

  test('query parameter with a value must match exactly', () => {
    expect(matches('example.com/watch?v=abc', 'https://example.com/watch?v=abc&t=1')).toBe(true);
    expect(matches('example.com/watch?v=abc', 'https://example.com/watch?v=xyz')).toBe(false);
  });

  test('query parameter without a value must be present', () => {
    expect(matches('example.com/watch?list=', 'https://example.com/watch?list=1')).toBe(true);
    expect(matches('example.com/watch?list=', 'https://example.com/watch?v=1')).toBe(false);
  });
});

describe('findMatchingRule', () => {
  const RULES = [
    'mail.example.com, Mail',
    'example.com, Main',
    'other.test, Work, Personal',
    'invalid line without comma',
    '',
    'default.test, #Default',
  ].join('\n');

  test('first matching rule in the text, with its container name', () => {
    expect(findMatchingRule('https://mail.example.com/', RULES)).toEqual({
      pattern: 'mail.example.com',
      containerName: 'Mail',
    });
    expect(findMatchingRule('https://example.com/', RULES)).toEqual({ pattern: 'example.com', containerName: 'Main' });
  });

  test('container names can contain commas', () => {
    expect(findMatchingRule('https://other.test/', RULES)?.containerName).toBe('Work, Personal');
  });

  test('reserved container names are returned as they are', () => {
    expect(findMatchingRule('https://default.test/', RULES)?.containerName).toBe('#Default');
  });

  test('no match, blank pages and empty rules: null', () => {
    expect(findMatchingRule('https://unknown.test/', RULES)).toBeNull();
    expect(findMatchingRule('about:blank', RULES)).toBeNull();
    expect(findMatchingRule('https://example.com/', '')).toBeNull();
  });
});

describe('findOverrideContainers', () => {
  const OVERRIDES = ['shared.test, A, B', 'shared.test/x, C', 'other.test, D'].join('\n');

  test('all containers allowed by matching rules', () => {
    expect(findOverrideContainers('https://shared.test/x', OVERRIDES).sort()).toEqual(['A', 'B', 'C']);
    expect(findOverrideContainers('https://shared.test/y', OVERRIDES).sort()).toEqual(['A', 'B']);
  });

  test('no matching rule: none', () => {
    expect(findOverrideContainers('https://unknown.test/', OVERRIDES)).toEqual([]);
  });
});
