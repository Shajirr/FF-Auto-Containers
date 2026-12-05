// Preloaded via bunfig.toml: closes the Firefox shared by all test files once, after the
// last file. The flag is set before tests/e2e/firefox.js loads, so it skips its own fallback.

import { afterAll } from 'bun:test';

globalThis.__acGlobalTeardown = true;
const { closeSharedFirefox } = await import('./e2e/firefox.js');

afterAll(closeSharedFirefox, 60000);
