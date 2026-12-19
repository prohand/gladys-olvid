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

// Command words answered by the integration itself with the help: the English
// word and the ones of the other languages of the Gladys interface. A scene
// using one of them still fires (see handleCommand): the help is added, never
// in its way.
export const HELP_COMMANDS = ['help', 'aide', 'hilfe', 'ayuda'];

// Bounds of the command list shown by the help: typed in a one-line field, so
// a long list is a mistake, and the help must stay readable in a chat bubble.
const COMMAND_LIST_MAX_ITEMS = 50;
const COMMAND_LIST_MAX_ITEM_LENGTH = 200;

/**
 * @description Tell whether a command asks for the help.
 * @param {string} command - Command word, as parseCommand returns it (lowercase).
 * @returns {boolean} True for "help" and its translations.
 * @example
 * isHelpCommand('aide'); // true
 */
export function isHelpCommand(command) {
  return HELP_COMMANDS.includes(command);
}

/**
 * @description Turn the `command_list` of the form into the lines the help
 * shows: one command per item, separated by commas or semicolons (the field
 * is a single line), each written with the prefix in use whether or not the
 * administrator typed it.
 * @param {string} list - The `command_list` of the configuration.
 * @param {string} prefix - The `command_prefix` of the configuration.
 * @returns {string[]} The commands, in the order typed, without duplicates.
 * @example
 * parseCommandList('garage open, !alarm on', '!'); // ['!garage open', '!alarm on']
 */
export function parseCommandList(list, prefix) {
  if (typeof list !== 'string' || !prefix || prefix === COMMANDS_OFF) {
    return [];
  }
  const commands = [];
  for (const raw of list.split(/[;,\n]/)) {
    let item = raw.trim();
    // Typed with any of the prefixes: the one in use is put back below.
    while (COMMAND_PREFIXES.includes(item[0])) {
      item = item.slice(1).trimStart();
    }
    if (item === '') {
      continue;
    }
    const line = `${prefix}${item.slice(0, COMMAND_LIST_MAX_ITEM_LENGTH)}`;
    if (!commands.includes(line)) {
      commands.push(line);
    }
    if (commands.length === COMMAND_LIST_MAX_ITEMS) {
      break;
    }
  }
  return commands;
}

// Distinct commands kept by the history below: enough to see what was tried
// while building scenes, small enough for the action result to stay readable.
export const COMMAND_HISTORY_MAX = 30;
const COMMAND_HISTORY_MAX_LINE_LENGTH = 200;

/**
 * @description Remember the commands passed to the scenes, for the
 * `recent_commands` action: the administrator picks the right ones for the
 * `command_list` instead of retyping them.
 *
 * Why a list to pick from, and not a `command_list` filled automatically: the
 * SDK does not say whether a scene matched a command, so a typo looks exactly
 * like a real command and would end up in the help. Kept in memory only
 * (since the integration started): it serves a test session in front of the
 * scene editor, not an audit log.
 * @param {object} [options] - Options.
 * @param {number} [options.max] - Distinct commands kept; the oldest go first.
 * @returns {{ record: Function, list: Function }} The history.
 * @example
 * const history = createCommandHistory();
 * history.record({ command: 'garage', arguments: 'open' });
 * history.list(); // [{ line: 'garage open', count: 1 }]
 */
export function createCommandHistory({ max = COMMAND_HISTORY_MAX } = {}) {
  // Insertion order = order of the last use: the latest is at the end.
  const entries = new Map();
  return {
    record: ({ command, arguments: args = '' }) => {
      const line = `${command} ${args}`
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, COMMAND_HISTORY_MAX_LINE_LENGTH);
      if (line === '') {
        return;
      }
      // "!garage Open" and "!garage open" are one entry: the last spelling wins.
      const key = line.toLowerCase();
      const count = (entries.get(key)?.count ?? 0) + 1;
      entries.delete(key);
      entries.set(key, { line, count });
      if (entries.size > max) {
        entries.delete(entries.keys().next().value);
      }
    },
    // The most recent first.
    list: () => [...entries.values()].reverse().map((entry) => ({ ...entry })),
  };
}
