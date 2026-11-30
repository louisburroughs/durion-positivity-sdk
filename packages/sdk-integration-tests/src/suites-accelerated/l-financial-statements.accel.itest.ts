/*
 * ACCELERATED COPY of ../suites/l-financial-statements.itest.ts (spec: Task A6).
 *
 * Same scenarios, same assertions, same role negatives. What differs is only what
 * the accelerated clock forces:
 *
 *   - "today" is the virtual day, never `new Date()`: the entry is dated on the
 *     virtual day the suite starts on, and the month runs from that day's month;
 *   - the statements are read the next virtual day, across a day boundary, so they
 *     must carry an entry posted on an earlier day (the period from the entry's
 *     month start to the reading day).
 *
 * Keep this file and its twin in step: a change here that is not a clock or
 * calendar concern belongs in both.
 */
import { GLAccountCreateRequestAccountTypeEnum, type GLAccountResponse } from '@durion-sdk/accounting';
import { requireField } from '../harness/builders';
import { call, expectHttpError, isHttpStatus } from '../harness/http';
import { ItestConfig } from '../harness/ItestConfig';
import { loadContext, type ItestContext } from '../harness/ItestContext';
import { acceleratedFixture, type AcceleratedFixture } from './accelFixture';
import { Personas, type DomainClients } from '../harness/personas';
import { waitFor } from '../harness/waitFor';

const cents = (amount: number | undefined): number => Math.round((amount ?? Number.NaN) * 100);

/**
 * Suite L — the books at month end: a journal entry of the run's own, and the trial
 * balance, income statement and balance sheet that must carry it exactly; plus the
 * period's close readiness and hard lock, read.
 *
 * Alpha is shared and its period is tenant-wide, so every figure asserted here is
 * either an identity the statements owe whatever else posted (debits equal credits,
 * assets equal liabilities plus equity, net income is revenue less expenses) or the
 * run's own two accounts, which nothing else touches. The suite never closes a
 * period: closing alpha's month would stop every shop posting. The accelerated year
 * run closes and reopens its virtual months (monthEnd.ts).
 *
 * Personas: `admin` creates the run's accounts; `controller` (finance_books_and_close)
 * posts the entry and reads everything.
 */
describe('Suite L — journal entries and financial statements', () => {
  const AMOUNT = 125;

  let context: ItestContext;
  let accel: AcceleratedFixture;
  /** The virtual day the entry is dated on, and the one the statements are read on. */
  let entryDay: Date;
  let readingDay: Date;
  let personas: Personas;
  let admin: DomainClients;
  let controller: DomainClients;
  let expenseAccount: GLAccountResponse;
  let assetAccount: GLAccountResponse;
  let journalEntryId: string;

  const midnightOf = (at: Date): Date => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  /** The entry's day until the boundary is crossed, the reading day after it. */
  const today = (): Date => readingDay ?? entryDay;
  const monthStart = (): Date => new Date(Date.UTC(entryDay.getUTCFullYear(), entryDay.getUTCMonth(), 1));
  const periodCode = (): string => today().toISOString().slice(0, 7);

  /** An account of the run's own; codes are ####-###, so a clash with an earlier run is retried. */
  const createAccount = (first: string, type: GLAccountCreateRequestAccountTypeEnum, label: string) =>
    waitFor(
      async () => {
        try {
          return await admin.accounting.glAccountsApi.createGLAccount({
            gLAccountCreateRequest: {
              accountCode: `${first}${100 + Math.floor(Math.random() * 900)}-${100 + Math.floor(Math.random() * 900)}`,
              accountName: `Itest ${label} ${context.runId}`,
              accountType: type,
              activationDate: monthStart(),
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

  const entry = (debit: number, credit: number) =>
    controller.accounting.journalEntriesApi.createJournalEntry({
      journalEntryCreateRequest: {
        transactionDate: today(),
        description: `Suite L entry [${context.runId}]`,
        lines: [
          { glAccountId: expenseAccount.glAccountId, debitAmount: debit, description: 'Itest expense' },
          { glAccountId: assetAccount.glAccountId, creditAmount: credit, description: 'Itest asset' },
        ],
      },
    });

  beforeAll(async () => {
    context = loadContext();
    accel = await acceleratedFixture();
    entryDay = midnightOf(await accel.now());
    console.log(`[accel] suite starting on virtual ${entryDay.toISOString().slice(0, 10)} (scale ${accel.scale})`);
    personas = new Personas(ItestConfig.fromEnv());
    await personas.login();
    admin = personas.as('admin');
    controller = personas.as('controller');
    expenseAccount = await createAccount('6', GLAccountCreateRequestAccountTypeEnum.Expense, 'expense');
    assetAccount = await createAccount('1', GLAccountCreateRequestAccountTypeEnum.Asset, 'asset');
  });

  it('L1: refuses an unbalanced journal entry', async () => {
    await expectHttpError(entry(AMOUNT, AMOUNT - 1), 400, 422);
  });

  it('L2: a balanced entry is created as a draft and posted', async () => {
    const draft = await call('createJournalEntry', () => entry(AMOUNT, AMOUNT));
    journalEntryId = requireField(draft.journalEntryId ?? (draft as { id?: string }).id, 'journalEntryId');
    expect(draft.status).toBe('DRAFT');

    const posted = await call('postJournalEntry', () =>
      controller.accounting.journalEntriesApi.postJournalEntry({ journalEntryId }),
    );
    expect(posted.status).toBe('POSTED');
  });

  it('L3: the trial balance balances, and carries the entry on both of the run accounts', async () => {
    // The day boundary: the books are read the virtual day after the entry posted.
    const before = await accel.now();
    const nextMidnight = entryDay.getTime() + 86_400_000;
    await accel.elapseVirtual(Math.max(1, Math.ceil((nextMidnight - before.getTime()) / 60_000) + 1));
    readingDay = midnightOf(await accel.now());
    expect(readingDay.getTime()).toBeGreaterThan(entryDay.getTime());

    const trial = await call('generateTrialBalance', () =>
      controller.accounting.financialReportingApi.generateTrialBalance({ asOf: today() }),
    );
    expect(trial.balanced).toBe(true);
    expect(cents(trial.totalDebit)).toBe(cents(trial.totalCredit));
    const row = (account: GLAccountResponse) => trial.rows.find((line) => line.accountId === account.glAccountId);
    expect(cents(row(expenseAccount)?.totalDebit)).toBe(cents(AMOUNT));
    expect(cents(row(assetAccount)?.totalCredit)).toBe(cents(AMOUNT));
  }, 600_000);

  it("L4: the month's income statement adds up, and the run's expense lands on its computed line", async () => {
    const statement = await call('generateIncomeStatement', () =>
      controller.accounting.financialReportingApi.generateIncomeStatement({ startDate: monthStart(), endDate: today() }),
    );
    expect(cents(statement.netIncome)).toBe(cents(statement.totalRevenue) - cents(statement.totalExpenses));

    // An expense account with no statement mapping falls on IS_OTHER_EXPENSES (#2524).
    const drill = await call('drilldownToAccounts', () =>
      controller.accounting.financialReportingApi.drilldownToAccounts({
        statementLineCode: 'IS_OTHER_EXPENSES',
        startDate: monthStart(),
        endDate: today(),
      }),
    );
    const line = drill.find((account) => account.accountId === expenseAccount.glAccountId);
    expect(cents(line?.balance)).toBe(cents(AMOUNT));
  });

  it('L5: the balance sheet balances: assets equal liabilities plus equity', async () => {
    const sheet = await call('generateBalanceSheet', () =>
      controller.accounting.financialReportingApi.generateBalanceSheet({ asOfDate: today() }),
    );
    expect(sheet.balanced).toBe(true);
    expect(cents(sheet.totalAssets)).toBe(cents(sheet.totalLiabilities) + cents(sheet.totalEquity));
  });

  it("L6: the current period is open, and its close readiness and the hard lock read without closing anything", async () => {
    const periods = await call('listAccountingPeriods', () => controller.accounting.accountingPeriodsApi.listAccountingPeriods());
    const current = (Array.isArray(periods) ? periods : []).find((period) => period.periodCode === periodCode());
    expect(current?.status).toBe('OPEN');

    const readiness = await call('getAccountingPeriodCloseReadiness', () =>
      controller.accounting.accountingPeriodsApi.getAccountingPeriodCloseReadiness({ periodCode: periodCode() }),
    );
    expect(readiness.periodCode).toBe(periodCode());

    const lock = await call('getAccountingHardLockDate', () => controller.accounting.accountingPeriodsApi.getAccountingHardLockDate());
    // Nothing may be hard-locked on or after today, or this suite's own entry could not have posted.
    if (lock.hardLockDate) {
      expect(new Date(lock.hardLockDate).getTime()).toBeLessThanOrEqual(today().getTime());
    }
  });
});
