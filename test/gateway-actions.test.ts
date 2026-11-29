// The change tools in the gateway (src/tools/pleo-actions.ts): they run only when the host enables writes, a deletion
// of something that can carry bookkeeping history asks Pleo first, and every answer says what actually happened.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPleoGateway } from '../src/gateway.js';

const KEY = 'tenant-a-key-0123456789abcdef';
const BASE = 'https://pleo.example.test';
const COMPANY = '3f1c2a4e-5b6d-4c7e-8f90-1a2b3c4d5e6f';
const ID = '4b2d6c8e-1a3f-4e5d-9c7b-2f1e0d9c8b7a';
const GROUP = '7c9e1a2b-3d4f-4a5b-8c6d-0e1f2a3b4c5d';

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv('PLEO_ENABLE_WRITES', '');
  vi.stubEnv('PLEO_AUDIT_LOG', '');
  vi.stubEnv('PLEO_POLICY_PATH', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(payload === undefined ? null : JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

type Route = (method: string, path: string, body: unknown) => Response | undefined;

function pleo(route: Route) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(new URL(String(url)).pathname);
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, path, body });
    return route(method, path, body) ?? new Response(null, { status: 204 });
  });
  return { calls, fetchImpl };
}

function gateway(fetchImpl: typeof fetch, enableWrites = true) {
  return createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl, policy: { enableWrites } });
}

describe('Pleo change tools', () => {
  it('refuse every change when the host has not enabled writes, before anything is sent', async () => {
    const { calls, fetchImpl } = pleo(() => jsonResponse({ data: {} }));
    const result = await gateway(fetchImpl, false).callTool('archive_vendor', { vendorId: ID });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/writes are disabled/);
    expect(calls).toEqual([]);
  });

  it('update a vendor from its current record: fields left out keep their value', async () => {
    const current = { id: ID, companyId: COMPANY, name: 'Gammel ApS', defaultCurrency: 'DKK', externalId: 'K-1', state: 'ACTIVE', country: 'DK' };
    const { calls, fetchImpl } = pleo((method, _path, body) =>
      method === 'GET' ? jsonResponse({ data: current }) : jsonResponse({ data: { ...current, ...(body as object) } }),
    );
    const result = await gateway(fetchImpl).callTool('update_vendor', { vendorId: ID, name: 'Ny ApS' });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([`GET /v1/vendors/${ID}`, `PUT /v1/vendors/${ID}`]);
    expect(calls[1]!.body).toEqual({
      companyId: COMPANY,
      state: 'ACTIVE',
      name: 'Ny ApS',
      defaultCurrency: 'DKK',
      country: 'DK',
      externalId: 'K-1',
    });
    expect(result.structuredContent).toMatchObject({ done: 'vendor updated', vendorId: ID, pleo: { name: 'Ny ApS' } });
  });

  it('do not delete a tag that an expense uses, and say so', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (path === `/v0/tags/${ID}` && method === 'GET') return jsonResponse({ data: { id: ID, groupId: GROUP } });
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 3 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag', { tagId: ID });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^Not deleted: the tag is on 3 expense/);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('delete a tag no expense uses, and say what was deleted', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (path === `/v0/tags/${ID}` && method === 'GET') return jsonResponse({ data: { id: ID, groupId: GROUP } });
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 0 }, { id: GROUP, count: 9 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag', { tagId: ID });
    expect(result.isError).toBeUndefined();
    expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
      `GET /v0/tags/${ID}`,
      `GET /v0/tag-groups/${GROUP}/usage`,
      `DELETE /v0/tags/${ID}`,
    ]);
    expect(result.structuredContent).toMatchObject({ done: 'tag deleted', tagId: ID, groupId: GROUP });
  });

  it('do not delete a tag group when Pleo does not say how it is used', async () => {
    const { calls, fetchImpl } = pleo(() => jsonResponse({ data: {} }));
    const result = await gateway(fetchImpl).callTool('delete_tag_group', { groupId: GROUP });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^Not deleted/);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('do not delete an account that accounting entries use, searched in the account\'s own company', async () => {
    const OTHER = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
    const { calls, fetchImpl } = pleo((method, path) => {
      if (method === 'GET') return jsonResponse({ data: { id: ID, companyId: OTHER, code: '2750' } });
      if (method === 'POST' && path === '/v1/accounting-entries:search') return jsonResponse({ data: [{ id: 'e1' }], pagination: {} });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_account', { accountId: ID });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/^Not deleted: accounting entries/);
    expect(new URL(String(fetchImpl.mock.calls[1]![0])).searchParams.get('company_id')).toBe(OTHER);
    expect(calls[1]!.body).toEqual({ accountIds: [ID], includeDeleted: true });
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('do not delete an account when Pleo does not say whose it is', async () => {
    const { calls, fetchImpl } = pleo(() => jsonResponse({ data: { id: ID } }));
    const result = await gateway(fetchImpl).callTool('delete_account', { accountId: ID });
    expect(result.content[0]!.text).toMatch(/^Not deleted: Pleo did not say/);
    expect(calls.map(c => c.method)).toEqual(['GET']);
  });

  it('do not delete a tag that is missing from the usage list', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (path === `/v0/tags/${ID}` && method === 'GET') return jsonResponse({ data: { id: ID, groupId: GROUP, archived: true } });
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: GROUP, count: 0 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag', { tagId: ID });
    expect(result.content[0]!.text).toMatch(/^Not deleted: Pleo did not say/);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('do not delete a tag group with an archived tag the usage list leaves out', async () => {
    const { calls, fetchImpl } = pleo((method, path, body) => {
      if (method === 'GET' && path === `/v0/tag-groups/${GROUP}`) return jsonResponse({ data: { id: GROUP, companyId: COMPANY } });
      if (path === '/v0/tags:search') {
        expect(body).toEqual({ tagGroupIds: [GROUP], includeArchived: true });
        return jsonResponse({ data: [{ id: ID, archived: false }, { id: COMPANY, archived: true }], pagination: { hasNextPage: false } });
      }
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 0 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag_group', { groupId: GROUP });
    expect(result.content[0]!.text).toMatch(/^Not deleted: Pleo did not say/);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('delete a tag group when every tag is on the usage list with no expense', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (method === 'GET' && path === `/v0/tag-groups/${GROUP}`) return jsonResponse({ data: { id: GROUP, companyId: COMPANY, name: 'Projekter' } });
      if (path === '/v0/tags:search') return jsonResponse({ data: [{ id: ID }], pagination: { hasNextPage: false } });
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 0 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag_group', { groupId: GROUP });
    expect(result.isError).toBeUndefined();
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: `/v0/tag-groups/${GROUP}` });
    expect(result.structuredContent).toMatchObject({ done: 'tag group deleted', before: { name: 'Projekter', tags: 1 } });
  });

  it('do not delete a tag group whose tags go on beyond one page', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (method === 'GET') return jsonResponse({ data: { id: GROUP, companyId: COMPANY } });
      if (path === '/v0/tags:search') return jsonResponse({ data: [{ id: ID }], pagination: { hasNextPage: true } });
      if (path.endsWith('/usage')) return jsonResponse({ data: { usages: [{ id: ID, count: 0 }] } });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tag_group', { groupId: GROUP });
    expect(result.content[0]!.text).toMatch(/^Not deleted: Pleo did not say/);
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  it('do not delete a VAT code that accounting entries use', async () => {
    const { calls, fetchImpl } = pleo((method, path) => {
      if (method === 'GET') return jsonResponse({ data: { id: ID, companyId: COMPANY } });
      if (path === '/v1/accounting-entries:search') return jsonResponse({ data: [{ id: 'e1' }] });
      return undefined;
    });
    const result = await gateway(fetchImpl).callTool('delete_tax_code', { taxCodeId: ID });
    expect(result.content[0]!.text).toMatch(/^Not deleted: accounting entries in Pleo use this VAT code/);
    expect(calls[1]!.body).toEqual({ taxCodeIds: [ID], includeDeleted: true });
    expect(calls.some(c => c.method === 'DELETE')).toBe(false);
  });

  describe('removing an employee', () => {
    const employee = () => jsonResponse({ data: { id: ID, companyId: COMPANY } });

    it('refuses when the employee has an accounting entry of any kind, deleted ones included', async () => {
      const { calls, fetchImpl } = pleo((method, path) => {
        if (method === 'GET') return employee();
        if (path === '/v1/accounting-entries:search') return jsonResponse({ data: [{ id: 'e1', family: 'MILEAGE' }] });
        return jsonResponse({ data: [] });
      });
      const result = await gateway(fetchImpl).callTool('delete_employee', { employeeId: ID });
      expect(result.content[0]!.text).toMatch(/^Not deleted: the employee has accounting entries or receipts/);
      // No family filter: every kind of entry counts.
      expect(calls[1]!.body).toEqual({ employeeIds: [ID], includeDeleted: true });
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    });

    it('refuses when the employee has a receipt, also one in the inbox', async () => {
      const { calls, fetchImpl } = pleo((method, path) => {
        if (method === 'GET') return employee();
        if (path === '/v1/accounting-entries/receipts:search') return jsonResponse({ data: [{ id: 'r1' }] });
        return jsonResponse({ data: [] });
      });
      const result = await gateway(fetchImpl).callTool('delete_employee', { employeeId: ID });
      expect(result.content[0]!.text).toMatch(/^Not deleted: the employee has/);
      expect(calls[2]!.body).toEqual({ employeeIds: [ID], includeDeleted: true });
      expect(calls.some(c => c.method === 'DELETE')).toBe(false);
    });

    it('refuses when a list cannot be read, or Pleo does not say who the employee is', async () => {
      for (const route of [
        (method: string, path: string) => (method === 'GET' ? employee() : path.includes('receipts') ? jsonResponse({ data: [] }) : jsonResponse({})),
        (method: string, path: string) => (method === 'GET' ? employee() : path.includes('receipts') ? jsonResponse({ error: 'x' }) : jsonResponse({ data: [] })),
        (method: string) => (method === 'GET' ? jsonResponse({ data: { companyId: COMPANY } }) : jsonResponse({ data: [] })),
        (method: string) => (method === 'GET' ? jsonResponse({ data: { id: ID } }) : jsonResponse({ data: [] })),
      ]) {
        const { calls, fetchImpl } = pleo(route);
        const result = await gateway(fetchImpl).callTool('delete_employee', { employeeId: ID });
        expect(result.content[0]!.text).toMatch(/^Not deleted: Pleo did not say/);
        expect(calls.some(c => c.method === 'DELETE')).toBe(false);
      }
    });

    it('removes an employee with no entries and no receipts', async () => {
      const { calls, fetchImpl } = pleo((method) => (method === 'GET' ? employee() : method === 'DELETE' ? undefined : jsonResponse({ data: [] })));
      const result = await gateway(fetchImpl).callTool('delete_employee', { employeeId: ID });
      expect(result.isError).toBeUndefined();
      expect(calls.map(c => `${c.method} ${c.path}`)).toEqual([
        `GET /v2/employees/${ID}`,
        'POST /v1/accounting-entries:search',
        'POST /v1/accounting-entries/receipts:search',
        `DELETE /v2/employees/${ID}`,
      ]);
    });
  });

  it('say when the employee was not a member of the team', async () => {
    const { fetchImpl } = pleo(() => jsonResponse(false));
    const result = await gateway(fetchImpl).callTool('remove_team_member', { teamId: ID, employeeId: GROUP });
    expect(result.structuredContent).toEqual({ done: 'not a member: nothing changed', teamId: ID, employeeId: GROUP, removed: false });
  });

  it('list who was added to a team and who was not', async () => {
    const { fetchImpl } = pleo(() =>
      jsonResponse({ data: [{ employeeId: ID, success: true }, { employeeId: GROUP, success: false, error: 'EMPLOYEE_ALREADY_IN_TEAM' }] }),
    );
    const result = await gateway(fetchImpl).callTool('add_team_members', { teamId: ID, employeeIds: [ID, GROUP] });
    expect(result.structuredContent).toEqual({
      done: 'team members added',
      teamId: ID,
      added: [ID],
      notAdded: [GROUP],
    });
  });

  it('say whether a receipt reached the purchase or the receipt inbox', async () => {
    const { calls, fetchImpl } = pleo(() => jsonResponse({ data: { receiptStatus: 'ADDED_TO_RECEIPT_INBOX' } }));
    const result = await gateway(fetchImpl).callTool('attach_receipt', {
      amount: 12500,
      currency: 'DKK',
      cardLastFourDigits: '1234',
      merchantName: 'Kontorforsyning',
      settledAt: '2026-11-20T10:00:00Z',
      receipts: ['JVBERi0xLjQKJeLjz9MK\nMSAwIG9iago8PAo='],
    });
    expect(result.structuredContent).toMatchObject({
      done: 'no matching purchase: receipt put in the receipt inbox',
      receiptStatus: 'ADDED_TO_RECEIPT_INBOX',
    });
    const url = new URL(String(fetchImpl.mock.calls[0]![0]));
    expect(url.searchParams.get('card_last_four_digits')).toBe('1234');
    expect(calls[0]!.body).toEqual({ receipts: ['JVBERi0xLjQKJeLjz9MKMSAwIG9iago8PAo='] });
  });

  it('need a time to find a card purchase', async () => {
    const { calls, fetchImpl } = pleo(() => jsonResponse({ data: {} }));
    const result = await gateway(fetchImpl).callTool('attach_receipt', {
      amount: 100,
      currency: 'DKK',
      cardLastFourDigits: '1234',
      merchantName: 'Kiosk',
      receipts: ['JVBERi0xLjQKJeLjz9MK'],
    });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('take no field that names who receives money: no tool has one', async () => {
    const { pleoToolCatalog } = await import('../src/gateway.js');
    for (const entry of pleoToolCatalog) {
      const fields = Object.keys((entry.inputSchema.properties ?? {}) as object).join(' ').toLowerCase();
      expect(fields, entry.name).not.toMatch(/iban|bankaccount|accountnumber|payee|recipient|beneficiary/);
    }
  });
});
