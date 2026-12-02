/*
 * ACCELERATED COPY of ../suites/k-bank.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - every business date (activation, opening balance, deposit, statement) is
 *     counted from the virtual day the suite starts on, never `new Date()`;
 *   - the register runs only while the shop is open;
 *   - the bank's statement arrives across a virtual day boundary, the morning
 *     after the deposit, before K5 enters it.
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
import { randomUUID } from 'crypto';
import {
  GLAccountCreateRequestAccountSubtypeEnum,
  GLAccountCreateRequestAccountTypeEnum,
  ReconciliationAdjustmentRequestTypeEnum,
} from '@durion-sdk/accounting';
import { CashMovementRequestReasonEnum } from '@durion-sdk/order';
import { requireField } from '../harness/builders';
import { call, expectApiError, expectHttpError, isHttpStatus } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
import { Personas, type DomainClients } from '../harness/personas';
import { waitFor } from '../harness/waitFor';

const cents = (amount: number | undefined): number => Math.round((amount ?? Number.NaN) * 100);

/**
 * The deposit and opening-balance endpoints declare no response schema, so the
 * generated client types their answers as `object`; these are the fields read here.
 */
interface DepositView {
  depositId?: string;
  status?: string;
  bankGlAccountId?: string;
  depositSlipReference?: string;
  amount?: number;
  expectedCash?: number;
  clearingNet?: number;
  journalEntryId?: string;
}
interface OpeningBalanceView {
  statementBalance?: number;
  bookBalance?: number;
  journalEntryId?: string;
}

/**
 * Suite K — the bank: drawer cash deposited, the bank's statement entered, and the
 * account reconciled to it.
 *
 * Everything happens on a bank account of the run's own (a reconcilable BANK_CASH
 * GL account with a bank profile and an opening balance), so the reconciliation
 * sees only this run's entries: alpha's shared Cash account carries every shop's
 * and the agent-QA daemon's traffic, and no statement could be written for it here.
 *
 * The cash comes from a register session on the run's own terminal: one walk-in
 * sale, dropped to the bank in full and closed on an exact count, so the deposit
 * balances with no over/short. The statement carries that deposit and a bank
 * service charge the books do not have; the reconciliation matches the one and
 * books the other as an adjustment.
 *
 * Personas: `admin` (full_access) creates the account, enters the statement and
 * prepares the reconciliation; `controller` (finance_books_and_close) records and
 * reverses the deposits and approves the reconciliation; `advisor` runs the register.
 */
describe('Suite K — bank deposits, statements and reconciliation', () => {
  const OPENING_BALANCE = 1_000;
  const BANK_FEE = 12.5;

  let context: ItestContext;
  let accel: AcceleratedFixture;
  /** The virtual instant the suite started: the deposit's day. */
  let virtualStart: Date;
  let personas: Personas;
  let admin: DomainClients;
  let advisor: DomainClients;
  let controller: DomainClients;
  let locationId: string;

  let bankAccountId: string;
  let sessionId: string;
  /** The cash the session took and dropped: what the deposit carries. */
  let sessionCash: number;
  let depositId: string;
  let slipReference: string;
  let statementId: string;
  let reconciliationId: string;

  const day = (offset: number): Date =>
    new Date(Date.UTC(virtualStart.getUTCFullYear(), virtualStart.getUTCMonth(), virtualStart.getUTCDate() + offset));

  const recordDeposit = async (slip: string): Promise<DepositView> =>
    controller.accounting.bankDepositsApi.recordBankDeposit({
      idempotencyKey: randomUUID(),
      depositRecordRequest: {
        bankGlAccountId: bankAccountId,
        currencyCode: 'USD',
        depositDate: day(0),
        sessionIds: new Set([sessionId]),
        depositSlipReference: slip,
      },
    }) as Promise<DepositView>;

  const reconciliation = () =>
    call('getReconciliation', () => admin.accounting.bankReconciliationApi.getReconciliation({ reconciliationId }));

  beforeAll(async () => {
    context = loadContext();
    accel = await acceleratedFixture();
    // The gate, applied once per suite: the cash comes from a register, which opens with the shop.
    virtualStart = await accel.openNow('BAY');
    console.log(`[accel] suite starting at virtual ${virtualStart.toISOString()} (scale ${accel.scale})`);
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    admin = personas.as('admin');
    advisor = personas.as('advisor');
    controller = personas.as('controller');
    locationId = context.referenceCache.locationId;
  });

  it('K1: a reconcilable bank account of the run, with its profile and opening balance on the books', async () => {
    // Codes are ####-###; a clash with an earlier run's account is retried with another.
    const account = await waitFor(
      async () => {
        try {
          return await admin.accounting.glAccountsApi.createGLAccount({
            gLAccountCreateRequest: {
              accountCode: `10${10 + Math.floor(Math.random() * 90)}-${100 + Math.floor(Math.random() * 900)}`,
              accountName: `Itest bank ${context.runId}`,
              accountType: GLAccountCreateRequestAccountTypeEnum.Asset,
              accountSubtype: GLAccountCreateRequestAccountSubtypeEnum.BankCash,
              activationDate: day(-3),
              reconcilable: true,
            },
          });
        } catch (error) {
          if (isHttpStatus(error, 409)) {
            return undefined;
          }
          throw error;
        }
      },
      { timeoutMs: 10_000, intervalMs: 100 },
    );
    bankAccountId = requireField(account.glAccountId, 'glAccountId');
    expect(account).toMatchObject({ accountSubtype: 'BANK_CASH', reconcilable: true, status: 'ACTIVE' });

    await call('setBankAccountProfile', () =>
      admin.accounting.bankAccountsApi.setBankAccountProfile({
        glAccountId: bankAccountId,
        bankAccountProfileRequest: { currency: 'USD', bankName: 'Itest Bank', accountMask: '0042' },
      }),
    );
    const opening: OpeningBalanceView = await call('establishBankOpeningBalance', () =>
      admin.accounting.bankAccountsApi.establishBankOpeningBalance({
        glAccountId: bankAccountId,
        idempotencyKey: randomUUID(),
        bankOpeningBalanceRequest: {
          asOfDate: day(-2),
          currencyCode: 'USD',
          statementBalance: OPENING_BALANCE,
          justification: `Opening balance of the run's bank account [${context.runId}]`,
        },
      }),
    );
    expect(opening).toMatchObject({ statementBalance: OPENING_BALANCE, bookBalance: OPENING_BALANCE });
    expect(opening.journalEntryId).toBeTruthy();
  });

  it("K2: a register session's cash, dropped in full and closed on an exact count, waits to be deposited", async () => {
    const terminalId = `ITEST-K-${context.runId}`.toUpperCase();
    const session = await call('openRegisterSession', () =>
      advisor.order.registerSessionsApi.openRegisterSession({ openSessionRequest: { terminalId, locationId } }),
    );
    sessionId = requireField(session.sessionId, 'sessionId');

    const product = await call('getProductById', () =>
      admin.catalog.productsApi.getProductById({ productId: context.referenceCache.productEntityIds[0] }),
    );
    const cart = await call('createCart', () =>
      advisor.order.salesOrdersApi.createCart({ createCartRequest: { clerkId: advisor.username, terminalId, locationId } }),
    );
    const orderId = requireField(cart.orderId, 'orderId');
    await call('addCartItem', () =>
      advisor.order.salesOrdersApi.addCartItem({ orderId, addItemRequest: { itemSku: requireField(product.sku, 'sku'), quantity: 2 } }),
    );
    await call('setCartCustomer', () =>
      advisor.order.salesOrdersApi.setCartCustomer({ orderId, setCartCustomerRequest: { walkIn: true } }),
    );
    const quoted = await call('quoteCart', () => advisor.order.salesOrdersApi.quoteCart({ orderId }));
    const total = quoted.grandTotal ?? Number.NaN;
    await call('checkoutOrder', () =>
      advisor.order.salesOrdersApi.checkoutOrder({ orderId, idempotencyKey: randomUUID(), checkoutRequest: { tenderedAmount: total } }),
    );
    const tender = await call('recordCashTender', () =>
      advisor.order.salesOrdersApi.recordCashTender({
        orderId,
        idempotencyKey: randomUUID(),
        cashTenderRequest: { cashTendered: total, currencyCode: 'USD' },
      }),
    );
    sessionCash = tender.cashDue ?? Number.NaN;
    // The tender reaches the drawer at once (backend #4463), but the order
    // completes only when the settled payment fact arrives; until then the
    // session refuses to close with SESSION_CLOSE_BLOCKED (PENDING_PAYMENT).
    await waitFor(
      async () => {
        const order = await advisor.order.salesOrdersApi.getOrder({ orderId });
        return order.status === 'COMPLETED' ? order : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );

    slipReference = `SLIP-${context.runId}`;
    await call('recordCashMovement', () =>
      advisor.order.registerSessionsApi.recordCashMovement({
        sessionId,
        idempotencyKey: randomUUID(),
        cashMovementRequest: {
          amount: sessionCash,
          currencyCode: 'USD',
          reason: CashMovementRequestReasonEnum.BankDrop,
          bagNumber: `BAG-K-${context.runId}`,
        },
      }),
    );
    const x = await waitFor(
      async () => {
        const report = await advisor.order.registerSessionsApi.getSessionXReport({ sessionId });
        return cents(report.cashSettlements) === cents(sessionCash) ? report : undefined;
      },
      { timeoutMs: 60_000, intervalMs: 1_000 },
    );
    await call('beginSessionClose', () =>
      advisor.order.registerSessionsApi.beginSessionClose({ sessionId, beginCloseRequest: { countedCash: x.theoreticalCash ?? Number.NaN } }),
    );
    const closed = await call('confirmSessionClose', () => advisor.order.registerSessionsApi.confirmSessionClose({ sessionId }));
    expect(cents(closed.overShort)).toBe(0);

    // The undeposited session is written when pos-accounting consumes the session's close fact.
    const listed = await waitFor(
      async () => {
        try {
          return await controller.accounting.bankDepositsApi.listUndepositedSessions({ sessionId: [sessionId], bankGlAccountId: bankAccountId });
        } catch (error) {
          if (isHttpStatus(error, 400)) {
            return undefined;
          }
          throw error;
        }
      },
      { timeoutMs: 90_000, intervalMs: 2_000 },
    );
    expect(JSON.stringify(listed)).toContain(sessionId);
  });

  it('K3: deposits the session to the run account, balanced, and refuses to deposit it twice', async () => {
    const deposit = await call('recordBankDeposit', () => recordDeposit(slipReference));
    depositId = requireField(deposit.depositId, 'depositId');
    expect(deposit).toMatchObject({ status: 'RECORDED', bankGlAccountId: bankAccountId, depositSlipReference: slipReference });
    expect(cents(deposit.amount)).toBe(cents(sessionCash));
    expect(cents(deposit.expectedCash)).toBe(cents(sessionCash));
    expect(cents(deposit.clearingNet)).toBe(0);
    expect(deposit.journalEntryId).toBeTruthy();

    await expectApiError(recordDeposit(`${slipReference}-AGAIN`), 409, 'DEPOSIT_SESSION_ALREADY_DEPOSITED');
  });

  it('K4: a reversed deposit returns its session, which is then deposited again', async () => {
    const reversed: DepositView = await call('reverseBankDeposit', () =>
      controller.accounting.bankDepositsApi.reverseBankDeposit({
        depositId,
        idempotencyKey: randomUUID(),
        depositReversalRequest: { reason: `Suite K: slip keyed against the wrong bag [${context.runId}]` },
      }),
    );
    expect(reversed.status).toBe('REVERSED');

    const again = await waitFor(
      async () => {
        try {
          return await recordDeposit(slipReference);
        } catch (error) {
          if (isHttpStatus(error, 409)) {
            return undefined;
          }
          throw error;
        }
      },
      { timeoutMs: 30_000, intervalMs: 1_000 },
    );
    expect(again.status).toBe('RECORDED');
    expect(again.depositId).not.toBe(depositId);
    depositId = requireField(again.depositId, 'depositId');
    const read: DepositView = await call('getBankDeposit', () => controller.accounting.bankDepositsApi.getBankDeposit({ depositId }));
    expect(read.status).toBe('RECORDED');
  });

  it("K5: enters the bank's statement, and refuses one whose lines do not add up to its closing balance", async () => {
    // The day boundary: the statement covering the deposit day arrives the next open morning.
    const midnight = day(1).getTime();
    const before = await accel.now();
    await accel.elapseVirtual(Math.max(1, Math.ceil((midnight - before.getTime()) / 60_000) + 1));
    const arrivedAt = await accel.openNow('BAY');
    expect(arrivedAt.getTime()).toBeGreaterThanOrEqual(midnight);

    const statement = (closingBalance: number) =>
      admin.accounting.bankStatementsApi.createBankStatement({
        idempotencyKey: randomUUID(),
        bankStatementCreateRequest: {
          glAccountId: bankAccountId,
          currency: 'USD',
          gapAcknowledgement: `First statement of the run's bank account [${context.runId}]`,
          statement: {
            startDate: day(-1),
            endDate: day(0),
            openingBalance: OPENING_BALANCE,
            closingBalance,
            statementRef: `STMT-${context.runId}`,
          },
          transactions: [
            { date: day(0), description: 'Branch deposit', reference: slipReference, credit: sessionCash },
            { date: day(0), description: 'Monthly service charge', debit: BANK_FEE },
          ],
        },
      });

    const closing = (cents(OPENING_BALANCE) + cents(sessionCash) - cents(BANK_FEE)) / 100;
    await expectHttpError(statement(closing + 1), 400, 422);

    const committed = await call('createBankStatement', () => statement(closing));
    statementId = requireField(committed.statementId, 'statementId');
    expect(committed).toMatchObject({ status: 'COMMITTED', bankTransactionCount: 2 });
    expect(cents(committed.closingBalance)).toBe(cents(closing));
  }, 600_000);

  it('K6: the reconciliation matches the deposit to the bank line, and the bank charge is the one difference', async () => {
    const opened = await call('createReconciliation', () =>
      admin.accounting.bankReconciliationApi.createReconciliation({
        idempotencyKey: randomUUID(),
        reconciliationCreateRequest: { glAccountId: bankAccountId, statementId },
      }),
    );
    reconciliationId = requireField(opened.reconciliationId, 'reconciliationId');
    expect(opened.status).toBe('IN_PROGRESS');
    expect(cents(opened.difference)).toBe(-cents(BANK_FEE));

    const auto = await call('autoMatchReconciliation', () =>
      admin.accounting.bankReconciliationApi.autoMatchReconciliation({ reconciliationId }),
    );
    expect(auto.proposedCount).toBe(1);

    const review = await call('getReconciliationReview', () =>
      admin.accounting.bankReconciliationApi.getReconciliationReview({ reconciliationId }),
    );
    const proposed = review.evidence?.matches?.find((match) => match.state === 'PROPOSED');
    expect(proposed?.reasons).toEqual(expect.arrayContaining(['EXACT_AMOUNT', 'REFERENCE_MATCH']));
    expect(cents(proposed?.bankTotal)).toBe(cents(sessionCash));

    await call('acceptReconciliationMatch', () =>
      admin.accounting.bankReconciliationApi.acceptReconciliationMatch({
        reconciliationId,
        matchId: requireField(proposed?.matchId, 'matchId'),
      }),
    );
    const after = await reconciliation();
    expect(after.countUnexplainedLedger).toBe(0);
    expect(after.countUnexplainedBank).toBe(1);
  });

  it('K7: refuses to submit while the charge is unexplained; booked as an adjustment, the reconciliation balances', async () => {
    await expectApiError(
      admin.accounting.bankReconciliationApi.submitReconciliation({ reconciliationId }),
      422,
      'RECONCILIATION_NOT_BALANCED',
    );

    const fees = await call('listBankTransactions', () =>
      admin.accounting.bankTransactionsApi.listBankTransactions({ glAccountId: bankAccountId, unexplainedOnly: true }),
    );
    const fee = fees.transactions.find((line) => cents(Math.abs(line.signedAmount ?? 0)) === cents(BANK_FEE));
    await call('addReconciliationAdjustment', () =>
      admin.accounting.bankReconciliationApi.addReconciliationAdjustment({
        reconciliationId,
        idempotencyKey: randomUUID(),
        reconciliationAdjustmentRequest: {
          type: ReconciliationAdjustmentRequestTypeEnum.BankFee,
          // A bank fee only ever reduces cash, so its amount is signed negative.
          amount: -BANK_FEE,
          bankTransactionId: fee?.bankTransactionId,
          transactionDate: day(0),
          description: 'Monthly service charge',
          justification: `Bank service charge on the statement [${context.runId}]`,
        },
      }),
    );
    const balanced = await reconciliation();
    expect(cents(balanced.difference)).toBe(0);
    expect(balanced.countUnexplainedBank).toBe(0);
  });

  it('K8: submitted by its preparer, finalized by a second person', async () => {
    const submitted = await call('submitReconciliation', () =>
      admin.accounting.bankReconciliationApi.submitReconciliation({ reconciliationId }),
    );
    expect(submitted.status).not.toBe('IN_PROGRESS');

    await expectHttpError(admin.accounting.bankReconciliationApi.finalizeReconciliation({ reconciliationId }), 403, 409, 422);

    const finalized = await call('finalizeReconciliation', () =>
      controller.accounting.bankReconciliationApi.finalizeReconciliation({ reconciliationId }),
    );
    expect(finalized.status).toBe('FINALIZED');
  });
});
