const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

/**
 * Checks whether an IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, carrier-grade NAT, or multicast range.
 */
function isBlockedIp(ip) {
  if (!ip) return true;
  const cleaned = ip.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIPv4(cleaned)) {
    const [a, b] = cleaned.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (net.isIPv6(cleaned)) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('fe80:') || cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true;
    return false;
  }
  return true;
}

/**
 * Validates a student-submitted deployedUrl (HTTPS only, port 443, public DNS/IPs).
 * Keeps repository URL validation completely separate.
 */
async function validateDeployedUrl(rawUrl, options = {}) {
  const { lookup = (host) => dns.lookup(host, { all: true }) } = options;
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, reason: 'Deployed URL is required' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, reason: 'Invalid URL syntax' };
  }

  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'Deployed URL must use HTTPS' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { valid: false, reason: 'Only standard HTTPS port 443 is allowed' };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, reason: 'Embedded URL credentials are not allowed' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    return { valid: false, reason: 'Internal or metadata hostnames are blocked' };
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      return { valid: false, reason: 'Private or loopback IP addresses are blocked' };
    }
    return { valid: true, url: parsed.toString(), ips: [host] };
  }

  let records;
  try {
    records = await lookup(host);
  } catch {
    return { valid: false, reason: 'DNS resolution failed for deployed URL host' };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return { valid: false, reason: 'No DNS records found for deployed URL host' };
  }

  const ips = [];
  for (const rec of records) {
    const addr = rec?.address;
    if (isBlockedIp(addr)) {
      return { valid: false, reason: 'Deployed URL resolves to a blocked private/internal IP' };
    }
    ips.push(addr);
  }

  return { valid: true, url: parsed.toString(), ips };
}

/**
 * Performs a bounded HTTPS HEAD/GET probe with manual redirect re-validation,
 * strict timeout, and response-size cap to prevent SSRF via redirects.
 */
async function probeDeployedUrl(rawUrl, options = {}) {
  const { maxRedirects = 3, timeoutMs = 5000, maxBytes = 65536, lookup } = options;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateDeployedUrl(currentUrl, { lookup });
    if (!check.valid) return { ok: false, status: 400, reason: check.reason };

    const result = await new Promise((resolve) => {
      const target = new URL(check.url);
      const client = target.protocol === 'https:' ? https : http;
      const req = client.request(
        target,
        { method: 'GET', timeout: timeoutMs, headers: { 'User-Agent': 'CodeGuru-URL-Check/1.0' } },
        (res) => {
          let bytes = 0;
          res.on('data', (chunk) => {
            bytes += chunk.length;
            if (bytes > maxBytes) req.destroy();
          });
          res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location }));
        }
      );
      req.on('timeout', () => { req.destroy(); resolve({ error: 'Request timed out' }); });
      req.on('error', (err) => resolve({ error: err.message }));
      req.end();
    });

    if (result.error) return { ok: false, status: 502, reason: result.error };
    if (result.status >= 300 && result.status < 400 && result.location) {
      currentUrl = new URL(result.location, check.url).toString();
      continue;
    }
    return { ok: result.status >= 200 && result.status < 400, status: result.status, finalUrl: check.url };
  }

  return { ok: false, status: 400, reason: 'Too many redirects' };
}

module.exports = {
  isBlockedIp,
  validateDeployedUrl,
  probeDeployedUrl,
};
