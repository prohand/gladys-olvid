// -----------------------------------------------------------------------------
// Entry point of the Olvid integration for Gladys Assistant.
//
// Olvid is a communication channel (manifest `type: "communication"`,
// `messaging.receive: true`): the same contract as the Telegram bot, so users
// link their Olvid account to their Gladys user with a code, then talk to their
// home from the messenger — and Gladys sends its notifications back there.
//
// Role of this file: wire the Gladys SDK to the Olvid session. It holds no
// Olvid logic (that lives in src/olvid/) and no routing logic (src/messaging.js):
//   1. instantiates the SDK (connection, auth, reconnection: handled for you);
//   2. registers the event handlers BEFORE connect();
//   3. starts the Olvid daemon Gladys runs itself (src/olvid/container.js),
//      opens the Olvid session once connected, and keeps both in sync with the
//      configuration.
//
// Environment variables provided by the Gladys supervisor to the container:
//   - GLADYS_HOST_API_URL         (host API URL)
//   - GLADYS_INTEGRATION_TOKEN    (integration-scoped JWT)
//   - GLADYS_INTEGRATION_SELECTOR (integration identifier)
// The SDK reads them automatically: `new GladysIntegration()` is enough.
// -----------------------------------------------------------------------------

import { readFile } from 'node:fs/promises';

import { GladysIntegration, logger } from '@gladysassistant/integration-sdk';

import { buildActions } from './src/actions.js';
import { createCommandHistory } from './src/commands.js';
import {
  isConfigured,
  isManagedDaemon,
  normalizeConfig,
  requiresReconnect,
  shouldRestartSession,
} from './src/config.js';
import { watchHostApi } from './src/hostApi.js';
import {
  createLinkAttemptLimiter,
  handleIncomingMessage,
  refreshContactLanguages,
} from './src/messaging.js';
import {
  createDaemonContainerWatch,
  checkDaemonDataPersisted,
  describeContainerError,
  startManagedDaemon,
  stopManagedDaemon,
} from './src/olvid/container.js';
import { OlvidDaemon } from './src/olvid/daemon.js';
import { shortenContactKey } from './src/olvid/identifiers.js';
import { buildSceneActions } from './src/sceneActions.js';

// Last-resort net: a promise rejected without a handler (a stray callback of a
// library, a fire-and-forget call missing its catch) would otherwise make Node
// exit the container — dropping a healthy Olvid session and the messages in
// flight. Logged so the bug stays visible; uncaught exceptions keep crashing,
// since the process state is unknown after one.
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', reason);
});

const gladys = new GladysIntegration();

// Current configuration (hot-reloaded via onConfigUpdated).
let config = normalizeConfig();

// Language of each linked user, keyed by Olvid contact id: an unlinked contact
// has no Gladys user yet, so no language either — those get both languages.
const languages = new Map();

// Unlinked contacts trying linking codes: bounded per contact (src/messaging.js).
const linkAttempts = createLinkAttemptLimiter();

// Commands passed to the scenes, shown by the "Recent commands" button so the
// administrator can copy the right ones into the help list (src/commands.js).
const commandHistory = createCommandHistory();

const daemon = new OlvidDaemon({
  // Olvid -> Gladys: the brain answers through onSendMessage below.
  // The settings are read at each message: a change of the form applies at once.
  onIncomingMessage: (message) =>
    handleIncomingMessage(
      {
        gladys,
        daemon,
        languages,
        linkAttempts,
        commandPrefix: config.command_prefix,
        ignoreUnlinked: config.ignore_unlinked_contacts,
        commandList: config.command_list,
        commandHistory,
      },
      message,
    ),
  // Application-level status, shown in the Configuration screen. Distinct from
  // the container state machine: the integration can be RUNNING and still
  // unable to reach the Olvid daemon.
  onConnectionChange: (connected, message) => reportConnectionStatus(connected, message),
  // The client key the integration minted for itself: stored in the config,
  // outside the manifest config_schema (free internal storage, never rendered).
  saveClientKey: (clientKey) => saveInternalConfig({ client_key: clientKey }),
  // The photo the profile of the managed daemon gets once, when it has none:
  // the Gladys logo, shipped in the image (no download at startup).
  loadDefaultPhoto: async () => ({
    payload: new Uint8Array(await readFile(new URL('./assets/gladys-logo.png', import.meta.url))),
    extension: 'png',
  }),
  saveDefaultPhotoApplied: () => saveInternalConfig({ default_photo_applied: true }),
});

/**
 * Persist a value the integration owns (never rendered in the Configuration
 * screen), keeping the in-memory config in sync so a reconnection reuses it
 * without a round trip.
 * @param {Record<string, string>} patch - Internal keys to store.
 * @returns {Promise<void>} Resolves once Gladys stored them.
 */
async function saveInternalConfig(patch) {
  config = { ...config, ...patch };
  await gladys.setConfig(patch);
}

// Address and admin key of the daemon Gladys runs itself, resolved when it is
// started. They are NOT in `config`: the managed daemon has nothing the user
// fills in, so the Configuration screen knows nothing about them.
let managedDaemon = null;

/**
 * The configuration as the Olvid session sees it: the user's values, plus the
 * connection settings of the managed daemon when Gladys is the one running it.
 * @returns {Record<string, unknown>} Configuration of the session.
 */
function sessionConfig() {
  if (isManagedDaemon(config) && managedDaemon) {
    return { ...config, ...managedDaemon };
  }
  return config;
}

// Start the managed daemon back up, for the watcher below. The admin key is the
// one already stored: a daemon restarted with a different key would refuse the
// session, and generating one here would be a bug — hence `saveAdminClientKey`
// only being reachable through the normal start path.
async function restartManagedDaemon() {
  managedDaemon = await startManagedDaemon({
    gladys,
    adminClientKey: config.managed_admin_client_key,
    saveAdminClientKey: (key) => saveInternalConfig({ managed_admin_client_key: key }),
  });
}

const watchDaemonContainer = createDaemonContainerWatch({
  gladys,
  restartDaemon: restartManagedDaemon,
});

/**
 * Report the connection status, explaining it by the state of the daemon
 * container when Gladys is the one running it: "daemon unreachable" is a dead
 * end for a user who cannot see that the container itself stopped.
 * @param {boolean} connected - Whether the Olvid session is open.
 * @param {object} [message] - Multi-language reason from the session.
 * @returns {Promise<void>} Resolves once Gladys stored the status.
 */
async function reportConnectionStatus(connected, message) {
  if (!isManagedDaemon(config)) {
    return gladys.setConnectionStatus(connected, message);
  }
  if (connected) {
    // A profile the daemon lost already says it all; otherwise make sure the
    // one it has will survive the next recreation of the container.
    return gladys.setConnectionStatus(
      true,
      message ?? (await checkDaemonDataPersisted()) ?? undefined,
    );
  }
  const containerMessage = await watchDaemonContainer();
  return gladys.setConnectionStatus(false, containerMessage ?? message);
}

// --- Gladys -> Olvid: deliver a message in the channel ------------------------
// `contact` is the identity resolved by Gladys ({ id }, our Olvid contact id),
// `message` is `{ text, file }`. Throwing acks the command as failed.
gladys.onSendMessage(async (contact, message) => {
  // Shortened: the full contact id is enough to invite that contact.
  logger.info(`onSendMessage -> Olvid contact ${shortenContactKey(contact.id)}`);
  await daemon.sendMessage(contact.id, message);
});

// --- Manifest actions: buttons of the Configuration screen --------------------
const actions = buildActions({ daemon, gladys, commandHistory, getConfig: () => config });
for (const [key, handler] of Object.entries(actions)) {
  gladys.onAction(key, handler);
}

// --- Scene actions: what a scene asks Olvid to do ----------------------------
const sceneActions = buildSceneActions({ daemon });
for (const [key, handler] of Object.entries(sceneActions)) {
  gladys.onSceneAction(key, handler);
}

// --- Configuration updated by the user ----------------------------------------
gladys.onConfigUpdated(async (newConfig) => {
  logger.info('onConfigUpdated -> new configuration received');
  const previous = config;
  config = normalizeConfig(newConfig);
  if (requiresReconnect(previous, config)) {
    await startOlvidSession();
    return;
  }
  // Same session, new preferences: push them to the Olvid profile. The session
  // config, not the raw one — the daemon we manage is not in there, and this
  // handler also fires on the keys the integration stores by itself.
  try {
    await daemon.updateSettings(sessionConfig());
  } catch (e) {
    logger.error('Applying the new configuration to the Olvid profile failed', e);
  }
});

// --- Connection lifecycle ------------------------------------------------------
// The SDK logs the WebSocket lifecycle itself (under the `gladys-sdk` name):
// these handlers only run the integration's own (re)initialization.
// The Olvid session outlives a Gladys disconnection (see below), so a
// reconnection only restarts it when it is down or its settings changed.
gladys.on('connected', async () => {
  try {
    const previous = config;
    config = normalizeConfig(await gladys.getConfig());
    await refreshContactLanguages(gladys, languages);
    if (shouldRestartSession({ sessionConnected: daemon.connected, previous, next: config })) {
      await startOlvidSession();
      return;
    }
    logger.info('Olvid session still open, keeping it');
    if (JSON.stringify(previous) !== JSON.stringify(config)) {
      // Preferences changed while Gladys was away: push them, as onConfigUpdated
      // does — a failure there leaves the session itself open and working.
      await daemon
        .updateSettings(sessionConfig())
        .catch((e) => logger.error('Applying the configuration to the Olvid profile failed', e));
    }
  } catch (e) {
    logger.error('Post-connection initialization failed', e);
    await gladys
      .setConnectionStatus(false, {
        en: 'Initialization failed, check the integration logs.',
        fr: "L'initialisation a échoué, consultez les logs de l'intégration.",
        de: 'Die Initialisierung ist fehlgeschlagen, prüfe die Protokolle der Integration.',
        es: 'La inicialización ha fallado, consulte los registros de la integración.',
      })
      .catch(() => {});
  }
});

// The Olvid session is deliberately NOT closed when the Gladys WebSocket drops:
// the SDK reconnects on its own, and tearing down the Olvid client would lose
// the messages received in between (they stay unread on the daemon, but the
// round trip is pointless).
gladys.on('disconnected', () => {
  logger.info('Disconnected from Gladys, keeping the Olvid session open');
});

// Opens the Olvid session, starting the daemon first when Gladys is the one
// running it. In managed mode there is nothing to configure: the address is the
// DNS alias of the sub-container and the admin key is generated on first run —
// the user never opens a terminal.
async function startOlvidSession() {
  if (!isManagedDaemon(config)) {
    // The user brought their own daemon: make sure ours is not running too —
    // also while their form is still incomplete, or it would keep running for
    // nothing until they fill it in.
    managedDaemon = null;
    await stopManagedDaemon(gladys);
  }

  if (!isConfigured(config)) {
    logger.warn('External daemon selected but not configured: fill in the URL and a client key');
    await daemon.stop();
    await gladys.setConnectionStatus(false, {
      en: 'Configuration needed: URL of your Olvid daemon and a client key (or its admin key).',
      fr: 'Configuration requise : URL de votre démon Olvid et une clé client (ou sa clé admin).',
      de: 'Konfiguration erforderlich: URL deines Olvid-Daemons und ein Client-Schlüssel (oder sein Admin-Schlüssel).',
      es: 'Configuración necesaria: URL de su daemon de Olvid y una clave de cliente (o su clave admin).',
    });
    return;
  }

  if (isManagedDaemon(config)) {
    try {
      await gladys.setConnectionStatus(false, {
        en: 'Starting the Olvid daemon…',
        fr: 'Démarrage du démon Olvid…',
        de: 'Olvid-Daemon wird gestartet…',
        es: 'Iniciando el daemon de Olvid…',
      });
      managedDaemon = await startManagedDaemon({
        gladys,
        adminClientKey: config.managed_admin_client_key,
        saveAdminClientKey: (key) => saveInternalConfig({ managed_admin_client_key: key }),
      });
    } catch (e) {
      logger.error('Starting the managed Olvid daemon failed', e);
      managedDaemon = null;
      await daemon.stop();
      await gladys.setConnectionStatus(false, describeContainerError(e)).catch(() => {});
      return;
    }
  }

  // The daemon container is up, but its gRPC API needs a few seconds to answer:
  // the session retries on its own with a backoff, no need to poll here.
  await daemon.start(sessionConfig());
}

// --- Graceful shutdown ----------------------------------------------------------
// The SDK disconnects cleanly and exits with code 0 when the supervisor stops
// the container (SIGTERM/SIGINT).
gladys.handleShutdown(async (signal) => {
  logger.info(`Received ${signal} -> graceful shutdown`);
  stopHostApiWatch();
  await daemon.stop();
});

// --- Startup ---------------------------------------------------------------------
logger.info('Starting the Olvid integration...');
// The SDK only logs the raw socket error when Gladys cannot be reached: explain
// the cause (most often a host firewall, see src/hostApi.js) while not connected.
const stopHostApiWatch = watchHostApi({ gladys, logger });
gladys.connect().catch((e) => {
  logger.error('Initial connection failed', e);
  process.exit(1);
});
