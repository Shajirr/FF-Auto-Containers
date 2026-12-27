import {isTempContainerName} from '../shared/constants.js';
import {sortRules} from '../shared/sorting.js';
import {fetchFavicon, recordFaviconFromTab} from './favicons.js';
import {getTabHistory, setTabHistory, synchronizedUpdateHistory, clearTabHistory} from './tabHistory.js';
import {getDomain, getIsolationKey, getContainerForDomain, checkOverrideRules} from '../shared/containerRules.js';
import {createTempContainer, getTempContainers, startDeletionTimer, cancelDeletionTimer} from './tempContainers.js';

let DEBUG = false;
const debugPrefix = '[AC]';

function logDebug(...args) {
  if (DEBUG) console.log(debugPrefix, ...args);
}

// Set to track tabs being processed to avoid duplicate actions
const processingTabs = new Set();
// Set to track tabs waiting for URL updates
const pendingTabs = new Set();
// Map to store the last known URL for each tab
const tabUrls = new Map();
// Map to store the cookieStoreId for each tab (needed for cleanup after tab removal)
const tabCookieStoreIds = new Map();
// Set to track tabs created by the addon, until their page has loaded
const addonCreatedTabs = new Set();
// URLs replacement tabs were opened with (tabId -> URL), until their first page request.
// Only that request is exempt from container checks; any later one is a new navigation.
const addonTabUrls = new Map();
// Map to track the last known domain per tab for the independent domain hop tracker
const trackerTabDomains = new Map();
// Boolean to track if domain hop tracking is active
let isRecordingHops = false;
// Boolean to track if favicons should be saved for visited domains
let saveVisitedFavicons = false;
// Whether pages of the same site (e.g. login.example.com and example.com) count as one
// domain for isolation (Options setting); otherwise each hostname is its own domain
let isolateBySite = false;
// Whether container switching is paused (popup toggle): tabs are then left in the
// container they open in, while their URLs are still tracked
let paused = false;
// Array to store history menu IDs
let historyMenuIds = [];

// Isolation key of an URL: its domain, or its site when isolating by site
const isolationKey = (url) => getIsolationKey(url, isolateBySite);

// Domain isolation exclusion tracking
const excludedTabs = new Set(); // all excluded tabs (perm + temp)
const permanentExclusions = new Set(); // only tabs explicitly excluded via context menu / message (never expire)
const tabToExclusionTimer = new Map(); // tabId -> timerId (shared across inheritance chain)
const exclusionGroups = new Map(); // timerId -> Set<tabId> (all tabs sharing the same timer)

const EXCLUSION_TIMER = 30 * 60 * 1000; // in ms

// Safeguard: Track processing operations to prevent infinite loops
const MAX_PROCESSING_PER_TAB = 3;
const tabProcessingCount = new Map();

function incrementProcessingCount(tabId) {
  const count = tabProcessingCount.get(tabId) || 0;
  tabProcessingCount.set(tabId, count + 1);
  if (count >= MAX_PROCESSING_PER_TAB) {
    console.warn(`Tab ${tabId} has been processed ${count} times, possible infinite loop detected`);
    return false;
  }
  return true;
}

function resetProcessingCount(tabId) {
  tabProcessingCount.delete(tabId);
}

// Records a cross-domain navigation of a tab as { time, from, to, containerName }.
// containerName is the tab's permanent container at the time of the hop (null for the
// default and temporary containers), so the Options page can offer an override rule for it.
async function recordDomainHop(fromDomain, toDomain, tabId) {
  if (!isRecordingHops) return; // Only record when tracker is explicitly started
  if (!toDomain || fromDomain === toDomain) return; // Skip matching domains or blank URLs

  try {
    // Get existing domain hops
    const {domainHops = []} = await browser.storage.local.get('domainHops');

    const tab = await browser.tabs.get(tabId).catch(() => null);
    const container = tab?.cookieStoreId
      ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
      : null;
    const containerName = container && !isTempContainerName(container.name) ? container.name : null;

    const entry = {
      time: new Date().toLocaleTimeString([], {hour12: false}),
      from: fromDomain || '(new tab)',
      to: toDomain,
      containerName,
    };

    domainHops.push(entry); // Append chronologically
    if (domainHops.length > 50) domainHops.shift(); // Keep last 50 entries

    await browser.storage.local.set({domainHops});
    logDebug('[Domain Hop Tracker] Entry recorded:', entry);
  } catch (error) {
    console.error('[Domain Hop Tracker] Failed to write domain hop entry:', error);
  }
}

// Shows a red "off" badge on the toolbar button while container switching is paused, and
// says so in the button's tooltip. Tab-specific badges ("EX" of excluded tabs) take
// precedence in their tabs.
async function updatePausedBadge() {
  try {
    await browser.browserAction.setBadgeText({text: paused ? 'off' : ''});
    await browser.browserAction.setBadgeBackgroundColor({color: '#FF0000'}); // Red
    await browser.browserAction.setTitle({title: paused ? 'Auto Containers (Paused)' : 'Auto Containers'});
  } catch (error) {
    console.error('Error updating paused badge', error);
  }
}

// Function to update badge for excluded tabs
async function updateTabBadge(tabId) {
  try {
    const isExcluded = excludedTabs.has(tabId);
    if (!isExcluded) {
      // null removes the tab-specific badge, so the tab shows the global one (paused state)
      await browser.browserAction.setBadgeText({text: null, tabId: tabId});
      await browser.browserAction.setBadgeBackgroundColor({color: null, tabId: tabId});
      return;
    }

    const isPermanent = permanentExclusions.has(tabId);
    const badgeText = 'EX';
    const badgeColor = isPermanent ? '#ff6b35' : '#ffd700'; // orange = permanent, gold = temporary

    await browser.browserAction.setBadgeText({text: badgeText, tabId: tabId});
    await browser.browserAction.setBadgeBackgroundColor({color: badgeColor, tabId: tabId});
  } catch (error) {
    console.error('Error updating badge for tab', tabId, error);
  }
}

// Handler for temporary exclusion timer expiration (shared across inheritance chain)
function handleTempExpiration(timerId) {
  const group = exclusionGroups.get(timerId);
  if (!group) return;

  logDebug(`Temporary exclusion timer ${timerId} expired for group of ${group.size} tabs`);

  for (const tabId of [...group]) {
    // copy to safely modify while iterating
    excludedTabs.delete(tabId);
    tabToExclusionTimer.delete(tabId);
    updateTabBadge(tabId).catch((e) => console.error('Badge update on expire failed:', e));
  }
  exclusionGroups.delete(timerId);
}

// Helper function to clean up temporary exclusion timers
function clearTabExclusionTimer(tabId) {
  if (tabToExclusionTimer.has(tabId)) {
    const timerId = tabToExclusionTimer.get(tabId);
    const group = exclusionGroups.get(timerId);
    if (group) {
      group.delete(tabId);
      if (group.size === 0) {
        clearTimeout(timerId);
        exclusionGroups.delete(timerId);
        logDebug(`Cleared empty temp exclusion timer ${timerId}`);
      }
    }
    tabToExclusionTimer.delete(tabId);
  }
}

// Whether replaceTab() replaced the tab: it returns the original tab when it doesn't
const wasReplaced = (tab, result) => Boolean(result) && result.id !== tab.id;

// Replace a tab with a new one in a temporary or permanent container
// targetCookieStoreId: optional pre-resolved container ID; skips getContainerForDomain if provided
async function replaceTab(tab, newUrl = null, targetCookieStoreId = null) {
  const originalTabId = tab.id;

  // Resolve the target URL first so it can be validated
  const targetUrl = newUrl || (tab.url && !['about:blank', 'about:newtab'].includes(tab.url) ? tab.url : null);

  // Comprehensive Privileged/Invalid URL check.
  // Check targetUrl here because that is what browser.tabs.create will eventually use.
  if (
    !targetUrl ||
    targetUrl.startsWith('about:') ||
    targetUrl.startsWith('chrome:') ||
    targetUrl.startsWith('resource:')
  ) {
    logDebug(`Skipping replaceTab for blank or privileged URL: ${targetUrl || 'No URL'}`);
    // Clean up the lock on early return
    processingTabs.delete(originalTabId);
    return tab;
  }

  // Grab existing history before deleting the tab
  const existingHistory = await getTabHistory(originalTabId);

  const originalIndex = tab.index;
  const windowId = tab.windowId;

  // Logging setup (for debugging)
  const container = tab.cookieStoreId
    ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
    : null;
  const containerName = container ? container.name : tab.cookieStoreId === 'firefox-default' ? 'Default' : 'unknown';
  const isTempContainer = container && isTempContainerName(container.name);
  logDebug(
    `replaceTab: Tab ${originalTabId}, URL: ${targetUrl}, container: ${containerName} (${tab.cookieStoreId}), isTemp: ${isTempContainer}`,
  );

  // Resolve the CookieStoreId
  let cookieStoreId = targetCookieStoreId;

  if (!cookieStoreId) {
    const domain = getDomain(targetUrl);
    if (domain) {
      cookieStoreId = await getContainerForDomain(targetUrl);
    }
  }

  if (!cookieStoreId) {
    logDebug(`No rule found for ${targetUrl}. Creating temporary isolation container.`);
    const tempContainer = await createTempContainer();
    cookieStoreId = tempContainer.cookieStoreId;
  }

  try {
    const newTab = await browser.tabs.create({
      url: targetUrl,
      cookieStoreId: cookieStoreId,
      index: originalIndex,
      windowId: windowId,
      active: tab.active,
    });
    addonCreatedTabs.add(newTab.id);
    addonTabUrls.set(newTab.id, targetUrl);

    // Transfer history to the new tab
    if (existingHistory.length > 0) {
      logDebug(`Transferring history to new tab: ${newTab.id}`);
      await setTabHistory(newTab.id, existingHistory);
    }

    logDebug(`Created new tab at index: ${originalIndex}, new tab id: ${newTab.id}, container: ${cookieStoreId}`);

    // Remove original tab
    try {
      await browser.tabs.get(originalTabId);
      await browser.tabs.remove(originalTabId);
      logDebug(`Removed original tab: ${originalTabId}`);
    } catch (error) {
      console.warn(`Original tab ${originalTabId} no longer exists, skipping removal`);
    }

    if (targetUrl) {
      tabUrls.set(newTab.id, targetUrl);
    }
    return newTab;
  } catch (error) {
    console.error(`Error in replaceTab for tab ${originalTabId}:`, error);
    throw error;
  } finally {
    // Ensure the lock is always released
    processingTabs.delete(originalTabId);
  }
}

// Centralized inheritance logic (temporary, shared timer across chain)
async function inheritExclusion(newTabId, sourceTabId) {
  if (excludedTabs.has(newTabId)) {
    return; // already excluded (prevent duplicate processing)
  }

  const isSourcePermanent = permanentExclusions.has(sourceTabId);
  excludedTabs.add(newTabId);

  if (isSourcePermanent) {
    // Start a new timer for this inheritance chain
    const timerId = setTimeout(() => {
      handleTempExpiration(timerId);
    }, EXCLUSION_TIMER);

    exclusionGroups.set(timerId, new Set([newTabId]));
    tabToExclusionTimer.set(newTabId, timerId);

    logDebug(
      `Created new temp exclusion chain for tab ${newTabId} (inherited from permanent tab ${sourceTabId}), timerId=${timerId}`,
    );
  } else {
    // Inherit the same timer from the source temporary tab
    const sourceTimerId = tabToExclusionTimer.get(sourceTabId);
    if (sourceTimerId !== undefined && exclusionGroups.has(sourceTimerId)) {
      exclusionGroups.get(sourceTimerId).add(newTabId);
      tabToExclusionTimer.set(newTabId, sourceTimerId);
      logDebug(`Tab ${newTabId} joined existing temp exclusion group (timer ${sourceTimerId}) from tab ${sourceTabId}`);
    } else {
      // Fallback (should never happen) - treat as new temporary chain
      const timerId = setTimeout(() => {
        handleTempExpiration(timerId);
      }, EXCLUSION_TIMER);
      exclusionGroups.set(timerId, new Set([newTabId]));
      tabToExclusionTimer.set(newTabId, timerId);
      logDebug(`Warning: source tab ${sourceTabId} had no timer - created new temp chain for tab ${newTabId}`);
    }
  }

  await updateTabBadge(newTabId);
}

// Listen for storage changes
browser.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === 'local') {
    if (changes.debugMode !== undefined) {
      DEBUG = changes.debugMode.newValue ?? false;
      logDebug('Debug mode changed to:', DEBUG);
    }
    if (changes.isRecordingHops) {
      isRecordingHops = changes.isRecordingHops.newValue ?? false;
      logDebug('Hop tracking changed to:', isRecordingHops);
    }
    if (changes.saveVisitedFavicons) {
      saveVisitedFavicons = changes.saveVisitedFavicons.newValue ?? false;
      logDebug('Save visited favicons changed to:', saveVisitedFavicons);
    }
    if (changes.isolateBySite) {
      isolateBySite = changes.isolateBySite.newValue ?? false;
      logDebug('Isolate by site changed to:', isolateBySite);
    }
    if (changes.paused) {
      paused = changes.paused.newValue ?? false;
      logDebug('Paused changed to:', paused);
      updatePausedBadge();
    }
  }
});

// Track active tab to filter user-initiated actions
browser.tabs.onActivated.addListener(async (activeInfo) => {
  const tab = await browser.tabs.get(activeInfo.tabId).catch(() => null);
  if (tab) {
    const container = tab.cookieStoreId
      ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
      : null;
    const containerName = container ? container.name : 'default';
    logDebug(
      `Active tab updated: ${activeInfo.tabId}, URL: ${tab.url}, container: ${containerName} (${tab.cookieStoreId || 'firefox-default'})`,
    );

    // Update badge for the activated tab
    await updateTabBadge(activeInfo.tabId);
  } else {
    logDebug(`Active tab updated: ${activeInfo.tabId}, tab info unavailable`);
  }
});

// Handle new tab creation
browser.tabs.onCreated.addListener(async (tab) => {
  // A new tab waits in pendingTabs for its first URL (handleNewTab). It is registered
  // before the first await: the tab's first page request (webRequest.onBeforeRequest) can
  // arrive while this listener still runs, and handling it removes the tab from pendingTabs.
  if (!processingTabs.has(tab.id) && !addonCreatedTabs.has(tab.id)) {
    pendingTabs.add(tab.id);
  }

  // Track cookieStoreId so it's available after the tab is removed
  if (tab.cookieStoreId) {
    tabCookieStoreIds.set(tab.id, tab.cookieStoreId);
  }

  // If the opener tab is excluded from domain isolation, inherit that exclusion.
  // This preserves container context across multi-domain flows (e.g. payment redirects)
  // where the next stage opens in a new tab and must stay in the same container.
  // Inheritance is temporary and shares timer with the source chain.
  if (tab.openerTabId && excludedTabs.has(tab.openerTabId)) {
    await inheritExclusion(tab.id, tab.openerTabId);
    logDebug(`Tab ${tab.id} inherited domain isolation exclusion from opener tab ${tab.openerTabId}`);
    // Don't return - handleNewTab will skip processing this tab due to the exclusion,
    // and Firefox naturally keeps the new tab in the opener's container
  }

  if (paused) {
    logDebug(`Paused: leaving new tab ${tab.id} in its container`);
    pendingTabs.delete(tab.id);
    return;
  }

  const container = tab.cookieStoreId
    ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
    : null;
  const containerName = container ? container.name : 'unknown';
  const isTempContainer = container && isTempContainerName(container.name);
  logDebug(
    `Tab created: ${tab.id}, URL: ${tab.url}, openerTabId: ${tab.openerTabId}, container: ${containerName} (${tab.cookieStoreId}), isTemp: ${isTempContainer}`,
  );

  if (processingTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} already being processed, skipping`);
    return;
  }

  // Skip addon-created tabs to prevent infinite loops. Such a tab is in pendingTabs when
  // this event arrived before tabs.create() resolved in the add-on.
  if (addonCreatedTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} was created by addon, skipping processing`);
    pendingTabs.delete(tab.id);
    return;
  }

  // The tab's first page request was already handled while this listener waited
  if (!pendingTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} was already handled by its first request`);
    return;
  }

  // Handle blank tabs - prevent domain contamination while preserving tab restoration
  if ((tab.url === 'about:blank' || tab.url === 'about:newtab') && !tab.openerTabId) {
    const isDefaultContainer = !tab.cookieStoreId || tab.cookieStoreId === 'firefox-default';

    // Special case: Don't interfere with tab restoration (reopen closed tab)
    // Restored tabs often start as blank but will get their URL shortly after
    // Detect this by checking if the tab has a title that doesn't match about:blank
    const hasNonBlankTitle = tab.title && tab.title !== 'New Tab' && tab.title !== '';

    if (hasNonBlankTitle) {
      // Stays in pendingTabs: handled when its URL is known
      logDebug(`Blank tab ${tab.id} appears to be a restored tab (title: "${tab.title}"), deferring to URL update`);
      return;
    }

    // Check if this blank tab inherited a container that could cause contamination
    // Move to new temp container if:
    // 1. It's in a permanent container (domain-specific container) - but not if it's being restored
    // 2. It's in a temp container that already has other tabs with domains
    if (!isDefaultContainer) {
      let shouldMoveToNewContainer = false;
      let reason = '';

      if (!isTempContainer) {
        // Blank tab in permanent container - move to prevent contamination
        shouldMoveToNewContainer = true;
        reason = `inherited permanent container ${tab.cookieStoreId}`;
      } else {
        // Blank tab in temp container - check if container has other tabs with domains
        const containerTabs = await browser.tabs.query({cookieStoreId: tab.cookieStoreId});
        const tabsWithDomains = containerTabs.filter(
          (t) => t.id !== tab.id && t.url && t.url !== 'about:blank' && t.url !== 'about:newtab' && getDomain(t.url),
        );

        if (tabsWithDomains.length > 0) {
          shouldMoveToNewContainer = true;
          reason = `temp container ${tab.cookieStoreId} already has ${tabsWithDomains.length} tabs with domains`;
        }
      }

      // A page request that started meanwhile has handled the tab
      if (shouldMoveToNewContainer && !pendingTabs.has(tab.id)) return;

      if (shouldMoveToNewContainer) {
        pendingTabs.delete(tab.id);
        logDebug(`Blank tab ${tab.id} needs new container: ${reason}`);
        if (!incrementProcessingCount(tab.id)) {
          console.error(`Skipping processing of tab ${tab.id} due to infinite loop protection`);
          return;
        }
        processingTabs.add(tab.id);
        try {
          const tempContainer = await createTempContainer();
          const newTab = await browser.tabs.create({
            url: tab.url,
            cookieStoreId: tempContainer.cookieStoreId,
            index: tab.index,
            windowId: tab.windowId,
            active: tab.active,
          });
          addonCreatedTabs.add(newTab.id);
          logDebug(`Created new blank tab ${newTab.id} in fresh temp container: ${tempContainer.cookieStoreId}`);
          await browser.tabs.remove(tab.id);
          logDebug(`Removed original blank tab: ${tab.id}`);
          resetProcessingCount(tab.id);
        } catch (error) {
          console.error(`Error replacing blank tab ${tab.id}:`, error);
        } finally {
          processingTabs.delete(tab.id);
        }
        return;
      }
    }

    // Blank tab is safe - in default container or in empty/fresh temp container.
    // Its later navigations are handled as navigations, not as a new tab.
    logDebug(
      `Blank tab ${tab.id} is safe in ${isDefaultContainer ? 'default' : 'clean temp'} container, leaving as-is`,
    );
    pendingTabs.delete(tab.id);
  }

  // All other tabs stay in pendingTabs until their URL is available
});

// Handle tab updates
browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  // Keep cookieStoreId in sync in case tab was replaced into a new container
  if (tab.cookieStoreId) {
    tabCookieStoreIds.set(tabId, tab.cookieStoreId);
  }

  // Record favicons for visited domains if enabled
  if (saveVisitedFavicons && changeInfo.favIconUrl && (tab.url || changeInfo.url)) {
    recordFaviconFromTab(tab.url || changeInfo.url, changeInfo.favIconUrl).catch(() => {});
  }

  const filteredChangeInfo = {...changeInfo};
  delete filteredChangeInfo.favIconUrl;
  logDebug(
    `onUpdated triggered - tabId: ${tabId}, index: ${tab.index}, url: ${tab.url}, changeInfo:`,
    filteredChangeInfo,
  );

  // Update badge when page loading completes or URL changes
  if ((changeInfo.status === 'complete' || changeInfo.url) && excludedTabs.has(tabId)) {
    await updateTabBadge(tabId);
  }

  // Fallback container replacement when onBeforeNavigate did not trigger
  // (covers cases where navigation happens after temp exclusion timer expires)
  if (
    changeInfo.url &&
    !processingTabs.has(tabId) &&
    !addonCreatedTabs.has(tabId) &&
    !excludedTabs.has(tabId) &&
    !pendingTabs.has(tabId)
  ) {
    logDebug(`onUpdated URL change fallback for tab ${tabId} - checking container`);
    await handleContainerChangeOnNavigation(tabId, changeInfo.url);
  }

  // Trigger history update when a title change is detected
  if (changeInfo.title) {
    logDebug(`[History] Title updated for tab ${tabId}: ${changeInfo.title}`);
    await synchronizedUpdateHistory(tabId, tab.url);
  }

  // Clean up addonCreatedTabs when navigation is complete, also while the tab is processed:
  // otherwise later navigations in the tab would not be checked
  if (changeInfo.status === 'complete' && addonCreatedTabs.has(tabId)) {
    logDebug(`Removing tab ${tabId} from addonCreatedTabs after navigation complete`);
    addonCreatedTabs.delete(tabId);
    addonTabUrls.delete(tabId);
  }

  if (processingTabs.has(tabId)) {
    logDebug(`Tab ${tabId} already being processed, skipping`);
    return;
  }
  // Store initial URL when loading starts
  if (
    changeInfo.status === 'loading' &&
    tab.url !== 'about:blank' &&
    tab.url !== 'about:newtab' &&
    !tabUrls.get(tabId)
  ) {
    tabUrls.set(tabId, tab.url);
    logDebug(`Stored initial URL for tab ${tabId}: ${tab.url}`);
  }
  // Handle pending tabs with new URLs
  if (pendingTabs.has(tabId) && changeInfo.url && tab.url !== 'about:blank' && tab.url !== 'about:newtab') {
    logDebug(`URL now available for tab: ${tabId}`);
    pendingTabs.delete(tabId);
    await handleNewTab(tab);
    return;
  }
  // Handle blank tabs that remain blank after loading
  if (
    pendingTabs.has(tabId) &&
    changeInfo.status === 'complete' &&
    (tab.url === 'about:blank' || tab.url === 'about:newtab') &&
    !addonCreatedTabs.has(tabId)
  ) {
    logDebug(`Pending blank tab ${tabId} completed loading, leaving as-is`);
    pendingTabs.delete(tabId);
  }
});

browser.webNavigation.onCompleted.addListener(async (details) => {
  if (details.frameId === 0) {
    await synchronizedUpdateHistory(details.tabId, details.url);
  }
});

browser.webNavigation.onHistoryStateUpdated.addListener(async (details) => {
  if (details.frameId === 0) {
    await synchronizedUpdateHistory(details.tabId, details.url);
  }
});

// Handles cross-domain transition recording and domain isolation on navigation events
browser.webNavigation.onBeforeNavigate.addListener(
  async (details) => {
    if (details.frameId !== 0) return; // Only handle main frame navigations, ignore embedded iframes

    const tabId = details.tabId;

    // Domain hop recording logic
    if (isRecordingHops) {
      try {
        const newDomain = getDomain(details.url);
        if (newDomain) {
          let oldDomain = trackerTabDomains.get(tabId);
          // If this tab isn't in the tracking map yet, deduce the old domain
          if (!oldDomain) {
            const tab = await browser.tabs.get(tabId).catch(() => null);
            if (tab) {
              oldDomain = getDomain(tab.url);

              // If the tab is still entirely blank (a brand-new tab), check its opener
              if (!oldDomain && tab.openerTabId) {
                const openerTab = await browser.tabs.get(tab.openerTabId).catch(() => null);
                if (openerTab) {
                  oldDomain = getDomain(openerTab.url);
                }
              }
            }
          }

          // Record the hop if there's a valid transition
          if (oldDomain && oldDomain !== newDomain) {
            await recordDomainHop(oldDomain, newDomain, tabId);
          }

          // Update the state for this tab so chained redirects are tracked accurately
          trackerTabDomains.set(tabId, newDomain);
        }
      } catch (error) {
        console.error('[Domain Hop Tracker] Error in the listener:', error);
      }
    }

    // The container of the page is decided by its request (webRequest.onBeforeRequest below)
    if (excludedTabs.has(tabId)) {
      // Update badge to ensure it shows after navigation
      await updateTabBadge(tabId);
    }
  },
  {url: [{schemes: ['http', 'https']}]},
);

// Page requests (main frame) whose container was already decided. A redirect keeps the id
// of the request it continues, so only the first request of a navigation is checked.
const checkedRequests = new Set();
/** @type {browser.webRequest.RequestFilter} */
const PAGE_REQUESTS = {urls: ['http://*/*', 'https://*/*'], types: ['main_frame']};

// Decides the container of a page before its request is sent. When the tab has to move to
// another container, the request is cancelled and the page opens in a replacement tab, so
// neither the request nor the cookies of its response reach the container the tab leaves.
browser.webRequest.onBeforeRequest.addListener(
  async (details) => {
    const {tabId, url, requestId} = details;
    if (tabId < 0 || checkedRequests.has(requestId)) return {};
    checkedRequests.add(requestId);

    try {
      if (paused) return {};

      if (addonCreatedTabs.has(tabId)) {
        const createdUrl = addonTabUrls.get(tabId);
        addonTabUrls.delete(tabId);
        if (createdUrl && sameRequestUrl(createdUrl, url)) return {}; // the add-on's own load
        // Another page is requested before the add-on's page has loaded (e.g. a URL entered
        // while that page is still loading): checked like any navigation
        logDebug(`Tab ${tabId} navigated to ${url} before its replacement page loaded`);
        addonCreatedTabs.delete(tabId);
      }

      if (excludedTabs.has(tabId)) {
        logDebug(`Tab ${tabId} is excluded from domain isolation, skipping navigation handling`);
        pendingTabs.delete(tabId);
        tabUrls.set(tabId, url); // Still update stored URL for tracking
        return {};
      }

      let replaced;
      if (pendingTabs.has(tabId)) {
        // First page of a new tab (tab.url may still be about:blank at this point)
        pendingTabs.delete(tabId);
        const tab = await browser.tabs.get(tabId).catch(() => null);
        replaced = tab ? await handleNewTab({...tab, url}) : false;
      } else {
        replaced = await handleContainerChangeOnNavigation(tabId, url);
      }

      if (replaced) logDebug(`Cancelled request for ${url} in tab ${tabId}: page opened in a replacement tab`);
      return replaced ? {cancel: true} : {};
    } catch (error) {
      console.error(`Error deciding the container for a request in tab ${tabId}:`, error);
      return {};
    }
  },
  PAGE_REQUESTS,
  ['blocking'],
);

// Whether two URLs request the same page: requests carry no fragment (#...)
function sameRequestUrl(a, b) {
  try {
    const [urlA, urlB] = [new URL(a), new URL(b)];
    urlA.hash = urlB.hash = '';
    return urlA.href === urlB.href;
  } catch (e) {
    return a === b;
  }
}

const forgetRequest = (details) => checkedRequests.delete(details.requestId);
browser.webRequest.onCompleted.addListener(forgetRequest, PAGE_REQUESTS);
browser.webRequest.onErrorOccurred.addListener(forgetRequest, PAGE_REQUESTS);

// Handle tab removal to clean up
browser.tabs.onRemoved.addListener(async (tabId) => {
  tabUrls.delete(tabId);
  pendingTabs.delete(tabId);
  addonCreatedTabs.delete(tabId);
  addonTabUrls.delete(tabId);
  tabProcessingCount.delete(tabId);
  trackerTabDomains.delete(tabId);
  clearTabHistory(tabId);

  // // Clean up exclusion tracking for both permanent and temporary exclusions
  const wasPermanent = permanentExclusions.has(tabId);
  excludedTabs.delete(tabId);
  permanentExclusions.delete(tabId);
  clearTabExclusionTimer(tabId);

  // Use the tracked cookieStoreId - browser.tabs.get() on a removed tab always returns null
  const cookieStoreId = tabCookieStoreIds.get(tabId);
  tabCookieStoreIds.delete(tabId);

  if (cookieStoreId) {
    const container = await browser.contextualIdentities.get(cookieStoreId).catch(() => null);
    if (container && isTempContainerName(container.name)) {
      const tabs = await browser.tabs.query({cookieStoreId});
      if (tabs.length === 0) {
        startDeletionTimer(cookieStoreId);
      }
    }
  }

  logDebug(`Tab ${tabId} removed${wasPermanent ? ' (was permanent exclusion)' : ''}`);
});

// Centralized function that decides whether to replace the tab when domain changes.
// Called before the page request is sent (webRequest.onBeforeRequest) and as fallback
// from onUpdated for navigations without a request (e.g. pages restored from the
// back-forward cache). Returns whether the tab was replaced.
async function handleContainerChangeOnNavigation(tabId, newUrl) {
  // Skip empty URLs
  if (!newUrl) return;

  // Skip all internal Firefox pages (about:, chrome:, resource:)
  // These cannot be moved between containers anyway.
  if (newUrl.startsWith('about:') || newUrl.startsWith('chrome:') || newUrl.startsWith('resource:')) {
    logDebug(`Ignoring privileged URL: ${newUrl}`);
    return;
  }

  if (paused) {
    tabUrls.set(tabId, newUrl); // Keep tracking, so navigation after resuming compares correctly
    return;
  }

  logDebug(`handleContainerChangeOnNavigation - tabId: ${tabId}, newUrl: ${newUrl}`);

  const tab = await browser.tabs.get(tabId).catch(() => null);
  if (!tab) return;

  // Check for inherited exclusion status before locking.
  // For cases where onBeforeNavigate beats onCreated to the tab.
  // Only inherit if the tab is new to extension (!tabUrls.has) to prevent re-inheriting status after it was removed.
  if (!tabUrls.has(tabId) && tab.openerTabId && excludedTabs.has(tab.openerTabId)) {
    await inheritExclusion(tab.id, tab.openerTabId);
    logDebug(`Tab ${tab.id} inherited domain isolation exclusion from opener tab ${tab.openerTabId}`);
    // Set the URL so the next navigation knows this tab is established
    tabUrls.set(tabId, newUrl);
    return; // this tab is excluded, do not change its container
  }

  // Standard processing locks
  if (addonCreatedTabs.has(tabId) || pendingTabs.has(tabId) || processingTabs.has(tabId)) {
    logDebug(`Skipping tab ${tabId} as it's addon-created, pending, or already processing`);
    return;
  }

  // Lock this tab immediately to prevent concurrent onUpdated fallbacks
  processingTabs.add(tabId);

  try {
    // "Domains" below are isolation keys: hostnames, or sites when isolating by site
    const newDomain = isolationKey(newUrl);
    if (!newDomain) return;

    // Synchronously get currentUrl from the map before the next 'await' (getContainerForDomain) to prevent race conditions.
    // This stops concurrent onUpdated events from overwriting tabUrls before its read.
    let currentUrl = tabUrls.get(tabId);

    // If no stored URL exists, it's an untracked (blank/new) tab.
    // Prevent Firefox's preemptive tab.url update from tricking the comparison.
    if (!currentUrl) {
      currentUrl = tab.url === newUrl ? '' : tab.url;
    }

    const currentDomain = isolationKey(currentUrl);
    logDebug(`Domain comparison - Current: ${currentDomain} (from ${currentUrl}), New: ${newDomain} (from ${newUrl})`);

    const currentContainer = tab.cookieStoreId
      ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
      : null;
    const isTempContainer = currentContainer && isTempContainerName(currentContainer.name);

    // If the tab is currently isolated, check if the override list permits this container hop
    let isOverrideAllowed = false;
    if (currentContainer && currentContainer.name !== 'firefox-default') {
      isOverrideAllowed = await checkOverrideRules(newUrl, currentContainer.name);
    }

    let targetContainerId;
    if (isOverrideAllowed) {
      logDebug(`Override rule active for ${newUrl}, forcing target to current container ${currentContainer.name}`);
      targetContainerId = tab.cookieStoreId;
    } else {
      // Check if the tab is in the default container or needs a different container
      targetContainerId = await getContainerForDomain(newUrl);
    }

    // Handle special reserved container names
    if (targetContainerId === '#Ignore') {
      logDebug(`Rule #Ignore matched for ${newUrl}, skipping container assignment.`);
      tabUrls.set(tabId, newUrl); // Still track URL but don't move tab
      return;
    }

    // Check opener for same-domain navigation.
    // Skip if a permanent container rule exists and the opener isn't in it — the rule takes precedence.
    if (tab.openerTabId) {
      const openerTab = await browser.tabs.get(tab.openerTabId).catch(() => null);
      if (openerTab) {
        const openerDomain = isolationKey(openerTab.url);
        const openerContainerId = openerTab.cookieStoreId;
        const openerConflictsWithRule = targetContainerId && openerContainerId !== targetContainerId;
        if (
          newDomain === openerDomain &&
          openerContainerId &&
          openerContainerId !== 'firefox-default' &&
          !openerConflictsWithRule
        ) {
          if (tab.cookieStoreId !== openerContainerId) {
            logDebug(
              `Replacing tab ${tabId} with opener's container for same domain ${newDomain}: ${openerContainerId}`,
            );
            // Return early: don't update tabUrls for a dead tab
            return wasReplaced(tab, await replaceTab(tab, newUrl, openerContainerId));
          } else {
            logDebug(`Tab ${tabId} already in correct opener container for domain ${newDomain}: ${tab.cookieStoreId}`);
            if (isTempContainer) {
              cancelDeletionTimer(tab.cookieStoreId); // Cancel existing timer
              startDeletionTimer(tab.cookieStoreId); // Start new timer
            }
          }
          tabUrls.set(tabId, newUrl); // Update stored URL
          return;
        }
      }
    }

    // Determine if the tab needs to be replaced
    let shouldReplace = false;
    let reason = '';

    const isCurrentlyDefault = tab.cookieStoreId === 'firefox-default';
    const isTargetDefault = !targetContainerId || targetContainerId === 'firefox-default';

    // If the tab is already in the container specified by the rules (or default),
    // don't replace it, even if currentDomain is unknown (session restore).
    if (targetContainerId && tab.cookieStoreId === targetContainerId) {
      logDebug(`Tab ${tabId} already satisfies rule for ${newDomain} (${targetContainerId}). Skipping.`);
      tabUrls.set(tabId, newUrl);
      return;
    }

    if (isCurrentlyDefault) {
      // Tab is currently in the Default Container
      if (targetContainerId && !isTargetDefault) {
        // Case 1: Tab is in default container but needs a specific container
        shouldReplace = true;
        reason = `moving from default container to specific container: ${targetContainerId}`;
      } else if (!targetContainerId && newDomain) {
        // Case 2: No rule found, and navigating to a valid domain -> isolate in a new temporary container
        shouldReplace = true;
        reason = `moving from default container to temp container (no rule matched)`;
      }
      // If isTargetDefault is true, do nothing (stay in default)
    } else {
      // Tab is currently in a Container (Temporary or Permanent)
      // Case 3: Domain changed and containers should be different
      if (newDomain !== currentDomain) {
        // Previous domain unknown (no stored URL, e.g. a blank tab or a restored tab):
        // only replace if a rule conflicts with the current container, or the tab is
        // in a permanent container without a rule for the domain
        if (!currentDomain) {
          if (targetContainerId && tab.cookieStoreId !== targetContainerId) {
            shouldReplace = true;
            reason = `session restore mismatch: tab is in ${tab.cookieStoreId} but rule requires ${targetContainerId}`;
          } else if (!targetContainerId && !isTempContainer) {
            shouldReplace = true;
            reason = `session restore in permanent container ${tab.cookieStoreId} with no rule: isolating in temp container`;
          } else {
            logDebug(`Session restore for ${newDomain}: keeping current container ${tab.cookieStoreId}`);
          }
        } else {
          // Normal domain change navigation
          // Resolve current domain's container for comparison
          const currentTargetContainerId = await getContainerForDomain(currentUrl);
          // Only replace if the target containers are actually different
          if (targetContainerId !== currentTargetContainerId) {
            shouldReplace = true;
            reason = `domain change requiring different container: ${currentTargetContainerId} -> ${targetContainerId}`;
          } else if (!targetContainerId && !currentTargetContainerId) {
            // Both domains are "unassigned", but they are different -> new temp container
            shouldReplace = true;
            reason = `domain change requiring new temp container isolation`;
          }
        }
      } else if (targetContainerId && tab.cookieStoreId !== targetContainerId) {
        // Case 4: Same domain navigation, but tab is in the wrong container per rules
        // (e.g. user manually moved tab or rule was updated)
        shouldReplace = true;
        reason = `same domain but wrong container: ${tab.cookieStoreId} -> ${targetContainerId}`;
      } else if (!targetContainerId && !isTempContainer) {
        // Case 5: Same domain navigation, but unassigned domain is in a permanent container
        shouldReplace = true;
        reason = `domain ${newDomain} has no rule but is in permanent container ${tab.cookieStoreId}: isolating in temp container`;
      }
    }

    if (shouldReplace) {
      logDebug(`Replacing tab ${tabId} for domain ${newDomain} (was ${currentDomain}): ${reason}`);
      // Return early so dead tab isn't put back into tabUrls
      return wasReplaced(tab, await replaceTab(tab, newUrl, targetContainerId));
    } else {
      logDebug(
        `Tab ${tabId} staying in current container for navigation from ${currentDomain} to ${newDomain}: ${tab.cookieStoreId}`,
      );
      if (isTempContainer) {
        cancelDeletionTimer(tab.cookieStoreId); // Cancel existing timer
        startDeletionTimer(tab.cookieStoreId); // Start new timer
      }
    }
    tabUrls.set(tabId, newUrl); // Only hit this if the tab wasn't replaced
  } finally {
    processingTabs.delete(tabId); // Always release the lock no matter what happens
  }
}

// Handle new tabs with available URL. Returns whether the tab was replaced.
async function handleNewTab(tab) {
  if (paused) return;

  // Skip if tab is excluded from domain isolation
  if (excludedTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} is excluded from domain isolation, skipping handleNewTab processing`);
    return;
  }

  if (!tab.url || tab.url.startsWith('about:')) {
    // Skip pages like about:blank, about:newtab, about:addons, etc.
    logDebug(`Skipping internal or blank page: ${tab.url || 'No URL'}, id: ${tab.id}`);
    return;
  }

  // Skip extension pages
  if (tab.url.startsWith('moz-extension://')) {
    logDebug(`Tab ${tab.id} is extension page, skipping container processing: ${tab.url}`);
    return;
  }

  if (processingTabs.has(tab.id)) {
    logDebug(`Tab ${tab.id} already being processed, skipping`);
    return;
  }

  processingTabs.add(tab.id);
  try {
    const newDomain = isolationKey(tab.url);
    const currentContainer = tab.cookieStoreId
      ? await browser.contextualIdentities.get(tab.cookieStoreId).catch(() => null)
      : null;
    const isTempContainer = currentContainer && isTempContainerName(currentContainer.name);
    // Fetch opener tab once here so it's available for both the same-domain check below
    // and the final fallback condition, avoiding a redundant browser.tabs.get() call
    const openerTab = tab.openerTabId ? await browser.tabs.get(tab.openerTabId).catch(() => null) : null;

    // Override list check for inherited containers
    if (currentContainer && currentContainer.name !== 'firefox-default') {
      const isOverrideAllowed = await checkOverrideRules(tab.url, currentContainer.name);
      if (isOverrideAllowed) {
        logDebug(
          `New tab ${tab.id} matched override rule for ${tab.url} in inherited container ${currentContainer.name}. Staying.`,
        );
        if (isTempContainer) {
          startDeletionTimer(tab.cookieStoreId);
        }
        return;
      }
    }

    // Check for permanent container
    if (newDomain) {
      const targetContainerId = await getContainerForDomain(tab.url);

      // Handle special reserved container names
      if (targetContainerId === '#Ignore') {
        logDebug(`New tab ${tab.id} matched #Ignore rule. Doing nothing.`);
        return;
      }

      if (targetContainerId && tab.cookieStoreId !== targetContainerId) {
        logDebug(`Replacing tab ${tab.id} with permanent container: ${targetContainerId}`);
        return wasReplaced(tab, await replaceTab(tab, tab.url));
      } else if (targetContainerId) {
        logDebug(`Tab ${tab.id} already in correct permanent container: ${targetContainerId}`);
        return;
      }
    }
    // Check if there's an opener tab and if domains match
    if (openerTab) {
      const openerDomain = isolationKey(openerTab.url);
      const openerContainerId = openerTab.cookieStoreId;
      const openerContainer = openerContainerId
        ? await browser.contextualIdentities.get(openerContainerId).catch(() => null)
        : null;
      logDebug(`Opener domain: ${openerDomain}, New domain: ${newDomain}, Opener container: ${openerContainerId}`);
      // Same domain as an opener outside the default container: a tab that starts in the
      // opener's container stays there (normal link clicks). A tab that starts in another
      // container (like "Open Link in New Container Tab", or another add-on opening it without
      // a container) is isolated in a new temporary container instead.
      if (openerDomain === newDomain && openerContainerId && openerContainerId !== 'firefox-default') {
        let replaced = false;
        if (tab.cookieStoreId !== openerContainerId) {
          logDebug(
            `Tab ${tab.id} has the same domain as its opener but not its container ` +
              `${openerContainerId}: replacing with a new temporary container`,
          );
          replaced = wasReplaced(tab, await replaceTab(tab, tab.url));
        } else {
          logDebug(`Tab ${tab.id} already in correct opener container: ${openerContainerId}`);
        }
        // If opener's container is temporary, restart its deletion timer
        if (openerContainer && isTempContainerName(openerContainer.name)) {
          startDeletionTimer(openerContainerId);
        }
        return replaced;
      }
    }
    // If no permanent container or opener match, assign a new temporary container
    if (!isTempContainer || (openerTab && isolationKey(tab.url) !== isolationKey(openerTab.url))) {
      logDebug(`Replacing tab ${tab.id} with temporary container`);
      return wasReplaced(tab, await replaceTab(tab, tab.url));
    } else {
      logDebug(`Tab ${tab.id} already in a suitable temporary container: ${tab.cookieStoreId}`);
      if (isTempContainer) {
        startDeletionTimer(tab.cookieStoreId);
      }
    }
  } finally {
    processingTabs.delete(tab.id);
  }
}

// Listen for messages from options/popup to sort rules when they're saved
browser.runtime.onMessage.addListener(async (message) => {
  try {
    logDebug('Received message:', message);

    if (message.action === 'getExclusionState') {
      return {
        excluded: excludedTabs.has(message.tabId),
        permanent: permanentExclusions.has(message.tabId),
      };
    } else if (message.action === 'excludeTab') {
      const tabId = message.tabId;
      if (!excludedTabs.has(tabId) || !permanentExclusions.has(tabId)) {
        // Make sure it becomes / stays permanent
        excludedTabs.add(tabId);
        permanentExclusions.add(tabId);

        // If it was previously temporary, remove it from any temp group
        clearTabExclusionTimer(tabId);

        await updateTabBadge(tabId);
        logDebug(`Tab ${tabId} added to permanent domain isolation exclusions`);
      }
      return {
        success: true,
        isExcluded: true,
      };
    } else if (message.action === 'removeExclusion') {
      const tabId = message.tabId;
      if (excludedTabs.has(tabId)) {
        excludedTabs.delete(tabId);
        permanentExclusions.delete(tabId);

        // Clean up temporary timer association if any
        clearTabExclusionTimer(tabId);

        await updateTabBadge(tabId);
        logDebug(`Tab ${tabId} removed from domain isolation exclusions`);
      }
      return {
        success: true,
        isExcluded: false,
      };
    } else if (message.action === 'sortRules') {
      logDebug('Processing sortRules message');

      const {rules = '', overrideRules = ''} = await browser.storage.local.get(['rules', 'overrideRules']);
      const sortedRules = sortRules(rules);
      const sortedOverrides = sortRules(overrideRules, true);

      // Object to hold any changed rules
      const updates = {};

      // Check standard rules
      if (sortedRules !== rules && sortedRules !== null && sortedRules !== undefined) {
        logDebug('Rules changed, queuing sorted version');
        updates.rules = sortedRules;
      } else {
        logDebug('Rules unchanged after sorting');
      }

      // Check override rules
      if (sortedOverrides !== overrideRules && sortedOverrides !== null && sortedOverrides !== undefined) {
        logDebug('Override rules changed, queuing sorted version');
        updates.overrideRules = sortedOverrides;
      } else {
        logDebug('Override rules unchanged after sorting');
      }

      // If any changes were queued, save them
      if (Object.keys(updates).length > 0) {
        await browser.storage.local.set(updates);
        logDebug(`Saved sorted rules to storage: ${Object.keys(updates).join(', ')}`);
      }

      return {success: true};
    }
  } catch (error) {
    console.error('Error handling message:', error);
    return {success: false, error: error.message};
  }
});

// Startup
(async () => {
  logDebug('Auto Containers background script loaded');

  const result = await browser.storage.local.get({
    debugMode: false,
    isRecordingHops: false,
    saveVisitedFavicons: false,
    isolateBySite: false,
    paused: false,
  });
  DEBUG = result.debugMode;
  isRecordingHops = result.isRecordingHops;
  saveVisitedFavicons = result.saveVisitedFavicons;
  isolateBySite = result.isolateBySite;
  paused = result.paused;
  await updatePausedBadge();

  logDebug('Auto Containers background script loaded');
  logDebug('Debug mode set to:', DEBUG);
  logDebug('Hop tracking set to:', isRecordingHops);
  logDebug('Save visited favicons set to:', saveVisitedFavicons);

  // Tabs open before startup (browser start, add-on update or restart) produce no creation
  // events: store their URLs and containers, so their next navigation is compared with the
  // page they show. Values stored by events that already arrived are kept.
  for (const tab of await browser.tabs.query({})) {
    if (!tabCookieStoreIds.has(tab.id) && tab.cookieStoreId) tabCookieStoreIds.set(tab.id, tab.cookieStoreId);
    if (!tabUrls.has(tab.id) && /^https?:/.test(tab.url || '')) tabUrls.set(tab.id, tab.url);
  }

  // Create main context menu with submenu
  browser.contextMenus.create({
    id: 'auto-containers-main',
    title: 'Auto Containers',
    contexts: ['page', 'link', 'selection'],
  });

  // Create a permanent sub-menu for history
  browser.contextMenus.create({
    id: 'history-submenu',
    parentId: 'auto-containers-main',
    title: 'Tab History',
    contexts: ['page', 'link', 'selection'],
  });

  browser.contextMenus.create({
    id: 'exclude-from-isolation',
    parentId: 'auto-containers-main',
    title: 'Exclude tab from domain isolation',
    contexts: ['page', 'link', 'selection'],
  });

  browser.contextMenus.create({
    id: 'remove-from-exclusions',
    parentId: 'auto-containers-main',
    title: 'Remove tab from exclusions',
    contexts: ['page', 'link', 'selection'],
  });

  const tempContainers = await getTempContainers();
  logDebug(`Found ${tempContainers.length} temporary containers`);

  //delete empty temporary containers
  for (const container of tempContainers) {
    const tabs = await browser.tabs.query({cookieStoreId: container.cookieStoreId});
    if (tabs.length === 0) {
      await browser.contextualIdentities.remove(container.cookieStoreId);
      logDebug(`Deleted empty container on startup: ${container.cookieStoreId}`);
    } else {
      // start deletion timer for non-empty temp container
      startDeletionTimer(container.cookieStoreId);
    }
  }
})();

// Rebuilds the context menu history list for the specific tab
browser.contextMenus.onShown.addListener(async (info, tab) => {
  logDebug(`[Menu] onShown fired for tab ${tab.id}`);

  // Clear previous history items only
  for (const id of historyMenuIds) {
    try {
      await browser.contextMenus.remove(id);
    } catch (e) {}
  }
  historyMenuIds = [];

  // Fetch history for the current tab
  const history = await getTabHistory(tab.id);

  // Create items dynamically
  if (history.length === 0) {
    const id = 'history-empty';
    await browser.contextMenus.create({
      id: id,
      parentId: 'history-submenu', // Parented to the sub-menu
      title: 'No history',
      contexts: ['page', 'link', 'selection'],
      enabled: false,
    });
    historyMenuIds.push(id);
    return;
  }

  // Build the menu
  // History is stored oldest -> newest. Reverse it to show newest -> oldest.
  const reversedHistory = [...history].reverse();

  // Fetch favicons concurrently for all history items
  const favicons = await Promise.all(reversedHistory.map((item) => fetchFavicon(item.url)));

  for (let i = 0; i < reversedHistory.length; i++) {
    const item = reversedHistory[i];
    const id = `history-nav-${i}`;

    // Labelling: Index 0 is the current page
    const title = (i === 0 ? '[Current] ' : '') + (item.title || item.url).substring(0, 50);

    /** @type {browser.contextMenus._CreateCreateProperties} */
    const menuItemOptions = {
      id: id,
      parentId: 'history-submenu', // Parented to the sub-menu
      title: title,
      contexts: ['page', 'link', 'selection'],
      enabled: i !== 0, // Disable the current page entry
    };

    // Attach Base64 favicon if available
    if (favicons[i]) {
      menuItemOptions.icons = {
        16: favicons[i],
      };
    }

    await browser.contextMenus.create(menuItemOptions);
    historyMenuIds.push(id);
  }
  // Force the browser to refresh the visual menu state
  await browser.contextMenus.refresh();
});

// Context menu click handler
browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'exclude-from-isolation') {
    if (!excludedTabs.has(tab.id) || !permanentExclusions.has(tab.id)) {
      excludedTabs.add(tab.id);
      permanentExclusions.add(tab.id);

      // If it was previously temporary, remove it from any temp group
      clearTabExclusionTimer(tab.id);

      await updateTabBadge(tab.id);
      logDebug(`Tab ${tab.id} added to permanent domain isolation exclusions`);
    }
  } else if (info.menuItemId === 'remove-from-exclusions') {
    if (excludedTabs.has(tab.id)) {
      excludedTabs.delete(tab.id);
      permanentExclusions.delete(tab.id);
      clearTabExclusionTimer(tab.id);

      await updateTabBadge(tab.id);
      logDebug(`Tab ${tab.id} removed from domain isolation exclusions`);
    }
  } else if (info.menuItemId.startsWith('history-nav-')) {
    // Handle history navigation
    const index = parseInt(info.menuItemId.replace('history-nav-', ''), 10);
    const history = await getTabHistory(tab.id);

    // Reverse it because the menu was rendered in reverse order
    const reversedHistory = [...history].reverse();
    const targetItem = reversedHistory[index];

    if (targetItem && targetItem.url) {
      logDebug(`[History] Navigating tab ${tab.id} back to: ${targetItem.url}`);
      await browser.tabs.update(tab.id, {url: targetItem.url});
    }
  }
});
