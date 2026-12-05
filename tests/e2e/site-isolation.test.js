// "Treat a domain and all its subdomains as one site" option (isolateBySite), tested in
// real Firefox: with the option, navigation and new tabs between pages of one site
// (a.free-1.test, b.free-1.test, free-1.test) keep their container; other sites are still
// isolated.

import { beforeAll, beforeEach, describe, setDefaultTimeout, test } from 'bun:test';
import {
  createContainer,
  navigateTab,
  openTab,
  resetAddonState,
  setRules,
  setSettings,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import { expectKept, HOOK_TIMEOUT, inOtherTemp, openLoaded, OVERRIDE_RULES, RULES, uniqueUrl } from './fixtures.js';

setDefaultTimeout(30000);

let session;
let tmp;
let tab;

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, { rules: RULES, overrideRules: OVERRIDE_RULES });
  tmp = await createContainer(session, 'tmp_1');
  tab = await openLoaded(session, uniqueUrl('a.free-1.test'), tmp);
}, HOOK_TIMEOUT);

/** Navigates the tab and waits until a single tab shows the URL in a matching container */
async function navigate(url, predicate) {
  await navigateTab(session, tab.id, url);
  return untilSingleTab(session, url, predicate);
}

describe('option off (default)', () => {
  test('navigation to another subdomain of the site: new temporary container', async () => {
    await navigate(uniqueUrl('b.free-1.test'), inOtherTemp(tmp));
  });
});

describe('option on', () => {
  beforeEach(() => setSettings(session, { isolateBySite: true }), HOOK_TIMEOUT);

  test('navigation to another subdomain of the site: same tab, same container', async () => {
    await navigate(uniqueUrl('b.free-1.test'), (t) => t.id === tab.id && t.status === 'complete');
    await expectKept(session, tab.id, tmp);
  });

  test('navigation to the site itself: same tab, same container', async () => {
    await navigate(uniqueUrl('free-1.test'), (t) => t.id === tab.id && t.status === 'complete');
    await expectKept(session, tab.id, tmp);
  });

  test("new tab from the page to another subdomain of the site: stays in the opener's container", async () => {
    const id = await openTab(session, uniqueUrl('b.free-1.test'), { cookieStoreId: tmp, openerTabId: tab.id });
    await expectKept(session, id, tmp);
  });

  test('navigation to another site: new temporary container', async () => {
    await navigate(uniqueUrl('free-2.test'), inOtherTemp(tmp));
  });
});
