// -----------------------------------------------------------------------------
// Integration configuration.
//
// The configuration is filled in by the user in Gladys, from the `config_schema`
// declared in `gladys-assistant-integration.json`. The SDK fetches it for you
// (`gladys.getConfig()`) and notifies you of every change through
// `gladys.onConfigUpdated()`.
//
// This module only provides defaults and normalizes the received object, so the
// rest of the code never has to deal with `undefined`.
// -----------------------------------------------------------------------------

import { COMMAND_PREFIXES } from './commands.js';

// Who runs the Olvid daemon. In `managed` mode — the default, and the whole
// point of declaring the daemon in the manifest `containers` field — Gladys
// starts it, so there is nothing to fill in: no URL, no admin key, no SSH.
// `external` is the escape hatch for someone who already runs a daemon.
export const DAEMON_MODES = {
  MANAGED: 'managed',
  EXTERNAL: 'external',
};

// Defaults: they MUST stay consistent with the `default` values declared in the
// `config_schema` of the manifest (see test/manifest.test.js).
export const DEFAULT_CONFIG = {
  // Who runs the daemon: Gladys (a sub-container) or the user.
  daemon_mode: DAEMON_MODES.MANAGED,
  // gRPC endpoint of the daemon, in `external` mode only: in `managed` mode the
  // address is the DNS alias of the sub-container (see olvid/container.js).
  // http:// -> plaintext, https:// -> TLS.
  daemon_url: '',
  // Client key of a profile the user created on their own daemon. Enough on
  // its own: it only opens that profile, so no admin key and no profile number
  // are needed. Secret: no default. Takes precedence over the admin key.
  external_client_key: '',
  // Admin client key of an external daemon (its OLVID_ADMIN_CLIENT_KEY_* env
  // variable), for someone who lets Gladys pick or create its profile. Secret:
  // no default. The managed daemon generates its own.
  admin_client_key: '',
  // Olvid profile (identity) to drive with the admin key. 0 = use the first
  // profile of the daemon, and create one if the daemon holds none.
  identity_id: 0,
  // Details of the profile created when the daemon is empty. This is a regular
  // Olvid profile ("particulier"): no Keycloak, no configuration link.
  profile_first_name: 'Gladys',
  profile_last_name: 'Assistant',
  // Accept incoming Olvid invitations automatically. The 4-digit SAS exchange
  // still has to be completed by hand (Olvid never automates mutual trust):
  // see the `validate_sas` action.
  auto_accept_invitations: true,
  // Join the Olvid groups Gladys is invited to (automatically with the setting
  // above, or with the "Accept pending invitations" button). A group is
  // send-only: scenes post there, the messages received there are ignored.
  accept_group_invitations: false,
  // Say nothing to an Olvid contact not linked to a Gladys user: no linking
  // instructions, no "invalid code". The linking code still works. For an
  // administrator who accepts every contact by hand and tells them the steps.
  ignore_unlinked_contacts: false,
  // Messages older than this many days are deleted from the Olvid profile by
  // the daemon itself (its MessageRetention policy): privacy and disk space.
  // 0 keeps everything.
  message_retention_days: 30,
  // Prefix of the Olvid commands ("!garage open"): such a message fires the
  // `command_received` scene trigger instead of reaching the brain.
  // 'off' sends every message to the brain (see src/commands.js).
  command_prefix: '!',
  // The commands the scenes answer to, typed by the administrator and listed
  // by the help command ("!help"). Typed by hand because the integration
  // cannot read the scenes: the SDK lists no scene, and firing a trigger does
  // not say whether a scene matched. Empty: the help only explains the syntax.
  command_list: '',
};

// Keys the integration stores by itself through `gladys.setConfig()`. They are
// NOT part of the manifest config_schema (free internal storage, never rendered
// in the Configuration screen) — which is exactly what a generated secret
// needs: `managed_admin_client_key` is never shown to anyone.
// `default_photo_applied` records that the Gladys logo was offered to the
// profile once (see OlvidDaemon.applyDefaultPhotoOnConnect): a photo the user
// removed on purpose must not come back at the next restart.
export const INTERNAL_CONFIG_KEYS = [
  'client_key',
  'managed_admin_client_key',
  'default_photo_applied',
];

/**
 * Merge the user config with the defaults.
 * @param {Record<string, unknown>} raw - Config returned by the SDK.
 * @returns {Record<string, unknown>} The normalized configuration.
 */
export function normalizeConfig(raw = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    // Force the types: config may arrive as strings from a form.
    daemon_mode:
      raw.daemon_mode === DAEMON_MODES.EXTERNAL ? DAEMON_MODES.EXTERNAL : DAEMON_MODES.MANAGED,
    daemon_url: String(raw.daemon_url ?? DEFAULT_CONFIG.daemon_url).trim(),
    external_client_key: String(
      raw.external_client_key ?? DEFAULT_CONFIG.external_client_key,
    ).trim(),
    admin_client_key: String(raw.admin_client_key ?? DEFAULT_CONFIG.admin_client_key).trim(),
    identity_id: Number(raw.identity_id ?? DEFAULT_CONFIG.identity_id) || 0,
    profile_first_name:
      String(raw.profile_first_name ?? '').trim() || DEFAULT_CONFIG.profile_first_name,
    profile_last_name:
      String(raw.profile_last_name ?? '').trim() || DEFAULT_CONFIG.profile_last_name,
    // Anything but an explicit false means true.
    auto_accept_invitations: raw.auto_accept_invitations !== false,
    // Only an explicit true lets the bot into groups.
    accept_group_invitations: raw.accept_group_invitations === true,
    ignore_unlinked_contacts: raw.ignore_unlinked_contacts === true,
    message_retention_days: retentionDays(raw.message_retention_days),
    // Only a prefix the form offers: anything else falls back to the default.
    command_prefix: COMMAND_PREFIXES.includes(raw.command_prefix)
      ? raw.command_prefix
      : DEFAULT_CONFIG.command_prefix,
    command_list: String(raw.command_list ?? DEFAULT_CONFIG.command_list).trim(),
    // Internal storage: the identity client key minted by the integration, and
    // the admin key of the daemon Gladys runs itself.
    client_key: String(raw.client_key ?? '').trim(),
    managed_admin_client_key: String(raw.managed_admin_client_key ?? '').trim(),
    default_photo_applied:
      raw.default_photo_applied === true || raw.default_photo_applied === 'true',
  };
}

// A missing or unreadable value falls back to the default, a negative one to 0
// (keep everything): the field is a number, but may arrive as a string.
function retentionDays(value) {
  if (value === undefined || value === null || value === '') {
    return DEFAULT_CONFIG.message_retention_days;
  }
  const days = Math.floor(Number(value));
  if (!Number.isFinite(days)) {
    return DEFAULT_CONFIG.message_retention_days;
  }
  return Math.max(days, 0);
}

/**
 * Tell whether Gladys runs the Olvid daemon itself.
 * @param {Record<string, unknown>} config - Normalized configuration.
 * @returns {boolean} True when the daemon is a Gladys sub-container.
 * @example
 * if (isManagedDaemon(config)) { await startManagedDaemon({ gladys }); }
 */
export function isManagedDaemon(config) {
  return config.daemon_mode !== DAEMON_MODES.EXTERNAL;
}

/**
 * Tell whether a configuration change requires reconnecting to the daemon.
 * Cosmetic changes (the name of a profile that already exists) do not.
 * @param {Record<string, unknown>} previous - Configuration before the update.
 * @param {Record<string, unknown>} next - Configuration after the update.
 * @returns {boolean} True when the Olvid session has to be rebuilt.
 * @example
 * requiresReconnect(config, normalizeConfig(newConfig));
 */
export function requiresReconnect(previous, next) {
  return [
    'daemon_mode',
    'daemon_url',
    'external_client_key',
    'admin_client_key',
    'identity_id',
  ].some((key) => previous[key] !== next[key]);
}

/**
 * Tell whether a reconnection of the Gladys WebSocket has to restart the Olvid
 * session. It does not when the session is open and nothing it depends on
 * changed: the Gladys core restarts several times a week, and rebuilding a
 * healthy session each time cut its notification streams for nothing.
 * @param {object} state - What the decision depends on.
 * @param {boolean} state.sessionConnected - Whether the Olvid session is open.
 * @param {Record<string, unknown>} state.previous - Configuration before the reconnection.
 * @param {Record<string, unknown>} state.next - Configuration read after it.
 * @returns {boolean} True when the session has to be (re)started.
 * @example
 * shouldRestartSession({ sessionConnected: daemon.connected, previous, next: config });
 */
export function shouldRestartSession({ sessionConnected, previous, next }) {
  return !sessionConnected || requiresReconnect(previous, next);
}

/**
 * Tell whether the session opens the user's own profile with the client key
 * they gave, instead of provisioning one with the admin key: no profile
 * listing, no profile creation, no key minted.
 * @param {Record<string, unknown>} config - Normalized configuration.
 * @returns {boolean} True when the admin key is not used at all.
 * @example
 * if (usesOwnClientKey(config)) { client = createClient({ clientKey: config.external_client_key }); }
 */
export function usesOwnClientKey(config) {
  return !isManagedDaemon(config) && Boolean(config.external_client_key);
}

/**
 * Tell whether the configuration holds the minimum needed to connect. The
 * managed daemon always does: its address is fixed and its key is generated,
 * so a fresh install has nothing to fill in. Someone's own daemon needs its
 * URL and one key: a client key (one profile) or the admin key.
 * @param {Record<string, unknown>} config - Normalized configuration.
 * @returns {boolean} True when the session can be opened.
 * @example
 * isConfigured(normalizeConfig(await gladys.getConfig()));
 */
export function isConfigured(config) {
  if (isManagedDaemon(config)) {
    return true;
  }
  return Boolean(config.daemon_url && (config.external_client_key || config.admin_client_key));
}
