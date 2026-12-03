import { test } from 'node:test';
import assert from 'node:assert/strict';

import { downloadProfilePhoto, imageExtension } from '../src/olvid/photo.js';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

// A `fetch` answering with the given body, delivered in the given chunks.
function fakeFetch({ status = 200, chunks = [JPEG], headers = {} } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url: String(url), options });
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(headers),
      body: (async function* () {
        yield* chunks;
      })(),
    };
  };
  return { fetchImpl, calls };
}

test('JPEG and PNG images are recognized by their first bytes', () => {
  assert.equal(imageExtension(JPEG), 'jpg');
  assert.equal(imageExtension(PNG), 'png');
  assert.equal(imageExtension(new TextEncoder().encode('<html>')), null);
  assert.equal(imageExtension(new Uint8Array()), null);
});

test('a photo is downloaded, whatever the size of its chunks', async () => {
  const { fetchImpl, calls } = fakeFetch({ chunks: [PNG.subarray(0, 3), PNG.subarray(3)] });

  const photo = await downloadProfilePhoto('https://example.org/gladys.png', { fetchImpl });

  assert.equal(photo.extension, 'png');
  assert.deepEqual(photo.payload, PNG);
  assert.equal(calls[0].url, 'https://example.org/gladys.png');
  assert.ok(calls[0].options.signal, 'the download is bounded in time');
});

test('only http(s) addresses are fetched', async () => {
  const { fetchImpl, calls } = fakeFetch();
  for (const url of ['file:///etc/passwd', 'ftp://example.org/a.jpg', 'not a url', '']) {
    await assert.rejects(downloadProfilePhoto(url, { fetchImpl }), /URL|https:\/\//);
  }
  assert.equal(calls.length, 0);
});

test('an HTTP error is reported with its status', async () => {
  const { fetchImpl } = fakeFetch({ status: 404 });
  await assert.rejects(
    downloadProfilePhoto('https://example.org/missing.jpg', { fetchImpl }),
    /HTTP 404/,
  );
});

test('a photo larger than the limit is refused, announced or not', async () => {
  const announced = fakeFetch({ headers: { 'content-length': '11' } });
  await assert.rejects(
    downloadProfilePhoto('https://example.org/a.jpg', { ...announced, maxBytes: 10 }),
    /larger than/,
  );

  // No length announced: the download stops at the limit.
  const unannounced = fakeFetch({ chunks: [JPEG, JPEG] });
  await assert.rejects(
    downloadProfilePhoto('https://example.org/a.jpg', { ...unannounced, maxBytes: 10 }),
    /larger than/,
  );
});

test('anything but a JPEG or a PNG is refused', async () => {
  const { fetchImpl } = fakeFetch({ chunks: [new TextEncoder().encode('<html></html>')] });
  await assert.rejects(
    downloadProfilePhoto('https://example.org/page', { fetchImpl }),
    /JPEG or PNG/,
  );
});

test('a server that cannot be reached is reported', async () => {
  const fetchImpl = async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
  };
  await assert.rejects(
    downloadProfilePhoto('https://nowhere.invalid/a.jpg', { fetchImpl }),
    /could not be downloaded \(ENOTFOUND\)/,
  );
});
