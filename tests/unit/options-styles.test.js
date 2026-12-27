// Stylesheets of the Options page. Extension pages cannot load chrome:// stylesheets (such as
// Firefox's in-content common.css), so the page must use a stylesheet bundled with the add-on.

import {describe, expect, test} from 'bun:test';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';

const OPTIONS_DIR = path.resolve(import.meta.dir, '..', '..', 'options');
const html = readFileSync(path.join(OPTIONS_DIR, 'options.html'), 'utf8');
const stylesheets = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1]);

describe('options page stylesheets', () => {
  test('no chrome:// stylesheets', () => {
    expect(stylesheets.filter((href) => href.startsWith('chrome://'))).toEqual([]);
  });

  test('links the bundled replica of common.css, which exists', () => {
    expect(stylesheets).toContain('../shared/firefox-common.css');
    for (const href of stylesheets) expect(existsSync(path.join(OPTIONS_DIR, href))).toBe(true);
  });
});
