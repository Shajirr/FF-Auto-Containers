// Reloading a tab, tested in real Firefox: which container the tab ends up in. Each test
// first loads a page in its starting container, optionally changes the rules or restarts the
// add-on, then reloads the tab. The add-on either leaves the tab as it is (same tab id) or
// replaces it with a tab in another container, following the current rules.
//
// The rules in tests/fixtures.js apply unless a test changes them. Each test starts with no
// open test tabs and no containers; a test that needs a container to exist creates it.

import { beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  createContainer,
  DEFAULT_STORE,
  discardTab,
  excludeTab,
  getTab,
  inHelper,
  isTemp,
  navigateTab,
  openTab,
  reloadTab,
  resetAddonState,
  restartAddon,
  setRules,
  until,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import {
  expectKept,
  HOOK_TIMEOUT,
  inContainer,
  inTemp,
  openLoaded,
  OVERRIDE_RULES,
  RULES,
  uniqueUrl,
} from './fixtures.js';

setDefaultTimeout(30000);

let session;

/** Stores RULES with one rule line replaced (an empty replacement removes the rule) */
const replaceRule = (rule, replacement) =>
  setRules(session, { rules: RULES.replace(rule, replacement), overrideRules: OVERRIDE_RULES });

/** Number of temporary containers (tmp_N) */
const tempContainerCount = () =>
  inHelper(session, async () => (await browser.contextualIdentities.query({})).map((i) => i.name))
    .then((names) => names.filter(isTemp).length);

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, { rules: RULES, overrideRules: OVERRIDE_RULES });
}, HOOK_TIMEOUT);

describe('reload with unchanged rules: the same tab stays in its container', () => {
  const RELOADS = [
    ['reload', (tab) => reloadTab(session, tab.id)],
    ['reload bypassing the cache', (tab) => reloadTab(session, tab.id, { bypassCache: true })],
    ['the same URL entered again', (tab) => navigateTab(session, tab.id, tab.url)],
  ];

  test.each(RELOADS)('temporary container, unassigned domain, %s: no new temporary container', async (_, reload) => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await reload(tab);

    await expectKept(session, tab.id, tmp);
    expect(await tempContainerCount()).toBe(1);
  });

  test('Perm A, domain of its rule', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, permA);
  });

  test('default container, #Default domain', async () => {
    const tab = await openLoaded(session, uniqueUrl('default.test'));
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, DEFAULT_STORE);
  });

  test('default container, #Ignore domain', async () => {
    const tab = await openLoaded(session, uniqueUrl('ignore.test'));
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, DEFAULT_STORE);
  });

  test('Perm A, #Ignore domain', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('ignore.test'), permA);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, permA);
  });

  test('Perm A, domain allowed for Perm A by an override rule', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('shared.test'), permA);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, permA);
  });

  test('tab excluded from isolation, on an unassigned domain in Perm A', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await excludeTab(session, tab.id);
    const url = uniqueUrl('free-1.test');
    await navigateTab(session, tab.id, url);
    await untilSingleTab(session, url, (t) => t.id === tab.id && t.status === 'complete');

    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, permA);
  });

  test('tab opened from a link, same domain and temporary container as its opener', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const opener = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const url = uniqueUrl('free-1.test');
    await openTab(session, url, { cookieStoreId: tmp, openerTabId: opener.id });
    const tab = await untilSingleTab(session, url, (t) => t.cookieStoreId === tmp && t.status === 'complete');

    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, tmp);
  });

  test('discarded tab in a temporary container, loaded again', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await discardTab(session, tab.id);
    await until(async () => (await getTab(session, tab.id))?.discarded);

    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, tmp);
    expect((await getTab(session, tab.id)).discarded).toBe(false);
  });
});

describe('reload after the rules changed: the current rules apply', () => {
  test('default container, #Ignore rule removed: temporary container', async () => {
    const tab = await openLoaded(session, uniqueUrl('ignore.test'));
    await replaceRule('ignore.test, #Ignore', '');
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inTemp);
  });

  test('default container, #Default rule removed: temporary container', async () => {
    const tab = await openLoaded(session, uniqueUrl('default.test'));
    await replaceRule('default.test, #Default', '');
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inTemp);
  });

  test('default container, #Ignore rule changed to Perm A: Perm A', async () => {
    const tab = await openLoaded(session, uniqueUrl('ignore.test'));
    await replaceRule('ignore.test, #Ignore', 'ignore.test, Perm A');
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inContainer('Perm A'));
  });

  test('temporary container, rule added for the domain: permanent container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await setRules(session, { rules: `${RULES}\nfree-1.test, Perm C`, overrideRules: OVERRIDE_RULES });
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inContainer('Perm C'));
  });

  test('Perm A, rule changed to Perm B: Perm B', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await replaceRule('perm-a.test, Perm A', 'perm-a.test, Perm B');
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inContainer('Perm B'));
  });

  test('Perm A, rule removed: temporary container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await replaceRule('perm-a.test, Perm A', '');
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inTemp);
  });

  test('Perm A, override rule for the domain removed: temporary container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('shared.test'), permA);
    await setRules(session, { rules: RULES, overrideRules: '' });
    await reloadTab(session, tab.id);
    await untilSingleTab(session, tab.url, inTemp);
  });
});

// After a restart (add-on update, reload in about:debugging, browser start), the add-on
// reads the URLs of tabs that were already open at startup
describe('after the add-on restarted', () => {
  test('reload, Perm A, domain of its rule: stays', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    await restartAddon(session);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, permA);
  });

  test('reload, default container, #Ignore domain: stays', async () => {
    const tab = await openLoaded(session, uniqueUrl('ignore.test'));
    await restartAddon(session);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, DEFAULT_STORE);
  });

  test('reload, temporary container, unassigned domain: stays', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await restartAddon(session);
    await reloadTab(session, tab.id);
    await expectKept(session, tab.id, tmp);
  });

  test('navigation to another unassigned domain in a temporary container: new temporary '
    + 'container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await restartAddon(session);
    const url = uniqueUrl('free-2.test');
    await navigateTab(session, tab.id, url);
    await untilSingleTab(session, url, (t) => inTemp(t) && t.cookieStoreId !== tmp);
  });
});
