import { getPublicSuffix, getRegistrableDomain } from './publicSuffix.js';

export {
  getDomain,
  getSite,
  getIsolationKey,
  getContainerForDomain,
  checkOverrideRules,
  findMatchingRule,
  findOverrideContainers,
  matchesRule,
  matchesDomainPattern,
};

let DEBUG = false;
const debugPrefix = '[AC]';

function logDebug(...args) {
  if (DEBUG) console.log(debugPrefix, ...args);
}

function getDomain(url) {
  if (!url || url === 'about:blank' || url === 'about:newtab' || url === 'about:home') {
    return '';
  }
  // Skip extension pages
  if (url.startsWith('moz-extension://')) {
    return '';
  }
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch (e) {
    console.error('Invalid URL:', url, e);
    return '';
  }
}

/**
 * The site of a hostname: its registrable domain by the Public Suffix List (example.com for
 * mail.example.com, example.co.uk for a.example.co.uk, user1.github.io for
 * a.user1.github.io). IP addresses and single-label hosts are returned as they are.
 */
function getSite(hostname) {
  return getRegistrableDomain(hostname);
}

/**
 * The part of a URL that decides whether two pages belong to the same isolation unit: the
 * domain (getDomain), or its site when isolating by site. Empty for blank and add-on pages.
 */
function getIsolationKey(url, isolateBySite) {
  const domain = getDomain(url);
  return isolateBySite ? getSite(domain) : domain;
}

// Function to check if a URL matches a rule pattern
function matchesRule(url, domain, rulePattern) {
  try {
    const urlObj = new URL(url);
    // Handle different rule pattern types:
    // 1. URL path or query patterns (contains /)
    if (rulePattern.includes('/')) {
      // Split pattern into domain, path, and query parts
      const [patternDomain, ...pathAndQueryParts] = rulePattern.split('/');
      const patternPathFull = '/' + pathAndQueryParts.join('/');
      const queryIndex = patternPathFull.indexOf('?');
      const hasQuery = queryIndex !== -1;
      const cleanPatternPath = hasQuery ? patternPathFull.substring(0, queryIndex) : patternPathFull;
      const patternQuery = hasQuery ? patternPathFull.substring(queryIndex) : '';
      // Normalize domains (remove www.)
      const urlDomain = urlObj.hostname.replace(/^www\./, '');
      // Check domain with wildcard support
      if (!matchesDomainPattern(urlDomain, patternDomain)) {
        //logDebug(`Domain mismatch: urlDomain=${urlDomain}, patternDomain=${patternDomain}`);
        return false;
      }
      // Check if URL path matches pattern path
      if (cleanPatternPath.includes('*')) {
        // Convert pattern path to regex for wildcard support
        let regexPath = cleanPatternPath
          .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape regex special chars
          .replace(/\*/g, '.*'); // Convert * to .*
        regexPath = '^' + regexPath + '(/.*)?$'; // Match path and optional trailing segments
        logDebug(
          `Path regex test: urlPath=${urlObj.pathname}, regex=${regexPath}, result=${new RegExp(regexPath).test(urlObj.pathname)}`,
        );
        return new RegExp(regexPath).test(urlObj.pathname);
      } else {
        // Match exact path, path with query parameters, or path with trailing slash
        const pathResult =
          urlObj.pathname === cleanPatternPath ||
          urlObj.pathname === cleanPatternPath + '/' ||
          urlObj.pathname.startsWith(cleanPatternPath + '/') ||
          urlObj.pathname.startsWith(cleanPatternPath + '?');
        logDebug(`Path comparison: urlPath=${urlObj.pathname}, patternPath=${cleanPatternPath}, result=${pathResult}`);
        // Check query parameters if present in rule
        if (hasQuery && pathResult) {
          // Split pattern query into parameters
          const patternParams = new URLSearchParams(patternQuery);
          const urlParams = new URLSearchParams(urlObj.search);
          let queryResult = true;
          for (const [key, value] of patternParams) {
            if (!urlParams.has(key) || (value !== '' && urlParams.get(key) !== value)) {
              queryResult = false;
              break;
            }
          }
          logDebug(`Query comparison: urlQuery=${urlObj.search}, patternQuery=${patternQuery}, result=${queryResult}`);
          return queryResult;
        }
        return pathResult;
      }
    }
    // 2. Domain-only patterns (no /)
    else {
      const urlDomain = urlObj.hostname.replace(/^www\./, '');
      const result = matchesDomainPattern(urlDomain, rulePattern);
      //logDebug(`Domain-only pattern test: urlDomain=${urlDomain}, pattern=${rulePattern}, result=${result}`);
      return result;
    }
  } catch (e) {
    console.error('Error matching rule:', rulePattern, 'against URL:', url, e);
    return false;
  }
}

/** Regex source matching `text` literally, except that each "*" matches any characters */
function wildcardToRegexSource(text) {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
}

/**
 * Whether a domain matches the domain part of a rule pattern (www. is ignored on both):
 * - "*" and "*.*": every domain
 * - "google.com": that domain only
 * - "*.google.com": subdomains of google.com, not google.com itself
 * - "google.*": google with any public suffix (google.com, google.co.uk), not subdomains
 * - "*.google.*": subdomains of Google with any public suffix
 * - any other "*" matches any characters (e.g. "goo*.com")
 */
function matchesDomainPattern(domain, pattern) {
  if (pattern === '*' || pattern === '*.*') return true; // valid global patterns

  let name = domain.replace(/^www\./, '').toLowerCase();
  let base = pattern.replace(/^www\./, '').toLowerCase();

  // A trailing ".*" stands for the domain's public suffix: compare without it
  if (base.endsWith('.*')) {
    const suffix = getPublicSuffix(name);
    if (!suffix || name === suffix) return false;
    name = name.slice(0, -(suffix.length + 1));
    base = base.slice(0, -2);
  }

  try {
    if (base.startsWith('*.')) {
      // Subdomains only: at least one label before the rest of the pattern
      return new RegExp(`^.+\\.${wildcardToRegexSource(base.slice(2))}$`).test(name);
    }
    return new RegExp(`^${wildcardToRegexSource(base)}$`).test(name);
  } catch (e) {
    console.error('Invalid domain pattern:', pattern, e);
    return false;
  }
}

/** Non-empty lines of a rules text, split at the first comma into pattern and the rest */
function parseRuleLines(rulesText) {
  const parsed = [];
  for (const line of (rulesText || '').split('\n')) {
    const firstComma = line.indexOf(',');
    if (line.trim() === '' || firstComma === -1) continue; // skip empty and invalid lines
    parsed.push({ pattern: line.substring(0, firstComma).trim(), rest: line.substring(firstComma + 1) });
  }
  return parsed;
}

/**
 * The first container rule matching the URL, as { pattern, containerName }, or null.
 * containerName may be a reserved name (#Default, #Ignore). Container names can contain
 * commas, so only the first comma of a rule separates pattern and container name.
 */
function findMatchingRule(url, rulesText) {
  const domain = getDomain(url);
  if (!domain) return null;
  for (const { pattern, rest } of parseRuleLines(rulesText)) {
    if (matchesRule(url, domain, pattern)) return { pattern, containerName: rest.trim() };
  }
  return null;
}

/** Names of the containers that override rules allow the URL to stay in */
function findOverrideContainers(url, overrideRulesText) {
  const domain = getDomain(url);
  if (!domain) return [];
  const allowed = new Set();
  for (const { pattern, rest } of parseRuleLines(overrideRulesText)) {
    if (!matchesRule(url, domain, pattern)) continue;
    // An override rule lists one or more comma-separated containers
    for (const name of rest.split(',')) {
      if (name.trim() !== '') allowed.add(name.trim());
    }
  }
  return [...allowed];
}

/**
 * The cookieStoreId of the container the rules assign the URL to, creating the container
 * if needed: 'firefox-default' for #Default, '#Ignore' for #Ignore, null without a rule.
 */
async function getContainerForDomain(url) {
  try {
    const { rules = '', containerStyles = {} } = await browser.storage.local.get(['rules', 'containerStyles']);
    const rule = findMatchingRule(url, rules);
    if (!rule) {
      logDebug(`No rule matched for URL: ${url}`);
      return null;
    }
    const { pattern, containerName } = rule;
    logDebug(`Rule ${pattern} matched! Matches container: ${containerName}`);

    // Handling special reserved container names
    if (containerName === '#Default') return 'firefox-default';
    if (containerName === '#Ignore') return '#Ignore'; // Signal string to stop processing

    const identities = await browser.contextualIdentities.query({ name: containerName });
    if (identities.length > 0) {
      logDebug(`Found existing container: ${containerName} (${identities[0].cookieStoreId}) for pattern: ${pattern}`);
      return identities[0].cookieStoreId;
    }
    // Apply saved styles when creating container
    const styles = containerStyles[containerName] || { color: 'blue', icon: 'circle' };
    const identity = await browser.contextualIdentities.create({
      name: containerName,
      color: styles.color,
      icon: styles.icon,
    });
    logDebug(`Created container: ${containerName} (${identity.cookieStoreId}) for pattern: ${pattern}`);
    return identity.cookieStoreId;
  } catch (error) {
    console.error(`Error in getContainerForDomain for URL: ${url}`, error);
    return null;
  }
}

/** Whether an override rule allows the URL to stay in the container with this name */
async function checkOverrideRules(url, containerName) {
  if (!containerName || containerName === 'firefox-default') return false;

  try {
    const { overrideRules = '' } = await browser.storage.local.get('overrideRules');
    const allowed = findOverrideContainers(url, overrideRules).includes(containerName);
    if (allowed) logDebug(`Override rule allows ${url} to stay in ${containerName}`);
    return allowed;
  } catch (error) {
    console.error(`Error in checkOverrideRules for URL: ${url}`, error);
    return false;
  }
}
