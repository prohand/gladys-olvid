// -----------------------------------------------------------------------------
// Diagnosis of the path to the Gladys host API.
//
// The SDK reconnects to Gladys on its own, but when it cannot it only logs the
// raw socket error ("connect ETIMEDOUT 172.30.0.1:8080"), again and again. With
// Gladys in `network_mode: host` (the standard install), the integration
// reaches it through the gateway of the `gladys-integrations` bridge, i.e. the
// host itself: its packets go through the INPUT chain of the host, and a
// firewall that drops incoming traffic by default drops them too. Nothing in
// the logs says so, and the integration cannot show a status in Gladys since it
// is not connected.
//
// So while the integration is not connected, it opens a plain TCP connection to
// the host API itself and logs, once per distinct cause, what is wrong and how
// to fix it (see prohand/gladys-olvid#5).
// -----------------------------------------------------------------------------

import net from 'node:net';
import os from 'node:os';

/** No answer within this delay: the packets are dropped, not refused. */
export const PROBE_TIMEOUT_MS = 5000;
/** Leave the SDK a fair chance to connect before diagnosing anything. */
export const FIRST_CHECK_DELAY_MS = 15000;
/** Re-check while still not connected (a cause is only logged when it changes). */
export const CHECK_INTERVAL_MS = 60000;

const UNREACHABLE_CODES = new Set(['EHOSTUNREACH', 'ENETUNREACH']);
const UNRESOLVED_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN']);

/**
 * Extract the host and the TCP port of the host API URL.
 * @param {string} url - `GLADYS_HOST_API_URL`, e.g. `http://172.30.0.1:8080`.
 * @returns {{host: string, port: number}} The target of the probe.
 * @example
 * parseHostApiUrl('http://172.30.0.1:8080'); // { host: '172.30.0.1', port: 8080 }
 */
export function parseHostApiUrl(url) {
  const parsed = new URL(url);
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;
  return { host: parsed.hostname, port: Number(parsed.port) || defaultPort };
}

/**
 * Classify the outcome of a TCP connection attempt.
 * @param {string | undefined} code - `error.code` of the socket error.
 * @returns {string} `timeout`, `refused`, `unreachable`, `unresolved` or `error`.
 * @example
 * classifySocketError('ECONNREFUSED'); // 'refused'
 */
export function classifySocketError(code) {
  if (code === 'ETIMEDOUT') return 'timeout';
  if (code === 'ECONNREFUSED') return 'refused';
  if (UNREACHABLE_CODES.has(code)) return 'unreachable';
  if (UNRESOLVED_CODES.has(code)) return 'unresolved';
  return 'error';
}

/**
 * Open (then close) a TCP connection to the host API. Bounded: a dropped SYN
 * would otherwise wait for the kernel retries, about two minutes.
 * @param {object} target - Where to connect.
 * @param {string} target.host - Host of the API.
 * @param {number} target.port - TCP port of the API.
 * @param {number} [target.timeoutMs] - Give up after this delay.
 * @param {Function} [target.connect] - `net.connect`, replaced in tests.
 * @returns {Promise<{result: string, code?: string}>} `ok` or the failure class.
 * @example
 * await probeTcp({ host: '172.30.0.1', port: 8080 }); // { result: 'timeout' }
 */
export function probeTcp({ host, port, timeoutMs = PROBE_TIMEOUT_MS, connect = net.connect }) {
  return new Promise((resolve) => {
    let settled = false;
    let socket;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ result: 'timeout' }), timeoutMs);
    try {
      socket = connect({ host, port });
    } catch (e) {
      finish({ result: classifySocketError(e.code), code: e.code });
      return;
    }
    socket.once('connect', () => finish({ result: 'ok' }));
    socket.once('error', (e) => finish({ result: classifySocketError(e.code), code: e.code }));
  });
}

function ipv4ToInt(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const byte = Number(part);
    if (!/^\d{1,3}$/.test(part) || byte > 255) return null;
    value = value * 256 + byte;
  }
  return value >>> 0;
}

function intToIpv4(value) {
  return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');
}

/**
 * Find the subnet of the container interface that holds the host API address:
 * the Docker network the firewall rule has to allow. Gladys pins
 * `172.30.0.0/24`, but falls back to a Docker-assigned subnet when it is taken.
 * @param {string} host - Host of the API (an IPv4 address in host mode).
 * @param {object} [interfaces] - `os.networkInterfaces()`, replaced in tests.
 * @returns {string | null} The subnet in CIDR notation, or null.
 * @example
 * containerSubnet('172.30.0.1'); // '172.30.0.0/24'
 */
export function containerSubnet(host, interfaces = os.networkInterfaces()) {
  const target = ipv4ToInt(host);
  if (target === null) return null;
  for (const addresses of Object.values(interfaces)) {
    for (const entry of addresses ?? []) {
      if ((entry.family !== 'IPv4' && entry.family !== 4) || entry.internal) continue;
      const address = ipv4ToInt(entry.address);
      const mask = ipv4ToInt(entry.netmask);
      if (address === null || mask === null) continue;
      if ((address & mask) >>> 0 === (target & mask) >>> 0) {
        const prefix = mask.toString(2).replace(/0/g, '').length;
        return `${intToIpv4((address & mask) >>> 0)}/${prefix}`;
      }
    }
  }
  return null;
}

/**
 * Turn the probe outcome into an actionable log line.
 * @param {object} diagnosis - What the probe found.
 * @param {string} diagnosis.result - Outcome of probeTcp.
 * @param {string} [diagnosis.code] - Raw socket error code.
 * @param {string} diagnosis.host - Host of the API.
 * @param {number} diagnosis.port - TCP port of the API.
 * @param {string | null} [diagnosis.subnet] - Docker network of the integration.
 * @returns {string | null} The explanation, or null when the path is fine.
 * @example
 * describeHostApiProblem({ result: 'timeout', host: '172.30.0.1', port: 8080, subnet: '172.30.0.0/24' });
 */
export function describeHostApiProblem({ result, code, host, port, subnet }) {
  const target = `${host}:${port}`;
  const source = subnet || "the integrations' Docker network";
  const rule = subnet || '<subnet>';
  switch (result) {
    case 'ok':
      return null;
    case 'timeout':
      return (
        `Gladys does not answer on ${target} (no reply within ${PROBE_TIMEOUT_MS / 1000} s): ` +
        `a firewall on the Gladys host most likely drops the traffic coming from ${source}. ` +
        `Allow it on the host, for example: ` +
        `"iptables -I INPUT -s ${rule} -p tcp --dport ${port} -j ACCEPT" ` +
        `or "ufw allow from ${rule} to any port ${port} proto tcp" ` +
        `(see "Troubleshooting" in the documentation).`
      );
    case 'refused':
      return (
        `Nothing listens on ${target}: Gladys is stopped or restarting, ` +
        `or it does not listen on this address.`
      );
    case 'unreachable':
      return (
        `No route to ${target} (${code}): the integration container is not on the Docker ` +
        `network of Gladys. Restart the integration from Gladys.`
      );
    case 'unresolved':
      return (
        `"${host}" does not resolve (${code}): the integration container is not on the ` +
        `Docker network of Gladys. Restart the integration from Gladys.`
      );
    default:
      return `Unable to reach Gladys on ${target}${code ? ` (${code})` : ''}.`;
  }
}

/**
 * Diagnose the path to Gladys while the SDK is not connected, and log each new
 * cause once. Timers are unref'd: they never keep the process alive.
 * @param {object} options - Watch options.
 * @param {{connected: boolean}} options.gladys - The SDK instance.
 * @param {{warn: Function}} options.logger - Where to explain the problem.
 * @param {string} [options.url] - Host API URL (`GLADYS_HOST_API_URL`).
 * @param {Function} [options.probe] - probeTcp, replaced in tests.
 * @param {object} [options.interfaces] - Network interfaces, replaced in tests.
 * @param {number} [options.firstDelayMs] - Delay before the first check.
 * @param {number} [options.intervalMs] - Delay between two checks.
 * @returns {Function} Stops the watch.
 * @example
 * const stop = watchHostApi({ gladys, logger });
 */
export function watchHostApi({
  gladys,
  logger,
  url = process.env.GLADYS_HOST_API_URL,
  probe = probeTcp,
  interfaces,
  firstDelayMs = FIRST_CHECK_DELAY_MS,
  intervalMs = CHECK_INTERVAL_MS,
}) {
  let target;
  try {
    target = parseHostApiUrl(url);
  } catch {
    return () => {};
  }
  let lastMessage = null;
  let stopped = false;
  let timer;

  const check = async () => {
    if (gladys.connected) {
      lastMessage = null;
      return;
    }
    const outcome = await probe(target);
    if (gladys.connected) return;
    const subnet = containerSubnet(target.host, interfaces);
    const message = describeHostApiProblem({ ...outcome, ...target, subnet });
    if (message && message !== lastMessage) logger.warn(message);
    lastMessage = message;
  };

  const schedule = (delay) => {
    if (stopped) return;
    timer = setTimeout(() => {
      check()
        .catch(() => {})
        .finally(() => schedule(intervalMs));
    }, delay);
    timer.unref?.();
  };

  schedule(firstDelayMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
