// The toolbar popup, tested in real Firefox as a page: the rule, override rules and
// exclusion state shown for the active tab, and the pause / resume button.

import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  createContainer,
  excludeTab,
  inAddon,
  openPopup,
  resetAddonState,
  setRules,
  until,
  useFirefox,
} from './firefox.js';
import { HOOK_TIMEOUT, openLoaded, OVERRIDE_RULES, RULES, uniqueUrl } from './fixtures.js';

setDefaultTimeout(30000);

let session;
let popup;

/** Text of a popup element, once the popup has filled it */
const textOf = (selector) => until(() => popup.$eval(selector, (el) => el.textContent.trim()));

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, { rules: RULES, overrideRules: OVERRIDE_RULES });
}, HOOK_TIMEOUT);

afterEach(async () => {
  await popup?.close();
  popup = null;
});

describe('rule and exclusion state of the active tab', () => {
  test('domain with a rule: the rule and its container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    popup = await openPopup(session, tab.id);
    expect(await textOf('#appliedRule')).toBe('Rule: perm-a.test → Perm A');
    expect(await popup.$eval('#exclusionState', (el) => el.textContent)).toBe('');
  });

  test('unassigned domain: no rule, temporary container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    popup = await openPopup(session, tab.id);
    expect(await textOf('#appliedRule')).toBe('No rule: isolated in a temporary container');
  });

  test('#Ignore rule', async () => {
    const tab = await openLoaded(session, uniqueUrl('ignore.test'));
    popup = await openPopup(session, tab.id);
    expect(await textOf('#appliedRule')).toBe('Rule: ignore.test → ignored, the container is not changed');
  });

  test('domain with an override rule: containers it may stay in', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('shared.test'), permA);
    popup = await openPopup(session, tab.id);
    expect(await textOf('#overrideInfo')).toBe('Override rules allow staying in: Perm A');
  });

  test('excluded tab: exclusion state', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await excludeTab(session, tab.id);
    popup = await openPopup(session, tab.id);
    expect(await textOf('#exclusionState')).toBe('Excluded from domain isolation (permanent)');
  });

  test('getExclusionState message: excluded and permanent flags', async () => {
    const tab = await openLoaded(session, uniqueUrl('default.test'));
    const state = (tabId) => inAddon(session, (tabId) => browser.runtime.sendMessage({ action: 'getExclusionState', tabId }), tabId);
    expect(await state(tab.id)).toEqual({ excluded: false, permanent: false });
    await excludeTab(session, tab.id);
    expect(await state(tab.id)).toEqual({ excluded: true, permanent: true });
  });
});

test('pause button: pauses and resumes container switching', async () => {
  const tab = await openLoaded(session, uniqueUrl('default.test'));
  popup = await openPopup(session, tab.id);
  const stored = () => inAddon(session, async () => (await browser.storage.local.get({ paused: false })).paused);
  expect(await textOf('#pauseToggle')).toBe('Pause');

  await popup.click('#pauseToggle');
  await until(async () => (await stored()) === true);
  expect(await textOf('#pauseToggle')).toBe('Resume');
  expect(await textOf('#pauseState')).toBe('Container switching paused');

  await popup.click('#pauseToggle');
  await until(async () => (await stored()) === false);
  expect(await textOf('#pauseToggle')).toBe('Pause');
});
