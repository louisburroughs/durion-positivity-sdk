/*
 * ACCELERATED COPY of ../suites/i-purchasing.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - business instants (`poDate`) come from `accel.now()`, never `new Date()`;
 *   - receiving is shop-floor work, so it runs only while the shop is open;
 *   - the approved order waits across a virtual day boundary before I7 receives
 *     it, so approval and receipt fall on different virtual days.
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
import { createPurchaseOrderOnceVendorReplicated, ensureSeedVendor } from '@durion-sdk/seeder';
import type { PurchaseOrderResponse } from '@durion-sdk/order';
import { createAsnForPo, createCatalogProduct, requireField, type BuilderContext, type CreatedPo } from '../harness/builders';
import { call, expectApiError, expectHttpError } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
import { Personas, type DomainClients } from '../harness/personas';
import { waitFor } from '../harness/waitFor';

const ROLE_MODE = ItestConfig.fromEnv().mode === 'role';
const itInRoleMode = ROLE_MODE ? it : it.skip;

/**
 * Suite I — purchasing: a purchase order from draft through revision, approval,
 * a partial receipt, a short-closed line and the close, plus a cancelled draft
 * and the refusals each state owes.
 *
 * Suite D covers receiving into stock; this suite covers the order itself — the
 * revise gate (#2632), the expected-version check (#2681), the line lifecycle
 * (#2635) and the ex-tax open balance (#2633) — which is what the agent-QA
 * daemon's stock-order and weekly-purchasing scenarios drive every day.
 */
describe('Suite I — purchasing', () => {
  const UNIT_COST = [1_250, 4_000];
  const ORDERED = [10, 4];
  const RECEIVED = 6;
  const SHORT_CLOSED = 2;

  let context: ItestContext;
  let accel: AcceleratedFixture;
  let personas: Personas;
  let admin: DomainClients;
  let parts: DomainClients;
  let manager: DomainClients;
  let ctx: BuilderContext;
  let vendorId: string;
  let locationId: string;
  let skuIds: string[];

  let poId: string;
  let po: PurchaseOrderResponse;

  const read = async (id = poId): Promise<PurchaseOrderResponse> =>
    call('getPurchaseOrder', () => parts.order.purchaseOrdersApi.getPurchaseOrder({ poId: id }));

  const lineRequests = (quantities: number[]) =>
    skuIds.map((skuId, index) => ({
      lineNumber: index + 1,
      skuId,
      description: `Purchasing ${index + 1} [${context.runId}]`,
      quantity: quantities[index],
      unitCostMinor: UNIT_COST[index],
    }));

  const revise = (current: PurchaseOrderResponse, quantities: number[], extra: { vendorId?: string } = {}) =>
    parts.order.purchaseOrdersApi.revisePurchaseOrder({
      poId: current.purchaseOrderId,
      revisePurchaseOrderRequest: {
        expectedVersionNumber: current.versionNumber,
        poDate: current.poDate ?? virtualToday,
        revisionReason: `itest revision [${context.runId}]`,
        lines: lineRequests(quantities),
        ...extra,
      },
    });

  /** The virtual instant the suite started, for a revision of an order with no poDate. */
  let virtualToday: Date;

  const subtotalOf = (quantities: number[]) => quantities.reduce((sum, quantity, index) => sum + quantity * UNIT_COST[index], 0);

  const createDraft = async (quantities: number[]): Promise<PurchaseOrderResponse> =>
    createPurchaseOrderOnceVendorReplicated(parts.order.purchaseOrdersApi, {
      createPurchaseOrderRequest: {
        vendorId,
        poDate: await accel.now(),
        currency: 'USD',
        shipToLocationId: locationId,
        requestedBy: context.referenceCache.employees.partsClerk,
        comment: `Suite I [${context.runId}]`,
        lines: lineRequests(quantities),
      },
    });

  beforeAll(async () => {
    context = loadContext();
    accel = await acceleratedFixture();
    // The gate, applied once per suite: purchasing and receiving are shop work.
    virtualToday = await accel.openNow('BAY');
    console.log(`[accel] suite starting at virtual ${virtualToday.toISOString()} (scale ${accel.scale})`);
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    admin = personas.as('admin');
    parts = personas.as('parts');
    manager = personas.as('manager');
    vendorId = await ensureSeedVendor(admin.supplier.supplierVendorsApi);
    locationId = context.referenceCache.locationId;
    ctx = { runId: context.runId, refs: context.referenceCache } as BuilderContext;
    skuIds = [];
    for (const suffix of ['I1', 'I2']) {
      skuIds.push((await createCatalogProduct(admin, ctx, suffix)).productEntityId);
    }
  });

  it('I1: creates a draft whose open balance is its ex-tax subtotal', async () => {
    po = await createDraft(ORDERED);
    poId = requireField(po.purchaseOrderId, 'purchaseOrderId');
    expect(po.status).toBe('DRAFT');
    expect(po.lines).toHaveLength(2);
    expect(po.subtotalMinor).toBe(subtotalOf(ORDERED));
    expect(po.openBalanceMinor).toBe(subtotalOf(ORDERED));
  });

  // durion-positivity-backend#4124: a line without skuId once passed validation and crashed the fact
  // publisher with a 500; it is now refused up front, naming lines[0].skuId.
  it('I2: refuses a line with no SKU as a validation error, not a 500 (#4124)', async () => {
    await expectApiError(
      parts.order.purchaseOrdersApi.createPurchaseOrder({
        createPurchaseOrderRequest: {
          vendorId,
          poDate: await accel.now(),
          currency: 'USD',
          shipToLocationId: locationId,
          lines: [{ lineNumber: 1, description: `No SKU [${context.runId}]`, quantity: 1, unitCostMinor: 100 } as never],
        },
      }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('I3: revises the draft on the version it read, replacing the lines, and refuses a stale version', async () => {
    const before = po;
    const revised = await call('revisePurchaseOrder', () => revise(before, [ORDERED[0] + 2, ORDERED[1]]));
    expect(revised.status).toBe('DRAFT');
    expect(revised.versionNumber).toBe(before.versionNumber + 1);
    expect(revised.subtotalMinor).toBe(subtotalOf([ORDERED[0] + 2, ORDERED[1]]));
    const oldLineIds = (before.lines ?? []).map((line) => line.lineId);
    for (const line of revised.lines ?? []) {
      expect(oldLineIds).not.toContain(line.lineId);
    }

    const conflict = await expectApiError(revise(before, ORDERED), 409, 'PURCHASE_ORDER_VERSION_CONFLICT');
    expect(conflict.referenceId).toBe(poId);

    po = await call('revisePurchaseOrder', () => revise(revised, ORDERED));
    expect(po.subtotalMinor).toBe(subtotalOf(ORDERED));
  });

  itInRoleMode('I4: a parts clerk cannot approve the order they raised', async () => {
    await expectHttpError(
      parts.order.purchaseOrdersApi.approvePurchaseOrder({ poId, approvePurchaseOrderRequest: {} }),
      403,
    );
  });

  it('I5: approves on the version the manager read, and refuses an approval built on an older one', async () => {
    await expectApiError(
      manager.order.purchaseOrdersApi.approvePurchaseOrder({
        poId,
        approvePurchaseOrderRequest: { expectedVersionNumber: po.versionNumber - 1 },
      }),
      409,
      'PURCHASE_ORDER_VERSION_CONFLICT',
    );
    po = await call('approvePurchaseOrder', () =>
      manager.order.purchaseOrdersApi.approvePurchaseOrder({
        poId,
        approvePurchaseOrderRequest: { expectedVersionNumber: po.versionNumber, approvalNotes: `Suite I [${context.runId}]` },
      }),
    );
    expect(po.status).toBe('APPROVED');
  });

  it('I6: an approved order with nothing received still revises, and stays approved', async () => {
    po = await call('revisePurchaseOrder', () => revise(po, ORDERED));
    expect(po.status).toBe('APPROVED');
    expect(po.openBalanceMinor).toBe(subtotalOf(ORDERED));
  });

  it('I7: a partial receipt makes the order partially received, lowers the balance, and closes the revise gate', async () => {
    // The day boundary: the approved order waits past midnight; the goods arrive when the shop opens.
    const approvedAt = await accel.now();
    const midnight = Date.UTC(approvedAt.getUTCFullYear(), approvedAt.getUTCMonth(), approvedAt.getUTCDate() + 1);
    await accel.elapseVirtual(Math.ceil((midnight - approvedAt.getTime()) / 60_000) + 1);
    const receivedAt = await accel.openNow('BAY');
    expect(receivedAt.toISOString().slice(0, 10)).not.toBe(approvedAt.toISOString().slice(0, 10));

    const lines = po.lines ?? [];
    const created: CreatedPo = {
      purchaseOrderId: poId,
      lines: lines.map((line, index) => ({
        poLineId: line.lineId,
        skuId: skuIds[index],
        quantity: ORDERED[index],
        unitCostMinor: UNIT_COST[index],
      })),
    };
    const asnId = await createAsnForPo(parts, ctx, vendorId, created);
    await call('createGoodsReceipt', () =>
      parts.inventory.asnApi.createGoodsReceipt({
        createGoodsReceiptRequest: {
          poId,
          asnId,
          locationId,
          lines: [{ poLineId: lines[0].lineId, sku: skuIds[0], quantityReceived: RECEIVED, unitCostMinor: UNIT_COST[0] }],
        },
      }),
    );

    po = await waitFor(
      async () => {
        const current = await read();
        return current.status === 'PARTIALLY_RECEIVED' ? current : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );
    expect(po.openBalanceMinor).toBe(subtotalOf(ORDERED) - RECEIVED * UNIT_COST[0]);
    const first = (po.lines ?? [])[0];
    expect(first.receivedQuantityDecimal).toBe(RECEIVED);
    expect(first.openQuantityDecimal).toBe(ORDERED[0] - RECEIVED);

    await expectApiError(revise(po, ORDERED), 409, 'PURCHASE_ORDER_INVALID_STATE');
  }, 600_000);

  it('I8: short-closes part of a line, then closes the order with nothing left open', async () => {
    const first = (po.lines ?? [])[0];
    po = await call('cancelPurchaseOrderLine', () =>
      manager.order.purchaseOrdersApi.cancelPurchaseOrderLine({
        poId,
        lineId: requireField(first.lineId, 'lineId'),
        cancelPurchaseOrderLineRequest: { quantity: SHORT_CLOSED, reason: `Suite I short-close [${context.runId}]` },
      }),
    );
    const shortened = (po.lines ?? [])[0];
    expect(shortened.cancelledQuantityDecimal).toBe(SHORT_CLOSED);
    expect(shortened.openQuantityDecimal).toBe(ORDERED[0] - RECEIVED - SHORT_CLOSED);
    expect(po.status).toBe('PARTIALLY_RECEIVED');

    await expectApiError(
      manager.order.purchaseOrdersApi.cancelPurchaseOrderLine({
        poId,
        lineId: requireField(first.lineId, 'lineId'),
        cancelPurchaseOrderLineRequest: { quantity: ORDERED[0], reason: 'more than is open' },
      }),
      409,
      'PURCHASE_ORDER_INVALID_STATE',
    );

    po = await call('closePurchaseOrder', () =>
      manager.order.purchaseOrdersApi.closePurchaseOrder({
        poId,
        closePurchaseOrderRequest: { reason: `Suite I close [${context.runId}]` },
      }),
    );
    expect(po.status).toBe('CLOSED');
    expect(po.openBalanceMinor).toBe(0);
    for (const line of po.lines ?? []) {
      expect(line.openQuantityDecimal).toBe(0);
    }

    await expectApiError(revise(po, ORDERED), 409, 'PURCHASE_ORDER_INVALID_STATE');
  });

  it('I9: cancels a draft, which then cannot be approved', async () => {
    const draft = await createDraft([1, 1]);
    const draftId = requireField(draft.purchaseOrderId, 'purchaseOrderId');
    const cancelled = await call('cancelPurchaseOrder', () =>
      manager.order.purchaseOrdersApi.cancelPurchaseOrder({ poId: draftId }),
    );
    expect(cancelled.status).toBe('CANCELLED');
    await expectApiError(
      manager.order.purchaseOrdersApi.approvePurchaseOrder({ poId: draftId, approvePurchaseOrderRequest: {} }),
      409,
      'PURCHASE_ORDER_INVALID_STATE',
    );
  });
});
