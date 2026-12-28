/**
 * The address check for requests to a URL that an agent or an organisation
 * sets: REST tools, MCP servers, the audio stream and call hooks. Only a public
 * address is allowed. agents/pipecat/pipecat_aplisay/outbound_url.py holds the
 * same rules, and tests/fixtures/outbound-addresses.json tests both.
 */
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import os from 'os';
import { Readable } from 'stream';
import axios from 'axios';
import logger from './logger.js';

const BLOCKED_NETWORKS = [
  ['0.0.0.0', 8, 'ipv4'], // unspecified
  ['10.0.0.0', 8, 'ipv4'], // private
  ['100.64.0.0', 10, 'ipv4'], // carrier-grade NAT
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['169.254.0.0', 16, 'ipv4'], // link-local
  ['172.16.0.0', 12, 'ipv4'], // private
  ['192.0.0.0', 24, 'ipv4'], // protocol assignments
  ['192.0.2.0', 24, 'ipv4'], // documentation
  ['192.31.196.0', 24, 'ipv4'], // AS112
  ['192.52.193.0', 24, 'ipv4'], // AMT
  ['192.88.99.0', 24, 'ipv4'], // 6to4 relay
  ['192.168.0.0', 16, 'ipv4'], // private
  ['192.175.48.0', 24, 'ipv4'], // AS112
  ['198.18.0.0', 15, 'ipv4'], // benchmarking
  ['198.51.100.0', 24, 'ipv4'], // documentation
  ['203.0.113.0', 24, 'ipv4'], // documentation
  ['224.0.0.0', 4, 'ipv4'], // multicast
  ['240.0.0.0', 4, 'ipv4'], // reserved, broadcast
  ['::', 96, 'ipv6'], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0:0', 96, 'ipv6'], // IPv4-translated
  ['64:ff9b::', 96, 'ipv6'], // NAT64
  ['64:ff9b:1::', 48, 'ipv6'], // local NAT64
  ['100::', 64, 'ipv6'], // discard
  ['2001::', 23, 'ipv6'], // Teredo and protocol assignments
  ['2001:db8::', 32, 'ipv6'], // documentation
  ['2002::', 16, 'ipv6'], // 6to4
  ['2620:4f:8000::', 48, 'ipv6'], // AS112
  ['fc00::', 7, 'ipv6'], // unique local
  ['fe80::', 10, 'ipv6'], // link-local
  ['fec0::', 10, 'ipv6'], // site-local
  ['ff00::', 8, 'ipv6'], // multicast
];

const blocked = new net.BlockList();
BLOCKED_NETWORKS.forEach((network) => blocked.addSubnet(...network));

// BlockList applies the IPv4 rules to an IPv4-mapped IPv6 address.
function listed(list, address) {
  const plain = String(address).replace(/%.*$/, '');
  const family = net.isIP(plain);
  return !family || list.check(plain, `ipv${family}`);
}

/** True when the address is not a public one, or is not an address. */
export function isBlockedAddress(address) {
  return listed(blocked, address);
}

/** True when the address is one of this machine's own, which can be a public one. */
export function isOwnAddress(address, interfaces = os.networkInterfaces()) {
  const own = new net.BlockList();
  Object.values(interfaces).flat().forEach(({ address: a, family }) => (
    own.addAddress(a.replace(/%.*$/, ''), family === 6 || family === 'IPv6' ? 'ipv6' : 'ipv4')
  ));
  return listed(own, address);
}

const unwrap = (host) => String(host || '').replace(/^\[|\]$/g, '');

/**
 * Check the URL of a call hook: http or https, and every address its host
 * resolves to is public. A host that does not resolve is refused.
 *
 * @returns {Promise<boolean>} true when every resolved address is public
 */
export async function assertOutboundUrlAllowed(rawUrl, { log = logger, lookup = dns.promises.lookup } = {}) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  let addresses;
  try {
    const resolved = await lookup(unwrap(u.hostname), { all: true });
    addresses = (Array.isArray(resolved) ? resolved : [resolved]).map((r) => r.address).filter(Boolean);
  } catch {
    log.warn({ url: rawUrl }, 'outbound webhook: refusing, host did not resolve');
    return false;
  }
  if (!addresses.length) return false;
  const addr = addresses.find(isBlockedAddress);
  if (addr) {
    log.warn({ url: rawUrl, addr }, 'outbound webhook: refusing, non-public address');
    return false;
  }
  return true;
}

/** Its message reaches the model, so it does not say what the host resolved to, or whether it did. */
export class OutboundAddressError extends Error {
  constructor() {
    super('The address of this request is not allowed or was not found');
    this.name = 'OutboundAddressError';
    this.code = 'ERR_OUTBOUND_ADDRESS';
  }
}

const refused = (address) => isBlockedAddress(address) || isOwnAddress(address);

/** A dns.lookup that fails unless every address of the host is allowed. */
export function createCheckedLookup(resolve = dns.lookup) {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      const bad = err ? undefined : addresses.find(({ address }) => refused(address));
      if (err || !addresses.length || bad) {
        logger.warn({ host: hostname, address: bad?.address, err: err?.code }, 'outbound request: address refused');
        callback(new OutboundAddressError());
        return;
      }
      if (options.all) callback(null, addresses);
      else callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

const checkedLookup = createCheckedLookup();

// The check is made as the socket is opened, so the address that is checked is
// the one that is used, on each redirect too. node does no lookup for a host
// that is already an address, so that case is checked here.
const checked = (Agent) => class extends Agent {
  createConnection(options, callback) {
    const host = unwrap(options.host);
    if (net.isIP(host) && refused(host)) {
      logger.warn({ address: host }, 'outbound request: address refused');
      callback(new OutboundAddressError());
      return undefined;
    }
    return super.createConnection({ ...options, lookup: checkedLookup }, callback);
  }
};

// The settings of node's own global agents.
const agentOptions = { keepAlive: true, scheduling: 'lifo', timeout: 5000 };
const httpAgent = new (checked(http.Agent))(agentOptions);
const httpsAgent = new (checked(https.Agent))(agentOptions);

const privateAddressesAllowed = () => /^(1|true)$/i.test(process.env.TOOLS_ALLOW_PRIVATE_ADDRESSES || '');

/** axios settings for a request to a URL that an agent sets. */
export function outboundRequestOptions() {
  if (privateAddressesAllowed()) return {};
  // A proxy would look the host up itself, after the check.
  return { httpAgent, httpsAgent, proxy: false };
}

/** The `agent` for a WebSocket to a URL that an agent sets. */
export function outboundSocketAgent(url) {
  if (privateAddressesAllowed()) return undefined;
  return /^(wss|https):/i.test(String(url).trim()) ? httpsAgent : httpAgent;
}

const NO_BODY = new Set([204, 205, 304]);

/** `fetch` for a URL that an agent sets. node's own fetch takes no agent, so this one uses axios. */
export async function outboundFetch(url, init = {}) {
  if (privateAddressesAllowed()) return fetch(url, init);
  const response = await axios({
    url: String(url),
    method: init.method || 'GET',
    headers: Object.fromEntries(new Headers(init.headers)),
    data: init.body === undefined || init.body === null ? undefined : Buffer.from(init.body),
    signal: init.signal,
    responseType: 'stream',
    maxBodyLength: Infinity,
    validateStatus: () => true,
    ...outboundRequestOptions(),
  });
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    [].concat(value).forEach((v) => headers.append(name, v));
  }
  const empty = NO_BODY.has(response.status);
  if (empty) response.data.resume();
  return new Response(empty ? null : Readable.toWeb(response.data), {
    status: response.status, statusText: response.statusText, headers,
  });
}
