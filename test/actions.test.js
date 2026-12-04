import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildActions } from '../src/actions.js';

const LANGUAGES = ['en', 'fr', 'de', 'es'];

const daemon = {
  describeStatus: async () => ({
    version: '2.0.1',
    profile: 'Gladys Assistant',
    identityId: 1,
    contacts: 2,
    pendingInvitations: 1,
  }),
  getInvitationLink: async () => 'https://invitation.olvid.io/#abc',
  listInvitations: async () => [
    { id: 3, displayName: 'John', status: 'waiting', waitsForSas: true, sas: '1234' },
    { id: 4, displayName: 'Jane', status: 'sent', waitsForSas: false },
  ],
  acceptPendingInvitations: async () => ['John'],
  submitSas: async () => ({ id: 3, displayName: 'John' }),
  assertConnected: () => {},
  setProfilePhoto: async () => {},
  removeProfilePhoto: async () => {},
  listContacts: async () => [
    { contactKey: 'key-john', name: 'John' },
    { contactKey: 'key-bob', name: 'Bob' },
  ],
  listDiscussions: async () => [
    { code: 'aaaaaaaaaaaaaaaa', title: 'Family', kind: 'group', canSend: true },
    { code: 'bbbbbbbbbbbbbbbb', title: 'News', kind: 'group', canSend: false },
    { code: 'cccccccccccccccc', title: 'John', kind: 'contact', canSend: true },
  ],
};

// Gladys side: John is linked to Marie; a link remains for a contact gone from Olvid.
const gladys = {
  getContacts: async () => [
    { contact_id: 'key-john', user: { first_name: 'Marie' } },
    { contact_id: 'key-deleted-contact', user: { first_name: 'Paul' } },
  ],
};

test('every action answers in every language of Gladys', async () => {
  const actions = buildActions({ daemon, gladys });
  for (const [key, run] of Object.entries(actions)) {
    const message = await run({ sas: '1234' });
    assert.deepEqual(Object.keys(message), LANGUAGES, `action "${key}"`);
    for (const language of LANGUAGES) {
      assert.ok(message[language].length > 0, `action "${key}" has no "${language}" text`);
    }
  }
});

test('the invitations list gives the code to type, in each language', async () => {
  const message = await buildActions({ daemon }).pending_invitations();
  assert.match(message.en, /^#3 John — waiting — code to type in Olvid: 1234\n#4 Jane — sent$/);
  assert.match(message.de, /in Olvid einzugebender Code: 1234/);
  assert.match(message.es, /código que debe introducir en Olvid: 1234/);
});

test('the photo action downloads the image and hands it to the daemon', async () => {
  const set = [];
  const photo = { payload: new Uint8Array([0xff, 0xd8, 0xff]), extension: 'jpg' };
  const actions = buildActions({
    daemon: { ...daemon, setProfilePhoto: async (given) => set.push(given) },
    downloadPhoto: async (url) => {
      assert.equal(url, 'https://example.org/gladys.jpg');
      return photo;
    },
  });

  const message = await actions.profile_photo({ photo_url: ' https://example.org/gladys.jpg ' });

  assert.deepEqual(set, [photo]);
  assert.match(message.fr, /Photo mise à jour/);
});

test('the photo action with an empty address removes the photo', async () => {
  let removed = false;
  const actions = buildActions({
    daemon: { ...daemon, removeProfilePhoto: async () => (removed = true) },
    downloadPhoto: async () => assert.fail('nothing to download'),
  });

  const message = await actions.profile_photo({ photo_url: '' });

  assert.equal(removed, true);
  assert.match(message.en, /Photo removed/);
});

test('the photo action downloads nothing while the daemon is unreachable', async () => {
  const actions = buildActions({
    daemon: {
      ...daemon,
      assertConnected: () => {
        throw new Error('not connected to the Olvid daemon');
      },
    },
    downloadPhoto: async () => assert.fail('nothing to download'),
  });

  await assert.rejects(
    actions.profile_photo({ photo_url: 'https://example.org/gladys.jpg' }),
    /not connected/,
  );
});

test('the discussions list gives the code a scene uses, in each language', async () => {
  const message = await buildActions({ daemon }).list_discussions();
  assert.equal(
    message.fr,
    [
      'Family (groupe) — code: aaaaaaaaaaaaaaaa',
      'News (groupe) — code: bbbbbbbbbbbbbbbb — lecture seule : Gladys ne peut pas écrire',
      'John (contact) — code: cccccccccccccccc',
    ].join('\n'),
  );
  assert.match(message.en, /Family \(group\) — code: aaaaaaaaaaaaaaaa/);
});

test('an empty discussions list says how to get one', async () => {
  const message = await buildActions({
    daemon: { ...daemon, listDiscussions: async () => [] },
  }).list_discussions();
  assert.match(message.en, /invite Gladys first/);
});

test('the contacts list tells who is linked, and the links left behind', async () => {
  const message = await buildActions({ daemon, gladys }).list_contacts();
  assert.equal(
    message.fr,
    [
      'Bob — non lié',
      'John — lié à Marie',
      "key-dele… — n'est plus un contact Olvid, toujours lié à Paul : révoquez le lien",
    ].join('\n'),
  );
  assert.match(message.en, /John — linked to Marie/);
});

test('an empty contacts list says how to get one', async () => {
  const message = await buildActions({
    daemon: { ...daemon, listContacts: async () => [] },
    gladys: { getContacts: async () => [] },
  }).list_contacts();
  assert.match(message.en, /invite Gladys first/);
});
