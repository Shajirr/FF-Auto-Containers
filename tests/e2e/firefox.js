// Shared helpers for tests that drive a real Firefox through Puppeteer (WebDriver BiDi).
//
// One Firefox is shared by all test files of a run (useFirefox). It runs with a fresh
// temporary profile that is deleted in closeSharedFirefox(), so tests never touch a
// permanent profile. The binary comes from FIREFOX_BIN (see .env.example).
//
// The add-on moves a tab to another container by opening a replacement tab and closing the
// original, so the tab id changes. Helpers therefore find tabs by URL, not by id.

import {afterAll} from 'bun:test';
import {existsSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve(import.meta.dir, '..', '..');

// Bun loads .env only from the working directory; the IDE runs a single test file from
// its folder, so the project's .env is loaded here too (set variables take precedence).
const ENV_FILE = path.join(ROOT, '.env');
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

export const ADDON_ID = '@auto-containers.shajirr';
export const HELPER_ID = 'ac-test-helper@tests';

// Fixed internal UUIDs, so moz-extension:// URLs of both add-ons are known in advance
const ADDON_UUID = '3b7e9c1d-0000-4000-8000-0000000ac001';
const HELPER_UUID = '3b7e9c1d-0000-4000-8000-0000000ac002';
export const OPTIONS_URL = `moz-extension://${ADDON_UUID}/options/options.html`;
export const POPUP_URL = `moz-extension://${ADDON_UUID}/popup/popup.html`;
export const HELPER_URL = `moz-extension://${HELPER_UUID}/page.html`;

export const DEFAULT_STORE = 'firefox-default';

// Set TEST_DEBUG=1 to log test infrastructure events (e.g. Firefox launches), and
// TEST_DUMPIO=1 to print Firefox output, including add-on console messages
const logDebug = (...args) => process.env.TEST_DEBUG && console.log('[tests]', ...args);

// Launching and closing Firefox take longer than bun's 5 s default hook timeout
const LAUNCH_TIMEOUT = 60000;

let sharedSession = null;

/**
 * Returns the Firefox session shared by all test files of the run, launching it on first
 * use. Pass the session to the other helpers.
 */
export function useFirefox() {
  sharedSession ??= launchFirefox({dumpio: !!process.env.TEST_DUMPIO}).catch((error) => {
    sharedSession = null;
    throw error;
  });
  return sharedSession;
}

/** Closes the shared Firefox, deletes its profile and stops the test server. */
export async function closeSharedFirefox() {
  const pending = sharedSession;
  sharedSession = null;
  const session = await pending?.catch(() => null);
  if (!session) return;
  try {
    await session.browser.close();
  } finally {
    session.server.stop(true);
    await rm(session.profileDir, {recursive: true, force: true, maxRetries: 10, retryDelay: 300});
  }
}

// tests/setup.js (preloaded via bunfig.toml) closes Firefox once after all test files.
// Without the preload (e.g. a single file run by the IDE from tests/), Firefox is closed
// after the first test file instead, which is the only one in such a run.
if (!globalThis.__acGlobalTeardown) afterAll(closeSharedFirefox, LAUNCH_TIMEOUT);

// Add-on settings that tests change, with the values resetAddonState() restores
const DEFAULT_TEST_SETTINGS = {isolateBySite: false, paused: false, isRecordingHops: false, domainHops: []};

/**
 * Brings Firefox and the add-on back to a clean state: closes all tabs except the ones open
 * after launch, removes all containers (permanent and temporary, so temporary container
 * numbering starts at tmp_1 again), clears the add-on's rules and restores the settings that
 * tests change.
 */
export async function resetAddonState(session) {
  await inHelper(
    session,
    async (keepIds) => {
      const tabs = await browser.tabs.query({});
      const closeIds = tabs.filter((tab) => !keepIds.includes(tab.id)).map((tab) => tab.id);
      await browser.tabs.remove(closeIds);
      const identities = await browser.contextualIdentities.query({});
      await Promise.all(identities.map((i) => browser.contextualIdentities.remove(i.cookieStoreId)));
    },
    session.keepTabIds,
  );
  await setSettings(session, {...DEFAULT_TEST_SETTINGS, rules: '', overrideRules: ''});
}

/**
 * Launches Firefox with a new temporary profile, with a local test server as its HTTP
 * proxy, and installs the add-on under test plus the helper add-on.
 */
async function launchFirefox({dumpio = false} = {}) {
  const executablePath = process.env.FIREFOX_BIN;
  if (!executablePath) {
    throw new Error('FIREFOX_BIN is not set: point it to a Firefox binary (see .env.example)');
  }

  const requests = [];
  const server = startServer(requests);
  const profileDir = await mkdtemp(path.join(tmpdir(), 'ac-test-profile-'));
  let browser;
  try {
    browser = await puppeteer.launch({
      browser: 'firefox',
      executablePath,
      userDataDir: profileDir,
      headless: process.env.HEADED !== '1',
      // Debugging aid: prints Firefox output, including add-on console messages
      dumpio,
      // Lets WebDriver BiDi navigate to and script moz-extension:// pages
      env: {...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1'},
      extraPrefsFirefox: {
        'privacy.userContext.enabled': true,
        // Pages may open new tabs from scripted link clicks (no popup blocker)
        'dom.disable_open_during_load': false,
        'devtools.console.stdout.content': dumpio,
        'devtools.console.stdout.chrome': dumpio,
        // All http: requests go to the test server, so test URLs need no port
        'network.proxy.type': 1,
        'network.proxy.http': '127.0.0.1',
        'network.proxy.http_port': server.port,
        'network.proxy.no_proxies_on': '',
        'extensions.webextensions.uuids': JSON.stringify({
          [ADDON_ID]: ADDON_UUID,
          [HELPER_ID]: HELPER_UUID,
        }),
      },
    });
    await browser.installExtension(ROOT);
    await browser.installExtension(path.join(ROOT, 'tests', 'e2e', 'helper-addon'));

    const helper = await openExtensionPage(browser, HELPER_URL);
    const session = {browser, profileDir, server, requests, helper, keepTabIds: []};
    // Tabs open at this point (the initial tab and the helper page) survive resetAddonState
    session.keepTabIds = await inHelper(session, async () => {
      return (await browser.tabs.query({})).map((tab) => tab.id);
    });
    logDebug(`Firefox launched with profile ${profileDir}`);
    return session;
  } catch (error) {
    await browser?.close().catch(() => {});
    server.stop(true);
    await rm(profileDir, {recursive: true, force: true});
    throw error;
  }
}

/**
 * Opens a moz-extension:// page in a new tab. Firefox performs the navigation, but
 * Puppeteer doesn't receive its load events, so page.goto() would time out. Navigation
 * starts without waiting, then the page is polled until it has loaded with its API.
 */
export async function openExtensionPage(browser, url) {
  const page = await browser.newPage();
  await loadExtensionPage(page, url);
  return page;
}

/** Loads a moz-extension:// page in an existing Puppeteer page (see openExtensionPage). */
async function loadExtensionPage(page, url) {
  page.goto(url, {timeout: 0}).catch(() => {});
  await until(() =>
    page.evaluate(
      (url) => location.href === url && document.readyState === 'complete' && typeof browser === 'object',
      url,
    ),
  );
}

/**
 * Opens the add-on's popup page for a tab, in a background tab of the same window: the
 * popup shows the active tab of its window, so the tab is activated before the popup loads.
 */
export async function openPopup(session, tabId) {
  const page = await session.browser.newPage();
  await inHelper(session, (tabId) => browser.tabs.update(tabId, {active: true}), tabId);
  await loadExtensionPage(page, POPUP_URL);
  return page;
}

/** Runs fn(...args) in the helper add-on page, where `browser` is the helper's API. */
export const inHelper = (session, fn, ...args) => session.helper.evaluate(fn, ...args);

/**
 * Runs fn(...args) in a temporary tab with the add-on's Options page, where `browser` is the
 * API of the add-on under test (its storage, messaging to its background script).
 */
export async function inAddon(session, fn, ...args) {
  const page = await openExtensionPage(session.browser, OPTIONS_URL);
  try {
    return await page.evaluate(fn, ...args);
  } finally {
    await page.close();
  }
}

/** Stores values in the add-on's storage (settings, rules), as the Options page does. */
export function setSettings(session, values) {
  return inAddon(session, (values) => browser.storage.local.set(values), values);
}

/**
 * Stores the add-on's container rules and override rules (text with one rule per line).
 * The add-on reads rules from storage on every lookup, so they apply immediately.
 */
export function setRules(session, {rules = '', overrideRules = ''}) {
  return setSettings(session, {rules, overrideRules});
}

/** Excludes a tab from domain isolation, as the add-on's context menu item does. */
export function excludeTab(session, tabId) {
  return inAddon(session, (tabId) => browser.runtime.sendMessage({action: 'excludeTab', tabId}), tabId);
}

/** Creates a container (contextual identity) and returns its cookieStoreId. */
export function createContainer(session, name) {
  return inHelper(
    session,
    async (name) => (await browser.contextualIdentities.create({name, color: 'blue', icon: 'circle'})).cookieStoreId,
    name,
  );
}

/** Same check as the add-on uses to tell temporary containers from permanent ones */
export const isTemp = (containerName) => /^tmp_\d+$/.test(containerName);

/** Pages Firefox shows in a new tab without a URL, or before a tab's first load */
export const isBlank = (url) => ['about:blank', 'about:newtab', 'about:home'].includes(url);

/** cookieStoreIds of all containers with this name (to check that no duplicate exists) */
export function containersNamed(session, name) {
  return inHelper(
    session,
    async (name) => (await browser.contextualIdentities.query({name})).map((i) => i.cookieStoreId),
    name,
  );
}

/**
 * Opens a tab the way the browser or another add-on does, and returns its id without
 * waiting for it to load (the add-on may replace it before it reports its URL).
 * Without a URL, Firefox opens its New Tab page. Options go to tabs.create(), e.g.
 * cookieStoreId (default: no container), openerTabId, index, active (default: background).
 */
export function openTab(session, url, options = {}) {
  return inHelper(session, async (url, options) => (await browser.tabs.create({url, ...options})).id, url, {
    cookieStoreId: DEFAULT_STORE,
    active: false,
    ...options,
  });
}

/** Loads a URL in an existing tab, as typing it into the address bar does. */
export function navigateTab(session, tabId, url) {
  return inHelper(session, (tabId, url) => browser.tabs.update(tabId, {url}), tabId, url);
}

/** Loads a URL in a tab from its page (location.href), as a link or a page script does. */
export function navigateFromPage(session, tabId, url) {
  return runInTab(session, tabId, `location.href = ${JSON.stringify(url)};`);
}

/** Runs code in the page of a tab, through a content script of the helper add-on. */
export function runInTab(session, tabId, code) {
  return inHelper(session, (tabId, code) => browser.tabs.executeScript(tabId, {code}), tabId, code);
}

/** Goes back one page in the session history of a tab, as the Back button does. */
export function goBack(session, tabId) {
  return inHelper(session, (tabId) => browser.tabs.goBack(tabId), tabId);
}

/** Goes forward one page in the session history of a tab, as the Forward button does. */
export function goForward(session, tabId) {
  return inHelper(session, (tabId) => browser.tabs.goForward(tabId), tabId);
}

/** Reloads a tab as F5 does, or as Ctrl+F5 does with bypassCache. */
export function reloadTab(session, tabId, {bypassCache = false} = {}) {
  return inHelper(session, (tabId, bypassCache) => browser.tabs.reload(tabId, {bypassCache}), tabId, bypassCache);
}

/** Unloads a tab from memory; it stays open and loads again when reloaded or activated. */
export function discardTab(session, tabId) {
  return inHelper(session, (tabId) => browser.tabs.discard(tabId), tabId);
}

/**
 * Restarts the add-on under test, as an update or a reload in about:debugging does: its
 * background script starts again without the state it kept about open tabs. Waits until
 * the new background script answers messages.
 */
export async function restartAddon(session) {
  const page = await openExtensionPage(session.browser, OPTIONS_URL);
  // Firefox closes the add-on's pages when it reloads, so this call may never complete
  page.evaluate(() => browser.runtime.reload()).catch(() => {});
  await until(
    async () => {
      const response = await inAddon(session, () => browser.runtime.sendMessage({action: 'sortRules'}));
      return response?.success;
    },
    {timeout: 20000},
  );
}

/** Closes a tab, then reopens it as "Reopen Closed Tab" does, and returns the reopened tab id. */
export async function closeAndRestoreTab(session, tabId) {
  const {url} = await inHelper(session, (tabId) => browser.tabs.get(tabId), tabId);
  await inHelper(session, (tabId) => browser.tabs.remove(tabId), tabId);
  // Firefox lists a closed tab in recently closed ones only after a short delay
  const sessionId = await until(() =>
    inHelper(
      session,
      async (url) => {
        const [closed] = await browser.sessions.getRecentlyClosed({maxResults: 1});
        return closed?.tab?.url === url && closed.tab.sessionId;
      },
      url,
    ),
  );
  return inHelper(session, async (sessionId) => (await browser.sessions.restore(sessionId)).tab.id, sessionId);
}

/**
 * All tabs except the ones open since launch (the initial tab and the helper page), as
 * { id, url, status, discarded, cookieStoreId, containerName, index, windowId, active }.
 * containerName is 'default' for tabs without a container.
 */
export function listTabs(session) {
  return inHelper(
    session,
    async (keepIds) => {
      const tabs = (await browser.tabs.query({})).filter((tab) => !keepIds.includes(tab.id));
      return Promise.all(
        tabs.map(async (tab) => {
          const identity = await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null);
          return {
            id: tab.id,
            url: tab.url,
            status: tab.status,
            discarded: tab.discarded,
            cookieStoreId: tab.cookieStoreId,
            containerName: identity ? identity.name : 'default',
            index: tab.index,
            windowId: tab.windowId,
            active: tab.active,
          };
        }),
      );
    },
    session.keepTabIds,
  );
}

/** The tab with this id (see listTabs), or undefined if it is closed */
export async function getTab(session, tabId) {
  return (await listTabs(session)).find((tab) => tab.id === tabId);
}

/** Open tabs with exactly this URL (see listTabs) */
export async function tabsWithUrl(session, url) {
  // Firefox reports the normalized URL (e.g. with a trailing slash after the host)
  const href = new URL(url).href;
  return (await listTabs(session)).filter((tab) => tab.url === href);
}

/**
 * Waits until exactly one tab has this URL and it satisfies predicate(tab) (e.g. it is in
 * the expected container), and returns that tab.
 */
export function untilSingleTab(session, url, predicate = () => true) {
  return until(async () => {
    const tabs = await tabsWithUrl(session, url);
    return tabs.length === 1 && predicate(tabs[0]) && tabs[0];
  });
}

/**
 * Waits until exactly one tab shows a blank page (see isBlank) and it satisfies
 * predicate(tab), and returns that tab.
 */
export function untilSingleBlankTab(session, predicate = () => true) {
  return until(async () => {
    const tabs = (await listTabs(session)).filter((tab) => isBlank(tab.url));
    return tabs.length === 1 && predicate(tabs[0]) && tabs[0];
  });
}

/** Text of the add-on's toolbar badge in this tab ('EX' for tabs excluded from isolation) */
export function badgeText(session, tabId) {
  return inAddon(session, (tabId) => browser.browserAction.getBadgeText({tabId}), tabId);
}

/**
 * Clicks an element of the page in this tab, through a content script of the helper add-on.
 * Puppeteer input can't be used: Puppeteer doesn't list tabs in containers created after
 * launch. A click on a target="_blank" link opens a tab with this tab as its opener.
 */
export function clickInTab(session, tabId, selector) {
  return inHelper(
    session,
    (tabId, code) => browser.tabs.executeScript(tabId, {code}),
    tabId,
    `document.querySelector(${JSON.stringify(selector)}).click();`,
  );
}

/** Query parameter of test URLs: the served page then contains a link to its value */
export const LINK_PARAM = 'link';
/** Query parameter of test URLs: the response then redirects (302) to its value */
export const REDIRECT_PARAM = 'redirect';

/**
 * Serves a small HTML page for any request. Firefox uses it as its HTTP proxy (see
 * launchFirefox), so tests open real http:// URLs on any *.test host without network access.
 * With ?link=<url>, the page contains <a id="link" target="_blank"> pointing to that URL.
 * With ?redirect=<url>, the response is a redirect to that URL instead of a page.
 * Every response sets a cookie (visit=<number>), and every request is added to `requests`
 * as { url, cookie }, so tests can tell from which cookie store a request came.
 */
function startServer(requests) {
  let visits = 0;
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url);
      requests.push({url: url.href, cookie: req.headers.get('cookie') ?? ''});
      const redirect = url.searchParams.get(REDIRECT_PARAM);
      if (redirect) {
        return new Response(null, {
          status: 302,
          headers: {Location: redirect, 'Set-Cookie': `visit=${++visits}; Path=/`},
        });
      }
      const link = url.searchParams.get(LINK_PARAM);
      const body = link ? `<a id="link" href="${Bun.escapeHTML(link)}" target="_blank">link</a>` : '';
      return new Response(`<!DOCTYPE html><title>${url.pathname}</title>${body}`, {
        headers: {'Content-Type': 'text/html', 'Set-Cookie': `visit=${++visits}; Path=/`},
      });
    },
  });
}

/** Requests the test server received for this URL (see startServer) */
export function requestsFor(session, url) {
  const href = new URL(url).href;
  return session.requests.filter((request) => request.url === href);
}

/** Cookies stored for this URL in a container (cookie store) */
export function cookiesIn(session, url, storeId) {
  return inHelper(session, (url, storeId) => browser.cookies.getAll({url, storeId}), url, storeId);
}

/** Waits until fn() returns a truthy value (or stops throwing), and returns it. */
export async function until(fn, {timeout = 10000, interval = 50} = {}) {
  const deadline = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw lastError || new Error(`until(): condition not met in ${timeout} ms`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Waits a fixed time: only for asserting that something does NOT happen. */
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
