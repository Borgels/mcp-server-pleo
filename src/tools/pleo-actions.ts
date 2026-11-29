import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import { DESTRUCTIVE_TOOL_ANNOTATIONS, READ_TOOL_ANNOTATIONS, UPDATE_TOOL_ANNOTATIONS } from '../pleo/capabilities.js';
import { paginationQuery, type PleoClient } from '../pleo/client.js';
import { pathParam } from '../pleo/requests.js';
import { jsonToolResult, runAuditedTool } from './pleo.js';

/*
 * The rest of Pleo's current external API as named tools: accounting entries and their receipts, tags, tax codes,
 * bookkeeping categories, teams and the company balance to read, and changes to vendors, tags, teams, receipts on
 * card purchases, export jobs, the chart of accounts, tax codes, bookkeeping categories and employees.
 *
 * None of Pleo's external endpoints moves money: there is no card, payment or reimbursement endpoint, and a vendor
 * holds no bank details. Every change answers with what actually happened in Pleo: the record Pleo returned, or, for
 * an answer without a body, what was done to which id. A deletion of something that can carry bookkeeping history
 * (a tag, a tag group, an account) first asks Pleo whether any expense uses it, and refuses when one does.
 *
 * Writes run only when the instance enables them (PLEO_ENABLE_WRITES, or the host's policy in the gateway); see
 * WRITE_TOOLS in src/pleo/policy.ts.
 */

const uuidSchema = z.string().trim().uuid();
const cursorSchema = z.string().trim().min(1).optional();
const shortText = z.string().trim().min(1).max(255);
const pagination = {
  before: cursorSchema,
  after: cursorSchema,
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  sortingKeys: z.array(z.string().trim().min(1)).max(10).optional(),
  sortingOrder: z
    .array(z.enum(['ASC', 'ASC_NULLS_FIRST', 'ASC_NULLS_LAST', 'DESC', 'DESC_NULLS_FIRST', 'DESC_NULLS_LAST']))
    .max(10)
    .optional(),
};
const metadataSchema = z.record(z.string(), z.string().max(1000)).optional();
const countrySchema = z.string().trim().regex(/^[A-Z]{2}$/, 'a two-letter country code such as DK');
const currencySchema = z.string().trim().regex(/^[A-Z]{3}$/, 'a three-letter currency code such as DKK');
/** A receipt file as base64: at most about 10 MB each. */
const receiptSchema = z.string().trim().min(16).max(14_000_000).regex(/^[A-Za-z0-9+/=\s]+$/, 'base64 text');

/** The `data` of a Pleo answer `{ data: ... }`, or the answer itself. */
function dataOf(answer: unknown): Record<string, unknown> {
  if (answer && typeof answer === 'object' && 'data' in answer) {
    const data = (answer as { data: unknown }).data;
    if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  }
  return answer && typeof answer === 'object' && !Array.isArray(answer) ? (answer as Record<string, unknown>) : {};
}

/** Only the fields that were given: Pleo's update bodies treat a missing field and a null differently. */
function given(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** What a change did, in the same shape for every tool: the action, the ids, and Pleo's record when it sent one. */
function done(action: string, ids: Record<string, unknown>, record?: unknown) {
  return jsonToolResult({ done: action, ...ids, ...(record === undefined || record === null ? {} : { pleo: record }) });
}

/** Thrown when Pleo says something is in use; the gateway answers with this text. */
class InUseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InUseError';
  }
}

export function registerPleoActions(server: McpServer, client: PleoClient): void {
  const read = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodRawShape,
    call: (input: Record<string, any>) => Promise<unknown>,
  ) =>
    server.registerTool(name, { title, description, inputSchema, annotations: READ_TOOL_ANNOTATIONS }, async (input: Record<string, unknown>) =>
      runAuditedTool(name, input, async () => jsonToolResult(await call(input))),
    );
  const change = (
    name: string,
    title: string,
    description: string,
    inputSchema: z.ZodRawShape,
    call: (input: Record<string, any>) => Promise<ReturnType<typeof jsonToolResult>>,
    destructive = false,
  ) =>
    server.registerTool(
      name,
      { title, description, inputSchema, annotations: destructive ? DESTRUCTIVE_TOOL_ANNOTATIONS : UPDATE_TOOL_ANNOTATIONS },
      async (input: Record<string, unknown>) => runAuditedTool(name, input, async () => call(input)),
    );

  /**
   * Refuses with `inUse` when one company has any accounting entry matching `filter`, deleted ones and every family
   * included (no family filter is sent), and with our own text when Pleo does not answer with a list.
   */
  const noEntries = async (companyId: string, filter: Record<string, unknown>, inUse: string): Promise<void> => {
    const answer = await client.post('/v1/accounting-entries:search', { company_id: companyId, limit: 1 }, { ...filter, includeDeleted: true });
    if (wholeList(answer, 'which accounting entries there are').length > 0) throw new InUseError(inUse);
  };

  // ---- Reads -------------------------------------------------------------------------------------------------

  read(
    'pleo_get_company_balance',
    'Get Pleo Company Balance',
    'The current balance of every Pleo account (wallet) of one company.',
    { companyId: uuidSchema },
    input => client.get(`/v1/companies/${pathParam(input.companyId)}/balance`),
  );

  read(
    'pleo_search_accounting_entries',
    'Search Pleo Accounting Entries',
    'Search expenses and other accounting entries of one company by date, employee, account, family, export status, review status, and whether an account, note or bookkeeping date is set. Requires accounting-entries:read.',
    {
      companyId: uuidSchema,
      performedAtStart: z.string().trim().datetime({ offset: true }).optional(),
      performedAtEnd: z.string().trim().datetime({ offset: true }).optional(),
      bookkeepingDateStart: z.string().trim().datetime({ offset: true }).optional(),
      bookkeepingDateEnd: z.string().trim().datetime({ offset: true }).optional(),
      employeeIds: z.array(uuidSchema).max(100).optional(),
      accountIds: z.array(uuidSchema).max(100).optional(),
      families: z
        .array(
          z.enum([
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
          ]),
        )
        .max(13)
        .optional(),
      exportStatus: z.array(z.enum(['CREATED', 'EXPORTED', 'EXPORTING', 'NOT_CREATED', 'NOT_EXPORTED', 'QUEUED'])).max(6).optional(),
      reviewStatus: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
      hasAccount: z.boolean().optional(),
      hasNote: z.boolean().optional(),
      hasBookkeepingDate: z.boolean().optional(),
      includeDeleted: z.boolean().default(false),
      before: cursorSchema,
      after: cursorSchema,
      limit: z.number().int().min(1).max(500).default(50),
    },
    input =>
      client.post(
        '/v1/accounting-entries:search',
        { company_id: input.companyId, before: input.before, after: input.after, limit: input.limit },
        given({
          performedAtStart: input.performedAtStart,
          performedAtEnd: input.performedAtEnd,
          bookkeepingDateStart: input.bookkeepingDateStart,
          bookkeepingDateEnd: input.bookkeepingDateEnd,
          employeeIds: input.employeeIds,
          accountIds: input.accountIds,
          families: input.families,
          exportStatus: input.exportStatus,
          reviewStatus: input.reviewStatus,
          hasAccount: input.hasAccount,
          hasNote: input.hasNote,
          hasBookkeepingDate: input.hasBookkeepingDate,
          includeDeleted: input.includeDeleted,
        }),
      ),
  );

  read(
    'pleo_get_accounting_entry',
    'Get Pleo Accounting Entry',
    'One expense or other accounting entry by id: amount, VAT, account, tags, note, receipts and status. Requires accounting-entries:read.',
    { accountingEntryId: uuidSchema },
    input => client.get(`/v1/accounting-entries/${pathParam(input.accountingEntryId)}`),
  );

  read(
    'pleo_search_receipts',
    'Search Pleo Receipts',
    'Search the receipts of accounting entries of one company, by entry or employee. Requires accounting-entries:read.',
    {
      companyId: uuidSchema,
      accountingEntryIds: z.array(uuidSchema).max(100).optional(),
      employeeIds: z.array(uuidSchema).max(100).optional(),
      includeDeleted: z.boolean().default(false),
      before: cursorSchema,
      after: cursorSchema,
      limit: z.number().int().min(1).max(500).default(50),
    },
    input =>
      client.post(
        '/v1/accounting-entries/receipts:search',
        { company_id: input.companyId, before: input.before, after: input.after, limit: input.limit },
        given({ accountingEntryIds: input.accountingEntryIds, employeeIds: input.employeeIds, includeDeleted: input.includeDeleted }),
      ),
  );

  read(
    'pleo_get_receipt',
    'Get Pleo Receipt',
    'One receipt of an accounting entry, with a link to the file that works for a short time. Requires accounting-entries:read.',
    {
      accountingEntryId: uuidSchema,
      receiptId: uuidSchema,
      fileType: z.enum(['EMBED', 'ORIGINAL', 'THUMBNAIL', 'PREVIEW']).optional(),
    },
    input =>
      client.get(`/v1/accounting-entries/${pathParam(input.accountingEntryId)}/receipts/${pathParam(input.receiptId)}`, {
        file_type: input.fileType,
      }),
  );

  read(
    'pleo_list_tag_groups',
    'List Pleo Tag Groups',
    'The tag groups (cost centres, projects and other dimensions) of one company. Requires tag-groups:read.',
    { companyId: uuidSchema, includeArchived: z.boolean().default(false) },
    input =>
      client.get('/v0/tag-groups', { company_id: input.companyId, include_archived: input.includeArchived, include_tags_count: true }),
  );

  read(
    'pleo_search_tags',
    'Search Pleo Tags',
    'Search the tags of one company by text, tag group or id. Requires tag-groups:read.',
    {
      companyId: uuidSchema,
      textSearch: z.string().trim().min(1).max(200).optional(),
      tagGroupIds: z.array(uuidSchema).max(100).optional(),
      tagIds: z.array(uuidSchema).max(100).optional(),
      includeArchived: z.boolean().default(false),
      ...pagination,
    },
    input =>
      client.post(
        '/v0/tags:search',
        { company_id: input.companyId, ...paginationQuery(input) },
        given({ textSearch: input.textSearch, tagGroupIds: input.tagGroupIds, tagIds: input.tagIds, includeArchived: input.includeArchived }),
      ),
  );

  read(
    'pleo_get_tag_group_usage',
    'Get Pleo Tag Group Usage',
    'How many expenses use each tag in one tag group. Requires tag-groups:read.',
    { groupId: uuidSchema },
    input => client.get(`/v0/tag-groups/${pathParam(input.groupId)}/usage`),
  );

  read(
    'pleo_search_tax_codes',
    'Search Pleo Tax Codes',
    'The VAT codes of one company, by code, type or archived state. Requires tax-codes:read.',
    {
      companyId: uuidSchema,
      code: z.string().trim().min(1).max(100).optional(),
      type: z.enum(['inclusive', 'exclusive', 'reverse']).optional(),
      archived: z.boolean().optional(),
      ...pagination,
    },
    input =>
      client.post(
        '/v0/tax-codes:search',
        { company_id: input.companyId, ...paginationQuery(input) },
        given({ code: input.code, type: input.type, archived: input.archived }),
      ),
  );

  read(
    'pleo_list_bookkeeping_categories',
    'List Pleo Bookkeeping Categories',
    'The bookkeeping categories of one company, grouped, with the account and VAT code each one books to. Requires categories:read.',
    { companyId: uuidSchema, includeArchived: z.boolean().default(false) },
    input =>
      client.get('/v1/bookkeeping-category-aggregations', {
        company_id: input.companyId,
        archived: input.includeArchived ? undefined : false,
        include_archived_categories: input.includeArchived,
      }),
  );

  read(
    'pleo_search_teams',
    'Search Pleo Teams',
    'The teams of one company, by name or member. Requires team:read.',
    {
      companyId: uuidSchema,
      query: z.string().trim().min(1).max(200).optional(),
      employeeIds: z.array(uuidSchema).max(100).optional(),
      ...pagination,
    },
    input =>
      client.get('/v1/teams', {
        companyId: input.companyId,
        query: input.query,
        employeeId: input.employeeIds,
        ...paginationQuery(input),
      }),
  );

  read(
    'pleo_get_team',
    'Get Pleo Team',
    'One team with its members. Requires team:read.',
    { teamId: uuidSchema },
    input => client.get(`/v1/teams/${pathParam(input.teamId)}`),
  );

  read(
    'pleo_get_export_job_item',
    'Get Pleo Export Job Item',
    'Whether and how one accounting entry was exported to the accounting system. Requires export-jobs:read.',
    { companyId: uuidSchema, accountingEntryId: uuidSchema },
    input => client.get('/v3/export-job-items', { company_id: input.companyId, accounting_entry_id: input.accountingEntryId }),
  );

  // ---- Vendors -----------------------------------------------------------------------------------------------

  const vendorFields = {
    code: shortText.optional(),
    country: countrySchema.optional(),
    externalId: shortText.optional(),
    registrationNumber: shortText.optional(),
    taxRegistrationNumber: shortText.optional(),
  };

  change(
    'pleo_create_vendor',
    'Create Pleo Vendor',
    'Create a vendor for a company: name, default currency, and optionally code, country, external id, registration and VAT number. A vendor in Pleo holds no bank details. Requires vendors:write.',
    { companyId: uuidSchema, name: shortText, defaultCurrency: currencySchema, ...vendorFields },
    async input => {
      const record = dataOf(
        await client.post('/v1/vendors', undefined, given({
          companyId: input.companyId,
          name: input.name,
          defaultCurrency: input.defaultCurrency,
          code: input.code,
          country: input.country,
          externalId: input.externalId,
          registrationNumber: input.registrationNumber,
          taxRegistrationNumber: input.taxRegistrationNumber,
        })),
      );
      return done('vendor created', { vendorId: record.id }, record);
    },
  );

  change(
    'pleo_update_vendor',
    'Update Pleo Vendor',
    'Change a vendor: name, default currency, code, country, external id, registration or VAT number. Fields left out keep their value (the vendor is read first). Requires vendors:read and vendors:write.',
    { vendorId: uuidSchema, name: shortText.optional(), defaultCurrency: currencySchema.optional(), ...vendorFields },
    async input => {
      const current = dataOf(await client.get(`/v1/vendors/${pathParam(input.vendorId)}`));
      const record = dataOf(
        await client.put(`/v1/vendors/${pathParam(input.vendorId)}`, undefined, given({
          companyId: current.companyId,
          state: current.state,
          name: input.name ?? current.name,
          defaultCurrency: input.defaultCurrency ?? current.defaultCurrency,
          code: input.code ?? current.code,
          country: input.country ?? current.country,
          externalId: input.externalId ?? current.externalId,
          registrationNumber: input.registrationNumber ?? current.registrationNumber,
          taxRegistrationNumber: input.taxRegistrationNumber ?? current.taxRegistrationNumber,
        })),
      );
      return done('vendor updated', { vendorId: input.vendorId }, record);
    },
  );

  change(
    'pleo_archive_vendor',
    'Archive Pleo Vendor',
    'Archive a vendor so it is no longer offered on new expenses. Its expenses and history stay. Requires vendors:write.',
    { vendorId: uuidSchema },
    async input => {
      await client.post(`/v1/vendors/${pathParam(input.vendorId)}:archive`);
      return done('vendor archived', { vendorId: input.vendorId });
    },
  );

  change(
    'pleo_activate_vendor',
    'Activate Pleo Vendor',
    'Make a draft or archived vendor active again. Requires vendors:write.',
    { vendorId: uuidSchema },
    async input => {
      await client.post(`/v1/vendors/${pathParam(input.vendorId)}:activate`);
      return done('vendor activated', { vendorId: input.vendorId });
    },
  );

  // ---- Tags and tag groups -----------------------------------------------------------------------------------

  change(
    'pleo_create_tag_group',
    'Create Pleo Tag Group',
    'Create a tag group (for example cost centres or projects) for a company. Requires tag-groups:write.',
    { companyId: uuidSchema, name: shortText, code: shortText, metadata: metadataSchema },
    async input => {
      const record = dataOf(
        await client.post('/v0/tag-groups', { company_id: input.companyId }, {
          name: input.name,
          code: input.code,
          archived: false,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }),
      );
      return done('tag group created', { groupId: record.id }, record);
    },
  );

  change(
    'pleo_update_tag_group',
    'Update Pleo Tag Group',
    'Rename a tag group, change its code or metadata, or archive or unarchive it. Fields left out keep their value. Requires tag-groups:read and tag-groups:write.',
    { groupId: uuidSchema, name: shortText.optional(), code: shortText.optional(), archived: z.boolean().optional(), metadata: metadataSchema },
    async input => {
      const current = dataOf(await client.get(`/v0/tag-groups/${pathParam(input.groupId)}`));
      const record = dataOf(
        await client.put(`/v0/tag-groups/${pathParam(input.groupId)}`, undefined, {
          name: input.name ?? current.name,
          code: input.code ?? current.code,
          archived: input.archived ?? current.archived ?? false,
          metadata: input.metadata ?? current.metadata ?? {},
        }),
      );
      return done('tag group updated', { groupId: input.groupId }, record);
    },
  );

  change(
    'pleo_delete_tag_group',
    'Delete Pleo Tag Group',
    'Delete a tag group that no expense uses. The group and every one of its tags, archived ones included, are read first, and each tag must be on Pleo\'s usage list with no expense; otherwise nothing is deleted (archive it with update_tag_group instead). Requires tag-groups:read and tag-groups:write.',
    { groupId: uuidSchema },
    async input => {
      const group = dataOf(await client.get(`/v0/tag-groups/${pathParam(input.groupId)}`));
      const companyId = idField(group, 'companyId', 'the company of the tag group');
      const answer = await client.post(
        '/v0/tags:search',
        { company_id: companyId, limit: SEARCH_PAGE },
        { tagGroupIds: [input.groupId], includeArchived: true },
      );
      const tags = wholeList(answer, 'the tags of the group');
      const counts = usages(await client.get(`/v0/tag-groups/${pathParam(input.groupId)}/usage`));
      let used = 0;
      for (const tag of tags) {
        const id = typeof tag.id === 'string' ? tag.id : undefined;
        const count = id === undefined ? undefined : counts.get(id);
        if (count === undefined) throw new Error('Not deleted: Pleo did not say how many expenses use every tag in the group, so its use could not be checked.');
        used += count;
      }
      if (used > 0) {
        throw new InUseError(
          `Not deleted: tags in this group are on ${used} expense(s) in Pleo. Archive the group instead (update_tag_group with archived true).`,
        );
      }
      await client.request({ method: 'DELETE', path: `/v0/tag-groups/${pathParam(input.groupId)}` });
      return done('tag group deleted', { groupId: input.groupId, before: { name: group.name, code: group.code, tags: tags.length } });
    },
    true,
  );

  change(
    'pleo_create_tag',
    'Create Pleo Tag',
    'Add a tag (for example a project or cost centre) to a tag group. Requires tag-groups:write.',
    { groupId: uuidSchema, code: shortText, name: shortText.optional() },
    async input => {
      const record = dataOf(
        await client.post(`/v0/tag-groups/${pathParam(input.groupId)}/tags`, undefined, given({ code: input.code, name: input.name, archived: false })),
      );
      return done('tag created', { tagId: record.id, groupId: input.groupId }, record);
    },
  );

  change(
    'pleo_update_tag',
    'Update Pleo Tag',
    'Rename a tag or change its code. Fields left out keep their value. Requires tag-groups:read and tag-groups:write.',
    { tagId: uuidSchema, code: shortText.optional(), name: shortText.optional() },
    async input => {
      const current = dataOf(await client.get(`/v0/tags/${pathParam(input.tagId)}`));
      const record = dataOf(
        await client.put(`/v0/tags/${pathParam(input.tagId)}`, undefined, given({
          code: input.code ?? current.code,
          name: input.name ?? current.name,
          archived: current.archived ?? false,
        })),
      );
      return done('tag updated', { tagId: input.tagId }, record);
    },
  );

  change(
    'pleo_archive_tags',
    'Archive Or Unarchive Pleo Tags',
    'Archive tags so they are no longer offered on new expenses, or unarchive them (archived false). Expenses keep their tags. Requires tag-groups:write.',
    { companyId: uuidSchema, tagIds: z.array(uuidSchema).min(1).max(100), archived: z.boolean().default(true) },
    async input => {
      await client.post('/v0/tags/archive', undefined, { companyId: input.companyId, tagIds: input.tagIds, archived: input.archived });
      return done(input.archived ? 'tags archived' : 'tags unarchived', { tagIds: input.tagIds });
    },
  );

  change(
    'pleo_delete_tag',
    'Delete Pleo Tag',
    'Delete a tag that no expense uses. Pleo is asked first; when the tag is on an expense, nothing is deleted (archive it with archive_tags instead). Requires tag-groups:read and tag-groups:write.',
    { tagId: uuidSchema },
    async input => {
      const tag = dataOf(await client.get(`/v0/tags/${pathParam(input.tagId)}`));
      const groupId = typeof tag.groupId === 'string' ? tag.groupId : undefined;
      if (!groupId) throw new Error('Not deleted: Pleo did not say which tag group the tag belongs to, so its use could not be checked.');
      const used = usages(await client.get(`/v0/tag-groups/${pathParam(groupId)}/usage`)).get(input.tagId);
      if (used === undefined) {
        throw new Error('Not deleted: Pleo did not say how many expenses use the tag, so its use could not be checked.');
      }
      if (used > 0) {
        throw new InUseError(`Not deleted: the tag is on ${used} expense(s) in Pleo. Archive it instead (archive_tags).`);
      }
      await client.request({ method: 'DELETE', path: `/v0/tags/${pathParam(input.tagId)}` });
      return done('tag deleted', { tagId: input.tagId, groupId, before: { code: tag.code, name: tag.name, archived: tag.archived } });
    },
    true,
  );

  // ---- Receipts and tags on card purchases ---------------------------------------------------------------------

  change(
    'pleo_attach_receipt',
    'Attach Receipt To Pleo Card Purchase',
    'Attach one or more receipt files (base64) and optionally tags to a card purchase, found by its amount in minor units, currency, the card\'s last four digits, the merchant name, and when it was made or settled. When Pleo finds no matching purchase, the receipt goes to the receipt inbox; the answer says which (receiptStatus). Requires accounting-entries:write.',
    {
      amount: z.number().int(),
      currency: currencySchema,
      cardLastFourDigits: z.string().trim().regex(/^\d{4}$/, 'four digits'),
      merchantName: shortText,
      performedAt: z.string().trim().datetime({ offset: true }).optional(),
      settledAt: z.string().trim().datetime({ offset: true }).optional(),
      email: z.string().trim().email().optional(),
      receipts: z.array(receiptSchema).min(1).max(5),
      tagIds: z.array(uuidSchema).max(20).optional(),
    },
    async input => {
      if (!input.performedAt && !input.settledAt) throw new Error('Give performedAt or settledAt, so Pleo can find the purchase.');
      const record = dataOf(
        await client.post(
          '/v2/accounting-entries:enrich',
          {
            amount: input.amount,
            currency: input.currency,
            card_last_four_digits: input.cardLastFourDigits,
            merchant_name: input.merchantName,
            performed_at: input.performedAt,
            settled_at: input.settledAt,
            email: input.email,
          },
          given({ receipts: input.receipts.map((r: string) => r.replace(/\s+/g, '')), tags: input.tagIds }),
        ),
      );
      const status = typeof record.receiptStatus === 'string' ? record.receiptStatus : 'UNKNOWN';
      const action =
        status === 'UPLOADED'
          ? 'receipt attached to the purchase'
          : status === 'ADDED_TO_RECEIPT_INBOX'
            ? 'no matching purchase: receipt put in the receipt inbox'
            : status === 'ACCEPTED'
              ? 'receipt accepted: Pleo matches it later'
              : 'receipt not processed';
      return done(action, { receiptStatus: status, accountingEntryId: record.accountingEntryId }, record);
    },
  );

  // ---- Teams -------------------------------------------------------------------------------------------------

  change(
    'pleo_create_team',
    'Create Pleo Team',
    'Create a team for a company. Team names are unique within the company. Requires team:write.',
    { companyId: uuidSchema, name: shortText, code: shortText.optional() },
    async input => {
      const record = dataOf(await client.post('/v1/teams', undefined, given({ companyId: input.companyId, name: input.name, code: input.code })));
      return done('team created', { teamId: record.id }, record);
    },
  );

  change(
    'pleo_update_team',
    'Update Pleo Team',
    'Rename a team or change its code (an empty code clears it). Requires team:write.',
    { teamId: uuidSchema, name: shortText.optional(), code: z.string().trim().max(255).optional() },
    async input => {
      const record = dataOf(
        await client.request({ method: 'PATCH', path: `/v1/teams/${pathParam(input.teamId)}`, body: given({ name: input.name, code: input.code }) }),
      );
      return done('team updated', { teamId: input.teamId }, record);
    },
  );

  change(
    'pleo_add_team_members',
    'Add Pleo Team Members',
    'Add employees to a team. An employee in another team is not moved; the answer lists who was added and who was not (for example because they are already in a team). Requires team:write.',
    { teamId: uuidSchema, employeeIds: z.array(uuidSchema).min(1).max(100) },
    async input => {
      const answer = await client.post(`/v1/teams/${pathParam(input.teamId)}/members`, undefined, { employeeIds: input.employeeIds });
      const rows = Array.isArray((answer as { data?: unknown })?.data) ? ((answer as { data: unknown[] }).data as Array<Record<string, unknown>>) : [];
      // Pleo's per-employee failure text is not passed on (src/errors.ts): who was not added is every employee asked
      // for that Pleo did not report as added.
      const added = rows.filter(r => r.success === true && typeof r.employeeId === 'string').map(r => r.employeeId as string);
      const notAdded = (input.employeeIds as string[]).filter(id => !added.includes(id));
      return jsonToolResult({ done: added.length > 0 ? 'team members added' : 'no team member added', teamId: input.teamId, added, notAdded });
    },
  );

  change(
    'pleo_remove_team_member',
    'Remove Pleo Team Member',
    'Remove an employee from a team. The answer says whether the employee was a member. Requires team:write.',
    { teamId: uuidSchema, employeeId: uuidSchema },
    async input => {
      const answer = await client.request({
        method: 'DELETE',
        path: `/v1/teams/${pathParam(input.teamId)}/members/${pathParam(input.employeeId)}`,
      });
      const removed = answer !== false;
      return done(removed ? 'team member removed' : 'not a member: nothing changed', { teamId: input.teamId, employeeId: input.employeeId, removed });
    },
  );

  change(
    'pleo_delete_team',
    'Delete Pleo Team',
    'Delete a team. Its members stay employees in Pleo. Requires team:delete.',
    { teamId: uuidSchema },
    async input => {
      await client.request({ method: 'DELETE', path: `/v1/teams/${pathParam(input.teamId)}` });
      return done('team deleted', { teamId: input.teamId });
    },
    true,
  );

  // ---- Export to the accounting system ------------------------------------------------------------------------

  change(
    'pleo_create_export_job',
    'Create Pleo Export Job',
    'Start an export of chosen accounting entries to the accounting system. Requires export-jobs:write.',
    {
      companyId: uuidSchema,
      accountingEntryIds: z.array(uuidSchema).min(1).max(500),
      targetSystem: z.string().trim().min(1).max(100).optional(),
      vendorBasedBookkeeping: z.boolean().optional(),
    },
    async input => {
      const record = dataOf(
        await client.post('/v3/export-jobs', undefined, given({
          companyId: input.companyId,
          accountingEntryIds: input.accountingEntryIds,
          targetSystem: input.targetSystem,
          isInteractive: false,
          ...(input.vendorBasedBookkeeping === undefined ? {} : { options: { vendorBasedBookkeeping: input.vendorBasedBookkeeping } }),
        })),
      );
      return done('export job created', { jobId: record.id }, record);
    },
  );

  change(
    'pleo_report_export_job',
    'Report Pleo Export Job Status',
    'Tell Pleo that an export job started, completed, completed with errors, or failed (with a reason type). Requires export-jobs:write.',
    {
      jobId: uuidSchema,
      event: z.enum(['started', 'failed', 'completed', 'completed_with_errors']),
      failureReasonType: z
        .enum([
          'invalid_configuration',
          'missing_configuration',
          'authentication_failure',
          'accounting_system_authentication_failure',
          'pleo_rate_limit',
          'accounting_system_rate_limit',
          'service_unreachable',
          'accounting_system_unreachable',
          'validation_failure',
          'authorization_failure',
          'integration_unusable',
          'job_expired',
          'service_timeout',
          'accounting_system_timeout',
          'canceled_by_user',
        ])
        .optional(),
      failureReason: z.string().trim().min(1).max(1000).optional(),
    },
    async input => {
      await client.post('/v3/export-job-events', undefined, given({
        jobId: input.jobId,
        event: input.event,
        failureReasonType: input.failureReasonType,
        failureReason: input.failureReason,
      }));
      return done(`export job reported as ${input.event}`, { jobId: input.jobId });
    },
  );

  change(
    'pleo_update_export_job_items',
    'Update Pleo Export Job Items',
    'Report, for up to 100 accounting entries in an export job, whether each was exported (with its id and link in the accounting system) or failed (with a reason). Requires export-jobs:write.',
    {
      jobId: uuidSchema,
      items: z
        .array(
          z.strictObject({
            accountingEntryId: uuidSchema,
            status: z.enum(['pending', 'in_progress', 'failed', 'successful', 'abandoned']),
            exportedAt: z.string().trim().datetime({ offset: true }).optional(),
            externalId: z.string().trim().min(1).max(255).optional(),
            externalUrl: z.string().trim().url().max(2000).optional(),
            failureReason: z.string().trim().min(1).max(1000).optional(),
            failureReasonType: z.string().trim().min(1).max(60).optional(),
          }),
        )
        .min(1)
        .max(100),
    },
    async input => {
      const answer = await client.put(`/v3/export-jobs/${pathParam(input.jobId)}/items`, undefined, input.items.map((i: Record<string, unknown>) => given(i)));
      return done('export job items updated', { jobId: input.jobId }, answer);
    },
  );

  // ---- Setup: chart of accounts, tax codes, bookkeeping categories, employees -----------------------------------

  change(
    'pleo_create_account',
    'Create Pleo Account',
    'Add an account to the chart of accounts in Pleo. Requires accounts:write.',
    {
      companyId: uuidSchema,
      externalId: shortText,
      name: shortText,
      code: z.string().trim().max(255).optional(),
      taxCodeExternalId: z.string().trim().min(1).max(255).optional(),
    },
    async input => {
      const record = dataOf(
        await client.post('/v1/chart-of-accounts', undefined, given({
          companyId: input.companyId,
          externalId: input.externalId,
          name: input.name,
          code: input.code,
          taxCodeExternalId: input.taxCodeExternalId,
          archived: false,
        })),
      );
      return done('account created', { accountId: record.id }, record);
    },
  );

  change(
    'pleo_update_account',
    'Update Pleo Account',
    'Rename an account in the chart of accounts, change its code or VAT code, or archive it. Fields left out keep their value. Requires accounts:read and accounts:write.',
    {
      accountId: uuidSchema,
      name: shortText.optional(),
      code: z.string().trim().max(255).optional(),
      taxCodeExternalId: z.string().trim().min(1).max(255).optional(),
      archived: z.boolean().optional(),
    },
    async input => {
      const current = dataOf(await client.get(`/v1/chart-of-accounts/${pathParam(input.accountId)}`));
      const record = dataOf(
        await client.put(`/v1/chart-of-accounts/${pathParam(input.accountId)}`, undefined, given({
          name: input.name ?? current.name,
          code: input.code ?? current.code,
          taxCodeExternalId: input.taxCodeExternalId ?? current.taxCodeExternalId,
          archived: input.archived ?? current.archived ?? false,
          metadata: current.metadata,
        })),
      );
      return done('account updated', { accountId: input.accountId }, record);
    },
  );

  change(
    'pleo_delete_account',
    'Delete Pleo Account',
    'Delete an account from the chart of accounts when no accounting entry uses it. The account is read first, and its own company is searched for entries on it, deleted ones included; when there is one, or Pleo does not say, nothing is deleted (archive it with update_account instead). Requires accounts:read, accounts:write and accounting-entries:read.',
    { accountId: uuidSchema },
    async input => {
      const account = dataOf(await client.get(`/v1/chart-of-accounts/${pathParam(input.accountId)}`));
      const companyId = idField(account, 'companyId', 'the company of the account');
      await noEntries(companyId, { accountIds: [input.accountId] }, 'Not deleted: accounting entries in Pleo use this account. Archive it instead (update_account with archived true).');
      await client.request({ method: 'DELETE', path: `/v1/chart-of-accounts/${pathParam(input.accountId)}` });
      return done('account deleted', { accountId: input.accountId, before: { code: account.code, name: account.name, archived: account.archived } });
    },
    true,
  );

  const taxCodeFields = {
    name: shortText,
    rate: z.number().min(0).max(100),
    type: z.enum(['inclusive', 'exclusive', 'reverse']),
    code: z.string().trim().max(255).optional(),
    ingoingTaxAccount: z.string().trim().min(1).max(255).optional(),
    outgoingTaxAccount: z.string().trim().min(1).max(255).optional(),
    archived: z.boolean().default(false),
  };

  change(
    'pleo_create_tax_code',
    'Create Pleo Tax Code',
    'Add a VAT code for a company. Requires tax-codes:write.',
    { companyId: uuidSchema, ...taxCodeFields },
    async input => {
      const record = dataOf(await client.post('/v0/tax-codes', undefined, given({ ...input })));
      return done('tax code created', { taxCodeId: record.id }, record);
    },
  );

  change(
    'pleo_update_tax_code',
    'Update Pleo Tax Code',
    'Change a VAT code: every field is sent, as Pleo replaces the whole code. Requires tax-codes:write.',
    { taxCodeId: uuidSchema, companyId: uuidSchema, ...taxCodeFields },
    async input => {
      const { taxCodeId, ...body } = input;
      const record = dataOf(await client.put(`/v0/tax-codes/${pathParam(taxCodeId)}`, undefined, given(body)));
      return done('tax code updated', { taxCodeId }, record);
    },
  );

  change(
    'pleo_delete_tax_code',
    'Delete Pleo Tax Code',
    'Delete a VAT code that no accounting entry uses. The code is read first, and its own company is searched for entries with it, deleted ones included; when there is one, or Pleo does not say, nothing is deleted (archive it with update_tax_code instead). Requires tax-codes:read, tax-codes:write and accounting-entries:read.',
    { taxCodeId: uuidSchema },
    async input => {
      const taxCode = dataOf(await client.get(`/v0/tax-codes/${pathParam(input.taxCodeId)}`));
      const companyId = idField(taxCode, 'companyId', 'the company of the VAT code');
      await noEntries(companyId, { taxCodeIds: [input.taxCodeId] }, 'Not deleted: accounting entries in Pleo use this VAT code. Archive it instead (update_tax_code with archived true).');
      await client.request({ method: 'DELETE', path: `/v0/tax-codes/${pathParam(input.taxCodeId)}` });
      return done('tax code deleted', { taxCodeId: input.taxCodeId, before: { code: taxCode.code, name: taxCode.name, rate: taxCode.rate } });
    },
    true,
  );

  const categoryFields = {
    name: shortText,
    categoryGroupId: uuidSchema,
    accountId: uuidSchema.optional(),
    taxCodeId: uuidSchema.optional(),
    archived: z.boolean().default(false),
  };

  change(
    'pleo_create_bookkeeping_category',
    'Create Pleo Bookkeeping Category',
    'Add a bookkeeping category to a category group, with the account and VAT code it books to. Requires categories:write.',
    { companyId: uuidSchema, ...categoryFields },
    async input => {
      const record = dataOf(await client.post('/v1/bookkeeping-categories', undefined, given({ ...input })));
      return done('bookkeeping category created', { categoryId: record.id }, record);
    },
  );

  change(
    'pleo_update_bookkeeping_category',
    'Update Pleo Bookkeeping Category',
    'Change a bookkeeping category: name, group, account, VAT code or archived. Every field is sent, as Pleo replaces the whole category. Requires categories:write.',
    { categoryId: uuidSchema, ...categoryFields },
    async input => {
      const { categoryId, ...body } = input;
      const record = dataOf(await client.put(`/v1/bookkeeping-categories/${pathParam(categoryId)}`, undefined, given(body)));
      return done('bookkeeping category updated', { categoryId }, record);
    },
  );

  change(
    'pleo_delete_employee',
    'Delete Pleo Employee',
    'Remove an employee who has no history in Pleo: the person loses access, their cards are destroyed and they leave their team. The employee is read first, and their company is searched for any accounting entry (card purchases, expenses, mileage, per diems, reimbursements and the rest, deleted ones included) and any receipt of theirs; when there is one, or Pleo does not say, nothing is deleted. Requires users:read and accounting-entries:read.',
    { employeeId: uuidSchema },
    async input => {
      const employee = dataOf(await client.get(`/v2/employees/${pathParam(input.employeeId)}`));
      const companyId = idField(employee, 'companyId', 'the company of the employee');
      if (employee.id !== input.employeeId) throw new Error('Not deleted: Pleo did not say who the employee is, so their history could not be checked.');
      const inUse = 'Not deleted: the employee has accounting entries or receipts in Pleo, so they have history there.';
      await noEntries(companyId, { employeeIds: [input.employeeId] }, inUse);
      const receipts = await client.post(
        '/v1/accounting-entries/receipts:search',
        { company_id: companyId, limit: 1 },
        { employeeIds: [input.employeeId], includeDeleted: true },
      );
      if (wholeList(receipts, 'the receipts of the employee').length > 0) throw new InUseError(inUse);
      await client.request({ method: 'DELETE', path: `/v2/employees/${pathParam(input.employeeId)}` });
      return done('employee deleted', { employeeId: input.employeeId, before: { companyId } });
    },
    true,
  );
}

/** The largest page a check reads; a list that may go on beyond it is not taken as complete. */
const SEARCH_PAGE = 500;

/**
 * The per-tag counts of a tag group usage answer, by tag id. A row without a whole, non-negative count is not taken as
 * zero: it is left out, so the tag counts as not shown, and the caller refuses.
 */
function usages(answer: unknown): Map<string, number> {
  const list = dataOf(answer).usages;
  if (!Array.isArray(list)) {
    throw new Error('Not deleted: Pleo did not say how many expenses use the tags, so their use could not be checked.');
  }
  const counts = new Map<string, number>();
  for (const u of list) {
    if (!u || typeof u !== 'object') continue;
    const { id, count } = u as { id?: unknown; count?: unknown };
    if (typeof id === 'string' && typeof count === 'number' && Number.isInteger(count) && count >= 0) counts.set(id, count);
  }
  return counts;
}

/**
 * The rows of a search answer `{ data: [...] }` when they are the whole list: a missing list, or one Pleo says goes on
 * (a next page, or a full page), is refused with `what` named, never taken as complete.
 */
function wholeList(answer: unknown, what: string): Array<Record<string, unknown>> {
  const record = answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : {};
  const rows = record.data;
  if (!Array.isArray(rows)) throw new Error(`Not deleted: Pleo did not say ${what}, so the history could not be checked.`);
  const page = record.pagination && typeof record.pagination === 'object' ? (record.pagination as Record<string, unknown>) : {};
  if (page.hasNextPage === true || rows.length >= SEARCH_PAGE) {
    throw new Error(`Not deleted: Pleo did not say ${what} on one page, so the history could not be checked.`);
  }
  return rows.filter((r): r is Record<string, unknown> => !!r && typeof r === 'object');
}

/** A UUID field of a record Pleo returned; anything else stops the deletion. */
function idField(record: Record<string, unknown>, field: string, what: string): string {
  const value = record[field];
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
    throw new Error(`Not deleted: Pleo did not say ${what}, so the history could not be checked.`);
  }
  return value;
}
