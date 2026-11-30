/* tslint:disable */
/* eslint-disable */
export * from './runtime';
export * from './apis/index';
export * from './models/index';
export { AccountingEventWorkflow } from './workflows/accountingEventWorkflow';

import { DurionSdkConfig, SdkHttpClient } from '@durion-sdk/transport';
import { Configuration } from './runtime';
import { JournalEntriesApi } from './apis/JournalEntriesApi';
import { GLAccountsApi } from './apis/GLAccountsApi';
import { FinancialReportingApi } from './apis/FinancialReportingApi';
import { AccountingEventsApi } from './apis/AccountingEventsApi';
import { AccountingPeriodsApi } from './apis/AccountingPeriodsApi';
import { VendorBillAPIApi } from './apis/VendorBillAPIApi';
import { APPaymentsApi } from './apis/APPaymentsApi';
import { APApprovalPolicyApi } from './apis/APApprovalPolicyApi';
import { BankAccountsApi } from './apis/BankAccountsApi';
import { BankStatementsApi } from './apis/BankStatementsApi';
import { BankReconciliationApi } from './apis/BankReconciliationApi';
import { BankDepositsApi } from './apis/BankDepositsApi';
import { BankTransactionsApi } from './apis/BankTransactionsApi';
import { CashPositionApi } from './apis/CashPositionApi';

export function createAccountingClient(config: DurionSdkConfig) {
  const httpClient = new SdkHttpClient(config);
  const configuration = new Configuration({
    basePath: config.baseUrl,
    fetchApi: async (url: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const method = (init?.method ?? 'GET').toUpperCase();
      const mergedHeaders = new Headers(init?.headers);
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : (url as Request).url;
      const sdkHeaders = await httpClient.buildRequestHeaders(method, {
        url: urlStr,
        idempotencyKey: mergedHeaders.get('Idempotency-Key') ?? undefined,
      });
      Object.entries(sdkHeaders).forEach(([key, value]) => {
        mergedHeaders.set(key, value);
      });
      return fetch(url, { ...init, headers: mergedHeaders });
    },
  });
  return {
    journalEntriesApi: new JournalEntriesApi(configuration),
    glAccountsApi: new GLAccountsApi(configuration),
    financialReportingApi: new FinancialReportingApi(configuration),
    accountingEventsApi: new AccountingEventsApi(configuration),
    accountingPeriodsApi: new AccountingPeriodsApi(configuration),
    // Payables and cash: vendor bills through approval to payment, and the bank side.
    vendorBillApi: new VendorBillAPIApi(configuration),
    apPaymentsApi: new APPaymentsApi(configuration),
    apApprovalPolicyApi: new APApprovalPolicyApi(configuration),
    bankAccountsApi: new BankAccountsApi(configuration),
    bankStatementsApi: new BankStatementsApi(configuration),
    bankReconciliationApi: new BankReconciliationApi(configuration),
    bankDepositsApi: new BankDepositsApi(configuration),
    bankTransactionsApi: new BankTransactionsApi(configuration),
    cashPositionApi: new CashPositionApi(configuration),
  };
}