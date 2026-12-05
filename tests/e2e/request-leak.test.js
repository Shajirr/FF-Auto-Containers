// Whether a page the add-on moves to another container is also requested from the
// container it leaves, tested in real Firefox. The test server sets a cookie with every
// response and logs every request, so a request from the old container shows up as a second
// request for the URL, and as a cookie for the URL stored in the old container.

import { beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import {
  cookiesIn,
  createContainer,
  navigateTab,
  openTab,
  requestsFor,
  resetAddonState,
  setRules,
  sleep,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import {
  HOOK_TIMEOUT,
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
  await setRules(session, { rules: RULES, overrideRules: OVERRIDE_RULES });
}, HOOK_TIMEOUT);

test('control: a page that stays in its container stores its cookie there, one request', async () => {
  const tmp = await createContainer(session, 'tmp_1');
  const url = uniqueUrl('free-1.test');
  await openLoaded(session, url, tmp);

  expect(requestsFor(session, url)).toHaveLength(1);
  expect(await cookiesIn(session, url, tmp)).not.toHaveLength(0);
});

// The add-on decides the container in a blocking webRequest.onBeforeRequest listener and
// cancels the request of a tab it moves, so only the replacement tab requests the page.
describe('page moved to another container: no request from the old container', () => {
  test('navigation in a temporary container to another unassigned domain', async () => {
    const tmp = await createContainer(session, 'tmp_1');
    const tab = await openLoaded(session, uniqueUrl('free-1.test'), tmp);
    const url = uniqueUrl('free-2.test');
    await navigateTab(session, tab.id, url);
    const moved = await untilSingleTab(session, url, (t) => inOtherTemp(tmp)(t) && t.status === 'complete');
    await sleep(NO_CHANGE_WAIT);

    expect(await cookiesIn(session, url, moved.cookieStoreId)).not.toHaveLength(0);
    expect(await cookiesIn(session, url, tmp)).toHaveLength(0);
    expect(requestsFor(session, url)).toHaveLength(1);
  });

  test('new tab in a permanent container on an unassigned domain', async () => {
    const permA = await createContainer(session, 'Perm A');
    const url = uniqueUrl('free-1.test');
    await openTab(session, url, { cookieStoreId: permA });
    const moved = await untilSingleTab(session, url, (t) => inTemp(t) && t.status === 'complete');
    await sleep(NO_CHANGE_WAIT);

    expect(await cookiesIn(session, url, moved.cookieStoreId)).not.toHaveLength(0);
    expect(await cookiesIn(session, url, permA)).toHaveLength(0);
    expect(requestsFor(session, url)).toHaveLength(1);
  });
});
