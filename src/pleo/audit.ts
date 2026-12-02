import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { redactDeep } from '../errors.js';
import { withheldAuditRecord } from '../fallbacks.js';
import { leaksSecret } from '../key-admission.js';
import { currentCallContext, currentInstancePolicy, currentRedactor } from './scope.js';

export interface PleoAuditEvent {
  requestId?: string;
  tool: string;
  action: 'start' | 'finish' | 'error' | 'policy_denied' | 'rejected';
  target?: unknown;
  status?: string;
  retryAfter?: string;
  reason?: string;
  operationHash?: string;
  idempotencyKey?: string;
  error?: unknown;
  /** A batch (src/batch.ts): its number of rows, and on the finish record the count of each outcome. Numbers only. */
  batch?: { items: number; ok?: number; failed?: number; unknown?: number };
}

/**
 * The audit's code for an error: the HTTP status of a Pleo error, `timeout`, or `error`. Only codes from this fixed
 * set are written; the error's message never is.
 */
export function auditErrorCode(error: unknown): string {
  const status = (error as { status?: unknown } | null)?.status;
  if (error instanceof Error && error.name === 'PleoHttpError' && typeof status === 'number' && Number.isInteger(status)) {
    return `http_${status}`;
  }
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  return 'error';
}

/** The key of the caller pseudonyms: random per process, never written anywhere. */
const CALLER_KEY = randomBytes(32);

/** The caller as `hmac:` and 16 hex characters: the same caller gives the same pseudonym within the process. */
export function callerPseudonym(caller: string | undefined): string | undefined {
  if (caller === undefined || caller === '') return undefined;
  return `hmac:${createHmac('sha256', CALLER_KEY).update(caller, 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * Append one JSON line to PLEO_AUDIT_LOG (no-op when unset). Inside a gateway
 * call under a host's InstancePolicy the record goes to the policy's `audit`
 * sink instead (no-op without one), and PLEO_AUDIT_LOG is not read. Caller
 * and request id come from the gateway call's context when there is one.
 *
 * Every string in the record, keys included, has the instance's secrets
 * redacted before it reaches the sink or the file: a key can reach a record
 * through a tool name, the caller or a reason, not only through an error.
 *
 * A failing sink or file throws, so a tool whose start record cannot be
 * written does not run.
 */
export async function writeAuditEvent(event: PleoAuditEvent): Promise<void> {
  const hosted = currentInstancePolicy();
  const sink = hosted?.audit;
  const auditPath = hosted ? undefined : process.env.PLEO_AUDIT_LOG;
  if (!sink && !auditPath) {
    return;
  }

  const context = currentCallContext();
  const record = {
    timestamp: new Date().toISOString(),
    requestId: event.requestId ?? context.requestId ?? randomUUID(),
    tool: event.tool,
    // Only as a pseudonym: the caller is the host's text, often a mail address.
    caller: callerPseudonym(context.caller),
    action: event.action,
    targetHash: event.target === undefined ? undefined : hashValue(JSON.stringify(event.target)),
    operationHash: event.operationHash,
    idempotencyKeyHash:
      event.idempotencyKey === undefined ? undefined : hashValue(event.idempotencyKey),
    status: event.status,
    retryAfter: event.retryAfter,
    reason: event.reason,
    // A fixed code, never the error's message: a failing sink or handler can carry any text (#38 review).
    error: event.error === undefined ? undefined : auditErrorCode(event.error),
    batch: event.batch,
  };
  // Redacted with the shared redactDeep (the call scope's redactor, numbers and depth included), then copied
  // through JSON: plain data, without undefined fields, that the server does not keep. The second pass is the final
  // one, over the assembled record.
  const safe = JSON.parse(JSON.stringify(redactDeep(redactDeep(record)))) as Record<string, unknown>;

  // The sink check (src/key-admission.ts), on the record and the line in their final form: one that holds a piece of
  // the key is replaced by a fixed record.
  const redactor = currentRedactor();
  const leaks = (value: unknown) => redactor !== undefined && leaksSecret(value, redactor);
  if (sink) {
    await sink(leaks(safe) ? withheldAuditRecord() : safe);
  } else if (auditPath) {
    const line = JSON.stringify(safe);
    await appendFile(auditPath, `${leaks(line) ? JSON.stringify(withheldAuditRecord()) : line}\n`, 'utf8');
  }
}

function hashValue(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
