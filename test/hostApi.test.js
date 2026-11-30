import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';

import {
  classifySocketError,
  containerSubnet,
  describeHostApiProblem,
  parseHostApiUrl,
  probeTcp,
  watchHostApi,
} from '../src/hostApi.js';

// A socket that never connects nor fails: a SYN dropped by a firewall.
function silentSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => {
    socket.destroyed = true;
  };
  return socket;
}

function failingConnect(code) {
  return () => {
    const socket = silentSocket();
    setImmediate(() => socket.emit('error', Object.assign(new Error(code), { code })));
    return socket;
  };
}

const INTERFACES = {
  lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  eth0: [{ address: '172.20.0.2', netmask: '255.255.0.0', family: 'IPv4', internal: false }],
  eth1: [
    { address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::', family: 'IPv6', internal: false },
    { address: '172.30.0.2', netmask: '255.255.255.0', family: 'IPv4', internal: false },
  ],
};

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('parseHostApiUrl reads the host and the port, with the protocol default', () => {
  assert.deepEqual(parseHostApiUrl('http://172.30.0.1:8080'), { host: '172.30.0.1', port: 8080 });
  assert.deepEqual(parseHostApiUrl('http://gladys'), { host: 'gladys', port: 80 });
  assert.deepEqual(parseHostApiUrl('https://gladys.local'), { host: 'gladys.local', port: 443 });
  assert.throws(() => parseHostApiUrl(undefined));
});

test('classifySocketError tells a dropped packet from a refusal', () => {
  assert.equal(classifySocketError('ETIMEDOUT'), 'timeout');
  assert.equal(classifySocketError('ECONNREFUSED'), 'refused');
  assert.equal(classifySocketError('EHOSTUNREACH'), 'unreachable');
  assert.equal(classifySocketError('ENETUNREACH'), 'unreachable');
  assert.equal(classifySocketError('ENOTFOUND'), 'unresolved');
  assert.equal(classifySocketError('EPIPE'), 'error');
  assert.equal(classifySocketError(undefined), 'error');
});

test('probeTcp reports ok when something listens, refused once it is gone', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  assert.deepEqual(await probeTcp({ host: '127.0.0.1', port }), { result: 'ok' });
  await new Promise((resolve) => server.close(resolve));
  const refused = await probeTcp({ host: '127.0.0.1', port });
  assert.equal(refused.result, 'refused');
  assert.equal(refused.code, 'ECONNREFUSED');
});

test('probeTcp gives up on a silent target and closes the socket', async () => {
  let socket;
  const outcome = await probeTcp({
    host: '172.30.0.1',
    port: 8080,
    timeoutMs: 20,
    connect: () => (socket = silentSocket()),
  });
  assert.deepEqual(outcome, { result: 'timeout' });
  assert.equal(socket.destroyed, true);
});

test('probeTcp classifies the socket errors', async () => {
  const outcome = await probeTcp({
    host: '172.30.0.1',
    port: 8080,
    connect: failingConnect('EHOSTUNREACH'),
  });
  assert.deepEqual(outcome, { result: 'unreachable', code: 'EHOSTUNREACH' });
});

test('containerSubnet finds the Docker network that holds the gateway', () => {
  assert.equal(containerSubnet('172.30.0.1', INTERFACES), '172.30.0.0/24');
  assert.equal(containerSubnet('172.20.0.1', INTERFACES), '172.20.0.0/16');
  assert.equal(containerSubnet('10.0.0.1', INTERFACES), null);
  assert.equal(containerSubnet('gladys', INTERFACES), null);
});

test('describeHostApiProblem points a timeout to the host firewall, with the rule to add', () => {
  const message = describeHostApiProblem({
    result: 'timeout',
    host: '172.30.0.1',
    port: 8080,
    subnet: '172.30.0.0/24',
  });
  assert.match(message, /firewall on the Gladys host/);
  assert.match(message, /iptables -I INPUT -s 172\.30\.0\.0\/24 -p tcp --dport 8080 -j ACCEPT/);
  assert.match(message, /ufw allow from 172\.30\.0\.0\/24 to any port 8080 proto tcp/);
});

test('describeHostApiProblem stays silent when the path is fine, and names the other causes', () => {
  const target = { host: '172.30.0.1', port: 8080, subnet: '172.30.0.0/24' };
  assert.equal(describeHostApiProblem({ ...target, result: 'ok' }), null);
  assert.match(describeHostApiProblem({ ...target, result: 'refused' }), /Nothing listens/);
  assert.match(
    describeHostApiProblem({ ...target, result: 'unreachable', code: 'EHOSTUNREACH' }),
    /not on the Docker network/,
  );
  assert.match(
    describeHostApiProblem({ ...target, result: 'error', code: 'EPIPE' }),
    /Unable to reach Gladys on 172\.30\.0\.1:8080 \(EPIPE\)/,
  );
  assert.match(
    describeHostApiProblem({ ...target, subnet: null, result: 'timeout' }),
    /-s <subnet>/,
  );
});

test('watchHostApi logs a cause once while not connected, and nothing once connected', async () => {
  const gladys = { connected: false };
  const warnings = [];
  let probes = 0;
  const stop = watchHostApi({
    gladys,
    logger: { warn: (message) => warnings.push(message) },
    url: 'http://172.30.0.1:8080',
    probe: async () => {
      probes += 1;
      return { result: 'timeout' };
    },
    interfaces: INTERFACES,
    firstDelayMs: 1,
    intervalMs: 5,
  });
  await wait(40);
  assert.ok(probes >= 2, 'keeps checking while not connected');
  assert.equal(warnings.length, 1, 'the same cause is logged only once');
  assert.match(warnings[0], /172\.30\.0\.0\/24/);

  gladys.connected = true;
  const probesWhenConnected = probes;
  await wait(30);
  assert.equal(probes, probesWhenConnected, 'no probe once connected');
  stop();
});

test('watchHostApi does nothing without a usable URL, and stops on demand', async () => {
  let probes = 0;
  const probe = async () => {
    probes += 1;
    return { result: 'timeout' };
  };
  const logger = { warn: () => {} };
  watchHostApi({ gladys: { connected: false }, logger, url: undefined, probe, firstDelayMs: 1 })();
  const stop = watchHostApi({
    gladys: { connected: false },
    logger,
    url: 'http://172.30.0.1:8080',
    probe,
    firstDelayMs: 20,
  });
  stop();
  await wait(40);
  assert.equal(probes, 0);
});
