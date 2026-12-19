import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DAEMON_MODES,
  DEFAULT_CONFIG,
  INTERNAL_CONFIG_KEYS,
  isConfigured,
  isManagedDaemon,
  normalizeConfig,
  requiresReconnect,
  shouldRestartSession,
  usesOwnClientKey,
} from '../src/config.js';

test('normalizeConfig returns the defaults, plus the internal keys', () => {
  const config = normalizeConfig();
  for (const [key, value] of Object.entries(DEFAULT_CONFIG)) {
    assert.equal(config[key], value, `default ${key}`);
  }
  for (const key of INTERNAL_CONFIG_KEYS) {
    assert.equal(config[key], key === 'default_photo_applied' ? false : '', key);
  }
});

test('normalizeConfig reads the command list and the default photo flag', () => {
  const config = normalizeConfig({ command_list: '  garage open; alarm on  ' });
  assert.equal(config.command_list, 'garage open; alarm on');
  assert.equal(normalizeConfig({ default_photo_applied: true }).default_photo_applied, true);
  assert.equal(normalizeConfig({ default_photo_applied: 'true' }).default_photo_applied, true);
  assert.equal(normalizeConfig({ default_photo_applied: 'yes' }).default_photo_applied, false);
});

test('normalizeConfig keeps user values over the defaults', () => {
  const config = normalizeConfig({
    daemon_mode: DAEMON_MODES.EXTERNAL,
    daemon_url: 'https://olvid.lan:50051',
    admin_client_key: 'secret',
    identity_id: 2,
  });
  assert.equal(config.daemon_mode, DAEMON_MODES.EXTERNAL);
  assert.equal(config.daemon_url, 'https://olvid.lan:50051');
  assert.equal(config.admin_client_key, 'secret');
  assert.equal(config.identity_id, 2);
});

test('normalizeConfig coerces the types coming from a form', () => {
  const config = normalizeConfig({ identity_id: '3', daemon_url: '  http://host:50051  ' });
  assert.equal(config.identity_id, 3);
  assert.equal(config.daemon_url, 'http://host:50051');
});

test('an empty profile name falls back to the default rather than an empty identity', () => {
  const config = normalizeConfig({ profile_first_name: '   ', profile_last_name: '' });
  assert.equal(config.profile_first_name, DEFAULT_CONFIG.profile_first_name);
  assert.equal(config.profile_last_name, DEFAULT_CONFIG.profile_last_name);
});

test('message_retention_days defaults to 30 days and is never negative', () => {
  assert.equal(normalizeConfig().message_retention_days, 30);
  assert.equal(normalizeConfig({ message_retention_days: '' }).message_retention_days, 30);
  assert.equal(normalizeConfig({ message_retention_days: 'abc' }).message_retention_days, 30);
  assert.equal(normalizeConfig({ message_retention_days: '7' }).message_retention_days, 7);
  assert.equal(normalizeConfig({ message_retention_days: 0 }).message_retention_days, 0);
  assert.equal(normalizeConfig({ message_retention_days: -5 }).message_retention_days, 0);
});

test('auto_accept_invitations defaults to true and only an explicit false disables it', () => {
  assert.equal(normalizeConfig().auto_accept_invitations, true);
  assert.equal(normalizeConfig({ auto_accept_invitations: false }).auto_accept_invitations, false);
  assert.equal(normalizeConfig({ auto_accept_invitations: true }).auto_accept_invitations, true);
});

test('the daemon is managed by Gladys unless the user explicitly says otherwise', () => {
  assert.equal(normalizeConfig().daemon_mode, DAEMON_MODES.MANAGED);
  assert.equal(isManagedDaemon(normalizeConfig()), true);
  assert.equal(isManagedDaemon(normalizeConfig({ daemon_mode: 'external' })), false);
  // An unknown value is not a reason to stop working: fall back to managed.
  assert.equal(isManagedDaemon(normalizeConfig({ daemon_mode: 'whatever' })), true);
});

test('a managed daemon needs no configuration at all', () => {
  assert.equal(isConfigured(normalizeConfig()), true);
});

test('an external daemon requires its URL and one key: client or admin', () => {
  const external = (raw) => isConfigured(normalizeConfig({ daemon_mode: 'external', ...raw }));
  assert.equal(external({}), false);
  assert.equal(external({ daemon_url: 'http://olvid-daemon:50051' }), false);
  assert.equal(external({ admin_client_key: 'k' }), false);
  assert.equal(external({ external_client_key: 'k' }), false);
  assert.equal(external({ daemon_url: 'http://olvid-daemon:50051', admin_client_key: 'k' }), true);
  // A client key alone opens its profile: no admin key needed (#42).
  assert.equal(
    external({ daemon_url: 'http://olvid-daemon:50051', external_client_key: '  k  ' }),
    true,
  );
});

test('the client key of the form is only used with an external daemon', () => {
  assert.equal(
    usesOwnClientKey(normalizeConfig({ daemon_mode: 'external', external_client_key: 'k' })),
    true,
  );
  assert.equal(usesOwnClientKey(normalizeConfig({ daemon_mode: 'external' })), false);
  // Left over in the form after switching back: the managed daemon ignores it.
  assert.equal(usesOwnClientKey(normalizeConfig({ external_client_key: 'k' })), false);
  // The key Gladys minted itself is not the user's.
  assert.equal(
    usesOwnClientKey(normalizeConfig({ daemon_mode: 'external', client_key: 'minted' })),
    false,
  );
});

test('requiresReconnect only fires on the keys that define the session', () => {
  const base = normalizeConfig({ admin_client_key: 'k' });
  assert.equal(requiresReconnect(base, normalizeConfig({ admin_client_key: 'k2' })), true);
  assert.equal(
    requiresReconnect(base, normalizeConfig({ admin_client_key: 'k', identity_id: 4 })),
    true,
  );
  assert.equal(
    requiresReconnect(base, normalizeConfig({ admin_client_key: 'k', external_client_key: 'c' })),
    true,
  );
  // Switching who runs the daemon is a different daemon: rebuild the session.
  assert.equal(
    requiresReconnect(base, normalizeConfig({ admin_client_key: 'k', daemon_mode: 'external' })),
    true,
  );
  assert.equal(
    requiresReconnect(
      base,
      normalizeConfig({ admin_client_key: 'k', profile_first_name: 'Maison' }),
    ),
    false,
  );
  // The generated admin key lands in the config on the first run: reconnecting
  // there would restart the session we are precisely in the middle of opening.
  assert.equal(
    requiresReconnect(
      base,
      normalizeConfig({ admin_client_key: 'k', managed_admin_client_key: 'generated' }),
    ),
    false,
  );
});

test('a Gladys reconnection keeps an open Olvid session with the same settings', () => {
  const previous = normalizeConfig();
  const same = normalizeConfig();
  // The Gladys core restarting: the WebSocket comes back, nothing changed.
  assert.equal(shouldRestartSession({ sessionConnected: true, previous, next: same }), false);
  // A preference is pushed to the profile, the session itself stays.
  assert.equal(
    shouldRestartSession({
      sessionConnected: true,
      previous,
      next: normalizeConfig({ auto_accept_invitations: false }),
    }),
    false,
  );
  // A session that is down, or a daemon that changed, is (re)started.
  assert.equal(shouldRestartSession({ sessionConnected: false, previous, next: same }), true);
  assert.equal(
    shouldRestartSession({
      sessionConnected: true,
      previous,
      next: normalizeConfig({ daemon_mode: 'external', daemon_url: 'http://x:50051' }),
    }),
    true,
  );
});

test('command_prefix defaults to "!" and only takes a prefix the form offers', () => {
  assert.equal(normalizeConfig().command_prefix, '!');
  assert.equal(normalizeConfig({ command_prefix: '/' }).command_prefix, '/');
  assert.equal(normalizeConfig({ command_prefix: 'off' }).command_prefix, 'off');
  assert.equal(normalizeConfig({ command_prefix: 'a' }).command_prefix, '!');
  assert.equal(normalizeConfig({ command_prefix: '' }).command_prefix, '!');
});

test('accept_group_invitations is off unless explicitly turned on', () => {
  assert.equal(normalizeConfig().accept_group_invitations, false);
  assert.equal(
    normalizeConfig({ accept_group_invitations: 'true' }).accept_group_invitations,
    false,
  );
  assert.equal(normalizeConfig({ accept_group_invitations: true }).accept_group_invitations, true);
});

test('ignore_unlinked_contacts is off unless explicitly turned on', () => {
  assert.equal(normalizeConfig().ignore_unlinked_contacts, false);
  assert.equal(normalizeConfig({ ignore_unlinked_contacts: true }).ignore_unlinked_contacts, true);
});
