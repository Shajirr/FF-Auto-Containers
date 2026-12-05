// Rules and helpers shared by the test files that check which container a tab ends up in.
//
// Rules: the RULES / OVERRIDE_RULES below. Domains without a rule (free-*.test) are
// "unassigned" and get isolated in temporary containers. A container named tmp_N counts as
// temporary for the add-on, wherever it was created.
//
// Test URLs use http://, the only scheme the test server receives through Firefox's proxy
// settings; https:// URLs on *.test would show an error page instead of a loaded page.

import { expect } from 'bun:test';
import { DEFAULT_STORE, getTab, isTemp, openTab, sleep, untilSingleTab } from './firefox.js';

export const RULES = [
  'perm-a.test, Perm A',
  'perm-b.test, Perm B',
  'paths.test/work, Work',
  'default.test, #Default',
  'ignore.test, #Ignore',
].join('\n');
export const OVERRIDE_RULES = 'shared.test, Perm A';

// Long enough for the add-on to replace a tab, for tests that expect it not to
export const NO_CHANGE_WAIT = 1500;
// Launching Firefox and waiting for the add-on take longer than bun's 5 s default.
// Hooks don't use the default test timeout, so they get theirs explicitly.
export const HOOK_TIMEOUT = 60000;

let urlCounter = 0;

/** A URL on this host (optionally with a path, e.g. 'paths.test/work') not opened before */
export const uniqueUrl = (host) => `http://${host}/page-${++urlCounter}`;

/** Tab predicates for untilSingleTab() */
export const inContainer = (name) => (tab) => tab.containerName === name;
export const inTemp = (tab) => isTemp(tab.containerName);
/** Matches tabs in a temporary container other than this one */
export const inOtherTemp = (cookieStoreId) => (tab) => inTemp(tab) && tab.cookieStoreId !== cookieStoreId;

/**
 * Opens a page that the add-on leaves in place and waits until it has loaded, so the add-on
 * has seen its URL (e.g. before it is used as an opener or reloaded). Returns the tab.
 */
export async function openLoaded(session, url, cookieStoreId = DEFAULT_STORE) {
  await openTab(session, url, { cookieStoreId });
  return untilSingleTab(session, url, (tab) => tab.cookieStoreId === cookieStoreId && tab.status === 'complete');
}

/** Waits for the add-on to act, then expects the tab to be still open in the container. */
export async function expectKept(session, tabId, cookieStoreId) {
  await sleep(NO_CHANGE_WAIT);
  const tab = await getTab(session, tabId);
  expect(tab?.cookieStoreId).toBe(cookieStoreId);
}
