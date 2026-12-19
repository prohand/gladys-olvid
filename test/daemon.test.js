import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeConfig } from '../src/config.js';
import {
  IDENTITY_LOST_MESSAGE,
  OlvidDaemon,
  describeOlvidError,
  reconnectDelay,
  retentionSeconds,
  withTimeout,
} from '../src/olvid/daemon.js';
import { encodeContactKey, encodeDiscussionCode } from '../src/olvid/identifiers.js';
import { createFakeOlvid, fakeContact, fakeGroup } from './helpers/fakeOlvid.js';

// A fresh configuration per test: a session stores the client key it mints in
// its own copy, so a shared object would leak state from one test to the next.
const config = (overrides = {}) =>
  normalizeConfig({
    daemon_url: 'http://olvid:50051',
    admin_client_key: 'admin-key',
    ...overrides,
  });

// The contact key Gladys sees: base64url of the bytes identifier the fake
// daemon derives from the contact id (see createFakeOlvid).
const contactKeyOf = (id) => encodeContactKey(new Uint8Array([0, id]));

function build(olvid, overrides = {}) {
  const received = [];
  const statuses = [];
  const savedKeys = [];
  const daemon = new OlvidDaemon({
    onIncomingMessage: async (message) => received.push(message),
    onConnectionChange: async (connected, message) => statuses.push({ connected, message }),
    saveClientKey: async (key) => savedKeys.push(key),
    createClient: olvid.createClient,
    createAdminClient: olvid.createAdminClient,
    ...overrides,
  });
  return { daemon, received, statuses, savedKeys };
}

test('an empty daemon is provisioned: profile, client key, invitation settings', async () => {
  const olvid = createFakeOlvid();
  const { daemon, savedKeys, statuses } = build(olvid);

  await daemon.start(config());

  assert.equal(olvid.state.identities.length, 1);
  assert.equal(olvid.state.identities[0].displayName, 'Gladys Assistant');
  assert.deepEqual(savedKeys, ['key-gladys-assistant-1']);
  assert.equal(olvid.adminClient.currentIdentityId, 1);
  assert.equal(olvid.state.settings.invitation.autoAcceptInvitation, true);
  assert.equal(
    olvid.state.settings.invitation.autoAcceptGroup,
    false,
    'a bot never joins a group on its own',
  );
  assert.equal(olvid.state.settings.messageRetention.existenceDuration, 30n * 24n * 3600n);
  assert.equal(olvid.state.settings.messageRetention.cleanLockedDiscussions, true);
  assert.deepEqual(statuses, [{ connected: true, message: undefined }]);

  await daemon.stop();
});

test('a client key of the user opens its profile without any admin key', async () => {
  // #42: someone who created a profile on their own daemon only hands over the
  // client key of that profile. It names the profile: no listing, no creation,
  // no key minted — and no admin client at all.
  const olvid = createFakeOlvid({
    identities: [
      { id: 1n, displayName: 'Someone else' },
      { id: 3n, displayName: 'Maison' },
    ],
    clientKeys: [{ name: 'mine', identityId: 3n, key: 'my-client-key' }],
  });
  const { daemon, savedKeys, statuses } = build(olvid);

  await daemon.start(
    config({
      daemon_mode: 'external',
      admin_client_key: '',
      external_client_key: 'my-client-key',
      identity_id: 1,
    }),
  );

  assert.equal(olvid.state.adminClientsBuilt, 0);
  assert.equal(olvid.state.clientKey, 'my-client-key');
  assert.equal(daemon.identity.displayName, 'Maison');
  assert.deepEqual(savedKeys, [], "the key is the user's: nothing to store");
  assert.equal(olvid.state.identities.length, 2, 'no profile created');
  assert.deepEqual(olvid.state.detailsUpdates, [], 'an existing profile keeps its name');
  assert.equal(olvid.state.settings.invitation.autoAcceptInvitation, true);
  assert.deepEqual(statuses, [{ connected: true, message: undefined }]);

  await daemon.stop();
});

test('a client key that does not authenticate is reported, and its client stopped', async () => {
  const olvid = createFakeOlvid({ identities: [{ id: 3n, displayName: 'Maison' }] });
  olvid.client.authenticationTest = async () => {
    const error = new Error('invalid client key');
    error.code = 'unauthenticated';
    throw error;
  };
  const { daemon, statuses } = build(olvid);

  await daemon.start(config({ daemon_mode: 'external', external_client_key: 'wrong' }));

  assert.equal(daemon.connected, false);
  assert.equal(olvid.state.adminClientsBuilt, 0, 'the admin key is never a fallback');
  assert.ok(olvid.state.clients.every((client) => client.stopped));
  assert.match(statuses.at(-1).message.en, /invalid client key/);

  await daemon.stop();
});

test('turning automatic acceptance off is pushed to the Olvid profile', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  await daemon.start(config());
  assert.equal(olvid.state.settings.invitation.autoAcceptInvitation, true);

  await daemon.updateSettings(config({ auto_accept_invitations: false }));

  assert.equal(olvid.state.settings.invitation.autoAcceptInvitation, false);
  assert.equal(olvid.state.settings.invitation.autoAcceptOneToOne, false);
  assert.equal(
    daemon.config.client_key,
    'key-gladys-assistant-1',
    'the minted key survives a configuration update',
  );

  await daemon.stop();
});

test('reconnection retries steadily while the daemon boots, then backs off', async () => {
  // A daemon Gladys just started answers "unavailable" for a while: the first
  // minute of retries stays short, so the user does not wait minutes for a
  // daemon that came up in thirty seconds.
  assert.equal(reconnectDelay(1), 5_000);
  assert.equal(reconnectDelay(12), 5_000);
  // Past that, a failure looks durable: back off, up to the five-minute cap.
  assert.equal(reconnectDelay(13), 10_000);
  assert.equal(reconnectDelay(14), 20_000);
  assert.equal(reconnectDelay(19), 300_000);
  assert.equal(reconnectDelay(500), 300_000);
});

test('a configuration update never drops the daemon the session is talking to', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  // The managed daemon: its address and admin key are resolved when Gladys
  // starts the container, not typed by the user — so they are absent from the
  // configuration the Configuration screen sends back.
  await daemon.start(config({ daemon_url: 'http://olvid-daemon:50051' }));

  await daemon.updateSettings(normalizeConfig({ profile_first_name: 'Maison' }));

  assert.equal(daemon.config.daemon_url, 'http://olvid-daemon:50051');
  assert.equal(daemon.config.admin_client_key, 'admin-key');
  assert.equal(daemon.config.profile_first_name, 'Maison');

  await daemon.stop();
});

test('an existing Gladys client key is reused instead of piling up new ones', async () => {
  const olvid = createFakeOlvid({
    identities: [{ id: 4n, displayName: 'Maison' }],
    clientKeys: [{ name: 'gladys-assistant', identityId: 4n, key: 'existing-key' }],
  });
  const { daemon, savedKeys } = build(olvid);

  await daemon.start(config());

  assert.deepEqual(savedKeys, ['existing-key']);
  assert.equal(olvid.state.clientKeys.length, 1);

  await daemon.stop();
});

test('an unknown profile number is reported instead of silently using another one', async () => {
  const olvid = createFakeOlvid({ identities: [{ id: 1n, displayName: 'Maison' }] });
  const { daemon, statuses } = build(olvid);

  await daemon.start(config({ identity_id: 9 }));

  assert.equal(daemon.connected, false);
  assert.equal(statuses.at(-1).connected, false);
  assert.match(statuses.at(-1).message.fr, /profil Olvid #9|no Olvid profile #9/);

  await daemon.stop();
});

test('a message of a one-to-one discussion is routed with a stable contact id', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon, received } = build(olvid);
  await daemon.start(config());

  await olvid.emitMessage(john.message('turn on the light'));

  assert.equal(received.length, 1);
  assert.equal(received[0].contactKey, contactKeyOf(7));
  assert.equal(received[0].contactName, 'John');
  assert.equal(received[0].text, 'turn on the light');
  assert.equal(received[0].receivedAt.toISOString(), '2026-01-02T02:54:05.000Z');

  await daemon.stop();
});

test('our own messages and group discussions never reach Gladys', async () => {
  const john = fakeContact(7, 'John');
  const group = {
    id: 900n,
    title: 'Family',
    identifier: { case: 'groupId', value: 3n },
  };
  const olvid = createFakeOlvid({
    contacts: [john.contact],
    discussions: [john.discussion, group],
  });
  const { daemon, received } = build(olvid);
  await daemon.start(config());

  await olvid.emitMessage(john.message('sent by us', { senderId: 0n }));
  await olvid.emitMessage(john.message('from the group', { discussionId: group.id }));

  assert.equal(received.length, 0);

  await daemon.stop();
});

test('messages received while offline are replayed, oldest first', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({
    contacts: [john.contact],
    discussions: [john.discussion],
    unreadMessages: [
      john.message('second', { timestamp: 2000n }),
      john.message('first', { timestamp: 1000n }),
      john.message('ours', { timestamp: 1500n, senderId: 0n }),
    ],
  });
  const { daemon, received } = build(olvid);

  await daemon.start(config());

  assert.deepEqual(
    received.map((message) => message.text),
    ['first', 'second'],
  );

  await daemon.stop();
});

test('a contact met after the connection is cached from the notification', async () => {
  const jane = fakeContact(9, 'Jane');
  const olvid = createFakeOlvid({ discussions: [jane.discussion] });
  const { daemon, received } = build(olvid);
  await daemon.start(config());

  olvid.state.contacts.push(jane.contact);
  await olvid.emitContact(jane.contact);
  await olvid.emitMessage(jane.message('hello'));

  assert.equal(received[0].contactKey, contactKeyOf(9));

  await daemon.stop();
});

test('sending a long answer splits it into several Olvid messages', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);
  await daemon.start(config());

  await daemon.sendMessage(contactKeyOf(7), { text: 'a'.repeat(8000) });

  assert.equal(olvid.state.sentMessages.length, 3);
  assert.ok(olvid.state.sentMessages.every((message) => message.discussionId === 700n));

  await daemon.stop();
});

test('an image from Gladys is attached to the first message', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);
  await daemon.start(config());

  await daemon.sendMessage(contactKeyOf(7), {
    text: 'Someone is at the door',
    file: `image/jpg;base64,${Buffer.from('jpeg').toString('base64')}`,
  });

  assert.equal(olvid.state.sentMessages.length, 1);
  const [sent] = olvid.state.sentMessages;
  assert.equal(sent.body, 'Someone is at the door');
  assert.equal(sent.attachments[0].filename, 'gladys.jpg');

  await daemon.stop();
});

test('sending to a contact the cache ignores refreshes it once before failing', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ discussions: [john.discussion] });
  const { daemon } = build(olvid);
  await daemon.start(config());

  // The contact appeared on the daemon while we were not listening.
  olvid.state.contacts.push(john.contact);
  await daemon.sendMessage(contactKeyOf(7), { text: 'hello' });
  assert.equal(olvid.state.sentMessages.length, 1);

  await assert.rejects(
    () => daemon.sendMessage(contactKeyOf(42), { text: 'hello' }),
    /unknown Olvid contact/,
  );

  await daemon.stop();
});

test('the SAS code is applied to the only invitation waiting for one', async () => {
  const olvid = createFakeOlvid({
    invitations: [
      { id: 3n, status: 4, displayName: 'John', sas: '9876' },
      { id: 4n, status: 2, displayName: 'Jane', sas: '' },
    ],
  });
  const { daemon } = build(olvid);
  await daemon.start(config());

  const target = await daemon.submitSas({ sas: '1234' });

  assert.equal(target.id, 3n);
  assert.deepEqual(olvid.state.sasSubmitted, { invitationId: 3n, sas: '1234' });

  const invitations = await daemon.listInvitations();
  assert.deepEqual(
    invitations.map((invitation) => invitation.waitsForSas),
    [true, false],
  );
  assert.equal(invitations[0].status, 'INVITATION_WAIT_YOU_FOR_SAS_EXCHANGE');

  await daemon.stop();
});

test('an ambiguous or malformed SAS submission is refused', async () => {
  const olvid = createFakeOlvid({
    invitations: [
      { id: 3n, status: 4, displayName: 'John', sas: '1111' },
      { id: 5n, status: 4, displayName: 'Jane', sas: '2222' },
    ],
  });
  const { daemon } = build(olvid);
  await daemon.start(config());

  await assert.rejects(() => daemon.submitSas({ sas: '12' }), /4 digits/);
  await assert.rejects(() => daemon.submitSas({ sas: '1234' }), /invitation number/);
  await assert.rejects(() => daemon.submitSas({ sas: '1234', invitationId: 42 }), /no pending/);

  const target = await daemon.submitSas({ sas: '1234', invitationId: 5 });
  assert.equal(target.displayName, 'Jane');

  await daemon.stop();
});

test('pending invitations can be accepted by hand, but never a group one', async () => {
  const olvid = createFakeOlvid({
    invitations: [
      { id: 1n, status: 1, displayName: 'John', sas: '' },
      { id: 2n, status: 10, displayName: 'Jane', sas: '' },
      { id: 3n, status: 11, displayName: 'Family group', sas: '' },
      { id: 4n, status: 4, displayName: 'Bob', sas: '4242' },
    ],
  });
  const { daemon } = build(olvid);
  await daemon.start(config());

  const accepted = await daemon.acceptPendingInvitations();

  assert.deepEqual(accepted, ['John', 'Jane']);
  assert.deepEqual(olvid.state.accepted, [1n, 2n]);

  await daemon.stop();
});

test('describeStatus reports what the Configuration screen shows', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({
    identities: [{ id: 2n, displayName: 'Maison' }],
    contacts: [john.contact],
    discussions: [john.discussion],
  });
  const { daemon } = build(olvid);
  // An own daemon: its profile keeps the name it already has.
  await daemon.start(config({ daemon_mode: 'external' }));

  assert.deepEqual(await daemon.describeStatus(), {
    version: '2.0.1',
    profile: 'Maison',
    identityId: 2,
    contacts: 1,
    pendingInvitations: 0,
  });

  await daemon.stop();
});

test('a broken notification stream tears the session down and reports it', async () => {
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid);
  await daemon.start(config());

  olvid.breakStream(new Error('[unavailable] daemon is gone'));

  assert.equal(daemon.connected, false);
  assert.equal(olvid.state.stopped, true);
  assert.equal(statuses.at(-1).connected, false);
  assert.match(statuses.at(-1).message.en, /Connection to the Olvid daemon lost/);

  await daemon.stop();
});

test('a client that stopped itself is noticed without waiting for the health check', async () => {
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid);
  await daemon.start(config());

  // @olvid/bot-node answers a gRPC connection error by stopping the client and
  // returning, WITHOUT calling our endCallback: nothing but the abort of its
  // callbacks says the session is dead. Missing it leaves a client that is
  // "connected" and receives nothing until the next ping, up to a minute later.
  olvid.stopClientItself();

  assert.equal(daemon.connected, false);
  assert.equal(statuses.at(-1).connected, false);
  assert.match(statuses.at(-1).message.en, /Connection to the Olvid daemon lost/);

  await daemon.stop();
});

test('a teardown of ours is not mistaken for a connection loss', async () => {
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid);
  await daemon.start(config());
  const before = statuses.length;

  // stop() stops the client too, which aborts the very same callbacks: a
  // session we closed on purpose must not schedule a reconnection.
  await daemon.stop();

  assert.equal(olvid.state.stopped, true);
  assert.equal(statuses.length, before, 'closing the session reports nothing');
  assert.equal(daemon.reconnectTimer, null);
});

test('an action refuses to run when the session is closed', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);

  await assert.rejects(() => daemon.getInvitationLink(), /not connected/);
  await assert.rejects(() => daemon.acceptPendingInvitations(), /not connected/);
});

test('a message sent while the session is down waits, then leaves on reconnection', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);

  // A scene notifying the user during the ten seconds the daemon takes to
  // restart: the message used to be dropped, and nobody ever knew.
  await daemon.sendMessage(contactKeyOf(7), { text: 'the garage door is open' });
  assert.deepEqual(olvid.state.sentMessages, []);

  await daemon.start(config());

  assert.deepEqual(
    olvid.state.sentMessages.map((message) => message.body),
    ['the garage door is open'],
  );

  await daemon.stop();
});

test('the outbox keeps neither stale news nor an unbounded backlog', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);
  const contactKey = contactKeyOf(7);

  // More than the outbox holds: the oldest go, the most recent stay.
  for (let i = 0; i < 25; i += 1) {
    await daemon.sendMessage(contactKey, { text: `message ${i}` });
  }
  assert.equal(daemon.outbox.length, 20);
  assert.equal(daemon.outbox[0].message.text, 'message 5');

  // A notification nobody could receive for minutes is not worth sending: the
  // scene that raised it has moved on.
  daemon.outbox[0].queuedAt -= 600_000;

  await daemon.start(config());

  assert.equal(olvid.state.sentMessages.length, 19);
  assert.equal(olvid.state.sentMessages[0].body, 'message 6');
  assert.deepEqual(daemon.outbox, []);

  await daemon.stop();
});

test('a message that cannot be delivered never blocks the ones behind it', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);

  await daemon.sendMessage('a-contact-nobody-knows', { text: 'lost' });
  await daemon.sendMessage(contactKeyOf(7), { text: 'delivered' });

  await daemon.start(config());

  assert.deepEqual(
    olvid.state.sentMessages.map((message) => message.body),
    ['delivered'],
  );

  await daemon.stop();
});

test('describeOlvidError surfaces the low-level code', () => {
  const error = new Error('fetch failed');
  error.code = 'ECONNREFUSED';
  assert.equal(describeOlvidError(error), 'fetch failed (ECONNREFUSED)');
  assert.equal(describeOlvidError(new Error('[unavailable] boom')), '[unavailable] boom');
  assert.equal(describeOlvidError(null), 'unknown error');
});

test('the message retention delay is pushed to the Olvid profile', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  await daemon.start(config({ message_retention_days: 7 }));
  assert.equal(olvid.state.settings.messageRetention.existenceDuration, 7n * 24n * 3600n);

  await daemon.updateSettings(config({ message_retention_days: 0 }));

  assert.equal(olvid.state.settings.messageRetention.existenceDuration, 0n, '0 keeps everything');
  await daemon.stop();
});

test('retentionSeconds turns days into seconds, and anything else into 0', () => {
  assert.equal(retentionSeconds(30), 2592000);
  assert.equal(retentionSeconds(0), 0);
  assert.equal(retentionSeconds(-3), 0);
  assert.equal(retentionSeconds(undefined), 0);
});

test('a stored client key of another profile is not reused', async () => {
  const olvid = createFakeOlvid({
    identities: [
      { id: 1n, displayName: 'Old' },
      { id: 2n, displayName: 'New' },
    ],
    clientKeys: [{ name: 'gladys-assistant', identityId: 1n, key: 'key-of-profile-1' }],
  });
  const { daemon, savedKeys } = build(olvid);

  await daemon.start(
    config({ daemon_mode: 'external', identity_id: 2, client_key: 'key-of-profile-1' }),
  );

  assert.equal(daemon.identity.displayName, 'New');
  assert.deepEqual(savedKeys, ['key-gladys-assistant-2']);
  assert.equal(daemon.config.client_key, 'key-gladys-assistant-2');
  await daemon.stop();
});

test('a connection attempt replaced by a new start never installs its client', async () => {
  const { contact, discussion, message } = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [contact], discussions: [discussion] });
  const { daemon, received, statuses } = build(olvid);

  // The first attempt waits on a daemon that is still booting…
  let release;
  olvid.state.adminAuthGate = new Promise((resolve) => (release = resolve));
  const first = daemon.start(config());
  // …while the Gladys WebSocket reconnects and starts the session again.
  const second = daemon.start(config());
  release();
  await Promise.all([first, second]);

  assert.equal(daemon.connected, true);
  assert.deepEqual(
    statuses.map((status) => status.connected),
    [true],
    'one session reported, no stale "unreachable" over it',
  );
  await olvid.emitMessage(message('hello'));
  assert.equal(received.length, 1);
  await daemon.stop();
});

// A daemon gone without closing the connection: the call never settles.
const never = () => new Promise(() => {});

test('a ping the daemon never answers tears the session down', async () => {
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid, { rpcTimeoutMs: 20 });
  await daemon.start(config());
  assert.equal(daemon.connected, true);

  // A remote daemon powered off: no RST, no error, the ping just hangs.
  olvid.client.ping = never;
  await daemon.checkHealth();

  assert.equal(daemon.connected, false);
  assert.equal(statuses.at(-1).connected, false);
  assert.match(statuses.at(-1).message.en, /Connection to the Olvid daemon lost/);
  await daemon.stop();
});

test('a connection attempt the daemon never answers fails and is retried', async () => {
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid, { rpcTimeoutMs: 20 });
  olvid.adminClient.authenticationAdminTest = never;

  await daemon.start(config());

  assert.equal(daemon.connected, false);
  assert.match(statuses.at(-1).message.en, /no answer from the Olvid daemon within/);
  assert.notEqual(daemon.reconnectTimer, null, 'the next attempt is scheduled');
  assert.equal(olvid.state.adminClientsStopped, olvid.state.adminClientsBuilt);
  await daemon.stop();
});

test('a send the daemon never answers fails instead of blocking the notification', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid, { rpcTimeoutMs: 20 });
  await daemon.start(config());

  olvid.client.messageSend = never;

  await assert.rejects(
    () => daemon.sendMessage(contactKeyOf(7), { text: 'hello' }),
    /no answer from the Olvid daemon within/,
  );
  await daemon.stop();
});

test('a late ping failure never tears down the session that replaced it', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  await daemon.start(config());

  let fail;
  olvid.client.ping = () => new Promise((_, reject) => (fail = reject));
  const health = daemon.checkHealth();
  delete olvid.client.ping;
  await daemon.start(config());
  fail(new Error('[unavailable] the old connection died'));
  await health;

  assert.equal(daemon.connected, true);
  await daemon.stop();
});

test('a managed daemon that lost the profile of Gladys gets a new one, and the user is told', async () => {
  // A key minted on a previous run, but the daemon came back empty: its data
  // folder did not survive the recreation of the container.
  const olvid = createFakeOlvid();
  const { daemon, statuses } = build(olvid);

  await daemon.start(config({ client_key: 'key-of-the-lost-profile' }));

  assert.equal(olvid.state.identities.length, 1, 'a new profile, or Gladys stays unreachable');
  assert.equal(daemon.connected, true);
  assert.deepEqual(statuses.at(-1), { connected: true, message: IDENTITY_LOST_MESSAGE });
  await daemon.stop();
});

test('a first provisioning, or an empty daemon of their own, is not a lost profile', async () => {
  for (const overrides of [{}, { daemon_mode: 'external', client_key: 'key-of-another-daemon' }]) {
    const olvid = createFakeOlvid();
    const { daemon, statuses } = build(olvid);

    await daemon.start(config(overrides));

    assert.deepEqual(statuses.at(-1), { connected: true, message: undefined });
    await daemon.stop();
  }
});

test('every client built for a session is stopped once unused', async () => {
  const olvid = createFakeOlvid({
    identities: [{ id: 1n, displayName: 'Maison' }],
    clientKeys: [{ name: 'gladys-assistant', identityId: 1n, key: 'key-1' }],
  });
  const { daemon } = build(olvid);

  // The stored key is checked with a client of its own, then the session
  // client is built: the admin client and the checking client are not needed.
  await daemon.start(config({ client_key: 'key-1' }));
  assert.equal(olvid.state.adminClientsStopped, olvid.state.adminClientsBuilt);
  assert.deepEqual(
    olvid.state.clients.map((client) => client.stopped),
    [true, false],
  );

  await daemon.stop();
  assert.ok(olvid.state.clients.every((client) => client.stopped));
});

test('a client whose authentication fails is stopped', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  olvid.client.authenticationTest = async () => {
    throw new Error('[unauthenticated] bad key');
  };

  await daemon.start(config());

  assert.equal(daemon.connected, false);
  assert.ok(olvid.state.clients.length > 0);
  assert.ok(olvid.state.clients.every((client) => client.stopped));
  assert.equal(olvid.state.adminClientsStopped, olvid.state.adminClientsBuilt);
  await daemon.stop();
});

test('an unknown contact refreshes the contact cache at most once a minute', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  let now = 1_000_000;
  const { daemon } = build(olvid, { now: () => now });
  await daemon.start(config());
  const listings = olvid.state.contactListCalls;

  // A Gladys link to a contact deleted in Olvid, notified over and over.
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(
      () => daemon.sendMessage(contactKeyOf(42), { text: 'alert' }),
      /unknown Olvid contact/,
    );
  }
  assert.equal(olvid.state.contactListCalls, listings + 1);

  now += 60_000;
  await assert.rejects(
    () => daemon.sendMessage(contactKeyOf(42), { text: 'alert' }),
    /unknown Olvid contact/,
  );
  assert.equal(olvid.state.contactListCalls, listings + 2);
  await daemon.stop();
});

test('withTimeout passes an answer through and rejects a silence', async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 'answer', 50), 42);
  await assert.rejects(
    () => withTimeout(never(), 'ping', 10),
    (error) => {
      assert.equal(error.code, 'ETIMEDOUT');
      assert.match(error.message, /\(ping\)/);
      return true;
    },
  );
});

// --- Profile name and photo ---------------------------------------------------

test('the managed daemon profile takes the name of the Configuration screen', async () => {
  const olvid = createFakeOlvid({
    identities: [
      {
        id: 1n,
        displayName: 'Gladys Assistant',
        details: { firstName: 'Gladys', lastName: 'Assistant', company: 'Home' },
      },
    ],
  });
  const { daemon } = build(olvid);

  await daemon.start(config({ profile_first_name: 'Maison', profile_last_name: 'Dupont' }));

  assert.equal(olvid.state.detailsUpdates.length, 1);
  assert.equal(olvid.state.identities[0].displayName, 'Maison Dupont');
  assert.equal(olvid.state.identities[0].details.company, 'Home', 'other details are kept');
  assert.equal(daemon.identity.displayName, 'Maison Dupont');

  // Already in line: nothing to send on the next connection.
  await daemon.start(config({ profile_first_name: 'Maison', profile_last_name: 'Dupont' }));
  assert.equal(olvid.state.detailsUpdates.length, 1);

  await daemon.stop();
});

test('the profile of an own daemon is only renamed after a change of the form', async () => {
  const olvid = createFakeOlvid({
    identities: [
      { id: 1n, displayName: 'Ma Maison', details: { firstName: 'Ma', lastName: 'Maison' } },
    ],
  });
  const { daemon } = build(olvid);

  // Its profile predates the integration: the defaults of the form must not
  // replace its name on the first connection.
  await daemon.start(config({ daemon_mode: 'external' }));
  assert.equal(olvid.state.detailsUpdates.length, 0);
  assert.equal(olvid.state.identities[0].displayName, 'Ma Maison');

  await daemon.updateSettings(config({ daemon_mode: 'external', profile_first_name: 'Maison' }));

  assert.equal(olvid.state.identities[0].displayName, 'Maison Assistant');

  await daemon.stop();
});

test('a name changed while the session is down is applied once it is back', async () => {
  const olvid = createFakeOlvid({
    identities: [
      { id: 1n, displayName: 'Ma Maison', details: { firstName: 'Ma', lastName: 'Maison' } },
    ],
  });
  const { daemon } = build(olvid);
  await daemon.start(config({ daemon_mode: 'external' }));
  daemon.teardownSession();

  await daemon.updateSettings(config({ daemon_mode: 'external', profile_first_name: 'Maison' }));
  assert.equal(olvid.state.detailsUpdates.length, 0);

  await daemon.connectWithRetry();

  assert.equal(olvid.state.identities[0].displayName, 'Maison Assistant');
  assert.equal(daemon.profileNamePending, false);

  await daemon.stop();
});

test('a failed rename leaves the session open', async () => {
  const olvid = createFakeOlvid({
    identities: [{ id: 1n, displayName: 'Old', details: { firstName: 'Old' } }],
  });
  olvid.client.identityUpdateDetails = async () => {
    throw new Error('[permission_denied] nope');
  };
  const { daemon, statuses } = build(olvid);

  await daemon.start(config());

  assert.equal(daemon.connected, true);
  assert.deepEqual(statuses, [{ connected: true, message: undefined }]);

  await daemon.stop();
});

test('the profile photo goes through a temporary file, removed afterwards', async () => {
  const { mkdtemp, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const photoDir = join(await mkdtemp(join(tmpdir(), 'olvid-photo-')), 'tmp');
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid, { photoDir });
  await daemon.start(config());
  const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7]);

  await daemon.setProfilePhoto({ payload, extension: 'png' });

  assert.deepEqual(olvid.state.photo.payload, payload);
  assert.equal(olvid.state.photo.filePath, join(photoDir, 'profile-photo.png'));
  assert.deepEqual(await readdir(photoDir), [], 'the temporary file is removed');

  await daemon.removeProfilePhoto();
  assert.equal(olvid.state.photo, null);

  await daemon.stop();
});

test('a photo the daemon acknowledges without keeping it is reported as a failure', async () => {
  const { mkdtemp, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const photoDir = join(await mkdtemp(join(tmpdir(), 'olvid-photo-')), 'tmp');
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid, { photoDir });
  await daemon.start(config());
  olvid.state.dropPhoto = true;

  await assert.rejects(
    daemon.setProfilePhoto({ payload: new Uint8Array([0xff, 0xd8, 0xff, 1]), extension: 'jpg' }),
    /accepted the photo but did not keep it/,
  );
  assert.deepEqual(await readdir(photoDir), [], 'the temporary file is removed all the same');

  await daemon.stop();
});

// The Gladys logo, given once to the profile of the managed daemon.
async function withDefaultPhoto(olvid, overrides = {}) {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const photoDir = join(await mkdtemp(join(tmpdir(), 'olvid-photo-')), 'tmp');
  const logo = { payload: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]), extension: 'png' };
  const saved = [];
  const built = build(olvid, {
    photoDir,
    loadDefaultPhoto: async () => logo,
    saveDefaultPhotoApplied: async () => saved.push(true),
    ...overrides,
  });
  return { ...built, logo, saved };
}

test('the managed daemon profile gets the Gladys logo once, when it has no photo', async () => {
  const olvid = createFakeOlvid();
  const { daemon, logo, saved } = await withDefaultPhoto(olvid);

  await daemon.start(config());

  assert.deepEqual(olvid.state.photo.payload, logo.payload);
  assert.deepEqual(saved, [true]);

  // Removed on purpose: it must not come back at the next connection.
  await daemon.removeProfilePhoto();
  await daemon.start(daemon.config);
  assert.equal(olvid.state.photo, null);
  assert.deepEqual(saved, [true]);

  await daemon.stop();
});

test('the Gladys logo never replaces a photo, and is never given twice', async () => {
  const olvid = createFakeOlvid({ identities: [{ id: 1n, displayName: 'Gladys Assistant' }] });
  olvid.state.photo = { filePath: 'mine.jpg', payload: new Uint8Array([1]) };
  const { daemon, saved } = await withDefaultPhoto(olvid);

  await daemon.start(config());

  assert.equal(olvid.state.photo.filePath, 'mine.jpg', 'the photo there is kept');
  assert.deepEqual(saved, [true], 'counts as done');

  // Already given once (stored in Gladys): never again, photo or not.
  const other = createFakeOlvid();
  const again = await withDefaultPhoto(other);
  await again.daemon.start(config({ default_photo_applied: true }));
  assert.equal(other.state.photo, null);
  assert.deepEqual(again.saved, []);

  await daemon.stop();
  await again.daemon.stop();
});

test('the profile of an own daemon never gets the Gladys logo', async () => {
  const olvid = createFakeOlvid({ identities: [{ id: 1n, displayName: 'Ma Maison' }] });
  const { daemon, saved } = await withDefaultPhoto(olvid);

  await daemon.start(config({ daemon_mode: 'external' }));

  assert.equal(olvid.state.photo, null);
  assert.deepEqual(saved, []);

  await daemon.stop();
});

test('a failed default photo leaves the session open, and is tried again', async () => {
  const olvid = createFakeOlvid();
  olvid.state.dropPhoto = true;
  const { daemon, statuses, saved } = await withDefaultPhoto(olvid);

  await daemon.start(config());

  assert.equal(daemon.connected, true);
  assert.deepEqual(statuses, [{ connected: true, message: undefined }]);
  assert.deepEqual(saved, [], 'not recorded: the next connection tries again');

  olvid.state.dropPhoto = false;
  await daemon.start(daemon.config);
  assert.ok(olvid.state.photo);
  assert.deepEqual(saved, [true]);

  await daemon.stop();
});

test('no photo can be set without a session', async () => {
  const { daemon } = build(createFakeOlvid());
  await assert.rejects(
    daemon.setProfilePhoto({ payload: new Uint8Array([1]), extension: 'jpg' }),
    /not connected/,
  );
});

// --- Groups and discussions (scene action "send to an Olvid discussion") ------

// The code the fake daemon gives a discussion (see createFakeOlvid).
const discussionCodeOf = (discussionId) =>
  encodeDiscussionCode(new Uint8Array([1, Number(discussionId)]));

test('joining groups is pushed to the profile only with automatic acceptance', async () => {
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid);
  await daemon.start(config({ accept_group_invitations: true }));
  assert.equal(olvid.state.settings.invitation.autoAcceptGroup, true);

  await daemon.updateSettings(
    config({ accept_group_invitations: true, auto_accept_invitations: false }),
  );
  assert.equal(olvid.state.settings.invitation.autoAcceptGroup, false);

  await daemon.stop();
});

test('a group invitation is accepted by hand once groups are allowed', async () => {
  const olvid = createFakeOlvid({
    invitations: [
      { id: 1n, status: 1, displayName: 'John', sas: '' },
      { id: 3n, status: 11, displayName: 'Family group', sas: '' },
    ],
  });
  const { daemon } = build(olvid);
  await daemon.start(config({ accept_group_invitations: true }));

  assert.deepEqual(await daemon.acceptPendingInvitations(), ['John', 'Family group']);

  await daemon.stop();
});

test('a joined group stays send-only: its messages never reach Gladys', async () => {
  const john = fakeContact(7, 'John');
  const family = fakeGroup(3, 'Family');
  const olvid = createFakeOlvid({
    contacts: [john.contact],
    discussions: [john.discussion, family.discussion],
    groups: [family.group],
  });
  const { daemon, received } = build(olvid);
  await daemon.start(config({ accept_group_invitations: true }));

  await olvid.emitMessage(family.message('!garage open', 7));

  assert.equal(received.length, 0);
  await daemon.stop();
});

test('listDiscussions gives every discussion a stable code, groups first', async () => {
  const john = fakeContact(7, 'John');
  const family = fakeGroup(3, 'Family');
  const news = fakeGroup(4, 'Announcements', { canSend: false });
  const olvid = createFakeOlvid({
    contacts: [john.contact],
    discussions: [john.discussion, family.discussion, news.discussion],
    groups: [family.group, news.group],
  });
  const { daemon } = build(olvid);
  await daemon.start(config());

  const discussions = await daemon.listDiscussions();

  assert.deepEqual(discussions, [
    {
      code: discussionCodeOf(news.discussion.id),
      title: 'Announcements',
      kind: 'group',
      canSend: false,
    },
    { code: discussionCodeOf(family.discussion.id), title: 'Family', kind: 'group', canSend: true },
    { code: discussionCodeOf(john.discussion.id), title: 'John', kind: 'contact', canSend: true },
  ]);
  assert.match(discussions[0].code, /^[0-9a-f]{16}$/);

  await daemon.stop();
});

test('sendToDiscussion posts in a group, the code typed loosely', async () => {
  const family = fakeGroup(3, 'Family');
  const olvid = createFakeOlvid({ discussions: [family.discussion], groups: [family.group] });
  const { daemon } = build(olvid);
  await daemon.start(config());
  const code = discussionCodeOf(family.discussion.id);

  await daemon.sendToDiscussion(` ${code.toUpperCase()} `, { text: 'Washing machine done' });

  assert.deepEqual(olvid.state.sentMessages, [
    { discussionId: family.discussion.id, body: 'Washing machine done', attachments: [] },
  ]);
  await daemon.stop();
});

test('an unknown discussion code fails, listing the discussions at most once a minute', async () => {
  let now = 1_000_000;
  const olvid = createFakeOlvid();
  const { daemon } = build(olvid, { now: () => now });
  await daemon.start(config());

  await assert.rejects(
    daemon.sendToDiscussion('0123456789abcdef', { text: 'x' }),
    /no Olvid discussion/,
  );
  await assert.rejects(
    daemon.sendToDiscussion('0123456789abcdef', { text: 'x' }),
    /no Olvid discussion/,
  );
  assert.equal(olvid.state.discussionListCalls, 1);

  now += 61_000;
  await assert.rejects(daemon.sendToDiscussion('0123456789abcdef', { text: 'x' }));
  assert.equal(olvid.state.discussionListCalls, 2);

  await assert.rejects(daemon.sendToDiscussion('  ', { text: 'x' }), /no Olvid discussion code/);
  await daemon.stop();
});

test('a message for a discussion waits in the outbox while the daemon is down', async () => {
  const family = fakeGroup(3, 'Family');
  const olvid = createFakeOlvid({ discussions: [family.discussion], groups: [family.group] });
  const { daemon } = build(olvid);

  await daemon.sendToDiscussion(discussionCodeOf(family.discussion.id), { text: 'Back soon' });
  assert.equal(daemon.outbox.length, 1);

  await daemon.start(config());

  assert.deepEqual(
    olvid.state.sentMessages.map((m) => [m.discussionId, m.body]),
    [[family.discussion.id, 'Back soon']],
  );
  await daemon.stop();
});

test('listContacts reads the contacts afresh from the daemon', async () => {
  const john = fakeContact(7, 'John');
  const olvid = createFakeOlvid({ contacts: [john.contact], discussions: [john.discussion] });
  const { daemon } = build(olvid);
  await daemon.start(config());
  const listingsBefore = olvid.state.contactListCalls;

  assert.deepEqual(await daemon.listContacts(), [{ contactKey: contactKeyOf(7), name: 'John' }]);
  assert.equal(olvid.state.contactListCalls, listingsBefore + 1);

  await daemon.stop();
});
