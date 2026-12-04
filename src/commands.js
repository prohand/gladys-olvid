// -----------------------------------------------------------------------------
// Olvid commands: messages that start a scene instead of reaching the brain.
//
// A message such as "!garage open" is a command when "!" is the prefix chosen
// in the form: it fires the `command_received` scene trigger declared in the
// manifest, with `command = "garage"` and `arguments = "open"`, and never goes
// to the AI.
//
// Why a command word, and not a regex on the whole text: the Gladys core
// matches a trigger by plain equality on its fields (empty = any value), no
// operator and no regex. Splitting the word out of the message is what lets a
// scene author type "garage" in the trigger card and get exactly that.
// -----------------------------------------------------------------------------

// Value of the `command_prefix` select that turns the commands off: every
// message then goes to the brain, as before the feature existed.
export const COMMANDS_OFF = 'off';

// The prefixes the form offers. A select rather than free text: a letter or a
// word as prefix would turn ordinary sentences into commands.
export const COMMAND_PREFIXES = ['!', '/', '#', COMMANDS_OFF];

// A command received longer ago than this is NOT run. Messages received while
// the integration was down are caught up when it comes back (see
// `catchUpUnreadMessages`): opening the garage an hour after it was asked is
// worse than not opening it at all.
export const COMMAND_MAX_AGE_MS = 5 * 60_000;

// Scene event strings are capped by the core (1000 characters); a command word
// is short by nature.
const MAX_COMMAND_LENGTH = 100;
const MAX_ARGUMENTS_LENGTH = 1000;

/**
 * @description Read a command out of a message: the word right after the
 * prefix, lowercased (a phone keyboard capitalizes the first letter, and the
 * core compares with ===), and the rest of the message as its arguments.
 * @param {string} text - Trimmed body of the Olvid message.
 * @param {string} prefix - The `command_prefix` of the configuration.
 * @returns {{ command: string, arguments: string } | null} The command, or
 * null when the message is not one (commands off, no prefix, no word after it).
 * @example
 * parseCommand('!Garage open', '!'); // { command: 'garage', arguments: 'open' }
 */
export function parseCommand(text, prefix) {
  if (!prefix || prefix === COMMANDS_OFF || typeof text !== 'string') {
    return null;
  }
  if (!text.startsWith(prefix)) {
    return null;
  }
  const match = text.slice(prefix.length).match(/^\s*(\S+)\s*([\s\S]*)$/);
  if (!match) {
    return null;
  }
  return {
    command: match[1].toLowerCase().slice(0, MAX_COMMAND_LENGTH),
    arguments: match[2].trim().slice(0, MAX_ARGUMENTS_LENGTH),
  };
}

/**
 * @description Tell whether a command is too old to be run (see COMMAND_MAX_AGE_MS).
 * @param {Date|undefined} receivedAt - When the message was received.
 * @param {number} [now] - Current time, injectable for the tests.
 * @returns {boolean} True when the command must be dropped.
 * @example
 * isStaleCommand(new Date(Date.now() - 3_600_000)); // true
 */
export function isStaleCommand(receivedAt, now = Date.now()) {
  if (!(receivedAt instanceof Date) || Number.isNaN(receivedAt.getTime())) {
    return false;
  }
  return now - receivedAt.getTime() > COMMAND_MAX_AGE_MS;
}
