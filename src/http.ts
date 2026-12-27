// Count bytes delivered by fetch after decompression. Content-Length may be
// missing, inaccurate, or describe compressed bytes. Keep just one growing
// buffer even if the peer fragments the response into single bytes.
export class Oversized extends Error {}

export async function* body(response: Response, limit: number) {
  if (!response.body) throw new Error('Missing response');
  const reader = response.body.getReader();
  let bytes = Buffer.alloc(Math.min(16384, limit));
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      const end = length + value.byteLength;
      if (end > limit) throw new Oversized();
      if (end > bytes.length) {
        const next = Buffer.allocUnsafe(Math.min(limit, Math.max(end, 2 * bytes.length)));
        bytes.copy(next, 0, 0, length);
        bytes = next;
      }
      bytes.set(value, length);
      length = end;
      yield bytes.subarray(0, length);
    }
  } finally {
    await reader.cancel();
  }
}

export async function json(response: Response, limit = 65536): Promise<unknown> {
  let bytes;
  for await (const chunk of body(response, limit)) bytes = chunk;
  if (!bytes) throw new Error('Empty response');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}
