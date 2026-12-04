import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildSceneActions } from '../src/sceneActions.js';

const recordingDaemon = (error = null) => {
  const sent = [];
  return {
    sent,
    async sendToDiscussion(code, message) {
      if (error) {
        throw error;
      }
      sent.push({ code, ...message });
    },
  };
};

test('send_to_discussion hands the code and the text to the daemon', async () => {
  const daemon = recordingDaemon();
  const result = await buildSceneActions({ daemon }).send_to_discussion({
    discussion: '3f9a2c1b7d4e8a01',
    text: '  Washing machine done  ',
  });
  assert.equal(result, undefined, 'no outputs');
  assert.deepEqual(daemon.sent, [{ code: '3f9a2c1b7d4e8a01', text: 'Washing machine done' }]);
});

test('send_to_discussion refuses an empty message', async () => {
  const daemon = recordingDaemon();
  await assert.rejects(
    buildSceneActions({ daemon }).send_to_discussion({ discussion: 'abc', text: '  ' }),
    /empty/,
  );
  assert.equal(daemon.sent.length, 0);
});

test('send_to_discussion fails the action with a readable reason', async () => {
  const error = Object.assign(new Error('permission denied'), { code: 'PERMISSION_DENIED' });
  await assert.rejects(
    buildSceneActions({ daemon: recordingDaemon(error) }).send_to_discussion({
      discussion: 'abc',
      text: 'hi',
    }),
    { message: 'permission denied (PERMISSION_DENIED)' },
  );
});
