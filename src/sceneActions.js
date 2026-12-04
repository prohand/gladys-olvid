// -----------------------------------------------------------------------------
// Handlers of the manifest `scene_actions` — what a scene asks Olvid to do.
//
// `send_to_discussion` posts a text in ANY discussion of the Gladys profile:
// a one-to-one discussion (a linked contact or not: being an Olvid contact of
// Gladys already took a mutual invitation) or a group Gladys joined — a family
// group, a read-only group of announcements. The core's own "send a message"
// action can only reach a linked Gladys user.
//
// The scene stores a discussion CODE, shown by the "List the discussions"
// button: the scene editor can only list devices and houses by itself, and a
// discussion title is neither unique nor stable (anybody can name a group
// "Family").
// -----------------------------------------------------------------------------

import { describeOlvidError } from './olvid/daemon.js';

/**
 * @description Build the scene action handlers, bound to the daemon session.
 * Throwing fails the action only: the scene logs the message and goes on.
 * @param {object} deps - Collaborators.
 * @param {object} deps.daemon - The Olvid daemon session.
 * @returns {Record<string, Function>} Handlers, keyed by manifest scene action key.
 * @example
 * const sceneActions = buildSceneActions({ daemon });
 * gladys.onSceneAction('send_to_discussion', sceneActions.send_to_discussion);
 */
export function buildSceneActions({ daemon }) {
  return {
    send_to_discussion: async (fields = {}) => {
      const text = String(fields.text ?? '').trim();
      if (!text) {
        throw new Error('the message to send is empty');
      }
      try {
        await daemon.sendToDiscussion(fields.discussion, { text });
      } catch (e) {
        throw new Error(describeOlvidError(e), { cause: e });
      }
    },
  };
}
