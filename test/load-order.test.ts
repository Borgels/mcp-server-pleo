import { describe, expect, it, vi } from 'vitest';

// src/tools/pleo.ts and src/tools/pleo-batches.ts import each other. 0.9.0 read BATCH_TOOLS while pleo.ts loaded, so a
// bundle that ran pleo.ts first failed to load at all. Each module must load whichever of the two runs first.
describe('load order of the tool modules', () => {
  it('loads with pleo-batches first', async () => {
    vi.resetModules();
    await expect(import('../src/tools/pleo-batches.js')).resolves.toBeDefined();
    const gateway = await import('../src/gateway.js');
    expect(gateway.pleoToolCatalog.some((t) => t.name === 'create_vendors')).toBe(true);
  });

  it('loads with pleo first', async () => {
    vi.resetModules();
    await expect(import('../src/tools/pleo.js')).resolves.toBeDefined();
    const gateway = await import('../src/gateway.js');
    expect(gateway.pleoToolCatalog.some((t) => t.name === 'attach_receipts')).toBe(true);
  });
});
