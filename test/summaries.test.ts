// The summarising tools and the fixed answer form of search_accounting_entries, against a fake Pleo with made-up data.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPleoGateway, pleoToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { PleoClient } from '../src/pleo/client.js';
import { createServer } from '../src/server.js';
import { humanAmount } from '../src/tools/pleo-summaries.js';

const KEY = 'tenant-a-key-0123456789abcdef';
const BASE = 'https://pleo.example.test';
const COMPANY = '3f1c2a4e-5b6d-4c7e-8f90-1a2b3c4d5e6f';
const ZERO = '00000000-0000-0000-0000-000000000000';

const id = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACCOUNT_TRAVEL = id('aaaaaaaa', 1);
const ACCOUNT_OFFICE = id('aaaaaaaa', 2);
const TEAM_SALES = id('bbbbbbbb', 1);
const TEAM_OPS = id('bbbbbbbb', 2);
const IDA = id('cccccccc', 1);
const BO = id('cccccccc', 2);
const GONE = id('cccccccc', 3);
const PROJECTS = id('dddddddd', 1);
const HARBOUR = id('dddddddd', 2);
const JOB = id('eeeeeeee', 1);

type Row = Record<string, unknown>;
let counter = 0;

function entry(fields: Row = {}): Row {
  counter += 1;
  const minors = typeof fields.minors === 'number' ? fields.minors : 10_000;
  const { minors: _minors, ...rest } = fields;
  return {
    id: id('ffffffff', counter),
    companyId: COMPANY,
    family: 'CARD_PURCHASE',
    subFamily: 'ONLINE',
    status: 'COMPLETED',
    reviewStatus: 'OK',
    exportStatus: 'EXPORTED',
    performedAt: '2026-10-05T10:00:00Z',
    bookkeepingDate: '2026-10-05T00:00:00Z',
    settledAt: '2026-10-06T00:00:00Z',
    transactionValue: { minors, currency: 'DKK' },
    totalBillValue: { minors, currency: 'DKK' },
    merchant: { name: 'Togbutikken' },
    employeeId: IDA,
    teamId: TEAM_SALES,
    accountId: ACCOUNT_TRAVEL,
    receiptIds: [id('99999999', counter)],
    tags: [],
    splitItems: [],
    attendees: [],
    createdAt: '2026-10-05T10:00:00Z',
    updatedAt: '2026-10-05T10:00:00Z',
    ...rest,
  };
}

function json(payload: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json', ...headers } });
}

function within(value: unknown, start: unknown, end: unknown): boolean {
  if (typeof value !== 'string') return false;
  const at = Date.parse(value);
  return (typeof start !== 'string' || at >= Date.parse(start)) && (typeof end !== 'string' || at <= Date.parse(end));
}

/** Pleo's search as far as these tests need it: the filters the tools send, and cursor pages. */
function matches(row: Row, body: Row): boolean {
  const has = (list: unknown, value: unknown) => !Array.isArray(list) || list.includes(value);
  if (body.performedAtStart || body.performedAtEnd) {
    if (!within(row.performedAt, body.performedAtStart, body.performedAtEnd)) return false;
  }
  if (body.bookkeepingDateStart || body.bookkeepingDateEnd) {
    if (!within(row.bookkeepingDate, body.bookkeepingDateStart, body.bookkeepingDateEnd)) return false;
  }
  if (body.hasBookkeepingDate === false && typeof row.bookkeepingDate === 'string') return false;
  if (!has(body.status, row.status) || !has(body.reviewStatus, row.reviewStatus) || !has(body.families, row.family)) return false;
  if (!has(body.teamIds, row.teamId) || !has(body.exportStatus, row.exportStatus)) return false;
  if (Array.isArray(body.tagRowIds) && !(row.tags as Row[]).some(tag => (body.tagRowIds as unknown[]).includes(tag.tagId))) return false;
  return true;
}

function page(rows: Row[], url: URL): Response {
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const start = Number(url.searchParams.get('after') ?? 0);
  const slice = rows.slice(start, start + limit);
  const more = start + limit < rows.length;
  return json({ data: slice, pagination: { hasNextPage: more, hasPreviousPage: start > 0, endCursor: more ? String(start + limit) : undefined } });
}

interface Fake {
  entries?: Row[];
  jobs?: Row[];
  failedItems?: Row[];
  /** Answers a request before the fake does, for throttling and odd answers. */
  before?: (method: string, path: string) => Response | undefined;
}

function fakePleo(fake: Fake) {
  const calls: Array<{ method: string; path: string; url: URL; body: Row }> = [];
  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    const body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    calls.push({ method, path, url, body });
    const early = fake.before?.(method, path);
    if (early) return early;
    if (method === 'POST' && path === '/v1/accounting-entries:search') {
      return page((fake.entries ?? []).filter(row => matches(row, body)), url);
    }
    if (method === 'GET' && path === '/v2/employees') {
      return page(
        [
          { id: IDA, companyId: COMPANY, firstName: 'Ida', lastName: 'Testesen', email: 'ida@firma.example', isDeleted: false },
          { id: BO, companyId: COMPANY, firstName: 'Bo', lastName: 'Prøvesen', email: 'bo@firma.example', isDeleted: false },
          { id: GONE, companyId: COMPANY, firstName: 'Tidligere', lastName: 'Ansat', email: '__x1__old@firma.example', isDeleted: true },
        ],
        url,
      );
    }
    if (method === 'GET' && path === '/v1/teams') {
      return page([{ id: TEAM_SALES, name: 'Salg' }, { id: TEAM_OPS, name: 'Drift' }], url);
    }
    if (method === 'POST' && path === '/v0/tags:search') {
      return page([{ id: HARBOUR, groupId: PROJECTS, code: 'P-12', name: 'Havnegade 12', archived: false }], url);
    }
    if (method === 'POST' && path === '/v1/chart-of-accounts:search') {
      const all = [
        { id: ACCOUNT_TRAVEL, name: 'Rejser', code: '6110', externalId: '6110', companyId: COMPANY, archived: false },
        { id: ACCOUNT_OFFICE, name: 'Kontorartikler', code: '6200', externalId: '6200', companyId: COMPANY, archived: false },
      ];
      return page(all.filter(a => !Array.isArray(body.ids) || body.ids.includes(a.id)), url);
    }
    if (method === 'GET' && path === '/v3/export-jobs') return page(fake.jobs ?? [], url);
    if (method === 'GET' && path === `/v3/export-jobs/${JOB}/items`) return page(fake.failedItems ?? [], url);
    return json({ message: 'not in the fake' }, 404);
  });
  const gateway = createPleoGateway({ apiKey: KEY, baseUrl: BASE, fetchImpl });
  return { gateway, calls, fetchImpl };
}

async function call(fake: ReturnType<typeof fakePleo>, tool: string, input: GatewayJsonObject) {
  const result = await fake.gateway.callTool(tool, input);
  if (result.isError) throw new Error(result.content[0]?.text);
  return { text: result.content[0]!.text, data: result.structuredContent as Record<string, any> };
}

beforeEach(() => {
  counter = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('search_accounting_entries', () => {
  it("sends every filter by Pleo's name and answers in the fixed form", async () => {
    const fake = fakePleo({
      entries: [
        entry({ accountId: ZERO, receiptIds: [], note: 'Kundemøde', tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
        entry({ transactionValue: { minors: 5000, currency: 'EUR' }, totalBillValue: { minors: 37_300, currency: 'DKK' } }),
      ],
    });
    const { data } = await call(fake, 'search_accounting_entries', {
      companyId: COMPANY,
      settled: true,
      settledAtStart: '2026-10-01T00:00:00Z',
      settledAtEnd: '2026-10-31T23:59:59Z',
      teamIds: [TEAM_SALES],
      tagIds: [HARBOUR],
      tagGroupIdsUnset: [PROJECTS],
      taxCodeIds: [ACCOUNT_OFFICE],
      transactionValueCurrencies: ['EUR'],
      subFamilies: ['REIMBURSEMENT_TO_EMPLOYEE', 'ONLINE'],
      status: ['PENDING', 'COMPLETED'],
      reviewStatus: ['WAITING_FOR_REVIEWER'],
      sortingKeys: ['performedAt'],
      sortingOrder: ['DESC'],
      limit: 100,
    });
    const sent = fake.calls[0]!;
    expect(sent.body).toMatchObject({
      settled: true,
      settledAtStart: '2026-10-01T00:00:00Z',
      settledAtEnd: '2026-10-31T23:59:59Z',
      teamIds: [TEAM_SALES],
      tagRowIds: [HARBOUR],
      tagGroupIdsUnset: [PROJECTS],
      taxCodeIds: [ACCOUNT_OFFICE],
      transactionValueCurrencies: ['EUR'],
      subFamilies: ['REIMBURSEMENT_TO_EMPLOYEE', 'ONLINE'],
      status: ['PENDING', 'COMPLETED'],
      reviewStatus: ['WAITING_FOR_REVIEWER'],
      includeDeleted: false,
    });
    expect(sent.url.searchParams.get('limit')).toBe('100');
    expect(sent.url.searchParams.getAll('sorting_keys')).toEqual(['performedAt']);
    expect(sent.url.searchParams.getAll('sorting_order')).toEqual(['DESC']);
    expect(data).toEqual({ entries: [], hasNextPage: false, nextCursor: null });
  });

  it('gives each entry in the compact form, an all-zero account as null, and the next cursor', async () => {
    const rows = Array.from({ length: 3 }, (_, n) =>
      entry({ accountId: n === 0 ? ZERO : ACCOUNT_TRAVEL, receiptIds: n === 0 ? [] : [id('99999999', n)], note: n === 0 ? 'Kundemøde' : undefined, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }] }),
    );
    const fake = fakePleo({ entries: rows });
    const { data, text } = await call(fake, 'search_accounting_entries', { companyId: COMPANY, limit: 2 });
    expect(data.hasNextPage).toBe(true);
    expect(data.nextCursor).toBe('2');
    expect(text).toContain('2 accounting entries');
    expect(data.entries[0]).toEqual({
      id: rows[0]!.id,
      family: 'CARD_PURCHASE',
      subFamily: 'ONLINE',
      status: 'COMPLETED',
      reviewStatus: 'OK',
      exportStatus: 'EXPORTED',
      performedAt: '2026-10-05T10:00:00Z',
      settledAt: '2026-10-06T00:00:00Z',
      bookkeepingDate: '2026-10-05T00:00:00Z',
      amount: { minors: 10_000, currency: 'DKK' },
      companyAmount: { minors: 10_000, currency: 'DKK' },
      merchant: 'Togbutikken',
      employeeId: IDA,
      teamId: TEAM_SALES,
      accountId: null,
      taxCodeId: null,
      tagIds: [HARBOUR],
      receiptCount: 0,
      hasNote: true,
    });
    expect(data.entries[1].accountId).toBe(ACCOUNT_TRAVEL);
  });

  it('refuses unknown values, a page over 100 and mismatched sorting before calling Pleo', async () => {
    const fake = fakePleo({});
    const inputs: GatewayJsonObject[] = [
      { companyId: COMPANY, reviewStatus: ['MAYBE'] },
      { companyId: COMPANY, status: ['DONE'] },
      { companyId: COMPANY, subFamilies: ['TELEPORT'] },
      { companyId: COMPANY, sortingKeys: ['amount'] },
      { companyId: COMPANY, limit: 101 },
      { companyId: COMPANY, transactionValueCurrencies: ['kroner'] },
      { companyId: COMPANY, sortingKeys: ['performedAt', 'id'], sortingOrder: ['DESC'] },
      { companyId: COMPANY, before: 'A', after: 'B' },
    ];
    for (const input of inputs) {
      const result = await fake.gateway.callTool('search_accounting_entries', input);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    expect(fake.calls).toEqual([]);
  });
});

describe('expense_summary', () => {
  it('groups by account with names, an unassigned line, other currencies, split items and every page', async () => {
    const rows = [
      // 120 travel entries of 100.00 DKK: two pages.
      ...Array.from({ length: 120 }, () => entry({ minors: 10_000 })),
      entry({ minors: 2_500, accountId: ACCOUNT_OFFICE, merchant: { name: 'Papirhuset' } }),
      entry({ minors: 4_000, accountId: ZERO }),
      // Split: 300.00 on travel, 200.00 on office.
      entry({
        minors: 50_000,
        accountId: ZERO,
        splitItems: [
          { id: id('12121212', 1), accountId: ACCOUNT_TRAVEL, tags: [], totalBillValue: { minors: 30_000, currency: 'DKK' } },
          { id: id('12121212', 2), accountId: ACCOUNT_OFFICE, tags: [], totalBillValue: { minors: 20_000, currency: 'DKK' } },
        ],
      }),
      // No bill value, paid in EUR: counted apart, never added to DKK.
      entry({ totalBillValue: undefined, transactionValue: { minors: 9_900, currency: 'EUR' } }),
      // Left out: cancelled, and outside the period.
      entry({ status: 'CANCELLED', minors: 99_999 }),
      entry({ performedAt: '2026-09-30T23:59:59Z', minors: 77_777 }),
    ];
    const fake = fakePleo({ entries: rows });
    const { data, text } = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['account'] });

    const searches = fake.calls.filter(c => c.path === '/v1/accounting-entries:search');
    expect(searches).toHaveLength(2);
    expect(searches[0]!.body).toMatchObject({
      performedAtStart: '2026-10-01T00:00:00.000Z',
      performedAtEnd: '2026-10-31T23:59:59.999Z',
      status: ['DRAFT', 'PENDING', 'COMPLETED', 'COMPLETED_EXTERNALLY', 'ERROR'],
      includeDeleted: false,
    });
    expect(data.currency).toBe('DKK');
    expect(data.total).toBe(120 * 10_000 + 2_500 + 4_000 + 50_000);
    expect(data.count).toBe(123);
    expect(data.groups).toEqual([
      { key: ACCOUNT_TRAVEL, name: '6110 Rejser', total: 120 * 10_000 + 30_000, count: 121, previousTotal: null },
      { key: ACCOUNT_OFFICE, name: '6200 Kontorartikler', total: 2_500 + 20_000, count: 2, previousTotal: null },
    ]);
    expect(data.unassigned).toEqual({ total: 4_000, count: 1, previousTotal: null });
    expect(data.otherCurrencies).toEqual([{ currency: 'EUR', total: 9_900, count: 1 }]);
    expect(data.complete).toBe(true);
    expect(text).toContain('12,565.00 DKK');
    // No line per employee anywhere in the answer.
    expect(JSON.stringify(data)).not.toContain(IDA);
    expect(fake.calls.some(c => c.path === '/v2/employees')).toBe(false);
  });

  it('compares a team with the period of the same length just before', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 30_000, performedAt: '2026-11-10T09:00:00Z', teamId: TEAM_SALES }),
        entry({ minors: 10_000, performedAt: '2026-11-11T09:00:00Z', teamId: TEAM_OPS }),
        entry({ minors: 20_000, performedAt: '2026-08-15T09:00:00Z', teamId: TEAM_SALES }),
        entry({ minors: 5_000, performedAt: '2026-09-15T09:00:00Z', teamId: id('bbbbbbbb', 9) }),
      ],
    });
    const { data, text } = await call(fake, 'expense_summary', {
      companyId: COMPANY,
      from: '2026-10-01',
      to: '2026-12-31',
      groupBy: ['team', 'month'],
      compareWithPrevious: true,
    });
    expect(data.previousPeriod).toEqual({ from: '2026-07-01T00:00:00.000Z', to: '2026-09-30T23:59:59.999Z', dateField: 'performedAt' });
    expect(data.previousTotal).toBe(25_000);
    expect(data.groups).toEqual([
      { key: TEAM_SALES, name: 'Salg', total: 30_000, count: 1, previousTotal: 20_000, subgroups: [{ key: '2026-11', name: '2026-11', total: 30_000, count: 1 }] },
      { key: TEAM_OPS, name: 'Drift', total: 10_000, count: 1, previousTotal: 0, subgroups: [{ key: '2026-11', name: '2026-11', total: 10_000, count: 1 }] },
      { key: id('bbbbbbbb', 9), name: 'Unknown team', total: 0, count: 0, previousTotal: 5_000, subgroups: [] },
    ]);
    expect(text).toContain('The period before (2026-07-01 to 2026-09-30): 250.00 DKK.');
  });

  it('compares whole calendar months with the same number of months before, leap years included', async () => {
    const fake = fakePleo({ entries: [] });
    const cases: Array<[string, string, string, string]> = [
      ['2026-11-01', '2026-11-30', '2026-10-01T00:00:00.000Z', '2026-10-31T23:59:59.999Z'],
      ['2026-07-01', '2026-09-30', '2026-04-01T00:00:00.000Z', '2026-06-30T23:59:59.999Z'],
      ['2026-03-01', '2026-03-31', '2026-02-01T00:00:00.000Z', '2026-02-28T23:59:59.999Z'],
      ['2028-03-01', '2028-03-31', '2028-02-01T00:00:00.000Z', '2028-02-29T23:59:59.999Z'],
      ['2028-02-01', '2028-02-29', '2028-01-01T00:00:00.000Z', '2028-01-31T23:59:59.999Z'],
      ['2027-01-01', '2027-12-31', '2026-01-01T00:00:00.000Z', '2026-12-31T23:59:59.999Z'],
      // Not whole months: the same length just before.
      ['2026-11-10', '2026-11-19', '2026-10-31T00:00:00.000Z', '2026-11-09T23:59:59.999Z'],
      ['2026-11-01', '2026-11-15', '2026-10-17T00:00:00.000Z', '2026-10-31T23:59:59.999Z'],
    ];
    for (const [from, to, previousFrom, previousTo] of cases) {
      const { data } = await call(fake, 'expense_summary', { companyId: COMPANY, from, to, groupBy: ['family'], compareWithPrevious: true });
      expect(data.previousPeriod, `${from} to ${to}`).toEqual({ from: previousFrom, to: previousTo, dateField: 'performedAt' });
    }
    // The previous period is what is asked of Pleo.
    const searches = fake.calls.filter(c => c.path === '/v1/accounting-entries:search');
    expect(searches[1]!.body).toMatchObject({ performedAtStart: '2026-10-01T00:00:00.000Z', performedAtEnd: '2026-10-31T23:59:59.999Z' });
  });

  it('groups by a project tag and by merchant and family', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 1_000, tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }], merchant: { name: 'Byggemarked' }, family: 'OUT_OF_POCKET' }),
        entry({ minors: 2_000, tags: [], merchant: { name: 'byggemarked ' } }),
      ],
    });
    const byTag = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['tag'], tagGroupId: PROJECTS, tagIds: [HARBOUR] });
    expect(fake.calls.find(c => c.path === '/v1/accounting-entries:search')!.body.tagRowIds).toEqual([HARBOUR]);
    expect(byTag.data.groups).toEqual([{ key: HARBOUR, name: 'Havnegade 12', total: 1_000, count: 1, previousTotal: null }]);
    const byMerchant = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['merchant', 'family'] });
    expect(byMerchant.data.groups[0]).toMatchObject({ key: 'byggemarked', name: 'Byggemarked', total: 3_000, count: 2 });
    expect(byMerchant.data.groups[0].subgroups.map((s: Row) => s.name)).toEqual(['Card purchase', 'Out-of-pocket expense']);
  });

  it('refuses employee grouping, a tag grouping without its group and an inverted period', async () => {
    const fake = fakePleo({ entries: [entry()] });
    const asks = [
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['employee'] },
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['tag'] },
      { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['team', 'team'] },
      { companyId: COMPANY, from: '2026-10-31', to: '2026-10-01', groupBy: ['team'] },
      { companyId: COMPANY, from: '1. oktober', to: '2026-10-31', groupBy: ['team'] },
    ];
    for (const input of asks) {
      const result = await fake.gateway.callTool('expense_summary', input as GatewayJsonObject);
      expect(result.isError, JSON.stringify(input)).toBe(true);
    }
    const schema = pleoToolCatalog.find(e => e.name === 'expense_summary')!.inputSchema as Record<string, any>;
    expect(schema.properties.groupBy.items.enum).not.toContain('employee');
  });

  it('stops at the ceiling and says the totals are a floor', async () => {
    const fake = fakePleo({
      before: (method, path) =>
        method === 'POST' && path === '/v1/accounting-entries:search'
          ? json({ data: [entry({ minors: 100 })], pagination: { hasNextPage: true, endCursor: 'NEXT' } })
          : undefined,
    });
    const { data, text } = await call(fake, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(fake.calls.filter(c => c.path === '/v1/accounting-entries:search')).toHaveLength(50);
    expect(data.complete).toBe(false);
    expect(data.count).toBe(50);
    expect(text).toContain('the totals are a floor');
  });

  it('asks again when Pleo throttles, and fails when it keeps doing so', async () => {
    let throttled = 0;
    const once = fakePleo({
      entries: [entry()],
      before: (method, path) => {
        if (path !== '/v1/accounting-entries:search' || throttled > 0) return undefined;
        throttled += 1;
        return json({}, 429, { 'retry-after': '0' });
      },
    });
    const { data } = await call(once, 'expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(data.total).toBe(10_000);
    expect(once.calls.filter(c => c.path === '/v1/accounting-entries:search')).toHaveLength(2);

    const always = fakePleo({ before: () => json({}, 429, { 'retry-after': '0' }) });
    const result = await always.gateway.callTool('expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['family'] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('HTTP 429');
    expect(result.failure).toEqual({ httpStatus: 429 });
    expect(always.calls).toHaveLength(3);
  });
});

describe('expense_summary_by_employee', () => {
  it('gives each employee with name and total, split further by family', async () => {
    const fake = fakePleo({
      entries: [
        entry({ minors: 42_000, family: 'MILEAGE', employeeId: IDA }),
        entry({ minors: 18_000, family: 'PER_DIEM', employeeId: IDA }),
        entry({ minors: 9_000, family: 'MILEAGE', employeeId: BO }),
      ],
    });
    const { data } = await call(fake, 'expense_summary_by_employee', {
      companyId: COMPANY,
      from: '2026-10-01',
      to: '2026-10-31',
      families: ['MILEAGE', 'PER_DIEM'],
      thenBy: 'family',
    });
    expect(data.groupBy).toEqual(['employee', 'family']);
    expect(data.groups).toEqual([
      {
        key: IDA,
        name: 'Ida Testesen',
        total: 60_000,
        count: 2,
        previousTotal: null,
        subgroups: [
          { key: 'MILEAGE', name: 'Mileage', total: 42_000, count: 1 },
          { key: 'PER_DIEM', name: 'Per diem', total: 18_000, count: 1 },
        ],
      },
      { key: BO, name: 'Bo Prøvesen', total: 9_000, count: 1, previousTotal: null, subgroups: [{ key: 'MILEAGE', name: 'Mileage', total: 9_000, count: 1 }] },
    ]);
  });
});

describe('expenses_missing_receipts', () => {
  it('lists expenses without a receipt per employee, oldest first, with names and emails', async () => {
    const fake = fakePleo({
      entries: [
        entry({ receiptIds: [], employeeId: IDA, performedAt: '2026-11-20T10:00:00Z', minors: 1_000 }),
        entry({ receiptIds: [], employeeId: BO, performedAt: '2026-10-01T10:00:00Z', minors: 2_000, family: 'OUT_OF_POCKET' }),
        entry({ receiptIds: [], employeeId: BO, performedAt: '2026-11-01T10:00:00Z', minors: 3_000 }),
        entry({ receiptIds: [], employeeId: GONE, performedAt: '2026-11-25T10:00:00Z', minors: 500 }),
        // Has a receipt, is cancelled, or is a family that needs none.
        entry({ employeeId: IDA, performedAt: '2026-11-21T10:00:00Z' }),
        entry({ receiptIds: [], status: 'CANCELLED', performedAt: '2026-11-22T10:00:00Z' }),
        entry({ receiptIds: [], family: 'WALLET', performedAt: '2026-11-22T10:00:00Z' }),
      ],
    });
    const { data, text } = await call(fake, 'expenses_missing_receipts', { companyId: COMPANY });
    const search = fake.calls.find(c => c.path === '/v1/accounting-entries:search')!;
    expect(search.body).toMatchObject({ families: ['CARD_PURCHASE', 'OUT_OF_POCKET'], performedAtStart: '2026-09-01T00:00:00.000Z' });
    expect(data.count).toBe(4);
    expect(data.total).toBe(6_500);
    expect(data.currency).toBe('DKK');
    expect(data.byEmployee.map((e: Row) => [e.name, e.email, e.count, e.total, e.oldestDays])).toEqual([
      ['Bo Prøvesen', 'bo@firma.example', 2, 5_000, 60],
      ['Ida Testesen', 'ida@firma.example', 1, 1_000, 10],
      ['Tidligere Ansat', null, 1, 500, 5],
    ]);
    expect(data.byEmployee[0].entries.map((e: Row) => e.ageDays)).toEqual([60, 29]);
    expect(data.byEmployee[0].entries[0]).toMatchObject({ merchant: 'Togbutikken', amount: 2_000, currency: 'DKK' });
    expect(text).toContain('4 expenses without a receipt');

    const older = await call(fake, 'expenses_missing_receipts', { companyId: COMPANY, olderThanDays: 20 });
    expect(older.data.byEmployee.map((e: Row) => [e.name, e.count])).toEqual([['Bo Prøvesen', 2]]);
  });
});

describe('month_end_status', () => {
  it('counts every check with example expenses, and is not ready', async () => {
    const day = (d: number) => `2026-10-${String(d).padStart(2, '0')}T10:00:00Z`;
    const failedEntry = entry({ exportStatus: 'NOT_EXPORTED', performedAt: day(9), bookkeepingDate: day(9) });
    const fake = fakePleo({
      entries: [
        entry({ performedAt: day(2), bookkeepingDate: day(2) }),
        entry({ exportStatus: 'NOT_EXPORTED', performedAt: day(3), bookkeepingDate: day(3), minors: 1_000 }),
        entry({ accountId: ZERO, performedAt: day(4), bookkeepingDate: day(4), minors: 2_000 }),
        entry({ receiptIds: [], performedAt: day(5), bookkeepingDate: day(5), minors: 3_000 }),
        entry({ tags: [{ tagGroupId: PROJECTS, tagId: HARBOUR }], performedAt: day(6), bookkeepingDate: day(6) }),
        entry({ reviewStatus: 'WAITING_FOR_TEAM_REVIEWER', performedAt: day(7), bookkeepingDate: day(7), minors: 4_000 }),
        entry({ reviewStatus: 'NOT_OK', performedAt: day(8), bookkeepingDate: day(8), minors: 5_000 }),
        failedEntry,
        // No bookkeeping date yet: found by its purchase date.
        entry({ bookkeepingDate: undefined, exportStatus: 'NOT_CREATED', performedAt: day(10), minors: 6_000 }),
        // Another month.
        entry({ exportStatus: 'NOT_EXPORTED', performedAt: '2026-11-03T10:00:00Z', bookkeepingDate: '2026-11-03T10:00:00Z' }),
      ],
      jobs: [
        { id: JOB, companyId: COMPANY, status: 'completed_with_errors', createdAt: '2026-11-01T08:00:00Z' },
        { id: id('eeeeeeee', 2), companyId: COMPANY, status: 'failed', createdAt: '2026-08-01T08:00:00Z' },
      ],
      failedItems: [{ accountingEntryId: failedEntry.id, exportJobId: JOB, status: 'failed' }],
    });
    const { data, text } = await call(fake, 'month_end_status', {
      companyId: COMPANY,
      from: '2026-10-01',
      to: '2026-10-31',
      requiredTagGroupIds: [PROJECTS],
    });
    const counts = Object.fromEntries(data.checks.map((c: Row) => [c.check, c.count]));
    expect(counts).toEqual({
      not_exported: 3,
      missing_account: 1,
      missing_receipt: 1,
      missing_tag: 8,
      waiting_for_review: 1,
      rejected: 1,
      export_failed: 1,
    });
    expect(data.entries).toBe(9);
    expect(data.ready).toBe(false);
    const notExported = data.checks.find((c: Row) => c.check === 'not_exported');
    expect(notExported.total).toBe(1_000 + 10_000 + 6_000);
    expect(notExported.searchFilter).toEqual({ exportStatus: ['CREATED', 'EXPORTING', 'NOT_CREATED', 'NOT_EXPORTED', 'QUEUED'] });
    expect(notExported.examples[0]).toEqual({ accountingEntryId: expect.any(String), performedAt: day(3), merchant: 'Togbutikken', amount: 1_000, currency: 'DKK' });
    expect(data.checks.find((c: Row) => c.check === 'missing_tag').searchFilter).toEqual({ tagGroupIdsUnset: [PROJECTS] });
    expect(JSON.stringify(data)).not.toContain(IDA);
    // Only the job created in or after the period is looked into, for its failed items.
    const itemCalls = fake.calls.filter(c => c.path.endsWith('/items'));
    expect(itemCalls).toHaveLength(1);
    expect(itemCalls[0]!.url.searchParams.get('status')).toBe('failed');
    const jobsCall = fake.calls.find(c => c.path === '/v3/export-jobs')!;
    expect(jobsCall.url.searchParams.getAll('statuses')).toEqual(['failed', 'completed_with_errors']);
    expect(jobsCall.url.searchParams.get('sorting_keys')).toBe('createdAt');
    expect(jobsCall.url.searchParams.get('sorting_order')).toBe('DESC');
    expect(text).toContain('Not ready to close 2026-10-01 to 2026-10-31: 3 not exported');
  });

  it('is ready when every check is zero, and leaves the tag check out without tag groups', async () => {
    const fake = fakePleo({ entries: [entry(), entry({ family: 'WALLET', receiptIds: [], accountId: ZERO })] });
    const { data, text } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' });
    expect(data.ready).toBe(true);
    expect(data.checks.find((c: Row) => c.check === 'missing_tag')).toMatchObject({ checked: false, count: 0 });
    expect(text).toContain('Ready');
  });

  it('stops reading export jobs, newest first, at jobs created before the period', async () => {
    let pages = 0;
    const fake = fakePleo({
      entries: [entry()],
      before: (_method, path) => {
        if (path !== '/v3/export-jobs') return undefined;
        pages += 1;
        // A long list: the second page reaches a job from before the period.
        const job = pages === 1 ? { id: JOB, status: 'failed', createdAt: '2026-11-02T08:00:00Z' } : { id: id('eeeeeeee', 9), status: 'failed', createdAt: '2026-09-01T08:00:00Z' };
        return json({ data: [job], pagination: { hasNextPage: true, endCursor: String(pages) } });
      },
    });
    const { data } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', dateField: 'performedAt' });
    expect(pages).toBe(2);
    expect(fake.calls.filter(c => c.path.endsWith('/items'))).toHaveLength(1);
    expect(data.complete).toBe(true);
    expect(data.ready).toBe(true);
  });

  it('is not ready when it could not read everything', async () => {
    const fake = fakePleo({
      entries: [entry()],
      before: (_method, path) =>
        path === '/v3/export-jobs' ? json({ data: [], pagination: { hasNextPage: true, endCursor: 'X' } }) : undefined,
    });
    const { data } = await call(fake, 'month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', dateField: 'performedAt' });
    expect(data.complete).toBe(false);
    expect(data.ready).toBe(false);
  });
});

describe('review_queue', () => {
  it('groups waiting and rejected expenses by review status and team, oldest first', async () => {
    const fake = fakePleo({
      entries: [
        entry({ reviewStatus: 'WAITING_FOR_REVIEWER', teamId: TEAM_SALES, performedAt: '2026-11-25T10:00:00Z', minors: 1_000 }),
        entry({ reviewStatus: 'WAITING_FOR_REVIEWER', teamId: TEAM_SALES, performedAt: '2026-11-10T10:00:00Z', minors: 2_000, employeeId: BO }),
        entry({ reviewStatus: 'WAITING_FOR_TEAM_REVIEWER', teamId: TEAM_OPS, performedAt: '2026-11-28T10:00:00Z', minors: 3_000 }),
        entry({ reviewStatus: 'WAITING_FOR_COMPANY_REVIEWER', teamId: TEAM_OPS, performedAt: '2026-11-29T10:00:00Z' }),
        entry({ reviewStatus: 'WAITING_FOR_TAG_REVIEWER', teamId: null, performedAt: '2026-11-29T10:00:00Z' }),
        entry({ reviewStatus: 'WAITING_FOR_EXPENSE_OWNER', teamId: TEAM_SALES, performedAt: '2026-11-29T10:00:00Z' }),
        entry({ reviewStatus: 'NOT_OK', status: 'REJECTED', teamId: TEAM_SALES, performedAt: '2026-11-01T10:00:00Z', minors: 5_000 }),
        entry({ reviewStatus: 'OK' }),
      ],
    });
    const { data, text } = await call(fake, 'review_queue', { companyId: COMPANY });
    expect(fake.calls[0]!.body.reviewStatus).toEqual([
      'WAITING_FOR_REVIEWER',
      'WAITING_FOR_COMPANY_REVIEWER',
      'WAITING_FOR_TEAM_REVIEWER',
      'WAITING_FOR_TAG_REVIEWER',
      'WAITING_FOR_EXPENSE_OWNER',
      'NOT_OK',
    ]);
    expect(data.count).toBe(7);
    expect(data.groups.map((g: Row) => [g.reviewStatus, g.team, g.count, g.oldestDays])).toEqual([
      ['NOT_OK', 'Salg', 1, 29],
      ['WAITING_FOR_REVIEWER', 'Salg', 2, 20],
      ['WAITING_FOR_TEAM_REVIEWER', 'Drift', 1, 2],
      ['WAITING_FOR_COMPANY_REVIEWER', 'Drift', 1, 1],
      ['WAITING_FOR_TAG_REVIEWER', null, 1, 1],
      ['WAITING_FOR_EXPENSE_OWNER', 'Salg', 1, 1],
    ]);
    expect(data.groups[1].entries.map((e: Row) => e.employee)).toEqual(['Bo Prøvesen', 'Ida Testesen']);
    expect(data.groups[1].total).toBe(3_000);
    expect(text).toContain('7 expenses in review');

    const onlyTeam = await call(fake, 'review_queue', { companyId: COMPANY, statuses: ['WAITING_FOR_TEAM_REVIEWER'], teamIds: [TEAM_OPS] });
    expect(onlyTeam.data.groups.map((g: Row) => g.reviewStatus)).toEqual(['WAITING_FOR_TEAM_REVIEWER']);
  });
});

describe('fixed answer form', () => {
  it('declares an output schema for the summaries in the catalog', () => {
    const withSchema = pleoToolCatalog.filter(entry => entry.outputSchema).map(entry => entry.name);
    expect(withSchema).toEqual([
      'search_accounting_entries',
      'expense_summary',
      'expense_summary_by_employee',
      'expenses_missing_receipts',
      'month_end_status',
      'review_queue',
    ]);
    expect(pleoToolCatalog.find(e => e.name === 'month_end_status')!.outputSchema).toMatchObject({
      type: 'object',
      required: expect.arrayContaining(['period', 'ready', 'checks', 'complete']),
    });
  });

  it('answers over MCP with structuredContent that the output schema accepts', async () => {
    const { fetchImpl } = fakePleo({ entries: [entry({ receiptIds: [] }), entry({ reviewStatus: 'WAITING_FOR_REVIEWER' })] });
    const server = createServer({ client: new PleoClient({ apiKey: KEY, baseUrl: BASE, fetchImpl, credentialEnv: {} }) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const mcp = new Client({ name: 'test', version: '1.0.0' });
    await Promise.all([server.connect(serverSide), mcp.connect(clientSide)]);
    const listed = await mcp.listTools();
    const names = ['pleo_search_accounting_entries', 'pleo_expense_summary', 'pleo_expense_summary_by_employee', 'pleo_expenses_missing_receipts', 'pleo_month_end_status', 'pleo_review_queue'];
    for (const name of names) expect(listed.tools.find(t => t.name === name)?.outputSchema, name).toBeDefined();
    const asks: Array<[string, Record<string, unknown>]> = [
      ['pleo_search_accounting_entries', { companyId: COMPANY }],
      ['pleo_expense_summary', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31', groupBy: ['account', 'month'], compareWithPrevious: true }],
      ['pleo_expense_summary_by_employee', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
      ['pleo_expenses_missing_receipts', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
      ['pleo_month_end_status', { companyId: COMPANY, from: '2026-10-01', to: '2026-10-31' }],
      ['pleo_review_queue', { companyId: COMPANY }],
    ];
    for (const [name, args] of asks) {
      const result = await mcp.callTool({ name, arguments: args });
      expect(result.isError, `${name}: ${JSON.stringify(result.content)}`).toBeFalsy();
      expect(result.structuredContent, name).toBeDefined();
      const textBlock = (result.content as Array<{ text: string }>)[0]!.text;
      expect(JSON.parse(textBlock.slice(textBlock.indexOf('\n\n') + 2))).toEqual(result.structuredContent);
    }
    await mcp.close();
  });

  it('writes amounts for people with the currency\'s own decimals', () => {
    expect(humanAmount(1_234_550, 'DKK')).toBe('12,345.50 DKK');
    expect(humanAmount(1_500, 'ISK')).toBe('1,500 ISK');
    expect(humanAmount(-250, 'EUR')).toBe('-2.50 EUR');
  });
});
