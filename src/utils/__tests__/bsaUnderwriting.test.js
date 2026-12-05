// Scenario tests for the 2026-12 underwriting enhancement (fund-flow
// engine, EMI ledger, income/trading/banking builders, reconciliation,
// manual reclassification). All names/amounts are synthetic.
import { runBehaviourDetectors, buildAllTransactions, rebuildAnalysis, tagTransaction, linesToTransactions } from '../bankBehaviour';

jest.mock('pdfjs-dist');

// Builds a statement with a correct running balance so reconciliation and
// balance-before/after checks are meaningful.
function statement(rows, opening = 200000) {
  let bal = opening;
  return rows.map(([date, description, debit = 0, credit = 0]) => {
    bal = Math.round((bal + credit - debit) * 100) / 100;
    return { date, description, debit, credit, balance: bal };
  });
}
// Mirrors analyzeBankStatement()'s pipeline for pre-parsed transactions.
function analyze(txns, holder = 'TEST CUSTOMER', overrides = null) {
  const base = rebuildAnalysis({ transactions: txns, summary: { account_holder: holder } }, overrides || {});
  return base;
}
const salaryRows = months => months.map(m => [`01/${m}/2026`, 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 80000]);
const byType = (r, type) => r.cashout_patterns.filter(f => f.pattern_type === type);
const flagged = r => r.cashout_patterns.filter(f => f.confidence !== 'LOW');

describe('Wallet vs credit-card-bill disambiguation (Part 2A)', () => {
  test('CRED debit = card bill; MobiKwik top-up = wallet load; MobiKwik with explicit card-bill wording = card bill', () => {
    const tx = [
      { date: '02/01/2026', description: 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', debit: 25000, credit: 0, balance: 1 },
      { date: '02/01/2026', description: 'UPI/MOBIKWIK/ADD MONEY TO WALLET', debit: 10000, credit: 0, balance: 1 },
      { date: '02/01/2026', description: 'MOBIKWIK CREDIT CARD BILL PAYMENT HDFC', debit: 12000, credit: 0, balance: 1 },
    ];
    const all = buildAllTransactions(tx);
    expect(all[0].category).toBe('CREDIT_CARD_BILL_PAYMENT');
    expect(all[1].category).toBe('WALLET_LOAD');
    expect(all[2].category).toBe('CREDIT_CARD_BILL_PAYMENT');
  });

  test('a UPI handle "@paytm" / "@ybl" in a person-to-person transfer is NOT a wallet transaction', () => {
    const t1 = tagTransaction({ date: '01/01/2026', description: 'UPI/RAHUL SHARMA/rahul.s@paytm/Payment from Ph', credit: 3000, debit: 0 });
    const t2 = tagTransaction({ date: '01/01/2026', description: 'UPI-SUNITA DEVI-98xxxxxx10@ybl-PAYMENT FROM PHONEPE', credit: 2000, debit: 0 });
    expect(t1.wallet_strength).not.toBe('STRONG');
    expect(t2.wallet_strength).not.toBe('STRONG');
    const t3 = tagTransaction({ date: '01/01/2026', description: 'PAYTM WALLET ADD MONEY ONE97 COMMUNICATIONS', credit: 0, debit: 5000 });
    expect(t3.wallet).toBe('PAYTM');
    expect(t3.wallet_strength).toBe('STRONG');
  });

  test('normal monthly CRED card-bill payments funded by salary produce no medium/high finding and stay out of EMI', () => {
    const tx = statement([
      ...salaryRows(['01', '02', '03']),
      ['10/01/2026', 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', 32000],
      ['10/02/2026', 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', 28500],
      ['10/03/2026', 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', 30100],
    ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))));
    const r = analyze(tx);
    expect(flagged(r)).toEqual([]);
    expect(r.emi_obligations.find(e => /CRED/.test(e.party))).toBeUndefined();
    expect(r.credit_card_obligations.find(c => c.party === 'CRED').count).toBe(3);
    expect(r.credit_assessment.overall_risk).toBe('LOW');
  });
});

describe('Wallet loading and payout detection (Part 2A)', () => {
  const tx = statement([
    ['05/01/2026', 'UPI/MOBIKWIK/ADD MONEY TO WALLET', 10000],
    ['06/01/2026', 'IMPS ONE MOBIKWIK SYSTEMS WALLET TO BANK', 0, 9800],
    ['04/02/2026', 'UPI/MOBIKWIK/ADD MONEY TO WALLET', 20000],
    ['05/02/2026', 'IMPS ONE MOBIKWIK SYSTEMS WALLET TO BANK', 0, 19600],
    ['06/03/2026', 'UPI/MOBIKWIK/ADD MONEY TO WALLET', 15000],
    ['07/03/2026', 'IMPS ONE MOBIKWIK SYSTEMS WALLET TO BANK', 0, 14700],
  ]);
  const r = analyze(tx);
  const f = byType(r, 'WALLET_LOADING_SUSPECTED')[0];

  test('repeated wallet loads each followed next day by a fee-shrunk wallet-to-bank credit -> HIGH with full evidence', () => {
    expect(f).toBeDefined();
    expect(f.confidence).toBe('HIGH');
    expect(f.counterparty).toBe('MOBIKWIK');
    expect(f.transactions).toHaveLength(6);
    f.transactions.forEach(t => { expect(t.date).toBeTruthy(); expect(t.description).toBeTruthy(); expect(t.amount).toBeGreaterThan(0); });
    expect(f.debit_total).toBe(45000);
    expect(f.credit_total).toBe(44100);
    expect(f.verification).toMatch(/wallet statement/i);
    expect(f.explanation).toMatch(/strong/);
  });

  test('wallet credits are never income', () => {
    expect(r.credit_assessment.employer_name).not.toMatch(/MOBIKWIK/);
    expect(r.secondary_income.some(s => /MOBIKWIK/.test(s.source))).toBe(false);
  });

  test('a single small wallet top-up is not a finding', () => {
    const r2 = analyze(statement([['05/01/2026', 'UPI/MOBIKWIK/ADD MONEY TO WALLET', 2000]]));
    expect(byType(r2, 'WALLET_LOADING_SUSPECTED')).toEqual([]);
  });
});

describe('Merchant settlement -> card bill cycles (Part 2B, card monetisation)', () => {
  test('aggregator settlements at round-minus-MDR amounts recycled into card bills in 2 months -> CARD_CASHOUT_SUSPECTED HIGH', () => {
    const tx = statement([
      ...salaryRows(['01', '02']),
      ['08/01/2026', 'NEFT RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 48820],
      ['12/01/2026', 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', 49000],
      ['09/02/2026', 'NEFT RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 97640],
      ['14/02/2026', 'UPI/CRED.CLUB@AXISB/PAYMENT ON CRED', 98000],
    ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))));
    const r = analyze(tx);
    const f = byType(r, 'CARD_CASHOUT_SUSPECTED')[0];
    expect(f).toBeDefined();
    expect(f.confidence).toBe('HIGH');
    expect(f.indicators.some(i => /MDR/.test(i.text))).toBe(true);
    expect(f.indicators.some(i => /salaried/.test(i.text))).toBe(true);
    expect(r.risk_flags.some(x => x.type === 'CARD_CASHOUT_SUSPECTED' && x.severity === 'HIGH')).toBe(true);
    // Settlement credits are never salary.
    expect(r.credit_assessment.employer_name).toMatch(/ACME/);
  });

  test('genuine business: settlements stay in the account and GST is paid -> MERCHANT_SETTLEMENT_PATTERN LOW only', () => {
    const tx = statement([
      ['03/01/2026', 'NEFT RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 41230.5],
      ['10/01/2026', 'NEFT RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 38110.25],
      ['15/01/2026', 'GST PAYMENT GSTN CHALLAN', 9200],
      ['17/01/2026', 'NEFT RAZORPAY SOFTWARE PVT LTD SETTLEMENT', 0, 44005.75],
      ['24/01/2026', 'NEFT TO ABC PACKAGING SUPPLIERS PVT LTD', 35000],
    ]);
    const r = analyze(tx, 'TEST CUSTOMER');
    const f = byType(r, 'MERCHANT_SETTLEMENT_PATTERN')[0];
    expect(f).toBeDefined();
    expect(f.confidence).toBe('LOW');
    expect(f.indicators.some(i => i.strength === 'MITIGATING')).toBe(true);
    expect(flagged(r)).toEqual([]);
    expect(r.all_transactions.filter(t => t.primary_category === 'MERCHANT_SETTLEMENT')).toHaveLength(3);
  });

  test('repeated credits from an education business passed on to individuals next day -> REPEATED_MERCHANT_CREDITS (flagged)', () => {
    const tx = statement([
      ['02/01/2026', 'NEFT SHREE SAI EDUCATION ACADEMY', 0, 49000],
      ['03/01/2026', 'IMPS TO RAMESH KUMAR', 48500],
      ['06/01/2026', 'NEFT SHREE SAI EDUCATION ACADEMY', 0, 49000],
      ['07/01/2026', 'IMPS TO RAMESH KUMAR', 48500],
      ['09/01/2026', 'NEFT SHREE SAI EDUCATION ACADEMY', 0, 49000],
      ['10/01/2026', 'IMPS TO SURESH PATIL', 48600],
    ]);
    const r = analyze(tx);
    const f = byType(r, 'REPEATED_MERCHANT_CREDITS')[0];
    expect(f).toBeDefined();
    expect(['MEDIUM', 'HIGH']).toContain(f.confidence);
    expect(f.indicators[0].text).toMatch(/EDUCATION/);
    expect(f.transactions.filter(t => t.role.startsWith('Onward'))).toHaveLength(3);
  });
});

describe('Credit/debit rotation engine requires supporting evidence (Part 2C)', () => {
  test('one similar-amount credit/debit pair between unrelated parties is NOT a finding', () => {
    const r = analyze(statement([
      ['02/01/2026', 'NEFT FROM CLIENT ONE PAYMENT', 0, 50000],
      ['03/01/2026', 'IMPS TO VENDOR TWO', 49000],
    ]));
    expect(r.cashout_patterns.filter(f => ['MATCHED_ROUND_TRIP', 'UNUSUAL_FUND_MOVEMENT'].includes(f.pattern_type))).toEqual([]);
  });

  test('money sent to and returned by the same party twice -> MATCHED_ROUND_TRIP MEDIUM; once -> LOW', () => {
    const twice = analyze(statement([
      ['02/01/2026', 'IMPS TO VIKAS JADHAV', 40000],
      ['04/01/2026', 'IMPS FROM VIKAS JADHAV', 0, 40000],
      ['02/02/2026', 'IMPS TO VIKAS JADHAV', 60000],
      ['03/02/2026', 'IMPS FROM VIKAS JADHAV', 0, 59500],
    ]));
    const f = byType(twice, 'MATCHED_ROUND_TRIP')[0];
    expect(f).toBeDefined();
    expect(f.counterparty).toBe('VIKAS JADHAV');
    expect(['MEDIUM', 'HIGH']).toContain(f.confidence);
    const once = analyze(statement([['02/01/2026', 'IMPS TO VIKAS JADHAV', 40000], ['04/01/2026', 'IMPS FROM VIKAS JADHAV', 0, 40000]]));
    expect(byType(once, 'MATCHED_ROUND_TRIP')[0].confidence).toBe('LOW');
  });

  test('multiple credits pooled into one large debit, twice -> AGGREGATED_CREDIT_PATTERN', () => {
    const r = analyze(statement([
      ['02/01/2026', 'UPI FROM ANIL MORE', 0, 30000],
      ['02/01/2026', 'UPI FROM PRIYA NAIK', 0, 45000],
      ['03/01/2026', 'UPI FROM DEEPAK RAO', 0, 25000],
      ['04/01/2026', 'RTGS TO KISHOR TRADING ACCOUNT', 99500],
      ['10/02/2026', 'UPI FROM ANIL MORE', 0, 60000],
      ['11/02/2026', 'UPI FROM PRIYA NAIK', 0, 40000],
      ['12/02/2026', 'RTGS TO KISHOR TRADING ACCOUNT', 99000],
    ]));
    const f = byType(r, 'AGGREGATED_CREDIT_PATTERN')[0];
    expect(f).toBeDefined();
    expect(f.confidence).not.toBe('LOW');
    expect(f.transactions.filter(t => t.role === 'Pooled credit')).toHaveLength(5);
  });

  test('a credit withdrawn almost entirely as cash within 2 days is flagged (not HIGH on a single occurrence)', () => {
    const r = analyze(statement([
      ['02/01/2026', 'NEFT FROM SOMEONE', 0, 80000],
      ['03/01/2026', 'ATM WDL CASH', 79000],
    ]));
    const f = r.cashout_patterns.find(x => x.pattern_type === 'UNUSUAL_FUND_MOVEMENT');
    expect(f).toBeDefined();
    expect(f.confidence).toBe('MEDIUM');
  });
});

describe('Self-transfer vs third-party transfers (Part 2D)', () => {
  test('own-account transfers are a LOW informational SELF_TRANSFER_PATTERN and never income', () => {
    const r = analyze(statement([
      ['02/01/2026', 'Fund transfer INF/INFT/000081245209/Self', 0, 50000],
      ['02/02/2026', 'Fund transfer INF/INFT/000081245310/Self', 0, 50000],
      ['20/02/2026', 'Fund transfer INF/INFT/000081245421/Self', 30000],
    ]));
    const f = byType(r, 'SELF_TRANSFER_PATTERN')[0];
    expect(f).toBeDefined();
    expect(f.confidence).toBe('LOW');
    expect(r.credit_assessment.employer_name).toBe('');
    expect(r.all_transactions.filter(t => t.primary_category === 'SELF_TRANSFER_IN')).toHaveLength(2);
  });

  test('repeated credits from one individual that are passed straight on -> REPEATED_SAME_PARTY_CREDITS flagged', () => {
    const r = analyze(statement([
      ['02/01/2026', 'UPI FROM MAHESH GAIKWAD', 0, 20000],
      ['02/01/2026', 'UPI TO KAVITA SHINDE', 19800],
      ['09/01/2026', 'UPI FROM MAHESH GAIKWAD', 0, 20000],
      ['10/01/2026', 'UPI TO NITIN PAWAR', 19900],
      ['16/01/2026', 'UPI FROM MAHESH GAIKWAD', 0, 20000],
      ['23/01/2026', 'UPI FROM MAHESH GAIKWAD', 0, 20000],
    ]));
    const all = r.cashout_patterns.filter(f => /MAHESH/.test(f.counterparty) || f.pattern_type === 'UNUSUAL_FUND_MOVEMENT');
    expect(all.length).toBeGreaterThan(0);
    // UPI person-to-person credits are never adopted as salary.
    expect(r.credit_assessment.employer_name).not.toMatch(/MAHESH/);
  });
});

describe('Trading & Investment consolidation (Part 3)', () => {
  const tx = statement([
    ['02/01/2026', 'NEFT ZERODHA BROKING LTD DEPOSIT', 50000],
    ['05/01/2026', 'ACH-DR HDFC MUTUAL FUND SIP 0045', 5000],
    ['05/02/2026', 'ACH-DR HDFC MUTUAL FUND SIP 0045', 5000],
    ['10/01/2026', 'ASBA IPO BLOCK XYZ LTD', 15000],
    ['12/01/2026', 'NEFT NSCCL CLEARING PAYOUT', 0, 12000],
    ['15/01/2026', 'ZERODHA DP CHARGES DEMAT', 35.4],
    ['20/01/2026', 'NEFT ZERODHA BROKING LTD WITHDRAWAL', 0, 30000],
    ['25/01/2026', 'ACH C- INFOSYS LTD FINAL DIVIDEND', 0, 1800],
  ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))));
  const r = analyze(tx);
  const ti = r.trading_investment;

  test('broker-wise deposits/withdrawals/charges and investment sub-types', () => {
    const z = ti.broker_summary.find(b => b.broker === 'ZERODHA');
    expect(z.deposits_total).toBe(50000);
    expect(z.withdrawals_total).toBe(30000);
    expect(ti.clearing_credits.total).toBe(12000);
    expect(ti.mf_investments.sip_count).toBe(2);
    expect(ti.ipo_applications.count).toBe(1);
    expect(ti.dividends.total).toBe(1800);
    expect(ti.charges.count).toBe(1);
    expect(ti.note).toMatch(/NOT trading profit or loss/);
  });

  test('investment debits (SIP mandate, IPO) are never EMI obligations', () => {
    expect(r.emi_obligations).toEqual([]);
    expect(r.credit_assessment.total_emi_burden).toBe(0);
  });
});

describe('EMI bounce and recovery (Part 4)', () => {
  const tx = statement([
    ['05/01/2026', 'ACH D- BAJAJ FINANCE LTD EMI', 15000],
    ['05/02/2026', 'ACH D- BAJAJ FINANCE LTD EMI', 15000],
    ['05/02/2026', 'ACH RETURN BAJAJ FINANCE LTD INSUFFICIENT FUNDS', 0, 15000],
    ['06/02/2026', 'NACH RTN CHRG BAJAJ FINANCE', 590],
    ['07/02/2026', 'ACH D- BAJAJ FINANCE LTD EMI', 15000],
    ['05/03/2026', 'ACH D- BAJAJ FINANCE LTD EMI', 15000],
  ], 20000);
  const r = analyze(tx);
  const L = r.emi_ledger;

  test('failed on the 5th, recovered on the 7th = one obligation, one bounce, one recovery, two days', () => {
    expect(r.emi_obligations.filter(o => !o.probable_charges)).toHaveLength(1);
    expect(r.emi_obligations[0].amount).toBe(15000);
    const bounce = L.rows.find(x => x.bounce_type === 'CONFIRMED');
    expect(bounce.lender).toBe('BAJAJ FINANCE');
    expect(bounce.bounce_count).toBe(1);
    expect(bounce.debit_date).toBe('05/02/2026');
    expect(bounce.recovery_date).toBe('07/02/2026');
    expect(bounce.recovery_amount).toBe(15000);
    expect(bounce.days_to_recover).toBe(2);
    expect(bounce.bounce_charges).toBe(590);
    expect(bounce.final_status).toBe('BOUNCED - RECOVERED');
    expect(L.summary.confirmed_bounce_events).toBe(1);
    expect(L.summary.recovered).toBe(1);
  });

  test('the recovery is not counted as another EMI and the grid shows the month once', () => {
    expect(L.rows.filter(x => x.final_status === 'PAID')).toHaveLength(2);
    const grid = r.emi_payment_grid[0].monthly_grid;
    expect(grid.map(g => g.status)).toEqual(['PAID', 'BOUNCED_RECOVERED', 'PAID']);
    expect(r.risk_flags.filter(f => f.type === 'BOUNCE')).toHaveLength(1);
    expect(r.risk_flags.find(f => f.type === 'BOUNCE').severity).toBe('MEDIUM');
  });

  test('a Rs.590 lender-collected charge cluster is not a separate EMI obligation in FOIR', () => {
    const tx2 = statement([
      ['02/01/2026', 'BAJAJ FINANCE LTD AUTO_CD', 22198], ['02/02/2026', 'BAJAJ FINANCE LTD AUTO_CD', 22198],
      ['10/01/2026', 'BAJAJ FINANCE LTD AUTO_CD', 590], ['10/02/2026', 'BAJAJ FINANCE LTD AUTO_CD', 590],
    ], 100000);
    const r2 = analyze(tx2);
    const charges = r2.emi_obligations.find(o => o.amount === 590);
    expect(charges.probable_charges).toBe(true);
    expect(r2.credit_assessment.total_emi_burden).toBe(22198);
  });
});

describe('Income analysis (Part 5)', () => {
  test('split salary, delay and 3-month average', () => {
    const r = analyze(statement([
      ['01/01/2026', 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 80000],
      ['01/02/2026', 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 50000],
      ['03/02/2026', 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 30000],
      ['09/03/2026', 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 80000],
    ]));
    const inc = r.income_analysis;
    expect(inc.detected).toBe(true);
    expect(inc.split_months.map(m => m.month)).toEqual(['Feb-26']);
    expect(inc.avg_3m).toBe(80000);
    expect(inc.delays.map(d => d.month)).toEqual(['Mar-26']);
    expect(r.credit_assessment.estimated_monthly_income).toBe(80000);
  });
});

describe('Banking behaviour, reconciliation and manual reclassification (Parts 6, 9)', () => {
  const tx = statement([
    ...salaryRows(['01', '02']),
    ['05/01/2026', 'ACH D- HDFC BANK LOAN EMI', 20000],
    ['05/02/2026', 'ACH D- HDFC BANK LOAN EMI', 20000],
    ['10/01/2026', 'UPI/SWIGGY/FOOD', 650],
    ['15/02/2026', 'NEFT FROM RAJESH PATIL CONSULTING FEES', 0, 30000],
  ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))), 5000);
  const r = analyze(tx);

  test('balance before/after every EMI debit and day-weighted ABB', () => {
    const emiRows = r.banking_summary.major_transactions.filter(m => m.type === 'EMI DEBIT');
    expect(emiRows).toHaveLength(2);
    emiRows.forEach(m => expect(m.balance_before - m.debit).toBeCloseTo(m.balance_after, 2));
    expect(r.banking_summary.average_daily_balance).toBeGreaterThan(0);
    expect(r.banking_summary.monthly_balances.length).toBe(2);
  });

  test('every transaction has exactly one primary category and totals reconcile to the statement', () => {
    expect(r.all_transactions.every(t => t.primary_category)).toBe(true);
    expect(r.reconciliation.reconciled).toBe(true);
    expect(r.reconciliation.balance_chain_breaks).toBe(0);
    expect(r.reconciliation.credit_difference).toBe(0);
  });

  test('manual reclassification re-runs the analysis: a credit forced to OTHER_INCOME is re-categorised; IGNORE removes an EMI debit', () => {
    const consulting = r.all_transactions.find(t => /RAJESH/.test(t.description));
    const emi = r.all_transactions.find(t => /HDFC BANK LOAN/.test(t.description));
    const r2 = rebuildAnalysis(r, { [consulting.txn_id]: 'OTHER_INCOME', [emi.txn_id]: 'IGNORE' });
    expect(r2.manual_overrides[consulting.txn_id]).toBe('OTHER_INCOME');
    expect(r2.all_transactions.find(t => t.txn_id === consulting.txn_id).primary_category).toBe('OTHER_INCOME');
    expect(r2.all_transactions.find(t => t.txn_id === emi.txn_id).primary_category).toBe('MANUAL_EXCLUDED');
    // One HDFC debit left (<2 occurrences) - no longer a recurring obligation.
    expect(r2.emi_obligations.find(o => /HDFC/.test(o.party))).toBeUndefined();
    expect(r2.credit_assessment.total_emi_burden).toBe(0);
    // Original result untouched.
    expect(r.all_transactions.find(t => t.txn_id === emi.txn_id).primary_category).toBe('LOAN_EMI');
  });

  test('recommendation is a review depth, never an approve/reject', () => {
    expect(['STANDARD REVIEW', 'VERIFY BEFORE DECISION', 'DETAILED MANUAL REVIEW']).toContain(r.credit_assessment.recommendation);
    expect(r.analyst_assessment.disclaimer).toMatch(/does not approve or reject/);
  });
});

describe('runBehaviourDetectors() no longer emits the evidence-free legacy cashout list', () => {
  test('cashout_patterns comes only from the evidence-scored engine', () => {
    const det = runBehaviourDetectors([{ date: '01/01/2026', description: 'X', debit: 0, credit: 5, balance: 5 }], '');
    expect(det.cashout_patterns).toBeUndefined();
  });
});

describe('Short-keyword substring false positives (2026-12 real-world bug class)', () => {
  test('"MPL" gambling app does not match SAMPLE / COMPLETE / TEMPLE', () => {
    const r = analyze(statement([['02/01/2026', 'ASBA IPO BLOCK SAMPLE LTD', 15000], ['03/01/2026', 'UPI/SHREE TEMPLE TRUST/DONATION', 501], ['04/01/2026', 'UPI/MPL/GAMES', 2000]]));
    const gambling = r.risk_flags.filter(f => f.type === 'GAMBLING');
    expect(gambling).toHaveLength(1);
    expect(gambling[0].description).toMatch(/MPL\/GAMES/);
  });

  test('"BY CASH - BRANCH" deposits are not Branch-app loan disbursals; an EMI return credit is not a disbursal', () => {
    const r = analyze(statement([
      ['02/01/2026', 'BY CASH DEPOSIT BRANCH', 0, 15000],
      ['05/01/2026', 'ACH RETURN BAJAJ FINANCE LTD INSUFFICIENT FUNDS', 0, 18500],
    ]));
    expect(r.small_loan_disbursals.disbursal_count).toBe(0);
    expect(r.risk_flags.some(f => f.type === 'LOAN_STACKING')).toBe(false);
  });

  test('salary from a Navi Mumbai employer / a person named Navin is not treated as a Navi loan', () => {
    const r = analyze(statement([
      ['01/01/2026', 'NEFT SALARY ORBIT SYSTEMS NAVI MUMBAI', 0, 60000],
      ['01/02/2026', 'NEFT SALARY ORBIT SYSTEMS NAVI MUMBAI', 0, 60000],
      ['10/01/2026', 'IMPS FROM NAVIN DESAI', 0, 5000],
    ]));
    expect(r.credit_assessment.employer_name).toMatch(/ORBIT/);
    expect(r.small_loan_disbursals.disbursal_count).toBe(0);
    const real = buildAllTransactions([{ date: '01/01/2026', description: 'NAVI FINSERV LOAN DISBURSAL', credit: 20000, debit: 0, balance: 1 }]);
    expect(real[0].category).toBe('LOAN_DISBURSAL');
  });
});

// Synthetic reproductions of bugs found on a real Axis Bank salary-account
// statement (2026-12). No real customer data.

describe('Real Axis statement bugs (2026-12)', () => {
  test('"HDFC BANK LIMITED" footer label no longer deletes an ACH-DR-HDFC BANK LIMITED narration line', () => {
    const lines = ['OPENING BALANCE 100000.00', 'ACH-DR-HDFC BANK LIMITED-', '07-04-2026 0000467635554-UTIB701220 9549.00 90451.00 008', 'HDFC BANK LIMITED'];
    const tx = linesToTransactions(lines, '', 'HEADER_ONLY');
    expect(tx).toHaveLength(1);
    expect(tx[0].description).toMatch(/^ACH-DR-HDFC BANK LIMITED/);
    expect(tx[0].description).not.toMatch(/ 008$/);
  });

  test('"OPENING BALANCE" line seeds the first row, so the first debit is not lost', () => {
    const tx = linesToTransactions(['OPENING BALANCE 170375.98', 'UPI/P2A/485242757499/REDDAM VENKATA', '01-04-2026 SIVA R/Paymen/BANK OF BARODA 2000.00 168375.98 008'], '', 'HEADER_ONLY');
    expect(tx[0].debit).toBe(2000);
  });

  const months = ['04', '05', '06', '07', '08'];
  const refs = ['WME7XMFTPFQK7H', '6H8Q1JHFT1LAN6', 'C6E5PUPY1L3TAS', 'JUWE2J59WRSDP7', 'FGCXUIT9EMQ9LC'];
  const emiStatement = () => statement([
    ...months.map(m => [`01/${m}/2026`, 'NEFT SALARY ACME TECHNOLOGIES PVT LTD', 0, 180000]),
    ...months.map((m, i) => [`03/${m}/2026`, `ACH-DR-DIGIOPRESENTMENT- ${refs[i]}-UTIB701300`, 21688]),
    ...months.map(m => [`05/${m}/2026`, `PPR181713740590_EMI_05-${m}-2026_TEST CUSTOMER`, 30165]),
    ...months.map(m => [`07/${m}/2026`, 'ACH-DR-HDFC BANK LIMITED-0000467635554-UTIB701220', 9549]),
    ...months.map(m => [`07/${m}/2026`, 'ACH-DR-HDFC BANK LIMITED-0000156148715-UTIB701260', 49948]),
    ['13/05/2026', 'UPI/P2M/591383999009/VIVIFI India Finance /UPIPay/Kotak', 133349.36],
    ['27/05/2026', 'IMPS/P2A/612714387649/VIVIFIIN/ICICIBAN/FTTransf', 0, 124680],
  ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))), 300000);

  test('_EMI_ (underscore) and random-reference NACH mandates are monthly EMIs; two HDFC loans stay separate', () => {
    const r = analyze(emiStatement());
    const amt = r.emi_obligations.filter(o => !o.one_time_repayment).map(o => o.amount).sort((a, b) => a - b);
    expect(amt).toEqual([9549, 21688, 30165, 49948]);
    expect(r.emi_obligations.find(o => o.amount === 21688).party).toMatch(/DIGIO/);
    expect(r.credit_assessment.total_emi_burden).toBe(9549 + 21688 + 30165 + 49948);
  });

  test('a single lump repayment is a one-time repayment, not a monthly EMI; a glued "VIVIFIIN" credit is a loan disbursal', () => {
    const r = analyze(emiStatement());
    // Never a monthly obligation in FOIR (single payment -> one-time repayment, or not an obligation at all).
    expect(r.emi_obligations.filter(o => /VIVIFI/.test(o.party) && !o.one_time_repayment)).toEqual([]);
    expect(r.small_loan_disbursals.disbursals.some(d => d.amount === 124680)).toBe(true);
  });

  test('an EMI paid at the exact amount through a different channel is not a missed month; a not-yet-due final month is not missed', () => {
    const tx = statement([
      ['03/04/2026', 'UPI/P2M/1/Kreditbee /Paymen/YesBank', 23897], ['03/05/2026', 'UPI/P2M/2/Kreditbee /Paymen/YesBank', 23897],
      ['03/06/2026', 'UPI/P2M/3/Kreditbee /Paymen/YesBank', 23897], ['03/07/2026', 'UPI/P2M/4/KBSURY /Paymen/YES BANK', 23897],
      ['03/08/2026', 'UPI/P2M/5/Kreditbee /Paymen/YesBank', 23897], ['02/09/2026', 'UPI/P2M/6/GROCERY', 500],
    ], 200000);
    const r = analyze(tx);
    const g = r.emi_payment_grid.find(o => o.party === 'KREDITBEE');
    expect(g.missed_count).toBe(0);
    expect(g.monthly_grid[g.monthly_grid.length - 1].status).toBe('NOT_DUE_YET');
    expect(r.emi_ledger.summary.paid_other_channel).toBe(1);
  });

  test('own-account transfers with truncated/glued names and a shared account reference are recognised as self', () => {
    const r = analyze(statement([
      ['02/05/2026', 'IMPS/P2A/612217547485/AMBATISI/STATEBAN/BillPaym/9199667812569002000', 0, 125000],
      ['03/05/2026', 'UPI/P2A/609312253827/AMBATI S/SBIN/UPI/', 0, 61500],
      ['06/05/2026', 'IMPS/P2A/612615339611/AMBATISIVAPRASADRED/X457385/STATEBANKOFINDIA/Oth', 200000],
      ['13/07/2026', 'IMPS/P2A/619414071792//X457385/AXB/Others-Ka', 70000],
      ['14/07/2026', 'UPI/P2A/1/Mr AMBATI BHASKARA R/Paymen/INDIAN BANK', 25000],
    ]), 'AMBATI SIVAPRASAD REDDY');
    const cat = d => r.all_transactions.find(t => t.description.includes(d)).primary_category;
    expect(cat('AMBATISI/')).toBe('SELF_TRANSFER_IN');
    expect(cat('AMBATI S/SBIN')).toBe('SELF_TRANSFER_IN');
    expect(cat('X457385/AXB')).toBe('SELF_TRANSFER_OUT');
    expect(cat('BHASKARA')).not.toMatch(/SELF/); // a relative, not the customer
  });

  test('payee bank "AIRTEL PAYMENTS BANK" is not a wallet; small P2M spending never creates same-party findings', () => {
    const r = analyze(statement([
      ['27/05/2026', 'UPI/P2A/844269566699/Mukram /Pay mo/AIRTEL PAYMENTS BANK', 48711.4],
      ...['01', '05', '09', '13', '17'].map(d => [`${d}/06/2026`, 'UPI/P2M/1/RELIANCE JIO INFOCOMM/JIO20B/CITIBANK CORPORATE', 39]),
      ...['02', '06', '10'].map(d => [`${d}/06/2026`, 'UPI/P2M/1/MAHADEV STORES/Paymen/YES BANK', 8000]),
    ]));
    expect(r.cashout_patterns.find(f => f.pattern_type === 'WALLET_LOADING_SUSPECTED')).toBeUndefined();
    expect(r.cashout_patterns.filter(f => f.pattern_type === 'REPEATED_SAME_PARTY_DEBITS')).toEqual([]);
  });

  test('a credit from a credit-card account is flagged as card-to-bank money; a PF claim goes to attention', () => {
    const r = analyze(statement([
      ['27/05/2026', 'NEFT/IN22614707086836/ICICI BANK LTD CREDIT CARD W/ICICI BANK LIMITED/CC ICICI PLCC', 0, 365000],
      ['21/07/2026', 'ACH-CR-Claim Payment for PF-NACH-CMP0000000151104', 0, 415000],
    ]));
    expect(r.cashout_patterns.find(f => f.pattern_type === 'CARD_CASHOUT_SUSPECTED').confidence).not.toBe('LOW');
    expect(r.analyst_assessment.attention_required.some(a => /Provident fund/.test(a))).toBe(true);
  });

  test('NCD interest of a few hundred rupees from a lender-named company is not a loan disbursal', () => {
    const r = analyze(statement([['19/09/2026', 'NEFT/IN22626221221632/NAVI FINSERV LIMITED/ICICI BANK LIMITED/NAVI FINSERV LIMITED', 0, 158], ['21/10/2026', 'NEFT/IN22629402695871/NAVI FINSERV LIMITED/ICICI', 0, 153]]));
    expect(r.small_loan_disbursals.disbursal_count).toBe(0);
  });
});

// Synthetic reproductions of bugs found on a real HDFC Bank statement (2026-12).
describe('Real HDFC statement bugs (2026-12)', () => {
  test('negative ("-4,277.53") and zero ("0.00") running balances are read correctly', () => {
    const tx = linesToTransactions([
      '01/09/26 UPI-SHOP 0000214568057095 01/09/26 28.00 80.65',
      '01/09/26 ACH D- INNOFIN SOLUTIONS PR-D6YJBS63GZTT 0000003260962849 01/09/26 4,358.18 -4,277.53',
      '01/09/26 ACH D- INNOFIN SOLUTIONS PR-D6YJBS63GZTT 0000003260962849 01/09/26 4,358.18 80.65',
      '06/09/26 ACH DEBIT RETURN CHARGES 050926-EPR27249 EPR2724919557651 06/09/26 80.65 0.00',
    ], '', 'TRAILING_ONLY');
    expect(tx[1].debit).toBe(4358.18);
    expect(tx[1].balance).toBe(-4277.53);
    expect(tx[1].description).not.toMatch(/-\s*$/);
    expect(tx[2].credit).toBe(4358.18);
    expect(tx[3].balance).toBe(0);
    expect(tx[3].debit).toBe(80.65);
  });

  test('HDFC end-of-statement summary opening balance seeds the first row', () => {
    const tx = linesToTransactions(['01/06/26 UPI-AUTOPAY-SAFE 0000615267785264 01/06/26 540.00 79,449.38', 'Opening Balance Dr Count Cr Count Debits Credits Closing Bal', '79,989.38 1 0 540.00 0.00 79,449.38'], '', 'TRAILING_ONLY');
    expect(tx[0].debit).toBe(540);
  });

  const hdfc = () => statement([
    ['07/06/2026', 'EMI 165624616 CHQ S1656246160081 0626165', 33012], ['07/07/2026', 'EMI 165624616 CHQ S1656246160091 0726165', 33012],
    ['07/08/2026', 'EMI 165624616 CHQ S1656246160101 0826165', 33012], ['07/08/2026', 'EMI 165624616 CHQ S1656246160101 0826165', 0, 33012],
    ['08/08/2026', 'EMI 165624616 CHQ S1656246160101 0826165-4', 33012], ['09/08/2026', 'ACH DEBIT RETURN CHARGES 070826-EPR27239', 590],
    ['07/09/2026', 'EMI 165624616 CHQ S1656246160111 0926165', 33012],
    ['17/06/2026', 'UPI-TGSPDCL-TGSPDCLONLINE@YBL-YESB0YBLUP', 2023], ['18/07/2026', 'UPI-TGSPDCL-TGSPDCLONLINE@YBL-YESB0YBLUP', 2697],
  ].sort((a, b) => a[0].split('/').reverse().join('').localeCompare(b[0].split('/').reverse().join(''))), 20000);

  test('a debit followed by an identical-narration credit is a bounce; next-day re-debit is its recovery, with the charge attached', () => {
    const r = analyze(hdfc());
    const b = r.emi_ledger.rows.find(x => x.bounce_type === 'CONFIRMED');
    expect(b.lender).toBe('LOAN A/C 165624616');
    expect(b.failed_debit).toBe('07/08/2026');
    expect(b.recovery_date).toBe('08/08/2026');
    expect(b.days_to_recover).toBe(1);
    expect(b.bounce_charges).toBe(590);
    expect(r.emi_ledger.summary.confirmed_bounce_events).toBe(1);
    expect(r.emi_obligations.find(o => o.party === 'LOAN A/C 165624616').amount).toBe(33012);
    expect(r.emi_payment_grid[0].monthly_grid.map(g => g.status)).toEqual(['PAID', 'PAID', 'BOUNCED_RECOVERED', 'PAID']);
    expect(r.all_transactions.find(t => t.credit === 33012).primary_category).toBe('BOUNCE_RETURN');
  });

  test('TGSPDCL electricity bills are not EMIs (PDC substring)', () => {
    const r = analyze(hdfc());
    expect(r.emi_obligations.find(o => /TGSPDCL/.test(o.party))).toBeUndefined();
  });

  test('IB BILLPAY to a masked card number is a credit-card bill payment', () => {
    const [t] = buildAllTransactions([{ date: '07/08/2026', description: 'IB BILLPAY DR-HDFC5X-653029XXXXXX5131', debit: 40000, credit: 0, balance: 1 }]);
    expect(t.category).toBe('CREDIT_CARD_BILL_PAYMENT');
  });
});
