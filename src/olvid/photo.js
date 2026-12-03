// -----------------------------------------------------------------------------
// Photo of the Olvid profile Gladys drives.
//
// The Gladys Configuration screen has no file field, so the photo is given as
// a URL, downloaded here and handed over to the daemon. The download is
// bounded on every side (scheme, time, size, format): the URL is typed by an
// administrator, but the server behind it is not ours.
// -----------------------------------------------------------------------------

// Largest photo accepted. Olvid shrinks a profile photo to a small square
// anyway: a bigger file is a mistake (a raw camera picture), not a need.
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_DOWNLOAD_TIMEOUT_MS = 15_000;

// Formats the Olvid apps display, recognized by their first bytes rather than
// by the Content-Type a server may get wrong.
const SIGNATURES = [
  { extension: 'jpg', bytes: [0xff, 0xd8, 0xff] },
  { extension: 'png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
];

/**
 * @description Tell the format of an image from its first bytes.
 * @param {Uint8Array} payload - The image.
 * @returns {string|null} `jpg`, `png`, or null for anything else.
 * @example
 * imageExtension(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])); // 'jpg'
 */
export function imageExtension(payload) {
  const found = SIGNATURES.find(({ bytes }) =>
    bytes.every((byte, index) => payload[index] === byte),
  );
  return found?.extension ?? null;
}

/**
 * @description Download a profile photo.
 * @param {string} url - http(s) address of a JPEG or PNG image.
 * @param {object} [options] - Seams for the tests.
 * @param {Function} [options.fetchImpl] - `fetch`-compatible function.
 * @param {number} [options.maxBytes] - Largest accepted image.
 * @param {number} [options.timeoutMs] - Longest wait for the whole download.
 * @returns {Promise<{ payload: Uint8Array, extension: string }>} The image.
 * @example
 * const photo = await downloadProfilePhoto('https://example.org/gladys.png');
 */
export async function downloadProfilePhoto(
  url,
  { fetchImpl = fetch, maxBytes = PHOTO_MAX_BYTES, timeoutMs = PHOTO_DOWNLOAD_TIMEOUT_MS } = {},
) {
  let parsed;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    throw new Error('the photo address is not a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('the photo address must start with https:// or http://');
  }

  const signal = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(parsed, { signal, redirect: 'follow' });
  } catch (e) {
    throw new Error(`the photo could not be downloaded (${e?.cause?.code ?? e.message})`, {
      cause: e,
    });
  }
  if (!response.ok) {
    throw new Error(`the photo could not be downloaded (HTTP ${response.status})`);
  }
  if (Number(response.headers?.get?.('content-length')) > maxBytes) {
    throw tooBig(maxBytes);
  }

  // Read chunk by chunk: a server that announces no length (or lies about it)
  // must not make us hold more than the limit in memory.
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        throw tooBig(maxBytes);
      }
      chunks.push(chunk);
    }
  } catch (e) {
    if (e.code === 'PHOTO_TOO_BIG') {
      throw e;
    }
    throw new Error(`the photo download was interrupted (${e.message})`, { cause: e });
  }

  const payload = new Uint8Array(Buffer.concat(chunks));
  const extension = imageExtension(payload);
  if (!extension) {
    throw new Error('the photo must be a JPEG or PNG image');
  }
  return { payload, extension };
}

function tooBig(maxBytes) {
  const limit =
    maxBytes >= 1024 * 1024
      ? `${Math.round(maxBytes / 1024 / 1024)} MB`
      : `${Math.round(maxBytes / 1024)} KB`;
  const error = new Error(`the photo is larger than ${limit}`);
  error.code = 'PHOTO_TOO_BIG';
  return error;
}
