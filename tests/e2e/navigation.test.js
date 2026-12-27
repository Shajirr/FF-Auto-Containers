// Navigating a loaded tab, tested in real Firefox: which container the new page ends up in.
// Each test loads a page in its starting container, then navigates the tab: from the
// address bar (also used by the add-on's Tab History menu), from the page, through server
// redirects or the session history. The add-on either leaves the tab as it is (same tab id)
// or replaces it with a tab in another container, following the rules.
//
// The rules in tests/fixtures.js apply to every test. Each test starts with no open test
// tabs and no containers; a test that needs a container to exist creates it.

import {beforeAll, beforeEach, describe, expect, setDefaultTimeout, test} from 'bun:test';
import {
  cookiesIn,
  createContainer,
  DEFAULT_STORE,
  excludeTab,
  getTab,
  goBack,
  goForward,
  navigateFromPage,
  navigateTab,
  openTab,
  REDIRECT_PARAM,
  requestsFor,
  resetAddonState,
  runInTab,
  setRules,
  setSettings,
  sleep,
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

/** A URL on this host whose response redirects to target */
const redirectingUrl = (host, target) => `${uniqueUrl(host)}?${REDIRECT_PARAM}=${encodeURIComponent(target)}`;

/** Matches the tab with this id once its page has loaded */
const loadedIn = (tabId) => (tab) => tab.id === tabId && tab.status === 'complete';

/** Loads a URL in the tab and waits until a single tab shows it, matching predicate */
async function navigate(tab, url, predicate) {
  await navigateTab(session, tab.id, url);
  return untilSingleTab(session, url, predicate);
}

/** Loads a URL in the tab and expects the same tab to show it, still in its container */
async function navigateKept(tab, url) {
  await navigateTab(session, tab.id, url);
  await untilSingleTab(session, url, loadedIn(tab.id));
  await expectKept(session, tab.id, tab.cookieStoreId);
  return tab;
}

describe('from the address bar or the Tab History menu', () => {
  describe('tab in Perm A', () => {
    let tab;

    beforeEach(async () => {
      const permA = await createContainer(session, 'Perm A');
      tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    }, HOOK_TIMEOUT);

    test('domain of another rule: moved to that permanent container', async () => {
      await navigate(tab, uniqueUrl('perm-b.test'), inContainer('Perm B'));
    });

    test('unassigned domain: temporary container', async () => {
      await navigate(tab, uniqueUrl('free-1.test'), inTemp);
    });

    test('other page of the same domain, also with www.: stays', async () => {
      await navigateKept(tab, uniqueUrl('perm-a.test'));
      await navigateKept(tab, uniqueUrl('www.perm-a.test'));
    });

    test('domain allowed for Perm A by an override rule: stays; then unassigned: temporary', async () => {
      await navigateKept(tab, uniqueUrl('shared.test'));
      await navigate(tab, uniqueUrl('free-1.test'), inTemp);
    });

    test('#Ignore domain: stays; then a domain of another rule: that container', async () => {
      await navigateKept(tab, uniqueUrl('ignore.test'));
      await navigate(tab, uniqueUrl('perm-b.test'), inContainer('Perm B'));
    });

    test('#Default domain: default container', async () => {
      await navigate(tab, uniqueUrl('default.test'), (t) => t.cookieStoreId === DEFAULT_STORE);
    });

    test('blank page, then an unassigned domain: temporary container', async () => {
      await navigateTab(session, tab.id, 'about:blank');
      await until(async () => (await getTab(session, tab.id))?.url === 'about:blank');
      await navigate(tab, uniqueUrl('free-1.test'), inTemp);
    });

    test('excluded from isolation, domain of another rule: stays', async () => {
      await excludeTab(session, tab.id);
      await navigateKept(tab, uniqueUrl('perm-b.test'));
    });
  });

  describe('tab in a temporary container', () => {
    let tmp;
    let tab;

    beforeEach(async () => {
      tmp = await createContainer(session, 'tmp_1');
      tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    }, HOOK_TIMEOUT);

    test('other page of the same domain: stays', async () => {
      await navigateKept(tab, uniqueUrl('free-1.test'));
    });

    test('other unassigned domain: new temporary container', async () => {
      await navigate(tab, uniqueUrl('free-2.test'), inOtherTemp(tmp));
    });

    test('domain with a rule: permanent container', async () => {
      await navigate(tab, uniqueUrl('perm-a.test'), inContainer('Perm A'));
    });

    test('path of a path rule: its container; other path of that domain: temporary', async () => {
      const other = await navigate(tab, uniqueUrl('paths.test/other'), inOtherTemp(tmp));
      const work = await navigate(other, uniqueUrl('paths.test/work'), inContainer('Work'));
      await navigate(work, uniqueUrl('paths.test/other'), inTemp);
    });
  });

  describe('tab in the default container (#Default domain)', () => {
    let tab;

    beforeEach(async () => {
      tab = await openLoaded(session, uniqueUrl('default.test'));
    }, HOOK_TIMEOUT);

    test('unassigned domain: temporary container', async () => {
      await navigate(tab, uniqueUrl('free-1.test'), inTemp);
    });

    test('domain with a rule: permanent container', async () => {
      await navigate(tab, uniqueUrl('perm-a.test'), inContainer('Perm A'));
    });

    test('#Ignore domain: stays', async () => {
      await navigateKept(tab, uniqueUrl('ignore.test'));
    });
  });
});

describe('from the page (link or script)', () => {
  test('Perm A, domain of another rule: moved to that permanent container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    const url = uniqueUrl('perm-b.test');
    await navigateFromPage(session, tab.id, url);
    await untilSingleTab(session, url, inContainer('Perm B'));
  });

  test('temporary container, other unassigned domain: new temporary container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const url = uniqueUrl('free-2.test');
    await navigateFromPage(session, tab.id, url);
    await untilSingleTab(session, url, inOtherTemp(tmp));
  });
});

describe('within the page (same document)', () => {
  let permA;
  let tab;

  beforeEach(async () => {
    permA = await createContainer(session, 'Perm A');
    tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
  }, HOOK_TIMEOUT);

  test('#hash change: stays', async () => {
    await runInTab(session, tab.id, `location.hash = 'part';`);
    await until(async () => (await getTab(session, tab.id))?.url.endsWith('#part'));
    await expectKept(session, tab.id, permA);
  });

  test('history.pushState to another path: stays', async () => {
    await runInTab(session, tab.id, `history.pushState({}, '', '/pushed');`);
    await until(async () => (await getTab(session, tab.id))?.url.endsWith('/pushed'));
    await expectKept(session, tab.id, permA);
  });
});

describe('server redirect to another domain', () => {
  test('Perm A, redirect to a domain of another rule: ends in that permanent container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    const target = uniqueUrl('perm-b.test');
    await navigateTab(session, tab.id, redirectingUrl('perm-a.test', target));
    await untilSingleTab(session, target, inContainer('Perm B'));
  });

  test('Perm A, redirect target not requested from Perm A (no request, no cookie)', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    const target = uniqueUrl('perm-b.test');
    await navigateTab(session, tab.id, redirectingUrl('perm-a.test', target));
    const moved = await untilSingleTab(session, target, (t) => inContainer('Perm B')(t) && t.status === 'complete');
    await sleep(NO_CHANGE_WAIT);

    expect(await cookiesIn(session, target, permA)).toHaveLength(0);
    expect(await cookiesIn(session, target, moved.cookieStoreId)).not.toHaveLength(0);
    expect(requestsFor(session, target)).toHaveLength(1);
  });

  test('Perm A, redirect to a domain allowed for Perm A by an override rule: stays', async () => {
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    const target = uniqueUrl('shared.test');
    await navigateTab(session, tab.id, redirectingUrl('perm-a.test', target));
    await untilSingleTab(session, target, loadedIn(tab.id));
    await expectKept(session, tab.id, permA);
  });

  test('temporary container, redirect to another unassigned domain: new temporary container', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const target = uniqueUrl('free-2.test');
    await navigateTab(session, tab.id, redirectingUrl('free-1.test', target));
    await untilSingleTab(session, target, inOtherTemp(tmp));
  });

  test(
    'temporary container, unassigned domain redirecting to a domain of a rule (redirect in ' +
      'the replacement tab): ends in that permanent container',
    async () => {
      const tmp = await createContainer(session, 'tmp_1');
      const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
      const target = uniqueUrl('perm-b.test');
      await navigateTab(session, tab.id, redirectingUrl('free-2.test', target));
      await untilSingleTab(session, target, inContainer('Perm B'));
    },
  );
});

describe('back and forward', () => {
  test('temporary container, back to the previous page of the domain: stays', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const first = uniqueUrl('free-1.test');
    const tab = await openLoaded(session, first, tmp);
    await navigateKept(tab, uniqueUrl('free-1.test'));
    await goBack(session, tab.id);
    await untilSingleTab(session, first, loadedIn(tab.id));
    await expectKept(session, tab.id, tmp);
  });

  test('forward to a page of another rule, loaded there while paused: moved to its container', async () => {
    const permA = await createContainer(session, 'Perm A');
    const first = uniqueUrl('perm-a.test');
    const tab = await openLoaded(session, first, permA);
    await setSettings(session, {paused: true});
    const second = uniqueUrl('perm-b.test');
    await navigateKept(tab, second);
    await setSettings(session, {paused: false});

    await goBack(session, tab.id);
    await untilSingleTab(session, first, loadedIn(tab.id));
    await goForward(session, tab.id);
    await untilSingleTab(session, second, inContainer('Perm B'));
  });
});

describe('tab opened from another tab', () => {
  // The add-on moved the new tab to a temporary container of its own: the replacement tab
  // has no opener, so it is isolated like any tab
  test("moved tab navigated to its opener's unassigned domain: new temporary container", async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const opener = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const childUrl = uniqueUrl('free-2.test');
    await openTab(session, childUrl, {cookieStoreId: tmp, openerTabId: opener.id});
    const child = await untilSingleTab(session, childUrl, (t) => inOtherTemp(tmp)(t) && t.status === 'complete');
    await navigate(
      child,
      uniqueUrl('free-1.test'),
      (t) => inTemp(t) && ![tmp, child.cookieStoreId].includes(t.cookieStoreId),
    );
  });

  test("tab in its opener's container navigated to another unassigned domain: new temporary container", async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const opener = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const childUrl = uniqueUrl('free-1.test');
    await openTab(session, childUrl, {cookieStoreId: tmp, openerTabId: opener.id});
    const child = await untilSingleTab(session, childUrl, (t) => t.cookieStoreId === tmp && t.status === 'complete');
    await navigate(child, uniqueUrl('free-2.test'), inOtherTemp(tmp));
  });
});
