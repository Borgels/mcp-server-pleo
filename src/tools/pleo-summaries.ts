import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { PleoHttpError } from '../errors.js';
import { READ_TOOL_ANNOTATIONS } from '../pleo/capabilities.js';
import type { PleoClient } from '../pleo/client.js';
import { pathParam } from '../pleo/requests.js';
import { runAuditedTool } from './pleo.js';

/*
 * Accounting entries with a fixed answer form, and the summarising tools built on them: what the bookkeeper and the
 * owner ask for in their own work (spend per account, team or project, expenses without a receipt, what stands
 * between a month and the export), answered in one call with names and totals.
 *
 * Read only. Nothing is kept between calls, neither in memory nor in a file: every answer is worked out from Pleo's
 * answers to that call. A summary reads every page of the period up to a fixed ceiling and says honestly, with
 * `complete`, whether it saw everything. Amounts are integers in minor units with their currency, summed in the
 * company's currency (Pleo's totalBillValue) and never across currencies. A page Pleo throttles (HTTP 429) or answers
 * as temporarily unavailable (HTTP 503) is asked again after Retry-After, a few times, before the call fails.
 *
 * `expense_summary` has no line per employee, so a host can give a role the totals without each person's purchases;
 * the split per employee is its own tool, `expense_summary_by_employee`.
 */

// ---- Pleo's vocabulary ------------------------------------------------------------------------------------------

const FAMILIES = [
  'BALANCE_AMENDMENT',
  'BILL_INVOICE',
  'CARD_PURCHASE',
  'CASHBACK',
  'CREDIT_NOTE',
  'MILEAGE',
  'OUT_OF_POCKET',
  'OVERDRAFT',
  'PER_DIEM',
  'PLEO_INVOICE',
  'REIMBURSEMENT',
  'WALLET',
  'BILL_INVOICE_PAYMENT',
] as const;
const SUB_FAMILIES = [
  'ATM',
  'IN_STORE',
  'ONLINE',
  'PLEO_INVOICE',
  'PLEO_INVOICE_REFUND',
  'REIMBURSEMENT_TO_COMPANY',
  'REIMBURSEMENT_TO_EMPLOYEE',
  'REIMBURSEMENT_TO_EMPLOYEE_REFUND',
  'LOAD',
  'UNLOAD',
  'WITHDRAWAL',
  'FEE',
  'INTEREST',
  'BILL_INVOICE_PAYMENT_RETURNED',
  'BILL_INVOICE_PAYMENT_RECEIVED',
] as const;
const STATUSES = ['DRAFT', 'PENDING', 'COMPLETED', 'COMPLETED_EXTERNALLY', 'CANCELLED', 'REJECTED', 'ERROR'] as const;
const REVIEW_STATUSES = [
  'NOT_OK',
  'NOT_REQUIRED',
  'NOT_SET',
  'OK',
  'WAITING_FOR_EXPENSE_OWNER',
  'WAITING_FOR_REVIEWER',
  'WAITING_FOR_COMPANY_REVIEWER',
  'WAITING_FOR_TEAM_REVIEWER',
  'WAITING_FOR_TAG_REVIEWER',
] as const;
const EXPORT_STATUSES = ['CREATED', 'EXPORTED', 'EXPORTING', 'NOT_CREATED', 'NOT_EXPORTED', 'QUEUED'] as const;
const SORTING_KEYS = ['settledAt', 'performedAt', 'id', 'bookkeepingDate'] as const;
const SORTING_ORDERS = ['ASC', 'ASC_NULLS_FIRST', 'ASC_NULLS_LAST', 'DESC', 'DESC_NULLS_FIRST', 'DESC_NULLS_LAST'] as const;

/** Left out of every summary unless the caller asks for them by status. Deleted entries are never read. */
const LEFT_OUT = new Set<string>(['CANCELLED', 'REJECTED']);
const COUNTED_STATUSES = STATUSES.filter(status => !LEFT_OUT.has(status));
/**
 * Expenses that should carry a receipt: card purchases and out-of-pocket expenses. An expense counts as missing its
 * receipt when it has none at all: one marked as lost in Pleo carries the receipt Pleo generates for it (receipt
 * source LOST_RECEIPT), so it is in receiptIds like any other and is not missing.
 */
const RECEIPT_FAMILIES = new Set<string>(['CARD_PURCHASE', 'OUT_OF_POCKET']);
/** Expenses that are booked to an account and tagged; wallet movements, fees and the like are not. */
const EXPENSE_FAMILIES = new Set<string>(['CARD_PURCHASE', 'OUT_OF_POCKET', 'MILEAGE', 'PER_DIEM', 'BILL_INVOICE', 'CREDIT_NOTE']);

const FAMILY_NAMES: Record<string, string> = {
  BALANCE_AMENDMENT: 'Balance amendment',
  BILL_INVOICE: 'Invoice',
  CARD_PURCHASE: 'Card purchase',
  CASHBACK: 'Cashback',
  CREDIT_NOTE: 'Credit note',
  MILEAGE: 'Mileage',
  OUT_OF_POCKET: 'Out-of-pocket expense',
  OVERDRAFT: 'Overdraft',
  PER_DIEM: 'Per diem',
  PLEO_INVOICE: 'Pleo invoice',
  REIMBURSEMENT: 'Reimbursement',
  WALLET: 'Wallet',
  BILL_INVOICE_PAYMENT: 'Invoice payment',
};

// ---- Limits -----------------------------------------------------------------------------------------------------

/** Pleo's largest page for accounting entries (1 to 100). Also used for the lookups. */
const PAGE = 100;
/** The most pages of entries one period is read with: 5,000 entries. Beyond it `complete` is false. */
const MAX_ENTRY_PAGES = 50;
/** The most pages of names (employees, teams, tags) one call reads. */
const MAX_LOOKUP_PAGES = 20;
/** The most pages of failed export jobs, and of failed items per job, month_end_status reads. */
const MAX_EXPORT_PAGES = 5;
/** The most failed export jobs month_end_status looks into. */
const MAX_EXPORT_JOBS = 25;
/** The most entries listed per employee or group; the rest are counted in `moreEntries`. */
const MAX_LISTED = 25;
/** The most examples per month-end check. */
const MAX_EXAMPLES = 10;
/** Throttling: how often one request is asked again, and the longest wait between tries. */
const MAX_RETRIES = 2;
const MAX_WAIT_SECONDS = 10;

const DAY_MS = 86_400_000;
const ZERO_UUID = /^0{8}-0{4}-0{4}-0{4}-0{12}$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

// ---- Small helpers ----------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;

function record(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function given(fields: Row): Row {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** An id Pleo sent; its all-zero UUID ("not chosen") is no id. */
function idOf(value: unknown): string | null {
  const id = text(value);
  return id === null || ZERO_UUID.test(id) ? null : id;
}

interface Money {
  minors: number;
  currency: string;
}

function money(value: unknown): Money | null {
  const { minors, currency } = record(value);
  if (typeof minors !== 'number' || !Number.isSafeInteger(minors)) return null;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  return { minors, currency };
}

/** What an entry cost the company: Pleo's totalBillValue, or the transaction value when Pleo sent no bill value. */
function billOf(entry: Row): Money | null {
  return money(entry.totalBillValue) ?? money(entry.transactionValue);
}

/** An amount for people: "1,234.50 DKK", with the currency's own number of decimals. */
export function humanAmount(minors: number, currency: string): string {
  let digits = 2;
  try {
    digits = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    digits = 2;
  }
  const value = minors / 10 ** digits;
  return `${value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${currency}`;
}

function ageDays(iso: string | null, now: number): number {
  const at = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / DAY_MS)) : 0;
}

/** The tag ids on an entry or a split item. */
function tagsOf(item: Row): Array<{ tagGroupId: string | null; tagId: string | null }> {
  const tags = Array.isArray(item.tags) ? item.tags : [];
  return tags.map(tag => ({ tagGroupId: idOf(record(tag).tagGroupId), tagId: idOf(record(tag).tagId) }));
}

function receiptCount(entry: Row): number | null {
  return Array.isArray(entry.receiptIds) ? entry.receiptIds.length : null;
}

function isDeleted(entry: Row): boolean {
  return text(entry.deletedAt) !== null;
}

// ---- Reading from Pleo ------------------------------------------------------------------------------------------

/** Asks again after Retry-After (at most MAX_WAIT_SECONDS) when Pleo throttles or is briefly unavailable. */
async function patiently<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof PleoHttpError) || (error.status !== 429 && error.status !== 503) || attempt >= MAX_RETRIES) {
        throw error;
      }
      const seconds = error.retryAfter === undefined ? 1 : Math.min(Number(error.retryAfter), MAX_WAIT_SECONDS);
      await new Promise(resolve => setTimeout(resolve, Math.max(0, seconds) * 1000));
    }
  }
}

interface Pages {
  rows: Row[];
  complete: boolean;
}

/**
 * Every page of a cursor list, up to `maxPages`: `complete` is false when Pleo says there is more. With `enough`, a
 * list sorted so that the rest cannot matter stops at the first page holding a row that answers true.
 */
async function readPages(
  fetchPage: (after: string | undefined) => Promise<unknown>,
  maxPages: number,
  what: string,
  enough?: (row: Row) => boolean,
): Promise<Pages> {
  const rows: Row[] = [];
  let after: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const answer = record(await patiently(() => fetchPage(after)));
    if (!Array.isArray(answer.data)) throw new Error(`Pleo did not answer with a list of ${what}.`);
    const found = answer.data.filter((row): row is Row => !!row && typeof row === 'object' && !Array.isArray(row));
    rows.push(...found);
    const info = record(answer.pagination);
    if (info.hasNextPage !== true || (enough && found.some(enough))) return { rows, complete: true };
    const cursor = text(info.endCursor);
    if (cursor === null) return { rows, complete: false };
    after = cursor;
  }
  return { rows, complete: false };
}

/** Every accounting entry matching `filter`, deleted ones left out, each entry once. */
async function readEntries(client: PleoClient, companyId: string, filter: Row): Promise<Pages> {
  const pages = await readPages(
    after =>
      client.post('/v1/accounting-entries:search', { company_id: companyId, limit: PAGE, after }, { includeDeleted: false, ...filter }),
    MAX_ENTRY_PAGES,
    'accounting entries',
  );
  const seen = new Set<string>();
  const rows = pages.rows.filter(row => {
    const id = text(row.id);
    if (id === null || seen.has(id) || isDeleted(row)) return false;
    seen.add(id);
    return true;
  });
  return { rows, complete: pages.complete };
}

/** The names of the employees of a company, deleted ones included (their old expenses still name them). */
async function employeeNames(client: PleoClient, companyId: string): Promise<Map<string, { name: string; email: string | null }>> {
  const { rows } = await readPages(
    after => client.get('/v2/employees', { companyId, includeDeleted: true, limit: PAGE, after }),
    MAX_LOOKUP_PAGES,
    'employees',
  );
  const names = new Map<string, { name: string; email: string | null }>();
  for (const row of rows) {
    const id = text(row.id);
    if (id === null) continue;
    const name = [text(row.firstName), text(row.lastName)].filter(Boolean).join(' ');
    const email = text(row.email);
    // A deleted employee's address carries Pleo's prefix and is no address to write to.
    names.set(id, { name: name || 'Unknown employee', email: row.isDeleted === true ? null : email });
  }
  return names;
}

async function teamNames(client: PleoClient, companyId: string): Promise<Map<string, string>> {
  const { rows } = await readPages(after => client.get('/v1/teams', { companyId, limit: PAGE, after }), MAX_LOOKUP_PAGES, 'teams');
  return new Map(rows.flatMap(row => (text(row.id) && text(row.name) ? [[row.id as string, row.name as string] as const] : [])));
}

async function tagNames(client: PleoClient, companyId: string, tagGroupId: string): Promise<Map<string, string>> {
  const { rows } = await readPages(
    after => client.post('/v0/tags:search', { company_id: companyId, limit: PAGE, after }, { tagGroupIds: [tagGroupId], includeArchived: true }),
    MAX_LOOKUP_PAGES,
    'tags',
  );
  const names = new Map<string, string>();
  for (const row of rows) {
    const id = text(row.id);
    const name = text(row.name) ?? text(row.code);
    if (id !== null && name !== null) names.set(id, name);
  }
  return names;
}

/** "code name", or whichever of the two is there. */
function codeAndName(row: Row): string | null {
  const code = text(row.code);
  const name = text(row.name);
  return code && name ? `${code} ${name}` : name ?? code;
}

/** The names of the given tags, archived ones included, read by id. */
async function tagNamesById(client: PleoClient, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += PAGE) {
    const chunk = ids.slice(start, start + PAGE);
    const { rows } = await readPages(
      after => client.post('/v0/tags:search', { company_id: companyId, limit: PAGE, after }, { tagIds: chunk, includeArchived: true }),
      2,
      'tags',
    );
    for (const row of rows) {
      const id = text(row.id);
      const name = text(row.name) ?? text(row.code);
      if (id !== null && name !== null) names.set(id, name);
    }
  }
  return names;
}

async function tagGroupNames(client: PleoClient, companyId: string): Promise<Map<string, string>> {
  const { rows } = await readPages(
    after => client.get('/v0/tag-groups', { company_id: companyId, include_archived: true, limit: PAGE, after }),
    MAX_LOOKUP_PAGES,
    'tag groups',
  );
  return new Map(rows.flatMap(row => (text(row.id) && text(row.name) ? [[row.id as string, row.name as string] as const] : [])));
}

/** The VAT codes of a company, archived ones included, as "code name". */
async function taxCodeNames(client: PleoClient, companyId: string): Promise<Map<string, string>> {
  const { rows } = await readPages(
    after => client.post('/v0/tax-codes:search', { company_id: companyId, limit: PAGE, after }, {}),
    MAX_LOOKUP_PAGES,
    'VAT codes',
  );
  const names = new Map<string, string>();
  for (const row of rows) {
    const id = text(row.id);
    const name = codeAndName(row);
    if (id !== null && name !== null) names.set(id, name);
  }
  return names;
}

/** The names of the given accounts, "code name" when the account has a code. */
async function accountNames(client: PleoClient, companyId: string, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += PAGE) {
    const chunk = ids.slice(start, start + PAGE);
    const { rows } = await readPages(
      after =>
        client.post('/v1/chart-of-accounts:search', { limit: PAGE, after }, {
          companyId,
          ids: chunk,
          excludeIfAssignedToCategory: false,
          excludeIfAssignedToContraAccount: false,
        }),
      2,
      'accounts',
    );
    for (const row of rows) {
      const id = text(row.id);
      const name = text(row.name);
      if (id === null || name === null) continue;
      const code = text(row.code);
      names.set(id, code ? `${code} ${name}` : name);
    }
  }
  return names;
}

// ---- Periods ----------------------------------------------------------------------------------------------------

type DateField = 'performedAt' | 'bookkeepingDate';

interface Period {
  from: string;
  to: string;
  dateField: DateField;
  start: number;
  end: number;
}

const dateOrTime = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2}))?$/,
    'a date (2026-11-01, read as UTC) or a date and time with offset',
  );

function instant(value: string, endOfDay: boolean): number {
  if (DATE_ONLY.test(value)) return Date.parse(`${value}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
  return Date.parse(value);
}

function period(from: string, to: string, dateField: DateField): Period {
  const start = instant(from, false);
  const end = instant(to, true);
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error('The period is not a valid date range.');
  if (end < start) throw new Error('The period ends before it starts: give a "to" on or after "from".');
  return { from: new Date(start).toISOString(), to: new Date(end).toISOString(), dateField, start, end };
}

function periodFilter(span: Period): Row {
  return span.dateField === 'bookkeepingDate'
    ? { bookkeepingDateStart: span.from, bookkeepingDateEnd: span.to }
    : { performedAtStart: span.from, performedAtEnd: span.to };
}

function periodOut(span: Period) {
  return { from: span.from, to: span.to, dateField: span.dateField };
}

/** "2026-11-01 to 2026-11-30" for the short text. */
function periodText(span: Period): string {
  return `${span.from.slice(0, 10)} to ${span.to.slice(0, 10)}`;
}

// ---- Totals per currency ----------------------------------------------------------------------------------------

class CurrencyTotals {
  private readonly totals = new Map<string, { total: number; count: number }>();

  add(amount: Money): void {
    const current = this.totals.get(amount.currency) ?? { total: 0, count: 0 };
    current.total += amount.minors;
    current.count += 1;
    this.totals.set(amount.currency, current);
  }

  /** The currency most entries are in: the company's own when amounts are bill values. */
  primary(): string | null {
    let best: string | null = null;
    let bestCount = -1;
    for (const [currency, { count }] of this.totals) {
      if (count > bestCount) {
        best = currency;
        bestCount = count;
      }
    }
    return best;
  }

  others(primary: string | null) {
    return [...this.totals]
      .filter(([currency]) => currency !== primary)
      .map(([currency, { total, count }]) => ({ currency, total, count }))
      .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency));
  }
}

// ---- The fixed form of one entry --------------------------------------------------------------------------------

const moneyOut = z.object({ minors: z.number().int(), currency: z.string() });

const entryOut = z.object({
  id: z.string(),
  family: z.string(),
  subFamily: z.string().nullable(),
  status: z.string(),
  reviewStatus: z.string(),
  exportStatus: z.string(),
  performedAt: z.string(),
  settledAt: z.string().nullable(),
  bookkeepingDate: z.string().nullable(),
  amount: moneyOut.nullable().describe("transactionValue: what was paid, in the payment's own currency"),
  companyAmount: moneyOut.nullable().describe("totalBillValue: what it cost, in the company's currency"),
  merchant: z.string().nullable(),
  employeeId: z.string().nullable(),
  teamId: z.string().nullable(),
  accountId: z.string().nullable().describe('null when no account is chosen (Pleo sends an all-zero id)'),
  taxCodeId: z.string().nullable(),
  tagIds: z.array(z.string()),
  receiptCount: z.number().int(),
  hasNote: z.boolean(),
});

const namesOut = z
  .object({
    employee: z.string().nullable(),
    team: z.string().nullable(),
    account: z.string().nullable(),
    taxCode: z.string().nullable(),
    tags: z.array(z.object({ tagId: z.string(), tagGroupId: z.string().nullable(), tagGroup: z.string().nullable(), name: z.string() })),
  })
  .describe('With withNames: the names behind the ids, null where the entry has no id; "Unknown …" where Pleo has no name');

type Names = z.infer<typeof namesOut>;

/** The names behind the ids of the given entries, each kind looked up in Pleo only when an entry carries one. */
async function namesOfEntries(client: PleoClient, companyId: string, rows: Row[]): Promise<(entry: Row) => Names> {
  const ids = (pick: (entry: Row) => Array<string | null>) => [...new Set(rows.flatMap(pick).filter((id): id is string => id !== null))];
  const itemsOf = (entry: Row) => [entry, ...(Array.isArray(entry.splitItems) ? entry.splitItems.map(record) : [])];
  const tagsIn = (entry: Row) => itemsOf(entry).flatMap(tagsOf);
  const employeeIds = ids(entry => [idOf(entry.employeeId)]);
  const teamIds = ids(entry => [idOf(entry.teamId)]);
  const accountIds = ids(entry => [idOf(entry.accountId)]).filter(id => UUID.test(id));
  const taxCodeIds = ids(entry => [idOf(entry.taxCodeId)]);
  const tagIds = ids(entry => tagsIn(entry).map(tag => tag.tagId)).filter(id => UUID.test(id));
  const none = Promise.resolve(new Map<string, string>());
  const [employees, teams, accounts, taxCodes, tags, groups] = await Promise.all([
    employeeIds.length > 0 ? employeeNames(client, companyId) : Promise.resolve(new Map<string, { name: string }>()),
    teamIds.length > 0 ? teamNames(client, companyId) : none,
    accountIds.length > 0 ? accountNames(client, companyId, accountIds) : none,
    taxCodeIds.length > 0 ? taxCodeNames(client, companyId) : none,
    tagIds.length > 0 ? tagNamesById(client, companyId, tagIds) : none,
    tagIds.length > 0 ? tagGroupNames(client, companyId) : none,
  ]);
  const named = (map: Map<string, string>, id: string | null, unknown: string) => (id === null ? null : map.get(id) ?? unknown);
  return entry => {
    const employeeId = idOf(entry.employeeId);
    const seen = new Set<string>();
    const entryTags = tagsIn(entry).flatMap(tag => {
      if (tag.tagId === null || seen.has(tag.tagId)) return [];
      seen.add(tag.tagId);
      return [{ tagId: tag.tagId, tagGroupId: tag.tagGroupId, tagGroup: named(groups, tag.tagGroupId, 'Unknown tag group'), name: tags.get(tag.tagId) ?? 'Unknown tag' }];
    });
    return {
      employee: employeeId === null ? null : employees.get(employeeId)?.name ?? 'Unknown employee',
      team: named(teams, idOf(entry.teamId), 'Unknown team'),
      account: named(accounts, idOf(entry.accountId), 'Unknown account'),
      taxCode: named(taxCodes, idOf(entry.taxCodeId), 'Unknown VAT code'),
      tags: entryTags,
    };
  };
}

export function compactEntry(entry: Row): z.infer<typeof entryOut> {
  const tagIds = new Set<string>();
  for (const item of [entry, ...(Array.isArray(entry.splitItems) ? entry.splitItems.map(record) : [])]) {
    for (const tag of tagsOf(item)) if (tag.tagId) tagIds.add(tag.tagId);
  }
  return {
    id: text(entry.id) ?? '',
    family: text(entry.family) ?? '',
    subFamily: text(entry.subFamily),
    status: text(entry.status) ?? '',
    reviewStatus: text(entry.reviewStatus) ?? '',
    exportStatus: text(entry.exportStatus) ?? '',
    performedAt: text(entry.performedAt) ?? '',
    settledAt: text(entry.settledAt),
    bookkeepingDate: text(entry.bookkeepingDate),
    amount: money(entry.transactionValue),
    companyAmount: money(entry.totalBillValue),
    merchant: text(record(entry.merchant).name),
    employeeId: idOf(entry.employeeId),
    teamId: idOf(entry.teamId),
    accountId: idOf(entry.accountId),
    taxCodeId: idOf(entry.taxCodeId),
    tagIds: [...tagIds],
    receiptCount: receiptCount(entry) ?? 0,
    hasNote: text(entry.note) !== null,
  };
}

// ---- Results ----------------------------------------------------------------------------------------------------

/** "1 entry", "3 entries": a count with its noun in the singular or the plural. */
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A short text for people, then the same data as JSON; the data again as structuredContent. */
function structured(summary: string, data: Record<string, unknown>) {
  return {
    content: [{ type: 'text' as const, text: `${summary}\n\n${JSON.stringify(data)}` }],
    structuredContent: data,
  };
}

const otherCurrenciesOut = z
  .array(z.object({ currency: z.string(), total: z.number().int(), count: z.number().int() }))
  .describe('Entries in another currency than `currency`: counted here, never added to the totals');
const periodOutSchema = z.object({ from: z.string(), to: z.string(), dateField: z.string() });
const completeOut = z
  .boolean()
  .describe('False when Pleo had more than this tool reads; the totals and counts are then a floor');

// ---- search_accounting_entries ----------------------------------------------------------------------------------

const uuid = z.string().trim().uuid();
const uuids = z.array(uuid).max(100).optional();
const isoTime = z.string().trim().datetime({ offset: true }).optional();

const searchInput = {
  companyId: uuid,
  performedAtStart: isoTime,
  performedAtEnd: isoTime,
  bookkeepingDateStart: isoTime,
  bookkeepingDateEnd: isoTime,
  settledAtStart: isoTime,
  settledAtEnd: isoTime,
  settled: z.boolean().optional(),
  employeeIds: uuids,
  accountIds: uuids,
  teamIds: uuids,
  tagIds: uuids.describe('Entries with any of these tags (Pleo: tagRowIds)'),
  tagGroupIdsUnset: uuids.describe('Entries that have no tag yet in these tag groups'),
  taxCodeIds: uuids,
  transactionValueCurrencies: z.array(z.string().trim().regex(/^[A-Z]{3}$/, 'a three-letter currency code')).max(100).optional(),
  families: z.array(z.enum(FAMILIES)).max(FAMILIES.length).optional(),
  subFamilies: z.array(z.enum(SUB_FAMILIES)).max(SUB_FAMILIES.length).optional(),
  status: z.array(z.enum(STATUSES)).max(STATUSES.length).optional(),
  reviewStatus: z.array(z.enum(REVIEW_STATUSES)).max(REVIEW_STATUSES.length).optional(),
  exportStatus: z.array(z.enum(EXPORT_STATUSES)).max(EXPORT_STATUSES.length).optional(),
  hasAccount: z.boolean().optional(),
  hasNote: z.boolean().optional(),
  hasBookkeepingDate: z.boolean().optional(),
  includeDeleted: z.boolean().default(false),
  sortingKeys: z.array(z.enum(SORTING_KEYS)).max(4).optional(),
  sortingOrder: z.array(z.enum(SORTING_ORDERS)).max(4).optional().describe('One order per sorting key'),
  before: z.string().trim().min(1).optional(),
  after: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  withNames: z
    .boolean()
    .default(false)
    .describe(
      'Also the names behind the ids on each entry (employee, team, account, VAT code, tags and their groups), looked up in Pleo; needs the read scopes for those too',
    ),
};

const searchOutput = {
  entries: z.array(entryOut.extend({ names: namesOut.optional() })),
  hasNextPage: z.boolean(),
  nextCursor: z.string().nullable().describe('Give it as `after` for the next page'),
};

// ---- expense_summary --------------------------------------------------------------------------------------------

const PUBLIC_DIMENSIONS = ['account', 'team', 'tag', 'merchant', 'family', 'month'] as const;
type Dimension = (typeof PUBLIC_DIMENSIONS)[number] | 'employee';

const summaryFilters = {
  companyId: uuid,
  from: dateOrTime,
  to: dateOrTime,
  dateField: z.enum(['performedAt', 'bookkeepingDate']).default('performedAt'),
  tagGroupId: uuid.optional().describe('The tag group to group by (for example projects); required with tag'),
  families: z.array(z.enum(FAMILIES)).max(FAMILIES.length).optional(),
  teamIds: uuids,
  tagIds: uuids,
  accountIds: uuids,
  status: z
    .array(z.enum(STATUSES))
    .max(STATUSES.length)
    .optional()
    .describe('Default: every status but CANCELLED and REJECTED'),
  reviewStatus: z.array(z.enum(REVIEW_STATUSES)).max(REVIEW_STATUSES.length).optional(),
  top: z.number().int().min(1).max(200).default(50).describe('The most groups listed; the rest are summed in `rest`'),
};

const subgroupOut = z.object({ key: z.string().nullable(), name: z.string(), total: z.number().int(), count: z.number().int() });
const groupOut = z.object({
  key: z.string(),
  name: z.string(),
  total: z.number().int(),
  count: z.number().int(),
  subgroups: z.array(subgroupOut).optional(),
});

const summaryOutput = {
  period: periodOutSchema,
  groupBy: z.array(z.string()),
  currency: z.string().nullable().describe("The company's currency (totalBillValue); null when nothing was found"),
  total: z.number().int().describe('Minor units'),
  count: z.number().int(),
  groups: z.array(groupOut),
  unassigned: z
    .object({ total: z.number().int(), count: z.number().int() })
    .describe('Entries with no value in the first grouping (no account, team or tag)'),
  rest: z.object({ groups: z.number().int(), total: z.number().int(), count: z.number().int() }).nullable(),
  otherCurrencies: otherCurrenciesOut,
  complete: completeOut,
};

interface Part {
  entryId: string;
  amount: Money;
  accountId: string | null;
  tags: Array<{ tagGroupId: string | null; tagId: string | null }>;
  entry: Row;
}

/** An entry split across accounts or tags gives one part per split item; any other entry is one part. */
function partsOf(entry: Row): Part[] {
  const id = text(entry.id) ?? '';
  const splits = Array.isArray(entry.splitItems) ? entry.splitItems.map(record) : [];
  const splitAmounts = splits.map(item => money(item.totalBillValue) ?? money(item.transactionValue));
  if (splits.length > 0 && splitAmounts.every(amount => amount !== null)) {
    return splits.map((item, index) => ({
      entryId: id,
      amount: splitAmounts[index] as Money,
      accountId: idOf(item.accountId),
      tags: tagsOf(item).length > 0 ? tagsOf(item) : tagsOf(entry),
      entry,
    }));
  }
  const amount = billOf(entry);
  return amount === null ? [] : [{ entryId: id, amount, accountId: idOf(entry.accountId), tags: tagsOf(entry), entry }];
}

function keyOf(part: Part, dimension: Dimension, dateField: DateField, tagGroupId: string | undefined): string | null {
  const entry = part.entry;
  switch (dimension) {
    case 'account':
      return part.accountId;
    case 'team':
      return idOf(entry.teamId);
    case 'employee':
      return idOf(entry.employeeId);
    case 'tag':
      return part.tags.find(tag => tag.tagGroupId === tagGroupId)?.tagId ?? null;
    case 'merchant': {
      const name = text(record(entry.merchant).name);
      return name === null ? null : name.trim().toLowerCase();
    }
    case 'family':
      return text(entry.family);
    case 'month': {
      const date = text(entry[dateField]) ?? text(entry.performedAt);
      return date === null ? null : date.slice(0, 7);
    }
  }
}

interface Bucket {
  total: number;
  entries: Set<string>;
  sub: Map<string | null, { total: number; entries: Set<string> }>;
}

async function summarise(client: PleoClient, input: Record<string, any>, dimensions: Dimension[]) {
  if (new Set(dimensions).size !== dimensions.length) throw new Error('Group by two different things, not the same one twice.');
  if (dimensions.includes('tag') && !input.tagGroupId) throw new Error('Give tagGroupId to group by tag (list_tag_groups lists them).');
  const current = period(input.from, input.to, input.dateField);
  const statusGiven = Array.isArray(input.status) && input.status.length > 0;
  const filter = given({
    families: input.families,
    teamIds: input.teamIds,
    tagRowIds: input.tagIds,
    accountIds: input.accountIds,
    status: statusGiven ? input.status : COUNTED_STATUSES,
    reviewStatus: input.reviewStatus,
  });
  const keep = (row: Row) => statusGiven || !LEFT_OUT.has(String(row.status));

  const now = await readEntries(client, input.companyId, { ...filter, ...periodFilter(current) });
  const parts = now.rows.filter(keep).flatMap(partsOf);

  const currencies = new CurrencyTotals();
  for (const part of parts) currencies.add(part.amount);
  const currency = currencies.primary();
  const counted = parts.filter(part => part.amount.currency === currency);
  // Other currencies are counted per entry, not per split item.
  const others = new CurrencyTotals();
  const seenOther = new Set<string>();
  for (const part of parts) {
    if (part.amount.currency === currency || seenOther.has(part.entryId)) continue;
    seenOther.add(part.entryId);
    const amount = billOf(part.entry);
    if (amount) others.add(amount);
  }

  const [first, second] = dimensions as [Dimension, Dimension | undefined];
  const buckets = new Map<string | null, Bucket>();
  for (const part of counted) {
    const key = keyOf(part, first, current.dateField, input.tagGroupId);
    const bucket = buckets.get(key) ?? { total: 0, entries: new Set<string>(), sub: new Map() };
    bucket.total += part.amount.minors;
    bucket.entries.add(part.entryId);
    if (second) {
      const subKey = keyOf(part, second, current.dateField, input.tagGroupId);
      const sub = bucket.sub.get(subKey) ?? { total: 0, entries: new Set<string>() };
      sub.total += part.amount.minors;
      sub.entries.add(part.entryId);
      bucket.sub.set(subKey, sub);
    }
    buckets.set(key, bucket);
  }

  // Names, only for what is grouped by.
  const names = await namesFor(client, input.companyId, dimensions, input.tagGroupId, counted);
  const nameOf = (dimension: Dimension, key: string | null) => (key === null ? 'Not set' : names(dimension, key));

  const unassignedBucket = buckets.get(null);
  const all = [...buckets.entries()]
    .filter((entry): entry is [string, Bucket] => entry[0] !== null)
    .map(([key, bucket]) => ({
      key,
      name: nameOf(first, key),
      total: bucket.total,
      count: bucket.entries.size,
      ...(second
        ? {
            subgroups: [...bucket.sub.entries()]
              .map(([subKey, sub]) => ({ key: subKey, name: nameOf(second, subKey), total: sub.total, count: sub.entries.size }))
              .sort((a, b) => (second === 'month' ? String(a.key).localeCompare(String(b.key)) : b.total - a.total)),
          }
        : {}),
    }))
    .sort((a, b) => (first === 'month' ? a.key.localeCompare(b.key) : b.total - a.total || a.name.localeCompare(b.name)));
  const shown = all.slice(0, input.top);
  const hidden = all.slice(input.top);

  const entryIds = new Set(counted.map(part => part.entryId));
  const total = counted.reduce((sum, part) => sum + part.amount.minors, 0);
  const complete = now.complete;
  const data = {
    period: periodOut(current),
    groupBy: dimensions,
    currency,
    total,
    count: entryIds.size,
    groups: shown,
    unassigned: { total: unassignedBucket?.total ?? 0, count: unassignedBucket?.entries.size ?? 0 },
    rest:
      hidden.length > 0
        ? { groups: hidden.length, total: hidden.reduce((sum, g) => sum + g.total, 0), count: hidden.reduce((sum, g) => sum + g.count, 0) }
        : null,
    otherCurrencies: others.others(currency),
    complete,
  };
  const amount = currency ? humanAmount(total, currency) : 'nothing';
  const summary =
    `Spend ${periodText(current)}: ${amount} in ${plural(entryIds.size, 'entry', 'entries')}, in ${plural(all.length, 'group', 'groups')} by ${dimensions.join(' and ')}.` +
    (complete ? '' : ' Not complete: the period has more entries than this tool reads, so the totals are a floor.');
  return structured(summary, data);
}

/** A name per key, looked up in Pleo only for the dimensions used. */
async function namesFor(
  client: PleoClient,
  companyId: string,
  dimensions: Dimension[],
  tagGroupId: string | undefined,
  parts: Part[],
): Promise<(dimension: Dimension, key: string) => string> {
  const merchants = new Map<string, string>();
  for (const part of parts) {
    const name = text(record(part.entry.merchant).name);
    if (name !== null && !merchants.has(name.trim().toLowerCase())) merchants.set(name.trim().toLowerCase(), name.trim());
  }
  const accountIds = [...new Set(parts.map(part => part.accountId).filter((id): id is string => id !== null && UUID.test(id)))];
  const accounts = dimensions.includes('account') ? await accountNames(client, companyId, accountIds) : new Map<string, string>();
  const teams = dimensions.includes('team') ? await teamNames(client, companyId) : new Map<string, string>();
  const tags = dimensions.includes('tag') && tagGroupId ? await tagNames(client, companyId, tagGroupId) : new Map<string, string>();
  const employees = dimensions.includes('employee') ? await employeeNames(client, companyId) : new Map();
  return (dimension, key) => {
    switch (dimension) {
      case 'account':
        return accounts.get(key) ?? 'Unknown account';
      case 'team':
        return teams.get(key) ?? 'Unknown team';
      case 'tag':
        return tags.get(key) ?? 'Unknown tag';
      case 'employee':
        return employees.get(key)?.name ?? 'Unknown employee';
      case 'merchant':
        return merchants.get(key) ?? key;
      case 'family':
        return FAMILY_NAMES[key] ?? key;
      case 'month':
        return key;
    }
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- expenses_missing_receipts ----------------------------------------------------------------------------------

const listedEntryOut = z.object({
  accountingEntryId: z.string(),
  performedAt: z.string(),
  merchant: z.string().nullable(),
  amount: z.number().int(),
  currency: z.string(),
  ageDays: z.number().int(),
});

const missingOutput = {
  period: periodOutSchema,
  count: z.number().int(),
  total: z.number().int(),
  currency: z.string().nullable(),
  byEmployee: z.array(
    z.object({
      employeeId: z.string().nullable(),
      name: z.string(),
      email: z.string().nullable(),
      count: z.number().int(),
      total: z.number().int(),
      oldestDays: z.number().int(),
      entries: z.array(listedEntryOut).describe('Oldest first'),
      moreEntries: z.number().int().describe('Entries not listed here'),
    }),
  ),
  otherCurrencies: otherCurrenciesOut,
  complete: completeOut,
};

function listed(entry: Row, now: number) {
  const amount = billOf(entry);
  const performedAt = text(entry.performedAt) ?? '';
  return {
    accountingEntryId: text(entry.id) ?? '',
    performedAt,
    merchant: text(record(entry.merchant).name),
    amount: amount?.minors ?? 0,
    currency: amount?.currency ?? '',
    ageDays: ageDays(performedAt, now),
  };
}

function oldestFirst(a: { performedAt: string }, b: { performedAt: string }): number {
  return a.performedAt.localeCompare(b.performedAt);
}

// ---- month_end_status -------------------------------------------------------------------------------------------

const CHECKS = [
  'not_exported',
  'missing_account',
  'missing_receipt',
  'missing_tag',
  'waiting_for_review',
  'rejected',
  'export_failed',
] as const;
type Check = (typeof CHECKS)[number];
/** What keeps an expense that is not yet exported from the export. not_exported is a state, not a hindrance. */
const BLOCKERS = CHECKS.filter(check => check !== 'not_exported');
/** Export statuses of an entry that is already in an export job, on its way to the accounting system. */
const ON_THE_WAY: ReadonlySet<string> = new Set(['QUEUED', 'EXPORTING', 'CREATED']);

const monthEndOutput = {
  period: periodOutSchema,
  readyForExport: z
    .boolean()
    .nullable()
    .describe(
      'True when every entry not yet exported and not already on its way can be exported: none of them misses an account, receipt or tag, waits for review, is rejected or failed in an export job; and complete is true. Also true when everything is exported. null when the period has no entries',
    ),
  exported: z
    .boolean()
    .nullable()
    .describe('True when every entry in the period is exported and complete is true. null when the period has no entries'),
  exportable: z
    .object({ count: z.number().int(), total: z.number().int() })
    .describe('Entries not yet in an export (NOT_EXPORTED, NOT_CREATED) with nothing in the way: what can be exported now'),
  onTheWay: z
    .object({ count: z.number().int(), total: z.number().int() })
    .describe('Entries already in an export job (QUEUED, EXPORTING, CREATED): on their way to the accounting system, not exported yet'),
  currency: z.string().nullable(),
  checks: z.array(
    z.object({
      check: z.enum(CHECKS),
      checked: z.boolean().describe('False for missing_tag when no requiredTagGroupIds were given'),
      count: z.number().int(),
      total: z.number().int(),
      currency: z.string().nullable(),
      examples: z
        .array(
          z.object({
            accountingEntryId: z.string(),
            performedAt: z.string(),
            merchant: z.string().nullable(),
            amount: z.number().int(),
            currency: z.string(),
          }),
        )
        .max(MAX_EXAMPLES),
      searchFilter: z
        .record(z.string(), z.unknown())
        .nullable()
        .describe('The search_accounting_entries filter that lists them all, where Pleo has one'),
    }),
  ),
  entries: z.number().int().describe('Entries read in the period'),
  complete: completeOut,
};

// ---- Registration -----------------------------------------------------------------------------------------------

export function registerPleoSummaries(server: McpServer, client: PleoClient): void {
  const tool = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodRawShape,
    outputSchema: z.ZodRawShape,
    call: (input: Record<string, any>) => Promise<ReturnType<typeof structured>>,
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema, outputSchema, annotations: READ_TOOL_ANNOTATIONS },
      async (input: Record<string, unknown>) => runAuditedTool(name, input, async () => call(input)),
    );

  tool(
    'pleo_search_accounting_entries',
    'Search Pleo Accounting Entries',
    "Search expenses and other accounting entries of one company with all of Pleo's filters: dates (performed, booked, settled), employee, account, team, tag, tag group without a tag, VAT code, payment currency, family and sub-family, status, review status, export status, and whether an account, note or bookkeeping date is set. One page of at most 100 entries in a fixed, compact form; amounts in minor units. With withNames, each entry also has the names behind its ids (employee, team, account, VAT code, tags). Requires accounting-entries:read, and with withNames employees:read, team:read, accounts:read, tax-codes:read and tag-groups:read.",
    searchInput,
    searchOutput,
    async input => {
      if (input.before && input.after) throw new Error('Give before or after, not both.');
      const keys: string[] = input.sortingKeys ?? [];
      const orders: string[] = input.sortingOrder ?? [];
      if (orders.length > 0 && orders.length !== keys.length) throw new Error('Give one sortingOrder per sortingKeys entry.');
      const answer = record(
        await patiently(() =>
          client.post(
            '/v1/accounting-entries:search',
            {
              company_id: input.companyId,
              before: input.before,
              after: input.after,
              limit: input.limit,
              sorting_keys: keys.length > 0 ? keys : undefined,
              sorting_order: orders.length > 0 ? orders : undefined,
            },
            given({
              performedAtStart: input.performedAtStart,
              performedAtEnd: input.performedAtEnd,
              bookkeepingDateStart: input.bookkeepingDateStart,
              bookkeepingDateEnd: input.bookkeepingDateEnd,
              settledAtStart: input.settledAtStart,
              settledAtEnd: input.settledAtEnd,
              settled: input.settled,
              employeeIds: input.employeeIds,
              accountIds: input.accountIds,
              teamIds: input.teamIds,
              tagRowIds: input.tagIds,
              tagGroupIdsUnset: input.tagGroupIdsUnset,
              taxCodeIds: input.taxCodeIds,
              transactionValueCurrencies: input.transactionValueCurrencies,
              families: input.families,
              subFamilies: input.subFamilies,
              status: input.status,
              reviewStatus: input.reviewStatus,
              exportStatus: input.exportStatus,
              hasAccount: input.hasAccount,
              hasNote: input.hasNote,
              hasBookkeepingDate: input.hasBookkeepingDate,
              includeDeleted: input.includeDeleted,
            }),
          ),
        ),
      );
      if (!Array.isArray(answer.data)) throw new Error('Pleo did not answer with a list of accounting entries.');
      const rows = answer.data.map(record);
      const namesOf = input.withNames === true ? await namesOfEntries(client, input.companyId, rows) : null;
      const entries = rows.map(row => (namesOf ? { ...compactEntry(row), names: namesOf(row) } : compactEntry(row)));
      const info = record(answer.pagination);
      const hasNextPage = info.hasNextPage === true;
      const nextCursor = hasNextPage ? text(info.endCursor) : null;
      return structured(
        `${plural(entries.length, 'accounting entry', 'accounting entries')}.${hasNextPage ? ' More on the next page (give nextCursor as after).' : ''}`,
        { entries, hasNextPage, nextCursor },
      );
    },
  );

  tool(
    'pleo_expense_summary',
    'Summarise Pleo Spend',
    'Spend of one company in a period, grouped by one or two of account, team, tag (with tagGroupId), merchant, family or month, with names, totals and counts. Has no line per employee (expense_summary_by_employee has). Every page of the period is read; complete says whether all were. Amounts in minor units of the company currency; cancelled, rejected and deleted entries are left out unless asked for by status. Requires accounting-entries:read, and accounts:read, team:read or tag-groups:read for the names.',
    { ...summaryFilters, groupBy: z.array(z.enum(PUBLIC_DIMENSIONS)).min(1).max(2) },
    summaryOutput,
    input => summarise(client, input, input.groupBy),
  );

  tool(
    'pleo_expense_summary_by_employee',
    'Summarise Pleo Spend By Employee',
    "Spend of one company in a period per employee, with each employee's name and total, optionally split further by account, team, tag, merchant, family or month (thenBy), for example mileage and per diems per employee. Shows what each person spent. Same filters and answer as expense_summary. Requires accounting-entries:read and employees:read.",
    { ...summaryFilters, thenBy: z.enum(PUBLIC_DIMENSIONS).optional() },
    summaryOutput,
    input => summarise(client, input, input.thenBy ? ['employee', input.thenBy] : ['employee']),
  );

  tool(
    'pleo_expenses_missing_receipts',
    'List Pleo Expenses Missing Receipts',
    'Expenses without a receipt, per employee with name and email, oldest first: who to remind and how old their missing receipts are. Card purchases and out-of-pocket expenses by default; cancelled, rejected and deleted entries are left out. The period is by purchase date and defaults to the last 90 days. Requires accounting-entries:read and employees:read.',
    {
      companyId: uuid,
      from: dateOrTime.optional().describe('Default: 90 days ago'),
      to: dateOrTime.optional().describe('Default: today'),
      families: z.array(z.enum(FAMILIES)).min(1).max(FAMILIES.length).optional().describe('Default: CARD_PURCHASE and OUT_OF_POCKET'),
      teamIds: uuids,
      olderThanDays: z.number().int().min(0).max(3650).optional().describe('Only expenses at least this many days old'),
    },
    missingOutput,
    async input => {
      const nowMs = Date.now();
      const span = period(
        input.from ?? new Date(nowMs - 90 * DAY_MS).toISOString().slice(0, 10),
        input.to ?? new Date(nowMs).toISOString().slice(0, 10),
        'performedAt',
      );
      const { rows, complete } = await readEntries(client, input.companyId, {
        ...periodFilter(span),
        families: input.families ?? [...RECEIPT_FAMILIES],
        teamIds: input.teamIds,
        status: COUNTED_STATUSES,
      });
      const missing = rows.filter(
        row =>
          !LEFT_OUT.has(String(row.status)) &&
          receiptCount(row) === 0 &&
          ageDays(text(row.performedAt), nowMs) >= (input.olderThanDays ?? 0),
      );
      const currencies = new CurrencyTotals();
      for (const row of missing) {
        const amount = billOf(row);
        if (amount) currencies.add(amount);
      }
      const currency = currencies.primary();
      const byId = new Map<string | null, Row[]>();
      for (const row of missing) {
        const key = idOf(row.employeeId);
        byId.set(key, [...(byId.get(key) ?? []), row]);
      }
      const people = byId.size > 0 && [...byId.keys()].some(k => k !== null) ? await employeeNames(client, input.companyId) : new Map();
      const byEmployee = [...byId.entries()]
        .map(([employeeId, list]) => {
          const items = list.map(row => listed(row, nowMs)).sort(oldestFirst);
          const person = employeeId === null ? undefined : people.get(employeeId);
          return {
            employeeId,
            name: employeeId === null ? 'No employee' : person?.name ?? 'Unknown employee',
            email: person?.email ?? null,
            count: items.length,
            total: items.filter(i => i.currency === currency).reduce((sum, i) => sum + i.amount, 0),
            oldestDays: items.reduce((max, i) => Math.max(max, i.ageDays), 0),
            entries: items.slice(0, MAX_LISTED),
            moreEntries: Math.max(0, items.length - MAX_LISTED),
          };
        })
        .sort((a, b) => b.oldestDays - a.oldestDays || b.count - a.count);
      const total = missing.reduce((sum, row) => {
        const amount = billOf(row);
        return amount && amount.currency === currency ? sum + amount.minors : sum;
      }, 0);
      const data = {
        period: periodOut(span),
        count: missing.length,
        total,
        currency,
        byEmployee,
        otherCurrencies: currencies.others(currency),
        complete,
      };
      const summary =
        missing.length === 0
          ? `No expenses without a receipt ${periodText(span)}.`
          : `${plural(missing.length, 'expense', 'expenses')} without a receipt ${periodText(span)}, ${currency ? humanAmount(total, currency) : ''}, from ${plural(byEmployee.length, 'employee', 'employees')}; the oldest is ${plural(byEmployee[0]?.oldestDays ?? 0, 'day', 'days')} old.`;
      return structured(summary + (complete ? '' : ' Not complete: the period has more entries than this tool reads.'), data);
    },
  );

  tool(
    'pleo_month_end_status',
    'Check Pleo Month-End Status',
    'What stands between a period and the export to the accounting system: entries not exported, without an account, without a receipt, without a tag in required tag groups, waiting for review, rejected in review, and failed in an export job. Each check has a count, a total, up to ten example expenses (entry id, purchase time, merchant and amount: single expenses, so a tool for the bookkeeper), and the search_accounting_entries filter that lists them all where Pleo has one. Two states: readyForExport is true when every entry not yet exported can be exported (nothing missing, review done), with exportable saying how many can go now and onTheWay how many are already in an export job; exported is true when everything in the period is exported. Both need everything read. The period is by bookkeeping date (entries without one by purchase date) or by purchase date. Requires accounting-entries:read and export-jobs:read.',
    {
      companyId: uuid,
      from: dateOrTime,
      to: dateOrTime,
      dateField: z.enum(['bookkeepingDate', 'performedAt']).default('bookkeepingDate'),
      requiredTagGroupIds: z.array(uuid).max(20).optional().describe('Tag groups every expense should have a tag in'),
    },
    monthEndOutput,
    async input => {
      const span = period(input.from, input.to, input.dateField);
      const first = await readEntries(client, input.companyId, periodFilter(span));
      let rows = first.rows;
      let complete = first.complete;
      if (span.dateField === 'bookkeepingDate') {
        // Entries with no bookkeeping date yet are found by their purchase date.
        const unbooked = await readEntries(client, input.companyId, {
          hasBookkeepingDate: false,
          performedAtStart: span.from,
          performedAtEnd: span.to,
        });
        const ids = new Set(rows.map(row => row.id));
        rows = [...rows, ...unbooked.rows.filter(row => !ids.has(row.id))];
        complete = complete && unbooked.complete;
      }
      rows = rows.filter(row => !LEFT_OUT.has(String(row.status)));

      // Failed export items: from failed or partly failed jobs created in or after the period.
      const jobs = await readPages(
        after =>
          client.get('/v3/export-jobs', {
            company_id: input.companyId,
            statuses: ['failed', 'completed_with_errors'],
            limit: PAGE,
            after,
            sorting_keys: 'createdAt',
            sorting_order: 'DESC',
          }),
        MAX_EXPORT_PAGES,
        'export jobs',
        // Newest first: once a page reaches jobs created before the period, the older ones cannot matter.
        job => Date.parse(String(job.createdAt)) < span.start,
      );
      complete = complete && jobs.complete;
      const recent = jobs.rows.filter(job => {
        const created = Date.parse(String(job.createdAt));
        return UUID.test(String(job.id)) && (!Number.isFinite(created) || created >= span.start);
      });
      if (recent.length > MAX_EXPORT_JOBS) complete = false;
      const failed = new Set<string>();
      for (const job of recent.slice(0, MAX_EXPORT_JOBS)) {
        const items = await readPages(
          after => client.get(`/v3/export-jobs/${pathParam(String(job.id))}/items`, { status: 'failed', limit: PAGE, after }),
          MAX_EXPORT_PAGES,
          'export job items',
        );
        complete = complete && items.complete;
        for (const item of items.rows) {
          const id = text(item.accountingEntryId);
          if (id) failed.add(id);
        }
      }

      const required: string[] = input.requiredTagGroupIds ?? [];
      const hasTagIn = (row: Row, group: string) =>
        [row, ...(Array.isArray(row.splitItems) ? row.splitItems.map(record) : [])].some(item =>
          tagsOf(item).some(tag => tag.tagGroupId === group && tag.tagId !== null),
        );
      const waiting = REVIEW_STATUSES.filter(status => status.startsWith('WAITING_FOR_'));
      const notExported = EXPORT_STATUSES.filter(status => status !== 'EXPORTED');
      const tests: Record<Check, { applies: boolean; matches: (row: Row) => boolean; filter: Row | null }> = {
        not_exported: { applies: true, matches: row => row.exportStatus !== 'EXPORTED', filter: { exportStatus: notExported } },
        missing_account: {
          applies: true,
          matches: row => {
            if (!EXPENSE_FAMILIES.has(String(row.family))) return false;
            const splits = Array.isArray(row.splitItems) ? row.splitItems.map(record) : [];
            return splits.length > 0 ? splits.some(item => idOf(item.accountId) === null) : idOf(row.accountId) === null;
          },
          filter: null,
        },
        missing_receipt: {
          applies: true,
          matches: row => RECEIPT_FAMILIES.has(String(row.family)) && receiptCount(row) === 0,
          filter: null,
        },
        missing_tag: {
          applies: required.length > 0,
          matches: row => EXPENSE_FAMILIES.has(String(row.family)) && required.some(group => !hasTagIn(row, group)),
          filter: required.length > 0 ? { tagGroupIdsUnset: required } : null,
        },
        waiting_for_review: {
          applies: true,
          matches: row => waiting.some(status => status === row.reviewStatus),
          filter: { reviewStatus: waiting },
        },
        rejected: { applies: true, matches: row => row.reviewStatus === 'NOT_OK', filter: { reviewStatus: ['NOT_OK'] } },
        export_failed: {
          applies: true,
          matches: row => failed.has(String(row.id)) && row.exportStatus !== 'EXPORTED',
          filter: null,
        },
      };

      const currencies = new CurrencyTotals();
      for (const row of rows) {
        const amount = billOf(row);
        if (amount) currencies.add(amount);
      }
      const currency = currencies.primary();
      const checks = CHECKS.map(check => {
        const test = tests[check];
        const found = test.applies ? rows.filter(test.matches) : [];
        const examples = found
          .map(row => {
            const amount = billOf(row);
            return {
              accountingEntryId: text(row.id) ?? '',
              performedAt: text(row.performedAt) ?? '',
              merchant: text(record(row.merchant).name),
              amount: amount?.minors ?? 0,
              currency: amount?.currency ?? '',
            };
          })
          .sort(oldestFirst)
          .slice(0, MAX_EXAMPLES);
        const total = found.reduce((sum, row) => {
          const amount = billOf(row);
          return amount && amount.currency === currency ? sum + amount.minors : sum;
        }, 0);
        return {
          check,
          checked: test.applies,
          count: found.length,
          total,
          currency,
          examples,
          searchFilter: test.filter,
        };
      });
      const inCurrency = (list: Row[]) => ({
        count: list.length,
        total: list.reduce((sum, row) => {
          const amount = billOf(row);
          return amount && amount.currency === currency ? sum + amount.minors : sum;
        }, 0),
      });
      const notYetExported = rows.filter(tests.not_exported.matches);
      const onTheWayRows = notYetExported.filter(row => ON_THE_WAY.has(String(row.exportStatus)));
      const waitingForExport = notYetExported.filter(row => !ON_THE_WAY.has(String(row.exportStatus)));
      const free = waitingForExport.filter(row => !BLOCKERS.some(check => tests[check].applies && tests[check].matches(row)));
      const exportable = inCurrency(free);
      const onTheWay = inCurrency(onTheWayRows);
      // A period with no entries is neither ready nor exported: perhaps a wrong company or wrong dates.
      const empty = complete && rows.length === 0;
      const exported = empty ? null : complete && notYetExported.length === 0;
      const readyForExport = empty ? null : complete && free.length === waitingForExport.length;
      const open = checks
        .filter(check => check.check !== 'not_exported' && check.count > 0)
        .map(check => `${check.count} ${check.check.replace(/_/g, ' ')}`);
      const exportableText = currency ? `, ${humanAmount(exportable.total, currency)}` : '';
      const onTheWayText =
        onTheWay.count > 0 ? ` ${plural(onTheWay.count, 'more is', 'more are')} already on their way in an export job.` : '';
      const summary = empty
        ? `No entries in ${periodText(span)}: nothing to export. Check the company and the dates if you expected some.`
        : exported
        ? `Everything in ${periodText(span)} is exported (${plural(rows.length, 'entry', 'entries')} read).` +
          (open.length > 0 ? ` Still open: ${open.join(', ')}.` : '')
        : readyForExport && waitingForExport.length === 0
          ? `Nothing left to export ${periodText(span)}: ${plural(onTheWay.count, 'entry is', 'entries are')} on their way in an export job.` +
            (open.length > 0 ? ` Already exported, still open: ${open.join(', ')}.` : '')
        : readyForExport
          ? `Ready for export: ${free.length === 1 ? 'the 1 entry' : `the ${free.length} entries`} in ${periodText(span)} not yet exported${exportableText}${exportableText ? ',' : ''} ${free.length === 1 ? 'has' : 'have'} nothing in the way.` +
            onTheWayText +
            (open.length > 0 ? ` Already exported, still open: ${open.join(', ')}.` : '')
          : `Not ready for export ${periodText(span)}: ${free.length} of ${plural(waitingForExport.length, 'entry', 'entries')} not yet exported can be exported${exportableText}` +
            (open.length > 0 ? `; in the way: ${open.join(', ')}.` : '.') +
            onTheWayText +
            (complete ? '' : ' Not complete: Pleo had more than this tool reads.');
      return structured(summary, {
        period: periodOut(span),
        readyForExport,
        exported,
        exportable,
        onTheWay,
        currency,
        checks,
        entries: rows.length,
        complete,
      });
    },
  );
}
