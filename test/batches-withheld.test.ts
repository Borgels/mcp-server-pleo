// A batch result withheld by the key check never reads as if nothing happened. The check itself is replaced here so
// that it finds a key in every batch answer; the real check has its own tests (gateway-sink.test.ts).
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/key-admission.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/key-admission.js')>();
  const isBatch = (value: unknown): boolean => {
    if (typeof value !== 'object' || value === null) return false;
    const { structuredContent } = value as { structuredContent?: { total?: unknown } };
    return typeof structuredContent?.total === 'number';
  };
  return { ...actual, leaksSecret: (value: unknown, guard: unknown) => isBatch(value) || actual.leaksSecret(value, guard as never) };
});

const { createPleoGateway } = await import('../src/gateway.js');
const { BATCH_RESULT_WITHHELD } = await import('../src/fallbacks.js');

describe('a withheld batch', () => {
  it('says through the gateway that its rows may have been carried out', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: { id: '4b2d6c8e-1a3f-4e5d-9c7b-000000000001' } }));
    const gateway = createPleoGateway({
      apiKey: 'tenant-a-key-0123456789abcdef',
      baseUrl: 'https://pleo.example.test',
      fetchImpl,
      policy: { enableWrites: true },
    });
    const result = await gateway.callTool('create_tags', { items: [{ groupId: '4b2d6c8e-1a3f-4e5d-9c7b-000000000009', code: 'P-1' }] });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    expect(result.content.map(c => c.text)).toEqual([BATCH_RESULT_WITHHELD]);
    expect(result.structuredContent).toBeUndefined();
  });
});
