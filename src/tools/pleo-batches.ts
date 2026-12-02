import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod/v4';
import {
  BatchRowNotSentError,
  batchChangedNothing,
  batchItems,
  batchOutputShape,
  batchSummary,
  rowWrite,
  runBatch,
  type BatchOutcome,
} from '../batch.js';
import { formatUnknownError, PleoHttpError } from '../errors.js';
import { UPDATE_TOOL_ANNOTATIONS } from '../pleo/capabilities.js';
import type { PleoClient } from '../pleo/client.js';
import { pathParam } from '../pleo/requests.js';
import { dataOf, given } from './pleo-actions.js';
import { runAuditedTool } from './pleo.js';

/*
 * Changes in batch (src/batch.ts): many rows of one everyday change in one call. Pleo's external API has no batch
 * endpoint for vendors, tags or receipts, so every row is its own request (`sendOne`, at most BATCH_CONCURRENCY at a
 * time) and succeeds or fails on its own. Each tool does per row what its single tool does (src/tools/pleo-actions.ts),
 * with the same input and the same checks, and every row is checked before anything is sent.
 *
 * A row's outcome: `failed` when it was not sent (a read before the write was refused, the record was not found), or
 * when Pleo refused the write with a 4xx; `unknown` when the write may have been carried out (a 5xx, a timeout). After a
 * 401, 403 or 429, on the read or the write, no more rows are sent.
 *
 * None of these moves money: Pleo's external API has no payment endpoint, and a vendor holds no bank details.
 */

const uuidSchema = z.string().trim().uuid();
const shortText = z.string().trim().min(1).max(255);
const countrySchema = z.string().trim().regex(/^[A-Z]{2}$/, 'a two-letter country code such as DK');
const currencySchema = z.string().trim().regex(/^[A-Z]{3}$/, 'a three-letter currency code such as DKK');
const receiptSchema = z.string().trim().min(16).max(14_000_000).regex(/^[A-Za-z0-9+/=\s]+$/, 'base64 text');

/** The most receipt rows per call: each carries up to 5 files of about 10 MB, so far fewer rows than the others. */
export const RECEIPT_BATCH_MAX = 20;

/** Statuses of a read before a row's write after which no more rows are sent, as after a write (src/batch.ts). */
const STOP_STATUSES: ReadonlySet<number> = new Set([401, 403, 429]);

const vendorFields = {
  code: shortText.optional(),
  country: countrySchema.optional(),
  externalId: shortText.optional(),
  registrationNumber: shortText.optional(),
  taxRegistrationNumber: shortText.optional(),
};

const createVendorRow = z.strictObject({ companyId: uuidSchema, name: shortText, defaultCurrency: currencySchema, ...vendorFields });
const updateVendorRow = z.strictObject({ vendorId: uuidSchema, name: shortText.optional(), defaultCurrency: currencySchema.optional(), ...vendorFields });
const createTagRow = z.strictObject({ groupId: uuidSchema, code: shortText, name: shortText.optional() });
const updateTagRow = z.strictObject({ tagId: uuidSchema, code: shortText.optional(), name: shortText.optional() });
const attachReceiptRow = z.strictObject({
  amount: z.number().int(),
  currency: currencySchema,
  cardLastFourDigits: z.string().trim().regex(/^\d{4}$/, 'four digits'),
  merchantName: shortText,
  performedAt: z.string().trim().datetime({ offset: true }).optional(),
  settledAt: z.string().trim().datetime({ offset: true }).optional(),
  email: z.string().trim().email().optional(),
  receipts: z.array(receiptSchema).min(1).max(5),
  tagIds: z.array(uuidSchema).max(20).optional(),
});

/** Batch tools and their single tools, for the gateway catalog and the policy. */
export const BATCH_TOOLS = {
  pleo_create_vendors: { rowTool: 'pleo_create_vendor', maxItems: 200, itemLogFields: ['companyId', 'defaultCurrency', 'country'] },
  pleo_update_vendors: { rowTool: 'pleo_update_vendor', maxItems: 200, itemLogFields: ['vendorId', 'defaultCurrency', 'country'] },
  pleo_create_tags: { rowTool: 'pleo_create_tag', maxItems: 200, itemLogFields: ['groupId'] },
  pleo_update_tags: { rowTool: 'pleo_update_tag', maxItems: 200, itemLogFields: ['tagId'] },
  pleo_attach_receipts: {
    rowTool: 'pleo_attach_receipt',
    maxItems: RECEIPT_BATCH_MAX,
    itemLogFields: ['amount', 'currency', 'performedAt', 'settledAt', 'tagIds'],
  },
} as const satisfies Record<string, { rowTool: string; maxItems: number; itemLogFields: readonly string[] }>;

export type BatchToolName = keyof typeof BATCH_TOOLS;

/** The text every batch tool's description ends with. */
const BATCH_NOTE =
  'Every row is checked before anything is sent; one bad row and nothing is sent. Each row is its own request (at most 4 at a time) and succeeds or fails on its own; the answer has one outcome per row: ok, failed (not carried out, with the reason) or unknown (may have been carried out: check it in Pleo before repeating it). Repeat only failed rows.';

/** The answer of a batch tool: the summary first, then the outcome as JSON, and the outcome as structured content. */
export function batchToolResult(outcome: BatchOutcome) {
  return {
    content: [{ type: 'text' as const, text: `${batchSummary(outcome)}\n\n${JSON.stringify(outcome)}` }],
    structuredContent: outcome as unknown as Record<string, unknown>,
    // An error only when every row certainly failed; the outcome per row stays for the log.
    ...(batchChangedNothing(outcome) ? { isError: true } : {}),
  };
}

/** The outcome in a batch tool's result, when it is one. */
export function batchOutcomeOf(result: unknown): BatchOutcome | undefined {
  const structured = (result as { structuredContent?: unknown } | null | undefined)?.structuredContent;
  if (!structured || typeof structured !== 'object') return undefined;
  const outcome = structured as Partial<BatchOutcome>;
  return typeof outcome.total === 'number' && Array.isArray(outcome.items) ? (outcome as BatchOutcome) : undefined;
}

/** Two rows may not change the same record: the second names the first. */
function sameRecord<I>(key: (item: I) => string | undefined, what: string) {
  const seen = new Map<string, number>();
  return (item: I, index: number): string | undefined => {
    const value = key(item)?.toLowerCase();
    if (value === undefined) return undefined;
    const earlier = seen.get(value);
    if (earlier !== undefined) return `the same ${what} as items[${earlier}]`;
    seen.set(value, index);
    return undefined;
  };
}

export function registerPleoBatches(server: McpServer, client: PleoClient): void {
  /** Reads before a row's write: an answer with an error means nothing was written, so the row is not sent. */
  const stoppingReads = new WeakSet<Error>();
  const readFirst = async (path: string): Promise<Record<string, unknown>> => {
    try {
      return dataOf(await client.get(path));
    } catch (error) {
      if (error instanceof PleoHttpError) {
        const notSent = new BatchRowNotSentError(formatUnknownError(error));
        if (STOP_STATUSES.has(error.status)) stoppingReads.add(notSent);
        throw notSent;
      }
      throw error;
    }
  };

  const run = <I>(items: readonly I[], sendOne: (item: I) => Promise<unknown>, check?: (item: I, index: number) => string | undefined) =>
    runBatch(items, {
      sendOne,
      ...(check ? { check } : {}),
      describeError: error => formatUnknownError(error),
      stopOn: error => error instanceof BatchRowNotSentError && stoppingReads.has(error),
    });

  const batch = <R extends z.ZodType>(
    name: BatchToolName,
    title: string,
    does: string,
    row: R,
    call: (items: Array<z.infer<R>>) => Promise<BatchOutcome>,
  ) =>
    server.registerTool(
      name,
      {
        title,
        description: `${does} Up to ${BATCH_TOOLS[name].maxItems} rows per call (items). ${BATCH_NOTE}`,
        inputSchema: { items: batchItems(row, BATCH_TOOLS[name].maxItems) },
        outputSchema: batchOutputShape(),
        annotations: UPDATE_TOOL_ANNOTATIONS,
      },
      async (input: Record<string, unknown>) =>
        runAuditedTool(name, input, async () => batchToolResult(await call(input.items as Array<z.infer<R>>))),
    );

  batch(
    'pleo_create_vendors',
    'Create Pleo Vendors',
    'Create many vendors, each as create_vendor does for one: company, name, default currency, and optionally code, country, external id, registration and VAT number. A vendor in Pleo holds no bank details. Requires vendors:write.',
    createVendorRow,
    items =>
      run(items, async item => {
        const record = dataOf(
          await rowWrite(
            client.post('/v1/vendors', undefined, given({
              companyId: item.companyId,
              name: item.name,
              defaultCurrency: item.defaultCurrency,
              code: item.code,
              country: item.country,
              externalId: item.externalId,
              registrationNumber: item.registrationNumber,
              taxRegistrationNumber: item.taxRegistrationNumber,
            })),
          ),
        );
        return { vendorId: record.id ?? null };
      }),
  );

  batch(
    'pleo_update_vendors',
    'Update Pleo Vendors',
    'Change many vendors, each as update_vendor does for one: name, default currency, code, country, external id, registration or VAT number. Fields left out keep their value (each vendor is read first). No two rows may change the same vendor. Requires vendors:read and vendors:write.',
    updateVendorRow,
    items =>
      run(
        items,
        async item => {
          const current = await readFirst(`/v1/vendors/${pathParam(item.vendorId)}`);
          await rowWrite(
            client.put(`/v1/vendors/${pathParam(item.vendorId)}`, undefined, given({
              companyId: current.companyId,
              state: current.state,
              name: item.name ?? current.name,
              defaultCurrency: item.defaultCurrency ?? current.defaultCurrency,
              code: item.code ?? current.code,
              country: item.country ?? current.country,
              externalId: item.externalId ?? current.externalId,
              registrationNumber: item.registrationNumber ?? current.registrationNumber,
              taxRegistrationNumber: item.taxRegistrationNumber ?? current.taxRegistrationNumber,
            })),
          );
          return { vendorId: item.vendorId };
        },
        sameRecord(item => item.vendorId, 'vendorId'),
      ),
  );

  batch(
    'pleo_create_tags',
    'Create Pleo Tags',
    'Add many tags (for example one per project or cost centre) to tag groups, each as create_tag does for one. Requires tag-groups:write.',
    createTagRow,
    items =>
      run(items, async item => {
        const record = dataOf(
          await rowWrite(
            client.post(`/v0/tag-groups/${pathParam(item.groupId)}/tags`, undefined, given({ code: item.code, name: item.name, archived: false })),
          ),
        );
        return { tagId: record.id ?? null, groupId: item.groupId };
      }),
  );

  batch(
    'pleo_update_tags',
    'Update Pleo Tags',
    'Rename many tags or change their codes, each as update_tag does for one. Fields left out keep their value (each tag is read first). No two rows may change the same tag. Requires tag-groups:read and tag-groups:write.',
    updateTagRow,
    items => {
      const sameTag = sameRecord<{ tagId: string }>(item => item.tagId, 'tagId');
      return run(
        items,
        async item => {
          const current = await readFirst(`/v0/tags/${pathParam(item.tagId)}`);
          await rowWrite(
            client.put(`/v0/tags/${pathParam(item.tagId)}`, undefined, given({
              code: item.code ?? current.code,
              name: item.name ?? current.name,
              archived: current.archived ?? false,
            })),
          );
          return { tagId: item.tagId };
        },
        (item, index) =>
          item.code === undefined && item.name === undefined ? 'nothing to change: give code or name' : sameTag(item, index),
      );
    },
  );

  batch(
    'pleo_attach_receipts',
    'Attach Receipts To Pleo Card Purchases',
    "Attach receipt files (base64) and optionally tags to many card purchases, each as attach_receipt does for one: found by amount in minor units, currency, the card's last four digits, the merchant name, and when it was made or settled. When Pleo finds no matching purchase, the receipt goes to the receipt inbox; each row's result says which (receiptStatus). Requires accounting-entries:write.",
    attachReceiptRow,
    items =>
      run(
        items,
        async item => {
          const record = dataOf(
            await rowWrite(
              client.post(
                '/v2/accounting-entries:enrich',
                {
                  amount: item.amount,
                  currency: item.currency,
                  card_last_four_digits: item.cardLastFourDigits,
                  merchant_name: item.merchantName,
                  performed_at: item.performedAt,
                  settled_at: item.settledAt,
                  email: item.email,
                },
                given({ receipts: item.receipts.map(receipt => receipt.replace(/\s+/g, '')), tags: item.tagIds }),
              ),
            ),
          );
          return {
            receiptStatus: typeof record.receiptStatus === 'string' ? record.receiptStatus : 'UNKNOWN',
            accountingEntryId: record.accountingEntryId ?? null,
          };
        },
        // As attach_receipt: Pleo needs a time to find the purchase.
        item => (item.performedAt || item.settledAt ? undefined : 'give performedAt or settledAt, so Pleo can find the purchase'),
      ),
  );
}
