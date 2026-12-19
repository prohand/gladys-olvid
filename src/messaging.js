// -----------------------------------------------------------------------------
// Routing of the messages exchanged with Gladys.
//
// Two directions, two rules:
//
//   - OLVID -> GLADYS: a contact who linked their account speaks with the
//     authority of that Gladys user, so an unknown contact must NOT reach the
//     brain. `publishMessage` enforces it server-side (404 on an unlinked
//     contact); this module turns that 404 into the linking conversation:
//     the user pastes the code shown by the Gladys UI, we relay it with
//     `linkContact`, and from then on they talk to their home.
//
//     A message starting with the command prefix ("!garage open") is not
//     for the brain: it fires the `command_received` scene trigger instead
//     (src/commands.js) — for a linked contact only, since a scene acts on
//     the house with the authority of a Gladys user.
//
//   - GLADYS -> OLVID: `onSendMessage` hands us the contact resolved by
//     Gladys and the message to deliver — a reply of the brain, or a
//     notification sent to that user.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';

import { isHelpCommand, isStaleCommand, parseCommand, parseCommandList } from './commands.js';
import { channelText } from './i18n.js';
import { shortenContactKey } from './olvid/identifiers.js';
import { truncateIncoming } from './text.js';

const logger = createLogger({ name: 'messaging' });

// Key of the scene trigger declared in the manifest `scene_triggers`. Never
// renamed: it is stored in every scene using it.
export const COMMAND_TRIGGER_KEY = 'command_received';

// Messages an UNLINKED contact may send in a window before being ignored.
// Invitations are accepted automatically by default, so anybody holding the
// invitation link can talk to the bot: without a bound, they could try linking
// codes in a loop (one `linkContact` call each), and make the bot answer every
// message. Five tries cover a user who mistyped their code; the window matches
// the lifetime of a Gladys linking code.
export const LINK_ATTEMPTS_MAX = 5;
export const LINK_ATTEMPTS_WINDOW_MS = 15 * 60_000;

/**
 * @description Count the messages of unlinked contacts, per contact, over a
 * window opened by their first message. Past the limit the contact is ignored
 * — no linking attempt, no answer — until that window closes; the next message
 * opens a fresh one.
 * @param {object} [options] - Options.
 * @param {number} [options.maxAttempts] - Messages allowed per window.
 * @param {number} [options.windowMs] - Length of the window.
 * @param {Function} [options.now] - Clock, injectable for the tests.
 * @returns {{ isBlocked: Function, record: Function, reset: Function }} The limiter.
 * @example
 * const linkAttempts = createLinkAttemptLimiter();
 */
export function createLinkAttemptLimiter({
  maxAttempts = LINK_ATTEMPTS_MAX,
  windowMs = LINK_ATTEMPTS_WINDOW_MS,
  now = Date.now,
} = {}) {
  const windows = new Map();

  // The open window of a contact; a closed one is forgotten, so the map only
  // holds the contacts heard from in the last window.
  const current = (contactKey) => {
    const entry = windows.get(contactKey);
    if (entry && now() - entry.openedAt < windowMs) {
      return entry;
    }
    windows.delete(contactKey);
    return null;
  };

  return {
    isBlocked: (contactKey) => (current(contactKey)?.count ?? 0) >= maxAttempts,
    // Returns true when this attempt was the last one allowed.
    record: (contactKey) => {
      const entry = current(contactKey) ?? { openedAt: now(), count: 0 };
      entry.count += 1;
      windows.set(contactKey, entry);
      return entry.count >= maxAttempts;
    },
    reset: (contactKey) => windows.delete(contactKey),
  };
}

/**
 * @description Tell whether a message looks like a Gladys linking code rather
 * than a sentence: short, no space, letters and digits only. A false positive
 * costs nothing (the code is simply refused and the message is then published),
 * it only decides which call is tried first.
 * @param {string} text - Trimmed body of the Olvid message.
 * @returns {boolean} True when the text may be a linking code.
 * @example
 * looksLikeLinkCode('AB23CD45'); // true
 */
export function looksLikeLinkCode(text) {
  return /^[a-z0-9-]{4,16}$/i.test(text ?? '');
}

/**
 * @description Route a message received in Olvid: publish it to the brain when
 * the contact is linked, run the linking flow when they are not.
 * @param {object} deps - Collaborators.
 * @param {object} deps.gladys - The Gladys SDK instance.
 * @param {object} deps.daemon - The Olvid daemon session (`sendMessage`).
 * @param {Map<string, string>} deps.languages - Contact id -> language of the linked user.
 * @param {object} [deps.linkAttempts] - Limiter of the unlinked contacts (createLinkAttemptLimiter).
 * @param {string} [deps.commandPrefix] - The `command_prefix` of the configuration ('off' or absent: no commands).
 * @param {boolean} [deps.ignoreUnlinked] - Answer nothing to an unlinked contact (`ignore_unlinked_contacts`).
 * @param {string} [deps.commandList] - The `command_list` of the configuration, shown by the help.
 * @param {object} [deps.commandHistory] - Commands passed to the scenes (createCommandHistory).
 * @param {object} incoming - The message, as normalized by the daemon module.
 * @returns {Promise<void>} Resolves once the message has been handled.
 * @example
 * await handleIncomingMessage({ gladys, daemon, languages }, incoming);
 */
export async function handleIncomingMessage(
  {
    gladys,
    daemon,
    languages,
    linkAttempts = null,
    commandPrefix = null,
    ignoreUnlinked = false,
    commandList = '',
    commandHistory = null,
  },
  { contactKey, contactName, text, attachmentsCount, receivedAt },
) {
  const body = (text ?? '').trim();
  const shortKey = shortenContactKey(contactKey);

  if (body.length === 0) {
    logger.info(`Ignoring an empty message from ${shortKey}`);
    return;
  }

  const language = languages.get(contactKey) ?? null;
  const reply = (key, params) =>
    daemon.sendMessage(contactKey, { text: channelText(key, language, params) });

  const command = parseCommand(body, commandPrefix);
  if (command) {
    // Only an unlinked contact can be over the limit (a link resets it): keep
    // the silence, without even asking Gladys whether it is linked.
    if (linkAttempts?.isBlocked(contactKey)) {
      logger.debug(`Ignoring a command of the blocked unlinked contact ${shortKey}`);
      return;
    }
    const handled = await handleCommand(
      { gladys, daemon, languages, commandPrefix, commandList, commandHistory },
      { contactKey, contactName, receivedAt, command },
    );
    if (handled) {
      return;
    }
    // Not linked: the same answer (and the same bound) as any other message
    // of an unlinked contact — a command is never offered to the brain.
    await answerUnlinked({ linkAttempts, reply, ignoreUnlinked }, { contactKey, mayBeCode: false });
    return;
  }

  // A linking code is short and wordless. When the message looks like one, try
  // the linking first — a linked user typing "ok" is not held back, since an
  // invalid code falls through to the brain right after.
  // A contact over the limit gets no linking attempt; its message is still
  // offered to the brain, which is what a linked user typing short words needs.
  const blocked = linkAttempts?.isBlocked(contactKey) ?? false;
  const mayBeCode = looksLikeLinkCode(body);
  if (mayBeCode && !blocked) {
    const linked = await tryLink({ gladys, languages }, { contactKey, contactName, body });
    if (linked) {
      linkAttempts?.reset(contactKey);
      logger.info(`Contact ${shortKey} linked to the Gladys user ${linked.first_name}`);
      await daemon.sendMessage(contactKey, {
        text: channelText('link_success', linked.language, { firstName: linked.first_name }),
      });
      return;
    }
  }

  const published = await tryPublish(
    { gladys, languages },
    { contactKey, body, receivedAt, attachmentsCount, reply },
  );
  if (published) {
    return;
  }

  await answerUnlinked({ linkAttempts, reply, ignoreUnlinked }, { contactKey, mayBeCode });
}

// Not linked (and no valid code). Over the limit: silence, so a loop of
// guesses gets neither a linking attempt nor an answer. With `ignoreUnlinked`
// the attempt is still counted — the bound on code guesses holds — but never
// answered.
async function answerUnlinked({ linkAttempts, reply, ignoreUnlinked }, { contactKey, mayBeCode }) {
  const shortKey = shortenContactKey(contactKey);
  if (linkAttempts?.isBlocked(contactKey)) {
    logger.debug(
      `Ignoring the unlinked contact ${shortKey}: too many messages without a valid code`,
    );
    return;
  }
  const lastAllowed = linkAttempts?.record(contactKey) ?? false;
  if (ignoreUnlinked) {
    logger.info(
      `Message from the unlinked contact ${shortKey} ignored (unlinked contacts ignored)`,
    );
    return;
  }
  if (lastAllowed) {
    logger.warn(
      `The unlinked contact ${shortKey} sent ${LINK_ATTEMPTS_MAX} messages without a valid code: ` +
        `ignored for up to ${LINK_ATTEMPTS_WINDOW_MS / 60_000} min`,
    );
    await reply('link_blocked');
    return;
  }
  logger.info(`Message from the unlinked contact ${shortKey}, sending the linking instructions`);
  await reply(mayBeCode ? 'link_failed' : 'not_linked');
}

/**
 * @description Run an Olvid command: fire the `command_received` scene trigger
 * for a linked contact, and say in the discussion what became of it.
 *
 * Linked or not is asked to Gladys at each command (`getContacts`), not read
 * from the language cache: a link revoked from the Gladys UI is not notified
 * to the integration, and a scene acts on the house. Commands are rare, the
 * extra request is cheap.
 * @param {object} deps - Collaborators (gladys, daemon, languages).
 * @param {object} message - The contact, the reception time and the parsed command.
 * @returns {Promise<boolean>} False when the contact is not linked (nothing was sent).
 */
async function handleCommand(
  { gladys, daemon, languages, commandPrefix, commandList, commandHistory },
  { contactKey, contactName, receivedAt, command },
) {
  const shortKey = shortenContactKey(contactKey);
  let linked;
  try {
    linked = (await gladys.getContacts()).find((contact) => contact.contact_id === contactKey);
  } catch (e) {
    logger.error(`Checking the link of ${shortKey} before a command failed: ${e.message}`);
    await daemon.sendMessage(contactKey, {
      text: channelText('command_failed', languages.get(contactKey) ?? null),
    });
    return true;
  }
  if (!linked?.user) {
    languages.delete(contactKey);
    return false;
  }

  const { user } = linked;
  if (user.language) {
    languages.set(contactKey, user.language);
  }
  const reply = (key, params) =>
    daemon.sendMessage(contactKey, { text: channelText(key, user.language, params) });
  const sceneEvent = {
    command: command.command,
    arguments: command.arguments,
    contact_name: String(contactName ?? '').slice(0, 1000),
    user_first_name: user.first_name ?? null,
    user_selector: user.selector ?? null,
  };

  if (isHelpCommand(command.command)) {
    logger.info(`Help asked by ${shortKey}`);
    await reply('command_help', {
      prefix: commandPrefix,
      commands: parseCommandList(commandList, commandPrefix),
    });
    if (!isStaleCommand(receivedAt)) {
      await gladys
        .publishSceneEvent(COMMAND_TRIGGER_KEY, sceneEvent)
        .catch((e) => logger.warn(`Passing the help command to the scenes failed: ${e.message}`));
    }
    return true;
  }

  if (isStaleCommand(receivedAt)) {
    logger.warn(`Command "${command.command}" from ${shortKey} received too long ago: not run`);
    await reply('command_stale', { command: command.command });
    return true;
  }

  try {
    await gladys.publishSceneEvent(COMMAND_TRIGGER_KEY, sceneEvent);
  } catch (e) {
    logger.error(`Firing the command "${command.command}" failed: ${e.message}`);
    await reply('command_failed');
    return true;
  }
  logger.info(`Command "${command.command}" from ${shortKey} sent to the scenes`);
  // Only a command that reached the scenes: not the help, not a stale or failed one.
  commandHistory?.record(command);
  await reply('command_sent', { command: command.command });
  return true;
}

async function tryPublish(
  { gladys, languages },
  { contactKey, body, receivedAt, attachmentsCount, reply },
) {
  try {
    await gladys.publishMessage(contactKey, truncateIncoming(body), { createdAt: receivedAt });
    if (attachmentsCount > 0) {
      // The brain only reads text: say so rather than dropping it silently.
      await reply('attachment_ignored');
    }
    return true;
  } catch (e) {
    if (e.status === 404) {
      // Unknown contact: not linked (or unlinked since our last refresh).
      languages.delete(contactKey);
      return false;
    }
    logger.error(`Publishing a message to Gladys failed: ${e.message}`);
    await reply('send_failed');
    // Handled: reporting twice would spam the discussion.
    return true;
  }
}

async function tryLink({ gladys, languages }, { contactKey, contactName, body }) {
  try {
    const user = await gladys.linkContact(body, contactKey, contactName);
    languages.set(contactKey, user.language);
    return user;
  } catch (e) {
    if (e.status === 404) {
      return null;
    }
    logger.error(`Linking a contact failed: ${e.message}`);
    return null;
  }
}

/**
 * @description Refresh the "contact id -> language of the linked user" map,
 * used to answer an unlinked contact in a language they understand and to greet
 * a freshly linked one.
 * @param {object} gladys - The Gladys SDK instance.
 * @param {Map<string, string>} languages - Map to update in place.
 * @returns {Promise<Map<string, string>>} The updated map.
 * @example
 * await refreshContactLanguages(gladys, languages);
 */
export async function refreshContactLanguages(gladys, languages) {
  const contacts = await gladys.getContacts();
  languages.clear();
  for (const contact of contacts) {
    if (contact.user?.language) {
      languages.set(contact.contact_id, contact.user.language);
    }
  }
  logger.info(`${contacts.length} Gladys user(s) linked to an Olvid contact`);
  return languages;
}
