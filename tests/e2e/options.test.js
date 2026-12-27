// The Options page, tested in real Firefox: the rule tester, and the domain hop tracker
// (recording hops, and adding override rules from the hop dialog).

import {afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test} from 'bun:test';
import {
  createContainer,
  inAddon,
  navigateTab,
  openExtensionPage,
  OPTIONS_URL,
  resetAddonState,
  setRules,
  setSettings,
  until,
  untilSingleTab,
  useFirefox,
} from './firefox.js';
import {HOOK_TIMEOUT, openLoaded, OVERRIDE_RULES, RULES, uniqueUrl} from './fixtures.js';

setDefaultTimeout(30000);

let session;
let page;

/** Opens the Options page and waits until it shows the stored rules */
async function openOptions() {
  page = await openExtensionPage(session.browser, OPTIONS_URL);
  await until(() => page.$eval('#containerRules', (el) => el.value !== ''));
}

const stored = (key) => inAddon(session, async (key) => (await browser.storage.local.get(key))[key], key);

beforeAll(async () => {
  session = await useFirefox();
}, HOOK_TIMEOUT);

beforeEach(async () => {
  await resetAddonState(session);
  await setRules(session, {rules: RULES, overrideRules: OVERRIDE_RULES});
}, HOOK_TIMEOUT);

afterEach(async () => {
  await page?.close();
  page = null;
});

describe('rule tester', () => {
  /** Tests a URL with the rule tester and returns the shown result */
  async function testUrl(url) {
    await page.$eval('#ruleTestUrl', (el, url) => (el.value = url), url);
    await page.click('#ruleTestButton');
    return until(() => page.$eval('#ruleTestResult', (el) => el.textContent));
  }

  beforeEach(openOptions);

  test('URL with a rule: the rule and its container', async () => {
    expect(await testUrl('http://perm-a.test/x')).toBe('Rule "perm-a.test": opens in container "Perm A"');
  });

  test('address without a scheme is read as https://', async () => {
    expect(await testUrl('perm-b.test/x')).toBe('Rule "perm-b.test": opens in container "Perm B"');
  });

  test('URL without a rule: new temporary container', async () => {
    expect(await testUrl('http://free-1.test/')).toBe('No matching rule: opens in a new temporary container');
  });

  test('reserved names: #Default and #Ignore', async () => {
    expect(await testUrl('http://default.test/')).toBe('Rule "default.test": opens without a container');
    expect(await testUrl('http://ignore.test/')).toBe(
      'Rule "ignore.test": ignored, stays in the container it opens in',
    );
  });

  test('URL with an override rule: containers it may stay in', async () => {
    expect(await testUrl('http://shared.test/')).toBe(
      'No matching rule: opens in a new temporary container\nOverride rules allow staying in: Perm A',
    );
  });

  test('unsaved edits of the rules are used', async () => {
    await page.$eval('#containerRules', (el) => (el.value = 'free-1.test, Perm C'));
    expect(await testUrl('http://free-1.test/')).toBe('Rule "free-1.test": opens in container "Perm C"');
  });

  test('not a web address: hint', async () => {
    expect(await testUrl('not a url')).toBe('Enter a web address, e.g. https://example.com/page');
  });
});

describe('domain hop tracker', () => {
  test('a hop from a tab in a permanent container is recorded with the container', async () => {
    await setSettings(session, {isRecordingHops: true});
    const permA = await createContainer(session, 'Perm A');
    const tab = await openLoaded(session, uniqueUrl('perm-a.test'), permA);
    // The override rule keeps the tab in Perm A
    const url = uniqueUrl('shared.test');
    await navigateTab(session, tab.id, url);
    await untilSingleTab(session, url, (t) => t.id === tab.id);

    const hop = await until(async () =>
      (await stored('domainHops')).find((h) => h.from === 'perm-a.test' && h.to === 'shared.test'),
    );
    expect(hop.containerName).toBe('Perm A');
  });

  test('the dialog lists hops and adds an override rule for a hop in a permanent container', async () => {
    await setSettings(session, {
      isRecordingHops: true,
      domainHops: [
        {time: '12:00:00', from: 'perm-a.test', to: 'hop.test', containerName: 'Perm A'},
        {time: '12:00:01', from: 'free-1.test', to: 'free-2.test', containerName: null},
        '[12:00:02] old.test ➔ entry.test',
      ],
    });
    await openOptions();
    // The tracker is shown as running, so the button stops it and opens the dialog
    expect(await page.$eval('#toggleTrackerBtn', (el) => el.textContent)).toBe('⏹ Stop Tracker');
    await page.click('#toggleTrackerBtn');

    const items = await until(async () => {
      const texts = await page.$$eval('#hopLogList li span', (spans) => spans.map((s) => s.textContent));
      return texts.length === 3 && texts;
    });
    expect(items).toEqual([
      '[12:00:00] perm-a.test ➔ hop.test (in Perm A)',
      '[12:00:01] free-1.test ➔ free-2.test',
      '[12:00:02] old.test ➔ entry.test',
    ]);
    expect(await page.$$eval('#hopLogList button', (buttons) => buttons.map((b) => b.textContent))).toEqual([
      'Allow hop.test in Perm A',
    ]);

    await page.click('#hopLogList button');
    await until(async () => (await stored('overrideRules')).split('\n').includes('hop.test, Perm A'));
    expect((await stored('overrideRules')).split('\n')).toContain('shared.test, Perm A');
    await until(() => page.$eval('#overrideRules', (el) => el.value.includes('hop.test, Perm A')));
  });
});

describe('styles', () => {
  test('the Firefox in-content look is applied to the page and its controls', async () => {
    await openOptions();
    const styles = await page.evaluate(() => {
      const style = (selector) => getComputedStyle(document.querySelector(selector));
      const button = style('#saveButton');
      const textarea = style('#containerRules');
      return {
        rootFontSize: style(':root').fontSize,
        buttonRadius: button.borderRadius,
        buttonMinHeight: button.minHeight,
        buttonFontWeight: button.fontWeight,
        textareaRadius: textarea.borderRadius,
        checkboxWidth: style('#randomColor').width,
      };
    });
    expect(styles).toEqual({
      rootFontSize: '15px',
      buttonRadius: '24px',
      buttonMinHeight: '32px',
      buttonFontWeight: '600',
      textareaRadius: '12px',
      checkboxWidth: '16px',
    });
  });

  // A stray </p> (e.g. after a <p> that was implicitly closed by a block element) is parsed
  // into an extra empty paragraph
  test('the markup has no stray empty paragraphs', async () => {
    await openOptions();
    expect(await page.$$eval('p:empty', (paragraphs) => paragraphs.length)).toBe(0);
  });
});
