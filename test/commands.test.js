import { test } from 'node:test';
import assert from 'node:assert/strict';

import { COMMAND_MAX_AGE_MS, COMMANDS_OFF, isStaleCommand, parseCommand } from '../src/commands.js';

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
