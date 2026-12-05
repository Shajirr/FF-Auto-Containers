// Pausing container switching (popup toggle, stored as "paused"), tested in real Firefox:
// while paused, new tabs and navigations stay in their containers; after resuming, the
// add-on isolates tabs again. The toolbar button shows "OFF" while paused.

import { beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
import {
  badgeText,
  createContainer,
  DEFAULT_STORE,
  excludeTab,
  inAddon,
  navigateTab,
  openTab,
  resetAddonState,
  setRules,
  setSettings,
  until,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import {
  expectKept,
  HOOK_TIMEOUT,
  inContainer,
  inOtherTemp,
  inTemp,
  openLoaded,
  OVERRIDE_RULES,
  RULES,
  uniqueUrl,
} from './fixtures.js';

setDefaultTimeout(30000);

let session;

const pause = (paused) => setSettings(session, { paused });
/** The badge text shown in tabs without a tab-specific badge */
const globalBadgeText = () => inAddon(session, () => browser.browserAction.getBadgeText({}));

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, { rules: RULES, overrideRules: OVERRIDE_RULES });
}, HOOK_TIMEOUT);

test('paused: a new tab on an unassigned domain stays in the default container', async () => {
  await pause(true);
  const id = await openTab(session, uniqueUrl('free-1.test'));
  await expectKept(session, id, DEFAULT_STORE);
});

test('paused: a new tab on a domain with a rule stays in the default container', async () => {
  await pause(true);
  const id = await openTab(session, uniqueUrl('perm-a.test'));
  await expectKept(session, id, DEFAULT_STORE);
});

test('paused: navigation to another domain stays in the temporary container', async () => {
  const tmp = await createContainer(session, 'tmp_1');
  const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
  await pause(true);
  const url = uniqueUrl('free-2.test');
  await navigateTab(session, tab.id, url);
  await untilSingleTab(session, url, (t) => t.id === tab.id && t.status === 'complete');
  await expectKept(session, tab.id, tmp);
});

test('resumed: new tabs are isolated again', async () => {
  await pause(true);
  await pause(false);
  const url = uniqueUrl('free-1.test');
  await openTab(session, url);
  await untilSingleTab(session, url, inTemp);
});

test('resumed: navigation is compared with the page loaded while paused', async () => {
  const tmp = await createContainer(session, 'tmp_1');
  const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
  await pause(true);
  const pausedUrl = uniqueUrl('free-2.test');
  await navigateTab(session, tab.id, pausedUrl);
  await untilSingleTab(session, pausedUrl, (t) => t.id === tab.id && t.status === 'complete');
  await pause(false);

  // Same domain as the page loaded while paused: stays
  const sameDomainUrl = uniqueUrl('free-2.test');
  await navigateTab(session, tab.id, sameDomainUrl);
  await untilSingleTab(session, sameDomainUrl, (t) => t.id === tab.id && t.status === 'complete');
  await expectKept(session, tab.id, tmp);

  // Domain with a rule: moved
  const ruleUrl = uniqueUrl('perm-a.test');
  await navigateTab(session, tab.id, ruleUrl);
  await untilSingleTab(session, ruleUrl, inContainer('Perm A'));
});

test('toolbar badge: red "off" while paused, also in a newly activated tab; none after resuming', async () => {
  await pause(true);
  await until(async () => (await globalBadgeText()) === 'off');
  expect(await inAddon(session, () => browser.browserAction.getBadgeBackgroundColor({}))).toEqual([255, 0, 0, 255]);
  expect(await inAddon(session, () => browser.browserAction.getTitle({}))).toBe('Auto Containers (Paused)');
  const id = await openTab(session, uniqueUrl('default.test'), { active: true });
  await until(async () => (await badgeText(session, id)) === 'off');

  await pause(false);
  await until(async () => (await globalBadgeText()) === '');
  expect(await badgeText(session, id)).toBe('');
  expect(await inAddon(session, () => browser.browserAction.getTitle({}))).toBe('Auto Containers');
});

test('toolbar badge: an excluded tab shows "EX" while paused', async () => {
  const permA = await createContainer(session, 'Perm A');
  const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
  await pause(true);
  await excludeTab(session, tab.id);
  expect(await badgeText(session, tab.id)).toBe('EX');
});

test('paused: a temporary container stays reusable after resuming (no tab moved)', async () => {
  const tmp = await createContainer(session, 'tmp_1');
  await pause(true);
  const id = await openTab(session, uniqueUrl('free-1.test'), { cookieStoreId: tmp });
  await expectKept(session, id, tmp);
  await pause(false);
  const url = uniqueUrl('free-2.test');
  await navigateTab(session, id, url);
  await untilSingleTab(session, url, inOtherTemp(tmp));
});
