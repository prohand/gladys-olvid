import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  COMMAND_MAX_AGE_MS,
  COMMANDS_OFF,
  createCommandHistory,
  isHelpCommand,
  isStaleCommand,
  parseCommand,
  parseCommandList,
} from '../src/commands.js';

test('parseCommand splits the command word from its arguments', () => {
  assert.deepEqual(parseCommand('!garage open', '!'), { command: 'garage', arguments: 'open' });
  assert.deepEqual(parseCommand('/heating 21 °C', '/'), {
    command: 'heating',
    arguments: '21 °C',
  });
  assert.deepEqual(parseCommand('#lights', '#'), { command: 'lights', arguments: '' });
});

test('parseCommand lowercases the command word, never the arguments', () => {
  // A phone keyboard capitalizes the first letter, and the core compares with ===.
  assert.deepEqual(parseCommand('!Garage Open', '!'), { command: 'garage', arguments: 'Open' });
});

test('parseCommand tolerates spaces and line breaks', () => {
  assert.deepEqual(parseCommand('! garage   open', '!'), { command: 'garage', arguments: 'open' });
  assert.deepEqual(parseCommand('!note buy\nmilk', '!'), {
    command: 'note',
    arguments: 'buy\nmilk',
  });
});

test('parseCommand ignores what is not a command', () => {
  assert.equal(parseCommand('turn on the light', '!'), null);
  assert.equal(parseCommand('hello !garage', '!'), null, 'the prefix must come first');
  assert.equal(parseCommand('!', '!'), null, 'a prefix alone is not a command');
  assert.equal(parseCommand('!   ', '!'), null);
  assert.equal(parseCommand('/garage', '!'), null, 'another prefix');
});

test('parseCommand finds nothing when the commands are off', () => {
  assert.equal(parseCommand('!garage open', COMMANDS_OFF), null);
  assert.equal(parseCommand('!garage open', ''), null);
  assert.equal(parseCommand('!garage open', null), null);
});

test('parseCommand keeps the values within the core limits', () => {
  const parsed = parseCommand(`!${'a'.repeat(500)} ${'b'.repeat(2000)}`, '!');
  assert.equal(parsed.command.length, 100);
  assert.equal(parsed.arguments.length, 1000);
});

test('isStaleCommand drops a command caught up long after it was sent', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  assert.equal(isStaleCommand(new Date(now - 60_000), now), false);
  assert.equal(isStaleCommand(new Date(now - COMMAND_MAX_AGE_MS - 1), now), true);
  // No usable date: the message is live, the daemon just did not stamp it.
  assert.equal(isStaleCommand(undefined, now), false);
  assert.equal(isStaleCommand(new Date('invalid'), now), false);
});

test('isHelpCommand knows the help word of every language', () => {
  for (const word of ['help', 'aide', 'hilfe', 'ayuda']) {
    assert.equal(isHelpCommand(word), true, word);
  }
  assert.equal(isHelpCommand('garage'), false);
  // parseCommand lowercases: "!Aide" is a help command too.
  assert.equal(isHelpCommand(parseCommand('!Aide', '!').command), true);
});

test('parseCommandList writes each command with the prefix in use', () => {
  assert.deepEqual(parseCommandList('garage open, !alarm on; /lights', '!'), [
    '!garage open',
    '!alarm on',
    '!lights',
  ]);
  assert.deepEqual(parseCommandList('garage open', '/'), ['/garage open']);
});

test('parseCommandList drops empty items and duplicates, and is bounded', () => {
  assert.deepEqual(parseCommandList(' , garage ,, !garage ;', '!'), ['!garage']);
  assert.deepEqual(parseCommandList('', '!'), []);
  assert.deepEqual(parseCommandList('garage', COMMANDS_OFF), []);
  const many = Array.from({ length: 80 }, (_, i) => `c${i}`).join(',');
  assert.equal(parseCommandList(many, '!').length, 50);
  assert.equal(parseCommandList('x'.repeat(500), '!')[0].length, 201);
});

test('the command history counts each command, the latest first', () => {
  const history = createCommandHistory();
  history.record({ command: 'garage', arguments: 'open' });
  history.record({ command: 'alarm', arguments: '' });
  history.record({ command: 'garage', arguments: 'Open' });
  assert.deepEqual(history.list(), [
    { line: 'garage Open', count: 2 },
    { line: 'alarm', count: 1 },
  ]);
});

test('the command history forgets the oldest command past its size', () => {
  const history = createCommandHistory({ max: 2 });
  history.record({ command: 'a', arguments: '' });
  history.record({ command: 'b', arguments: '' });
  history.record({ command: 'a', arguments: '' });
  history.record({ command: 'c', arguments: '' });
  assert.deepEqual(
    history.list().map((entry) => entry.line),
    ['c', 'a'],
  );
});

test('the command history hands out copies', () => {
  const history = createCommandHistory();
  history.record({ command: 'garage', arguments: 'open' });
  history.list()[0].count = 99;
  assert.equal(history.list()[0].count, 1);
});
