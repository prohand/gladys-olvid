// -----------------------------------------------------------------------------
// Identifiers exchanged with Gladys.
//
// Gladys stores a `contact_id` string per linked user, and that id has to stay
// valid for years. The Olvid daemon exposes two identifiers for a contact:
//
//   - `contact.id` (uint64): a row id, LOCAL to the daemon database. It is
//     reassigned when the daemon is restored from a backup;
//   - the "bytes identifier" (ContactGetBytesIdentifier): the cryptographic
//     identity of the contact, stable for the lifetime of their Olvid profile.
//
// So Gladys sees the bytes identifier (base64url, URL-safe and printable), and
// this module owns the translation to the daemon-local id used by every RPC.
//
// A DISCUSSION (one-to-one or group) targeted by a scene gets the same
// treatment, shortened: a scene author copies its code by hand, so it is a
// short hash of the discussion bytes identifier — stable across a backup
// restore, and revealing nothing of the identity behind it.
// -----------------------------------------------------------------------------

import { createHash } from 'node:crypto';

// 16 hex characters (64 bits): short enough to copy, too long to be forged by
// someone creating groups until one hashes to the code a scene uses.
const DISCUSSION_CODE_LENGTH = 16;

/**
 * Encode an Olvid bytes identifier into the contact id given to Gladys.
 * @param {Uint8Array} bytesIdentifier - Cryptographic identifier of the contact.
 * @returns {string} The base64url contact id.
 * @example
 * encodeContactKey(await client.contactGetBytesIdentifier({ contactId }));
 */
export function encodeContactKey(bytesIdentifier) {
  return Buffer.from(bytesIdentifier).toString('base64url');
}

/**
 * Shorten a contact id for the logs: the full identifier is long and is, by
 * itself, enough to invite the contact — no need to spread it in log files.
 * @param {string} contactKey - Contact id as given to Gladys.
 * @returns {string} A short, non-reversible-looking prefix.
 * @example
 * shortenContactKey('AAAAB3Nza…'); // 'AAAAB3Nz…'
 */
export function shortenContactKey(contactKey) {
  if (typeof contactKey !== 'string' || contactKey.length <= 8) {
    return String(contactKey);
  }
  return `${contactKey.slice(0, 8)}…`;
}

/**
 * Derive the code a scene uses to target a discussion.
 * @param {Uint8Array} bytesIdentifier - Bytes identifier of the discussion (DiscussionGetBytesIdentifier).
 * @returns {string} 16 lowercase hex characters.
 * @example
 * encodeDiscussionCode(await client.discussionGetBytesIdentifier({ discussionId }));
 */
export function encodeDiscussionCode(bytesIdentifier) {
  return createHash('sha256')
    .update(Buffer.from(bytesIdentifier))
    .digest('hex')
    .slice(0, DISCUSSION_CODE_LENGTH);
}

/**
 * Clean a discussion code typed by a user: spaces and case do not matter.
 * @param {unknown} code - Code as typed in the scene action.
 * @returns {string} The normalized code ('' when empty).
 * @example
 * normalizeDiscussionCode(' 3F9A2C1B7D4E8A01 '); // '3f9a2c1b7d4e8a01'
 */
export function normalizeDiscussionCode(code) {
  return String(code ?? '')
    .replace(/\s+/g, '')
    .toLowerCase();
}
