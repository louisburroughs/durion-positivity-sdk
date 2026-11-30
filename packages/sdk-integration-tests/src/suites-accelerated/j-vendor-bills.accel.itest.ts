/*
 * ACCELERATED COPY of ../suites/j-vendor-bills.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - the goods-received and invoice dates come from `accel.now()`, never `new Date()`;
 *   - the suite starts when the shop opens, like the deliveries it bills;
 *   - the matched bill waits across a virtual day boundary before J5 approves it,
 *     so the match and the approval fall on different virtual days.
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
import { randomUUID } from 'crypto';
import { ensureSeedVendor } from '@durion-sdk/seeder';
import { ExecuteAPPaymentRequestPaymentMethodEnum, type VendorBillResponse } from '@durion-sdk/accounting';
import { createCatalogProduct, type BuilderContext, type CreatedProduct } from '../harness/builders';
import { call, expectApiError } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
import { Personas, type DomainClients } from '../harness/personas';
import { receivePriced } from '../harness/stock';

/**
 * Suite J — vendor bills and AP payments: a delivery's bill from its goods-received
 * event, the vendor's invoice matched to it, the approval that posts it, the payment,
 * and the reject and void paths, with the separation of duties between them.
 *
 * The agent-QA daemon's vendor-bills and weekly-ap-run scenarios read this ground
 * every day but have never got as far as a decision, so nothing else proves it.
 *
 * Personas follow the starter roles: only `controller` (finance_books_and_close)
 * holds the AP approvals, and `admin` (full_access) is the other person AP needs —
 * it records and matches the bills and pays them, because the policy refuses a
 * creator's approval and an approver's payment (`AP_ALLOW_CREATOR_APPROVAL` and
 * `AP_ALLOW_APPROVER_PAYMENT` are false; the clerk limit is 0, so every bill is
 * `OVER_LIMIT`, which the controller's `approve_over_limit` covers).
 */
describe('Suite J — vendor bills and AP payments', () => {
  const QUANTITY = 4;
  const UNIT_COST_MINOR = 2_500;
  const UNIT_PRICE = UNIT_COST_MINOR / 100;
  const TOTAL = QUANTITY * UNIT_PRICE;

  let config: ItestConfig;
  let context: ItestContext;
  let accel: AcceleratedFixture;
  let personas: Personas;
  let admin: DomainClients;
  let parts: DomainClients;
  let manager: DomainClients;
  let controller: DomainClients;
  let ctx: BuilderContext;
  let vendorId: string;

  /** The bill J1-J7 take from delivery to payment. */
  let bill: VendorBillResponse;
  let goodsReceivedEventId: string;
  let product: CreatedProduct;
  let invoiceReference: string;

  interface ReceivedBill {
    bill: VendorBillResponse;
    product: CreatedProduct;
    eventId: string;
  }

  /** A delivery received into stock, then its bill from the goods-received event. */
  const receiveAndBill = async (suffix: string): Promise<ReceivedBill> => {
    const received = await createCatalogProduct(admin, ctx, suffix);
    const receipt = await receivePriced(parts, manager, ctx, {
      locationId: context.referenceCache.locationId,
      vendorId,
      skus: [received.productEntityId],
      quantity: QUANTITY,
      unitCostMinor: UNIT_COST_MINOR,
    });
    const eventId = randomUUID();
    const receivedDate = await accel.now();
    const created = await call('createVendorBillFromGoodsReceived', () =>
      admin.accounting.vendorBillApi.createVendorBillFromGoodsReceived({
        goodsReceivedEvent: {
          eventId,
          organizationId: config.tenant.id,
          vendorId,
          purchaseOrderId: receipt.purchaseOrderId,
          deliveryReference: `DLV-${suffix}-${context.runId}`,
          receivedDate,
          lineItems: [
            { productId: received.productEntityId, description: received.name, quantity: QUANTITY, unitPrice: UNIT_PRICE, isInventoryItem: true },
          ],
        },
      }),
    );
    return { bill: created, product: received, eventId };
  };

  const matchInvoice = async (received: CreatedProduct, reference: string) => {
    const invoiceDate = await accel.now();
    return call('matchVendorInvoice', () =>
      admin.accounting.vendorBillApi.matchVendorInvoice({
        vendorInvoiceReceivedEvent: {
          eventId: randomUUID(),
          organizationId: config.tenant.id,
          vendorId,
          invoiceReference: reference,
          invoiceDate,
          lineItems: [{ productId: received.productEntityId, description: received.name, quantity: QUANTITY, unitPrice: UNIT_PRICE }],
        },
      }),
    );
  };

  const read = (billId: string) =>
    call('getVendorBillById', () => admin.accounting.vendorBillApi.getVendorBillById({ billId }));

  const checkOf = (subject: VendorBillResponse, code: string) => subject.checks.find((check) => check.code === code);

  const approve = (as: DomainClients, billId: string) =>
    as.accounting.vendorBillApi.approveVendorBill({
      billId,
      vendorBillApproveRequest: { justification: `Suite J approval [${context.runId}]` },
    });

  const pay = (as: DomainClients, billId: string, paymentRef: string, bankAccountId: string) =>
    as.accounting.apPaymentsApi.executeApPayment({
      idempotencyKey: randomUUID(),
      executeAPPaymentRequest: {
        vendorId,
        currency: 'USD',
        grossAmount: TOTAL,
        paymentMethod: ExecuteAPPaymentRequestPaymentMethodEnum.Ach,
        paymentRef,
        bankAccountId,
        allocations: [{ vendorBillId: billId, appliedAmount: TOTAL }],
      },
    });

  const payFromAccount = async (): Promise<string> => {
    const accounts = await call('listApPayFromAccounts', () => admin.accounting.apPaymentsApi.listApPayFromAccounts());
    const id = accounts.defaultBankAccountId ?? accounts.accounts?.[0]?.bankAccountId;
    expect(id).toBeTruthy();
    return id as string;
  };

  beforeAll(async () => {
    config = ItestConfig.fromEnv();
    context = loadContext();
    accel = await acceleratedFixture();
    const openedAt = await accel.openNow('BAY');
    console.log(`[accel] suite starting at virtual ${openedAt.toISOString()} (scale ${accel.scale})`);
    personas = new Personas(config);
    await personas.login();
    admin = personas.as('admin');
    parts = personas.as('parts');
    manager = personas.as('manager');
    controller = personas.as('controller');
    vendorId = await ensureSeedVendor(admin.supplier.supplierVendorsApi);
    ctx = { runId: context.runId, refs: context.referenceCache } as BuilderContext;
    invoiceReference = `INV-J-${context.runId}`;
  });

  it("J1: a delivery's goods-received event makes a bill waiting for the vendor's invoice; a replay returns the same bill", async () => {
    const received = await receiveAndBill('J1');
    bill = received.bill;
    product = received.product;
    goodsReceivedEventId = received.eventId;
    expect(bill).toMatchObject({ status: 'PENDING_RECEIPT_MATCH', channel: 'GOODS_RECEIPT', vendorId, totalAmount: TOTAL, openAmount: TOTAL });
    expect(checkOf(bill, 'MATCHED_TO_DELIVERY')).toMatchObject({ outcome: 'FAIL', args: { reason: 'INVOICE_NOT_MATCHED' } });

    const byEvent = await call('getVendorBillByOriginEventId', () =>
      admin.accounting.vendorBillApi.getVendorBillByOriginEventId({ eventId: goodsReceivedEventId }),
    );
    expect(byEvent.vendorBillId).toBe(bill.vendorBillId);
  });

  it('J2: refuses to approve a goods-receipt bill no invoice has been matched to', async () => {
    // The status guard answers first: a bill still waiting for its invoice is not in review.
    const refusal = await expectApiError(approve(controller, bill.vendorBillId), 409, 'AP_BILL_NOT_APPROVABLE');
    expect(refusal.message).toContain('PENDING_RECEIPT_MATCH');
  });

  it("J3: the vendor's invoice matches the delivery (HIGH) and sends the bill for approval", async () => {
    bill = await matchInvoice(product, invoiceReference);
    expect(bill.vendorBillId).toBeTruthy();
    bill = await read(bill.vendorBillId);
    expect(bill).toMatchObject({ status: 'AWAITING_APPROVAL', billNumber: invoiceReference, totalAmount: TOTAL });
    expect(bill.approval).toMatchObject({ submittedBy: 'SYSTEM', requiredTier: 'OVER_LIMIT' });
    expect(bill.match).toMatchObject({ confidence: 'HIGH_CONFIDENCE', withinTolerance: true });
    expect(checkOf(bill, 'MATCHED_TO_DELIVERY')?.outcome).toBe('PASS');
    expect(checkOf(bill, 'WITHIN_PRICE_TOLERANCE')?.outcome).toBe('PASS');
  });

  it('J4: the person who recorded the bill cannot approve it', async () => {
    const offered = bill.availableActions.find((action) => action.action === 'APPROVE');
    expect(offered).toMatchObject({ allowed: false, blockedReason: 'AP_BILL_SELF_APPROVAL' });
    await expectApiError(approve(admin, bill.vendorBillId), 403, 'AP_BILL_SELF_APPROVAL');
  });

  it('J5: the controller approves it, and the approval posts it', async () => {
    // The day boundary: the matched bill waits past midnight and is approved the next open day.
    const matchedAt = await accel.now();
    const midnight = Date.UTC(matchedAt.getUTCFullYear(), matchedAt.getUTCMonth(), matchedAt.getUTCDate() + 1);
    await accel.elapseVirtual(Math.ceil((midnight - matchedAt.getTime()) / 60_000) + 1);
    const approvingAt = await accel.openNow('BAY');
    expect(approvingAt.toISOString().slice(0, 10)).not.toBe(matchedAt.toISOString().slice(0, 10));

    bill = await call('approveVendorBill', () => approve(controller, bill.vendorBillId));
    expect(bill.status).toBe('APPROVED');
    expect(bill.approval).toMatchObject({ approvedBy: controller.username, approvedByKind: 'PERSON' });
    expect(bill.journalEntryId).toBeTruthy();
    expect(bill.openAmount).toBe(TOTAL);
    expect(bill.approval?.approvedAt?.toISOString().slice(0, 10)).not.toBe(matchedAt.toISOString().slice(0, 10));
  }, 600_000);

  it('J6: the approver cannot pay the bill they approved', async () => {
    const bankAccountId = await payFromAccount();
    const refusal = await expectApiError(
      pay(controller, bill.vendorBillId, `PAY-J6-${context.runId}`, bankAccountId),
      403,
      'AP_PAYMENT_SELF_APPROVED_BILL',
    );
    expect(refusal.message).toBeTruthy();
    expect((await read(bill.vendorBillId)).openAmount).toBe(TOTAL);
  });

  // Alpha's AP gateway is the Stripe adapter without a working key (compose defaults
  // PAYMENT_GATEWAY_PROVIDER to stripe), so every AP payment answers 500 PAYMENT_GATEWAY_FAILURE and
  // stays GATEWAY_PENDING (durion-positivity-backend#4343). Marked failing until alpha runs a gateway
  // that answers (provider=local, backend #2642); then drop `.failing`.
  it.failing('J7: another person pays it, and the bill is settled', async () => {
    const bankAccountId = await payFromAccount();
    const payment = await call('executeApPayment', () => pay(admin, bill.vendorBillId, `PAY-J7-${context.runId}`, bankAccountId));
    expect(payment.allocations?.map((allocation) => allocation.vendorBillId)).toContain(bill.vendorBillId);
    const settled = await read(bill.vendorBillId);
    expect(settled.openAmount).toBe(0);
  });

  it('J8: the controller rejects a matched bill; nothing posts', async () => {
    const received = await receiveAndBill('J8');
    await matchInvoice(received.product, `INV-J8-${context.runId}`);
    const rejected = await call('rejectVendorBill', () =>
      controller.accounting.vendorBillApi.rejectVendorBill({
        billId: received.bill.vendorBillId,
        vendorBillRejectRequest: { reason: `Suite J rejection [${context.runId}]` },
      }),
    );
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.journalEntryId).toBeFalsy();
    await expectApiError(approve(controller, received.bill.vendorBillId), 409, 'AP_BILL_NOT_APPROVABLE');
  });

  it('J9: a receipt no invoice will match is voided unmatched; nothing posts', async () => {
    const received = await receiveAndBill('J9');
    const voided = await call('voidVendorBill', () =>
      controller.accounting.vendorBillApi.voidVendorBill({
        billId: received.bill.vendorBillId,
        vendorBillVoidRequest: { reason: `Suite J unmatched void [${context.runId}]` },
      }),
    );
    expect(voided.status).toBe('VOIDED');
    expect(voided.journalEntryId).toBeFalsy();
  });

  it('J10: voiding an approved, unpaid bill reverses its entry', async () => {
    const received = await receiveAndBill('J10');
    await matchInvoice(received.product, `INV-J10-${context.runId}`);
    const approved = await call('approveVendorBill', () => approve(controller, received.bill.vendorBillId));
    expect(approved.status).toBe('APPROVED');

    const voided = await call('voidVendorBill', () =>
      controller.accounting.vendorBillApi.voidVendorBill({
        billId: received.bill.vendorBillId,
        vendorBillVoidRequest: { reason: `Suite J approved void [${context.runId}]` },
      }),
    );
    expect(voided.status).toBe('VOIDED');
    expect(voided.posting?.reversalReference).toBeTruthy();
  });
});
