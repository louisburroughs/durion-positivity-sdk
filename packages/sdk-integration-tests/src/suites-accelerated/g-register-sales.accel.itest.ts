/*
 * ACCELERATED COPY of ../suites/g-register-sales.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - the counter opens only while the shop is open, via `accel.openNow()`;
 *   - the session stays open across a virtual day boundary before G9 closes it,
 *     the drawer counted the next open morning, so the Z report spans two days.
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
import { randomUUID } from 'crypto';
import { CashMovementRequestReasonEnum } from '@durion-sdk/order';
import { requireField } from '../harness/builders';
import { call, expectApiError } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
import { Personas, type DomainClients } from '../harness/personas';
import { waitFor } from '../harness/waitFor';

const ROLE_MODE = ItestConfig.fromEnv().mode === 'role';
const itInRoleMode = ROLE_MODE ? it : it.skip;

/** Cents, so a comparison of money never trips over binary fractions. */
const cents = (amount: number | undefined): number => Math.round((amount ?? Number.NaN) * 100);

/**
 * Suite G — the register and counter sales: a session opened on a terminal of
 * this run's own, a walk-in cash sale taken through quote, checkout and cash
 * tender, a voided sale, a bank drop, and the close with its X and Z reports.
 *
 * The terminal id is this run's, so nothing here meets a session the agent-QA
 * daemon or a person has open on a real counter, and every figure the reports
 * show is this run's own. A fresh catalog product never reaches pos-order's SKU
 * lookup, so the sale sells the bootstrap's seeded, priced products.
 */
describe('Suite G — register and counter sales', () => {
  let context: ItestContext;
  let accel: AcceleratedFixture;
  let personas: Personas;
  let admin: DomainClients;
  let advisor: DomainClients;
  let tech: DomainClients;
  let manager: DomainClients;
  let locationId: string;
  let terminalId: string;
  /** Two priced SKUs from the bootstrap catalog. */
  let skus: string[];

  let sessionId: string;
  let saleId: string;
  /** The sale's taxed total, as the quote reports it. */
  let saleTotal: number;
  /** Cash the sale settled: what the drawer gained. */
  let saleCash: number;
  const BANK_DROP = 20;

  const openCart = async (label: string): Promise<string> => {
    const cart = await call('createCart', () =>
      advisor.order.salesOrdersApi.createCart({
        createCartRequest: { clerkId: advisor.username, terminalId, locationId, label: `itest ${label} ${context.runId}` },
      }),
    );
    expect(cart.status).toBe('DRAFT');
    return cart.orderId;
  };

  const addItems = async (orderId: string, quantities: number[]): Promise<void> => {
    for (const [index, quantity] of quantities.entries()) {
      await call('addCartItem', () =>
        advisor.order.salesOrdersApi.addCartItem({ orderId, addItemRequest: { itemSku: skus[index], quantity } }),
      );
    }
  };

  beforeAll(async () => {
    context = loadContext();
    accel = await acceleratedFixture();
    // The gate, applied once per suite: a register is counter work, so it opens with the shop.
    const openedAt = await accel.openNow('BAY');
    console.log(`[accel] suite starting at virtual ${openedAt.toISOString()} (scale ${accel.scale})`);
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    admin = personas.as('admin');
    advisor = personas.as('advisor');
    tech = personas.as('tech');
    manager = personas.as('manager');
    locationId = context.referenceCache.locationId;
    terminalId = `ITEST-G-${context.runId}`.toUpperCase();

    skus = [];
    for (const productId of context.referenceCache.productEntityIds.slice(0, 2)) {
      const product = await call('getProductById', () => admin.catalog.productsApi.getProductById({ productId }));
      skus.push(requireField(product.sku, 'sku'));
    }
    expect(skus).toHaveLength(2);
  });

  it('G1: opens a register session on a terminal, and refuses a second while it is open', async () => {
    const session = await call('openRegisterSession', () =>
      advisor.order.registerSessionsApi.openRegisterSession({ openSessionRequest: { terminalId, locationId } }),
    );
    sessionId = requireField(session.sessionId, 'sessionId');
    expect(session).toMatchObject({ status: 'OPEN', terminalId, locationId, openedByClerkId: advisor.username });

    const current = await call('getCurrentRegisterSession', () =>
      advisor.order.registerSessionsApi.getCurrentRegisterSession({ terminalId }),
    );
    expect(current?.sessionId).toBe(sessionId);

    await expectApiError(
      advisor.order.registerSessionsApi.openRegisterSession({ openSessionRequest: { terminalId, locationId } }),
      409,
      'REGISTER_SESSION_CONFLICT',
    );
  });

  itInRoleMode('G2: a technician cannot open a register', async () => {
    await expectApiError(
      tech.order.registerSessionsApi.openRegisterSession({ openSessionRequest: { terminalId: `${terminalId}-TECH`, locationId } }),
      403,
      'ORDER_FORBIDDEN',
    );
  });

  it('G3: refuses to check out an empty cart, and a cart with no customer', async () => {
    const orderId = await openCart('G3');
    await expectApiError(
      advisor.order.salesOrdersApi.checkoutOrder({ orderId, idempotencyKey: randomUUID() }),
      422,
      'ORDER_UNPROCESSABLE',
    );
    await addItems(orderId, [1]);
    await expectApiError(
      advisor.order.salesOrdersApi.checkoutOrder({ orderId, idempotencyKey: randomUUID() }),
      422,
      'ORDER_CUSTOMER_REQUIRED',
    );
  });

  it('G4: quotes a walk-in cart with tax, and refuses checkout until the tender covers the taxed total', async () => {
    saleId = await openCart('G4');
    await addItems(saleId, [2, 1]);
    const walkIn = await call('setCartCustomer', () =>
      advisor.order.salesOrdersApi.setCartCustomer({ orderId: saleId, setCartCustomerRequest: { walkIn: true } }),
    );
    expect(walkIn.walkIn).toBe(true);

    const quoted = await call('quoteCart', () => advisor.order.salesOrdersApi.quoteCart({ orderId: saleId }));
    expect(quoted.status).toBe('QUOTED');
    expect(quoted.lines).toHaveLength(2);
    saleTotal = quoted.grandTotal ?? Number.NaN;
    // The quote prices and taxes the lines: the total is the subtotal, less discounts, plus tax.
    expect(cents(saleTotal)).toBe(cents(quoted.subtotal) - cents(quoted.discountTotal) + cents(quoted.taxTotal));
    expect(saleTotal).toBeGreaterThan(0);

    const reopened = await call('reopenQuote', () => advisor.order.salesOrdersApi.reopenQuote({ orderId: saleId }));
    expect(reopened.status).toBe('DRAFT');

    await expectApiError(
      advisor.order.salesOrdersApi.checkoutOrder({
        orderId: saleId,
        idempotencyKey: randomUUID(),
        checkoutRequest: { tenderedAmount: saleTotal - 0.01 },
      }),
      422,
      'ORDER_WALK_IN_NOT_PAID_IN_FULL',
    );
  });

  it('G5: checks the walk-in sale out and takes cash for it, giving change, and the order completes', async () => {
    const checkedOut = await call('checkoutOrder', () =>
      advisor.order.salesOrdersApi.checkoutOrder({
        orderId: saleId,
        idempotencyKey: randomUUID(),
        checkoutRequest: { tenderedAmount: saleTotal },
      }),
    );
    expect(checkedOut.status).toBe('PENDING_PAYMENT');
    expect(cents(checkedOut.grandTotal)).toBe(cents(saleTotal));
    expect(checkedOut.invoiceId).toBeTruthy();

    const tendered = Math.ceil(saleTotal) + 10;
    const tenderKey = randomUUID();
    const tender = () =>
      advisor.order.salesOrdersApi.recordCashTender({
        orderId: saleId,
        idempotencyKey: tenderKey,
        cashTenderRequest: { cashTendered: tendered, currencyCode: 'USD' },
      });
    const receipt = await call('recordCashTender', tender);
    expect(cents(receipt.amountDue)).toBe(cents(saleTotal));
    expect(cents(receipt.balanceDue)).toBe(0);
    expect(cents(receipt.changeDue)).toBe(cents(tendered) - cents(receipt.cashDue));
    saleCash = receipt.cashDue ?? Number.NaN;

    const completed = await waitFor(
      async () => {
        const order = await advisor.order.salesOrdersApi.getOrder({ orderId: saleId });
        return order.status === 'COMPLETED' ? order : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );
    expect(cents(completed.amountPaid)).toBe(cents(saleTotal));
    expect(cents(completed.balanceDue)).toBe(0);

    // The same key replays the tender: same answer, no second payment.
    const replay = await call('recordCashTender (replay)', tender);
    expect(replay.paymentIntentId).toBe(receipt.paymentIntentId);
    const after = await call('getOrder', () => advisor.order.salesOrdersApi.getOrder({ orderId: saleId }));
    expect(cents(after.amountPaid)).toBe(cents(saleTotal));
  });

  it('G6: a manager voids a sale awaiting payment, which then takes no tender', async () => {
    const orderId = await openCart('G6');
    await addItems(orderId, [1]);
    await call('setCartCustomer', () =>
      advisor.order.salesOrdersApi.setCartCustomer({ orderId, setCartCustomerRequest: { walkIn: true } }),
    );
    const quoted = await call('quoteCart', () => advisor.order.salesOrdersApi.quoteCart({ orderId }));
    await call('checkoutOrder', () =>
      advisor.order.salesOrdersApi.checkoutOrder({
        orderId,
        idempotencyKey: randomUUID(),
        checkoutRequest: { tenderedAmount: quoted.grandTotal },
      }),
    );
    const voidRequest = { orderId, voidOrderRequest: { reason: `itest G6 ${context.runId}` } };
    if (ROLE_MODE) {
      // Voiding is a manager's call: the advisor who rang the sale up may not.
      await expectApiError(advisor.order.salesOrdersApi.voidOrder(voidRequest), 403, 'ORDER_FORBIDDEN');
    }
    const voided = await call('voidOrder', () => manager.order.salesOrdersApi.voidOrder(voidRequest));
    expect(voided.status).toBe('VOIDED');

    await expectApiError(
      advisor.order.salesOrdersApi.recordCashTender({
        orderId,
        idempotencyKey: randomUUID(),
        cashTenderRequest: { cashTendered: Math.ceil(quoted.grandTotal ?? 0), currencyCode: 'USD' },
      }),
      409,
      'ORDER_INVALID_STATE_TRANSITION',
    );
  });

  itInRoleMode('G7: a service advisor cannot enter a manual price', async () => {
    const orderId = await openCart('G7');
    await expectApiError(
      advisor.order.salesOrdersApi.addCartItem({
        orderId,
        addItemRequest: { itemSku: skus[0], quantity: 1, manualPrice: 1, reasonCode: 'PRICE_MATCH' },
      }),
      403,
      'ORDER_FORBIDDEN',
    );
  });

  it('G8: records a bank drop, and the X report shows the sale, the drop and the walk-in count', async () => {
    const movement = await call('recordCashMovement', () =>
      advisor.order.registerSessionsApi.recordCashMovement({
        sessionId,
        idempotencyKey: randomUUID(),
        cashMovementRequest: { amount: BANK_DROP, currencyCode: 'USD', reason: CashMovementRequestReasonEnum.BankDrop, bagNumber: `BAG-${context.runId}` },
      }),
    );
    expect(movement).toMatchObject({ reason: 'BANK_DROP', sessionId, clerkId: advisor.username });

    const x = await waitFor(
      async () => {
        const report = await advisor.order.registerSessionsApi.getSessionXReport({ sessionId });
        return cents(report.cashSettlements) === cents(saleCash) ? report : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );
    expect(x.reportType).toBe('X');
    expect(x.movements?.map((entry) => entry.movementId)).toContain(movement.movementId);
    expect(cents(x.cashMovements)).toBe(-cents(BANK_DROP));
    expect(cents(x.theoreticalCash)).toBe(cents(x.openingFloat) + cents(saleCash) - cents(BANK_DROP));
    const clerk = x.walkInByClerk?.find((entry) => entry.clerkId === advisor.username);
    expect(clerk?.walkInOrderCount).toBeGreaterThanOrEqual(1);
  });

  it('G9: closes the session on an exact count, and the Z report agrees', async () => {
    // The day boundary: let the virtual clock pass midnight, then count the drawer when the shop opens.
    const before = await accel.now();
    const midnight = Date.UTC(before.getUTCFullYear(), before.getUTCMonth(), before.getUTCDate() + 1);
    await accel.elapseVirtual(Math.ceil((midnight - before.getTime()) / 60_000) + 1);
    const countedAt = await accel.openNow('BAY');
    expect(countedAt.toISOString().slice(0, 10)).not.toBe(before.toISOString().slice(0, 10));

    const x = await call('getSessionXReport', () => advisor.order.registerSessionsApi.getSessionXReport({ sessionId }));
    const closing = await call('beginSessionClose', () =>
      advisor.order.registerSessionsApi.beginSessionClose({ sessionId, beginCloseRequest: { countedCash: x.theoreticalCash ?? Number.NaN } }),
    );
    expect(closing.status).toBe('CLOSING');

    const closed = await call('confirmSessionClose', () => advisor.order.registerSessionsApi.confirmSessionClose({ sessionId }));
    expect(closed.status).toBe('CLOSED');
    expect(cents(closed.overShort)).toBe(0);

    const z = await call('getSessionZReport', () => advisor.order.registerSessionsApi.getSessionZReport({ sessionId }));
    expect(z).toMatchObject({ reportType: 'Z', status: 'CLOSED', sessionId });
    expect(cents(z.countedCash)).toBe(cents(x.theoreticalCash));
    expect(cents(z.cashSettlements)).toBe(cents(saleCash));

    const current = await call('getCurrentRegisterSession', () =>
      advisor.order.registerSessionsApi.getCurrentRegisterSession({ terminalId }),
    );
    expect(current).toBeFalsy();
    // Opened one virtual day, counted and closed on a later one.
    expect(z.openedAt?.toISOString().slice(0, 10)).not.toBe(closed.closedAt?.toISOString().slice(0, 10));
  }, 600_000);
});
