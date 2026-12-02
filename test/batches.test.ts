import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPleoGateway, pleoToolCatalog, type GatewayBatchOutcome, type GatewayToolResult } from '../src/gateway.js';
import { PleoClient } from '../src/pleo/client.js';
import { createServer } from '../src/server.js';

const KEY = 'tenant-a-key-0123456789abcdef';
const BASE = 'https://pleo.example.test';
const COMPANY = '3f1c2a4e-5b6d-4c7e-8f90-1a2b3c4d5e6f';
const RECEIPT = 'JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PAo=';
const id = (n: number) => `4b2d6c8e-1a3f-4e5d-9c7b-${String(n).padStart(12, '0')}`;

interface Seen {
  method: string;
  path: string;
  body: unknown;
}

const json = (payload: unknown, status = 200) =>
  new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

function batchGateway(answer: (request: Seen) => Response) {
  const seen: Seen[] = [];
  const records: Array<Record<string, unknown>> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const request = {
      method: init?.method ?? 'GET',
      path: decodeURIComponent(new URL(String(url)).pathname),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    seen.push(request);
    return answer(request);
  });
  const gateway = createPleoGateway({
    apiKey: KEY,
    baseUrl: BASE,
    fetchImpl,
    policy: { enableWrites: true, audit: (record: Record<string, unknown>) => void records.push(record) },
  } as never);
  return { gateway, seen, records, fetchImpl };
}

const outcome = (result: GatewayToolResult) => result.structuredContent as unknown as GatewayBatchOutcome;
const text = (result: GatewayToolResult) => result.content.map(c => c.text).join(' ');
const writes = (seen: Seen[]) => seen.filter(request => request.method !== 'GET');

describe('changes in batch: the catalog', () => {
  const expected: Record<string, { rowTool: string; maxItems: number; itemLogFields: string[] }> = {
    create_vendors: { rowTool: 'create_vendor', maxItems: 200, itemLogFields: ['companyId', 'defaultCurrency', 'country'] },
    update_vendors: { rowTool: 'update_vendor', maxItems: 200, itemLogFields: ['vendorId', 'defaultCurrency', 'country'] },
    create_tags: { rowTool: 'create_tag', maxItems: 200, itemLogFields: ['groupId'] },
    update_tags: { rowTool: 'update_tag', maxItems: 200, itemLogFields: ['tagId'] },
    attach_receipts: { rowTool: 'attach_receipt', maxItems: 20, itemLogFields: ['amount', 'currency', 'performedAt', 'settledAt', 'tagIds'] },
  };

  it('marks each batch tool with items, its limit, its row tool and the fields a host may log', () => {
    const batches = pleoToolCatalog.filter(entry => entry.batch);
    expect(batches.map(entry => entry.name).sort()).toEqual(Object.keys(expected).sort());
    for (const entry of batches) {
      const want = expected[entry.name]!;
      expect(entry.batch).toEqual({ itemsField: 'items', ...want });
      const items = (entry.inputSchema.properties as Record<string, { maxItems?: number; items?: { properties?: Record<string, unknown> } }>).items;
      expect(items?.maxItems, entry.name).toBe(want.maxItems);
      for (const field of want.itemLogFields) expect(Object.keys(items?.items?.properties ?? {}), `${entry.name}.${field}`).toContain(field);
      // Never a name, an e-mail, free text or card digits in the log.
      expect(want.itemLogFields.join(' ')).not.toMatch(/name|mail|code|card|receipt|merchant|number|externalId/i);
      // The same risk as the single tool, and the same fields per row.
      const single = pleoToolCatalog.find(tool => tool.name === want.rowTool)!;
      expect(entry.riskLevel).toBe(single.riskLevel);
      expect(Object.keys(items?.items?.properties ?? {}).sort()).toEqual(Object.keys(single.inputSchema.properties as object).sort());
      // Its upstream requests are those of the single tool.
      expect(entry.upstream).toEqual(single.upstream);
    }
  });
});

describe('changes in batch: checks before anything is sent', () => {
  it('refuses the whole call for one bad row and sends nothing', async () => {
    const { gateway, fetchImpl } = batchGateway(() => json({ data: { id: id(1) } }));
    const result = await gateway.callTool('create_vendors', {
      items: [
        { companyId: COMPANY, name: 'Leverandør A', defaultCurrency: 'DKK' },
        { companyId: COMPANY, name: 'Leverandør B', defaultCurrency: 'kroner' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/items/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a receipt row without a time, as attach_receipt does, and two rows for the same tag', async () => {
    const { gateway, fetchImpl } = batchGateway(() => json({ data: {} }));
    const row = { amount: 100, currency: 'DKK', cardLastFourDigits: '1234', merchantName: 'Kiosk', receipts: [RECEIPT] };
    const receipts = await gateway.callTool('attach_receipts', { items: [{ ...row, performedAt: '2026-11-20T10:00:00Z' }, row] });
    expect(receipts.isError).toBe(true);
    expect(text(receipts)).toContain('items[1]: give performedAt or settledAt');

    const tags = await gateway.callTool('update_tags', { items: [{ tagId: id(1), name: 'A' }, { tagId: id(1), code: 'B' }] });
    expect(text(tags)).toContain('items[1]: the same tagId as items[0]');
    const empty = await gateway.callTool('update_tags', { items: [{ tagId: id(2) }] });
    expect(text(empty)).toContain('items[0]: nothing to change');
    // A second call with the same tag is not refused for the first call's rows.
    expect(fetchImpl).not.toHaveBeenCalled();
    const again = await gateway.callTool('update_tags', { items: [{ tagId: id(1), name: 'A' }] });
    expect(again.isError).toBeUndefined();
  });

  it('refuses more receipt rows than its limit by the schema', async () => {
    const { gateway, fetchImpl } = batchGateway(() => json({ data: {} }));
    const row = { amount: 100, currency: 'DKK', cardLastFourDigits: '1234', merchantName: 'Kiosk', receipts: [RECEIPT], settledAt: '2026-11-20T10:00:00Z' };
    const result = await gateway.callTool('attach_receipts', { items: Array.from({ length: 21 }, () => row) });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('changes in batch: one outcome per row', () => {
  it('gives ok, failed and unknown per row, and a read refused before the write is failed', async () => {
    const { gateway, seen, records } = batchGateway(request => {
      const tag = request.path.split('/').pop();
      if (request.method === 'GET') {
        return tag === id(4) ? json({ error: 'not found' }, 404) : json({ data: { id: tag, code: 'P-1', name: 'Gammel', archived: false } });
      }
      if (tag === id(2)) return json({ error: 'bad' }, 400);
      if (tag === id(3)) return json({ error: 'down' }, 503);
      return json({ data: { id: tag } });
    });
    const result = await gateway.callTool('update_tags', { items: [1, 2, 3, 4].map(n => ({ tagId: id(n), name: `Projekt ${n}` })) });
    expect(result.isError).toBeUndefined();
    const answer = outcome(result);
    expect(answer.items.map(item => item.status)).toEqual(['ok', 'failed', 'unknown', 'failed']);
    expect(answer).toMatchObject({ total: 4, ok: 1, failed: 2, unknown: 1 });
    expect(answer.items[1]).toMatchObject({ httpStatus: 400 });
    // The tag that was not found was never written.
    expect(writes(seen).map(request => request.path)).not.toContain(`/v0/tags/${id(4)}`);
    expect(text(result)).toContain('1 of 4 rows were carried out.');
    expect(text(result)).not.toMatch(/changed nothing/);
    // Fields left out keep their value, as update_tag.
    expect(writes(seen).find(request => request.path === `/v0/tags/${id(1)}`)?.body).toEqual({ code: 'P-1', name: 'Projekt 1', archived: false });
    const finish = records.find(record => record.action === 'finish');
    expect(records.find(record => record.action === 'start')?.batch).toEqual({ items: 4 });
    expect(finish?.batch).toEqual({ items: 4, ok: 1, failed: 2, unknown: 1 });
  });

  it('is an error only when every row certainly failed, and stops after a 429', async () => {
    let posts = 0;
    const { gateway } = batchGateway(() => {
      posts += 1;
      return json({ error: 'slow down' }, 429);
    });
    const items = Array.from({ length: 10 }, (_, n) => ({ groupId: id(9), code: `P-${n}` }));
    const result = await gateway.callTool('create_tags', { items });
    expect(result.isError).toBe(true);
    const answer = outcome(result);
    expect(answer.failed).toBe(10);
    expect(posts).toBeLessThan(10);
    expect(answer.items.some(item => item.reason?.includes('HTTP 429, so the rest were not sent'))).toBe(true);
    expect(text(result)).toContain('changed nothing');
  });

  it('stops after a 403 on the read before a write', async () => {
    const { gateway, seen } = batchGateway(request => (request.method === 'GET' ? json({}, 403) : json({ data: {} })));
    const items = Array.from({ length: 9 }, (_, n) => ({ vendorId: id(n + 1), country: 'DK' }));
    const result = await gateway.callTool('update_vendors', { items });
    expect(outcome(result).failed).toBe(9);
    expect(writes(seen)).toEqual([]);
    expect(seen.length).toBeLessThan(9);
  });

  it('creates vendors and attaches receipts with the bodies of their single tools', async () => {
    const { gateway, seen } = batchGateway(request =>
      request.path === '/v2/accounting-entries:enrich'
        ? json({ data: { receiptStatus: 'UPLOADED', accountingEntryId: id(7) } })
        : json({ data: { id: id(5) } }),
    );
    const vendors = await gateway.callTool('create_vendors', {
      items: [{ companyId: COMPANY, name: 'Leverandør A', defaultCurrency: 'EUR', country: 'DE' }],
    });
    expect(outcome(vendors).items[0]).toMatchObject({ status: 'ok', result: { vendorId: id(5) } });
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/v1/vendors',
      body: { companyId: COMPANY, name: 'Leverandør A', defaultCurrency: 'EUR', country: 'DE' },
    });

    const receipts = await gateway.callTool('attach_receipts', {
      items: [
        { amount: 12500, currency: 'DKK', cardLastFourDigits: '1234', merchantName: 'Kiosk', performedAt: '2026-11-20T10:00:00Z', receipts: [RECEIPT], tagIds: [id(8)] },
      ],
    });
    expect(outcome(receipts).items[0]).toMatchObject({ status: 'ok', result: { receiptStatus: 'UPLOADED', accountingEntryId: id(7) } });
    expect(seen.find(request => request.path === '/v2/accounting-entries:enrich')?.body).toEqual({ receipts: [RECEIPT], tags: [id(8)] });
  });
});

describe('changes in batch: the MCP server', () => {
  it('answers with the summary, the outcome as structured content, and refuses without writes', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json({ data: { id: id(1) } }));
    const client = new PleoClient({ apiKey: KEY, baseUrl: BASE, fetchImpl, credentialEnv: {} } as never);
    const server = createServer({ client });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '0.0.0' });
    await Promise.all([server.connect(b), mcp.connect(a)]);

    const old = process.env.PLEO_ENABLE_WRITES;
    try {
      delete process.env.PLEO_ENABLE_WRITES;
      const refused = await mcp.callTool({ name: 'pleo_create_tags', arguments: { items: [{ groupId: id(9), code: 'P-1' }] } });
      expect(refused.isError).toBe(true);
      expect(fetchImpl).not.toHaveBeenCalled();

      process.env.PLEO_ENABLE_WRITES = 'true';
      const result = await mcp.callTool({ name: 'pleo_create_tags', arguments: { items: [{ groupId: id(9), code: 'P-1' }, { groupId: id(9), code: 'P-2' }] } });
      expect(result.isError).toBeFalsy();
      const [first] = result.content as Array<{ text: string }>;
      expect(first?.text.startsWith('All 2 rows were carried out.')).toBe(true);
      expect(result.structuredContent).toMatchObject({ total: 2, ok: 2 });
    } finally {
      if (old === undefined) delete process.env.PLEO_ENABLE_WRITES;
      else process.env.PLEO_ENABLE_WRITES = old;
    }
  });
});
