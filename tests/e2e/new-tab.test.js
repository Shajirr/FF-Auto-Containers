// Opening a new tab, tested in real Firefox: which container the tab ends up in. The add-on
// either leaves the tab as it is, or replaces it with a tab in a permanent container (named
// by a rule), a new temporary container (tmp_N) or the default container.
//
// The rules in tests/fixtures.js apply to every test. Each test starts with no open test
// tabs and no containers; a test that needs a container to exist creates it.

import {beforeAll, beforeEach, describe, expect, setDefaultTimeout, test} from 'bun:test';
import {
  ADDON_ID,
  badgeText,
  clickInTab,
  closeAndRestoreTab,
  containersNamed,
  createContainer,
  DEFAULT_STORE,
  excludeTab,
  getTab,
  HELPER_URL,
  inAddon,
  LINK_PARAM,
  navigateTab,
  openTab,
  resetAddonState,
  setRules,
  sleep,
  untilSingleBlankTab,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import {
  expectKept,
  HOOK_TIMEOUT,
  inContainer,
  inOtherTemp,
  inTemp,
  NO_CHANGE_WAIT,
  openLoaded,
  OVERRIDE_RULES,
  RULES,
  uniqueUrl,
} from './fixtures.js';

setDefaultTimeout(30000);

let session;

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, {rules: RULES, overrideRules: OVERRIDE_RULES});
}, HOOK_TIMEOUT);

test('Firefox runs with the add-on under test installed', async () => {
  expect(await inAddon(session, () => browser.runtime.id)).toBe(ADDON_ID);
});

describe('new tab with a URL, created in the default container (no opener)', () => {
  test("URL matching a rule: replaced into the rule's permanent container, created if missing", async () => {
    const url = uniqueUrl('perm-a.test');
    const originalId = await openTab(session, url);

    const tab = await untilSingleTab(session, url, inContainer('Perm A'));
    expect(tab.id).not.toBe(originalId);
    expect(await containersNamed(session, 'Perm A')).toEqual([tab.cookieStoreId]);
  });

  test('URL matching a rule whose container exists: reuses it, no duplicate container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const url = uniqueUrl('perm-a.test');
    await openTab(session, url);

    const tab = await untilSingleTab(session, url, inContainer('Perm A'));
    expect(tab.cookieStoreId).toBe(permA);
    expect(await containersNamed(session, 'Perm A')).toEqual([permA]);
  });

  test('URL on an unassigned domain: replaced into a new temporary container', async () => {
    const url = uniqueUrl('free-1.test');
    const originalId = await openTab(session, url);

    const tab = await untilSingleTab(session, url, inTemp);
    expect(tab.id).not.toBe(originalId);
  });

  test('URL matching a #Default rule: the same tab stays in the default container', async () => {
    const id = await openTab(session, uniqueUrl('default.test'));
    await expectKept(session, id, DEFAULT_STORE);
  });

  test('URL matching an #Ignore rule: the same tab stays in the default container', async () => {
    const id = await openTab(session, uniqueUrl('ignore.test'));
    await expectKept(session, id, DEFAULT_STORE);
  });

  test('www. prefix (www.perm-a.test): matched like the bare domain', async () => {
    const url = uniqueUrl('www.perm-a.test');
    await openTab(session, url);
    await untilSingleTab(session, url, inContainer('Perm A'));
  });

  test('path rule: paths.test/work/x goes to Work, paths.test/other to a temporary container', async () => {
    const workUrl = uniqueUrl('paths.test/work');
    const otherUrl = uniqueUrl('paths.test/other');
    await openTab(session, workUrl);
    await openTab(session, otherUrl);

    await untilSingleTab(session, workUrl, inContainer('Work'));
    await untilSingleTab(session, otherUrl, inTemp);
  });

  test('two tabs on different unassigned domains: two distinct temporary containers', async () => {
    const url1 = uniqueUrl('free-1.test');
    const url2 = uniqueUrl('free-2.test');
    await openTab(session, url1);
    await openTab(session, url2);

    const tab1 = await untilSingleTab(session, url1, inTemp);
    const tab2 = await untilSingleTab(session, url2, inTemp);
    expect(tab1.cookieStoreId).not.toBe(tab2.cookieStoreId);
  });

  test(
    'replacement of a background tab: same index and window, stays in the background, ' + 'the original tab is closed',
    async () => {
      const neighbor = await openLoaded(session, uniqueUrl('default.test'));
      const url = uniqueUrl('perm-a.test');
      // Opened right before the neighbour tab
      const originalId = await openTab(session, url, {index: neighbor.index});

      const tab = await untilSingleTab(session, url, inContainer('Perm A'));
      expect(tab).toMatchObject({index: neighbor.index, windowId: neighbor.windowId, active: false});
      expect((await getTab(session, neighbor.id)).index).toBe(neighbor.index + 1);
      expect(await getTab(session, originalId)).toBeUndefined();
    },
  );

  test('replacement of the active tab: the replacement tab is active', async () => {
    const url = uniqueUrl('perm-a.test');
    await openTab(session, url, {active: true});

    const tab = await untilSingleTab(session, url, inContainer('Perm A'));
    expect(tab.active).toBe(true);
  });
});

// The add-on replaced the tab (e.g. a new tab moved into its rule's container): the user's
// later navigations in the loaded replacement tab are isolated like any others
describe('loaded replacement tab, navigated by the user', () => {
  let tab;

  beforeEach(async () => {
    const url = uniqueUrl('perm-a.test');
    const filler = Array.from({length: 20000}, (_, i) => `filler-${i}.test, Filler`).join('\n');
    await setRules(session, {rules: `${filler}\n${RULES}`, overrideRules: OVERRIDE_RULES});
    await openTab(session, url, {active: true});
    tab = await untilSingleTab(session, url, (t) => inContainer('Perm A')(t) && t.status === 'complete');
  }, HOOK_TIMEOUT);

  test('to a domain of another rule: moved to that permanent container', async () => {
    const url = uniqueUrl('perm-b.test');
    await navigateTab(session, tab.id, url);
    await untilSingleTab(session, url, inContainer('Perm B'));
  });

  test('to an unassigned domain: moved to a temporary container', async () => {
    const url = uniqueUrl('free-1.test');
    await navigateTab(session, tab.id, url);
    await untilSingleTab(session, url, inTemp);
  });
});

describe('new tab created directly in a permanent container', () => {
  let permA;

  beforeEach(async () => {
    permA = await createContainer(session, 'Perm A');
  });

  test("URL matching that container's rule: the same tab stays", async () => {
    const id = await openTab(session, uniqueUrl('perm-a.test'), {cookieStoreId: permA});
    await expectKept(session, id, permA);
  });

  test('URL matching another rule: moved to that permanent container', async () => {
    const url = uniqueUrl('perm-b.test');
    await openTab(session, url, {cookieStoreId: permA});
    await untilSingleTab(session, url, inContainer('Perm B'));
  });

  test('unassigned URL: moved to a temporary container', async () => {
    const url = uniqueUrl('free-1.test');
    await openTab(session, url, {cookieStoreId: permA});
    await untilSingleTab(session, url, inTemp);
  });

  test('URL allowed for this container by an override rule: the same tab stays', async () => {
    const id = await openTab(session, uniqueUrl('shared.test'), {cookieStoreId: permA});
    await expectKept(session, id, permA);
  });

  test('URL matching an #Ignore rule: the same tab stays in the permanent container', async () => {
    const id = await openTab(session, uniqueUrl('ignore.test'), {cookieStoreId: permA});
    await expectKept(session, id, permA);
  });

  test('URL matching a #Default rule: moved to the default container', async () => {
    const url = uniqueUrl('default.test');
    await openTab(session, url, {cookieStoreId: permA});
    await untilSingleTab(session, url, (tab) => tab.cookieStoreId === DEFAULT_STORE);
  });
});

describe('new tab created directly in a temporary container (no opener)', () => {
  let tmp;

  beforeEach(async () => {
    tmp = await createContainer(session, 'tmp_1');
  });

  test('unassigned URL: the same tab stays in that temporary container', async () => {
    const id = await openTab(session, uniqueUrl('free-1.test'), {cookieStoreId: tmp});
    await expectKept(session, id, tmp);
  });

  test('URL matching a rule: moved to the permanent container', async () => {
    const url = uniqueUrl('perm-a.test');
    await openTab(session, url, {cookieStoreId: tmp});
    await untilSingleTab(session, url, inContainer('Perm A'));
  });
});

// Firefox opens a link in a new tab in the container of the page with the link, and sets
// the page's tab as the opener. Most tests create such tabs through the tabs API.
describe("new tab opened from another tab (openerTabId, in the opener's container)", () => {
  /** Opens `url` the way a link in the opener tab does */
  const openFrom = (opener, url) =>
    openTab(session, url, {cookieStoreId: opener.cookieStoreId, openerTabId: opener.id});

  describe('opener in a temporary container', () => {
    let opener;

    beforeEach(async () => {
      const tmp = await createContainer(session, 'tmp_1');
      opener = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    });

    test("same domain: stays in the opener's container", async () => {
      const id = await openFrom(opener, uniqueUrl('free-1.test'));
      await expectKept(session, id, opener.cookieStoreId);
    });

    test('other unassigned domain: new temporary container', async () => {
      const url = uniqueUrl('free-2.test');
      await openFrom(opener, url);
      await untilSingleTab(session, url, inOtherTemp(opener.cookieStoreId));
    });

    test('domain with a rule: permanent container', async () => {
      const url = uniqueUrl('perm-a.test');
      await openFrom(opener, url);
      await untilSingleTab(session, url, inContainer('Perm A'));
    });

    // Such a tab comes from "Open Link in New Container Tab" (the user chose another
    // container) or from another add-on opening it without a container. The opener's
    // container is not reused, so an explicitly chosen container is not overridden.
    test(
      'same-domain tab created in the default container: new temporary container, not the ' + "opener's",
      async () => {
        const url = uniqueUrl('free-1.test');
        await openTab(session, url, {openerTabId: opener.id});
        await untilSingleTab(session, url, inOtherTemp(opener.cookieStoreId));
      },
    );
  });

  describe('opener in Perm A', () => {
    let opener;

    beforeEach(async () => {
      const permA = await createContainer(session, 'Perm A');
      opener = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    });

    test('same domain: stays in Perm A', async () => {
      const id = await openFrom(opener, uniqueUrl('perm-a.test'));
      await expectKept(session, id, opener.cookieStoreId);
    });

    test('unassigned domain: temporary container', async () => {
      const url = uniqueUrl('free-1.test');
      await openFrom(opener, url);
      await untilSingleTab(session, url, inTemp);
    });

    test('perm-b.test: moved to Perm B', async () => {
      const url = uniqueUrl('perm-b.test');
      await openFrom(opener, url);
      await untilSingleTab(session, url, inContainer('Perm B'));
    });

    test('domain allowed for Perm A by an override rule: stays in Perm A', async () => {
      const id = await openFrom(opener, uniqueUrl('shared.test'));
      await expectKept(session, id, opener.cookieStoreId);
    });

    test(
      'opener excluded from domain isolation, tab to an unassigned domain: stays in Perm A ' +
        'and inherits the exclusion',
      async () => {
        await excludeTab(session, opener.id);
        const id = await openFrom(opener, uniqueUrl('free-1.test'));

        await expectKept(session, id, opener.cookieStoreId);
        expect(await badgeText(session, id)).toBe('EX');
      },
    );
  });

  test('opener in the default container (#Default domain), unassigned domain: temporary container', async () => {
    const opener = await openLoaded(session, uniqueUrl('default.test'));
    const url = uniqueUrl('free-1.test');
    await openFrom(opener, url);
    await untilSingleTab(session, url, inTemp);
  });

  test('opener on perm-a.test but in a temporary container, same domain: the rule wins, Perm A', async () => {
    // Without the perm-a.test rule, the opener stays in its temporary container
    await setRules(session, {rules: ''});
    const tmp = await createContainer(session, 'tmp_1');
    const opener = await openLoaded(session, uniqueUrl('perm-a.test'), tmp);
    await setRules(session, {rules: RULES, overrideRules: OVERRIDE_RULES});

    const url = uniqueUrl('perm-a.test');
    await openFrom(opener, url);
    await untilSingleTab(session, url, inContainer('Perm A'));
  });

  test(
    'link with target="_blank" clicked in a page in a temporary container, unassigned ' +
      'domain: new temporary container',
    async () => {
      const tmp = await createContainer(session, 'tmp_1');
      const linkUrl = uniqueUrl('free-2.test');
      const openerUrl = `${uniqueUrl('free-1.test')}?${LINK_PARAM}=${encodeURIComponent(linkUrl)}`;
      const opener = await openLoaded(session, openerUrl, tmp);

      await clickInTab(session, opener.id, '#link');
      await untilSingleTab(session, linkUrl, inOtherTemp(tmp));
    },
  );
});

describe('blank new tab (New Tab page, no opener)', () => {
  test('in the default container: stays', async () => {
    const id = await openTab(session);
    await expectKept(session, id, DEFAULT_STORE);
  });

  test('in a permanent container: replaced by a blank tab in a new temporary container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const originalId = await openTab(session, undefined, {cookieStoreId: permA});

    const tab = await untilSingleBlankTab(session, inTemp);
    expect(tab.id).not.toBe(originalId);
  });

  test('in a temporary container that has other tabs with web pages: moved to a new temporary container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    await openTab(session, undefined, {cookieStoreId: tmp});
    await untilSingleBlankTab(session, inOtherTemp(tmp));
  });

  test('in an empty temporary container: stays', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const id = await openTab(session, undefined, {cookieStoreId: tmp});
    await expectKept(session, id, tmp);
  });

  test('in the default container, then navigated to an unassigned URL: temporary container', async () => {
    const id = await openTab(session);
    await sleep(NO_CHANGE_WAIT);
    const url = uniqueUrl('free-1.test');
    await navigateTab(session, id, url);
    await untilSingleTab(session, url, inTemp);
  });

  test('in the default container, then navigated to a URL matching a rule: permanent container', async () => {
    const id = await openTab(session);
    await sleep(NO_CHANGE_WAIT);
    const url = uniqueUrl('perm-a.test');
    await navigateTab(session, id, url);
    await untilSingleTab(session, url, inContainer('Perm A'));
  });
});

describe('new tab with a non-web page', () => {
  test('moz-extension:// page in a permanent container: left as it is', async () => {
    const permA = await createContainer(session, 'Perm A');
    const id = await openTab(session, HELPER_URL, {cookieStoreId: permA});
    await expectKept(session, id, permA);
  });
});

describe('reopened closed tab', () => {
  test('tab closed in a temporary container: reopened in the same container and left there', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);

    const restoredId = await closeAndRestoreTab(session, tab.id);
    await expectKept(session, restoredId, tmp);
  });
});
