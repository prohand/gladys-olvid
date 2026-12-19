import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMAND_TRIGGER_KEY,
  LINK_ATTEMPTS_MAX,
  LINK_ATTEMPTS_WINDOW_MS,
  createLinkAttemptLimiter,
  handleIncomingMessage,
  looksLikeLinkCode,
  refreshContactLanguages,
} from '../src/messaging.js';
import { createCommandHistory } from '../src/commands.js';
import { createFakeDaemon, createFakeGladys } from './helpers/fakeGladys.js';

const CONTACT = 'AQAAAGdlbmVyaWM';

const incoming = (text, overrides = {}) => ({
  contactKey: CONTACT,
  contactName: 'John',
  text,
  attachmentsCount: 0,
  receivedAt: new Date('2026-01-02T03:04:05.000Z'),
  ...overrides,
});

test('looksLikeLinkCode accepts a short code and rejects a sentence', () => {
  assert.equal(looksLikeLinkCode('AB23CD45'), true);
  assert.equal(looksLikeLinkCode('ab23-cd45'), true);
  assert.equal(looksLikeLinkCode('turn on the light'), false);
  assert.equal(looksLikeLinkCode('quelle est la température ?'), false);
  assert.equal(looksLikeLinkCode(''), false);
});

test('a message from a linked contact is published to the brain', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map() },
    incoming('turn on the light'),
  );

  const published = gladys.calls.find((c) => c.method === 'publishMessage');
  assert.equal(published.text, 'turn on the light');
  assert.equal(published.options.createdAt.toISOString(), '2026-01-02T03:04:05.000Z');
  assert.equal(daemon.sent.length, 0, 'nothing is written back: the brain answers');
});

test('an unlinked contact gets the linking instructions, in both languages', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('hello Gladys'));

  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, /not linked/);
  assert.match(daemon.sent[0].text, /pas encore liée?/);
});

test('a valid code links the contact and greets the user in their language', async () => {
  const gladys = createFakeGladys({
    codes: new Map([['AB23CD45', { selector: 'john', first_name: 'John', language: 'fr' }]]),
  });
  const daemon = createFakeDaemon();
  const languages = new Map();

  await handleIncomingMessage({ gladys, daemon, languages }, incoming('AB23CD45'));

  assert.deepEqual(
    gladys.calls.map((c) => c.method),
    ['linkContact'],
    'a plausible code is tried as a code first',
  );
  assert.equal(languages.get(CONTACT), 'fr');
  assert.match(daemon.sent[0].text, /Compte lié à John/);
});

test('a code-looking message from a linked contact still reaches the brain', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('ok'));

  // "ok" is too short to look like a code: straight to the brain.
  assert.deepEqual(
    gladys.calls.map((c) => c.method),
    ['publishMessage'],
  );

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('salon'));
  assert.deepEqual(
    gladys.calls.map((c) => c.method),
    ['publishMessage', 'linkContact', 'publishMessage'],
    'an invalid code falls back to the brain',
  );
  assert.equal(daemon.sent.length, 0);
});

test('an expired code is reported as such, not as an unlinked account', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('AB23CD45'));

  assert.match(daemon.sent[0].text, /invalid or expired/);
});

test('an attachment is acknowledged as ignored, in the language of the user', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();
  const languages = new Map([[CONTACT, 'fr']]);

  await handleIncomingMessage(
    { gladys, daemon, languages },
    incoming('regarde cette photo', { attachmentsCount: 1 }),
  );

  assert.equal(gladys.calls.length, 1);
  assert.match(daemon.sent[0].text, /pièce jointe a été ignorée/);
});

test('an empty message is dropped without calling Gladys', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('   '));

  assert.equal(gladys.calls.length, 0);
  assert.equal(daemon.sent.length, 0);
});

test('a message longer than the Gladys limit is truncated, not rejected', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();

  await handleIncomingMessage({ gladys, daemon, languages: new Map() }, incoming('a'.repeat(5000)));

  assert.equal(gladys.calls[0].text.length, 4096);
});

test('refreshContactLanguages maps the contacts to the language of their user', async () => {
  const gladys = createFakeGladys({
    contacts: [
      { contact_id: CONTACT, contact_name: 'John', user: { first_name: 'John', language: 'fr' } },
      { contact_id: 'other', contact_name: 'Jane', user: { first_name: 'Jane', language: 'en' } },
    ],
  });
  const languages = new Map([['stale', 'fr']]);

  await refreshContactLanguages(gladys, languages);

  assert.deepEqual(
    [...languages.entries()],
    [
      [CONTACT, 'fr'],
      ['other', 'en'],
    ],
  );
});

test('an unlinked contact guessing codes is ignored once over the limit', async () => {
  const gladys = createFakeGladys({
    codes: new Map([['GOODCODE', { selector: 'john', first_name: 'John', language: 'en' }]]),
  });
  const daemon = createFakeDaemon();
  let now = 0;
  const linkAttempts = createLinkAttemptLimiter({ now: () => now });
  const deps = { gladys, daemon, languages: new Map(), linkAttempts };
  const linkCalls = () => gladys.calls.filter((c) => c.method === 'linkContact').length;

  for (let i = 0; i < LINK_ATTEMPTS_MAX; i += 1) {
    await handleIncomingMessage(deps, incoming(`BAD${i}CODE`));
  }
  assert.equal(linkCalls(), LINK_ATTEMPTS_MAX);
  assert.equal(daemon.sent.length, LINK_ATTEMPTS_MAX);
  assert.match(daemon.sent.at(-1).text, /Too many messages without a valid code/);

  // Over the limit: not even the right code is tried, and nothing is answered.
  await handleIncomingMessage(deps, incoming('GOODCODE'));
  await handleIncomingMessage(deps, incoming('hello?'));
  assert.equal(linkCalls(), LINK_ATTEMPTS_MAX);
  assert.equal(daemon.sent.length, LINK_ATTEMPTS_MAX);

  // The window closes: the contact may try again.
  now += LINK_ATTEMPTS_WINDOW_MS;
  await handleIncomingMessage(deps, incoming('GOODCODE'));
  assert.equal(linkCalls(), LINK_ATTEMPTS_MAX + 1);
  assert.match(daemon.sent.at(-1).text, /Account linked to John/);
});

test('the limit never holds back a linked contact', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]) });
  const daemon = createFakeDaemon();
  const linkAttempts = createLinkAttemptLimiter();
  const deps = { gladys, daemon, languages: new Map(), linkAttempts };

  // Short words look like codes: each is tried as one, then published.
  for (let i = 0; i < LINK_ATTEMPTS_MAX * 2; i += 1) {
    await handleIncomingMessage(deps, incoming('ok'));
  }
  assert.equal(
    gladys.calls.filter((c) => c.method === 'publishMessage').length,
    LINK_ATTEMPTS_MAX * 2,
  );
  assert.equal(linkAttempts.isBlocked(CONTACT), false);
});

// --- Olvid commands (scene trigger) ------------------------------------------

const JOHN = { selector: 'john', first_name: 'John', language: 'fr' };
const linkedToJohn = [{ contact_id: CONTACT, contact_name: 'John', user: JOHN }];
// Received just now: an older command is not run (see src/commands.js).
const fresh = () => ({ receivedAt: new Date() });

test('a command of a linked contact fires the scene trigger, not the brain', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]), contacts: linkedToJohn });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!' },
    incoming('!Garage open', fresh()),
  );

  const event = gladys.calls.find((c) => c.method === 'publishSceneEvent');
  assert.equal(event.key, COMMAND_TRIGGER_KEY);
  assert.deepEqual(event.data, {
    command: 'garage',
    arguments: 'open',
    contact_name: 'John',
    user_first_name: 'John',
    user_selector: 'john',
  });
  assert.ok(!gladys.calls.some((c) => c.method === 'publishMessage'), 'never sent to the brain');
  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, /Commande « garage » transmise/);
});

test('a command of an unlinked contact fires nothing and gets the linking instructions', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();
  const linkAttempts = createLinkAttemptLimiter();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), linkAttempts, commandPrefix: '!' },
    incoming('!garage open', fresh()),
  );

  assert.deepEqual(
    gladys.calls.map((c) => c.method),
    ['getContacts'],
  );
  assert.match(daemon.sent[0].text, /not linked/);
  assert.equal(linkAttempts.isBlocked(CONTACT), false, 'counted like any other message');
});

test('a link revoked in Gladys stops the commands, whatever the cache says', async () => {
  // The language cache still knows the contact: the revocation was not notified.
  const languages = new Map([[CONTACT, 'fr']]);
  const gladys = createFakeGladys({ contacts: [] });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages, commandPrefix: '!' },
    incoming('!garage open', fresh()),
  );

  assert.ok(!gladys.calls.some((c) => c.method === 'publishSceneEvent'));
  assert.equal(languages.has(CONTACT), false);
});

test('a blocked unlinked contact gets silence, without a request to Gladys', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();
  const linkAttempts = createLinkAttemptLimiter({ maxAttempts: 1 });
  linkAttempts.record(CONTACT);

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), linkAttempts, commandPrefix: '!' },
    incoming('!garage open', fresh()),
  );

  assert.equal(gladys.calls.length, 0);
  assert.equal(daemon.sent.length, 0);
});

test('a command caught up long after it was sent is not run', async () => {
  const gladys = createFakeGladys({ contacts: linkedToJohn });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!' },
    incoming('!garage open', { receivedAt: new Date(Date.now() - 3_600_000) }),
  );

  assert.ok(!gladys.calls.some((c) => c.method === 'publishSceneEvent'));
  assert.match(daemon.sent[0].text, /reçue trop tard/);
});

test('a failed scene event is reported in the discussion', async () => {
  const gladys = createFakeGladys({ contacts: linkedToJohn, sceneEventError: new Error('429') });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!' },
    incoming('!garage open', fresh()),
  );

  assert.match(daemon.sent[0].text, /n'a pas pu exécuter votre commande/);
});

test('with the commands off, a prefixed message goes to the brain as before', async () => {
  const gladys = createFakeGladys({ linkedContacts: new Set([CONTACT]), contacts: linkedToJohn });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: 'off' },
    incoming('!garage open', fresh()),
  );

  assert.deepEqual(
    gladys.calls.map((c) => c.method),
    ['publishMessage'],
  );
});

// --- Unlinked contacts ignored (ignore_unlinked_contacts) --------------------

test('with unlinked contacts ignored, an unlinked contact gets no answer at all', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();
  const linkAttempts = createLinkAttemptLimiter();
  const deps = { gladys, daemon, languages: new Map(), linkAttempts, ignoreUnlinked: true };

  await handleIncomingMessage(deps, incoming('hello Gladys'));
  await handleIncomingMessage(deps, incoming('BADCODE1'));
  await handleIncomingMessage({ ...deps, commandPrefix: '!' }, incoming('!garage', fresh()));

  assert.equal(daemon.sent.length, 0);
});

test('with unlinked contacts ignored, the linking code still works', async () => {
  const gladys = createFakeGladys({ codes: new Map([['AB23CD45', JOHN]]) });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), ignoreUnlinked: true },
    incoming('AB23CD45'),
  );

  assert.match(daemon.sent[0].text, /Compte lié à John/);
});

test('with unlinked contacts ignored, code guesses are still bounded', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();
  const linkAttempts = createLinkAttemptLimiter();
  const deps = { gladys, daemon, languages: new Map(), linkAttempts, ignoreUnlinked: true };

  for (let i = 0; i < LINK_ATTEMPTS_MAX; i += 1) {
    await handleIncomingMessage(deps, incoming(`BADCODE${i}`));
  }
  const linkCalls = () => gladys.calls.filter((c) => c.method === 'linkContact').length;
  assert.equal(linkCalls(), LINK_ATTEMPTS_MAX);

  await handleIncomingMessage(deps, incoming('BADCODE9'));
  assert.equal(linkCalls(), LINK_ATTEMPTS_MAX, 'no more linking attempt once over the limit');
});

// --- Help command ---------------------------------------------------------------

test('the help lists the commands of the form, in the language of the user', async () => {
  const gladys = createFakeGladys({ contacts: linkedToJohn });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    {
      gladys,
      daemon,
      languages: new Map(),
      commandPrefix: '!',
      commandList: 'garage open, alarm on',
    },
    incoming('!aide', fresh()),
  );

  assert.equal(daemon.sent.length, 1, 'the help only, no "command sent"');
  assert.match(daemon.sent[0].text, /^Commandes : envoyez !/);
  assert.match(daemon.sent[0].text, /Commandes disponibles :\n• !garage open\n• !alarm on$/);
  assert.ok(!gladys.calls.some((c) => c.method === 'publishMessage'), 'never sent to the brain');
  // A scene built on that word keeps working.
  const event = gladys.calls.find((c) => c.method === 'publishSceneEvent');
  assert.equal(event.data.command, 'aide');
});

test('without a command list, the help says where to add one', async () => {
  const gladys = createFakeGladys({
    contacts: [{ contact_id: CONTACT, user: { ...JOHN, language: 'en' } }],
  });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '/' },
    incoming('/help', fresh()),
  );

  assert.match(daemon.sent[0].text, /send \/ followed by a word/);
  assert.match(daemon.sent[0].text, /No command list was filled in/);
});

test('an unlinked contact gets no help, only the linking instructions', async () => {
  const gladys = createFakeGladys();
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!', commandList: 'garage open' },
    incoming('!help', fresh()),
  );

  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, /not linked/);
  assert.doesNotMatch(daemon.sent[0].text, /garage/);
});

test('the help is answered even when the scenes cannot be reached', async () => {
  const gladys = createFakeGladys({ contacts: linkedToJohn, sceneEventError: new Error('429') });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!' },
    incoming('!help', fresh()),
  );

  assert.equal(daemon.sent.length, 1);
  assert.match(daemon.sent[0].text, /^Commandes/);
});

test('a help caught up late is answered, but not passed to the scenes', async () => {
  const gladys = createFakeGladys({ contacts: linkedToJohn });
  const daemon = createFakeDaemon();

  await handleIncomingMessage(
    { gladys, daemon, languages: new Map(), commandPrefix: '!' },
    incoming('!help', { receivedAt: new Date(Date.now() - 3_600_000) }),
  );

  assert.match(daemon.sent[0].text, /^Commandes/);
  assert.ok(!gladys.calls.some((c) => c.method === 'publishSceneEvent'));
});

// --- Recent commands --------------------------------------------------------------

test('only the commands passed to the scenes are kept for the "Recent commands" button', async () => {
  const commandHistory = createCommandHistory();
  const send = async (gladys, text, overrides = fresh()) =>
    handleIncomingMessage(
      {
        gladys,
        daemon: createFakeDaemon(),
        languages: new Map(),
        commandPrefix: '!',
        commandHistory,
      },
      incoming(text, overrides),
    );

  await send(createFakeGladys({ contacts: linkedToJohn }), '!garage open');
  await send(createFakeGladys({ contacts: linkedToJohn }), '!help');
  await send(createFakeGladys({ contacts: linkedToJohn }), '!late one', {
    receivedAt: new Date(Date.now() - 3_600_000),
  });
  await send(
    createFakeGladys({ contacts: linkedToJohn, sceneEventError: new Error('429') }),
    '!failed one',
  );
  await send(createFakeGladys(), '!unlinked one');

  assert.deepEqual(commandHistory.list(), [{ line: 'garage open', count: 1 }]);
});
