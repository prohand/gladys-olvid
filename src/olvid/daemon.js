// -----------------------------------------------------------------------------
// The Olvid side of the integration.
//
// An Olvid bot is made of two halves: the DAEMON (an Olvid client embedding the
// cryptographic engine, exposing a gRPC API — run by the user next to Gladys)
// and the BOT LOGIC (this integration). This module owns everything that talks
// gRPC, so the rest of the code only sees plain JavaScript:
//
//   - provisioning: pick (or create) the Olvid profile, mint the client key
//     the integration authenticates with — all of it from the admin key the
//     user pasted in the Configuration screen;
//   - messaging: send a text (and an image) to a contact, receive the messages
//     of the one-to-one discussions;
//   - invitations: the "particulier" way of meeting someone on Olvid — an
//     invitation link, then a 4-digit SAS exchange that Olvid never automates
//     (mutual trust is the whole point of the protocol);
//   - the connection lifecycle: the Olvid client stops itself when the daemon
//     goes away, so we watch it and rebuild a fresh one with a backoff.
//
// Note on identifiers: a contact is exposed to Gladys through its cryptographic
// bytes identifier (see identifiers.js), never through the daemon-local row id.
// -----------------------------------------------------------------------------

import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { create } from '@bufbuild/protobuf';
import { createLogger } from '@gladysassistant/integration-sdk';
import { OlvidAdminClient, OlvidClient, datatypes } from '@olvid/bot-node';

import { isManagedDaemon, usesOwnClientKey } from '../config.js';
import { decodeImageAttachment } from './attachments.js';
import {
  encodeContactKey,
  encodeDiscussionCode,
  normalizeDiscussionCode,
  shortenContactKey,
} from './identifiers.js';
import { splitOutgoing } from '../text.js';

const logger = createLogger({ name: 'olvid' });

// Name of the client key the integration creates for itself on the daemon.
const CLIENT_KEY_NAME = 'gladys-assistant';

// Shown alongside a working connection when the daemon lost the profile Gladys
// had and a new one was created (see resolveIdentity).
export const IDENTITY_LOST_MESSAGE = {
  en: 'The Olvid daemon lost the profile of Gladys (its data was not kept): a new profile was created. Your contacts must invite Gladys again.',
  fr: "Le démon Olvid a perdu le profil de Gladys (ses données n'ont pas été conservées) : un nouveau profil a été créé. Vos contacts doivent inviter Gladys à nouveau.",
  de: 'Der Olvid-Daemon hat das Profil von Gladys verloren (seine Daten wurden nicht aufbewahrt): Ein neues Profil wurde erstellt. Deine Kontakte müssen Gladys erneut einladen.',
  es: 'El daemon de Olvid ha perdido el perfil de Gladys (sus datos no se conservaron): se ha creado un perfil nuevo. Sus contactos deben invitar de nuevo a Gladys.',
};

const HEALTH_CHECK_INTERVAL_MS = 60_000;
const RECONNECT_BASE_DELAY_MS = 5_000;
const RECONNECT_MAX_DELAY_MS = 300_000;
// Attempts kept at the base delay before the exponential backoff starts. The
// first failures of a session are usually not a problem to back off from: the
// daemon Gladys just started is still booting (a JVM, plus the image pull on
// the very first install), and answering "unavailable" while it does.
const RECONNECT_STEADY_ATTEMPTS = 12;
// gRPC status code of a daemon that does not answer (Code.Unavailable).
const GRPC_UNAVAILABLE = 14;

// Longest wait for one answer of the daemon. @olvid/bot-node sets no deadline
// on its calls and enables no HTTP/2 keepalive (its constructors take no
// transport option), so a daemon that vanishes WITHOUT closing the connection —
// a remote host powered off, a network cut — leaves every call pending forever:
// the health check never fails, the session is believed alive, a notification
// waits on a send that never returns, and a connection attempt never reaches
// its retry. A local daemon answers in milliseconds; this is only the bound.
export const RPC_TIMEOUT_MS = 15_000;
// An image is uploaded in 1 MB chunks over the same connection: more room.
const ATTACHMENT_TIMEOUT_MS = 60_000;

// @olvid/bot-node only uploads a profile photo from a file: it goes through
// this folder, under /data — the one writable place of the integration.
const PHOTO_DIR = '/data/tmp';

// An unknown contact used to rebuild the whole contact cache on EVERY message
// addressed to it: a Gladys link to a contact since deleted in Olvid cost a
// full contact listing per notification. Once a minute is enough to catch a
// contact created while we were offline — the ones met while connected arrive
// through the contact notification stream anyway.
const CONTACTS_REFRESH_MIN_INTERVAL_MS = 60_000;

// Messages handed over by Gladys while the session is down wait in the outbox.
// Bounded both ways: a notification nobody could receive for minutes is stale
// news (the scene that sent it has moved on), and a daemon that stays down must
// not fill the memory of the integration container — an image attachment is
// carried in there too.
const OUTBOX_MAX_MESSAGES = 20;
const OUTBOX_TTL_MS = 300_000;

// Invitation statuses where the user has to read a code in Gladys, or type
// theirs in it — the manual step of the Olvid trust establishment.
const SAS_STATUSES = new Set([
  datatypes.Invitation_Status.INVITATION_WAIT_YOU_FOR_SAS_EXCHANGE,
  datatypes.Invitation_Status.INVITATION_WAIT_IT_FOR_SAS_EXCHANGE,
]);

// Invitation statuses we can accept on our own. Group invitations are NOT in
// the list: they are only accepted when the user allowed groups (the
// `accept_group_invitations` setting), see GROUP_INVITATION_STATUS.
const ACCEPTABLE_STATUSES = new Set([
  datatypes.Invitation_Status.INVITATION_WAIT_YOU_TO_ACCEPT,
  datatypes.Invitation_Status.INTRODUCTION_WAIT_YOU_TO_ACCEPT,
  datatypes.Invitation_Status.ONE_TO_ONE_INVITATION_WAIT_YOU_TO_ACCEPT,
]);

// A group the bot joins is a place to POST notifications (scene action "send
// to an Olvid discussion"), never a place it listens to: the messages received
// in a group are ignored (see handleIncomingMessage), since they would speak
// with the authority of a Gladys user in front of third parties.
const GROUP_INVITATION_STATUS = datatypes.Invitation_Status.GROUP_INVITATION_WAIT_YOU_TO_ACCEPT;

// Same bound as the contacts: a scene using a wrong discussion code must not
// list every discussion of the profile each time it runs.
const DISCUSSIONS_REFRESH_MIN_INTERVAL_MS = 60_000;

export class OlvidDaemon {
  /**
   * @param {object} options - Wiring of the daemon session.
   * @param {Function} options.onIncomingMessage - `({ contactKey, contactName, text, attachmentsCount, receivedAt }) => Promise`.
   * @param {Function} options.onConnectionChange - `(connected, message?) => Promise`, mirrored to the Gladys UI.
   * @param {Function} options.saveClientKey - `(clientKey) => Promise`, persists the minted key in the integration config.
   * @param {Function} [options.loadDefaultPhoto] - `() => Promise<{ payload, extension }>`, the photo
   *   given once to the profile of the managed daemon when it has none (the Gladys logo). Absent: none.
   * @param {Function} [options.saveDefaultPhotoApplied] - `() => Promise`, records that it was given.
   * @param {Function} [options.createClient] - Builds an identity-scoped client (seam for the tests).
   * @param {Function} [options.createAdminClient] - Builds an admin client (seam for the tests).
   * @param {number} [options.rpcTimeoutMs] - Longest wait for one answer of the daemon.
   * @param {string} [options.photoDir] - Writable folder the profile photo transits through.
   * @param {Function} [options.now] - Clock, injectable for the tests.
   * @example
   * const daemon = new OlvidDaemon({ onIncomingMessage, onConnectionChange, saveClientKey });
   */
  constructor({
    onIncomingMessage,
    onConnectionChange,
    saveClientKey,
    loadDefaultPhoto = null,
    saveDefaultPhotoApplied = async () => {},
    createClient = (options) => new OlvidClient(options),
    createAdminClient = (options) => new OlvidAdminClient(options),
    rpcTimeoutMs = RPC_TIMEOUT_MS,
    photoDir = PHOTO_DIR,
    now = Date.now,
  }) {
    this.onIncomingMessage = onIncomingMessage;
    this.onConnectionChange = onConnectionChange;
    this.saveClientKey = saveClientKey;
    this.loadDefaultPhoto = loadDefaultPhoto;
    this.saveDefaultPhotoApplied = saveDefaultPhotoApplied;
    this.createClient = createClient;
    this.createAdminClient = createAdminClient;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.photoDir = photoDir;
    this.now = now;

    this.config = null;
    this.client = null;
    this.identity = null;
    // The profile name changed in the Configuration screen while no session
    // was open: applied by the next connection (see syncProfileName).
    this.profileNamePending = false;
    // A new profile replaced one the daemon lost (see resolveIdentity): kept
    // in the status until the integration restarts, so the user gets to see it.
    this.identityLost = false;

    // Contact caches: Gladys contact id <-> daemon-local contact id.
    this.contactIdByKey = new Map();
    this.contactKeyById = new Map();
    this.contactNameById = new Map();
    this.discussionIdByContactId = new Map();
    // Last refresh of the contact cache asked by an unknown contact.
    this.contactsLookupRefreshedAt = -Infinity;
    // Discussion code (what a scene stores) -> daemon-local discussion id.
    this.discussionIdByCode = new Map();
    this.discussionsLookupRefreshedAt = -Infinity;

    // Messages waiting for the session to come back (see sendMessage).
    this.outbox = [];

    this.subscriptions = [];
    this.healthTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.reconnecting = false;
    this.stopping = false;
    // Bumped by every stop(): a connection attempt started before it is stale
    // and must not install its client (see connectWithRetry).
    this.generation = 0;
  }

  /**
   * @description Whether a usable session to the daemon is currently open.
   * @returns {boolean} True when the integration can send and receive.
   * @example
   * if (daemon.connected) { … }
   */
  get connected() {
    return this.client !== null;
  }

  /**
   * @description Open (or re-open) the session to the Olvid daemon. Never
   * throws: a daemon that is down is a transient state, retried in the
   * background, and reported to the Configuration screen.
   * @param {object} config - Normalized integration configuration.
   * @returns {Promise<void>} Resolves once the first attempt settled.
   * @example
   * await daemon.start(config);
   */
  async start(config) {
    // stop() bumps the generation synchronously: read it before yielding, so
    // two start() calls in a row never share one.
    const stopped = this.stop();
    const generation = this.generation;
    await stopped;
    if (generation !== this.generation) {
      return;
    }
    this.stopping = false;
    // A restart can carry a new profile name along with the new address: it
    // is applied once connected, like a change made while the session is open.
    if (
      this.config &&
      (this.config.profile_first_name !== config.profile_first_name ||
        this.config.profile_last_name !== config.profile_last_name)
    ) {
      this.profileNamePending = true;
    }
    // Own copy: the session stores the client key it mints in there, and the
    // caller's configuration object is not ours to mutate.
    this.config = { ...config };
    this.reconnectAttempts = 0;
    await this.connectWithRetry(generation);
  }

  /**
   * @description Close the session: cancel the notification streams, stop the
   * timers, drop the clients. Safe to call when nothing is open.
   * @returns {Promise<void>} Resolves once everything is released.
   * @example
   * await daemon.stop();
   */
  async stop() {
    this.stopping = true;
    this.generation += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSession();
  }

  // --- Connection lifecycle --------------------------------------------------

  async connectWithRetry(generation = this.generation) {
    if (this.stopping || generation !== this.generation) {
      return;
    }
    // A stop() — or a start() with a new configuration — can land while this
    // attempt waits on the daemon. The Gladys WebSocket reconnecting fires a
    // start() too. Without this check the stale attempt would install a second
    // client (every message received twice) or report "unreachable" over the
    // session that replaced it.
    try {
      await this.connect(generation);
      if (generation !== this.generation) {
        return;
      }
      this.reconnectAttempts = 0;
      this.reconnecting = false;
      logger.info(`Connected to the Olvid daemon as "${this.identity.displayName}"`);
      await this.notifyStatus(true, this.identityLost ? IDENTITY_LOST_MESSAGE : undefined);
      await this.flushOutbox();
    } catch (e) {
      if (generation !== this.generation) {
        logger.debug(`A replaced connection attempt ended: ${describeOlvidError(e)}`);
        return;
      }
      this.reconnectAttempts += 1;
      const reason = describeOlvidError(e);
      // The first failures are usually a daemon still booting (a JVM, restarted
      // with the integration on an update): not worth an error in the logs.
      if (this.reconnectAttempts <= RECONNECT_STEADY_ATTEMPTS && isUnavailable(e)) {
        logger.warn(`Olvid daemon not ready yet: ${reason}`);
      } else {
        logger.error(`Connection to the Olvid daemon failed: ${reason}`);
      }
      this.teardownSession();
      await this.notifyStatus(false, {
        en: `Olvid daemon unreachable: ${reason}`,
        fr: `Démon Olvid injoignable : ${reason}`,
        de: `Olvid-Daemon nicht erreichbar: ${reason}`,
        es: `Daemon de Olvid inaccesible: ${reason}`,
      });
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.stopping || this.reconnectTimer) {
      return;
    }
    const delay = reconnectDelay(this.reconnectAttempts);
    logger.info(`Next connection attempt in ${Math.round(delay / 1000)} s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWithRetry().catch((e) => logger.error('Reconnection failed', e));
    }, delay);
    // Do not hold the event loop open just to retry.
    this.reconnectTimer.unref?.();
  }

  handleConnectionLost(error) {
    if (this.stopping || this.reconnecting) {
      return;
    }
    this.reconnecting = true;
    logger.error(`Lost the connection to the Olvid daemon: ${describeOlvidError(error)}`);
    this.teardownSession();
    this.notifyStatus(false, {
      en: 'Connection to the Olvid daemon lost, reconnecting…',
      fr: 'Connexion au démon Olvid perdue, reconnexion en cours…',
      de: 'Verbindung zum Olvid-Daemon verloren, Verbindung wird wiederhergestellt…',
      es: 'Conexión con el daemon de Olvid perdida, reconectando…',
    }).catch(() => {});
    this.scheduleReconnect();
  }

  async connect(generation = this.generation) {
    const config = this.config;
    const daemonUrl = config.daemon_url;

    // The user's own profile, opened with its client key: the key already
    // names the profile, so there is nothing to provision and no admin key.
    const { identity: provisioned, clientKey } = usesOwnClientKey(config)
      ? { identity: null, clientKey: config.external_client_key }
      : await this.provision(config);

    const client = this.createClient({ daemonUrl, clientKey });
    let identity = provisioned;
    try {
      await this.rpc(client.authenticationTest(), 'authentication');
      identity ??= await this.rpc(client.identityGet(), 'profile of the client key');
    } catch (e) {
      stopClient(client);
      throw e;
    }

    if (generation !== this.generation) {
      // Replaced while we were waiting on the daemon: never install this one.
      stopClient(client);
      throw new Error('connection attempt replaced by a newer one');
    }
    this.client = client;
    this.identity = identity;

    this.watchClientStop(client);
    await this.applyIdentitySettings();
    await this.applyProfileNameOnConnect();
    await this.applyDefaultPhotoOnConnect();
    await this.refreshContacts();
    this.subscribe();
    this.startHealthChecks();
    await this.catchUpUnreadMessages();
  }

  /**
   * @description Pick (or create) the Olvid profile with the admin key, and
   * the identity-scoped client key the session then works with.
   * @param {object} config - Configuration of the session.
   * @returns {Promise<{identity: object, clientKey: string}>} The profile and its key.
   * @example
   * const { identity, clientKey } = await this.provision(config);
   */
  async provision(config) {
    const daemonUrl = config.daemon_url;

    // 1) The admin key drives the daemon itself (profiles, client keys).
    const adminClient = this.createAdminClient({
      daemonUrl,
      clientKey: config.admin_client_key,
    });
    let identity;
    let clientKey;
    try {
      await this.rpc(adminClient.authenticationAdminTest(), 'admin authentication');

      // 2) Pick the Olvid profile to drive, creating it when the daemon is empty.
      identity = await this.resolveIdentity(adminClient, config);
      adminClient.currentIdentityId = Number(identity.id);

      // 3) The integration then works with an identity-scoped client key, so a
      // bug here can never reach another profile of the daemon.
      clientKey = await this.resolveClientKey(adminClient, identity, config);
    } finally {
      // The admin client only serves the provisioning: stopped whatever the
      // outcome, or every retry against a failing daemon would leave one behind.
      stopClient(adminClient);
    }
    return { identity, clientKey };
  }

  /**
   * @description Notice the Olvid client stopping itself. `@olvid/bot-node`
   * reacts to a gRPC connection error on a notification stream by logging
   * "connection error, stopping client" and calling `stop()` — WITHOUT calling
   * our `endCallback`, so nothing else tells us the session is dead. Left to
   * the health check alone, the integration would keep a client that receives
   * nothing for up to a minute; `stop()` aborts the client callbacks, so that
   * abort is the signal to rebuild the session right away.
   * @param {object} client - The client of the session being opened.
   * @returns {void} Nothing.
   * @example
   * this.watchClientStop(client);
   */
  watchClientStop(client) {
    const signal = client?.callbacksAbort?.signal;
    if (typeof signal?.addEventListener !== 'function') {
      return;
    }
    signal.addEventListener(
      'abort',
      () => {
        // A teardown of ours detaches the client first: anything else is the
        // library giving up on a connection we still believe in.
        if (this.client !== client) {
          return;
        }
        this.handleConnectionLost(new Error('the Olvid client stopped itself'));
      },
      { once: true },
    );
  }

  teardownSession() {
    for (const cancel of this.subscriptions) {
      try {
        cancel?.();
      } catch (e) {
        logger.debug('Notification stream already closed', e);
      }
    }
    this.subscriptions = [];

    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    // Detached BEFORE being stopped: stopping the client aborts its callbacks,
    // which is exactly the signal watchClientStop() listens to — and a teardown
    // we asked for is not a connection loss to react to.
    const client = this.client;
    this.client = null;
    stopClient(client);
    this.contactIdByKey.clear();
    this.contactKeyById.clear();
    this.contactNameById.clear();
    this.discussionIdByContactId.clear();
    this.discussionIdByCode.clear();
  }

  startHealthChecks() {
    this.healthTimer = setInterval(() => this.checkHealth(), HEALTH_CHECK_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  /**
   * @description Ping the daemon, and rebuild the session when it does not
   * answer in time — a daemon gone without closing the connection never makes
   * the ping fail on its own.
   * @returns {Promise<void>} Resolves once the ping settled; never rejects.
   * @example
   * await daemon.checkHealth();
   */
  async checkHealth() {
    const client = this.client;
    if (!client) {
      return;
    }
    try {
      await this.rpc(client.ping(), 'ping');
    } catch (e) {
      // Only the session that was pinged: a slow answer may land after a
      // reconnection, and must not tear down the session that replaced it.
      if (this.client === client) {
        this.handleConnectionLost(e);
      }
    }
  }

  /**
   * @description Bound a call to the daemon (see RPC_TIMEOUT_MS).
   * @param {Promise} promise - The pending call.
   * @param {string} label - What is waited for, for the error message.
   * @param {number} [timeoutMs] - Longest wait.
   * @returns {Promise} The answer of the call, or a rejection after the delay.
   * @example
   * await this.rpc(client.ping(), 'ping');
   */
  rpc(promise, label, timeoutMs = this.rpcTimeoutMs) {
    return withTimeout(promise, label, timeoutMs);
  }

  // A server-streamed listing, gathered under one deadline.
  list(iterable, label) {
    return this.rpc(collect(iterable), label);
  }

  async notifyStatus(connected, message) {
    try {
      await this.onConnectionChange(connected, message);
    } catch (e) {
      logger.error('Reporting the connection status to Gladys failed', e);
    }
  }

  // --- Provisioning ----------------------------------------------------------

  async resolveIdentity(adminClient, config) {
    const identities = await this.list(adminClient.adminIdentityList(), 'profile list');

    if (config.identity_id) {
      const found = identities.find((identity) => Number(identity.id) === config.identity_id);
      if (!found) {
        throw new Error(`no Olvid profile #${config.identity_id} on this daemon`);
      }
      return found;
    }

    if (identities.length > 0) {
      return identities[0];
    }

    // Empty MANAGED daemon while a client key was minted on a previous run:
    // the profile it belonged to is gone with the daemon data. The usual cause
    // is a data folder that does not survive a recreation of the daemon
    // container (a volume not mounted, or not persisted). A new profile is
    // created all the same — without one, Gladys stays unreachable — but never
    // silently: the contacts have to invite this new identity again, and the
    // user must know why their Olvid conversation with Gladys went quiet. On
    // someone's own daemon, an empty one is most likely a different daemon
    // (the stored key is kept across a change of mode), not a loss.
    if (config.client_key && isManagedDaemon(config)) {
      logger.error(
        'The Olvid daemon has no profile any more although Gladys had one: its data folder was lost ' +
          '(volume not persisted?). Creating a new profile: the contacts must invite Gladys again.',
      );
      this.identityLost = true;
    } else {
      // Empty daemon: create a regular Olvid profile. No configuration link and
      // no Keycloak binding here — this is the consumer ("particulier") Olvid,
      // the very same kind of profile the mobile app creates.
      logger.info('No profile on the daemon yet, creating one');
    }
    const identityDetails = create(datatypes.IdentityDetailsSchema, {
      firstName: config.profile_first_name,
      lastName: config.profile_last_name,
    });
    return this.rpc(adminClient.adminIdentityNew({ identityDetails }), 'profile creation');
  }

  async resolveClientKey(adminClient, identity, config) {
    const daemonUrl = config.daemon_url;

    // The key we minted on a previous run, stored in the integration config.
    // A client key is bound to ONE profile: after a change of the profile
    // number, the stored key still authenticates, but on the old profile.
    if (config.client_key) {
      // A client of its own, only to check the key: stopped once checked.
      const stored = this.createClient({ daemonUrl, clientKey: config.client_key });
      try {
        await this.rpc(stored.authenticationTest(), 'stored key authentication');
        const owner = await this.rpc(stored.identityGet(), 'profile of the stored key');
        if (String(owner.id) === String(identity.id)) {
          return config.client_key;
        }
        logger.warn(
          `The stored client key belongs to the Olvid profile #${owner.id}, not #${identity.id}: picking another one`,
        );
      } catch (e) {
        logger.warn(`The stored client key is no longer valid (${describeOlvidError(e)})`);
      } finally {
        stopClient(stored);
      }
    }

    // A key left by a previous install of the integration on the same daemon.
    for (const key of await this.list(adminClient.adminClientKeyList(), 'client key list')) {
      if (key.name === CLIENT_KEY_NAME && key.identityId === identity.id) {
        logger.info('Reusing the existing Gladys client key of this profile');
        await this.persistClientKey(key.key);
        return key.key;
      }
    }

    logger.info('Creating a client key for Gladys on this profile');
    const created = await this.rpc(
      adminClient.adminClientKeyNew({ name: CLIENT_KEY_NAME, identityId: identity.id }),
      'client key creation',
    );
    await this.persistClientKey(created.key);
    return created.key;
  }

  // Store the key BOTH in the live config (so a reconnection reuses it without
  // a round trip) and in the Gladys config (so a restart does).
  async persistClientKey(clientKey) {
    this.config.client_key = clientKey;
    await this.saveClientKey(clientKey);
  }

  /**
   * @description Mirror the preferences of the integration onto the Olvid
   * profile, in one settings round trip:
   *   - "accept invitations automatically". Group invitations only when the
   *     user also allowed groups (`accept_group_invitations`): a group is
   *     where scenes post, the bot never answers there;
   *   - the message retention policy: the daemon deletes the messages older
   *     than `message_retention_days`, so the profile database does not keep
   *     every conversation with the home forever (privacy, disk space). The
   *     messages sent while the integration is down are replayed at startup,
   *     well within that delay.
   * @returns {Promise<void>} Resolves once the daemon stored the settings.
   * @example
   * await daemon.applyIdentitySettings();
   */
  async applyIdentitySettings() {
    this.assertConnected();
    const enabled = Boolean(this.config.auto_accept_invitations);
    const groups = enabled && Boolean(this.config.accept_group_invitations);
    const client = this.client;
    const identitySettings = await this.rpc(client.settingsIdentityGet(), 'profile settings');
    identitySettings.invitation = create(datatypes.IdentitySettings_AutoAcceptInvitationSchema, {
      autoAcceptInvitation: enabled,
      autoAcceptOneToOne: enabled,
      autoAcceptIntroduction: enabled,
      autoAcceptGroup: groups,
    });
    identitySettings.messageRetention = create(datatypes.IdentitySettings_MessageRetentionSchema, {
      // 0 disables the policy, as on the daemon side.
      existenceDuration: BigInt(retentionSeconds(this.config.message_retention_days)),
      cleanLockedDiscussions: true,
    });
    await this.rpc(client.settingsIdentitySet({ identitySettings }), 'profile settings update');
  }

  /**
   * @description Take a configuration change that does not require rebuilding
   * the session (the profile name, the invitation and retention preferences) into account.
   * @param {object} config - Normalized integration configuration.
   * @returns {Promise<void>} Resolves once the daemon is in sync.
   * @example
   * await daemon.updateSettings(config);
   */
  async updateSettings(config) {
    const nameChanged =
      this.config !== null &&
      (this.config.profile_first_name !== config.profile_first_name ||
        this.config.profile_last_name !== config.profile_last_name);
    this.config = {
      ...config,
      // Never lose the key we minted: it is stored asynchronously in Gladys.
      client_key: config.client_key || this.config?.client_key || '',
      // Nor the address and key of the daemon in use. They can be absent from
      // the user configuration (the managed daemon resolves them at startup),
      // and a change of either restarts the session through requiresReconnect
      // instead of landing here — so whatever we already hold is the truth.
      daemon_url: config.daemon_url || this.config?.daemon_url || '',
      admin_client_key: config.admin_client_key || this.config?.admin_client_key || '',
      // Stored asynchronously in Gladys too: a form saved meanwhile must not
      // bring the default photo back.
      default_photo_applied: Boolean(
        config.default_photo_applied || this.config?.default_photo_applied,
      ),
    };
    if (!this.client) {
      this.profileNamePending ||= nameChanged;
      return;
    }
    await this.applyIdentitySettings();
    if (nameChanged) {
      await this.syncProfileName();
    }
  }

  /**
   * @description Bring the name of the Olvid profile in line with the
   * Configuration screen when a session opens. Always for the managed daemon:
   * its profile is Gladys's own, created from that very form. On someone's own
   * daemon, only after a change of the form: the profile may predate the
   * integration, and its name must not be replaced by the defaults of the form
   * on the first connection. A failure there leaves the session open: the
   * name is cosmetic.
   * @returns {Promise<void>} Resolves once done; never rejects.
   * @example
   * await this.applyProfileNameOnConnect();
   */
  async applyProfileNameOnConnect() {
    if (!isManagedDaemon(this.config) && !this.profileNamePending) {
      return;
    }
    try {
      await this.syncProfileName();
      this.profileNamePending = false;
    } catch (e) {
      logger.warn(`Updating the name of the Olvid profile failed: ${describeOlvidError(e)}`);
    }
  }

  /**
   * @description Give the profile of the managed daemon the Gladys logo as
   * photo, ONCE: a profile created by the integration has no photo, and a
   * blank avatar in the contact list of Olvid says nothing about who writes.
   * Never on someone's own daemon (its profile is theirs, as its name), never
   * over a photo already there, and never again once done — a photo removed on
   * purpose stays removed. A profile that already has a photo counts as done.
   * A failure leaves the session open and is retried at the next connection.
   * @returns {Promise<void>} Resolves once done; never rejects.
   * @example
   * await this.applyDefaultPhotoOnConnect();
   */
  async applyDefaultPhotoOnConnect() {
    if (!this.loadDefaultPhoto || !isManagedDaemon(this.config)) {
      return;
    }
    if (this.config.default_photo_applied) {
      return;
    }
    try {
      // Asked to the profile itself: the one listed by the admin client at
      // provisioning may predate a photo set since.
      const identity = await this.rpc(this.client.identityGet(), 'profile');
      if (!identity.hasAPhoto) {
        await this.setProfilePhoto(await this.loadDefaultPhoto());
        logger.info('Gladys logo set as the photo of the Olvid profile');
      }
      this.config.default_photo_applied = true;
      await this.saveDefaultPhotoApplied();
    } catch (e) {
      logger.warn(
        `Setting the default photo of the Olvid profile failed: ${describeOlvidError(e)}`,
      );
    }
  }

  /**
   * @description Give the Olvid profile the first and last name of the
   * Configuration screen — the name its contacts see. Its other details
   * (company, position) are kept.
   * @returns {Promise<boolean>} True when the profile was renamed.
   * @example
   * await daemon.syncProfileName();
   */
  async syncProfileName() {
    this.assertConnected();
    const client = this.client;
    const identity = await this.rpc(client.identityGet(), 'profile');
    // A profile tied to a company directory takes its name from there.
    if (identity.keycloakManaged) {
      return false;
    }
    const details = identity.details ?? {};
    const firstName = this.config.profile_first_name;
    const lastName = this.config.profile_last_name;
    if ((details.firstName ?? '') === firstName && (details.lastName ?? '') === lastName) {
      return false;
    }
    const newDetails = create(datatypes.IdentityDetailsSchema, {
      ...(details.company ? { company: details.company } : {}),
      ...(details.position ? { position: details.position } : {}),
      firstName,
      lastName,
    });
    await this.rpc(client.identityUpdateDetails({ newDetails }), 'profile name update');
    logger.info(`Olvid profile renamed to "${firstName} ${lastName}"`);
    if (this.client === client) {
      this.identity = await this.rpc(client.identityGet(), 'profile');
    }
    return true;
  }

  /**
   * @description Set the photo of the Olvid profile, the one its contacts see,
   * and check that the daemon really kept it.
   * @param {{ payload: Uint8Array, extension: string }} photo - A JPEG or PNG image.
   * @returns {Promise<void>} Resolves once the daemon stored it; rejects when it did not.
   * @example
   * await daemon.setProfilePhoto(await downloadProfilePhoto(url));
   */
  async setProfilePhoto({ payload, extension }) {
    this.assertConnected();
    const client = this.client;
    await mkdir(this.photoDir, { recursive: true });
    const filePath = join(this.photoDir, `profile-photo.${extension}`);
    try {
      await writeFile(filePath, payload);
      await this.rpc(
        client.identitySetPhoto({ filePath }),
        'profile photo upload',
        Math.max(this.rpcTimeoutMs, ATTACHMENT_TIMEOUT_MS),
      );
    } finally {
      await rm(filePath, { force: true });
    }
    // The upload answering is not the photo being stored: a daemon was seen
    // acknowledging IdentitySetPhoto and keeping no photo at all (#38), and
    // "photo updated" was then shown for nothing. The daemon stores the photo
    // before it answers, so the profile says right away whether it has one.
    const identity = await this.rpc(client.identityGet(), 'profile');
    if (!identity.hasAPhoto) {
      logger.warn('The Olvid daemon accepted the profile photo but did not keep it');
      throw new Error(
        'the Olvid daemon accepted the photo but did not keep it: check the daemon logs',
      );
    }
    logger.info(`Olvid profile photo updated (${extension}, ${payload.length} bytes)`);
  }

  /**
   * @description Remove the photo of the Olvid profile.
   * @returns {Promise<void>} Resolves once the daemon removed it.
   * @example
   * await daemon.removeProfilePhoto();
   */
  async removeProfilePhoto() {
    this.assertConnected();
    await this.rpc(this.client.identityRemovePhoto(), 'profile photo removal');
    logger.info('Olvid profile photo removed');
    // A choice of the user: the Gladys logo must not come back in its place.
    if (!this.config.default_photo_applied) {
      this.config.default_photo_applied = true;
      await this.saveDefaultPhotoApplied();
    }
  }

  // --- Contacts --------------------------------------------------------------

  async refreshContacts() {
    this.contactIdByKey.clear();
    this.contactKeyById.clear();
    this.contactNameById.clear();
    for (const contact of await this.list(this.client.contactList(), 'contact list')) {
      await this.rememberContact(contact);
    }
    logger.info(`${this.contactIdByKey.size} Olvid contact(s) known by this profile`);
  }

  /**
   * @description The Olvid contacts of the profile, read afresh from the
   * daemon (button "List the contacts": who can talk to Gladys at all).
   * @returns {Promise<Array<{ contactKey: string, name: string }>>} The contacts.
   * @example
   * const contacts = await daemon.listContacts();
   */
  async listContacts() {
    this.assertConnected();
    await this.refreshContacts();
    return [...this.contactIdByKey].map(([contactKey, contactId]) => ({
      contactKey,
      name: this.contactNameById.get(String(contactId)) ?? '',
    }));
  }

  async rememberContact(contact) {
    const bytesIdentifier = await this.rpc(
      this.client.contactGetBytesIdentifier({ contactId: contact.id }),
      'contact identifier',
    );
    const contactKey = encodeContactKey(bytesIdentifier);
    this.contactIdByKey.set(contactKey, contact.id);
    this.contactKeyById.set(String(contact.id), contactKey);
    this.contactNameById.set(String(contact.id), contact.displayName);
    return contactKey;
  }

  async contactKeyFor(contactId) {
    const known = this.contactKeyById.get(String(contactId));
    if (known) {
      return known;
    }
    const contact = await this.rpc(this.client.contactGet({ contactId }), 'contact');
    return this.rememberContact(contact);
  }

  async contactIdFor(contactKey) {
    const known = this.contactIdByKey.get(contactKey);
    if (known !== undefined) {
      return known;
    }
    // A contact created while we were offline, or a Gladys link older than the
    // current cache: rebuild it before giving up — at most once a minute (see
    // CONTACTS_REFRESH_MIN_INTERVAL_MS).
    const now = this.now();
    if (now - this.contactsLookupRefreshedAt >= CONTACTS_REFRESH_MIN_INTERVAL_MS) {
      this.contactsLookupRefreshedAt = now;
      await this.refreshContacts();
    }
    const found = this.contactIdByKey.get(contactKey);
    if (found === undefined) {
      throw new Error(`unknown Olvid contact ${shortenContactKey(contactKey)}`);
    }
    return found;
  }

  async discussionIdFor(contactId) {
    const cached = this.discussionIdByContactId.get(String(contactId));
    if (cached !== undefined) {
      return cached;
    }
    const discussion = await this.rpc(
      this.client.discussionGetByContact({ contactId }),
      'discussion of the contact',
    );
    this.discussionIdByContactId.set(String(contactId), discussion.id);
    return discussion.id;
  }

  // --- Discussions (targets of the scene action) -----------------------------

  /**
   * @description Every discussion of the profile — one-to-one and groups —
   * with the code a scene uses to target it, and whether Gladys may post
   * there (a read-only group only lets its administrators write).
   * @returns {Promise<Array<{ code: string, title: string, kind: 'contact'|'group', canSend: boolean }>>} The discussions, groups first, by title.
   * @example
   * const discussions = await daemon.listDiscussions();
   */
  async listDiscussions() {
    this.assertConnected();
    const client = this.client;
    const discussions = [];
    const idByCode = new Map();
    for (const discussion of await this.list(client.discussionList(), 'discussion list')) {
      const kind = { contactId: 'contact', groupId: 'group' }[discussion.identifier?.case];
      if (!kind) {
        continue;
      }
      const code = encodeDiscussionCode(
        await this.rpc(
          client.discussionGetBytesIdentifier({ discussionId: discussion.id }),
          'discussion identifier',
        ),
      );
      idByCode.set(code, discussion.id);
      let canSend = true;
      if (kind === 'group') {
        // A group still being set up may not answer yet: list it anyway, the
        // permission is only a hint for the scene author.
        try {
          const group = await this.rpc(
            client.groupGet({ groupId: discussion.identifier.value }),
            'group',
          );
          canSend = group.ownPermissions?.sendMessage !== false;
        } catch (e) {
          logger.debug(`Reading the group "${discussion.title}" failed: ${describeOlvidError(e)}`);
        }
      }
      discussions.push({ code, title: discussion.title, kind, canSend });
    }
    this.discussionIdByCode = idByCode;
    this.discussionsLookupRefreshedAt = this.now();
    return discussions.sort(
      (a, b) =>
        (a.kind === b.kind ? 0 : a.kind === 'group' ? -1 : 1) || a.title.localeCompare(b.title),
    );
  }

  async discussionIdForCode(code) {
    const known = this.discussionIdByCode.get(code);
    if (known !== undefined) {
      return known;
    }
    // A discussion created since the last listing (a group just joined):
    // list again, at most once a minute (see DISCUSSIONS_REFRESH_MIN_INTERVAL_MS).
    if (this.now() - this.discussionsLookupRefreshedAt >= DISCUSSIONS_REFRESH_MIN_INTERVAL_MS) {
      await this.listDiscussions();
    }
    const found = this.discussionIdByCode.get(code);
    if (found === undefined) {
      throw new Error(
        `no Olvid discussion with the code ${code}: check it with the "List the discussions" button`,
      );
    }
    return found;
  }

  // --- Incoming messages -----------------------------------------------------

  subscribe() {
    const client = this.client;
    const onStreamEnd = (name) => (error) => {
      if (error) {
        logger.debug(`Notification stream "${name}" ended with an error`);
        this.handleConnectionLost(error);
      }
    };

    this.subscriptions.push(
      client.onMessageReceived({
        callback: (message) =>
          this.handleIncomingMessage(message).catch((e) =>
            logger.error(`Handling an incoming Olvid message failed: ${describeOlvidError(e)}`),
          ),
        endCallback: onStreamEnd('message-received'),
      }),
      client.onContactNew({
        callback: (contact) =>
          this.rememberContact(contact)
            .then(() => logger.info(`New Olvid contact: ${contact.displayName}`))
            .catch((e) => logger.error('Caching a new contact failed', e)),
        endCallback: onStreamEnd('contact-new'),
      }),
      client.onInvitationReceived({
        callback: (invitation) => this.logInvitation(invitation),
        endCallback: onStreamEnd('invitation-received'),
      }),
      client.onInvitationUpdated({
        callback: (invitation) => this.logInvitation(invitation),
        endCallback: onStreamEnd('invitation-updated'),
      }),
    );
  }

  logInvitation(invitation) {
    const status = datatypes.Invitation_Status[invitation.status] ?? invitation.status;
    if (SAS_STATUSES.has(invitation.status)) {
      logger.info(
        `Invitation #${invitation.id} from "${invitation.displayName}" waits for the SAS exchange ` +
          `(code to type in Olvid: ${invitation.sas ?? 'unknown'})`,
      );
      return;
    }
    logger.info(`Invitation #${invitation.id} from "${invitation.displayName}": ${status}`);
  }

  /**
   * @description Catch up on the messages received while the integration was
   * down. The daemon keeps them unread until a client reads them, so a restart
   * never silently drops what a user asked for.
   * @returns {Promise<void>} Resolves once the backlog has been routed.
   * @example
   * await daemon.catchUpUnreadMessages();
   */
  async catchUpUnreadMessages() {
    const unread = await this.list(this.client.messageList({ unread: true }), 'unread messages');
    const backlog = unread.filter((message) => message.senderId !== 0n);
    if (backlog.length === 0) {
      return;
    }
    logger.info(`${backlog.length} message(s) received while offline, processing them now`);
    // Oldest first, so the conversation keeps its order in the Gladys history.
    backlog.sort((a, b) => Number(a.timestamp - b.timestamp));
    for (const message of backlog) {
      try {
        await this.handleIncomingMessage(message);
      } catch (e) {
        logger.error(`Processing an offline message failed: ${describeOlvidError(e)}`);
      }
    }
  }

  async handleIncomingMessage(message) {
    // sender_id is 0 for the messages WE sent: the daemon notifies both.
    if (message.senderId === 0n) {
      return;
    }

    const discussion = await this.rpc(
      this.client.discussionGet({ discussionId: message.discussionId }),
      'discussion',
    );
    if (discussion.identifier.case !== 'contactId') {
      // Group discussions are send-only: an incoming message carries the
      // authority of the linked Gladys user, which must stay one-to-one. Debug
      // level: a group Gladys posts in is a group people talk in.
      logger.debug(`Ignoring a message from the group discussion "${discussion.title}"`);
      return;
    }

    const contactKey = await this.contactKeyFor(message.senderId);
    const contactName = this.contactNameById.get(String(message.senderId)) ?? discussion.title;
    const timestamp = Number(message.timestamp);

    await this.onIncomingMessage({
      contactKey,
      contactName,
      text: message.body ?? '',
      attachmentsCount: Number(message.attachmentsCount ?? 0),
      receivedAt: Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp) : new Date(),
    });
  }

  // --- Outgoing messages -----------------------------------------------------

  /**
   * @description Deliver a message to a contact in their one-to-one Olvid
   * discussion. A long text is split into several messages, and an image
   * coming from Gladys is sent as an attachment of the first one.
   *
   * A message handed over while the session is down is NOT lost: it waits in
   * the outbox and leaves as soon as the session is back — a notification sent
   * by a scene during the ten seconds the daemon takes to restart used to be
   * dropped, and a user who never sees it has no way to know it existed.
   * @param {string} contactKey - Contact id as known by Gladys.
   * @param {{ text?: string, file?: string }} message - Message to deliver.
   * @returns {Promise<void>} Resolves once the daemon accepted the message, or once it is queued.
   * @example
   * await daemon.sendMessage(contactKey, { text: 'The garage door is open' });
   */
  async sendMessage(contactKey, message = {}) {
    await this.send({ contactKey }, message);
  }

  /**
   * @description Deliver a message in any discussion of the profile — a
   * one-to-one discussion or a group —, designated by the code the "List the
   * discussions" button shows (scene action "send to an Olvid discussion").
   * Same outbox as sendMessage when the session is down.
   * @param {string} code - Discussion code (see encodeDiscussionCode).
   * @param {{ text?: string, file?: string }} message - Message to deliver.
   * @returns {Promise<void>} Resolves once the daemon accepted the message, or once it is queued.
   * @example
   * await daemon.sendToDiscussion('3f9a2c1b7d4e8a01', { text: 'Washing machine done' });
   */
  async sendToDiscussion(code, message = {}) {
    const discussionCode = normalizeDiscussionCode(code);
    if (!discussionCode) {
      throw new Error('no Olvid discussion code given');
    }
    await this.send({ discussionCode }, message);
  }

  // `target` is `{ contactKey }` (a Gladys contact) or `{ discussionCode }`.
  async send(target, message) {
    if (!this.client) {
      this.queueMessage(target, message);
      return;
    }
    try {
      await this.deliverMessage(target, message);
    } catch (e) {
      // The session dropped while we were delivering: the message is not the
      // one at fault, so it waits for the next one instead of being lost.
      if (this.client) {
        throw e;
      }
      logger.warn(`Sending failed on a session that just dropped: ${describeOlvidError(e)}`);
      this.queueMessage(target, message);
    }
  }

  /**
   * @description Put a message aside until the session is back. The outbox is
   * bounded both ways: a notification nobody could receive for minutes is
   * stale news, and a daemon that stays down must not fill the memory of the
   * integration container.
   * @param {{ contactKey?: string, discussionCode?: string }} target - Recipient.
   * @param {{ text?: string, file?: string }} message - Message to deliver.
   * @returns {void} Nothing.
   * @example
   * this.queueMessage({ contactKey }, { text: 'The garage door is open' });
   */
  queueMessage(target, message) {
    this.outbox.push({ ...target, message, queuedAt: Date.now() });
    const dropped = this.outbox.length - OUTBOX_MAX_MESSAGES;
    if (dropped > 0) {
      this.outbox.splice(0, dropped);
      logger.warn(`Olvid daemon still unreachable: ${dropped} older message(s) dropped`);
    }
    logger.info(
      `Not connected to the Olvid daemon: message kept for later (${this.outbox.length} waiting)`,
    );
  }

  /**
   * @description Send what waited for the session to come back, oldest first.
   * @returns {Promise<void>} Resolves once the outbox is empty (or the session dropped again).
   * @example
   * await daemon.flushOutbox();
   */
  async flushOutbox() {
    if (this.outbox.length === 0) {
      return;
    }
    const deadline = Date.now() - OUTBOX_TTL_MS;
    const pending = this.outbox;
    this.outbox = [];

    const stale = pending.filter((entry) => entry.queuedAt < deadline).length;
    if (stale > 0) {
      logger.warn(`${stale} message(s) waited more than ${OUTBOX_TTL_MS / 60_000} min: dropped`);
    }
    const fresh = pending.filter((entry) => entry.queuedAt >= deadline);
    if (fresh.length === 0) {
      return;
    }

    logger.info(`Sending ${fresh.length} message(s) that waited for the daemon`);
    for (const [index, entry] of fresh.entries()) {
      if (!this.client) {
        // The session dropped again mid-flush: keep the rest for the next one.
        this.outbox.unshift(...fresh.slice(index));
        return;
      }
      try {
        await this.deliverMessage(entry, entry.message);
      } catch (e) {
        logger.error(`Sending a message that waited failed: ${describeOlvidError(e)}`);
      }
    }
  }

  async deliverMessage({ contactKey, discussionCode }, { text, file } = {}) {
    // Held locally: a session torn down mid-delivery must fail with the usual
    // error, not with a "cannot read property of null".
    const client = this.client;
    if (!client) {
      throw new Error('not connected to the Olvid daemon');
    }
    const discussionId = discussionCode
      ? await this.discussionIdForCode(discussionCode)
      : await this.discussionIdFor(await this.contactIdFor(contactKey));
    const chunks = splitOutgoing(text);
    const attachment = decodeImageAttachment(file);

    if (chunks.length === 0 && !attachment) {
      throw new Error('nothing to send: the message has neither text nor image');
    }

    if (attachment) {
      await this.rpc(
        client.messageSendWithAttachments({
          discussionId,
          body: chunks.shift(),
          attachments: [attachment],
        }),
        'message with an image',
        Math.max(this.rpcTimeoutMs, ATTACHMENT_TIMEOUT_MS),
      );
    }
    for (const chunk of chunks) {
      await this.rpc(client.messageSend({ discussionId, body: chunk }), 'message');
    }
  }

  // --- Invitations (the "particulier" way of meeting the bot) ----------------

  /**
   * @description The invitation link of the Gladys profile: the user opens it
   * in their Olvid app to invite the bot, exactly as they would invite a friend.
   * @returns {Promise<string>} The `https://invitation.olvid.io/…` link.
   * @example
   * const link = await daemon.getInvitationLink();
   */
  async getInvitationLink() {
    this.assertConnected();
    return this.rpc(this.client.identityGetInvitationLink(), 'invitation link');
  }

  /**
   * @description The invitations currently in flight on the profile, with the
   * SAS code to read out when the protocol asks for it.
   * @returns {Promise<Array<{ id: bigint, status: string, displayName: string, sas: string|null, waitsForSas: boolean }>>} The pending invitations.
   * @example
   * const invitations = await daemon.listInvitations();
   */
  async listInvitations() {
    this.assertConnected();
    const invitations = [];
    for (const invitation of await this.list(this.client.invitationList(), 'invitation list')) {
      invitations.push({
        id: invitation.id,
        status: datatypes.Invitation_Status[invitation.status] ?? String(invitation.status),
        displayName: invitation.displayName,
        sas: invitation.sas || null,
        waitsForSas: SAS_STATUSES.has(invitation.status),
        acceptable:
          ACCEPTABLE_STATUSES.has(invitation.status) ||
          (invitation.status === GROUP_INVITATION_STATUS &&
            Boolean(this.config?.accept_group_invitations)),
      });
    }
    return invitations;
  }

  /**
   * @description Accept every invitation waiting for us — the manual
   * counterpart of the "accept automatically" setting, for users who turned it
   * off. Group invitations only when groups are allowed.
   * @returns {Promise<string[]>} The names of the invitations that were accepted.
   * @example
   * const accepted = await daemon.acceptPendingInvitations();
   */
  async acceptPendingInvitations() {
    this.assertConnected();
    const accepted = [];
    for (const invitation of await this.listInvitations()) {
      if (!invitation.acceptable) {
        continue;
      }
      await this.rpc(
        this.client.invitationAccept({ invitationId: invitation.id }),
        'invitation acceptance',
      );
      accepted.push(invitation.displayName);
    }
    return accepted;
  }

  /**
   * @description Complete the trust establishment by submitting the 4-digit
   * code displayed by the user's Olvid app. Olvid deliberately never automates
   * this step: it is what proves the two identities really met.
   * @param {{ invitationId?: bigint|number, sas: string }} params - Invitation and code.
   * @returns {Promise<{ id: bigint, displayName: string }>} The invitation the code was applied to.
   * @example
   * await daemon.submitSas({ sas: '1234' });
   */
  async submitSas({ invitationId, sas }) {
    this.assertConnected();
    const code = String(sas ?? '').trim();
    if (!/^\d{4}$/.test(code)) {
      throw new Error('the SAS code is the 4 digits displayed by your Olvid app');
    }

    const invitations = await this.listInvitations();
    const waiting = invitations.filter((invitation) => invitation.waitsForSas);
    let target;
    if (invitationId) {
      target = invitations.find((invitation) => invitation.id === BigInt(invitationId));
      if (!target) {
        throw new Error(`no pending invitation #${invitationId}`);
      }
    } else if (waiting.length === 1) {
      target = waiting[0];
    } else if (waiting.length === 0) {
      throw new Error('no invitation is waiting for a SAS code');
    } else {
      throw new Error(
        `${waiting.length} invitations are waiting for a code: give the invitation number too`,
      );
    }

    await this.rpc(this.client.invitationSas({ invitationId: target.id, sas: code }), 'SAS code');
    return { id: target.id, displayName: target.displayName };
  }

  /**
   * @description A snapshot of the Olvid side, for the "Test the connection"
   * button of the Configuration screen.
   * @returns {Promise<{ version: string, profile: string, identityId: number, contacts: number, pendingInvitations: number }>} The report.
   * @example
   * const report = await daemon.describeStatus();
   */
  async describeStatus() {
    this.assertConnected();
    const version = await this.rpc(this.client.daemonVersion(), 'daemon version');
    const identity = await this.rpc(this.client.identityGet(), 'profile');
    const invitations = await this.listInvitations();
    return {
      version,
      profile: identity.displayName,
      identityId: Number(identity.id),
      contacts: this.contactIdByKey.size,
      pendingInvitations: invitations.length,
    };
  }

  assertConnected() {
    if (!this.client) {
      throw new Error('not connected to the Olvid daemon');
    }
  }
}

/**
 * @description Delay before the next connection attempt: a steady base delay
 * while the daemon may simply be booting, then the usual exponential backoff
 * for what looks like a durable failure (a daemon that is down, a wrong URL).
 * @param {number} attempts - Consecutive failed attempts, starting at 1.
 * @returns {number} Delay in milliseconds.
 * @example
 * reconnectDelay(1); // 5000
 */
export function reconnectDelay(attempts) {
  const exponent = Math.min(Math.max(attempts - RECONNECT_STEADY_ATTEMPTS, 0), 6);
  return Math.min(RECONNECT_BASE_DELAY_MS * 2 ** exponent, RECONNECT_MAX_DELAY_MS);
}

/**
 * @description Bound a pending call: reject when it has not settled after
 * `timeoutMs`. The call itself cannot be cancelled (@olvid/bot-node takes no
 * signal), but the caller stops waiting and the session can be rebuilt.
 * @param {Promise} promise - The pending call.
 * @param {string} label - What is waited for, for the error message.
 * @param {number} timeoutMs - Longest wait, in milliseconds.
 * @returns {Promise} The outcome of the call, or a timeout rejection.
 * @example
 * await withTimeout(client.ping(), 'ping', 15_000);
 */
export function withTimeout(promise, label, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `no answer from the Olvid daemon within ${Math.round(timeoutMs / 1000)} s (${label})`,
      );
      error.code = 'ETIMEDOUT';
      reject(error);
    }, timeoutMs);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer));
}

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

// Stopping a client releases its notification streams; one already stopped, or
// a stand-in without stop(), is not an error.
function stopClient(client) {
  try {
    client?.stop?.();
  } catch (e) {
    logger.debug('Olvid client already stopped', e);
  }
}

// gRPC "unavailable": nothing answers at the daemon address (yet).
function isUnavailable(error) {
  return (
    error?.code === GRPC_UNAVAILABLE || /ECONNREFUSED|\[unavailable\]/i.test(error?.message ?? '')
  );
}

/**
 * @description Convert the retention delay of the configuration into the
 * seconds the daemon expects. Anything that is not a positive number of days
 * disables the policy (0), like on the daemon side.
 * @param {number} days - Retention delay, in days.
 * @returns {number} Retention delay, in seconds.
 * @example
 * retentionSeconds(30); // 2592000
 */
export function retentionSeconds(days) {
  const value = Math.floor(Number(days));
  return Number.isFinite(value) && value > 0 ? value * 24 * 60 * 60 : 0;
}

/**
 * @description Build a one-line description of an error raised by the daemon:
 * a gRPC failure carries its status in a `code` the message does not repeat.
 * @param {any} error - Error thrown by the Olvid client, or anything else.
 * @returns {string} A human readable reason.
 * @example
 * describeOlvidError(error); // '[unavailable] connection refused'
 */
export function describeOlvidError(error) {
  if (!error) {
    return 'unknown error';
  }
  if (typeof error.code === 'string' && error.message) {
    return `${error.message} (${error.code})`;
  }
  return error.message || String(error);
}
