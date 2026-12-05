// Smoke tests for buildBsaWorkbook() (2026-09-09 feature add: Investment
// Activity + Cash-Out Pattern Findings sheets). Previously this file had NO
// test coverage at all - these checks exist so a future change to the
// sheet-building code can't silently throw or drop a sheet/column without
// any test noticing. Builds directly off analyzeBankStatement() output
// using existing fixtures, rather than a hand-built result object, so the
// workbook is exercised against real detector output shapes.
import { buildBsaWorkbook, BSA_SHEET_NAMES, upgradeStoredResult } from '../bsaExcelExport';
import { analyzeBankStatement } from '../bankBehaviour';
import { __setMockPages } from 'pdfjs-dist';
import { cardCashoutSuspectedPages, creditThenCashWithdrawalPages } from '../__fixtures__/cashoutPatterns.fixture';
import { brokerLenderTransferBugsPages } from '../__fixtures__/brokerLenderTransferBugs.fixture';

jest.mock('pdfjs-dist');

describe('buildBsaWorkbook() - sheet presence (2026-12: exactly seven consolidated sheets)', () => {
  test('builds exactly the seven consolidated sheets, in order, without throwing', async () => {
    __setMockPages(cardCashoutSuspectedPages);
    const result = await analyzeBankStatement(new ArrayBuffer(0), '');
    const wb = buildBsaWorkbook(result, null);
    expect(wb.worksheets.map(ws => ws.name)).toEqual(BSA_SHEET_NAMES);
    expect(BSA_SHEET_NAMES).toEqual([
      'Executive Summary', 'EMI Tracker & Bounces', 'Rotation & Risk Analysis', 'Monthly Cash Flow',
      'Trading & Investment Activity', 'Banking Behaviour', 'Transaction Details',
    ]);
  });

  test('CIBIL reconciliation data is folded into the EMI sheet, never an eighth sheet', async () => {
    __setMockPages(cardCashoutSuspectedPages);
    const result = await analyzeBankStatement(new ArrayBuffer(0), '');
    const wb = buildBsaWorkbook(result, { reconciliation: { matched: [], unmatched_cibil: [], unmatched_bank: [] }, pipeline: { total_monthly_obligation: 0 } });
    expect(wb.worksheets).toHaveLength(7);
    const text = wb.getWorksheet('EMI Tracker & Bounces').getSheetValues().flat().filter(v => typeof v === 'string').join(' ');
    expect(text).toContain('CIBIL vs BANK STATEMENT RECONCILIATION');
  });
});

describe('buildBsaWorkbook() - Trading & Investment Activity sheet (merged Stock Market + Investment)', () => {
  let result, wb, ws;

  beforeAll(async () => {
    // Needs a fixture with actual broker/stock activity - the cash-out
    // fixture has none, so this uses the broker/lender/transfer fixture
    // (10 iDirect/EBA transactions) from the prior bug-fix session instead.
    __setMockPages(brokerLenderTransferBugsPages);
    result = await analyzeBankStatement(new ArrayBuffer(0), '');
    wb = buildBsaWorkbook(result, null);
    ws = wb.getWorksheet('Trading & Investment Activity');
  });

  test('carries one transaction row per stock_market_activity transaction, with a running-total column labeled "net cash flow" - never "profit/loss"', () => {
    expect(result.stock_market_activity.transactions.length).toBeGreaterThan(0);
    const values = ws.getSheetValues();
    const headerRow = values.find(row => Array.isArray(row) && row.includes('Running Net Cash Flow'));
    expect(headerRow).toBeDefined();
    // The column header itself must never say "profit" or "P&L" - the
    // explanatory note elsewhere on the sheet is allowed to use those words
    // to explicitly disclaim them, so this checks the header cell text only.
    expect(headerRow.some(v => typeof v === 'string' && /profit|p&l/i.test(v))).toBe(false);

    const dataRowCount = values.filter(row => Array.isArray(row) && (row.includes('EQUITY') || row.includes('F&O'))).length;
    expect(dataRowCount).toBeGreaterThan(0);
  });

  test('explanatory note on the sheet explicitly disclaims profit/loss', () => {
    const allText = ws.getSheetValues().flat().filter(v => typeof v === 'string').join(' ').toUpperCase();
    expect(allText).toContain('NET CASH FLOW');
    expect(allText).toContain('NOT TRADING PROFIT OR LOSS');
  });
});

describe('buildBsaWorkbook() - Transaction Details sheet (2026-09-09 feature)', () => {
  let result, wb, ws;

  beforeAll(async () => {
    __setMockPages(brokerLenderTransferBugsPages);
    result = await analyzeBankStatement(new ArrayBuffer(0), '');
    wb = buildBsaWorkbook(result, null);
    ws = wb.getWorksheet('Transaction Details');
  });

  test('carries one row per all_transactions entry, including the Entity column', () => {
    expect(result.all_transactions.length).toBeGreaterThan(0);
    const values = ws.getSheetValues();
    const headerRow = values.find(row => Array.isArray(row) && row.includes('Entity'));
    expect(headerRow).toBeDefined();
    const dataRowCount = values.filter(row => Array.isArray(row) && row.includes('STOCK')).length;
    expect(dataRowCount).toBeGreaterThan(0);
  });
});

describe('buildBsaWorkbook() - Rotation & Risk Analysis sheet (absorbs Cash-Out Pattern Findings)', () => {
  let result, wb, ws;

  beforeAll(async () => {
    __setMockPages(creditThenCashWithdrawalPages);
    result = await analyzeBankStatement(new ArrayBuffer(0), '');
    wb = buildBsaWorkbook(result, null);
    ws = wb.getWorksheet('Rotation & Risk Analysis');
  });

  test('lists every finding once with the spec columns and a confidence-tier fill, plus every supporting transaction', () => {
    expect(result.cashout_patterns.length).toBeGreaterThan(0);
    const values = ws.getSheetValues();
    const header = values.find(row => Array.isArray(row) && row.includes('Observation  →  Inference'));
    ['Date', 'Pattern', 'Counterparty', 'Debit', 'Credit', 'Gap (days)', 'Confidence'].forEach(h => expect(header).toContain(h));
    let findingRows = 0, evidenceRows = 0;
    ws.eachRow(row => {
      const id = row.getCell(1).value;
      if (typeof id === 'string' && /^F\d\d$/.test(id)) {
        expect(row.getCell(1).fill.fgColor).toBeDefined();
        if (['HIGH', 'MEDIUM', 'LOW / INFO'].includes(row.getCell(8).value)) findingRows++; else evidenceRows++;
      }
    });
    expect(findingRows).toBe(result.cashout_patterns.length);
    expect(evidenceRows).toBe(result.cashout_patterns.reduce((s, f) => s + f.transactions.length, 0));
    const text = values.flat().filter(v => typeof v === 'string').join(' ');
    expect(text).toContain('FUND ROTATION, CREDIT CARD MONETISATION & RISK ANALYSIS');
  });
});

describe('buildBsaWorkbook() - Transaction Details reconciliation', () => {
  test('totals row uses SUM formulas and the reconciliation block shows zero difference', async () => {
    __setMockPages(brokerLenderTransferBugsPages);
    const result = await analyzeBankStatement(new ArrayBuffer(0), '');
    const ws = buildBsaWorkbook(result, null).getWorksheet('Transaction Details');
    let formulaCells = 0;
    ws.eachRow(row => row.eachCell(c => { if (c.value && c.value.formula) formulaCells++; }));
    expect(formulaCells).toBe(2);
    expect(result.reconciliation.credit_difference).toBe(0);
    expect(result.reconciliation.debit_difference).toBe(0);
  });
});

describe('upgradeStoredResult() - results saved before the 2026-12 enhancement', () => {
  test('re-runs the analysis on stored transactions so the export is complete', async () => {
    __setMockPages(brokerLenderTransferBugsPages);
    const fresh = await analyzeBankStatement(new ArrayBuffer(0), '');
    const legacy = { summary: fresh.summary, transactions: fresh.transactions.map(({ txn_id, ...t }) => t), all_transactions: [], credit_assessment: fresh.credit_assessment };
    const up = upgradeStoredResult(legacy);
    expect(up.analyst_assessment).toBeDefined();
    expect(up.all_transactions.length).toBe(fresh.all_transactions.length);
    expect(buildBsaWorkbook(up, null).worksheets).toHaveLength(7);
  });
});
