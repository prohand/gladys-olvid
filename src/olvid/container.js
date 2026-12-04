// -----------------------------------------------------------------------------
// The Olvid daemon, run BY Gladys as a sub-container.
//
// An Olvid bot needs a daemon (a full Olvid client holding the profile), and
// asking the user to write a docker-compose file over SSH is the one step of
// the setup that cannot be done from the Gladys web UI. The platform has an
// answer for that: the manifest `containers` field declares — publicly, and
// shown to the user on the install screen — which extra image the integration
// may run, with which limits; the supervisor then creates it on the private
// network of the integration, and the integration drives its lifecycle through
// the host API (`startContainer` / `stopContainer`).
//
// What this module owns:
//   - the admin client key: GENERATED here, stored in the integration's own
//     config, never typed nor read by the user (the manifest is public, so a
//     secret can only travel through the runtime `env` of startContainer);
//   - the lifecycle calls themselves.
//
// The gRPC session (provisioning, messaging, invitations) stays in daemon.js:
// this module only makes sure something is listening at the other end.
// -----------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { createLogger } from '@gladysassistant/integration-sdk';

const logger = createLogger({ name: 'olvid-container' });

// Name declared in the manifest `containers` — it is also the DNS alias of the
// container on the private network of the integration.
export const DAEMON_CONTAINER_NAME = 'olvid-daemon';

// Where the integration reaches the managed daemon. The manifest declares NO
// published port: the gRPC API (which the admin key fully controls) is not
// exposed on the LAN, only the integration can talk to it.
export const MANAGED_DAEMON_URL = `http://${DAEMON_CONTAINER_NAME}:50051`;

// The daemon reads its admin keys from the `OLVID_ADMIN_CLIENT_KEY_<NAME>`
// environment variables; the suffix is only a label of the key.
export const ADMIN_KEY_ENV = 'OLVID_ADMIN_CLIENT_KEY_GLADYS';

// Volumes declared for the daemon in the manifest. The supervisor mounts each
// one from a folder derived from the integration data folder, which the
// integration itself may prepare beforehand — the documented pattern for a
// sub-container is "write its files under /data/containers/<name>/…, then
// start it".
export const DAEMON_VOLUMES = ['/daemon/data', '/daemon/backups'];
const CONTAINERS_DATA_DIR = '/data/containers';

// Temporary folder of the daemon, inside its data volume. The default `/tmp`
// is mounted `noexec` in the sandbox, and the daemon unpacks native libraries
// there before loading them (sqlite-jdbc, JNA): mapping them then fails with
// "failed to map segment from shared object" and the daemon exits. A folder in
// the volume is writable and executable, so the JVM is pointed at it through
// the manifest `env` (see JAVA_FLAGS).
export const DAEMON_TMP_DIR = '/daemon/data/tmp';

// Everything the integration creates before the container starts.
const PREPARED_DIRS = [...DAEMON_VOLUMES, DAEMON_TMP_DIR];

/**
 * @description Generate the admin client key of the managed daemon. 32 random
 * bytes, hex-encoded: the same shape as the `openssl rand -hex 32` the Olvid
 * documentation suggests, so a user who later inspects the container sees a
 * familiar value.
 * @returns {string} A fresh admin client key.
 * @example
 * const key = generateAdminClientKey();
 */
export function generateAdminClientKey() {
  return randomBytes(32).toString('hex');
}

/**
 * @description Create the folders the daemon volumes are mounted from, writable
 * by whichever user the supervisor runs the container as.
 *
 * The daemon stores its cryptographic seeds in `<data dir>/security/`, created
 * on the first start: when that `mkdir` fails it logs "Unable to init key
 * management, exiting" and stops, which from the outside looks like a daemon
 * that never comes up. A folder Docker creates on the fly belongs to root,
 * while the container may well run as somebody else — so the integration
 * creates them itself, in its own data folder, and opens the permissions
 * rather than betting on a user id it does not know.
 *
 * The daemon's temporary folder is prepared the same way, for the same reason
 * (see DAEMON_TMP_DIR).
 * @param {object} [options] - Options.
 * @param {string} [options.dataDir] - Root of the sub-container data folders.
 * @returns {Promise<void>} Always resolves: a failure here is not worth
 * blocking a start that may well work anyway.
 * @example
 * await prepareDaemonVolumes();
 */
export async function prepareDaemonVolumes({ dataDir = CONTAINERS_DATA_DIR } = {}) {
  for (const volume of PREPARED_DIRS) {
    const path = join(dataDir, DAEMON_CONTAINER_NAME, volume);
    try {
      await mkdir(path, { recursive: true });
      // Explicitly, because the mode of mkdir goes through the umask.
      await chmod(path, 0o777);
    } catch (e) {
      if (e?.code === 'EPERM' || e?.code === 'EACCES') {
        // The folder is already there and belongs to somebody else — a leftover
        // of an earlier start, created by Docker as root. Nothing the
        // integration can do about it from inside its own container.
        logger.warn(
          `The daemon folder ${path} exists and belongs to another user: the daemon may not be able to write in it. Delete it on the Gladys host to let the integration recreate it.`,
        );
      } else {
        logger.warn(`Preparing the daemon folder ${path} failed`, e);
      }
    }
  }
}

// Shown alongside a working connection when the daemon data does not land in
// the folder Gladys keeps (see checkDaemonDataPersisted).
export const DATA_NOT_PERSISTED_MESSAGE = {
  en: 'The Olvid daemon data is not stored in the integration folder: the Olvid profile of Gladys will be lost when the daemon container is recreated. Check that your Gladys version mounts the volumes of sub-containers.',
  fr: "Les données du démon Olvid ne sont pas stockées dans le dossier de l'intégration : le profil Olvid de Gladys sera perdu à la recréation du conteneur du démon. Vérifiez que votre version de Gladys monte les volumes des sous-conteneurs.",
  de: 'Die Daten des Olvid-Daemons werden nicht im Ordner der Integration gespeichert: Das Olvid-Profil von Gladys geht verloren, wenn der Daemon-Container neu erstellt wird. Prüfe, ob deine Gladys-Version die Volumes der Sub-Container einbindet.',
  es: 'Los datos del daemon de Olvid no se guardan en la carpeta de la integración: el perfil de Olvid de Gladys se perderá al recrear el contenedor del daemon. Compruebe que su versión de Gladys monta los volúmenes de los subcontenedores.',
};

/**
 * @description Check that the daemon really writes its data where Gladys keeps
 * it. The Olvid profile (keys, contacts, discussions) only survives a
 * recreation of the daemon container — an update of the integration, of
 * Gladys, a change of hardware grants — if `/daemon/data` is mounted from the
 * integration data folder. A daemon that answers has created its files there
 * (its key store, its database) by the time a session is open: an empty folder
 * on our side means the daemon writes somewhere else, inside its own
 * container, and everything will be gone at the next recreation.
 *
 * Only the folders the integration creates itself (the daemon temporary
 * folder) are ignored. A folder that cannot be read is not reported: nothing
 * proves the data is lost.
 * @param {object} [options] - Options.
 * @param {string} [options.dataDir] - Root of the sub-container data folders.
 * @returns {Promise<object|null>} A multi-language message when the data is
 * not persisted, null otherwise.
 * @example
 * const warning = await checkDaemonDataPersisted();
 */
export async function checkDaemonDataPersisted({ dataDir = CONTAINERS_DATA_DIR } = {}) {
  const path = join(dataDir, DAEMON_CONTAINER_NAME, DAEMON_VOLUMES[0]);
  const prepared = new Set([DAEMON_TMP_DIR.slice(DAEMON_VOLUMES[0].length + 1)]);
  let entries;
  try {
    entries = await readdir(path);
  } catch (e) {
    logger.debug(`Reading the daemon data folder ${path} failed`, e);
    return null;
  }
  if (entries.some((entry) => !prepared.has(entry))) {
    return null;
  }
  logger.error(
    `The Olvid daemon answers but its data folder ${path} is empty: /daemon/data is not mounted from the ` +
      'integration data, the Olvid profile will be lost when the daemon container is recreated.',
  );
  return DATA_NOT_PERSISTED_MESSAGE;
}

/**
 * @description Whether the daemon container is currently running. Best effort:
 * a host API that cannot answer is reported as "not running", which only ever
 * leads to a start being attempted.
 * @param {object} gladys - The Gladys SDK instance.
 * @returns {Promise<boolean>} True when the container runs.
 * @example
 * if (await isDaemonRunning(gladys)) { … }
 */
export async function isDaemonRunning(gladys) {
  try {
    const containers = await gladys.getContainers();
    const container = (containers ?? []).find((entry) => entry.name === DAEMON_CONTAINER_NAME);
    return container?.status === 'running';
  } catch (e) {
    logger.debug('Reading the state of the Olvid daemon container failed', e);
    return false;
  }
}

/**
 * @description Make sure the managed Olvid daemon is running, and return the
 * settings the gRPC session needs to reach it.
 *
 * A daemon that is ALREADY running is left strictly alone. This function is
 * called on every (re)connection to Gladys — and the Gladys WebSocket drops
 * whenever the core restarts, several times a week — while `startContainer` on
 * a running container makes the supervisor restart it. That was enough to cut
 * a perfectly healthy Olvid session: the gRPC streams died with "http/2 stream
 * closed with error code CANCEL", then the daemon took another ten seconds of
 * JVM boot to answer again. Nothing here needs the container touched when it
 * is already up, so it is not.
 *
 * The one case that must always start it is a freshly generated admin key: a
 * container running with a key we do not know is a daemon nobody can
 * authenticate against, and only a recreation with the new `env` fixes it (the
 * Olvid profile lives in a volume, not in the container, so that stays safe).
 * @param {object} options - Collaborators.
 * @param {object} options.gladys - The Gladys SDK instance.
 * @param {string} [options.adminClientKey] - Key generated on a previous run.
 * @param {Function} options.saveAdminClientKey - `(key) => Promise`, persists a freshly generated key.
 * @returns {Promise<{daemon_url: string, admin_client_key: string}>} Settings of the managed daemon.
 * @example
 * const managed = await startManagedDaemon({ gladys, adminClientKey, saveAdminClientKey });
 */
export async function startManagedDaemon({ gladys, adminClientKey, saveAdminClientKey }) {
  let key = String(adminClientKey ?? '').trim();
  if (!key) {
    logger.info('First run: generating the admin client key of the Olvid daemon');
    key = generateAdminClientKey();
    // Persist BEFORE starting: a container started with a key we forgot would
    // be unreachable forever (the key only exists in its environment).
    await saveAdminClientKey(key);
  } else if (await isDaemonRunning(gladys)) {
    logger.info('The managed Olvid daemon is already running, leaving it as it is');
    return { daemon_url: MANAGED_DAEMON_URL, admin_client_key: key };
  }

  await prepareDaemonVolumes();

  logger.info(`Starting the managed Olvid daemon (${DAEMON_CONTAINER_NAME})`);
  await gladys.startContainer(DAEMON_CONTAINER_NAME, { env: { [ADMIN_KEY_ENV]: key } });

  return { daemon_url: MANAGED_DAEMON_URL, admin_client_key: key };
}

/**
 * @description Stop the managed daemon — used when the user switches to their
 * own daemon, so two Olvid clients never run for the same integration. Best
 * effort: a daemon that was never started is not an error.
 * @param {object} gladys - The Gladys SDK instance.
 * @returns {Promise<void>} Always resolves.
 * @example
 * await stopManagedDaemon(gladys);
 */
export async function stopManagedDaemon(gladys) {
  try {
    await gladys.stopContainer(DAEMON_CONTAINER_NAME);
    logger.info('Managed Olvid daemon stopped: an external daemon is configured');
  } catch (e) {
    logger.debug('No managed Olvid daemon to stop', e);
  }
}

// How often the state of the daemon container is checked while the session
// cannot connect: often enough to be useful, rarely enough not to hammer the
// host API on every retry.
const STATE_CHECK_INTERVAL_MS = 30_000;

// Minimum delay between two attempts to start the daemon container back up. The
// supervisor restarts a container that crashes, so this is only the safety net
// for a daemon that stayed down — no reason to race the supervisor.
const RESTART_INTERVAL_MS = 60_000;

// Container states the daemon can be brought back from with a start. "restarting"
// and "created" are transient states the supervisor is already driving, and a
// paused container is not something a start would fix.
const RESTARTABLE_STATUSES = new Set(['stopped', 'exited', 'dead']);

/**
 * @description Build the watcher that explains — and repairs — a failing
 * connection when Gladys is the one running the daemon. "Olvid daemon
 * unreachable" is a dead end for a user who cannot see that the container
 * itself stopped, so the state of the container is read and reported; and when
 * it is down, it is started back up rather than waited for: the supervisor
 * restarts a container that crashes, but a daemon that stayed stopped would
 * otherwise leave the integration retrying a gRPC address nothing listens on.
 * @param {object} options - Collaborators.
 * @param {object} options.gladys - The Gladys SDK instance.
 * @param {Function} [options.restartDaemon] - `() => Promise`, starts the managed daemon back up.
 * @param {Function} [options.now] - Clock, injectable for the tests.
 * @param {number} [options.intervalMs] - Minimum delay between two checks.
 * @param {number} [options.restartIntervalMs] - Minimum delay between two restarts.
 * @returns {Function} `() => Promise<object|null>`, a message when the container is not running.
 * @example
 * const watchDaemonContainer = createDaemonContainerWatch({ gladys, restartDaemon });
 */
export function createDaemonContainerWatch({
  gladys,
  restartDaemon = null,
  now = Date.now,
  intervalMs = STATE_CHECK_INTERVAL_MS,
  restartIntervalMs = RESTART_INTERVAL_MS,
}) {
  let checkedAt = 0;
  let restartedAt = 0;
  let message = null;

  const restartIfDown = async (status) => {
    if (!restartDaemon || !RESTARTABLE_STATUSES.has(status)) {
      return false;
    }
    if (restartedAt && now() - restartedAt < restartIntervalMs) {
      return false;
    }
    restartedAt = now();
    try {
      await restartDaemon();
      logger.info('Olvid daemon container started back up');
      return true;
    } catch (e) {
      logger.error(`Starting the Olvid daemon container back up failed: ${e?.message ?? e}`);
      return false;
    }
  };

  return async function watchDaemonContainer() {
    if (checkedAt && now() - checkedAt < intervalMs) {
      return message;
    }
    checkedAt = now();
    try {
      const containers = await gladys.getContainers();
      const container = (containers ?? []).find((entry) => entry.name === DAEMON_CONTAINER_NAME);
      if (!container) {
        message = null;
        return message;
      }
      if (container.status === 'running') {
        message = null;
        return message;
      }
      // The exit reason is in the container logs, which the integration cannot
      // read: point the user at them rather than paraphrasing a guess.
      logger.error(`The Olvid daemon container is "${container.status}", not running`);
      const restarted = await restartIfDown(container.status);
      message = restarted
        ? {
            en: `The Olvid daemon container had stopped (${container.status}), starting it back up. Check its logs in Gladys.`,
            fr: `Le conteneur du démon Olvid s'était arrêté (${container.status}), redémarrage en cours. Consultez ses logs dans Gladys.`,
            de: `Der Container des Olvid-Daemons war gestoppt (${container.status}), er wird neu gestartet. Prüfe seine Protokolle in Gladys.`,
            es: `El contenedor del daemon de Olvid se había detenido (${container.status}), reiniciándolo. Consulte sus registros en Gladys.`,
          }
        : {
            en: `The Olvid daemon container stopped (${container.status}). Check its logs in Gladys.`,
            fr: `Le conteneur du démon Olvid s'est arrêté (${container.status}). Consultez ses logs dans Gladys.`,
            de: `Der Container des Olvid-Daemons wurde gestoppt (${container.status}). Prüfe seine Protokolle in Gladys.`,
            es: `El contenedor del daemon de Olvid se ha detenido (${container.status}). Consulte sus registros en Gladys.`,
          };
      return message;
    } catch (e) {
      logger.debug('Reading the state of the Olvid daemon container failed', e);
      message = null;
      return message;
    }
  };
}

/**
 * @description Turn a container-lifecycle failure into a message for the
 * Configuration screen. The two cases a user can act on are a Gladys too old
 * to run sub-containers and an image that could not be pulled.
 * @param {Error} error - Error thrown by the host API.
 * @returns {{en: string, fr: string, de: string, es: string}} Multi-language status message.
 * @example
 * await gladys.setConnectionStatus(false, describeContainerError(e));
 */
export function describeContainerError(error) {
  const reason = error?.message ?? 'unknown error';
  if (error?.status === 404) {
    return {
      en: `The Olvid daemon container is unknown to this Gladys (${reason}). Update Gladys, or switch the "Olvid daemon" field to "My own daemon".`,
      fr: `Le conteneur du démon Olvid est inconnu de ce Gladys (${reason}). Mettez Gladys à jour, ou basculez le champ « Démon Olvid » sur « Mon propre démon ».`,
      de: `Der Container des Olvid-Daemons ist dieser Gladys-Instanz unbekannt (${reason}). Aktualisiere Gladys oder stelle das Feld „Olvid-Daemon“ auf „Mein eigener Daemon“ um.`,
      es: `Esta instancia de Gladys no conoce el contenedor del daemon de Olvid (${reason}). Actualice Gladys o cambie el campo «Daemon de Olvid» a «Mi propio daemon».`,
    };
  }
  return {
    en: `Starting the Olvid daemon failed: ${reason}`,
    fr: `Le démarrage du démon Olvid a échoué : ${reason}`,
    de: `Der Start des Olvid-Daemons ist fehlgeschlagen: ${reason}`,
    es: `El inicio del daemon de Olvid ha fallado: ${reason}`,
  };
}
