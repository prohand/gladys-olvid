// -----------------------------------------------------------------------------
// The daemon Gladys runs itself (manifest `containers`). What matters here is
// the admin key: it is generated once, persisted BEFORE the container starts,
// and reused as-is afterwards — a key we would forget leaves a daemon nobody
// can authenticate against.
// -----------------------------------------------------------------------------

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apiError, createFakeGladys } from './helpers/fakeGladys.js';
import {
  ADMIN_KEY_ENV,
  DAEMON_CONTAINER_NAME,
  DAEMON_TMP_DIR,
  DAEMON_VOLUMES,
  DATA_NOT_PERSISTED_MESSAGE,
  MANAGED_DAEMON_URL,
  checkDaemonDataPersisted,
  createDaemonContainerWatch,
  describeContainerError,
  generateAdminClientKey,
  prepareDaemonVolumes,
  startManagedDaemon,
} from '../src/olvid/container.js';

test('the first run generates an admin key, persists it, then starts the daemon', async () => {
  const gladys = createFakeGladys();
  // The fake records into `gladys.calls`: writing the save there too gives one
  // timeline, and lets the test assert the ORDER of the two operations.
  const events = gladys.calls;
  const saved = [];

  const managed = await startManagedDaemon({
    gladys,
    adminClientKey: '',
    saveAdminClientKey: async (key) => {
      saved.push(key);
      events.push({ method: 'saveAdminClientKey' });
    },
  });

  assert.equal(managed.daemon_url, MANAGED_DAEMON_URL);
  assert.match(managed.admin_client_key, /^[0-9a-f]{64}$/);
  assert.deepEqual(saved, [managed.admin_client_key]);

  const start = events.find((call) => call.method === 'startContainer');
  assert.equal(start.name, DAEMON_CONTAINER_NAME);
  assert.equal(start.env[ADMIN_KEY_ENV], managed.admin_client_key);

  // Persisted BEFORE the start: a container started with a key we forgot is a
  // daemon nobody can authenticate against, and only a recreation fixes it.
  assert.deepEqual(
    events.map((call) => call.method),
    ['saveAdminClientKey', 'startContainer'],
  );
});

test('the next runs reuse the stored key without generating a new one', async () => {
  const gladys = createFakeGladys();
  const saved = [];

  const managed = await startManagedDaemon({
    gladys,
    adminClientKey: 'a-key-from-a-previous-run',
    saveAdminClientKey: async (key) => saved.push(key),
  });

  assert.equal(managed.admin_client_key, 'a-key-from-a-previous-run');
  assert.deepEqual(saved, [], 'a stored key must not be regenerated');
  // Same env as the running container: the supervisor keeps it as-is.
  const start = gladys.calls.find((call) => call.method === 'startContainer');
  assert.equal(start.env[ADMIN_KEY_ENV], 'a-key-from-a-previous-run');
});

test('a daemon that is already running is left strictly alone', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'running' }];

  const managed = await startManagedDaemon({
    gladys,
    adminClientKey: 'a-key-from-a-previous-run',
    saveAdminClientKey: async () => {},
  });

  // startContainer on a running container makes the supervisor restart it, and
  // this runs on every reconnection to Gladys — which happens every time the
  // core restarts. Touching a healthy daemon there cut the Olvid session for
  // the ten seconds its JVM needs to come back.
  assert.deepEqual(
    gladys.calls.filter((call) => call.method === 'startContainer'),
    [],
  );
  assert.equal(managed.daemon_url, MANAGED_DAEMON_URL);
  assert.equal(managed.admin_client_key, 'a-key-from-a-previous-run');
});

test('a daemon that is not running is started, whatever state it is in', async () => {
  for (const status of ['exited', 'stopped', 'created', 'restarting']) {
    const gladys = createFakeGladys();
    gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status }];

    await startManagedDaemon({ gladys, adminClientKey: 'k', saveAdminClientKey: async () => {} });

    assert.ok(
      gladys.calls.some((call) => call.method === 'startContainer'),
      `a "${status}" daemon must be started`,
    );
  }
});

test('a freshly generated key always starts the container, running or not', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'running' }];

  const managed = await startManagedDaemon({
    gladys,
    adminClientKey: '',
    saveAdminClientKey: async () => {},
  });

  // A container running with a key we do not know is a daemon nobody can
  // authenticate against: only a start with the new env fixes it.
  const start = gladys.calls.find((call) => call.method === 'startContainer');
  assert.equal(start.env[ADMIN_KEY_ENV], managed.admin_client_key);
});

test('a host API that cannot say whether the daemon runs still starts it', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => {
    throw apiError(500, 'host API down');
  };

  await startManagedDaemon({ gladys, adminClientKey: 'k', saveAdminClientKey: async () => {} });

  assert.ok(gladys.calls.some((call) => call.method === 'startContainer'));
});

test('a blank stored key is treated as no key at all', async () => {
  const gladys = createFakeGladys();
  const saved = [];

  const managed = await startManagedDaemon({
    gladys,
    adminClientKey: '   ',
    saveAdminClientKey: async (key) => saved.push(key),
  });

  assert.match(managed.admin_client_key, /^[0-9a-f]{64}$/);
  assert.deepEqual(saved, [managed.admin_client_key]);
});

test('generated keys are unique', () => {
  const keys = new Set(Array.from({ length: 50 }, () => generateAdminClientKey()));
  assert.equal(keys.size, 50);
});

test('a failing start propagates, so the caller can report it in the UI', async () => {
  const gladys = createFakeGladys({ startContainerError: apiError(500, 'image pull failed') });

  await assert.rejects(
    startManagedDaemon({ gladys, adminClientKey: 'k', saveAdminClientKey: async () => {} }),
    /image pull failed/,
  );
});

test('the daemon volumes are created writable, whoever the container runs as', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'olvid-volumes-'));

  await prepareDaemonVolumes({ dataDir });

  for (const volume of [...DAEMON_VOLUMES, DAEMON_TMP_DIR]) {
    const path = join(dataDir, DAEMON_CONTAINER_NAME, volume);
    // The daemon writes its cryptographic seeds under <data>/security on the
    // first start, and exits when it cannot: the folder must not belong to a
    // user the container may not be.
    assert.equal((await stat(path)).mode & 0o777, 0o777, `${volume} must be writable by all`);
  }
});

test('a daemon data folder holding only what the integration prepared is reported as not persisted', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'olvid-persist-'));
  await prepareDaemonVolumes({ dataDir });

  // The daemon answers, yet nothing of it landed in the integration folder:
  // /daemon/data lives inside the container and dies with it.
  assert.equal(await checkDaemonDataPersisted({ dataDir }), DATA_NOT_PERSISTED_MESSAGE);
});

test('a daemon data folder the daemon wrote in is persisted', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'olvid-persist-'));
  await prepareDaemonVolumes({ dataDir });
  await mkdir(join(dataDir, DAEMON_CONTAINER_NAME, DAEMON_VOLUMES[0], 'security'));

  assert.equal(await checkDaemonDataPersisted({ dataDir }), null);
});

test('a daemon data folder that cannot be read is not reported as lost', async () => {
  const dataDir = join(await mkdtemp(join(tmpdir(), 'olvid-persist-')), 'missing');

  assert.equal(await checkDaemonDataPersisted({ dataDir }), null);
});

test('a data folder that cannot be prepared never blocks the start', async () => {
  const gladys = createFakeGladys();
  // A regular file where a folder is expected: every mkdir under it fails.
  const blocked = join(await mkdtemp(join(tmpdir(), 'olvid-')), 'not-a-folder');
  await writeFile(blocked, '');

  await prepareDaemonVolumes({ dataDir: blocked });
  await startManagedDaemon({ gladys, adminClientKey: 'k', saveAdminClientKey: async () => {} });

  assert.ok(gladys.calls.some((call) => call.method === 'startContainer'));
});

test('a stopped daemon container is named in the status, not just "unreachable"', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'exited' }];
  const watch = createDaemonContainerWatch({ gladys });

  const message = await watch();

  assert.match(message.en, /exited/);
  assert.match(message.fr, /logs/);
});

test('a running daemon container explains nothing: the reason is elsewhere', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'running' }];

  assert.equal(await createDaemonContainerWatch({ gladys })(), null);
});

test('the container state is not re-read on every retry', async () => {
  const gladys = createFakeGladys();
  let reads = 0;
  gladys.getContainers = async () => {
    reads += 1;
    return [{ name: DAEMON_CONTAINER_NAME, status: 'exited' }];
  };
  let clock = 1_000;
  const watch = createDaemonContainerWatch({ gladys, now: () => clock, intervalMs: 30_000 });

  await watch();
  clock += 5_000;
  const cached = await watch();
  assert.equal(reads, 1, 'a retry every 5 s must not read the state every 5 s');
  assert.match(cached.en, /exited/, 'the known state is still reported meanwhile');

  clock += 30_000;
  await watch();
  assert.equal(reads, 2);
});

test('a stopped daemon container is started back up, not just reported', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'stopped' }];
  const restarts = [];
  const watch = createDaemonContainerWatch({
    gladys,
    restartDaemon: async () => restarts.push('restart'),
  });

  const message = await watch();

  assert.equal(restarts.length, 1, 'a daemon that stayed down is nobody else to start back up');
  assert.match(message.en, /starting it back up/);
  assert.match(message.fr, /redémarrage en cours/);
});

test('a daemon container the supervisor is already driving is left alone', async () => {
  const gladys = createFakeGladys();
  const restarts = [];
  const restartDaemon = async () => restarts.push('restart');

  for (const status of ['restarting', 'created', 'paused']) {
    gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status }];
    await createDaemonContainerWatch({ gladys, restartDaemon })();
  }

  assert.deepEqual(restarts, [], 'a transient state is not ours to race');
});

test('a daemon that crashes in a loop is not restarted on every check', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'exited' }];
  const restarts = [];
  let clock = 1_000;
  const watch = createDaemonContainerWatch({
    gladys,
    restartDaemon: async () => restarts.push(clock),
    now: () => clock,
    intervalMs: 30_000,
    restartIntervalMs: 60_000,
  });

  await watch();
  clock += 30_000;
  await watch();
  assert.deepEqual(restarts, [1_000], 'the supervisor restarts crashes: no need to race it');

  clock += 30_000;
  await watch();
  assert.deepEqual(restarts, [1_000, 61_000]);
});

test('a restart that fails is reported as a container that is still down', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => [{ name: DAEMON_CONTAINER_NAME, status: 'exited' }];
  const watch = createDaemonContainerWatch({
    gladys,
    restartDaemon: async () => {
      throw apiError(500, 'image pull failed');
    },
  });

  const message = await watch();

  assert.match(message.en, /stopped \(exited\)/);
  assert.doesNotMatch(message.en, /starting it back up/);
});

test('a host API that cannot answer never hides the connection error', async () => {
  const gladys = createFakeGladys();
  gladys.getContainers = async () => {
    throw apiError(500, 'host API down');
  };

  assert.equal(await createDaemonContainerWatch({ gladys })(), null);
});

test('describeContainerError names the two situations a user can act on', () => {
  const tooOld = describeContainerError(apiError(404, 'unknown container'));
  assert.match(tooOld.en, /Update Gladys/);
  assert.match(tooOld.fr, /Mettez Gladys à jour/);

  const other = describeContainerError(new Error('image pull failed'));
  assert.match(other.en, /image pull failed/);
  assert.match(other.fr, /image pull failed/);
});
