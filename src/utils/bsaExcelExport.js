// bsaExcelExport.js — builds the Bank Statement Analysis workbook from the
// object returned by analyzeBankStatement() / rebuildAnalysis() in
// bankBehaviour.js. No API — pure client-side.
//
// 2026-12 consolidation: exactly SEVEN sheets, each transaction counted in
// one place only.
//   1. Executive Summary              (income, obligations, FOIR, balances,
//                                      trading, wallet, merchant, findings,
//                                      final analyst assessment)
//   2. EMI Tracker & Bounces          (+ EMI ledger, loan disbursals, card
//                                      bill obligations, optional CIBIL recon)
//   3. Rotation & Risk Analysis       ("Fund Rotation, Credit Card
//                                      Monetisation & Risk Analysis" - absorbs
//                                      the old Cash-Out Pattern Findings sheet)
//   4. Monthly Cash Flow
//   5. Trading & Investment Activity  (old Stock Market + Investment sheets)
//   6. Banking Behaviour
//   7. Transaction Details            (+ category reconciliation)
// Uses exceljs (not xlsx/SheetJS) so real cell colors, fonts and borders
// can be written, not just number formats.
import ExcelJS from 'exceljs';
import { rebuildAnalysis, isStatementDescending } from './bankBehaviour';

const inr = n => Number(n) || 0;
const round2 = n => Math.round(n * 100) / 100;
const CUR = '₹#,##0.00';
const PCT = '0.0%';
const FONT = 'Arial';

export const BSA_SHEET_NAMES = [
  'Executive Summary', 'EMI Tracker & Bounces', 'Rotation & Risk Analysis', 'Monthly Cash Flow',
  'Trading & Investment Activity', 'Banking Behaviour', 'Transaction Details',
];

const TITLE_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFC00000' } };
const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2E5597' } };
const SUB_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
const THIN = { style: 'thin' };
const THIN_BORDER = { top: THIN, bottom: THIN, left: THIN, right: THIN };

// Per-confidence-tier row fill. HIGH = red, MEDIUM = amber, LOW = grey.
const CONFIDENCE_FILL = {
  HIGH: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8CBCB' } },
  MEDIUM: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE8B2' } },
  LOW: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8E8E8' } },
};
const GOOD_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2F0D9' } };

// Wraps a worksheet with row-adding helpers so every sheet applies the same
// title / section-header / column-header / data styling consistently.
function sheetHelpers(ws, numCols) {
  const bandRow = (values, { size, color, fill }) => {
    const row = ws.addRow(values);
    for (let c = 1; c <= numCols; c++) {
      const cell = row.getCell(c);
      cell.font = { name: FONT, size, bold: true, color: { argb: color } };
      cell.fill = fill;
      cell.border = THIN_BORDER;
      cell.alignment = { vertical: 'middle', wrapText: values.length > 1 };
    }
    // A single-text band (sheet title / section heading) spans the full
    // sheet width instead of wrapping inside column A.
    if (values.length === 1 && numCols > 1) ws.mergeCells(row.number, 1, row.number, numCols);
    return row;
  };
  return {
    title: (text) => bandRow([text], { size: 13, color: 'FFFFFFFF', fill: TITLE_FILL }),
    header: (values) => bandRow(Array.isArray(values) ? values : [values], { size: 10, color: 'FFFFFFFF', fill: HEADER_FILL }),
    sub: (values) => bandRow(Array.isArray(values) ? values : [values], { size: 9, color: 'FF1F3864', fill: SUB_FILL }),
    data: (values, { fmts = {}, bold = [], fill, wrap = [] } = {}) => {
      const row = ws.addRow(values);
      values.forEach((_, i) => {
        const c = i + 1;
        const cell = row.getCell(c);
        cell.font = { name: FONT, size: 9, bold: bold.includes(c) };
        if (fmts[c]) cell.numFmt = fmts[c];
        if (fill) cell.fill = fill;
        cell.alignment = { vertical: 'top', wrapText: wrap.includes(c) };
      });
      return row;
    },
    note: (text) => {
      const row = ws.addRow([text]);
      row.getCell(1).font = { name: FONT, size: 9, italic: true, color: { argb: 'FF595959' } };
      row.getCell(1).alignment = { wrapText: false };
      return row;
    },
    blank: () => ws.addRow([]),
  };
}

function addSheet(wb, name, widths) {
  const ws = wb.addWorksheet(name);
  ws.columns = widths.map(w => ({ width: w }));
  return [ws, sheetHelpers(ws, widths.length)];
}

const fmtRs = n => `Rs.${round2(inr(n)).toLocaleString('en-IN')}`;

export function buildBsaWorkbook(result, cibilData) {
  const sm = result.summary || {};
  const ca = result.credit_assessment || {};
  const inc = result.income_analysis || {};
  const led = result.emi_ledger || { rows: [], summary: {} };
  const ls = led.summary || {};
  const ti = result.trading_investment || {};
  const bank = result.banking_summary || {};
  const ff = result.fund_flow || { counts: {}, wallet_summary: [], cc_bill_summary: [], merchant_summary: [] };
  const findings = result.cashout_patterns || [];
  const aa = result.analyst_assessment || { positive_indicators: [], attention_required: [], potential_risk_indicators: [], manual_verification: [] };
  const holder = sm.account_holder || 'UNKNOWN';
  const wb = new ExcelJS.Workbook();

  // ── 1. Executive Summary ────────────────────────────────────────────────
  const salaryRows = (result.positive_signals || []).filter(p => p.type === 'REGULAR_SALARY');
  const [ws1, s1] = addSheet(wb, BSA_SHEET_NAMES[0], [34, 22, 34, 22, 30, 50]);
  s1.title(`BANK STATEMENT ANALYSIS — ${holder}`);
  s1.data([`${sm.bank_name || ''} | A/c ${sm.account_number || ''} | Period: ${sm.statement_period || ''}`]);
  s1.note(aa.disclaimer || 'Automated bank-statement screen. It does not approve or reject a loan.');
  s1.blank();
  const pair = (a, b, c, d, f = {}) => s1.data([a, b, c, d], { fmts: f, bold: [2, 4] });
  s1.header('KEY ACCOUNT METRICS');
  s1.header(['Metric', 'Value', 'Metric', 'Value']);
  pair('Opening Balance', inr(sm.opening_balance), 'Closing Balance', inr(sm.closing_balance), { 2: CUR, 4: CUR });
  pair('Total Credits', inr(sm.total_credits), 'Total Debits', inr(sm.total_debits), { 2: CUR, 4: CUR });
  pair('Net Cash Flow', inr(sm.total_credits) - inr(sm.total_debits), 'Average Daily Balance (day-weighted)', inr(bank.average_daily_balance), { 2: CUR, 4: CUR });
  pair('Avg of Transaction Balances (legacy)', inr(sm.average_monthly_balance), 'Minimum End-of-Day Balance', inr(bank.min_eod_balance), { 2: CUR, 4: CUR });
  const cws = result.cash_withdrawal_summary || {};
  const cdep = result.cash_deposits || {};
  pair('Cash Withdrawals (count / total)', `${cws.total_count || 0} / ${fmtRs(cws.total_amount)}`, 'Cash Deposits (count / total)', `${cdep.transaction_count || 0} / ${fmtRs(cdep.total_amount)}`);
  s1.blank();

  s1.header('SALARY & INCOME');
  s1.header(['Metric', 'Value', 'Metric', 'Value']);
  pair('Employer / Income Source', inc.employer || ca.employer_name || 'Not clearly identified', 'Basis', (inc.basis || 'NOT DETECTED').replace(/_/g, ' '));
  pair('Salary Date', inc.salary_date || ca.salary_date || 'N/A', 'Consistency', inc.consistency || 'N/A');
  pair('Average Salary - last 3 months', inr(inc.avg_3m), 'Average Salary - last 6 months', inr(inc.avg_6m), { 2: CUR, 4: CUR });
  pair('Estimated Monthly Income (used for FOIR)', inr(ca.estimated_monthly_income), 'No. of Salary Credits', salaryRows.length, { 2: CUR });
  pair('Salary Delays (months)', (inc.delays || []).length, 'Salary Variations >10% (months)', (inc.variations || []).length);
  pair('Split-Salary Months', (inc.split_months || []).length, 'Salary Reversals', (inc.reversals || []).length);
  s1.blank();

  s1.header('OBLIGATIONS & REPAYMENT DISCIPLINE');
  s1.header(['Metric', 'Value', 'Metric', 'Value']);
  pair('Total Known EMI Obligation (monthly)', inr(ca.total_emi_burden), 'FOIR (EMI / Income)', inr(ca.foir_estimate) / 100, { 2: CUR, 4: PCT });
  pair('EMI Obligations', ls.obligations || 0, 'Instalments Observed', ls.instalments_observed || 0);
  pair('Confirmed EMI Bounces', ls.confirmed_bounce_events || 0, 'Bounces Recovered / Not Recovered', `${ls.recovered || 0} / ${ls.not_recovered || 0}`);
  pair('Suspected Failures (date drift, unconfirmed)', ls.suspected_failures || 0, 'Total Bounce Charges', inr(ls.total_bounce_charges), { 4: CUR });
  pair('Avg Days to Recover a Bounce', ls.avg_days_to_recover ?? 'N/A', 'Credit-Card Bill Payments (total)', (ff.cc_bill_summary || []).reduce((s, c) => s + inr(c.total), 0), { 4: CUR });
  s1.blank();

  s1.header('TRADING, WALLET & MERCHANT ACTIVITY');
  s1.header(['Metric', 'Value', 'Metric', 'Value']);
  pair('Sent to Trading / Investment Platforms', inr(ti.total_outflow), 'Received from Trading / Investment Platforms', inr(ti.total_inflow), { 2: CUR, 4: CUR });
  pair('Net Bank Cash Movement (not P&L)', inr(ti.net_bank_cash_movement), 'SIP / MF Investments', `${(ti.mf_investments || {}).count || 0} / ${fmtRs((ti.mf_investments || {}).total)}`, { 2: CUR });
  const wl = (ff.wallet_summary || []);
  pair('Wallet Loads (count / total)', `${wl.reduce((s, w) => s + (w.loads_count || 0), 0)} / ${fmtRs(wl.reduce((s, w) => s + inr(w.loads_total), 0))}`, 'Wallet / Payout Credits (count / total)', `${wl.reduce((s, w) => s + (w.payouts_count || 0), 0)} / ${fmtRs(wl.reduce((s, w) => s + inr(w.payouts_total), 0))}`);
  const msAgg = (ff.merchant_summary || []).filter(m => m.type === 'PAYMENT AGGREGATOR');
  pair('Merchant Settlement Credits (count / total)', `${msAgg.reduce((s, m) => s + m.count, 0)} / ${fmtRs(msAgg.reduce((s, m) => s + inr(m.total), 0))}`, 'Fund-Flow Findings (High / Medium / Low)', `${ff.counts.HIGH || 0} / ${ff.counts.MEDIUM || 0} / ${ff.counts.LOW || 0}`);
  const cardPatterns = findings.filter(f => ['CARD_CASHOUT_SUSPECTED', 'WALLET_LOADING_SUSPECTED', 'WALLET_PAYOUT_SUSPECTED', 'MERCHANT_SETTLEMENT_PATTERN', 'REPEATED_MERCHANT_CREDITS'].includes(f.pattern_type) && f.confidence !== 'LOW');
  const rotPatterns = findings.filter(f => !cardPatterns.includes(f) && f.confidence !== 'LOW');
  pair('Suspected Card-Monetisation Patterns (M/H)', cardPatterns.length, 'Fund-Rotation Patterns (M/H)', rotPatterns.length);
  s1.blank();

  s1.header('AUTOMATED SCREEN OUTCOME');
  const riskRow = s1.data(['Overall Risk', ca.overall_risk || '', 'Review Recommendation', ca.recommendation || ''], { bold: [2, 4] });
  riskRow.getCell(2).fill = CONFIDENCE_FILL[ca.overall_risk] || GOOD_FILL;
  s1.data([ca.summary_notes || ''], { wrap: [1] });
  ws1.mergeCells(riskRow.number + 1, 1, riskRow.number + 1, 6);
  ws1.getRow(riskRow.number + 1).height = 48;
  s1.blank();

  s1.header('FINAL ANALYST ASSESSMENT');
  const listBlock = (label, items, fill) => {
    s1.sub(label);
    if (!items.length) { s1.data(['- none -']); return; }
    items.forEach((t, i) => { const r = s1.data([`${i + 1}. ${t}`], { fill, wrap: [1] }); ws1.mergeCells(r.number, 1, r.number, 6); });
  };
  listBlock('1. POSITIVE INDICATORS', aa.positive_indicators || [], GOOD_FILL);
  listBlock('2. ATTENTION REQUIRED', aa.attention_required || [], CONFIDENCE_FILL.MEDIUM);
  listBlock('3. POTENTIAL RISK INDICATORS', aa.potential_risk_indicators || [], CONFIDENCE_FILL.HIGH);
  s1.sub(['4. TRANSACTIONS REQUIRING MANUAL VERIFICATION', '', '', '', '', '']);
  s1.header(['Ref', 'Date', 'Amount', 'Item', 'Reason / Verification Source', '']);
  (aa.manual_verification || []).forEach(v => s1.data([v.ref, v.date, inr(v.amount), v.description, v.reason], { fmts: { 3: CUR }, wrap: [4, 5] }));
  if (!(aa.manual_verification || []).length) s1.data(['- none -']);
  s1.blank();

  s1.header('MONTHLY SALARY');
  s1.header(['Month', 'Salary Total', 'Credits', 'Credit Dates', 'Delay vs Usual Day', '']);
  (inc.monthly || []).forEach(m => s1.data([m.month, inr(m.total), m.credits, m.dates, m.delay_days === null || m.delay_days === undefined ? '' : `${m.delay_days} day(s)`], { fmts: { 2: CUR }, fill: m.split ? CONFIDENCE_FILL.LOW : undefined }));
  if ((inc.variations || []).length) {
    s1.sub('SALARY VARIATIONS (>10% MONTH-ON-MONTH)');
    s1.header(['Month', 'Previous', 'Current', 'Change %', '', '']);
    inc.variations.forEach(v => s1.data([v.month, inr(v.previous), inr(v.current), v.change_pct / 100], { fmts: { 2: CUR, 3: CUR, 4: PCT } }));
  }
  if ((inc.reversals || []).length) {
    s1.sub('SALARY REVERSALS');
    s1.header(['Salary Date', 'Amount', 'Reversal Date', 'Reversal Narration', '', '']);
    inc.reversals.forEach(x => s1.data([x.salary_date, inr(x.amount), x.reversal_date, x.reversal_description], { fmts: { 2: CUR } }));
  }
  s1.sub('SALARY CREDITS (EVIDENCE)');
  s1.header(['Date', 'Amount', 'Description', '', '', '']);
  salaryRows.forEach(r => s1.data([r.date, inr(r.amount), r.description], { fmts: { 2: CUR } }));
  s1.blank();

  const secondaryIncome = result.secondary_income || [];
  if (secondaryIncome.length) {
    s1.header('OTHER INCOME SOURCES (RECURRING)');
    s1.header(['Source', 'Occurrences', 'Avg Amount', 'Consistency (CV)', 'First Seen', 'Last Seen']);
    secondaryIncome.forEach(s => s1.data([s.source, s.count, inr(s.mean), s.cv, s.first_seen, s.last_seen], { fmts: { 3: CUR } }));
    s1.blank();
  }
  // Informational only - listed, never summed into any income figure.
  const irregularCredits = result.irregular_credits || [];
  if (irregularCredits.length) {
    s1.header('IRREGULAR / UNCLASSIFIED CREDITS (INFORMATIONAL - NOT INCLUDED IN INCOME)');
    s1.header(['Date', 'Amount', 'Description', '', '', '']);
    irregularCredits.forEach(c => s1.data([c.date, inr(c.amount), c.description], { fmts: { 2: CUR } }));
  }

  // ── 2. EMI Tracker & Bounces ────────────────────────────────────────────
  const emis = result.emi_obligations || [];
  const ecs = result.ecs_returns || [];
  const ccObligations = result.credit_card_obligations || [];
  const [, s2] = addSheet(wb, BSA_SHEET_NAMES[1], [22, 12, 13, 13, 13, 13, 18, 10, 12, 13, 13, 10, 30, 12]);
  s2.title(`EMI TRACKER & BOUNCE ANALYSIS — ${holder}`);
  s2.blank();
  s2.header('LEDGER SUMMARY');
  s2.data(['Obligations', ls.obligations || 0, 'Instalments', ls.instalments_observed || 0, 'Paid on time', ls.paid_on_time || 0, 'Confirmed bounces', ls.confirmed_bounce_events || 0, 'Recovered', ls.recovered || 0, 'Not recovered', ls.not_recovered || 0, 'Suspected (unconfirmed)', ls.suspected_failures || 0], { bold: [2, 4, 6, 8, 10, 12, 14] });
  s2.note('A bounce followed by a successful re-debit is ONE instalment with ONE bounce and ONE recovery - the recovery is never counted as another EMI.');
  s2.blank();

  const loanTypeSubtotals = {};
  emis.filter(e => !e.probable_charges).forEach(e => {
    const lt = e.loan_type || 'PERSONAL';
    if (!loanTypeSubtotals[lt]) loanTypeSubtotals[lt] = { loan_type: lt, count: 0, total_monthly: 0 };
    loanTypeSubtotals[lt].count += 1;
    loanTypeSubtotals[lt].total_monthly += inr(e.amount);
  });
  if (Object.keys(loanTypeSubtotals).length) {
    s2.header('OBLIGATION SUBTOTAL BY LOAN TYPE');
    s2.header(['Loan Type', 'Obligation Count', 'Total Monthly Amount']);
    Object.values(loanTypeSubtotals).forEach(r => s2.data([r.loan_type, r.count, round2(r.total_monthly)], { fmts: { 3: CUR } }));
    s2.blank();
  }

  s2.header('EMI / LOAN OBLIGATIONS OBSERVED');
  s2.header(['Lender / Party', 'Type', 'Loan Type', 'Monthly EMI', 'Count', 'First Seen', 'Last Seen', 'In FOIR?', 'Note']);
  emis.forEach(e => s2.data([e.party, e.type, e.loan_type, inr(e.amount), e.count, e.first_seen, e.last_seen, e.probable_charges ? 'NO' : 'YES', e.charge_note || ''], { fmts: { 4: CUR }, fill: e.probable_charges ? CONFIDENCE_FILL.LOW : undefined, wrap: [9] }));
  s2.blank();

  s2.header('EMI REPAYMENT LEDGER (ONE ROW PER INSTALMENT)');
  s2.header(['Lender', 'EMI Amount', 'Due Month', 'Debit Date', 'Successful Debit', 'Failed Debit(s)', 'Bounces', 'Bounce Charges', 'Recovery Date', 'Recovery Amount', 'Days to Recover', 'Bounce Type', 'Final Status', 'Txn #']);
  (led.rows || []).forEach(r => s2.data(
    [r.lender, inr(r.emi_amount), r.due_month, r.debit_date, r.successful_debit, r.failed_debit, r.bounce_count, inr(r.bounce_charges), r.recovery_date, inr(r.recovery_amount), r.days_to_recover ?? '', r.bounce_type, r.final_status, (r.evidence_txn_ids || []).join(', ')],
    { fmts: { 2: CUR, 8: CUR, 10: CUR }, fill: r.final_status.startsWith('BOUNCED - NOT') ? CONFIDENCE_FILL.HIGH : r.bounce_type === 'CONFIRMED' ? CONFIDENCE_FILL.MEDIUM : r.bounce_type === 'SUSPECTED' ? CONFIDENCE_FILL.LOW : undefined, wrap: [13] }
  ));
  if (!(led.rows || []).length) s2.data(['No EMI debits identified.']);
  s2.blank();

  const grid = result.emi_payment_grid || [];
  if (grid.length) {
    s2.header('MONTHLY PAYMENT GRID  (✓ paid · ↺ bounced then recovered · ✗ bounced · – no payment · · not yet due)');
    s2.header(['Lender / Party', 'Monthly Amt', 'Paid', 'Missed', 'Month-by-Month']);
    const sym = { PAID: '✓', BOUNCED_RECOVERED: '↺', BOUNCED: '✗', MISSED: '–', NOT_DUE_YET: '·' };
    grid.forEach(ob => s2.data([ob.party, inr(ob.amount), ob.paid_count, ob.missed_count, (ob.monthly_grid || []).map(g => `${g.month}:${sym[g.status] || '?'}`).join('  ')], { fmts: { 2: CUR } }));
    s2.blank();
    // Monthly lender-wise obligations: amount actually paid per lender per month.
    const months = [...new Set(grid.flatMap(ob => (ob.monthly_grid || []).map(g => g.month)))];
    if (months.length) {
      s2.header('MONTHLY LENDER-WISE OBLIGATIONS (AMOUNT PAID)');
      s2.header(['Lender / Party', ...months]);
      grid.forEach(ob => s2.data([ob.party, ...months.map(m => { const g = (ob.monthly_grid || []).find(x => x.month === m); return g ? inr(g.amount) : ''; })], { fmts: Object.fromEntries(months.map((_, i) => [i + 2, CUR])) }));
      s2.data(['TOTAL', ...months.map(m => round2(grid.reduce((s, ob) => { const g = (ob.monthly_grid || []).find(x => x.month === m); return s + (g ? inr(g.amount) : 0); }, 0)))], { fmts: Object.fromEntries(months.map((_, i) => [i + 2, CUR])), bold: months.map((_, i) => i + 2).concat([1]) });
      s2.blank();
    }
  }

  if (ccObligations.length) {
    s2.header('CREDIT CARD BILL PAYMENTS (NOT EMI, NOT IN FOIR)');
    s2.header(['Party / App', 'Avg Monthly Amount', 'Count', 'First Seen', 'Last Seen']);
    ccObligations.forEach(c => s2.data([c.party, inr(c.average_monthly_amount), c.count, c.first_seen, c.last_seen], { fmts: { 2: CUR } }));
    s2.blank();
  }

  const disb = result.small_loan_disbursals || {};
  if (disb.detected) {
    s2.header(`LOAN DISBURSALS RECEIVED${disb.frequent ? ' — FREQUENT (POSSIBLE LOAN STACKING)' : ''}`);
    s2.header(['Lender', 'Date', 'Amount', 'Description']);
    (disb.disbursals || []).forEach(d => s2.data([d.lender, d.date, inr(d.amount), d.description], { fmts: { 3: CUR } }));
    s2.blank();
  }

  s2.header('BOUNCE / RETURN LINES AS PRINTED (RAW EVIDENCE)');
  s2.header(['Party', 'Type', 'Return Date', 'Return Amount', 'Balance Before', 'Balance After', 'Charge Date', 'Charge Amount', 'Charge Description', 'Bounce Type']);
  ecs.forEach(r => s2.data(
    [r.party, r.return_type, r.return_date, inr(r.return_amount), r.balance_before ?? '', r.balance_after ?? '', r.charge_date, inr(r.charge_amount), r.charge_description, r.bounce_type || 'CONFIRMED'],
    { fmts: { 4: CUR, 5: CUR, 6: CUR, 8: CUR }, fill: r.bounce_type === 'INFERRED_DATE_DRIFT' ? CONFIDENCE_FILL.LOW : undefined, wrap: [9] }
  ));
  s2.blank();
  s2.data([`CONFIRMED BOUNCE EVENTS: ${ls.confirmed_bounce_events || 0}  (raw return lines: ${ecs.filter(r => r.return_date && r.bounce_type !== 'INFERRED_DATE_DRIFT').length}; INFERRED_DATE_DRIFT rows are unconfirmed and not counted)`]);

  // Optional CIBIL reconciliation, folded into this sheet so the report
  // stays at seven sheets.
  if (cibilData && (cibilData.reconciliation || cibilData.pipeline)) {
    const recon = cibilData.reconciliation || {};
    const pipe = cibilData.pipeline || {};
    s2.blank();
    s2.header('CIBIL vs BANK STATEMENT RECONCILIATION');
    s2.data(['Obligations Matched', (recon.matched || []).length, 'CIBIL Unmatched', (recon.unmatched_cibil || []).length, 'Bank EMIs Unmatched', (recon.unmatched_bank || []).length], { bold: [2, 4, 6] });
    if ((recon.reconciliation_flags || []).length) {
      s2.header(['Type', 'Severity', 'Lender / Party', 'Monthly Obligation', 'Description', 'Possible Causes']);
      recon.reconciliation_flags.forEach(f => s2.data([f.type, f.severity, f.lender, inr(f.monthly_obligation), f.description, (f.possible_causes || []).join(' / ')], { fmts: { 4: CUR }, wrap: [5, 6] }));
    }
    if ((recon.matched || []).length) {
      s2.header(['CIBIL Lender', 'CIBIL Monthly Obl.', 'Bank Party', 'Bank Monthly Amt', 'Bank Occurrences']);
      recon.matched.forEach(m => s2.data([m.cibil.bankName, inr(m.cibil.monthlyObl), m.bank.party, inr(m.bank.amount), m.bank.count], { fmts: { 2: CUR, 4: CUR } }));
    }
    if (pipe && Object.keys(pipe).length) {
      s2.header(['Debt-Stress Stage', 'Result']);
      s2.data(['1. Multiple Small Loan Detection', `${pipe.small_loan_detection?.count || 0} small/short-tenure loan(s) active`]);
      s2.data(['2. Loan Stacking Analysis', `${pipe.loan_stacking?.total_active_obligations || 0} active obligation(s) (${pipe.loan_stacking?.small_loan_count || 0} small) — ${pipe.loan_stacking?.flagged ? 'FLAGGED' : 'not flagged'}`]);
      s2.data(['3. Short-Term Borrowing Frequency', pipe.borrowing_frequency?.avg_days_between_new_loans != null ? `Avg ${pipe.borrowing_frequency.avg_days_between_new_loans} days between new small loans — ${pipe.borrowing_frequency.flagged ? 'FLAGGED' : 'not flagged'}` : 'Not enough data']);
      s2.data(['4. Debt Cycle Detection', `${(pipe.debt_cycle_events || []).length} rollover/refinance event(s)`]);
      s2.data(['5. Total Obligation', inr(pipe.total_monthly_obligation)], { fmts: { 2: CUR } });
      s2.data(['   FOIR incl. unreported obligations', `${pipe.foir_including_unreported || 0}%`]);
      s2.data(['6. Liquidity Stress Score (0-100)', pipe.liquidity_stress_score ?? '']);
      s2.data(['7. Underwriting Risk / Recommendation', `${pipe.underwriting_risk || ''} — ${pipe.recommendation || ''}`], { bold: [1, 2] });
      (pipe.debt_cycle_events || []).forEach(e => s2.data([`Debt cycle: ${e.closed_lender} closed ${e.closed_date}`, `${e.new_lender} opened ${e.new_open_date} (${e.gap_days} days)`]));
    }
  }

  // ── 3. Rotation & Risk Analysis ─────────────────────────────────────────
  const [, s3] = addSheet(wb, BSA_SHEET_NAMES[2], [9, 12, 28, 26, 14, 14, 9, 12, 60, 60, 50]);
  s3.title(`FUND ROTATION, CREDIT CARD MONETISATION & RISK ANALYSIS — ${holder}`);
  s3.note('HIGH = multiple strong and repeated indicators (red). MEDIUM = relevant sequence or amount correlation, verification required (amber). LOW / INFORMATIONAL = may be normal banking behaviour; not a risk flag (grey).');
  s3.note('Observation = what the bank statement shows. Inference = what it might indicate. The card, wallet and merchant legs are NOT visible in a bank statement - see Verification.');
  const cfg = ff.config || {};
  s3.note(`Matching rules: similar amount = within ${Math.round((cfg.amountTolerancePct || 0.03) * 100)}% or ${fmtRs(cfg.amountToleranceAbs || 200)}; pass-through window ${cfg.pairMaxDays || 3} day(s); wallet payout window ${cfg.payoutWindowDays || 3} day(s); card-bill cycle window ${cfg.ccCycleWindowDays || 20} day(s); amounts below ${fmtRs(cfg.minAmount || 2000)} ignored.`);
  s3.blank();
  s3.header('FINDINGS');
  s3.header(['ID', 'Date', 'Pattern', 'Counterparty', 'Debit', 'Credit', 'Gap (days)', 'Confidence', 'Observation  →  Inference', 'Indicators & confidence basis', 'Verification required']);
  findings.forEach(f => {
    const ind = (f.indicators || []).map(i => `[${i.strength}] ${i.text}`).join('\n');
    s3.data([f.finding_id, f.date, f.pattern_type, f.counterparty, inr(f.debit_total), inr(f.credit_total), f.gap_days, f.confidence === 'LOW' ? 'LOW / INFO' : f.confidence, `${f.observation || f.notes || ''}${f.inference ? `\n→ ${f.inference}` : ''}`, `${ind}\n${f.explanation || ''}`, f.verification],
      { fmts: { 5: CUR, 6: CUR }, fill: CONFIDENCE_FILL[f.confidence], wrap: [3, 4, 9, 10, 11] });
  });
  if (!findings.length) s3.data(['', '', 'No fund-rotation, wallet or card-monetisation pattern detected in this statement.']);
  s3.blank();

  s3.header('SUPPORTING EVIDENCE (ACTUAL TRANSACTIONS)');
  s3.header(['ID', 'Date', 'Role', 'Narration', 'Debit', 'Credit', 'Txn #', 'Balance']);
  findings.forEach(f => (f.transactions || []).forEach(t => s3.data([f.finding_id, t.date, t.role || t.direction, t.description, inr(t.debit), inr(t.credit), t.txn_id, t.balance ?? ''], { fmts: { 5: CUR, 6: CUR, 8: CUR }, fill: CONFIDENCE_FILL[f.confidence], wrap: [4] })));
  s3.blank();

  if ((ff.wallet_summary || []).length) {
    s3.header('WALLET & PAYOUT PLATFORMS');
    s3.header(['Platform', '', 'Loads (count)', 'Loads (total)', 'Payouts (count)', 'Payouts (total)', 'Ambiguous mentions', 'Last Date']);
    ff.wallet_summary.forEach(w => s3.data([w.platform, '', w.loads_count, inr(w.loads_total), w.payouts_count, inr(w.payouts_total), w.weak_mentions, w.last_date], { fmts: { 4: CUR, 6: CUR } }));
    s3.note('Ambiguous mentions = the brand appears (e.g. a UPI app name or a purchase via its gateway) without naming a wallet load/withdrawal - not counted as wallet activity.');
    s3.blank();
  }
  if ((ff.cc_bill_summary || []).length) {
    s3.header('CREDIT-CARD BILL PAYMENT CHANNELS (NOT WALLET LOADING)');
    s3.header(['Channel / App', '', 'Count', 'Total', 'Last Date']);
    ff.cc_bill_summary.forEach(c => s3.data([c.channel, '', c.count, inr(c.total), c.last_date], { fmts: { 4: CUR } }));
    s3.blank();
  }
  if ((ff.merchant_summary || []).length) {
    s3.header('MERCHANT SETTLEMENT & BUSINESS CREDIT SOURCES');
    s3.header(['Source', 'Type', 'Credits', 'Total', 'First Date', 'Last Date']);
    ff.merchant_summary.forEach(m => s3.data([m.source, m.type, m.count, inr(m.total), m.first_date, m.last_date], { fmts: { 4: CUR } }));
    s3.note('A merchant settlement is not assumed to be a card swipe; it becomes a finding only with supporting evidence (onward transfers, card-bill recycling, repetition).');
    s3.blank();
  }
  const selfXfer = result.frequent_transfers || [];
  if (selfXfer.length) {
    s3.header('FREQUENT TRANSFER COUNTERPARTIES (SELF vs THIRD PARTY)');
    s3.header(['Beneficiary', 'Own Account?', 'Transfer Count', 'Total Amount', 'First Date', 'Last Date']);
    selfXfer.forEach(t => s3.data([t.beneficiary, t.is_self ? 'YES' : 'NO', t.transfer_count, inr(t.total_amount), t.first_date, t.last_date], { fmts: { 4: CUR } }));
    s3.blank();
  }
  if (cdep.detected) {
    s3.header('UNEXPLAINED CASH DEPOSITS');
    s3.header(['Date', 'Amount', 'Description']);
    (cdep.transactions || []).forEach(t => s3.data([t.date, inr(t.amount), t.description], { fmts: { 2: CUR } }));
    s3.blank();
  }
  s3.header('CONSOLIDATED RISK FLAGS (MEDIUM / HIGH ONLY)');
  s3.header(['#', 'Type', 'Severity', 'Date', 'Description', 'Amount']);
  (result.risk_flags || []).forEach((f, i) => s3.data([i + 1, f.type, f.severity, f.date, f.description, inr(f.amount)], { fmts: { 6: CUR }, fill: CONFIDENCE_FILL[f.severity], wrap: [5] }));
  if ((result.watchlist || []).length) {
    s3.blank();
    s3.header('WATCHLIST (INFORMATIONAL)');
    s3.header(['#', 'Type', '', 'Date', 'Description', 'Amount']);
    result.watchlist.forEach((w, i) => s3.data([i + 1, w.type, '', w.date, w.description, inr(w.amount)], { fmts: { 6: CUR }, wrap: [5] }));
  }

  // ── 4. Monthly Cash Flow ────────────────────────────────────────────────
  const mc = result.monthly_cashflow || [];
  const mb = bank.monthly_balances || [];
  const [, s4] = addSheet(wb, BSA_SHEET_NAMES[3], [10, 15, 15, 15, 15, 15, 16, 15, 10, 9, 15, 15]);
  s4.title(`MONTHLY CASH FLOW SUMMARY — ${holder}`);
  s4.blank();
  s4.header(['Month', 'Opening Balance', 'Total Credit', 'Total Debit', 'Net Flow', 'Closing Balance', 'Avg Daily Balance', 'Min EOD Balance', 'Days < ₹1,000', 'Bounces', 'Salary Credited', 'EMI Paid']);
  mc.forEach(m => {
    const b = mb.find(x => x.month === m.month) || {};
    const sal = (inc.monthly || []).find(x => x.month === m.month);
    const emiPaid = round2((result.emi_payment_grid || []).reduce((s, ob) => { const g = (ob.monthly_grid || []).find(x => x.month === m.month); return s + (g ? inr(g.amount) : 0); }, 0));
    s4.data([m.month, b.opening_balance ?? '', inr(m.total_credit), inr(m.total_debit), round2(inr(m.total_credit) - inr(m.total_debit)), inr(m.closing_balance), b.average_daily_balance ?? '', b.min_eod_balance ?? inr(m.minimum_balance), b.days_below_1000 ?? '', m.bounce_count, sal ? inr(sal.total) : 0, emiPaid],
      { fmts: { 2: CUR, 3: CUR, 4: CUR, 5: CUR, 6: CUR, 7: CUR, 8: CUR, 11: CUR, 12: CUR } });
  });
  s4.data(['TOTAL', '', round2(mc.reduce((s, m) => s + inr(m.total_credit), 0)), round2(mc.reduce((s, m) => s + inr(m.total_debit), 0)), round2(mc.reduce((s, m) => s + inr(m.total_credit) - inr(m.total_debit), 0))], { fmts: { 3: CUR, 4: CUR, 5: CUR }, bold: [1, 3, 4, 5] });

  // ── 5. Trading & Investment Activity ────────────────────────────────────
  const stk = result.stock_market_activity || {};
  const mf = result.mutual_fund_activity || {};
  const [, s5] = addSheet(wb, BSA_SHEET_NAMES[4], [24, 13, 14, 13, 14, 13, 14, 15, 13, 40]);
  s5.title(`TRADING & INVESTMENT ACTIVITY — ${holder}`);
  s5.note('Note: "Net Cash Flow" is money moved to/from trading and investment platforms as seen on this bank statement - NOT trading profit or loss, which a bank statement cannot prove. Investment debits are never treated as EMI obligations.');
  s5.blank();
  s5.header('SUMMARY');
  s5.data(['Trading account deposits', (ti.trading_deposits || {}).count || 0, inr((ti.trading_deposits || {}).total), 'Trading withdrawals', (ti.trading_withdrawals || {}).count || 0, inr((ti.trading_withdrawals || {}).total)], { fmts: { 3: CUR, 6: CUR }, bold: [3, 6] });
  s5.data(['NSE/BSE clearing credits', (ti.clearing_credits || {}).count || 0, inr((ti.clearing_credits || {}).total), 'Brokerage / demat charges', (ti.charges || {}).count || 0, inr((ti.charges || {}).total)], { fmts: { 3: CUR, 6: CUR }, bold: [3, 6] });
  s5.data(['Mutual fund investments (SIP count)', `${(ti.mf_investments || {}).count || 0} (${(ti.mf_investments || {}).sip_count || 0})`, inr((ti.mf_investments || {}).total), 'MF redemptions', (ti.mf_redemptions || {}).count || 0, inr((ti.mf_redemptions || {}).total)], { fmts: { 3: CUR, 6: CUR }, bold: [3, 6] });
  s5.data(['IPO applications', (ti.ipo_applications || {}).count || 0, inr((ti.ipo_applications || {}).total), 'Dividend credits', (ti.dividends || {}).count || 0, inr((ti.dividends || {}).total)], { fmts: { 3: CUR, 6: CUR }, bold: [3, 6] });
  s5.data(['Total sent to platforms', '', inr(ti.total_outflow), 'Total received from platforms', '', inr(ti.total_inflow)], { fmts: { 3: CUR, 6: CUR }, bold: [3, 6] });
  s5.data(['NET BANK CASH MOVEMENT (received - sent)', '', inr(ti.net_bank_cash_movement)], { fmts: { 3: CUR }, bold: [1, 3] });
  s5.blank();
  s5.header('BROKER-WISE SUMMARY');
  s5.header(['Broker / Platform', 'Deposits', 'Deposit Amount', 'Withdrawals', 'Withdrawal Amount', 'Charges', 'Charge Amount', 'Net Bank Outflow', 'Txn Count', 'Last Transaction']);
  (ti.broker_summary || []).forEach(b => s5.data([b.broker, b.deposits_count, inr(b.deposits_total), b.withdrawals_count, inr(b.withdrawals_total), b.charges_count, inr(b.charges_total), inr(b.net_bank_outflow), b.transaction_count, b.last_date], { fmts: { 3: CUR, 5: CUR, 7: CUR, 8: CUR } }));
  if (!(ti.broker_summary || []).length) s5.data(['No broker activity detected.']);
  s5.blank();
  if ((mf.platform_summary || []).length) {
    s5.header('MUTUAL FUND PLATFORMS');
    s5.header(['Platform', 'Transactions', 'Invested', 'Redeemed']);
    mf.platform_summary.forEach(p => s5.data([p.platform, p.transaction_count, inr(p.total_invested), inr(p.total_redeemed)], { fmts: { 3: CUR, 4: CUR } }));
    s5.blank();
  }
  if ((mf.sip_obligations || []).length) {
    s5.header('RECURRING SIPs (INVESTMENT - NOT AN EMI)');
    s5.header(['Platform', 'Monthly Amount', 'Count', 'First Seen', 'Last Seen']);
    mf.sip_obligations.forEach(s => s5.data([s.platform, inr(s.amount), s.count, s.first_seen, s.last_seen], { fmts: { 2: CUR } }));
    s5.blank();
  }
  const listTxns = (label, list) => { if (!list || !list.length) return; s5.header(label); s5.header(['Date', 'Amount', 'Direction', 'Description']); list.forEach(t => s5.data([t.date, inr(t.amount), t.direction, t.description], { fmts: { 2: CUR } })); s5.blank(); };
  listTxns('IPO APPLICATIONS / REFUNDS', (ti.ipo_applications || {}).transactions);
  listTxns('DIVIDEND CREDITS', (ti.dividends || {}).transactions);
  listTxns('BROKERAGE / DEMAT CHARGES', (ti.charges || {}).transactions);
  s5.header('BROKER TRANSACTIONS — RUNNING NET CASH FLOW TO/FROM TRADING ACCOUNTS');
  s5.header(['Broker', 'Type', 'Date', 'Amount', 'Direction', 'Running Net Cash Flow', '', '', '', 'Description']);
  let runNet = 0;
  (stk.transactions || []).forEach(t => { const amt = inr(t.amount); runNet += t.direction === 'DEBIT' ? amt : -amt; s5.data([t.broker, t.sub_type, t.date, amt, t.direction, round2(runNet), '', '', '', t.description], { fmts: { 4: CUR, 6: CUR } }); });
  if (mf.detected) {
    s5.blank();
    s5.header('MUTUAL FUND TRANSACTIONS');
    s5.header(['Platform', 'Type', 'Date', 'Amount', 'Direction', 'Running Net Cash Flow', '', '', '', 'Description']);
    let mfNet = 0;
    (mf.transactions || []).forEach(t => { const amt = inr(t.amount); mfNet += t.direction === 'DEBIT' ? amt : -amt; s5.data([t.platform, t.sub_type, t.date, amt, t.direction, round2(mfNet), '', '', '', t.description], { fmts: { 4: CUR, 6: CUR } }); });
  }

  // ── 6. Banking Behaviour ────────────────────────────────────────────────
  const bb = result.banking_behaviour || {};
  const [, s6] = addSheet(wb, BSA_SHEET_NAMES[5], [12, 40, 14, 14, 14, 16, 16, 12]);
  s6.title(`BANKING BEHAVIOUR — ${holder}`);
  s6.blank();
  s6.header('BALANCES');
  s6.data(['Average daily balance (calendar-day weighted)', '', inr(bank.average_daily_balance), 'Minimum EOD balance', inr(bank.min_eod_balance), 'Calendar days', bank.calendar_days || 0], { fmts: { 3: CUR, 5: CUR }, bold: [3, 5] });
  (bank.eod_low_balance_days || []).forEach(x => s6.data([`Days ending below ${fmtRs(x.threshold)}`, '', x.days]));
  s6.blank();
  s6.header('MONTHLY BALANCES');
  s6.header(['Month', '', 'Opening', 'Closing', 'Avg Daily Balance', 'Min EOD', 'Days < ₹5,000', 'Days < ₹1,000']);
  (bank.monthly_balances || []).forEach(m => s6.data([m.month, '', m.opening_balance ?? '', m.closing_balance ?? '', inr(m.average_daily_balance), inr(m.min_eod_balance), m.days_below_5000 ?? '', m.days_below_1000 ?? ''], { fmts: { 3: CUR, 4: CUR, 5: CUR, 6: CUR } }));
  s6.blank();
  s6.header('CHANNEL ACTIVITY (UPI / NEFT / IMPS / RTGS / CASH / CHEQUE / NACH / CARD)');
  s6.header(['Channel', '', 'Direction', 'Count', 'Total']);
  (bank.channel_summary || []).forEach(c => s6.data([c.channel.replace(/_/g, ' '), '', c.direction, c.count, inr(c.total)], { fmts: { 5: CUR } }));
  s6.blank();
  s6.header(`BALANCE BEFORE / AFTER EMI DEBITS AND LARGE TRANSACTIONS (≥ ${fmtRs(bank.large_transaction_threshold)})`);
  s6.header(['Date', 'Description', 'Type', 'Debit', 'Credit', 'Balance Before', 'Balance After', 'Txn #']);
  (bank.major_transactions || []).forEach(m => s6.data([m.date, m.description, m.type, inr(m.debit), inr(m.credit), m.balance_before ?? '', m.balance_after ?? '', m.txn_id], { fmts: { 4: CUR, 5: CUR, 6: CUR, 7: CUR }, fill: m.thin_buffer ? CONFIDENCE_FILL.MEDIUM : undefined, wrap: [2] }));
  s6.blank();
  s6.header('LOW-BALANCE TRANSACTIONS BY THRESHOLD (TRANSACTION-LEVEL)');
  s6.header(['Threshold', '', 'Txn Count', 'Longest Streak']);
  (bb.low_balance_days || []).forEach(t => s6.data([inr(t.threshold), '', t.count, t.longest_streak], { fmts: { 1: CUR } }));
  s6.blank();
  s6.header('MONTHLY ATM / CASH WITHDRAWALS');
  s6.header(['Month', '', 'Withdrawals', 'Total Amount', 'Frequent Month?']);
  (bb.frequent_withdrawals || []).forEach(m => s6.data([m.label, '', m.count, inr(m.total), m.frequent_withdrawal_month ? 'YES' : 'NO'], { fmts: { 4: CUR }, fill: m.frequent_withdrawal_month ? CONFIDENCE_FILL.MEDIUM : undefined }));
  if (cdep.detected) { s6.blank(); s6.data(['Cash deposits', '', cdep.transaction_count, inr(cdep.total_amount), 'Detail on Rotation & Risk Analysis'], { fmts: { 4: CUR } }); }

  // ── 7. Transaction Details (+ reconciliation) ───────────────────────────
  const allTxns = result.all_transactions || [];
  const [ws7, s7] = addSheet(wb, BSA_SHEET_NAMES[6], [7, 11, 46, 20, 13, 13, 14, 22, 24, 22, 12, 16]);
  s7.title(`TRANSACTION DETAILS — ${holder}`);
  s7.note('Primary Category is the single category each transaction is counted under in this report (no transaction is counted twice). Manual Override shows any analyst reclassification applied before this export.');
  s7.blank();
  const hdr = s7.header(['Txn #', 'Date', 'Description', 'Entity', 'Debit', 'Credit', 'Balance', 'Primary Category', 'Report Section', 'Legacy Category', 'Finding Ref', 'Manual Override']);
  const firstDataRow = hdr.number + 1;
  allTxns.forEach(t => s7.data(
    [t.txn_id, t.date, t.description, t.entity, inr(t.debit), inr(t.credit), inr(t.balance), t.primary_category || t.category, t.report_section, t.category, t.finding_ids || '', t.manual_category || ''],
    { fmts: { 5: CUR, 6: CUR, 7: CUR }, fill: t.manual_category ? SUB_FILL : t.finding_ids ? CONFIDENCE_FILL.LOW : undefined }
  ));
  const lastDataRow = firstDataRow + allTxns.length - 1;
  const totalRow = ws7.addRow(['', '', 'TOTAL (formula)', '',
    { formula: allTxns.length ? `SUM(E${firstDataRow}:E${lastDataRow})` : '0', result: round2(allTxns.reduce((s, t) => s + inr(t.debit), 0)) },
    { formula: allTxns.length ? `SUM(F${firstDataRow}:F${lastDataRow})` : '0', result: round2(allTxns.reduce((s, t) => s + inr(t.credit), 0)) }]);
  [3, 5, 6].forEach(c => { totalRow.getCell(c).font = { name: FONT, size: 9, bold: true }; totalRow.getCell(c).numFmt = CUR; });
  s7.blank();

  const rec = result.reconciliation;
  if (rec) {
    s7.header('RECONCILIATION — CATEGORY TOTALS vs STATEMENT TOTALS');
    s7.header(['', '', 'Primary Category', 'Report Section', 'Debit', 'Credit', 'Count']);
    (rec.rows || []).forEach(r => s7.data(['', '', r.category, r.section, inr(r.debit), inr(r.credit), r.count], { fmts: { 5: CUR, 6: CUR } }));
    s7.data(['', '', 'Sum of categories', '', inr(rec.category_total_debit), inr(rec.category_total_credit)], { fmts: { 5: CUR, 6: CUR }, bold: [3, 5, 6] });
    s7.data(['', '', 'Statement totals', '', inr(rec.statement_total_debit), inr(rec.statement_total_credit)], { fmts: { 5: CUR, 6: CUR }, bold: [3, 5, 6] });
    s7.data(['', '', 'Difference', '', inr(rec.debit_difference), inr(rec.credit_difference)], { fmts: { 5: CUR, 6: CUR }, bold: [3], fill: rec.reconciled ? GOOD_FILL : CONFIDENCE_FILL.HIGH });
    s7.data(['', '', 'Opening + Credits - Debits', '', '', inr(rec.expected_closing_balance)], { fmts: { 6: CUR } });
    s7.data(['', '', 'Reported closing balance', '', '', inr(rec.reported_closing_balance)], { fmts: { 6: CUR } });
    s7.data(['', '', 'Closing difference', '', '', inr(rec.closing_difference)], { fmts: { 6: CUR }, fill: Math.abs(rec.closing_difference) < 1 ? GOOD_FILL : CONFIDENCE_FILL.HIGH });
    s7.data(['', '', 'Running-balance breaks (possible parsing gaps)', '', '', rec.balance_chain_breaks], { fill: rec.balance_chain_breaks ? CONFIDENCE_FILL.MEDIUM : GOOD_FILL });
  }

  wb.worksheets.forEach(ws => { ws.views = [{ state: 'frozen', ySplit: 1 }]; });
  return wb;
}

// Results saved to a lead before the 2026-12 enhancement lack the new
// sections. They still carry the parsed transactions, so re-run the
// analysis on them (no PDF needed) rather than exporting half-empty sheets.
// Results saved before the 2026-12 order fix from newest-first statements
// (HSBC) carry shifted amounts - rebuild those too (balances are intact).
export function upgradeStoredResult(result) {
  if (!result || !Array.isArray(result.transactions) || !result.transactions.length) return result;
  if (result.analyst_assessment && !isStatementDescending(result.transactions)) return result;
  try { return rebuildAnalysis(result, {}); } catch (e) { return result; }
}

export async function downloadBsaWorkbook(resultIn, cibilData) {
  const result = upgradeStoredResult(resultIn);
  const wb = buildBsaWorkbook(result, cibilData);
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const name = (result.summary?.account_holder || 'statement').replace(/\s+/g, '_');
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `BSA_${name}_${Date.now()}.xlsx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
