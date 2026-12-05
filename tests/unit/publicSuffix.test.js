// Public suffixes and registrable domains (shared/publicSuffix.js) with the bundled Public
// Suffix List. Cases follow the PSL project's test data (publicsuffix.org/list/tests.txt).

import { describe, expect, test } from 'bun:test';
import { getPublicSuffix, getRegistrableDomain } from '../../shared/publicSuffix.js';

/** Hostname as URLs report it (international names in punycode) */
const host = (name) => new URL(`http://${name}`).hostname;

describe('getRegistrableDomain', () => {
  test.each([
    ['example.com', 'example.com'],
    ['b.example.com', 'example.com'],
    ['a.b.example.com', 'example.com'],
    ['www.example.co.uk', 'example.co.uk'],
    ['a.b.example.com.tr', 'example.com.tr'],
    ['example.uk.com', 'example.uk.com'],
    ['a.b.example.uk.com', 'example.uk.com'],
  ])('ICANN and private multi-label suffixes: %s → %s', (name, expected) => {
    expect(getRegistrableDomain(name)).toBe(expected);
  });

  test('hosting domains from the private section: each user site is its own site', () => {
    expect(getRegistrableDomain('user1.github.io')).toBe('user1.github.io');
    expect(getRegistrableDomain('a.user1.github.io')).toBe('user1.github.io');
    expect(getRegistrableDomain('user2.github.io')).toBe('user2.github.io');
  });

  test('wildcard rule (*.ck) and its exception (!www.ck)', () => {
    expect(getRegistrableDomain('b.c.ck')).toBe('b.c.ck');
    expect(getRegistrableDomain('a.b.c.ck')).toBe('b.c.ck');
    expect(getRegistrableDomain('www.ck')).toBe('www.ck');
    expect(getRegistrableDomain('www.www.ck')).toBe('www.ck');
  });

  test('wildcard rule (*.kawasaki.jp) and its exception (!city.kawasaki.jp)', () => {
    expect(getRegistrableDomain('b.test.kawasaki.jp')).toBe('b.test.kawasaki.jp');
    expect(getRegistrableDomain('city.kawasaki.jp')).toBe('city.kawasaki.jp');
    expect(getRegistrableDomain('www.city.kawasaki.jp')).toBe('city.kawasaki.jp');
  });

  test('international names, in the punycode form hostnames have', () => {
    expect(getRegistrableDomain(host('www.食狮.com.cn'))).toBe(host('食狮.com.cn'));
    expect(getRegistrableDomain(host('www.食狮.公司.cn'))).toBe(host('食狮.公司.cn'));
  });

  test('domain with a TLD the list does not contain: last two labels', () => {
    expect(getRegistrableDomain('a.b.example.unknowntld')).toBe('example.unknowntld');
  });

  test('uppercase and a trailing dot are normalized', () => {
    expect(getRegistrableDomain('WWW.Example.COM.')).toBe('example.com');
  });

  test('public suffixes, IP addresses, single labels and empty names stay as they are', () => {
    expect(getRegistrableDomain('co.uk')).toBe('co.uk');
    expect(getRegistrableDomain('github.io')).toBe('github.io');
    expect(getRegistrableDomain('c.ck')).toBe('c.ck');
    expect(getRegistrableDomain('192.168.1.10')).toBe('192.168.1.10');
    expect(getRegistrableDomain('[::1]')).toBe('[::1]');
    expect(getRegistrableDomain('localhost')).toBe('localhost');
    expect(getRegistrableDomain('')).toBe('');
  });
});

describe('getPublicSuffix', () => {
  test.each([
    ['example.com', 'com'],
    ['www.example.co.uk', 'co.uk'],
    ['a.user1.github.io', 'github.io'],
    ['b.c.ck', 'c.ck'],
    ['www.ck', 'ck'],
    ['example.unknowntld', 'unknowntld'],
  ])('%s → %s', (name, expected) => {
    expect(getPublicSuffix(name)).toBe(expected);
  });

  test('none for IP addresses', () => {
    expect(getPublicSuffix('10.0.0.1')).toBe('');
  });
});
