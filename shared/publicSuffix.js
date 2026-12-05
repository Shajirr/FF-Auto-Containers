// Public suffixes (like com, co.uk, github.io) and registrable domains (e.g. example.co.uk)
// of hostnames, following the Public Suffix List algorithm (https://publicsuffix.org/list/)
// with the bundled copy of the list (shared/publicSuffixList.js).

import { PUBLIC_SUFFIX_RULES } from './publicSuffixList.js';

let rules = null;

// The rule set is built on first use, so pages that never need it don't pay for it
function getRules() {
  rules ??= new Set(PUBLIC_SUFFIX_RULES.split('\n'));
  return rules;
}

/** Whether the hostname is an IP address (IPv4, or IPv6 as URL hostnames show it: [::1]) */
const isIpAddress = (hostname) => /^[\d.]+$/.test(hostname) || hostname.includes(':');

/** Lowercase hostname without a trailing dot */
const normalize = (hostname) => (hostname || '').toLowerCase().replace(/\.$/, '');

/**
 * The public suffix of a hostname: the longest matching rule, where an exception rule
 * (!www.ck) makes the suffix one label shorter than the exception and a wildcard rule
 * (*.ck) matches any label in place of the "*". Without a matching rule, the suffix is the
 * last label. Empty for IP addresses and empty hostnames.
 */
export function getPublicSuffix(hostname) {
  const name = normalize(hostname);
  if (!name || isIpAddress(name)) return '';

  const ruleSet = getRules();
  const labels = name.split('.');
  // Longest candidates first: the first rule found is the longest match
  for (let i = 0; i < labels.length; i++) {
    const candidate = labels.slice(i).join('.');
    if (ruleSet.has(`!${candidate}`)) return labels.slice(i + 1).join('.');
    if (ruleSet.has(candidate)) return candidate;
    if (i + 1 < labels.length && ruleSet.has(`*.${labels.slice(i + 1).join('.')}`)) return candidate;
  }
  return labels[labels.length - 1];
}

/**
 * The registrable domain of a hostname: its public suffix plus one label (example.co.uk for
 * mail.example.co.uk). IP addresses, single-label hosts and public suffixes themselves are
 * returned as they are (normalized).
 */
export function getRegistrableDomain(hostname) {
  const name = normalize(hostname);
  const suffix = getPublicSuffix(name);
  if (!suffix || suffix === name) return name;
  const labels = name.split('.');
  return labels.slice(-(suffix.split('.').length + 1)).join('.');
}
