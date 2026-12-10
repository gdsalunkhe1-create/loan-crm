import { parseDate, mapProductType, cibilToProfile, bankStatementToProfile, buildCibilRow, buildBsaRow, passwordErrorKind, detectPayslipMonth, averageNetPay, averageGrossPay, buildProfileDraft, normalizeMobile, extractEmployerName, companyNameVariants, summarizeEmployer, normalizePersonName, treatmentPatch, treatmentChoice, loanReason, isTopUp, isBtCard, btChipText, rateAddOnLine, riskSegmentPatch, hlJointPatch, hlIncomeOkPatch, hlPayerPatch, cardActionPatch, cardOutstandingPatch, cardCountedShare, isZeroBalanceLoan, loanNeedsEmi, emiLooksTooLow, buildEnquiryList, ownBankEnquiries, plEnquiries90d, scorecardPatch, bureauTierPatch, bureauTierLabel, scorecardTone, isClosureNote, closureLineText, visibleClosurePlan, rankResults, pickedFirst, closeLoansPatch, closeAllSuggestion, summaryMethod, emiTenureOptions, rateAddOnText, treatmentNote, openIncomeHints, incomeHintText, incomeReminderText, companyForBank, typedCategoryPatch, manualCategoryBanks, manualCompany, isUnlistedFor, searchedIncorporationYear } from './underwritingAdapters';
import { parseSalaryText, netPayInWords } from '../pages/TaxCalculator';
import { evaluateBank } from './underwritingEngine';
import policy from './hdfc_pl_policy.json';
import kotak from './kotak_pl_policy.json';

// Shapes mirror real customer_cibil_data.accounts rows (all strings, two date formats).
const acc = (o) => ({ bankName: '', loanType: 'Personal Loan', status: 'Active', openDate: '', closedDate: '', tenure: '', emi: '', outstanding: '', overdue: '', dpds: '0', lateMonths: [], settlement: '', writtenOff: '', ...o });

test('parses both CIBIL date formats and ISO', () => {
  expect(parseDate('07/04/2026')).toEqual(new Date(2026, 3, 7));
  expect(parseDate('07 Jun 2026')).toEqual(new Date(2026, 5, 7));
  expect(parseDate('2026-10-09')).toEqual(new Date(2026, 9, 9));
});

test('maps CIBIL loan types', () => {
  expect(mapProductType('Short Term Personal Loan')).toBe('PL');
  expect(mapProductType('Kisan Credit Card')).toBe('KCC');
  expect(mapProductType('Corporate Credit Card')).toBe('CARD');
  expect(mapProductType('Loan on Credit Card')).toBe('CARD_LOAN');
  expect(mapProductType('Education Loan')).toBe('EDU');
  expect(mapProductType('Used Car Loan')).toBe('AUTO');
  expect(mapProductType('Property Loan')).toBe('HL');
  expect(mapProductType('Business Loan - Secured')).toBe('BL_SECURED');
  expect(mapProductType('Business Loan - Priority Sector- Small Busine')).toBe('BL');
  expect(mapProductType('Other')).toBe('OTHER');
});

test('non-BT types stay as full-EMI obligations in the engine', () => {
  const p = cibilToProfile({ report_date: '2026-10-09', accounts: [
    acc({ bankName: 'SBI', loanType: 'Education Loan', openDate: '01/01/2024', emi: '8000', outstanding: '300000' }),
    acc({ bankName: 'ICICI BANK', loanType: 'Loan on Credit Card', openDate: '01/01/2025', emi: '4000', outstanding: '60000' }),
    acc({ bankName: 'AXIS BANK', loanType: 'Business Loan - Secured', openDate: '01/01/2024', emi: '15000', outstanding: '900000' }),
  ] });
  const r = evaluateBank(policy, { netSalary: 100000, salaryAccountBank: 'ICICI Bank', company: { category: 'CAT A', categoryConfirmed: true }, ...p, credit: {} });
  r.obligations.loans.forEach((l) => {
    expect(l.obligation).toEqual({ amount: l.emi, rule: 'Full EMI' });
    expect(l.bt.ok).toBe(false);
  });
  expect(r.scenarios).toHaveLength(1);
});

test('open loans and cards, EMI progress from open date to today', () => {
  const p = cibilToProfile({ report_date: '2026-10-09', accounts: [
    acc({ bankName: 'ICICI BANK', openDate: '27/03/2025', tenure: '36', emi: '10,370', outstanding: '83640' }),
    acc({ bankName: 'HDFC BANK', loanType: 'Credit Card', outstanding: '45000', loanAmount: '1,50,000', openDate: '14/02/2024' }),
    acc({ bankName: 'AXIS BANK', status: 'Closed', closedDate: '01/01/2026' }),
  ] }, { today: new Date(2026, 9, 9) });
  expect(p.loans).toHaveLength(1);
  expect(p.loans[0]).toMatchObject({ productType: 'PL', emi: 10370, emisPaid: 18, emisRemaining: 18 });
  expect(p.cards).toEqual([{ id: 'C1', issuer: 'HDFC BANK', limit: 150000, openDate: '14/02/2024', outstanding: 45000, ownership: 'Individual', paidBeforeLoginWithProof: 0, action: 'keep' }]);
});

test('EMIs paid count to today, not the report date (an old report still shows the latest installments)', () => {
  // Disbursed 20 Jun 2026; report pulled 01 Aug 2026 (1 installment then); today 27 Oct 2026 -> 4.
  const row = { report_date: '2026-08-01', accounts: [acc({ bankName: 'INDUSIND BANK', openDate: '20/06/2026', tenure: '48', emi: '15,000', outstanding: '500000' })] };
  expect(cibilToProfile(row, { today: new Date(2026, 9, 27) }).loans[0]).toMatchObject({ emisPaid: 4, emisRemaining: 44 });
  // Capped at tenure; no tenure -> remaining unknown.
  const capped = { report_date: '2026-08-01', accounts: [acc({ openDate: '01/01/2025', tenure: '12' }), acc({ openDate: '01/01/2025' })] };
  const [a, b] = cibilToProfile(capped, { today: new Date(2026, 9, 27) }).loans;
  expect(a).toMatchObject({ emisPaid: 12, emisRemaining: 0 });
  expect(b).toMatchObject({ emisPaid: 21, emisRemaining: null });
});

test('credit flags: settlement, fresh loan after it, HDFC history, recent DPD', () => {
  const p = cibilToProfile({ report_date: '2026-10-09', accounts: [
    acc({ bankName: 'SHRIRAMFIN', status: 'Post (WO) Settled', closedDate: '10/10/2023' }),
    acc({ bankName: 'HDFC BANK', status: 'Closed', closedDate: '07 Jun 2026', dpds: '1-89 days (×16)', lateMonths: ['2026 JAN', '2025 JAN'] }),
    acc({ bankName: 'ICICI BANK', openDate: '01/01/2025' }),
  ] }, { today: new Date(2026, 9, 9) });
  expect(p.credit.settlementsOrWO).toBe(1);
  expect(p.credit.hdfcSettlementOrWO).toBe(false);
  expect(p.credit.freshLoanAfterSettlement).toEqual({ exists: true, emisPaid: 21 });
  expect(p.credit.hdfcBadHistory).toBe(true);
  expect(p.credit.overdueLast12m).toBe(true);
  expect(p.credit.dpdAcrossAllTrades).toBe(false);
});

test('bank statement: confirmed bounces in last 12 months, salary only when detected', () => {
  const b = bankStatementToProfile({ bank_name: 'HDFC Bank', result: {
    summary: { bank_name: 'HDFC Bank' },
    credit_assessment: { estimated_monthly_income: 84500.4 },
    positive_signals: [{ type: 'REGULAR_SALARY' }],
    ecs_returns: [
      { party: 'SBI CARD', return_date: '05/08/2026', bounce_type: 'CONFIRMED' },
      { party: 'BAJAJ', return_date: '05/07/2026', bounce_type: 'INFERRED_DATE_DRIFT' },
      { party: 'UNMATCHED', return_date: '' },
      { party: 'AXIS', return_date: '05/01/2024', bounce_type: 'CONFIRMED' },
    ],
  } }, new Date(2026, 9, 14));
  expect(b).toEqual({ bouncesLast12m: 1, bouncesOnlyCardOrGold: true, salaryAccountBank: 'HDFC Bank', salaryFromStatement: 84500 });
  expect(bankStatementToProfile({ result: { credit_assessment: { estimated_monthly_income: 50000 } } }).salaryFromStatement).toBeNull();
});

describe('direct uploads', () => {
  const now = new Date('2026-10-14T06:30:00Z');

  test('CIBIL row has exactly the fields CibilParser save() writes', () => {
    const parsed = { format: 'cibil', customerName: 'RAVI KUMAR', score: 742, accounts: [acc({})], enquiries: { total: 2 }, pan: 'ABCDE1234F', mobile: '9876543210' };
    expect(buildCibilRow(parsed, { leadId: 'L1', userId: 'U1', now })).toEqual({
      lead_id: 'L1', customer_name: 'RAVI KUMAR', cibil_score: 742, report_source: 'cibil', report_date: '2026-10-14',
      accounts: parsed.accounts, enquiries: { total: 2 }, uploaded_by: 'U1', uploaded_at: now.toISOString(),
    });
    expect(buildCibilRow({ ...parsed, customerName: '' }, { fallbackName: 'Lead Name', now }).customer_name).toBe('Lead Name');
  });

  test('bank statement row has exactly the fields SaveBsaToLead writes', () => {
    const result = { summary: { account_holder: 'RAVI', bank_name: 'HDFC Bank', statement_period: '01/04/2026 - 30/09/2026' } };
    expect(buildBsaRow(result, { leadId: 'L1', userId: 'U1', now })).toEqual({
      lead_id: 'L1', account_holder: 'RAVI', bank_name: 'HDFC Bank', statement_period: '01/04/2026 - 30/09/2026',
      result, uploaded_by: 'U1', uploaded_at: now.toISOString(),
    });
  });

  test('password errors from pdf.js and from CibilParser', () => {
    expect(passwordErrorKind({ name: 'PasswordException', code: 1 })).toBe('needs');
    expect(passwordErrorKind({ name: 'PasswordException', code: 2 })).toBe('wrong');
    expect(passwordErrorKind(new Error('NEEDS_PASSWORD'))).toBe('needs');
    expect(passwordErrorKind(new Error('WRONG_PASSWORD'))).toBe('wrong');
    expect(passwordErrorKind(new Error('Invalid PDF structure'))).toBeNull();
  });

  test('payslip month prefers the pay period over a joining date', () => {
    expect(detectPayslipMonth('Date of Joining 01 Jan 2020 Payslip for the month of March 2026')).toBe('Mar 2026');
    expect(detectPayslipMonth('Pay Period: Aug-26')).toBe('Aug 2026');
    expect(detectPayslipMonth('no dates here', 'salary_slip_sep_2026.pdf')).toBe('Sep 2026');
    expect(detectPayslipMonth('nothing', 'slip.pdf')).toBeNull();
  });

  test('payslip average ignores slips without net pay and beats the bank-statement salary', () => {
    const slips = [{ netPay: 82000 }, { netPay: 84000 }, { netPay: 0 }];
    expect(averageNetPay(slips)).toBe(83000);
    expect(averageNetPay([])).toBeNull();
    const bsaRow = { result: { credit_assessment: { estimated_monthly_income: 90000 }, positive_signals: [{ type: 'REGULAR_SALARY' }] } };
    expect(buildProfileDraft(null, bsaRow, { payslipNetPay: 83000 })).toMatchObject({ netSalary: 83000, netSalarySource: 'payslip' });
    expect(buildProfileDraft(null, bsaRow)).toMatchObject({ netSalary: 90000, netSalarySource: 'bank_statement' });
  });

  test('normalizes mobiles to the last 10 digits', () => {
    expect(normalizeMobile('+91 98765-43210')).toBe('9876543210');
  });
});

test('TaxCalculator parseSalaryText reads net pay labels', () => {
  expect(parseSalaryText('Earnings Basic 40,000 ... NET PAY 1,22,387.00').netPayMonthly).toBe(122387);
  expect(parseSalaryText('Net Amount Payable : Rs. 84,500').netPayMonthly).toBe(84500);
  expect(parseSalaryText('Take Home 61,250').netPayMonthly).toBe(61250);
  expect(parseSalaryText('Net Salary 55,000').netPayMonthly).toBe(55000);
  expect(parseSalaryText('Gross 90,000').netPayMonthly).toBe(0);
});

test('parseSalaryText reads the monthly gross (total earnings)', () => {
  const slip = 'Payslip Earnings Basic Salary 45,000 House Rent Allowance 22,500 Special Allowance 30,000 Bonus 8,250 '
    + 'Total Earnings 1,05,750 Deductions Provident Fund 5,400 NET PAY 98,150';
  expect(parseSalaryText(slip).grossMonthly).toBe(105750);
  expect(parseSalaryText('Payslip Earnings Basic 40,000 HRA 20,000 GROSS PAY 60,000 NET PAY 55,000').grossMonthly).toBe(60000);
  // A YTD / annual gross (far above the month's earnings) is ignored: summed earnings instead.
  expect(parseSalaryText('Payslip Earnings Basic 40,000 HRA 20,000 NET PAY 55,000 Gross Salary 7,20,000').grossMonthly).toBe(60000);
  // Not a payslip: no gross.
  expect(parseSalaryText('Gross Salary 90,000').grossMonthly).toBe(0);
});

test('averageGrossPay and buildProfileDraft carry the payslip gross', () => {
  expect(averageGrossPay([{ grossPay: 60000 }, { grossPay: 0 }, { grossPay: 64000 }])).toBe(62000);
  expect(averageGrossPay([{ grossPay: 0 }])).toBe(null);
  expect(averageGrossPay(null)).toBe(null);
  expect(buildProfileDraft(null, null, { payslipNetPay: 55000, payslipGrossPay: 62000 })).toMatchObject({ grossSalary: 62000, grossSalarySource: 'payslip' });
  expect(buildProfileDraft(null, null, {})).toMatchObject({ grossSalary: null, grossSalarySource: null });
});

test('parseSalaryText sums variable earning heads in the earnings table', () => {
  const withBonus = 'Earnings Amount Deductions Amount Basic Salary 45,000 Provident Fund 5,400 House Rent Allowance 22,500 '
    + 'Bonus 8,250 Professional Tax 200 Special Allowance 30,000 Total Earnings 1,05,750 NET PAY 98,150';
  expect(parseSalaryText(withBonus).variablePayMonthly).toBe(8250);
  // "Performance Bonus" counted once (not again as "Bonus"); several heads add up.
  const many = 'Earnings Basic 40,000 Performance Bonus 5,000 Incentives 2,000 Commission 1,500 Variable Allowance 500 GROSS PAY 49,000 NET PAY 45,000';
  expect(parseSalaryText(many).variablePayMonthly).toBe(9000);
  expect(parseSalaryText('Earnings Basic 40,000 HRA 20,000 NET PAY 55,000').variablePayMonthly).toBe(0);
  // TCS: Performance Pay is a regular monthly component, not variable pay.
  const tcs = 'Tata Consultancy Services Earnings Amount Deductions Amount Basic Salary 60,000 Provident Fund 7,200 '
    + 'House Rent Allowance 30,000 Professional Tax 200 Performance Pay 30,000 Income Tax 18,000 '
    + 'Special Allowance 45,000 Total Earnings 1,65,000 NET PAY 1,39,600';
  expect(parseSalaryText(tcs).variablePayMonthly).toBe(0);
  // Outside the earnings table (e.g. a statutory note after net pay) is ignored.
  expect(parseSalaryText('Earnings Basic 40,000 NET PAY 38,000 Bonus Act eligible 1').variablePayMonthly).toBe(0);
});

test('averageVariablePay averages over the payslips used for net pay; draft carries it as "from payslip"', () => {
  const { averageVariablePay } = require('./underwritingAdapters');
  const slips = [{ netPay: 98150, variablePay: 8250 }, { netPay: 90000, variablePay: 0 }, { netPay: 0, variablePay: 3000 }];
  expect(averageVariablePay(slips)).toBe(4125);
  expect(averageVariablePay([{ netPay: 90000 }])).toBeNull();
  expect(buildProfileDraft(null, null, { payslipNetPay: 94075, payslipVariablePay: 4125 }))
    .toMatchObject({ variablePayMonthly: 4125, variablePaySource: 'payslip' });
  expect(buildProfileDraft(null, null, { payslipNetPay: 94075 })).toMatchObject({ variablePayMonthly: null, variablePaySource: null });
});

describe('employer from payslip', () => {
  test('labelled field wins and stops at the next field on the row', () => {
    const text = 'Payslip for the month of March 2026 Company Name : Acme Technologies Pvt. Ltd. Employee Name : RAVI KUMAR Designation : Analyst';
    expect(extractEmployerName(text, [])).toBe('Acme Technologies Pvt. Ltd.');
    expect(extractEmployerName('Name of the Employer - Globex India Limited Month: Mar 2026', [])).toBe('Globex India Limited');
  });

  test('"Employer PF" in a deductions table is not read as the company', () => {
    expect(extractEmployerName('Deductions Employer PF 1,800 Employee PF 1,800', ['ZETA LABS', 'Payslip for March 2026'])).toBe('ZETA LABS');
  });

  test('header line with a company word, skipping title, address and the employee', () => {
    const lines = [
      'Salary Slip for the month of March 2026',
      'RAVI KUMAR',
      'INITECH SOLUTIONS PRIVATE LIMITED Bengaluru',
      '4th Floor, Prestige Tower, MG Road, Bengaluru 560001',
    ];
    expect(extractEmployerName('Employee Name: RAVI KUMAR Basic 40,000', lines)).toBe('INITECH SOLUTIONS PRIVATE LIMITED');
  });

  test('falls back to the first heading-like line; null for a logo-only header', () => {
    expect(extractEmployerName('', ['Payslip', 'Hooli', 'Plot 12, Sector 5, Noida 201301'])).toBe('Hooli');
    expect(extractEmployerName('Basic 40,000 Net Pay 52,000', ['Payslip - March 2026', 'Emp Code: 1042'])).toBeNull();
  });

  // TCS: company name only in the logo image; the first text line is a table header.
  const tcsLines = ['Employee Details Payment & Leave Details Location Details', 'Emp. No. 2345678 Name ABHILASH K', 'Base Br. TCS - HYDERABAD', 'Bank Name ICICI Bank'];
  const tcsText = tcsLines.join('\n') + '\nEarnings Basic Salary 60,000 Performance Pay 30,000 NET PAY 1,39,600';

  test('TCS logo-only payslip: header row and field rows skipped, "TCS" alias used (not the salary bank)', () => {
    expect(extractEmployerName(tcsText, tcsLines)).toBe('Tata Consultancy Services Limited');
    expect(extractEmployerName(tcsText, [])).toBe('Tata Consultancy Services Limited');
  });

  test('a real company line still wins over aliases; bank row alone gives no employer', () => {
    const lines = ['XYZ Private Limited', ...tcsLines];
    expect(extractEmployerName(tcsText, lines)).toBe('XYZ Private Limited');
    const bankOnly = ['Employee Details Payment & Leave Details Location Details', 'Bank Name ICICI Bank', 'Bank A/c No: HDFC Bank 50100123'];
    expect(extractEmployerName(bankOnly.join('\n'), bankOnly)).toBeNull();
    // Employer bank itself is still found when it is not in the bank row.
    expect(extractEmployerName('Bank Name ICICI Bank\nHDFC BANK Payslip for March 2026', [])).toBe('HDFC Bank Limited');
  });

  test('email domain fallback maps to the same alias', () => {
    const lines = ['Employee Details Payment & Leave Details Location Details', 'Bank Name SBI'];
    expect(extractEmployerName('Email ravi.k@infosys.com', lines)).toBe('Infosys Limited');
    expect(extractEmployerName('Email ravi@tech-mahindra.com', lines)).toBe('Tech Mahindra Limited');
    expect(extractEmployerName('Email ravi@gmail.com', lines)).toBeNull();
  });

  test('variants expand and shorten company suffixes', () => {
    expect(companyNameVariants('Acme Technologies Pvt. Ltd.')).toEqual([
      'ACME TECHNOLOGIES PVT. LTD',
      'ACME TECHNOLOGIES PRIVATE LIMITED',
      'ACME TECHNOLOGIES PVT LTD',
    ]);
    expect(companyNameVariants('Tata Consultancy Services Limited')).toEqual([
      'TATA CONSULTANCY SERVICES LIMITED',
      'TATA CONSULTANCY SERVICES LTD',
    ]);
    expect(companyNameVariants('Larsen & Toubro (India) Co.')).toEqual([
      'LARSEN & TOUBRO (INDIA) CO',
      'LARSEN AND TOUBRO INDIA COMPANY',
    ]);
    expect(companyNameVariants('Wipro Co. Pvt Ltd')).toContain('WIPRO COMPANY PRIVATE LIMITED');
    expect(companyNameVariants('  ')).toEqual([]);
  });

  test('latest month employer is used; a different employer is flagged', () => {
    const slips = [
      { month: 'Feb 2026', employerName: 'Old Corp Pvt Ltd' },
      { month: 'Mar 2026', employerName: 'New Labs Private Limited' },
      { month: null, employerName: null },
    ];
    expect(summarizeEmployer(slips)).toEqual({ employerName: 'New Labs Private Limited', differs: true });
    expect(summarizeEmployer([
      { month: 'Feb 2026', employerName: 'Acme Pvt. Ltd.' },
      { month: 'Mar 2026', employerName: 'ACME PRIVATE LIMITED' },
    ])).toEqual({ employerName: 'ACME PRIVATE LIMITED', differs: false });
    expect(summarizeEmployer([])).toEqual({ employerName: null, differs: false });
  });
});

describe('employer skips the customer name', () => {
  const lines = ['Pay Slip for March 2026', 'MR. RAVI KUMAR SHARMA S/O RAMESH SHARMA', 'Globex Engineering', 'Plot 12, Sector 5, Noida 201301'];

  test('a header line matching the lead / CIBIL name is skipped (titles and S/O ignored)', () => {
    // Without the name, the person line is the first heading-like line.
    expect(extractEmployerName('', lines)).toBe('MR. RAVI KUMAR SHARMA S/O RAMESH SHARMA');
    expect(extractEmployerName('', lines, { knownNames: ['Ravi Kumar Sharma'] })).toBe('Globex Engineering');
    // CIBIL often prints a shorter form of the name; every word of it still belongs to the line.
    expect(extractEmployerName('', ['RAVI SHARMA', 'Globex Engineering'], { knownNames: ['MR RAVI KUMAR SHARMA'] })).toBe('Globex Engineering');
  });

  test('a company line that merely shares a word with the name is kept', () => {
    expect(extractEmployerName('', ['SHARMA TECHNOLOGIES PVT LTD'], { knownNames: ['Ravi Kumar Sharma'] })).toBe('SHARMA TECHNOLOGIES PVT LTD');
  });

  test('normalizePersonName drops titles and the relation part', () => {
    expect(normalizePersonName('Mrs. Anita Rao W/O Suresh Rao')).toBe('ANITA RAO');
    expect(normalizePersonName('DR. K. S. Iyer')).toBe('K S IYER');
  });
});

describe('obligations table helpers', () => {
  test('Treatment dropdown maps to engine fields', () => {
    expect(treatmentPatch('auto')).toEqual({ closedBeforeLoginWithProof: false, treatment: 'auto' });
    expect(treatmentPatch('bt')).toEqual({ closedBeforeLoginWithProof: false, treatment: 'bt' });
    expect(treatmentPatch('obligate')).toEqual({ closedBeforeLoginWithProof: false, treatment: 'obligate' });
    expect(treatmentPatch('closed')).toEqual({ closedBeforeLoginWithProof: true, treatment: 'auto' });
    expect(treatmentChoice({ treatment: 'bt', closedBeforeLoginWithProof: true })).toBe('closed');
    expect(treatmentChoice({ treatment: 'obligate' })).toBe('obligate');
    expect(treatmentChoice({})).toBe('auto');
  });

  test('Reason column: BT in the best scenario, otherwise the engine rule', () => {
    const best = { bt: ['a'] };
    const line = (rule) => ({ obligation: { amount: 0, rule } });
    expect(loanReason({ id: 'a' }, line('Full EMI'), best)).toBe('BT');
    // Own-bank loan closed through the bank's top-up reads 'Top-up'.
    expect(loanReason({ id: 'a' }, line('Full EMI'), { bt: ['a'], topUp: ['a'] })).toBe('Top-up');
    expect(loanReason({ id: 'b' }, line('Only 2 EMI(s) left — not obligated'), best)).toBe('Only 2 EMI(s) left — not obligated');
    expect(loanReason({ id: 'c', closedBeforeLoginWithProof: true }, null, null)).toBe('Closed — EMI not counted');
    // Even if the BT plan somehow listed it, a closed row never reads BT.
    expect(loanReason({ id: 'a', closedBeforeLoginWithProof: true, treatment: 'bt' }, line('Closed before login (proof)'), best)).toBe('Closed — EMI not counted');
    expect(loanReason({ id: 'd' }, null, null)).toBe('');
  });

  test('CIBIL loans carry loan amount and default to Auto treatment', () => {
    const p = cibilToProfile({ report_date: '2026-10-09', accounts: [acc({ bankName: 'BAJAJ FIN', loanAmount: '2,00,000', outstanding: '120000', emi: '6000' })] });
    expect(p.loans[0]).toMatchObject({ loanAmount: 200000, treatment: 'auto', closedBeforeLoginWithProof: false });
  });
});

describe('multi-bank profile fields', () => {
  const row = {
    report_date: '2026-10-09', cibil_score: 768, enquiries: { last30: 2, last60: 5, last90: 8 },
    accounts: [
      acc({ bankName: 'ICICI BANK', status: 'Post (WO) Settled', closedDate: '10/10/2023' }),
      acc({ bankName: 'SHRIRAMFIN', status: 'Closed', closedDate: '01/01/2025', dpds: '57', lateMonths: ['May 2023 (57d)'] }),
      acc({ bankName: 'HDFC BANK', openDate: '01/01/2025', emi: '12000', outstanding: '300000', tenure: '48' }),
      acc({ bankName: 'SBI', loanType: 'Housing Loan', openDate: '01/01/2020', emi: '25000', outstanding: '2500000' }),
    ],
  };

  test('score, 90-day enquiries, settled and DPD lender names, HL payer', () => {
    const d = buildProfileDraft(row, null);
    expect(d.cibilScore).toBe(768);
    expect(d.credit.enquiries90d).toBe(8);
    expect(d.credit.settledLenders).toEqual(['ICICI BANK']);
    expect(d.credit.dpdLenders).toEqual(['SHRIRAMFIN']);
    expect(d.loans.find((l) => l.productType === 'HL').hlEmiPaidBy).toBeNull();
    expect(buildProfileDraft({ ...row, cibil_score: null, enquiries: null }, null)).toMatchObject({ cibilScore: null, credit: { enquiries90d: null } });
    // NTC: a CIBIL score of -1 stays -1; 0 / junk is still missing.
    expect(buildProfileDraft({ ...row, cibil_score: -1 }, null).cibilScore).toBe(-1);
    expect(buildProfileDraft({ ...row, cibil_score: '-1' }, null).cibilScore).toBe(-1);
    expect(buildProfileDraft({ ...row, cibil_score: 0 }, null).cibilScore).toBe(null);
  });

  test('one profile, each bank with its own category: HDFC and ICICI policies both evaluate', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const icici = require('./icici_pl_policy.json');
    const d = buildProfileDraft({ ...row, accounts: row.accounts.slice(1) }, null);
    const company = {
      name: 'ACME', category: null, categoryConfirmed: true,
      categoriesByBank: { hdfc_bank: 'CAT A', icici: 'Preferred' }, confirmedByBank: {},
    };
    const profile = { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company };
    const h = evaluateBank(hdfc, profile);
    const i = evaluateBank(icici, profile);
    expect(['ELIGIBLE', 'DEVIATION']).toContain(h.status);
    expect(i.status).toBe('DEVIATION'); // 8 enquiries in 90 days > ICICI max 6
    expect(i.deviations.join(' ')).toMatch(/8 enquiries in 90 days/);
    expect(Object.values(i.best.multiplier).some(Boolean)).toBe(false); // FOIR only
    expect(evaluateBank(icici, { ...profile, company: { ...company, confirmedByBank: { icici: false } } }).status).toBe('NEEDS_INPUT');
  });
});

describe('HL joint toggle and EMI payer', () => {
  const apply = (loan, patch) => ({ ...loan, ...patch });
  const hl = { id: 'h', productType: 'HL', emi: 30000, isJoint: false, coApplicantIncomeOk: null, hlEmiPaidBy: null };

  test('choosing a payer never changes isJoint', () => {
    const joint = apply(hl, hlJointPatch(true));
    expect(apply(joint, hlPayerPatch('co_applicant'))).toMatchObject({ isJoint: true, hlEmiPaidBy: 'co_applicant' });
    expect(hlPayerPatch('co_applicant')).toEqual({ hlEmiPaidBy: 'co_applicant' });
    expect(hlPayerPatch('')).toEqual({ hlEmiPaidBy: null });
    expect(apply(hl, hlPayerPatch('applicant')).isJoint).toBe(false);
  });

  test('"Both" is a payer option; unknown values are null', () => {
    expect(hlPayerPatch('both')).toEqual({ hlEmiPaidBy: 'both' });
    expect(hlPayerPatch('applicant')).toEqual({ hlEmiPaidBy: 'applicant' });
    expect(hlPayerPatch('someone')).toEqual({ hlEmiPaidBy: null });
  });

  test('ticking Joint sets isJoint only; co-applicant income stays not set', () => {
    expect(hlJointPatch(true)).toEqual({ isJoint: true });
    // Pre-ticked from CIBIL and then re-ticked: an earlier income answer survives.
    expect(apply({ ...hl, isJoint: true, coApplicantIncomeOk: true }, hlJointPatch(true)).coApplicantIncomeOk).toBe(true);
    expect(apply(hl, hlJointPatch(true)).coApplicantIncomeOk).toBeNull();
  });

  test('Co-applicant income OK is its own tick', () => {
    const joint = apply(hl, hlJointPatch(true));
    expect(apply(joint, hlIncomeOkPatch(true))).toMatchObject({ isJoint: true, coApplicantIncomeOk: true });
    expect(apply(joint, hlIncomeOkPatch(false))).toMatchObject({ isJoint: true, coApplicantIncomeOk: false });
  });

  test('unticking Joint clears co-applicant income and the payer back to not set', () => {
    const full = apply(apply(apply(hl, hlJointPatch(true)), hlIncomeOkPatch(true)), hlPayerPatch('both'));
    expect(apply(full, hlJointPatch(false))).toMatchObject({ isJoint: false, coApplicantIncomeOk: null, hlEmiPaidBy: null });
  });

  test('HDFC engine: joint HL counted on the co-applicant tick and the "both" payer', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const company = { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A' }, confirmedByBank: {} };
    const base = { netSalary: 150000, cibilScore: 780, salaryAccountBank: 'ICICI Bank', cards: [], company,
      credit: { enquiries90d: 0, enquiryList: [], dpdAccounts: [], loanAccountsEver: 2, settlementsOrWO: 0 } };
    const hlLoan = { ...hl, lender: 'SBI', outstanding: 3000000, emisPaid: 24, emisRemaining: 200, treatment: 'obligate' };
    const counted = (loan) => evaluateBank(hdfc, { ...base, loans: [loan] }).obligations.loans[0].obligation;
    expect(counted(hlLoan).amount).toBe(30000);                                                      // not joint: full EMI
    const joint = apply(hlLoan, hlJointPatch(true));
    const ok = counted(apply(joint, hlIncomeOkPatch(true)));
    expect(ok.amount).toBeLessThan(30000);                                                           // co-applicant income counted
    // 7 Dec: "Both" without the tick counts the full EMI; with it, HDFC's 50%.
    expect(counted(apply(joint, hlPayerPatch('both')))).toEqual({ amount: 30000, rule: "Joint HL — full EMI until 'Co-applicant income OK' is ticked" });
    expect(counted(apply(apply(joint, hlPayerPatch('both')), hlIncomeOkPatch(true)))).toEqual({ amount: 15000, rule: 'Joint HL paid by both — 50% of EMI' });
  });
});

describe('dpdAccounts for per-bank late-payment rules', () => {
  const row = {
    report_date: '2026-10-09', cibil_score: 770, enquiries: { last90: 2 },
    accounts: [
      acc({ bankName: 'AXIS BANK', loanType: 'Credit Card', outstanding: '40000', dpds: '30', lateMonths: ['Mar 2026 (30d)'] }),
      acc({ bankName: 'SHRIRAMFIN', status: 'Closed', closedDate: '10/10/2023', dpds: '57', lateMonths: ['May 2023 (57d)'] }),
      acc({ bankName: 'ICICI BANK', openDate: '01/01/2024', emi: '9000', outstanding: '200000', tenure: '48' }),
    ],
  };

  const today = new Date(2026, 9, 21);

  test('one entry per late account; cards are CC; 12-month window from the report date', () => {
    expect(cibilToProfile(row, { today }).credit.dpdAccounts).toEqual([
      { lender: 'AXIS BANK', productType: 'CC', inLast12m: true, monthsAgo: 7, count12m: 1 },
      { lender: 'SHRIRAMFIN', productType: 'PL', inLast12m: false, monthsAgo: 41, count12m: 0 },
    ]);
    // An overdue amount on an open account counts as late now even without a DPD reading.
    const overdue = cibilToProfile({ ...row, accounts: [acc({ bankName: 'KOTAK', overdue: '5000', dpds: '0' })] }, { today });
    expect(overdue.credit.dpdAccounts).toEqual([{ lender: 'KOTAK', productType: 'PL', inLast12m: true, monthsAgo: 0, count12m: 0 }]);
  });

  test('monthsAgo counts from the latest late month to today; count12m counts distinct late months in the last 12', () => {
    const late = acc({ bankName: 'BAJAJ FIN', dpds: '30', lateMonths: ['Jan 2026 (30d)', 'Aug 2026 (30d)', '2026 AUG (30)', 'Mar 2025 (60d)'] });
    expect(cibilToProfile({ ...row, accounts: [late] }, { today }).credit.dpdAccounts[0]).toMatchObject({ monthsAgo: 2, count12m: 2 });
    // A DPD with no dated month: no monthsAgo.
    const undated = acc({ bankName: 'BAJAJ FIN', dpds: '30' });
    expect(cibilToProfile({ ...row, accounts: [undated] }, { today }).credit.dpdAccounts[0]).toMatchObject({ monthsAgo: null, count12m: 0 });
  });

  test('loanAccountsEver counts non-card accounts, open or closed', () => {
    expect(cibilToProfile(row, { today }).credit.loanAccountsEver).toBe(2);
    expect(buildProfileDraft(row, null, { today }).credit.loanAccountsEver).toBe(2);
    const cardsOnly = { ...row, accounts: [row.accounts[0]] };
    expect(buildProfileDraft(cardsOnly, null, { today }).credit.loanAccountsEver).toBe(0);
  });

  test('HDFC v15: card late payment is an info note; one HDFC late payment is a deviation, two reject', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const company = { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A' }, confirmedByBank: {} };
    const base = { ...buildProfileDraft(row, null), netSalary: 120000, salaryAccountBank: 'ICICI Bank', company };
    const r = evaluateBank(hdfc, base);
    expect(r.risk.band).toBe('better');
    expect(r.notes.join(' ')).toMatch(/AXIS BANK/);
    const withHdfcLate = (n) => ({ ...base, credit: { ...base.credit, dpdAccounts: [...base.credit.dpdAccounts,
      ...Array.from({ length: n }, () => ({ lender: 'HDFC BANK', productType: 'PL', inLast12m: false }))] } });
    expect(evaluateBank(hdfc, withHdfcLate(1)).status).toBe('DEVIATION');
    expect(evaluateBank(hdfc, withHdfcLate(2)).status).toBe('NOT_ELIGIBLE');
  });
});

describe('credit card actions and table grouping', () => {
  const card = { id: 'C1', issuer: 'SBI CARD', outstanding: 80000, paidBeforeLoginWithProof: 0, action: 'keep' };

  test('Action dropdown maps to paidBeforeLoginWithProof', () => {
    expect(cardActionPatch(card, 'keep')).toEqual({ action: 'keep', paidBeforeLoginWithProof: 0 });
    expect(cardActionPatch(card, 'paid')).toEqual({ action: 'paid', paidBeforeLoginWithProof: 80000 });
    expect(cardActionPatch(card, 'close')).toEqual({ action: 'close', paidBeforeLoginWithProof: 80000 });
    // A close plan keeps covering the whole card when the outstanding is edited.
    expect(cardOutstandingPatch({ ...card, action: 'close' }, 95000)).toEqual({ outstanding: 95000, paidBeforeLoginWithProof: 95000 });
    expect(cardOutstandingPatch(card, 95000)).toEqual({ outstanding: 95000 });
  });

  test("card's share of the counted CC obligation", () => {
    const calc = { amount: 5000, total: 100000, lines: [{ id: 'C1', remaining: 80000 }, { id: 'C2', remaining: 20000 }] };
    expect(cardCountedShare(calc, 'C1')).toBe(4000);
    expect(cardCountedShare(calc, 'C2')).toBe(1000);
    expect(cardCountedShare({ ...calc, amount: 0 }, 'C1')).toBeNull(); // exempt: not counted
  });

  test('zero-balance group and missing EMI', () => {
    expect(isZeroBalanceLoan({ outstanding: 0, emi: 0 })).toBe(true);
    expect(isZeroBalanceLoan({ outstanding: 0, emi: 0, manual: true })).toBe(false);
    expect(isZeroBalanceLoan({ outstanding: 5000, emi: 0 })).toBe(false);
    expect(loanNeedsEmi({ productType: 'PL', outstanding: 5000, emi: 0 })).toBe(true);
    expect(loanNeedsEmi({ productType: 'GOLD', outstanding: 5000, emi: 0 })).toBe(false);
    expect(loanNeedsEmi({ productType: 'PL', outstanding: 0, emi: 0 })).toBe(false);
    expect(loanNeedsEmi({ productType: 'PL', outstanding: 5000, emi: 0, closedBeforeLoginWithProof: true })).toBe(false);
  });

  test('CIBIL cards get stable ids; engine card plan refers to them (HDFC v9)', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const row = { report_date: '2026-10-09', cibil_score: 770, enquiries: { last90: 1 }, accounts: [
      acc({ bankName: 'YES BANK', loanType: 'Credit Card', outstanding: '250000' }),
      acc({ bankName: 'SBI CARD', loanType: 'Credit Card', outstanding: '148000' }),
      acc({ bankName: 'ICICI BANK', openDate: '01/01/2024', emi: '9000', outstanding: '200000', tenure: '48' }),
    ] };
    const d = buildProfileDraft(row, null);
    expect(d.cards.map((c) => [c.id, c.action])).toEqual([['C0', 'keep'], ['C1', 'keep']]);
    const company = { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A' }, confirmedByBank: {} };
    const r = evaluateBank(hdfc, { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company });
    expect(r.obligations.cards.lines.map((l) => l.id)).toEqual(['C0', 'C1']);
    expect(r.cardPlan.closeCards.every((id) => ['C0', 'C1'].includes(id))).toBe(true);
    expect(r.cardPlan.gain).toBeGreaterThan(0);
  });
});

describe('enquiryList from the CIBIL enquiry table', () => {
  const { parseCibil, parsePaisaBazaar } = require('../pages/CibilParser');
  const TODAY = new Date(2026, 9, 16); // fixed 'today' so days-ago are deterministic
  const toRow = (parsed) => ({ report_date: '2026-10-16', cibil_score: parsed.score, enquiries: parsed.enquiries, accounts: [] });

  test('CIBIL.com format: every product type, days counted to today', () => {
    const raw = [
      'Report Date : 16/10/2026',
      'ENQUIRY DETAILS',
      'Member Name HDFC BANK Date Of Enquiry 04/10/2026 Enquiry Purpose Personal Loan – Enquiry Amount ₹5,00,000',
      'Member Name BAJAJ FINANCE LTD Date Of Enquiry 20/07/2026 Enquiry Purpose Consumer Loan – Enquiry Amount ₹40,000',
      'End of report',
    ].join('\n');
    const list = cibilToProfile(toRow(parseCibil(raw)), { today: TODAY }).credit.enquiryList;
    expect(list).toEqual([
      { lender: 'HDFC BANK', product: 'Personal Loan', date: '2026-10-04', daysAgo: 12 },
      { lender: 'BAJAJ FINANCE LTD', product: 'Consumer Loan', date: '2026-07-20', daysAgo: 88 },
    ]);
  });

  test('PaisaBazaar format: non-PL enquiries are kept too', () => {
    const text = [
      'Report Date: 16 Oct 2026',
      'Financial Institution Product Type Reported Date Amount',
      'ICICI BANK Personal Loan 01 Oct 2026 ₹3,00,000',
      'KREDITBEE Credit Card 20 Jul 2026 ₹10,000',
      'Tip',
    ].join(' ');
    const list = cibilToProfile(toRow(parsePaisaBazaar(text)), { today: TODAY }).credit.enquiryList;
    expect(list).toEqual([
      { lender: 'ICICI BANK', product: 'Personal Loan', date: '2026-10-01', daysAgo: 15 },
      { lender: 'KREDITBEE', product: 'Credit Card', date: '2026-07-20', daysAgo: 88 },
    ]);
  });

  test('saved rows (JSON dates), undated entries skipped, old rows fall back to items90', () => {
    const report = new Date(2026, 9, 16);
    const savedDate = JSON.parse(JSON.stringify({ d: new Date(2026, 9, 4) })).d; // ISO timestamp after a save
    expect(buildEnquiryList({ details: [
      { institution: 'HDFC BANK', product: 'Personal Loan', date: savedDate },
      { institution: 'AXIS BANK', product: 'Personal Loan', date: null },
      { institution: 'SBI', product: 'Personal Loan', date: 'n/a' },
    ] }, report)).toEqual([{ lender: 'HDFC BANK', product: 'Personal Loan', date: '2026-10-04', daysAgo: 12 }]);
    expect(buildEnquiryList({ items90: [{ institution: 'ICICI BANK', product: 'Personal Loan', date: '01 Oct 2026' }] }, report))
      .toEqual([{ lender: 'ICICI BANK', product: 'Personal Loan', date: '2026-10-01', daysAgo: 15 }]);
    expect(buildEnquiryList(null, report)).toEqual([]);
  });

  test('own-bank enquiry within 30 days: summary chip, and the engine rejects only that bank', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const icici = require('./icici_pl_policy.json');
    const enquiryList = [
      { lender: 'HDFC BANK', product: 'Personal Loan', date: '2026-10-04', daysAgo: 12 },
      { lender: 'ICICI BANK', product: 'Credit Card', date: '2026-10-10', daysAgo: 6 },   // not PL: ignored
    ];
    const policies = [{ bank_id: 'hdfc_bank', policy: hdfc }, { bank_id: 'icici', policy: icici }];
    expect(ownBankEnquiries(enquiryList, policies)).toEqual([{ bankId: 'hdfc_bank', short: 'HDFC', daysAgo: 12 }]);

    const row = { report_date: '2026-10-16', cibil_score: 780, enquiries: { last90: 2 }, accounts: [
      acc({ bankName: 'ICICI BANK', openDate: '01/01/2024', emi: '9000', outstanding: '200000', tenure: '48' }),
    ] };
    const d = buildProfileDraft(row, null);
    const company = { name: 'ACME', category: null, categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A', icici: 'Preferred' }, confirmedByBank: {} };
    const profile = { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company, credit: { ...d.credit, enquiryList } };
    const h = evaluateBank(hdfc, profile);
    expect(h.status).toBe('NOT_ELIGIBLE');
    expect(h.reasons.join(' ')).toMatch(/HDFC Bank enquiry 12 day\(s\) ago .* \(18 more\)/);
    expect(evaluateBank(icici, profile).status).not.toBe('NOT_ELIGIBLE');
  });
});

describe('enquiry wait and PL count', () => {
  test('daysAgo counts to today, not the CIBIL upload date', () => {
    const row = { report_date: '2026-09-20', enquiries: { details: [{ institution: 'HDFC BANK', product: 'Personal Loan', date: '04/09/2026' }] }, accounts: [] };
    // Uploaded 16 days after the enquiry, but the case is logged in on 17 Oct: 43 days.
    expect(cibilToProfile(row, { today: new Date(2026, 9, 17) }).credit.enquiryList[0].daysAgo).toBe(43);
    expect(buildProfileDraft(row, null, { today: new Date(2026, 8, 20) }).credit.enquiryList[0].daysAgo).toBe(16);
  });

  test('PL enquiries in 90 days from the list (auto loan / credit card not counted)', () => {
    const list = [
      { lender: 'HDFC BANK', product: 'Personal Loan', daysAgo: 12 },
      { lender: 'TATA MOTORS FIN', product: 'Auto Loan (Personal)', daysAgo: 20 },
      { lender: 'SBI CARD', product: 'Credit Card', daysAgo: 30 },
      { lender: 'BAJAJ FIN', product: 'Personal Loan', daysAgo: 95 },
      { lender: 'AXIS BANK', product: 'PERSONAL LOAN', daysAgo: 90 },
    ];
    expect(plEnquiries90d(list)).toBe(2);
    expect(plEnquiries90d([])).toBeNull();
    expect(plEnquiries90d(undefined)).toBeNull();
  });

  test('own-bank enquiry is a wait: not eligible now, figures kept, eligible after N days', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const row = { report_date: '2026-10-16', cibil_score: 780, enquiries: { last90: 1 }, accounts: [
      acc({ bankName: 'ICICI BANK', openDate: '01/01/2024', emi: '9000', outstanding: '200000', tenure: '48' }),
    ] };
    const d = buildProfileDraft(row, null);
    const company = { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A' }, confirmedByBank: {} };
    const credit = { ...d.credit, enquiryList: [{ lender: 'HDFC BANK', product: 'Personal Loan', date: '2026-10-05', daysAgo: 12 }] };
    const r = evaluateBank(hdfc, { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company, credit });
    expect(r.status).toBe('NOT_ELIGIBLE');
    expect(r.eligibleAfterWait).toBe(true);
    expect(r.waitDays).toBe(18);
    expect(r.best.conservativeAmount).toBeGreaterThan(0);
    // A permanent reason still returns early with no figures.
    const settled = evaluateBank(hdfc, { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company, credit: { ...credit, settledLenders: ['HDFC BANK'], settlementsOrWO: 1 } });
    expect(settled.status).toBe('NOT_ELIGIBLE');
    expect(settled.eligibleAfterWait).toBeUndefined();
    expect(settled.best).toBeUndefined();
  });
});

describe('Bank scorecard select', () => {
  const sc = kotak.scorecard;
  const kBase = {
    netSalary: 100000, salaryAccountBank: 'ICICI Bank',
    company: { category: 'CAT A', categoryConfirmed: true, categoriesByBank: { kotak: 'CAT A' } },
    loans: [{ id: 'icici', lender: 'ICICI BANK', productType: 'PL', outstanding: 150000, emi: 32000, emisPaid: 5, emisRemaining: 40 }],
    cards: [], credit: { enquiryList: [] },
  };

  test('patch sets one bank, keeps others, and — clears to null', () => {
    expect(scorecardPatch(undefined, 'kotak', 'Green')).toEqual({ scorecardByBank: { kotak: 'Green' } });
    expect(scorecardPatch({ other: 'Yellow' }, 'kotak', 'Red')).toEqual({ scorecardByBank: { other: 'Yellow', kotak: 'Red' } });
    expect(scorecardPatch({ kotak: 'Red' }, 'kotak', '')).toEqual({ scorecardByBank: { kotak: null } });
  });

  test('colour follows the value; rejected values are red', () => {
    expect(scorecardTone(sc, 'Super green')).toBe('green');
    expect(scorecardTone(sc, 'Green')).toBe('green');
    expect(scorecardTone(sc, 'Yellow')).toBe('amber');
    expect(scorecardTone(sc, 'Red')).toBe('red');
    expect(scorecardTone(sc, null)).toBeNull();
    expect(scorecardTone({ reject: ['Yellow'] }, 'Yellow')).toBe('red');
  });

  test('the selected value reaches the engine: a reject value is Not eligible', () => {
    const run = (v) => evaluateBank(kotak, { ...kBase, ...scorecardPatch(undefined, 'kotak', v) });
    expect(sc.reject).toContain('Red');
    expect(run('Red').status).toBe('NOT_ELIGIBLE');
    expect(run('Red').reasons.join()).toMatch(/Kotak scorecard: Red/);
    expect(run('Green').status).not.toBe('NOT_ELIGIBLE');
    expect(run('').status).not.toBe('NOT_ELIGIBLE');
  });
});

describe('Subject-to-closure plan', () => {
  const kBase = {
    netSalary: 100000, salaryAccountBank: 'ICICI Bank',
    company: { category: 'CAT A', categoryConfirmed: true, categoriesByBank: { kotak: 'CAT A' } },
    loans: [
      { id: 'icici', lender: 'ICICI BANK', productType: 'PL', outstanding: 150000, emi: 32000, emisPaid: 5, emisRemaining: 40 },
      { id: 'hl', lender: 'SBI', productType: 'HL', emi: 25000, emisPaid: 50, emisRemaining: 150 },
      { id: 'kb', lender: 'KRAZYBEE', productType: 'PL', outstanding: 40000, emi: 9582, emisPaid: 4, emisRemaining: 8 },
    ],
    cards: [], credit: { enquiryList: [] },
  };
  const fmts = { fmtAmount: (n) => `₹${n}`, fmtLakh: (n) => `${Math.round(n)}` };

  test('line text and closure notes are filtered from the blue notes', () => {
    const r = evaluateBank(kotak, kBase);
    const kb = r.closurePlan.find((c) => c.id === 'kb');
    expect(kb).toBeDefined();
    expect(closureLineText(kb, fmts)).toBe(
      `Subject to closure of KRAZYBEE (₹40000) → eligible ${Math.round(kb.newEligible)} (+${Math.round(kb.gain)}), in hand ${Math.round(kb.netInHandAfterClosing)} after paying it`,
    );
    expect(r.notes.some(isClosureNote)).toBe(true);
    expect(r.notes.filter((n) => !isClosureNote(n)).some((n) => /Subject to closure/.test(n))).toBe(false);
    expect(isClosureNote('Home loan counted as obligation — FOIR 75% applied')).toBe(false);
  });

  test('Mark closed sets Treatment to Closed before login, which drops the loan from the plan', () => {
    const r = evaluateBank(kotak, kBase);
    const kb = r.closurePlan.find((c) => c.id === 'kb');
    const loans = kBase.loans.map((l) => (l.id === kb.id ? { ...l, ...treatmentPatch('closed') } : l));
    expect(treatmentChoice(loans.find((l) => l.id === 'kb'))).toBe('closed');
    const after = evaluateBank(kotak, { ...kBase, loans });
    expect((after.closurePlan || []).map((c) => c.id)).not.toContain('kb');
    expect(after.best.eligibleAmount).toBeCloseTo(kb.newEligible, 0);
  });

  test('no plan when the bank declines for a permanent reason', () => {
    const r = evaluateBank(kotak, { ...kBase, scorecardByBank: { kotak: 'Red' } });
    expect(r.status).toBe('NOT_ELIGIBLE');
    expect(r.closurePlan || []).toEqual([]);
  });
});

test('closure plan is hidden on a permanent decline, kept during a wait', () => {
  const plan = [{ id: 'kb', lender: 'KRAZYBEE', outstanding: 40000, newEligible: 2000000, gain: 150000, netInHandAfterClosing: 1700000 }];
  expect(visibleClosurePlan({ status: 'ELIGIBLE', closurePlan: plan })).toBe(plan);
  expect(visibleClosurePlan({ status: 'DEVIATION', closurePlan: plan })).toBe(plan);
  expect(visibleClosurePlan({ status: 'NOT_ELIGIBLE', closurePlan: plan })).toEqual([]);
  expect(visibleClosurePlan({ status: 'NOT_ELIGIBLE', eligibleAfterWait: true, closurePlan: plan })).toBe(plan);
  expect(visibleClosurePlan({ status: 'NOT_ELIGIBLE', softFail: true, closurePlan: plan })).toBe(plan);
  expect(visibleClosurePlan({ status: 'ELIGIBLE' })).toEqual([]);
  expect(visibleClosurePlan(null)).toEqual([]);
});

test('HDFC closure line reads "Close before login (own funds)"', () => {
  const fmts = { fmtAmount: (n) => `₹${n}`, fmtLakh: (n) => `${n}` };
  const c = { id: 'kb', lender: 'KRAZYBEE', outstanding: 40000, newEligible: 2000000, gain: 150000, netInHandAfterClosing: 1700000 };
  expect(closureLineText({ ...c, mode: 'before_login' }, fmts))
    .toBe('Close before login (own funds): KRAZYBEE (₹40000) → eligible 2000000 (+150000), in hand 1700000 after paying it');
  expect(closureLineText({ ...c, mode: 'subject_to_closure' }, fmts)).toMatch(/^Subject to closure of KRAZYBEE \(₹40000\) → eligible/);
});

describe('Company category per bank', () => {
  test('no search yet -> null; bank with no match and nothing typed -> missing category', () => {
    expect(companyForBank(null, 'kotak')).toBeNull();
    const byBank = { query: 'Acme Pvt Ltd', banks: {} };
    expect(companyForBank(byBank, 'kotak')).toEqual({ name: 'Acme Pvt Ltd', category: null, categoryConfirmed: true, incorporationYear: null });
  });

  test('a typed category for an unmatched bank is used and counts as confirmed', () => {
    const byBank = { query: 'Acme Pvt Ltd', banks: {} };
    const typed = { ...byBank, banks: { kotak: { candidates: [], ...typedCategoryPatch(undefined, byBank.query, 'CAT A') } } };
    expect(companyForBank(typed, 'kotak')).toEqual({ name: 'Acme Pvt Ltd', category: 'CAT A', categoryConfirmed: true, incorporationYear: null });
  });

  test('typing over a matched category keeps the match and uses the typed value; blank is missing', () => {
    const pick = { company_name: 'ACME PRIVATE LIMITED', category: 'CAT B', match_type: 'exact', incorporation_year: 2010 };
    const bank = { candidates: [pick], pick, category: 'CAT B', variantIdx: null };
    const patched = { ...bank, ...typedCategoryPatch(bank, 'Acme', 'CAT A') };
    expect(patched.pick).toBe(pick);
    expect(companyForBank({ query: 'Acme', banks: { hdfc_bank: patched } }, 'hdfc_bank'))
      .toEqual({ name: 'ACME PRIVATE LIMITED', category: 'CAT A', categoryConfirmed: true, incorporationYear: 2010 });
    const blank = { ...bank, ...typedCategoryPatch(bank, 'Acme', '   ') };
    expect(companyForBank({ query: 'Acme', banks: { hdfc_bank: blank } }, 'hdfc_bank').category).toBeNull();
  });

  test('a listed-twice company stays unconfirmed until a variant is picked', () => {
    const pick = { company_name: 'TWIN LTD', match_type: 'exact', variants: [{ cin: 'U1', category: 'CAT A' }, { cin: 'U2', category: 'CAT C' }] };
    const bank = { candidates: [pick], pick, category: '', variantIdx: null };
    expect(companyForBank({ query: 'Twin', banks: { hdfc_bank: bank } }, 'hdfc_bank').categoryConfirmed).toBe(false);
    expect(companyForBank({ query: 'Twin', banks: { hdfc_bank: { ...bank, variantIdx: 1, category: 'CAT C' } } }, 'hdfc_bank'))
      .toMatchObject({ category: 'CAT C', categoryConfirmed: true });
  });

  test('Kotak manual category reaches the engine through categoriesByBank (cat a = CAT A)', () => {
    const c = manualCompany({ query: 'Acme Pvt Ltd', banks: {} }, 'cat a');
    const profile = {
      netSalary: 100000, salaryAccountBank: 'ICICI Bank',
      company: { ...c, categoriesByBank: { kotak: c.category }, confirmedByBank: {} },
      loans: [], cards: [], credit: { enquiryList: [] },
    };
    const missing = evaluateBank(kotak, { ...profile, company: { ...profile.company, category: null, categoriesByBank: {} } });
    const r = evaluateBank(kotak, profile);
    expect(r.status).not.toBe('NOT_ELIGIBLE');
    expect(r.best.eligibleAmount).toBeGreaterThan(0);
    expect(missing.status).toBe('NOT_ELIGIBLE');
    expect(missing.reasons.join()).toMatch(/Enter the Kotak Mahindra Bank company category/);
  });
});

describe('Kotak v4: manual category, Amber, scorecard multiplier rows', () => {
  const policies = [{ bank_id: 'kotak', policy: kotak }, { bank_id: 'hdfc_bank', policy }];
  const profileWith = (category, scorecard) => {
    // No company search needed: Kotak's category is the agent's banker-confirmed pick.
    const c = manualCompany(null, category);
    return {
      netSalary: 200000, salaryAccountBank: 'ICICI Bank',
      company: { ...c, categoriesByBank: c.category ? { kotak: c.category } : {}, confirmedByBank: {} },
      loans: [], cards: [], credit: { enquiryList: [] },
      ...(scorecard ? scorecardPatch(undefined, 'kotak', scorecard) : {}),
    };
  };

  test('only manual-category banks get the dropdown, with the policy categories', () => {
    expect(manualCategoryBanks(policies)).toEqual({ kotak: ['CAT A', 'CAT B', 'CAT C', 'CAT D'] });
    expect(manualCategoryBanks(null)).toEqual({});
  });

  test('a picked category counts as confirmed; none picked asks for it', () => {
    expect(evaluateBank(kotak, profileWith(null)).reasons.join()).toMatch(/Enter the Kotak Mahindra Bank company category/);
    const r = evaluateBank(kotak, profileWith('CAT A'));
    expect(r.status).not.toBe('NEEDS_INPUT');
    expect(r.reasons.join()).not.toMatch(/company category/);
  });

  test('Amber is offered and coloured like Yellow', () => {
    expect(kotak.scorecard.values).toContain('Amber');
    expect(scorecardTone(kotak.scorecard, 'Amber')).toBe('amber');
    expect(scorecardTone(kotak.scorecard, 'Amber')).toBe(scorecardTone(kotak.scorecard, 'Yellow'));
  });

  test('no scorecard picked: one indicative row per scorecard; the lowest band is used (lower of FOIR & multiplier)', () => {
    const best = evaluateBank(kotak, profileWith('CAT A')).best;
    const sc = best.methods.filter((m) => m.key.startsWith('multiplier_'));
    expect(sc.map((m) => m.band)).toEqual(Object.keys(kotak.multiplier_by_scorecard.values));
    sc.forEach((m) => { expect(m.indicative).toBe(true); expect(m.multiplier).toBeGreaterThan(0); });
    const lowest = sc.reduce((a, m) => (m.amount < a.amount ? m : a));
    const bestFoir = Math.max(...best.methods.filter((m) => m.key.startsWith('foir')).map((m) => m.amount));
    expect(best.eligibleAmount).toBe(Math.min(lowest.amount, bestFoir));
  });

  test('scorecard picked: that row is firm; eligible = lower of it and the best FOIR figure', () => {
    // A big HL EMI shrinks FOIR; Kotak's scorecard multiplier is on gross salary, so it wins.
    const hl = { id: 'hl', lender: 'SBI', productType: 'HL', emi: 100000, emisPaid: 50, emisRemaining: 150 };
    const best = evaluateBank(kotak, { ...profileWith('CAT A', 'Super green'), loans: [hl] }).best;
    const sc = best.methods.filter((m) => m.key.startsWith('multiplier_'));
    expect(sc).toHaveLength(1);
    expect(sc[0]).toMatchObject({ band: 'Super green', multiplier: 21, indicative: false, amount: 4200000 });
    const foir = best.methods.filter((m) => m.key.startsWith('foir')).reduce((a, m) => (m.amount > a.amount ? m : a));
    expect(best.eligibleBy).toBe(foir.amount < sc[0].amount ? foir.key : sc[0].key);
    expect(best.eligibleAmount).toBe(Math.min(foir.amount, sc[0].amount));
  });
});

describe('Manual category (Kotak) needs no company search and survives a new one', () => {
  test('before any search: the pick is used and counts as confirmed', () => {
    expect(manualCompany(null, 'CAT B')).toEqual({ name: null, category: 'CAT B', categoryConfirmed: true, incorporationYear: null });
    expect(manualCompany(null, '').category).toBeNull();
    expect(manualCompany(null, undefined).category).toBeNull();
  });

  test('a new company search does not change the pick', () => {
    const first = { query: 'Acme Pvt Ltd', banks: {} };
    const second = { query: 'Beta Technologies Ltd', banks: { hdfc_bank: { candidates: [], pick: null, category: '' } } };
    expect(manualCompany(first, 'CAT A').category).toBe('CAT A');
    expect(manualCompany(second, 'CAT A')).toEqual({ name: 'Beta Technologies Ltd', category: 'CAT A', categoryConfirmed: true, incorporationYear: null });
  });

  test('engine evaluates Kotak from the pick alone, before any search', () => {
    const c = manualCompany(null, 'CAT A');
    const r = evaluateBank(kotak, {
      netSalary: 100000, salaryAccountBank: 'ICICI Bank',
      company: { ...c, categoriesByBank: { kotak: c.category }, confirmedByBank: {} },
      loans: [], cards: [], credit: { enquiryList: [] },
    });
    expect(r.reasons.join()).not.toMatch(/company category/);
    expect(r.best.eligibleAmount).toBeGreaterThan(0);
  });
});

describe('own-bank top-up', () => {
  test('isTopUp reads scenario.topUp', () => {
    expect(isTopUp({ bt: ['a', 'b'], topUp: ['b'] }, 'b')).toBe(true);
    expect(isTopUp({ bt: ['a', 'b'], topUp: ['b'] }, 'a')).toBe(false);
    expect(isTopUp({ bt: ['a'] }, 'a')).toBe(false); // older engine output without topUp
    expect(isTopUp(null, 'a')).toBe(false);
  });

  test('HDFC: an HDFC personal loan is closed through top-up, another bank PL through BT', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const row = { report_date: '2026-10-21', cibil_score: 780, enquiries: { last90: 1 }, accounts: [
      acc({ bankName: 'HDFC BANK', openDate: '01/01/2024', emi: '9000', outstanding: '200000', tenure: '48' }),
      acc({ bankName: 'ICICI BANK', openDate: '01/01/2024', emi: '7000', outstanding: '150000', tenure: '48' }),
    ] };
    const d = buildProfileDraft(row, null, { today: new Date(2026, 9, 21) });
    const company = { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A' }, confirmedByBank: {} };
    const r = evaluateBank(hdfc, { ...d, netSalary: 150000, salaryAccountBank: 'ICICI Bank', company });
    const [hdfcLoan, iciciLoan] = d.loans;
    const lineOf = (id) => r.obligations.loans.find((l) => l.id === id);
    expect(lineOf(hdfcLoan.id).bt.topUp).toBe(true);
    expect(lineOf(hdfcLoan.id).bt.why).toMatch(/Own-bank loan — closed through top-up/);
    expect(r.best.bt).toEqual(expect.arrayContaining([hdfcLoan.id, iciciLoan.id]));
    expect(loanReason(hdfcLoan, lineOf(hdfcLoan.id), r.best)).toBe('Top-up');
    expect(loanReason(iciciLoan, lineOf(iciciLoan.id), r.best)).toBe('BT');
  });
});

describe('unlisted company (year of incorporation)', () => {
  const pol = { company: { unlisted_rules: { min_company_age_years: 3 } } };
  test('isUnlistedFor: only when the policy allows unlisted and no category was found', () => {
    expect(isUnlistedFor(pol, { name: 'X', category: null })).toBe(true);
    expect(isUnlistedFor(pol, { name: 'X', category: 'CAT A' })).toBe(false);
    expect(isUnlistedFor({ company: {} }, { name: 'X', category: null })).toBe(false);
    expect(isUnlistedFor(pol, null)).toBe(false);
  });
  test('searchedIncorporationYear: first year from any bank pick or variant', () => {
    expect(searchedIncorporationYear(null)).toBe(null);
    expect(searchedIncorporationYear({ banks: { a: { pick: null }, b: { pick: { incorporation_year: 2011 } } } })).toBe(2011);
    expect(searchedIncorporationYear({ banks: { a: { pick: { variants: [{ incorporation_year: null }, { incorporation_year: '2015' }] } } } })).toBe(2015);
    expect(searchedIncorporationYear({ banks: { a: { pick: { company_name: 'X' } } } })).toBe(null);
  });
});

describe('CIBIL.com account fields stay with their own account', () => {
  const { parseCibil } = require('../pages/CibilParser');
  // A small loan with a ₹100 EMI sits right before the NAVI PL, whose ACCOUNT DETAILS
  // print as a grouped block (labels, then values) with "EMI Amount ₹ 46,500" after it.
  const raw = [
    'Member Name', 'BAJAJ FIN LTD', 'Account Type', 'Consumer Loan', 'Account Number', '555', 'Ownership', 'Individual',
    'ACCOUNT DETAILS', 'Sanctioned Amount ₹ 1,199', 'Current Balance ₹ 800', 'EMI Amount ₹ 100',
    'Date Opened / Disbursed 01/01/2026',
    'Member Name', 'NAVI', 'Account Type', 'Personal Loan', 'Account Number', '010013975134', 'Ownership', 'Individual',
    'ACCOUNT DETAILS', 'Credit Limit', 'Sanctioned Amount', 'Current Balance', 'Cash Limit', 'Amount Overdue',
    'Rate of Interest', 'Repayment Tenure',
    '-', '₹ 14,70,000', '₹ 13,14,664', '-', '₹ 0', '-', '50',
    'EMI Amount ₹ 46,500', 'Date Opened / Disbursed 04/02/2026',
    'Member Name', 'HDFC BANK', 'Account Type', 'Housing Loan', 'Account Number', '306', 'Ownership', 'Joint',
    'ACCOUNT DETAILS', 'Sanctioned Amount ₹ 73,43,610', 'Current Balance ₹ 72,63,752', 'EMI Amount ₹ 59,610',
    'Date Opened / Disbursed 02/02/2026',
  ].join('\n');
  const accounts = parseCibil(raw).accounts;

  test('grouped block: NAVI keeps its own EMI, amount and balance, not the previous account\'s', () => {
    const navi = accounts.find((a) => a.bankName === 'NAVI');
    expect(navi).toMatchObject({ loanAmount: '1470000', outstanding: '1314664', emi: '46500', tenure: '50', ownership: 'Individual' });
    expect(accounts.find((a) => a.bankName === 'BAJAJ FIN LTD').emi).toBe('100');
  });

  test('Ownership "Joint" sets isJoint; EMI payer and co-applicant income are left for the agent', () => {
    const loans = cibilToProfile({ report_date: '2026-10-23', accounts }).loans;
    const hl = loans.find((l) => l.productType === 'HL');
    expect(hl).toMatchObject({ isJoint: true, hlEmiPaidBy: null, coApplicantIncomeOk: null });
    expect(loans.find((l) => l.lender === 'NAVI').isJoint).toBe(false);
  });
});

describe('EMI sanity warning', () => {
  test('PL/BL EMI under 1% of the loan amount is flagged; other types and blanks are not', () => {
    expect(emiLooksTooLow({ productType: 'PL', loanAmount: 1470000, emi: 100 })).toBe(true);
    expect(emiLooksTooLow({ productType: 'BL', loanAmount: 1000000, emi: 9999 })).toBe(true);
    expect(emiLooksTooLow({ productType: 'PL', loanAmount: 1470000, emi: 46500 })).toBe(false);
    expect(emiLooksTooLow({ productType: 'PL', loanAmount: 1470000, emi: 0 })).toBe(false);
    expect(emiLooksTooLow({ productType: 'PL', loanAmount: 0, emi: 100 })).toBe(false);
    expect(emiLooksTooLow({ productType: 'HL', loanAmount: 7343610, emi: 50000 })).toBe(false);
  });
});

describe('CIBIL.com account numbers keep their separators', () => {
  const { parseCibil } = require('../pages/CibilParser');
  test('dash, slash and underscore numbers are saved in full', () => {
    const acct = (bank, num) => ['Member Name', bank, 'Account Type', 'Personal Loan', 'Account Number', num, 'Ownership', 'Individual',
      'ACCOUNT DETAILS', 'Sanctioned Amount ₹ 1,00,000', 'Current Balance ₹ 50,000', 'EMI Amount ₹ 5,000'].join('\n');
    const raw = [acct('HDFC BANK', '306-720029633'), acct('SBMBKINDIA', 'SBM-6-CRE-333369-5IFES8'),
      acct('SBI', 'PL/2024/00123'), acct('UTKARFIN', 'ACC_109628961880014806'), acct('AXIS BANK', '126000003696662')].join('\n');
    expect(parseCibil(raw).accounts.map((a) => a.accountNum)).toEqual([
      '306-720029633', 'SBM-6-CRE-333369-5IFES8', 'PL/2024/00123', 'ACC_109628961880014806', '126000003696662',
    ]);
  });
});

describe('Company names: PVT LTD = PRIVATE LIMITED', () => {
  const { normCompany, sameCompany, isExactMatch, uniqueCompanyNames } = require('./underwritingAdapters');

  test('normCompany treats PVT/LTD/&/punctuation the way the search RPC does', () => {
    expect(normCompany('Accenture Solutions Pvt Ltd')).toBe('ACCENTURE SOLUTIONS PRIVATE LIMITED');
    expect(sameCompany('Accenture Solutions Pvt Ltd', 'ACCENTURE SOLUTIONS PRIVATE LIMITED')).toBe(true);
    expect(sameCompany('M/s ABC Pvt. Ltd.', 'ABC PRIVATE LIMITED')).toBe(true);
    expect(sameCompany('X & Y Ltd', 'X AND Y LIMITED')).toBe(true);
    expect(normCompany('Foo  PvtLtd')).toBe('FOO PRIVATE LIMITED');
    expect(sameCompany('ABC Pvt Ltd', 'ABCD PRIVATE LIMITED')).toBe(false);
    expect(sameCompany('', '')).toBe(false);
  });

  test('normCompanyCore drops the legal suffix: payslip logo name = listed company', () => {
    const { normCompanyCore } = require('./underwritingAdapters');
    expect(normCompanyCore('Tata Consultancy Services Limited')).toBe('TATA CONSULTANCY SERVICES');
    expect(normCompanyCore('Infosys BPM Pvt. Ltd.')).toBe('INFOSYS BPM');
    expect(normCompanyCore('Deloitte Haskins & Sells LLP')).toBe('DELOITTE HASKINS AND SELLS');
    expect(normCompanyCore('Oracle Corp')).toBe('ORACLE');
    expect(normCompanyCore('Limited')).toBe('LIMITED');
    expect(sameCompany('TATA CONSULTANCY SERVICES', 'Tata Consultancy Services Limited')).toBe(true);
    expect(sameCompany('Tata Consultancy Services Ltd', 'TATA CONSULTANCY SERVICES PRIVATE LIMITED')).toBe(true);
    expect(sameCompany('TATA CONSULTANCY', 'Tata Consultancy Services Limited')).toBe(false);
  });

  test('"exact (PVT/LTD form)" counts as exact; suggestions de-duplicated canonically', () => {
    expect(isExactMatch({ match_type: 'exact' })).toBe(true);
    expect(isExactMatch({ match_type: 'exact (PVT/LTD form)' })).toBe(true);
    expect(isExactMatch({ match_type: 'exact (without Ltd / Pvt Ltd)' })).toBe(true);
    expect(isExactMatch({ match_type: 'fuzzy' })).toBe(false);
    expect(isExactMatch(null)).toBe(false);
    expect(uniqueCompanyNames(['ABC PVT LTD', 'ABC PRIVATE LIMITED', 'ABC Private Ltd.', 'ABCD LTD']))
      .toEqual(['ABC PVT LTD', 'ABCD LTD']);
  });
});

describe('Merged obligations table helpers', () => {
  const { cardReason, isZeroBalanceCard, isBulletLoan, bulletNote, termEmiTotal, countedObligationsTotal } = require('./underwritingAdapters');
  const calc = (o) => ({ total: 100000, amount: 5000, rule: '5% of total CC outstanding', lines: [], ...o });

  test('card reason line', () => {
    const c = { id: 'C1', paidBeforeLoginWithProof: 0 };
    expect(cardReason(null, c)).toBe('');
    expect(cardReason(calc({ lines: [{ id: 'C1', paydownAccepted: true, remaining: 40000 }] }), c)).toBe('5% of outstanding');
    expect(cardReason(calc({ amount: 0, rule: 'Total CC outstanding ≤ net salary — not obligated' }), c)).toBe('Not counted — total below salary');
    const paid = { id: 'C1', paidBeforeLoginWithProof: 40000 };
    expect(cardReason(calc({ lines: [{ id: 'C1', paydownAccepted: false, remaining: 40000 }] }), paid)).toBe('Must reflect in CIBIL');
    expect(cardReason(calc({ lines: [{ id: 'C1', paydownAccepted: true, remaining: 0 }] }), paid)).toBe('Not counted — paid before login');
  });

  test('zero-balance cards, bullet loans, totals', () => {
    expect(isZeroBalanceCard({ outstanding: 0 })).toBe(true);
    expect(isZeroBalanceCard({ outstanding: 0, manual: true })).toBe(false);
    expect(isZeroBalanceCard({ outstanding: 500 })).toBe(false);
    expect(['GOLD', 'OD', 'KCC', 'PL'].map((t) => isBulletLoan({ productType: t }))).toEqual([true, true, true, false]);
    expect(bulletNote(null)).toBe('bullet');   // no bank calculation: no claim about what is counted
    expect(bulletNote({ obligation: { amount: 2000, rule: '2% of outstanding' } })).toBe('bullet — 2% of outstanding counted');
    expect(termEmiTotal([{ productType: 'PL', emi: 10000 }, { productType: 'GOLD', emi: 3000 }, { productType: 'HL', emi: 20000 }])).toBe(30000);
    expect(countedObligationsTotal(null)).toBe(null);
    expect(countedObligationsTotal({ loans: [{ obligation: { amount: 10000 } }, { obligation: { amount: 500 } }], cards: { amount: 2500 } })).toBe(13000);
  });
});

describe('servedLoanAmount (bureau depth)', () => {
  const today = new Date(2026, 10, 4);
  const row = (accounts) => ({ report_date: '2026-11-04', cibil_score: 760, enquiries: { last90: 0 }, accounts });
  test('non-card loans that ran 6+ months, open or closed', () => {
    const accounts = [
      acc({ bankName: 'HDFC BANK', loanAmount: '500000', openDate: '01/01/2025' }),                                   // open 22 months
      acc({ bankName: 'BAJAJ FIN', loanAmount: '200000', status: 'Closed', openDate: '01/01/2022', closedDate: '01/09/2022' }), // closed after 8 months
      acc({ bankName: 'TATA CAP', loanAmount: '300000', status: 'Closed', openDate: '01/01/2023', closedDate: '01/04/2023' }),   // 3 months: out
      acc({ bankName: 'ICICI BANK', loanAmount: '400000', openDate: '01/08/2026' }),                                   // open 3 months: out
      acc({ bankName: 'AXIS BANK', loanType: 'Credit Card', loanAmount: '900000', openDate: '01/01/2020' }),           // card: out
      acc({ bankName: 'KOTAK', loanAmount: '100000', status: 'Closed', openDate: '01/01/2021', closedDate: '' }),     // closed, no date: out
    ];
    expect(cibilToProfile(row(accounts), { today }).credit.servedLoanAmount).toBe(700000);
    expect(buildProfileDraft(row(accounts), null, { today }).credit.servedLoanAmount).toBe(700000);
  });
  test('exactly 6 months counts; no loans is 0', () => {
    const six = [acc({ loanAmount: '250000', openDate: '04/05/2026' })];
    expect(cibilToProfile(row(six), { today }).credit.servedLoanAmount).toBe(250000);
    expect(cibilToProfile(row([]), { today }).credit.servedLoanAmount).toBe(0);
  });
});

describe('bureau profile select', () => {
  test('bureauTierPatch sets one bank; Auto / unknown is null', () => {
    expect(bureauTierPatch(null, 'yes', 'thick')).toEqual({ bureauTierByBank: { yes: 'thick' } });
    expect(bureauTierPatch({ yes: 'thick', other: 'thin' }, 'yes', '')).toEqual({ bureauTierByBank: { yes: null, other: 'thin' } });
    expect(bureauTierPatch({}, 'yes', 'bogus')).toEqual({ bureauTierByBank: { yes: null } });
  });
  test('labels', () => {
    expect(bureauTierLabel('super_thick')).toBe('Super thick');
    expect(bureauTierLabel('ntc')).toBe('NTC');
    expect(bureauTierLabel(null)).toBe('—');
  });
  test('Yes Bank: the pick reaches the engine; Auto follows servedLoanAmount', () => {
    const yes = require('./yes_pl_policy.json');
    const today = new Date(2026, 10, 4);
    const row = { report_date: '2026-11-04', cibil_score: 770, enquiries: { last90: 0 }, accounts: [
      acc({ bankName: 'HDFC BANK', loanAmount: '600000', openDate: '01/01/2025', emi: '15000', outstanding: '300000', tenure: '48' }),
    ] };
    const d = buildProfileDraft(row, null, { today });
    const base = { ...d, netSalary: 120000, city: 'Mumbai', company: { name: 'ACME', category: 'Gold', categoryConfirmed: true, categoriesByBank: { yes: 'Gold' }, confirmedByBank: {} } };
    expect(evaluateBank(yes, base).bureauTier).toBe('thick');
    expect(evaluateBank(yes, { ...base, ...bureauTierPatch(null, yes.bank_id, 'thin') }).bureauTier).toBe('thin');
  });
});

describe('Poonawalla: risk segment, card / app-loan BT chips', () => {
  const pfl = require('./poonawalla_pl_policy.json');
  const fmtL = (n) => `₹${(n / 100000).toFixed(2)}L`;
  const loans = [{ id: 'kb', lender: 'KRAZYBEE', productType: 'PL', outstanding: 60000, emi: 6000, emisPaid: 1, emisRemaining: 6 },
    { id: 'pl', lender: 'AXIS BANK', productType: 'PL', outstanding: 500000, emi: 15000, emisPaid: 3, emisRemaining: 40 }];
  const cards = [{ id: 'c1', issuer: 'SBI CARD', limit: 300000, outstanding: 200000 }];
  const profile = { netSalary: 150000, cibilScore: 760, city: 'Pune', loans, cards, credit: { enquiryList: [] },
    company: { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { poonawalla_fincorp: 'CAT A' }, confirmedByBank: {} } };

  test('riskSegmentPatch keeps listed values; anything else is null (= policy default)', () => {
    const vals = pfl.risk_segment.values;
    expect(riskSegmentPatch(null, 'poonawalla_fincorp', 'High', vals)).toEqual({ riskSegmentByBank: { poonawalla_fincorp: 'High' } });
    expect(riskSegmentPatch({ x: 'Medium' }, 'poonawalla_fincorp', 'Bogus', vals)).toEqual({ riskSegmentByBank: { x: 'Medium', poonawalla_fincorp: null } });
  });

  test('High risk segment lowers FOIR through the patch', () => {
    const p = { ...profile, loans: [], cards: [], netSalary: 120000 };
    expect(evaluateBank(pfl, p).riskSegment).toBe('VL/L');
    const high = evaluateBank(pfl, { ...p, ...riskSegmentPatch(null, pfl.bank_id, 'High', pfl.risk_segment.values) });
    expect(high.riskSegment).toBe('High');
    expect(high.foirPct).toBeLessThan(evaluateBank(pfl, p).foirPct);
  });

  test('chips label cards and app loans; BT card is flagged; rate add-on line', () => {
    const r = evaluateBank(pfl, profile);
    const s = r.scenarios.find((x) => x.bt.length === 3);
    expect(isBtCard(s, 'c1')).toBe(true);
    expect(isBtCard(s, 'pl')).toBe(false);
    expect(btChipText(s, 'c1', loans, cards, fmtL)).toBe('SBI CARD · ₹2.00L (card)');
    expect(btChipText(s, 'kb', loans, cards, fmtL)).toBe('KRAZYBEE · ₹0.60L (app)');
    expect(btChipText(s, 'pl', loans, cards, fmtL)).toBe('AXIS BANK · ₹5.00L');
    expect(rateAddOnLine(s, 760)).toBe('Rate includes +1.25% for card / app-loan BT');
    expect(rateAddOnLine({ ...s, rateAddOn: 0 }, 760)).toBeNull();
    // 2 Dec: under ₹50,000 outstanding is never taken in BT.
    const small = evaluateBank(pfl, { ...profile, loans: [{ ...loans[0], outstanding: 40000 }, loans[1]] });
    expect(small.scenarios.some((x) => x.bt.includes('kb'))).toBe(false);
    expect(rateAddOnLine({ rateAddOn: 1, btCards: [], btApps: [] }, -1)).toBe('Rate includes +1% for no CIBIL score');
  });

  test('card chip uses the balance left after a proven pre-login payment', () => {
    const s = { bt: ['c1'], btCards: ['c1'] };
    expect(btChipText(s, 'c1', [], [{ id: 'c1', issuer: 'HDFC CARD', outstanding: 150000, paidBeforeLoginWithProof: 50000 }], fmtL)).toBe('HDFC CARD · ₹1.00L (card)');
  });

  test('FOIR 7 years row label', () => {
    const r = evaluateBank(pfl, { ...profile, loans: [], cards: [], netSalary: 120000 });
    expect(r.best.methods.find((m) => m.tenure === 84).label).toBe('FOIR 7 years');
  });
});

describe('Bank order and loan close suggestions', () => {
  const r = (bankId, status, eligibleAmount, netInHand) => ({ bankId, result: { status, best: eligibleAmount == null ? undefined : { eligibleAmount, netInHand } } });

  test('rankResults: Eligible, Deviation, Needs input, Not eligible, errors; amount then in-hand inside a group', () => {
    const list = [
      r('ne', 'NOT_ELIGIBLE', 900000, 100), r('ni', 'NEEDS_INPUT'), { bankId: 'err', error: 'boom' },
      r('dev', 'DEVIATION', 2000000, 5), r('e1', 'ELIGIBLE', 1000000, 10), r('e2', 'ELIGIBLE', 1500000, 1), r('e3', 'ELIGIBLE', 1000000, 50),
    ];
    expect(rankResults(list).map((x) => x.bankId)).toEqual(['e2', 'e3', 'e1', 'dev', 'ni', 'ne', 'err']);
    expect(list[0].bankId).toBe('ne');   // input untouched
  });

  test('rankResults keeps the original order on a full tie', () => {
    expect(rankResults([r('a', 'NEEDS_INPUT'), r('b', 'NEEDS_INPUT')]).map((x) => x.bankId)).toEqual(['a', 'b']);
  });

  test('pickedFirst moves the chosen bank to the top; none / unknown keeps the ranking', () => {
    const ranked = [r('a', 'ELIGIBLE', 3, 0), r('b', 'ELIGIBLE', 2, 0), r('c', 'ELIGIBLE', 1, 0)];
    expect(pickedFirst(ranked, 'c').map((x) => x.bankId)).toEqual(['c', 'a', 'b']);
    expect(pickedFirst(ranked, null)).toBe(ranked);
    expect(pickedFirst(ranked, 'zzz')).toBe(ranked);
  });

  test('closeLoansPatch sets only the listed loans to Closed before login (proof)', () => {
    const loans = [{ id: 'a', treatment: 'bt' }, { id: 'b', treatment: 'auto' }];
    const { loans: out } = closeLoansPatch(loans, ['a']);
    expect(out[0]).toMatchObject({ id: 'a', closedBeforeLoginWithProof: true, treatment: 'auto' });
    expect(treatmentChoice(out[0])).toBe('closed');
    expect(out[1]).toBe(loans[1]);
  });
});

describe('closeAllSuggestion (Apply suggestion — close N loans)', () => {
  const plan = [{ id: 'a', outstanding: 200000 }, { id: 'b', outstanding: 100000 }];

  test('in hand = net in hand with all closed − their total outstanding', () => {
    expect(closeAllSuggestion(plan, { eligibleAmount: 1500000, netInHand: 1200000 }))
      .toEqual({ ids: ['a', 'b'], amount: 300000, newEligible: 1500000, inHand: 900000 });
  });

  test('no button when nothing is left in hand (zero or below), or no plan / no result', () => {
    expect(closeAllSuggestion(plan, { eligibleAmount: 800000, netInHand: 300000 })).toBeNull();
    expect(closeAllSuggestion(plan, { eligibleAmount: 800000, netInHand: 250000 })).toBeNull();
    expect(closeAllSuggestion([], { eligibleAmount: 1, netInHand: 1 })).toBeNull();
    expect(closeAllSuggestion(plan, undefined)).toBeNull();
  });
});

describe('parseSalaryText: summary header row + value row (Sutherland-style payslip)', () => {
  const slip = 'Payslip for the month of October 2026 Employee Name RAVI KUMAR MEHTA Employee Code 100234 '
    + 'Earnings Deductions Monthly Basic Salary 39,272.00 PT 200.00 HRA 23,563.00 PF 3,754.00 CP Special Allowance 7,854.00 '
    + 'Conveyance Allowances 18,926.00 Arr. Special Allowance -1.00 Comp-off Encashment 5,782.00 Level 1 to 4 - PBI. 3,960.00 '
    + 'Other Incentive 3,500.00 Total 1,02,856.00 Total 3,954.00 Earnings Deductions Net Pay 1,02,856.00 3,954.00 98,903.00 '
    + 'Net Pay (In Words) NINETY EIGHT THOUSAND NINE HUNDRED THREE RUPEES ONLY';

  test('gross, net and variable pay', () => {
    const p = parseSalaryText(slip);
    expect(p.grossMonthly).toBe(102856);
    expect(p.netPayMonthly).toBe(98903);
    expect(p.variablePayMonthly).toBe(13242);   // PBI 3,960 + incentive 3,500 + comp-off encashment 5,782
  });

  test('the same text with " | " separators reads the same', () => {
    const piped = 'Payslip Earnings | Deductions | Monthly | Basic Salary | 39,272.00 PT | 200.00 | HRA | 23,563.00 PF | 3,754.00 | CP Special Allowance | 7,854.00 | '
      + 'Conveyance Allowances | 18,926.00 | Arr. Special Allowance | -1.00 | Comp-off Encashment | 5,782.00 | Level 1 to 4 - PBI. | 3,960.00 | Other Incentive | 3,500.00 | '
      + 'Total | 1,02,856.00 | Total | 3,954.00 | Earnings | Deductions | Net Pay | 1,02,856.00 | 3,954.00 | 98,903.00 | Net Pay (In Words) | NINETY EIGHT THOUSAND NINE HUNDRED THREE RUPEES ONLY';
    const p = parseSalaryText(piped);
    expect(p.variablePayMonthly).toBe(13242);
    expect([p.grossMonthly, p.netPayMonthly]).toEqual([102856, 98903]);
  });

  test('net = gross − deductions when the printed net does not add up; words confirm', () => {
    expect(netPayInWords(slip)).toBe(98903);
    expect(netPayInWords('Net Pay (In Words): Rupees One Lakh Two Thousand Fifty Only')).toBe(102050);
    expect(netPayInWords('NET PAY 55,000')).toBe(0);
    // Net Pay figure equal to the gross (header misread) falls back to Total − Total.
    const t = 'Payslip Earnings Basic 50,000 HRA 20,000 Total 70,000 PF 1,800 PT 200 Total 2,000 Net Pay 70,000';
    expect(parseSalaryText(t).netPayMonthly).toBe(68000);
    expect(parseSalaryText(t).grossMonthly).toBe(70000);
  });
});

describe('Treatment dropdowns reach the engine (Auto → BT / Closed, card Keep → Paid)', () => {
  const bandhanPolicy = require('./bandhan_pl_policy.json');
  const row = { report_date: '2026-11-01', score: 780, accounts: [
    acc({ bankName: 'AXIS BANK', loanType: 'Personal Loan', openDate: '01/01/2025', tenure: '48', emi: '12000', outstanding: '300000' }),
    acc({ bankName: 'SBI', loanType: 'Personal Loan', openDate: '01/06/2024', tenure: '60', emi: '9000', outstanding: '250000' }),
    acc({ bankName: 'SBI CARD', loanType: 'Credit Card', loanAmount: '200000', outstanding: '120000' }),
  ] };
  const draft0 = buildProfileDraft(row, null, { payslipNetPay: 120000, today: new Date(2026, 10, 18) });
  // Same updates the Obligations table makes (setLoanById / setCard).
  const setLoan = (d, id, patch) => ({ ...d, loans: d.loans.map((l) => (l.id === id ? { ...l, ...patch } : l)) });
  const setCard = (d, id, patch) => ({ ...d, cards: d.cards.map((c) => (c.id === id ? { ...c, ...patch } : c)) });
  const run = (d) => evaluateBank(bandhanPolicy, { ...d, credit: { enquiryList: [] },
    company: { name: 'ACME', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { bandhan: 'CAT A' }, confirmedByBank: {} } });
  const [axis, sbi] = draft0.loans;
  const card = draft0.cards[0];

  test('Auto → BT sets treatment and the loan is in the plan', () => {
    const d = setLoan(draft0, axis.id, treatmentPatch('bt'));
    expect(d.loans[0]).toMatchObject({ treatment: 'bt', closedBeforeLoginWithProof: false });
    const r = run(d);
    expect(r.best.bt).toContain(axis.id);
    expect(treatmentNote(d.loans[0], r.obligations.loans.find((l) => l.id === axis.id), 'Bandhan Bank')).toEqual({ tone: 'green', text: 'BT' });
  });

  test('Obligate → Closed before login drops the EMI (and takes the loan out of BT)', () => {
    const kept = setLoan(draft0, sbi.id, treatmentPatch('obligate'));
    const before = run(kept);
    expect(before.best.bt).not.toContain(sbi.id);
    expect(treatmentNote(kept.loans[1], null, 'Bandhan Bank')).toEqual({ tone: 'grey', text: 'Kept as obligation' });
    const d = setLoan(kept, sbi.id, treatmentPatch('closed'));
    expect(d.loans[1]).toMatchObject({ closedBeforeLoginWithProof: true, treatment: 'auto' });
    const r = run(d);
    expect(r.obligations.loans.find((l) => l.id === sbi.id).obligation.amount).toBe(0);
    expect(r.best.obligations).toBe(before.best.obligations - 9000);
    expect(r.best.eligibleAmount).toBeGreaterThan(before.best.eligibleAmount);
    expect(treatmentNote(d.loans[1], null, 'Bandhan Bank')).toEqual({ tone: 'grey', text: 'Closed — EMI not counted' });
  });

  test('card Keep open → Paid before login pre-fills the full outstanding and removes the 5% obligation', () => {
    expect(run(draft0).obligations.cards.amount).toBe(6000);   // 5% of 1,20,000
    const d = setCard(draft0, card.id, cardActionPatch(card, 'paid'));
    expect(d.cards[0]).toMatchObject({ action: 'paid', paidBeforeLoginWithProof: 120000 });
    expect(run(d).obligations.cards.amount).toBe(0);
  });

  test('BT on a loan the bank will not take shows the reason in red; Obligate is grey', () => {
    const line = { bt: { ok: false, why: '11 EMIs paid — BT after 12' } };
    expect(treatmentNote({ treatment: 'bt' }, line, 'Bandhan Bank')).toEqual({ tone: 'red', text: 'Not taken in BT by Bandhan Bank: 11 EMIs paid — BT after 12' });
    expect(treatmentNote({ treatment: 'obligate' }, line, 'X')).toEqual({ tone: 'grey', text: 'Kept as obligation' });
    expect(treatmentNote({ treatment: 'auto' }, line, 'X')).toBeNull();
  });
});

describe('Result card summary, own-amount EMI, income hints', () => {
  const { emiFor, rateForAmount } = require('./underwritingEngine');

  test('summaryMethod: always the method the engine picked (no "both" rule any more)', () => {
    const methods = [{ key: 'foir_60', amount: 900000 }, { key: 'foir_72', amount: 1000000 }, { key: 'multiplier', amount: 1200000 }];
    expect(summaryMethod({ eligibleBy: 'multiplier', eligibleRule: 'lower', methods })).toEqual({ method: methods[2] });
    expect(summaryMethod({ eligibleBy: 'foir_72', eligibleRule: 'lower', methods }).method.key).toBe('foir_72');
    expect(summaryMethod({ methods: [] })).toBeNull();
  });

  test('every method row has an EMI and the strip uses the eligible one', () => {
    const r = evaluateBank(policy, { netSalary: 120000, salaryAccountBank: 'ICICI Bank', loans: [], cards: [], credit: {}, cibilScore: 780,
      company: { name: 'ACME', category: 'CAT A', categoryConfirmed: true } });
    r.best.methods.forEach((m) => expect(m.emi).toBeCloseTo(emiFor(m.amount, m.roi, m.tenure), 0));
    expect(summaryMethod(r.best).method.emi).toBeGreaterThan(0);
  });

  test('tenure options: method tenures plus 1–4 years', () => {
    expect(emiTenureOptions([{ tenure: 60 }, { tenure: 72 }, { tenure: 84 }, { tenure: 60 }])).toEqual([12, 24, 36, 48, 60, 72, 84]);
  });

  test('own amount: rate from the bands, assumed above them', () => {
    const slabs = [{ loan_min_incl: 0, loan_max_excl: 1000000, roi_pct: 12 }, { loan_min_incl: 1000000, loan_max_excl: 3000000, roi_pct: 11 }];
    expect(rateForAmount(slabs, 500000)).toEqual({ roi: 12, assumed: false, addOn: 0 });
    expect(rateForAmount(slabs, 5000000)).toEqual({ roi: 12, assumed: true, addOn: 0 });
    expect(Math.round(emiFor(500000, 12, 60))).toBe(11122);
  });

  const hints = { accepts: [{ key: 'rental', label: 'Rent', pct: 70, capPct: null }, { key: 'monthly_incentive', label: 'Monthly incentive', pct: 50, capPct: 30 },
    { key: 'co_applicant', label: 'Co-applicant income', pct: 100 }], neededExtra: 7500, gainPer10k: 312000 };
  const fmtAmt = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;

  test('incomes already entered are left out', () => {
    expect(openIncomeHints(hints, { otherIncome: { rentMonthly: 15000 }, coApplicantNetSalary: 40000 }).map((a) => a.key)).toEqual(['monthly_incentive']);
    expect(incomeHintText({ status: 'ELIGIBLE', incomeHints: hints }, 'X', { otherIncome: { rentMonthly: 1, monthlyIncentiveAvg6m: 1 }, coApplicantNetSalary: 1 }, fmtAmt)).toBeNull();
  });

  test('Not eligible (soft fail) → needed extra; eligible → gain per ₹10,000', () => {
    expect(incomeHintText({ status: 'NOT_ELIGIBLE', softFail: true, incomeHints: hints }, 'Axis Bank', {}, fmtAmt)).toEqual({ kind: 'needed',
      text: 'About ₹7,500/month more counted income would make Axis Bank eligible. Axis Bank counts: Rent 70% · Monthly incentive 50% (up to 30% of salary) · Co-applicant income.' });
    expect(incomeHintText({ status: 'ELIGIBLE', incomeHints: hints }, 'HDFC Bank', { otherIncome: { rentMonthly: 9000 } }, fmtAmt)).toEqual({ kind: 'gain',
      text: 'HDFC Bank counts: Monthly incentive 50% (up to 30% of salary) · Co-applicant income. Each ₹10,000/month of counted income adds about ₹3,12,000.' });
    expect(incomeHintText({ status: 'NOT_ELIGIBLE', softFail: false, incomeHints: hints }, 'X', {}, fmtAmt)).toBeNull();
  });

  test('reminder line counts banks', () => {
    expect(incomeReminderText(['gain', 'gain', 'needed'])).toBe('Ask the customer about rent, bonus / incentives and co-applicant income — it can raise eligibility at 2 banks (and make 1 more bank eligible).');
    expect(incomeReminderText(['needed', 'needed'])).toBe('Ask the customer about rent, bonus / incentives and co-applicant income — it can make 2 more banks eligible.');
    expect(incomeReminderText([])).toBeNull();
  });
});

describe('"Customer wants" rate uses the engine add-ons (rateAdjust)', () => {
  const { rateForAmount } = require('./underwritingEngine');
  const pfl = require('./poonawalla_pl_policy.json');
  const hdfc = require('./hdfc_pl_policy.json');
  const company = (bank, cat) => ({ name: 'ACME', category: cat, categoryConfirmed: true, categoriesByBank: { [bank]: cat }, confirmedByBank: {} });
  // Default line = the summary method's amount (rounded, as the input shows it) and tenure.
  const defaultRate = (r) => {
    const m = summaryMethod(r.best).method;
    return { m, rate: rateForAmount(r.roiSlabs, Math.round(m.amount), r.rateAdjust, m.tenure) };
  };

  test('Poonawalla with card + app-loan BT at 7 years: same rate as the summary strip, add-on shown', () => {
    const r = evaluateBank(pfl, { netSalary: 150000, cibilScore: 760, city: 'Pune', credit: { enquiryList: [] }, company: company('poonawalla_fincorp', 'CAT A'),
      loans: [{ id: 'kb', lender: 'KRAZYBEE', productType: 'PL', outstanding: 60000, emi: 6000, emisPaid: 1, emisRemaining: 10, treatment: 'bt' }],
      cards: [{ id: 'c1', issuer: 'SBI CARD', outstanding: 200000 }] });
    const { m, rate } = defaultRate(r);
    expect(m.tenure).toBe(84);
    expect(r.best.btCards.length + r.best.btApps.length).toBeGreaterThan(0);
    expect(rate.roi).toBe(m.roi);
    expect(rate.addOn).toBeGreaterThan(0);
    expect(rateAddOnText(rate, r.rateAdjust, m.tenure, r.best, 760)).toMatch(/^incl\. \+\d+\.\d{2}% for 7 years \/ card \/ app-loan BT$/);
    // Every FOIR row: the same rate for its own amount and tenure.
    r.best.methods.filter((x) => x.key.startsWith('foir')).forEach((x) => {
      expect(rateForAmount(r.roiSlabs, Math.round(x.amount), r.rateAdjust, x.tenure).roi).toBe(x.roi);
    });
  });

  test('HDFC (no add-ons): same rate, no grey text', () => {
    const r = evaluateBank(hdfc, { netSalary: 120000, salaryAccountBank: 'ICICI Bank', loans: [], cards: [], credit: {}, cibilScore: 780, company: company('hdfc_bank', 'CAT A') });
    const { m, rate } = defaultRate(r);
    expect(rate.roi).toBe(m.roi);
    expect(rate.addOn).toBe(0);
    expect(rateAddOnText(rate, r.rateAdjust, m.tenure, r.best, 780)).toBeNull();
  });

  test('rateAddOnText wording', () => {
    const adj = { add: 1.25, min: 15, tenureAdd: { 72: 0.25, 84: 0.5 } };
    expect(rateAddOnText({ roi: 12.75, addOn: 0.5 }, { add: 0, tenureAdd: adj.tenureAdd }, 84, { btCards: [], btApps: [] }, 760)).toBe('incl. +0.50% for 7 years');
    expect(rateAddOnText({ roi: 16, addOn: 1.75 }, adj, 84, { btCards: ['c1'] }, 760)).toBe('incl. +1.75% for 7 years / card / app-loan BT');
    expect(rateAddOnText({ roi: 14.5, addOn: 1 }, { add: 1 }, 60, {}, -1)).toBe('incl. +1.00% for no CIBIL score');
    expect(rateAddOnText({ roi: 12, addOn: 0 }, adj, 60, {}, 760)).toBeNull();
  });
});

describe('Own-bank enquiry block, ask the customer, top-up (23 Nov policies)', () => {
  const A = require('./underwritingAdapters');
  const IDS = { axis: 'axis_bank', bandhan: 'bandhan', hdfc: 'hdfc_bank', icici: 'icici', indusind: 'indusind', kotak: 'kotak', lt: 'lt', poonawalla: 'poonawalla_fincorp', tata: 'tata_capital', yes: 'yes', axis_finance: 'axis_finance_ltd' };
  const CATS = { axis_bank: 'CAT A', bandhan: 'CAT A', hdfc_bank: 'CAT A', icici: 'Preferred', indusind: 'CAT A', kotak: 'CAT A', lt: 'CAT A', poonawalla_fincorp: 'CAT A', tata_capital: 'CAT A', yes: 'Gold', axis_finance_ltd: 'A' };
  const all = Object.keys(IDS).map((k) => ({ bank_id: IDS[k], policy: require(`./${k}_pl_policy.json`) }));
  const fmt = (n) => '₹' + Math.round(n).toLocaleString('en-IN');
  const enquiryList = [
    { lender: 'AXIS BANK', product: 'Personal Loan', daysAgo: 10 },
    { lender: 'ICICI BANK', product: 'Personal Loan', daysAgo: 28 },
    { lender: 'LNTFIN', product: 'Personal Loan', daysAgo: 5 },
  ];
  const profile = {
    netSalary: 90000, cibilScore: 770, city: 'Pune', salaryAccountBank: 'HDFC Bank',
    // Kotak scorecard picked: with none, the lowest-band multiplier is the lower figure and Kotak takes no BT.
    scorecardByBank: { kotak: 'Super green' },
    company: { name: 'ACME', category: null, categoryConfirmed: true, categoriesByBank: CATS, confirmedByBank: {} },
    credit: { enquiryList },
    loans: [
      { id: 'hl', lender: 'SBI', productType: 'HL', outstanding: 3000000, emi: 30000, emisPaid: 24, emisRemaining: 200, treatment: 'auto' },
      { id: 'bd', lender: 'BANDHAN BANK', productType: 'PL', outstanding: 200000, emi: 8000, emisPaid: 5, emisRemaining: 30, treatment: 'auto' },
      { id: 'kt', lender: 'KOTAK MAHINDRA BANK', productType: 'PL', outstanding: 300000, emi: 9000, emisPaid: 10, emisRemaining: 30, treatment: 'auto' },
    ],
    cards: [],
  };
  const run = (p = profile) => all.map((x) => ({ bankId: x.bank_id, label: x.policy.bank, result: evaluateBank(x.policy, p) }));
  const results = run();
  const byId = (id) => results.find((r) => r.bankId === id);
  const line = (id, loanId) => byId(id).result.obligations.loans.find((l) => l.id === loanId);

  test('Credit flags: every bank with a PL enquiry in 30 days, short names, L&T matched as LNTFIN', () => {
    expect(A.ownBankEnquiries(enquiryList, all)).toEqual([
      { bankId: 'axis_bank', short: 'Axis', daysAgo: 10 },
      { bankId: 'icici', short: 'ICICI', daysAgo: 28 },
      { bankId: 'lt', short: 'L&T', daysAgo: 5 },
    ]);
    expect(['Axis Bank', 'L&T Finance', 'Yes Bank', 'Kotak Mahindra Bank', 'Tata Capital', 'HDFC Bank'].map(A.shortBankName))
      .toEqual(['Axis', 'L&T', 'Yes Bank', 'Kotak', 'Tata', 'HDFC']);
  });

  test('recent-enquiry banks: after Eligible / Deviation, never the auto bank, "Can log from" date', () => {
    const lt = byId('lt').result;
    expect([lt.status, lt.eligibleAfterWait, lt.waitDays]).toEqual(['NOT_ELIGIBLE', true, 25]);
    expect(lt.reasons[0]).toBe("L&T Finance enquiry 5 day(s) ago — can't be done with L&T Finance until 30 days have passed (25 more)");
    const ranked = A.rankResults(results);
    const pos = (id) => ranked.findIndex((r) => r.bankId === id);
    const lastOk = Math.max(...ranked.map((r, i) => (['ELIGIBLE', 'DEVIATION'].includes(r.result.status) ? i : -1)));
    expect(pos('lt')).toBeGreaterThan(lastOk);
    expect(pos('icici')).toBeGreaterThan(lastOk);
    expect(pos('axis_bank')).toBeGreaterThan(pos('lt'));   // plain Not eligible (no EMI room) goes after the waits
    expect(A.isWaitResult(byId('lt'))).toBe(true);
    expect(A.isWaitResult(byId('axis_bank'))).toBe(false);
    expect(A.autoBankEntry(ranked).bankId).toBe(ranked.find((r) => r.result.status === 'ELIGIBLE').bankId);
    // Only waiting banks left: no auto bank at all.
    const waits = ranked.filter(A.isWaitResult);
    expect(A.rankResults([...waits, { bankId: 'err', error: 'x' }])[0].bankId).toBe(waits[0].bankId);
    expect(A.autoBankEntry(A.rankResults([...waits, { bankId: 'err', error: 'x' }]))).toBeNull();
    expect(A.canLogFromDate(25, new Date(2026, 10, 23))).toBe('18 Dec');
    expect(A.canLogFromDate(2, new Date(2026, 10, 23))).toBe('25 Nov');
  });

  test('ask-the-customer rows: bonus, rent, co-applicant, joint HL — only those that apply', () => {
    const rows = A.askCustomerRows(results, profile, fmt);
    expect(rows.map((r) => r.id)).toEqual(['bonus', 'rent', 'co_applicant', 'hl_co_applicant']);
    const co = rows.find((r) => r.id === 'co_applicant');
    expect(co.banks.map((b) => b.bankId)).toEqual(['hdfc_bank', 'kotak', 'poonawalla_fincorp', 'tata_capital', 'axis_finance_ltd']);
    expect(co.hint).toBe('Higher earner should be the applicant');
    expect(co.field).toBe('coApplicantNetSalary');
    const rent = rows.find((r) => r.id === 'rent');
    expect(rent.banks.find((b) => b.bankId === 'bandhan').pct).toBe('100%');
    expect(rent.field).toBe('rentMonthly');
    expect(rent.impact).toMatch(/^each ₹10,000\/month adds about ₹[\d,]+ at [A-Za-z&. ]+$/);
    const hl = rows.find((r) => r.id === 'hl_co_applicant');
    expect(hl.question).toBe('Is there a co-applicant on the SBI home loan who pays the EMI?');
    expect(hl.impact).toMatch(/^Raises eligibility at \d+ banks \(up to ₹[\d,]+\)$/);
    // Rent entered + "Asked — no" on bonus: both rows go.
    const d2 = { ...profile, otherIncome: { rentMonthly: 15000 } };
    expect(A.askCustomerRows(results, d2, fmt, ['bonus']).map((r) => r.id)).toEqual(['co_applicant', 'hl_co_applicant']);
  });

  test('"Yes — co-applicant pays" makes the solo HL joint, paid by the co-applicant; the HL question then goes', () => {
    const patch = A.hlCoApplicantPaysPatch(profile.loans);
    expect(patch.loans[0]).toMatchObject({ id: 'hl', isJoint: true, hlEmiPaidBy: 'co_applicant', coApplicantIncomeOk: true });
    expect(patch.loans.slice(1)).toEqual(profile.loans.slice(1));
    const after = run({ ...profile, ...patch });
    expect(A.askCustomerRows(after, { ...profile, ...patch }, fmt).map((r) => r.id)).not.toContain('hl_co_applicant');
  });

  test('bank card chips: co-applicant income allowed, joint HL gain', () => {
    const k = A.bankAskChips(byId('kotak').result, fmt);
    expect(k[0]).toBe('Co-applicant income allowed');
    expect(k[1]).toMatch(/^Joint HL: \+₹[\d,]+$/);
    expect(A.bankAskChips(byId('yes').result, fmt).some((c) => c.startsWith('Co-applicant'))).toBe(false);
  });

  test('top-up: chip when taken as top-up, the reason when not allowed yet / never (L&T)', () => {
    expect(A.topUpLoanNote(profile.loans[2], line('kotak', 'kt'), byId('kotak').result.best)).toEqual({ chip: 'Top-up' });
    expect(A.topUpLoanNote(profile.loans[1], line('bandhan', 'bd'), byId('bandhan').result.best))
      .toEqual({ text: 'Own-bank loan — top-up needs 9 EMIs paid (5 so far)' });
    expect(A.topUpLoanNote({ ...profile.loans[1], treatment: 'obligate' }, line('bandhan', 'bd'), byId('bandhan').result.best)).toBeNull();
    const ltPolicy = require('./lt_pl_policy.json');
    const ltLoan = { id: 'l1', lender: 'LNTFIN', productType: 'PL', outstanding: 150000, emi: 6000, emisPaid: 20, emisRemaining: 12, treatment: 'auto' };
    const r = evaluateBank(ltPolicy, { ...profile, credit: { enquiryList: [] }, loans: [ltLoan] });
    const ln = r.obligations.loans.find((l) => l.id === 'l1');
    expect(A.topUpLoanNote(ltLoan, ln, r.best).text).toMatch(/doesn't top up or take over its own loan — stays as obligation/);
    // Treatment BT on a top-up the bank takes: no separate green "BT" line, the chip says it.
    expect(A.treatmentNote({ treatment: 'bt' }, { bt: { ok: true, topUp: true } }, 'Kotak')).toBeNull();
  });

  test('card grey note from balance_transfer.top_up_note when an own-bank loan exists', () => {
    const kotak = require('./kotak_pl_policy.json');
    expect(A.ownBankTopUpNote(kotak, profile.loans)).toBe('Top-up of own-bank loan after 6 months — rate stays the same as the existing loan');
    expect(A.ownBankTopUpNote(kotak, profile.loans.filter((l) => l.id !== 'kt'))).toBeNull();
    expect(A.ownBankTopUpNote(kotak, [{ ...profile.loans[2], closedBeforeLoginWithProof: true }])).toBeNull();
    expect(A.ownBankTopUpNote(require('./tata_pl_policy.json'), [{ lender: 'TATA CAPITAL', outstanding: 1 }])).toBeNull();   // no note in the policy
  });
});

describe('Chola (24 Nov): category pick while the list is not uploaded, own house, gross salary', () => {
  const A = require('./underwritingAdapters');
  const chola = require('./chola_pl_policy.json');
  const kotakP = require('./kotak_pl_policy.json');
  const hdfcP = require('./hdfc_pl_policy.json');
  const policies = [{ bank_id: 'chola', policy: chola }, { bank_id: 'kotak', policy: kotakP }, { bank_id: 'hdfc_bank', policy: hdfcP }];

  test('category options: CAT A–D, one Government option, Unlisted (blank)', () => {
    expect(A.categoryPickOptions(chola)).toEqual([
      { value: 'CAT A', label: 'CAT A' }, { value: 'CAT B', label: 'CAT B' }, { value: 'CAT C', label: 'CAT C' }, { value: 'CAT D', label: 'CAT D' },
      { value: 'GOVERNMENT', label: 'Government (Central / State / PSU / Maharatna / Navratna / Mini Navratna)' },
      { value: '', label: 'Unlisted' },
    ]);
  });

  test('no-list banks: only a bank with unlisted rules and 0 company rows (Kotak stays manual, not counted = left out)', () => {
    expect(Object.keys(A.noCompanyListBanks(policies, { chola: 0 }))).toEqual(['chola']);
    expect(A.noCompanyListBanks(policies, { chola: 1200 })).toEqual({});
    expect(A.noCompanyListBanks(policies, {})).toEqual({});
    expect(A.noCompanyListBanks(policies, { chola: null })).toEqual({});
  });

  test('Chola with no pick = Unlisted (own house needed, CIBIL 725); a pick is used as the category', () => {
    const base = { netSalary: 80000, cibilScore: 740, city: 'Pune', credit: {}, loans: [], cards: [] };
    const unl = evaluateBank(chola, { ...base, company: A.manualCompany({ query: 'ACME' }, '') });
    expect(unl.deviations.join()).toMatch(/Unlisted company: own house .* mandatory at Chola — confirm/);
    expect(evaluateBank(chola, { ...base, ...A.ownHousePatch('no'), company: A.manualCompany({ query: 'ACME' }, '') }).status).toBe('NOT_ELIGIBLE');
    expect(evaluateBank(chola, { ...base, cibilScore: 720, ...A.ownHousePatch('yes'), company: A.manualCompany({ query: 'ACME' }, '') }).reasons.join())
      .toMatch(/CIBIL score 720 below Chola minimum 725 for UNLISTED/);
    const catA = evaluateBank(chola, { ...base, company: A.manualCompany({ query: 'ACME' }, 'CAT A') });
    expect(catA.deviations.join()).not.toMatch(/Unlisted/);
    // 27 Nov: own house not asked → no ₹20L cap (OHP warning only above ₹20L); "No" → capped.
    expect(catA.notes.join()).not.toMatch(/max ₹20,00,000/);
    const noOh = evaluateBank(chola, { ...base, ...A.ownHousePatch('no'), company: A.manualCompany({ query: 'ACME' }, 'CAT A') });
    expect(noOh.notes.join()).toMatch(/No own house: max ₹20,00,000/);
  });

  test('own house select: Yes / No / Not asked <-> true / false / undefined', () => {
    expect(['yes', 'no', ''].map(A.ownHousePatch)).toEqual([{ ownHouse: true }, { ownHouse: false }, { ownHouse: undefined }]);
    expect([true, false, undefined, null].map(A.ownHouseChoice)).toEqual(['yes', 'no', '', '']);
  });

  test('payslip gross reaches the engine: Chola cards checked against 3 × gross salary', () => {
    const d = buildProfileDraft(null, null, { payslipNetPay: 80000, payslipGrossPay: 100000 });
    expect(d.grossSalary).toBe(100000);
    const prof = { ...d, cibilScore: 760, city: 'Pune', credit: {}, loans: [], company: A.manualCompany({ query: 'ACME' }, 'CAT A'),
      cards: [{ id: 'c1', issuer: 'HDFC', outstanding: 280000 }] };
    const r = evaluateBank(chola, prof);
    expect(r.obligations.cards.amount).toBe(0);   // 2.8L within 3 × 1L gross (would be over 3 × 80K net)
    expect(r.obligations.cards.rule).toMatch(/within 3 × gross salary/);
    expect(evaluateBank(chola, { ...prof, grossSalary: null }).obligations.cards.rule).toMatch(/above 3 × net salary/);
  });
});

describe('Card Treatment (25 Nov): Auto / BT / Keep as obligation on credit card rows', () => {
  const A = require('./underwritingAdapters');
  const chola = require('./chola_pl_policy.json');
  const hdfcP = require('./hdfc_pl_policy.json');
  const pfl = require('./poonawalla_pl_policy.json');
  const base = (cards) => ({ netSalary: 100000, grossSalary: 120000, ownHouse: true, cibilScore: 760, city: 'Pune', loans: [], credit: {},
    company: { categoriesByBank: { chola: 'CAT A', hdfc_bank: 'CAT A', poonawalla_fincorp: 'CAT A' } }, cards });
  const sbi = { id: 'c1', issuer: 'SBI CARD', outstanding: 300000, paidBeforeLoginWithProof: 0, action: 'keep' };

  test('dropdown order; saved "Keep open" shows as Auto; paid / close as today', () => {
    expect(A.CARD_TREATMENTS.map(([v]) => v)).toEqual(['auto', 'bt', 'obligate', 'paid', 'close']);
    expect(A.CARD_TREATMENTS[0][1]).toBe('Auto (bank decides)');
    expect(A.cardTreatmentChoice({ action: 'keep' })).toBe('auto');
    expect(A.cardTreatmentChoice({ paidBeforeLoginWithProof: 5000 })).toBe('paid');
    expect(A.cardTreatmentPatch(sbi, 'paid')).toEqual({ action: 'paid', paidBeforeLoginWithProof: 300000, treatment: 'auto' });
    expect(A.cardTreatmentPatch(sbi, 'close')).toEqual({ action: 'close', paidBeforeLoginWithProof: 300000, treatment: 'auto' });
    expect(A.cardTreatmentPatch({ ...sbi, action: 'paid', paidBeforeLoginWithProof: 300000 }, 'obligate'))
      .toEqual({ action: 'keep', paidBeforeLoginWithProof: 0, treatment: 'obligate' });
  });

  test('choosing BT sets profile.cards[i].treatment = "bt" and the bank takes it (green BT)', () => {
    const draft = { cards: [sbi, { ...sbi, id: 'c2', issuer: 'HDFC BANK', outstanding: 200000 }] };
    const cards = draft.cards.map((c) => (c.id === 'c1' ? { ...c, ...A.cardTreatmentPatch(c, 'bt') } : c));
    expect(cards[0].treatment).toBe('bt');
    expect(A.cardTreatmentChoice(cards[0])).toBe('bt');
    const r = evaluateBank(chola, base(cards));
    expect(r.best.btCards).toContain('c1');
    expect(A.cardTreatmentNote(cards[0], r, 'Chola')).toEqual({ tone: 'green', text: 'BT' });
  });

  test('BT not taken: red with the warning; Keep as obligation: grey', () => {
    const bt = { ...sbi, treatment: 'bt' };
    const h = evaluateBank(hdfcP, base([bt]));
    expect(A.cardTreatmentNote(bt, h, 'HDFC Bank')).toEqual({ tone: 'red',
      text: "Not taken in BT by HDFC Bank — SBI CARD: marked BT but HDFC Bank doesn't take credit card BT — kept as obligation" });
    const small = { id: 's', issuer: 'RBL', outstanding: 30000, treatment: 'bt' };
    expect(A.cardTreatmentNote(small, evaluateBank(pfl, base([small])), 'Poonawalla').text).toMatch(/^Not taken in BT by Poonawalla — RBL: marked BT but .* takes cards only from ₹50,000/);
    const ob = { ...sbi, treatment: 'obligate' };
    const r = evaluateBank(chola, base([ob]));
    expect(r.best.btCards).toEqual([]);
    expect(A.cardTreatmentNote(ob, r, 'Chola')).toEqual({ tone: 'grey', text: 'Kept as obligation' });
    expect(A.cardTreatmentNote(sbi, r, 'Chola')).toBeNull();   // Auto: no line
  });

  test('footer uses the bank\'s own card rule', () => {
    expect(A.cardRuleText(chola)).toBe('Not counted while total outstanding is within 3× gross salary, else 5%');
    expect(A.cardRuleText({}, { rule: '5% of total CC outstanding' })).toBe('5% of total CC outstanding');
  });
});

describe('BT summary, closed loans never in BT, Tata ₹50K BT minimum (25 Nov)', () => {
  const A = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const tata = require('./tata_pl_policy.json');
  const chola = require('./chola_pl_policy.json');
  const CATS = { tata_capital: 'CAT A', chola: 'CAT A' };
  const base = (loans, cards = []) => ({ netSalary: 150000, grossSalary: 180000, ownHouse: true, cibilScore: 780, city: 'Pune', credit: {}, cards, loans,
    company: { categoriesByBank: CATS, confirmedByBank: {} } });
  const bajaj = { id: 'p1', lender: 'BAJAJ FINANCE', productType: 'PL', outstanding: 415453, emi: 15000, emisPaid: 14, emisRemaining: 30, treatment: 'auto' };
  const idfc = { id: 'p2', lender: 'IDFC FIRST BANK', productType: 'PL', outstanding: 300000, emi: 11000, emisPaid: 14, emisRemaining: 30, treatment: 'auto' };

  test('loan marked BT, then Closed before login: flag set, not BT, out of every BT plan and the summary\'s BT rows', () => {
    const asBt = [{ ...bajaj, ...A.treatmentPatch('bt') }, idfc];
    expect(evaluateBank(tata, base(asBt)).best.bt).toContain('p1');
    const closed = asBt.map((l) => (l.id === 'p1' ? { ...l, ...A.treatmentPatch('closed') } : l));
    expect(closed[0].closedBeforeLoginWithProof).toBe(true);
    expect(closed[0].treatment).not.toBe('bt');
    expect(A.treatmentChoice(closed[0])).toBe('closed');
    // Switching back clears the closed flag.
    expect(A.treatmentPatch('bt')).toEqual({ closedBeforeLoginWithProof: false, treatment: 'bt' });
    for (const p of [tata, chola]) {
      const r = evaluateBank(p, base(closed));
      [r.best, ...(r.scenarios || [])].forEach((s) => expect(s.bt).not.toContain('p1'));
      expect((r.closurePlan || []).map((c) => c.id)).not.toContain('p1');
      const line = r.obligations.loans.find((l) => l.id === 'p1');
      expect(A.loanReason(closed[0], line, r.best)).toBe('Closed — EMI not counted');
      expect(A.treatmentNote(closed[0], line, p.bank)).toEqual({ tone: 'grey', text: 'Closed — EMI not counted' });
      const sum = A.btSummary(r, closed, [], r.best.eligibleAmount);
      expect(sum.rows.bt.map((x) => x.id)).not.toContain('p1');
      expect(sum.rows.closed).toEqual([{ id: 'p1', name: 'BAJAJ FINANCE', amount: 415453, emi: 15000 }]);
      expect(sum.totals.closureMoney).toBe(415453);
    }
  });

  test('Tata: loan under ₹50,000 not BT-able — listed under Still obligated with the reason', () => {
    const small = { id: 's1', lender: 'KREDITBEE', productType: 'PL', outstanding: 40000, emi: 4000, emisPaid: 6, emisRemaining: 10, treatment: 'bt' };
    const r = evaluateBank(tata, base([small, idfc]));
    const line = r.obligations.loans.find((l) => l.id === 's1');
    expect(line.bt).toMatchObject({ ok: false, why: "Tata Capital doesn't take loans under ₹50,000 outstanding in BT" });
    expect(r.best.bt).not.toContain('s1');
    const sum = A.btSummary(r, [small, idfc], [], r.best.eligibleAmount);
    expect(sum.rows.obligated.find((x) => x.id === 's1'))
      .toMatchObject({ name: 'KREDITBEE', emi: 4000, why: "Tata Capital doesn't take loans under ₹50,000 outstanding in BT — not taken in BT" });
  });

  test('summary groups and totals come from the engine result; In hand after BT = eligible − BT POS', () => {
    const hl = { id: 'h1', lender: 'SBI', productType: 'HL', outstanding: 3000000, emi: 30000, emisPaid: 24, emisRemaining: 200, treatment: 'auto' };
    const gold = { id: 'g1', lender: 'MUTHOOT', productType: 'GL', outstanding: 80000, emi: 0, emisPaid: 0, emisRemaining: null, treatment: 'auto' };
    const cards = [{ id: 'c1', issuer: 'SBI CARD', outstanding: 900000, paidBeforeLoginWithProof: 0, action: 'keep', treatment: 'obligate' }];
    const loans = [bajaj, idfc, hl, gold];
    const r = evaluateBank(tata, base(loans, cards));
    const sum = A.btSummary(r, loans, cards, 2500000);
    expect(sum.rows.bt.map((x) => x.id).sort()).toEqual([...r.best.bt].sort());
    expect(sum.totals.btPos).toBe(r.best.btOutstanding);
    expect(sum.totals.obligations).toBe(r.best.obligations);
    expect(sum.totals.inHand).toBe(2500000 - r.best.btOutstanding);
    expect(sum.totals.emiFreed).toBe(sum.rows.bt.reduce((s, x) => s + x.emi, 0));
    expect(sum.rows.obligated.map((x) => x.id)).toEqual(expect.arrayContaining(['h1', 'c1']));
    expect(sum.rows.obligated.find((x) => x.id === 'c1').rule).toMatch(/% of outstanding/);
    expect(sum.rows.notCounted.map((x) => x.id)).toContain('g1');
    expect(fmtINR(415453)).toBe('₹4,15,453');
  });

  test('"Apply suggestion — close card" clears a BT treatment on the card', () => {
    expect(A.cardTreatmentPatch({ outstanding: 60000, treatment: 'bt' }, 'close')).toEqual({ action: 'close', paidBeforeLoginWithProof: 60000, treatment: 'auto' });
  });
});

describe('Lower of FOIR & multiplier at every bank, HDFC good-profile upside, Kotak lowest band (25 Nov)', () => {
  const A = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const IDS = { axis: 'axis_bank', bandhan: 'bandhan', chola: 'chola', hdfc: 'hdfc_bank', icici: 'icici', indusind: 'indusind', kotak: 'kotak', lt: 'lt', poonawalla: 'poonawalla_fincorp', tata: 'tata_capital', yes: 'yes' };
  const CATS = { axis_bank: 'CAT A', bandhan: 'CAT A', chola: 'CAT A', hdfc_bank: 'CAT A', icici: 'Preferred', indusind: 'CAT A', kotak: 'CAT A', lt: 'CAT A', poonawalla_fincorp: 'CAT A', tata_capital: 'CAT A', yes: 'Gold' };
  const prof = (loans = []) => ({ netSalary: 100000, grossSalary: 120000, ownHouse: true, cibilScore: 780, city: 'Pune', salaryAccountBank: 'HDFC Bank', credit: {}, cards: [], loans,
    company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: CATS, confirmedByBank: {} } });
  const hl = { id: 'h', lender: 'SBI', productType: 'HL', outstanding: 3000000, emi: 10000, emisPaid: 24, emisRemaining: 200, treatment: 'auto' };

  test('every bank: the strip amount is best.eligibleAmount = lower of best FOIR and multiplier; subtitle by multiplier row', () => {
    for (const k of Object.keys(IDS)) {
      const p = require(`./${k}_pl_policy.json`);
      const r = evaluateBank(p, prof([hl]));
      if (!r.best) continue;
      // HDFC: this profile (CIBIL 780, CAT A, ₹1L) is a good profile → FOIR figure (27 Nov).
      expect([k, r.best.eligibleRule]).toEqual([k, k === 'hdfc' ? 'good_profile_foir' : 'lower']);
      expect(A.summaryMethod(r.best).method.amount).toBe(r.best.eligibleAmount);
      const foir = Math.max(...r.best.methods.filter((m) => m.key.startsWith('foir') && !m.indicative).map((m) => m.amount));
      const mult = r.best.methods.filter((m) => m.key.startsWith('multiplier'));
      const hasMult = mult.length > 0;
      expect([k, A.eligibilityRuleLabel(r.best)]).toEqual([k, k === 'hdfc' ? 'FOIR (good profile)' : hasMult ? 'Lower of FOIR & multiplier' : 'FOIR']);
      if (!hasMult) expect(r.best.eligibleAmount).toBe(foir);
      else expect(r.best.eligibleAmount).toBeLessThanOrEqual(foir);
    }
  });

  test('HDFC: multiplier on salary − obligations; FOIR figure as the good-profile upside line', () => {
    const hdfc = require('./hdfc_pl_policy.json');
    const r = evaluateBank(hdfc, { ...prof([hl]), goodProfileByBank: { hdfc_bank: false } });   // agent: not a good profile
    expect(r.best.eligibleBy).toBe('multiplier');
    expect(r.best.eligibleAmount).toBe(90000 * r.best.methods.find((m) => m.key === 'multiplier').multiplier);
    expect(r.best.upside.key).toBe('foir_72');
    expect(A.upsideLine(r.best, hdfc.bank, fmtINR)).toBe(`Good profile: up to ${fmtINR(r.best.upside.amount)} (EMI ${fmtINR(r.best.upside.emi)}, 6 years) — confirm with HDFC`);
    expect(r.notes.join()).toMatch(/Good profile: HDFC Bank may give the FOIR figure/);
    // Ranking keeps the eligible amount, not the upside.
    expect(A.rankResults([{ bankId: 'hdfc_bank', result: r }])[0].result.best.eligibleAmount).toBe(r.best.eligibleAmount);
    expect(A.upsideLine({ upside: null }, 'HDFC Bank', fmtINR)).toBeNull();
  });

  test('Kotak: no scorecard picked → lowest band sets the amount, note shown amber (with the selector)', () => {
    const kotak = require('./kotak_pl_policy.json');
    const r = evaluateBank(kotak, prof());
    const low = r.notes.find(A.isLowBandNote);
    expect(low).toMatch(/scorecard not picked — lowest band \(Amber\) used; pick the scorecard band/);
    expect(r.best.eligibleBy).toBe('multiplier_amber');
    expect(A.summaryMethod(r.best).method.key).toBe('multiplier_amber');
    const picked = evaluateBank(kotak, { ...prof(), scorecardByBank: { kotak: 'Green' } });
    expect(picked.notes.some(A.isLowBandNote)).toBe(false);
  });
});

describe('Bandhan gold on TOTAL outstanding: EMI-cell hint per bank, cross-bank gold suggestion (26 Nov)', () => {
  const A = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const bandhan = require('./bandhan_pl_policy.json');
  const chola = require('./chola_pl_policy.json');
  const g1 = { id: 'g1', lender: 'MUTHOOT FINANCE', productType: 'GOLD', outstanding: 435730, emi: 0, emisPaid: 0, emisRemaining: null, treatment: 'auto' };
  const g2 = { id: 'g2', lender: 'MANAPPURAM', productType: 'GOLD', outstanding: 289401, emi: 0, emisPaid: 0, emisRemaining: null, treatment: 'auto' };
  const prof = (loans, cholaCat = '') => ({ netSalary: 120000, grossSalary: 140000, ownHouse: true, cibilScore: 780, city: 'Pune', credit: {}, cards: [], loans,
    company: { ...A.manualCompany({ query: 'ACME' }, cholaCat), categoriesByBank: { bandhan: 'CAT A', chola: cholaCat || null }, confirmedByBank: {} } });
  const policies = [{ bank_id: 'bandhan', policy: bandhan }, { bank_id: 'chola', policy: chola }];
  const options = A.noCompanyListBanks(policies, { chola: 0 }).chola;
  const run = (loans, cholaCat = '') => [
    { bankId: 'bandhan', label: bandhan.bank, result: evaluateBank(bandhan, prof(loans)) },
    { bankId: 'chola', label: chola.bank, categoryPick: { options, value: cholaCat }, result: evaluateBank(chola, prof(loans, cholaCat)) },
  ];

  test('EMI-cell hint follows the bank: below ₹5L total not counted, above it 1% counted, Chola 0%', () => {
    const below = evaluateBank(bandhan, prof([g2])).obligations.loans[0];
    expect(A.bulletNote(below)).toBe('bullet — Total gold loans ₹2,89,401 below ₹5,00,000 — not counted');
    const above = evaluateBank(bandhan, prof([g1, g2])).obligations.loans[0];
    expect(A.bulletNote(above)).toBe('bullet — 1% of outstanding counted (total gold loans ₹7,25,131 ≥ ₹5,00,000)');
    expect(A.bulletNote(evaluateBank(chola, prof([g1, g2], 'CAT A')).obligations.loans[0])).toBe('bullet — not counted');
  });

  test('gold ₹7.25L: Bandhan counts it, Chola prompt to pick the category; with a pick, Chola amount', () => {
    const s = A.goldLoanSuggestion(policies, run([g1, g2]), [g1, g2], fmtINR);
    expect(s.head).toBe('Gold loans ₹7,25,131 (2 loans) are counted at Bandhan ₹7,251/month.');
    expect(s.banks).toEqual([{ bankId: 'chola', prompt: true, text: "Chola doesn't count gold loans — check the customer's Chola category.", button: 'Pick Chola category' }]);
    const picked = run([g1, g2], 'CAT A');
    const p = A.goldLoanSuggestion(policies, picked, [g1, g2], fmtINR);
    const ch = picked.find((r) => r.bankId === 'chola').result;
    expect(ch.status).toMatch(/ELIGIBLE|DEVIATION/);
    expect(p.banks[0]).toEqual({ bankId: 'chola', prompt: false,
      text: `Chola (CAT A): eligible ${fmtINR(ch.best.eligibleAmount)} — gold loans not counted` });
  });

  test('no line when no bank counts the gold (total under ₹5L at Bandhan) or there is no gold', () => {
    expect(A.goldLoanSuggestion(policies, run([g2]), [g2], fmtINR)).toBeNull();
    expect(A.goldLoanSuggestion(policies, run([]), [], fmtINR)).toBeNull();
    // Closed gold loans don't count.
    const closed = [{ ...g1, closedBeforeLoginWithProof: true }, g2];
    expect(A.goldLoanSuggestion(policies, run(closed), closed, fmtINR)).toBeNull();
  });

  test('banks come from the policies (pct_by_type.GOLD === 0), not a fixed list', () => {
    const axis = require('./axis_pl_policy.json');
    const r = [...run([g1, g2], 'CAT A'), { bankId: 'axis_bank', label: axis.bank, result: evaluateBank(axis, { ...prof([g1, g2]), company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { axis_bank: 'CAT A' } } }) }];
    const s = A.goldLoanSuggestion([...policies, { bank_id: 'axis_bank', policy: axis }], r, [g1, g2], fmtINR);
    expect(s.banks.map((b) => b.bankId)).toEqual(['chola', 'axis_bank']);
    expect(s.banks[1].text).toMatch(/^Axis: .* — gold loans not counted$/);
  });
});

describe('Prema case (27 Nov): payslip city, HDFC good profile picker, warning links', () => {
  const A = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const hdfc = require('./hdfc_pl_policy.json');
  const pfl = require('./poonawalla_pl_policy.json');
  const chola = require('./chola_pl_policy.json');
  const P = (o) => ({ netSalary: 255723, grossSalary: 353014, cibilScore: 795, cards: [], loans: [], city: 'Hyderabad', salaryAccountBank: 'Standard Chartered',
    credit: { servedLoanAmount: 9000000, dpdAccounts: [] },
    company: { name: 'Optum', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A', poonawalla_fincorp: 'CAT A', chola: 'CAT A' }, confirmedByBank: {} }, ...o });

  test('payslip "Location" -> city (Optum style, labelled, header table skipped); latest payslip wins', () => {
    expect(A.extractPayslipCity('Employee Name PREMA K Location Hyderabad Department Ops')).toBe('Hyderabad');
    expect(A.extractPayslipCity('Work Location : NEW DELHI\nGrade B2')).toBe('New Delhi');
    expect(A.extractPayslipCity('', ['Employee Details Payment & Leave Details Location Details', 'Location Pune'])).toBe('Pune');
    expect(A.extractPayslipCity('Net Pay 50,000')).toBeNull();
    // Prema's Optum payslip: next field on the same line / blank lines between label and value.
    expect(A.extractPayslipCity('Location Hyderabad LWOP Days 0.00')).toBe('Hyderabad');
    expect(A.extractPayslipCity('Location\n\nHyderabad\n\nLWOP Days')).toBe('Hyderabad');
    expect(A.payslipCity([{ month: '2026-09', text: 'Location Chennai' }, { month: '2026-10', text: 'Location Hyderabad' }, { month: '2026-11', text: 'no city' }])).toBe('Hyderabad');
    expect(A.payslipCity([])).toBeNull();
  });

  test('good profile picker: Auto / Yes / No <-> goodProfileByBank; grey reason text', () => {
    expect(A.goodProfileChoice(undefined, 'hdfc_bank')).toBe('');
    expect(A.goodProfileChoice({ hdfc_bank: false }, 'hdfc_bank')).toBe('no');
    expect(A.goodProfilePatch({ hdfc_bank: false }, 'hdfc_bank', 'yes')).toEqual({ goodProfileByBank: { hdfc_bank: true } });
    expect(A.goodProfilePatch({ hdfc_bank: true }, 'hdfc_bank', '')).toEqual({ goodProfileByBank: {} });
    const low = evaluateBank(hdfc, P({ cibilScore: 730 }));
    expect(A.goodProfileWhyText(low.goodProfile, '')).toBe('Auto: CIBIL below 750');
    const set = evaluateBank(hdfc, P({ goodProfileByBank: { hdfc_bank: false } }));
    expect(A.goodProfileWhyText(set.goodProfile, 'no')).toBe('Marked not good profile by agent');
    expect(evaluateBank(pfl, P()).goodProfile).toBeUndefined();   // picker only where the policy has foir_if_good_profile
  });

  test('good → FOIR row badge, no upside line; not good → lower-of badge + upside line; strip & ranking follow eligibleAmount', () => {
    const good = evaluateBank(hdfc, P());
    expect(A.eligibleBadgeText(good.best)).toBe('Eligible (good profile — FOIR)');
    expect(A.eligibilityRuleLabel(good.best)).toBe('FOIR (good profile)');
    expect(A.summaryMethod(good.best).method.key).toBe(good.best.eligibleBy);
    expect(A.summaryMethod(good.best).method.amount).toBe(good.best.eligibleAmount);
    expect(A.upsideLine(good.best, hdfc.bank, fmtINR)).toBeNull();
    expect(good.notes.join()).toMatch(/Good profile \(CIBIL 795, CAT A, salary ₹2,55,723, no late payments\): HDFC Bank FOIR eligibility used/);
    const not = evaluateBank(hdfc, P({ goodProfileByBank: { hdfc_bank: false } }));
    expect(A.eligibleBadgeText(not.best)).toBe('Eligible (lower of FOIR & multiplier)');
    expect(A.upsideLine(not.best, hdfc.bank, fmtINR)).toBe(`Good profile: up to ${fmtINR(good.best.eligibleAmount)} (EMI ${fmtINR(not.best.upside.emi)}, ${Number((not.best.upside.tenure / 12).toFixed(1))} years) — confirm with HDFC`);
    const ranked = A.rankResults([{ bankId: 'hdfc_bank', result: not }, { bankId: 'hdfc_good', result: good }]);
    expect(ranked[0].bankId).toBe('hdfc_good');
  });

  test('warnings that point at a field: city (Poonawalla) and own house (Chola OHP)', () => {
    const noCity = evaluateBank(pfl, P({ city: '' }));
    const w = noCity.warnings.find((x) => A.warningField(x) === 'city');
    expect(w).toBe('City not entered — Poonawalla Fincorp city cap not applied (Metro ₹60,00,000, Tier 1 ₹50,00,000, others ₹40,00,000)');
    const ohp = evaluateBank(chola, P({ ownHouse: undefined }));
    expect(ohp.warnings.filter((x) => A.warningField(x) === 'ownHouse')).toHaveLength(1);
    expect(A.warningField('Some other warning')).toBeNull();
  });
});

describe('Guarantor accounts', () => {
  const today = new Date(2026, 10, 30);
  const row = { report_date: '2026-11-28', accounts: [
    { bankName: 'INTEGROFI', loanType: 'Commercial Vehicle Loan', ownership: 'Guarantor', status: 'Active',
      outstanding: '114042', emi: '9000', overdue: '143405', dpds: '90', lateMonths: ['Oct 2026 (90d)'] },
    { bankName: 'RBL', loanType: 'Personal Loan', ownership: 'Guarantor', status: 'Written-off', writtenOff: '50000', closedDate: '01/01/2025' },
    { bankName: 'HDFC BANK', loanType: 'Personal Loan', ownership: 'Individual', status: 'Active', outstanding: '200000', emi: '8000', dpds: '0' },
  ] };

  test("guarantor DPD / overdue / write-off don't raise the customer's credit flags", () => {
    const { credit } = cibilToProfile(row, { today });
    expect(credit.overdueLast12m).toBe(false);
    expect(credit.dpdAccounts).toEqual([]);
    expect(credit.dpdLenders).toEqual([]);
    expect(credit.settlementsOrWO).toBe(0);
    expect(credit.dpdAcrossAllTrades).toBe(false);
    expect(credit.loanAccountsEver).toBe(1);
    expect(credit.guarantorIgnored.map((g) => [g.lender, g.issue])).toEqual([['INTEGROFI', 'Overdue'], ['RBL', 'Settled / written-off']]);
  });

  test('open guarantor loan stays in obligations with its ownership', () => {
    const { loans } = cibilToProfile(row, { today });
    expect(loans.map((l) => [l.lender, l.ownership, l.emi])).toEqual([['INTEGROFI', 'Guarantor', 9000], ['HDFC BANK', 'Individual', 8000]]);
  });

  test("the customer's own DPD still counts", () => {
    const own = { ...row, accounts: [...row.accounts, { bankName: 'AXIS', loanType: 'Personal Loan', ownership: 'Individual', status: 'Active', dpds: '30', lateMonths: ['Sep 2026 (30d)'] }] };
    const { credit } = cibilToProfile(own, { today });
    expect(credit.overdueLast12m).toBe(true);
    expect(credit.dpdLenders).toEqual(['AXIS']);
  });
});

describe('Common NBFC BT list, lender lock-ins, Fibe confirm, ₹50K minimum (2 Dec)', () => {
  const A = require('./underwritingAdapters');
  const hdfc = require('./hdfc_pl_policy.json');
  const lt = require('./lt_pl_policy.json');
  const prof = (loans) => ({ netSalary: 150000, cibilScore: 780, city: 'Pune', salaryAccountBank: 'ICICI Bank', credit: { enquiryList: [] }, cards: [], loans,
    company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { hdfc_bank: 'CAT A', lt: 'CAT A' }, confirmedByBank: {} } });
  const lineOf = (r, id) => r.obligations.loans.find((l) => l.id === id);

  test('Fibe at HDFC: amber "BT — confirm with HDFC" chip (bt.why tooltip), BT summary row flagged confirm', () => {
    const fibe = { id: 'f', lender: 'FIBE', productType: 'PL', outstanding: 150000, emi: 8000, emisPaid: 8, emisRemaining: 18, treatment: 'bt' };
    const r = evaluateBank(hdfc, prof([fibe]));
    const line = lineOf(r, 'f');
    expect(line.bt.ok).toBe(true);
    expect(line.bt.confirm).toBe(true);
    const note = A.btConfirmNote(line, hdfc.bank);
    expect(note.text).toBe('BT — confirm with HDFC');
    expect(note.why).toMatch(/— Fibe: confirm with HDFC Bank before login$/);
    expect(r.best.bt).toContain('f');
    const row = A.btSummary(r, [fibe], [], r.best.eligibleAmount).rows.bt.find((x) => x.id === 'f');
    expect(row.confirm).toBe(true);
    expect(row.why).toBe(line.bt.why);
    // L&T takes Fibe only after 6 months: no confirm chip, a red reason instead.
    const atLt = lineOf(evaluateBank(lt, prof([{ ...fibe, emisPaid: 4 }])), 'f');
    expect(atLt.bt.ok).toBe(false);
    expect(A.btConfirmNote(atLt, lt.bank)).toBeNull();
  });

  test('plain BT loan has no confirm chip', () => {
    const bajaj = { id: 'b', lender: 'BAJAJ FINANCE', productType: 'PL', outstanding: 300000, emi: 10000, emisPaid: 12, emisRemaining: 30 };
    const r = evaluateBank(hdfc, prof([bajaj]));
    expect(A.btConfirmNote(lineOf(r, 'b'), hdfc.bank)).toBeNull();
    expect(A.btConfirmNote(null, hdfc.bank)).toBeNull();
  });

  test('lender lock-in text shows in the red "Not taken in BT by <bank>" line', () => {
    const hero = { id: 'h', lender: 'HERO FINCORP', productType: 'PL', outstanding: 200000, emi: 9000, emisPaid: 4, emisRemaining: 20, treatment: 'bt' };
    const r = evaluateBank(hdfc, prof([hero]));
    expect(A.treatmentNote(hero, lineOf(r, 'h'), hdfc.bank)).toEqual({ tone: 'red', text: 'Not taken in BT by HDFC Bank: Hero FinCorp lock-in: BT only after 6 months (4 paid)' });
    const abfl = { id: 'a', lender: 'ADITYA BIRLA FINANCE', productType: 'PL', outstanding: 200000, emi: 9000, emisPaid: 2, emisRemaining: 20, treatment: 'bt' };
    expect(A.treatmentNote(abfl, lineOf(evaluateBank(hdfc, prof([abfl])), 'a'), hdfc.bank).text).toMatch(/Aditya Birla.* lock-in: BT only after 3 months \(2 paid\)/);
  });
});

describe('Card BT (Chola case, 7 Dec): ₹50K card minimum, gross-salary card BT limit, per-card warning', () => {
  const A = require('./underwritingAdapters');
  const chola = require('./chola_pl_policy.json');
  const prof = (cards) => ({ netSalary: 48000, grossSalary: 55000, cibilScore: 760, city: 'Pune', ownHouse: true, salaryAccountBank: 'ICICI Bank', credit: { enquiryList: [] }, loans: [], cards,
    company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { chola: 'CAT A' }, confirmedByBank: {} } });

  test('card above 3 × gross salary: red "Not taken in BT" line carries that card\'s own limit warning', () => {
    const sbi = { id: 'c1', issuer: 'SBI CARD', limit: 300000, outstanding: 178755, treatment: 'bt' };
    const r = evaluateBank(chola, prof([sbi]));
    const w = 'SBI CARD: marked BT but ₹1,78,755 is above Chola\'s card BT limit (3 × gross salary = ₹1,65,000) — kept as obligation';
    expect(r.warnings).toContain(w);
    expect(r.warnings.join()).not.toMatch(/can't all be taken together/);   // only the card's own message
    expect(A.cardTreatmentNote(sbi, r, chola.bank)).toEqual({ tone: 'red', text: `Not taken in BT by Chola — ${w}` });
    // Another card on the same case doesn't pick up SBI's warning.
    const hdfcCard = { id: 'c2', issuer: 'HDFC CARD', limit: 100000, outstanding: 90000, treatment: 'bt' };
    const r2 = evaluateBank(chola, prof([sbi, hdfcCard]));
    expect(A.cardTreatmentNote(sbi, r2, chola.bank).text).toBe(`Not taken in BT by Chola — ${w}`);
    expect(A.cardTreatmentNote(hdfcCard, r2, chola.bank).text).not.toMatch(/SBI CARD/);
  });

  test('card under ₹50,000 outstanding: not taken in BT, blue note', () => {
    const small = { id: 'c3', issuer: 'AXIS CARD', limit: 100000, outstanding: 40000, treatment: 'bt' };
    const r = evaluateBank(chola, prof([small]));
    expect(A.isBtCard(r.best, 'c3')).toBe(false);
    expect(r.notes).toContain('Cards under ₹50,000 outstanding are not taken in BT at Chola');
    expect(A.cardTreatmentNote(small, r, chola.bank).text).toMatch(/^Not taken in BT by Chola — AXIS CARD: marked BT but Chola takes cards only from ₹50,000 outstanding/);
  });
});

describe('Manual gross salary (Chola card rules, 7 Dec)', () => {
  const A = require('./underwritingAdapters');
  const chola = require('./chola_pl_policy.json');
  const cards = [{ id: 'ax1', issuer: 'AXIS BANK', outstanding: 22824 }, { id: 'ax2', issuer: 'AXIS BANK', outstanding: 2501 },
    { id: 'sbi', issuer: 'SBI CARD', outstanding: 178755, treatment: 'bt' }];
  const draft = { netSalary: 59000, netSalarySource: null, grossSalary: null, grossSalarySource: null, ownHouse: true, cibilScore: 770, city: 'Pune', credit: {}, cards, loans: [] };
  const run = (d) => evaluateBank(chola, { ...d, company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: { chola: 'CAT A' }, confirmedByBank: {} } });

  test('gross typed by hand reaches profile.grossSalary; payslip upload keeps it; payslip gross used only when nothing typed', () => {
    const typed = { ...draft, grossSalary: 63000, grossSalarySource: null };   // what the field's onChange patches
    expect(A.mergeGrossSalary(typed, { grossSalary: 61000, grossSalarySource: 'payslip' })).toEqual({ grossSalary: 63000, grossSalarySource: null });
    expect(A.mergeGrossSalary({ ...draft, grossSalary: 61000, grossSalarySource: 'payslip' }, { grossSalary: 62000, grossSalarySource: 'payslip' }))
      .toEqual({ grossSalary: 62000, grossSalarySource: 'payslip' });
    expect(A.mergeGrossSalary({ ...draft, grossSalary: 61000, grossSalarySource: 'payslip' }, { grossSalary: null, grossSalarySource: null }))
      .toEqual({ grossSalary: null, grossSalarySource: null });   // payslip removed
    expect(A.mergeGrossSalary(draft, { grossSalary: 61000, grossSalarySource: 'payslip' })).toEqual({ grossSalary: 61000, grossSalarySource: 'payslip' });
    const r = run(typed);
    expect(r.warnings.join()).not.toMatch(/Gross salary not entered/);
    expect(r.best.btCards).toEqual(['sbi']);   // 3 × ₹63,000 = ₹1,89,000 ≥ ₹1,78,755 (3 × net ₹1,77,000 would refuse it)
  });

  test('net ₹59,000 / gross ₹63,000: Chola takes SBI in BT, the other two cards count ₹0 (card rows + BT summary)', () => {
    const r = run({ ...draft, grossSalary: 63000 });
    expect(r.best.obligations).toBe(0);
    const calc = A.cardCalcForBest(r);
    expect(calc.amount).toBe(0);
    expect(calc.total).toBe(22824 + 2501);
    for (const c of cards.slice(0, 2)) {
      expect(A.cardCountedShare(calc, c.id)).toBeNull();   // card row shows 0
      expect(A.cardReason(calc, c)).toBe('Not counted — total below salary');
    }
    const sum = A.btSummary(r, [], cards, r.best.eligibleAmount);
    expect(sum.rows.bt.map((x) => x.id)).toEqual(['sbi']);
    expect(sum.rows.bt[0].emi).toBeCloseTo(178755 * 0.05, 2);   // EMI freed = what SBI counted before the BT
    expect(sum.rows.obligated).toEqual([]);
    expect(sum.rows.notCounted.map((x) => x.id)).toEqual(['ax1', 'ax2']);
    expect(sum.totals.obligations).toBe(0);
    // Without card BT nothing changes: the before-BT calculation is used as is.
    const kept = run({ ...draft, grossSalary: 63000, cards: cards.map((c) => ({ ...c, treatment: 'obligate' })) });
    expect(A.cardCalcForBest(kept)).toBe(kept.obligations.cards);
  });

  test('no gross: amber warning links to the Gross salary field; gross below net hint', () => {
    const r = run(draft);
    const w = r.warnings.find((x) => A.warningField(x) === 'gross');
    expect(w).toBe('Gross salary not entered — Chola checks cards against gross salary; net salary used for now (enter gross salary)');
    expect(A.grossBelowNet({ netSalary: 59000, grossSalary: 55000 })).toBe(true);
    expect(A.grossBelowNet({ netSalary: 59000, grossSalary: 63000 })).toBe(false);
    expect(A.grossBelowNet({ netSalary: 59000, grossSalary: null })).toBe(false);
  });
});

test('parseAmount: commas, ₹ and spaces are read; empty or junk is null', () => {
  const { parseAmount } = require('./underwritingAdapters');
  expect(['63000', '63,000', '₹ 63,000', ' 6,30,000 ', '63000.50', '', 'abc', '1.2.3', null].map(parseAmount))
    .toEqual([63000, 63000, 63000, 630000, 63000.5, null, null, null, null]);
});

describe('Joint HL counts full EMI until "Co-applicant income OK" is ticked (7 Dec)', () => {
  const A = require('./underwritingAdapters');
  const BANKS = { axis: 'axis_bank', bandhan: 'bandhan', chola: 'chola', hdfc: 'hdfc_bank', icici: 'icici', indusind: 'indusind', kotak: 'kotak', lt: 'lt', poonawalla: 'poonawalla_fincorp', tata: 'tata_capital', yes: 'yes', axis_finance: 'axis_finance_ltd' };
  const CATS = { axis_bank: 'CAT A', bandhan: 'CAT A', chola: 'CAT A', hdfc_bank: 'CAT A', icici: 'Preferred', indusind: 'CAT A', kotak: 'CAT A', lt: 'CAT A', poonawalla_fincorp: 'CAT A', tata_capital: 'CAT A', yes: 'Gold', axis_finance_ltd: 'A' };
  const prof = (loans) => ({ netSalary: 150000, grossSalary: 170000, ownHouse: true, cibilScore: 780, city: 'Pune', salaryAccountBank: 'ICICI Bank', cards: [], loans,
    credit: { enquiryList: [], dpdAccounts: [] }, company: { name: 'X', category: 'CAT A', categoryConfirmed: true, categoriesByBank: CATS, confirmedByBank: {} } });
  const hl = (o) => ({ id: 'hl', lender: 'SBI', productType: 'HL', outstanding: 3000000, emi: 30000, emisPaid: 24, emisRemaining: 200, isJoint: true, coApplicantIncomeOk: null, hlEmiPaidBy: null, treatment: 'auto', ...o });
  // Same path as the screen: result line + a ticked run (results memo) → row hint.
  const hintAt = (policy, loan) => {
    const profile = prof([loan]);
    const line = evaluateBank(policy, profile).obligations.loans[0];
    const ifTicked = A.jointHlIfTicked(profile.loans, evaluateBank(policy, { ...profile, ...A.tickJointHlPatch(profile.loans) }));
    return { line, hint: A.jointHlTickHint(line, ifTicked && ifTicked.hl) };
  };

  // Counted % with the tick — Applicant pays / Both / Co-applicant pays (Gauri, 7 Dec 2026). Without it: 100 everywhere.
  const TABLE = { hdfc: [50, 50, 50], icici: [50, 50, 0], kotak: [50, 50, 0], indusind: [100, 50, 0], axis: [100, 100, 0], yes: [50, 50, 50],
    bandhan: [50, 50, 0], lt: [100, 100, 0], tata: [50, 50, 50], poonawalla: [100, 50, 50], chola: [100, 100, 0], axis_finance: [100, 50, 0] };
  const PAYERS = ['applicant', 'both', 'co_applicant'];

  test('every bank × payer: unticked = 100% (no reduction), hint quotes the table %, no hint when it is 100', () => {
    let checked = 0;
    for (const k of Object.keys(TABLE)) {
      const policy = require(`./${k}_pl_policy.json`);
      PAYERS.forEach((payer, i) => {
        checked += 1;
        const { line, hint } = hintAt(policy, hl({ hlEmiPaidBy: payer }));
        expect([k, payer, line.obligation.amount]).toEqual([k, payer, 30000]);
        expect(line.obligation.rule).toBe("Joint HL — full EMI until 'Co-applicant income OK' is ticked");
        const pct = TABLE[k][i];
        const ticked = evaluateBank(policy, prof([hl({ hlEmiPaidBy: payer, coApplicantIncomeOk: true })])).obligations.loans[0].obligation.amount;
        expect([k, payer, Math.round(ticked / 300)]).toEqual([k, payer, pct]);
        expect([k, payer, hint]).toEqual([k, payer, pct === 100 ? null : `Tick 'Co-applicant income OK' to count ${pct}%`]);
      });
    }
    expect(checked).toBe(36);   // 12 lenders × 3 payers, none skipped
  });

  test('the example: Poonawalla, co-applicant pays → "Tick \'Co-applicant income OK\' to count 50%"', () => {
    const pfl = require('./poonawalla_pl_policy.json');
    expect(hintAt(pfl, hl({ hlEmiPaidBy: 'co_applicant' })).hint).toBe("Tick 'Co-applicant income OK' to count 50%");
    expect(hintAt(pfl, hl({ hlEmiPaidBy: 'applicant' })).hint).toBeNull();   // 100% at Poonawalla when the applicant pays
  });

  test('ticked or not joint: no hint', () => {
    const tata = require('./tata_pl_policy.json');
    expect(hintAt(tata, hl({ coApplicantIncomeOk: true })).hint).toBeNull();
    expect(hintAt(tata, hl({ isJoint: false })).hint).toBeNull();
    expect(A.jointHlIfTicked([hl({ isJoint: false })], null)).toBeNull();
  });

  test('"Yes — co-applicant pays" ticks Joint + Co-applicant income OK + payer together; the reduction applies', () => {
    const kotak = require('./kotak_pl_policy.json');
    const solo = hl({ isJoint: false });
    const patched = A.hlCoApplicantPaysPatch([solo]).loans[0];
    expect(patched).toMatchObject({ isJoint: true, coApplicantIncomeOk: true, hlEmiPaidBy: 'co_applicant' });
    const ob = evaluateBank(kotak, prof([patched])).obligations.loans[0].obligation;
    expect(ob).toEqual({ amount: 0, rule: 'Joint HL paid by co-applicant — 0% of EMI' });
  });
});

describe('Axis Finance (9 Dec, policy v3): its list is used (TYPE-GRADE codes), unlisted not done, ICS band', () => {
  const A = require('./underwritingAdapters');
  const af = require('./axis_finance_pl_policy.json');
  const chola = require('./chola_pl_policy.json');
  const policies = ['axis_finance', 'axis', 'bandhan', 'chola', 'hdfc', 'icici', 'indusind', 'kotak', 'lt', 'poonawalla', 'tata', 'yes']
    .map((k) => { const p = require(`./${k}_pl_policy.json`); return { bank_id: p.bank_id, policy: p }; });
  const base = { netSalary: 80000, cibilScore: 760, city: 'Pune', credit: {}, loans: [], cards: [] };
  const withCat = (cat, extra = {}) => ({ ...base, ...extra, company: { name: 'ACME', category: null, categoryConfirmed: true, categoriesByBank: { axis_finance_ltd: cat }, confirmedByBank: {} } });
  // Every code in the Axis Finance company list in Supabase (9 Dec 2026), most rows first.
  const LIST_CODES = ['UPC-C', 'UPC-D', 'U', 'UPC-B', 'SCH-B', 'HDC-B', 'UNC-C', 'UNC-B', 'UPC-A', 'UPC-AA', 'LPC-C', 'UNC-A', 'LPC-AA', 'HDC-A',
    'GOV-C', 'KU', 'GOV-D', 'LPC-D', 'LPC-B', 'RIN-A', 'SCH-C', 'SCH-A', 'GOV-B', 'GOV-A', 'HDC-C', 'LPC-A', 'GOV-AA', 'OTH-C', 'GDF-D', 'NAF-B',
    'SCH-D', 'GDF-C', 'REG-A', 'OTH-B', 'LPS-A', 'NAF-A', 'HDC-AA', 'UNC-D', 'OTH-D', 'PQ-U', 'HDC-D', 'UNC-AA', 'OTH-A', 'GDF-A', 'LPS-C', 'RIN-C',
    'SCH-AA', 'RIN-B', 'NAF-C', 'RIN-AA'];
  const groupOf = (code) => Object.values(af.eligibility.groups).find((g) => g.categories.includes(code));

  test('policy v3: every list code is in a group, worked out with no reasons (AA → Super A / Govt, A–C → Flexi Plus, D / U → CAT D / U)', () => {
    expect(af.policy_version).toBe('v3-2026-12-09');
    for (const code of LIST_CODES) {
      expect([code, !!groupOf(code)]).toEqual([code, true]);
      expect([code, evaluateBank(af, withCat(code)).reasons]).toEqual([code, []]);
    }
    expect(groupOf('UPC-AA').label).toBe('Super CAT A & Govt (84 months)');
    expect(groupOf('GOV-C').label).toBe('Super CAT A & Govt (84 months)');
    expect(groupOf('UPC-C').label).toBe('Flexi Plus (72 months)');
    expect(groupOf('GOV-D').label).toBe('Flexi Plus CAT D / U (60 months)');
    expect(groupOf('KU').label).toBe('Flexi Plus CAT D / U (60 months)');
    // KPROP / KPART / KPRO (495 rows) are not mapped yet (to confirm with the banker): groups_only
    // gives a clear reason instead of a policy error.
    expect(af.eligibility.groups_only).toBe(true);
    for (const code of ['KPROP', 'KPART', 'KPRO']) {
      expect(groupOf(code)).toBeUndefined();
      expect(evaluateBank(af, withCat(code)).reasons)
        .toEqual([`Axis Finance category "${code}" isn't covered by the policy yet — check with the Axis Finance banker`]);
    }
  });

  test('company not found in the Axis Finance list: not eligible, unlisted not done', () => {
    expect(evaluateBank(af, withCat(null)).reasons).toEqual(['Company not in Axis Finance category list (unlisted not allowed)']);
  });

  test('list used normally: Axis Finance is counted, not set aside, and is a picker only if its list were empty', () => {
    expect(A.LISTS_NOT_IN_POLICY_CODES).toEqual([]);
    const counted = A.countedListBanks(policies);
    expect(counted).toEqual(expect.arrayContaining(['axis_finance_ltd', 'chola', 'indusind']));
    expect(counted.filter((id) => ['kotak', 'hdfc_bank', 'icici', 'bandhan'].includes(id))).toEqual([]);   // Kotak manual; no groups to pick from
    expect(Object.keys(A.noCompanyListBanks(policies, { axis_finance_ltd: 91292, chola: 0, indusind: 72682 }))).toEqual(['chola']);
    expect(A.noCompanyListBanks(policies, { axis_finance_ltd: null })).toEqual({});
    expect(A.noCompanyListBanks(policies, {})).toEqual({});
  });

  test('picker options fold aliases: AA (Super CAT A), A–D, U, one Government option, no Unlisted without unlisted rules', () => {
    const pol = { company: { unlisted_allowed: false }, eligibility: { groups: {
      S: { categories: ['AA', 'CAT AA', 'SUPER A', 'Super CAT A', 'CAT SUPER A', 'GOVERNMENT', 'Government', 'Central Government', 'State Government', 'PSU', 'GOVT'] },
      F: { categories: ['A', 'CAT A', 'B', 'CAT B', 'C', 'CAT C'] },
      DU: { categories: ['D', 'CAT D', 'U', 'CAT U'] } } } };
    expect(A.categoryPickOptions(pol)).toEqual([
      { value: 'AA', label: 'AA (Super CAT A)' }, { value: 'A', label: 'A' }, { value: 'B', label: 'B' }, { value: 'C', label: 'C' },
      { value: 'D', label: 'D' }, { value: 'U', label: 'U' }, { value: 'GOVERNMENT', label: 'Government (Central / State / PSU)' },
    ]);
    expect(A.needsCategoryPick(A.categoryPickOptions(pol), '')).toBe(true);
    expect(A.needsCategoryPick(A.categoryPickOptions(pol), 'C')).toBe(false);
    expect(A.needsCategoryPick(A.categoryPickOptions(chola), '')).toBe(false);   // Chola: blank = Unlisted
    expect(A.needsCategoryPick(null, '')).toBe(false);
  });

  test('ICS band: default Yellow; Red not done; CAT D / U only Green / Yellow', () => {
    const run = (cat, band) => evaluateBank(af, withCat(cat, A.riskSegmentPatch({}, 'axis_finance_ltd', band, af.risk_segment.values)));
    expect(run('UPC-C', null).reasons).toEqual([]);
    expect(run('UPC-C', 'Red').reasons.join()).toMatch(/ICS band Red: not done/);
    expect(run('UPC-D', 'Amber').reasons.join()).toMatch(/ICS band Amber: not done under Flexi Plus CAT D \/ U \(60 months\)/);
    expect(run('KU', 'Green').reasons).toEqual([]);
  });
});

test('Income used by each bank: net ₹1,98,000 + quarterly ₹64,382', () => {
  const { incomeByBankRows } = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const ids = ['kotak', 'axis', 'yes', 'bandhan', 'lt', 'tata', 'poonawalla', 'chola', 'hdfc', 'icici', 'indusind', 'axis_finance'];
  const draft = { netSalary: 198000, coApplicantNetSalary: 50000, otherIncome: { quarterlyIncentiveNet: 64382 } };
  const entries = ids.map((id) => {
    const p = require(`./${id}_pl_policy.json`);
    const co = p.co_applicant_income ? 50000 : 0;
    const result = evaluateBank(p, { ...draft, grossSalary: 230000, cibilScore: 787, ownHouse: true, city: 'Pune', loans: [], cards: [], credit: {}, company: { category: 'CAT A' } });
    return { bankId: id, label: id, salaryBase: 198000 + co, coApplicantAdded: co, result };
  });
  const rows = Object.fromEntries(incomeByBankRows(entries, draft, fmtINR).map((r) => [r.bankId, r]));
  const oi = (id) => rows[id].added - entries.find((e) => e.bankId === id).coApplicantAdded;
  expect(oi('kotak')).toBe(15022);
  expect(rows.kotak.items[0]).toBe('Quarterly ₹21,461 × 70%');
  ['axis', 'yes', 'bandhan', 'lt', 'tata', 'poonawalla', 'chola'].forEach((id) => expect(oi(id)).toBe(10730));
  expect(rows.chola.items[0]).toBe('Quarterly ₹21,461 × 50%');
  ['hdfc', 'icici', 'indusind', 'axis_finance'].forEach((id) => {
    expect(oi(id)).toBe(0);
    expect(rows[id].notCounted).toContain('Quarterly — not counted');
  });
  // Co-applicant salary sits in "counted other income" where the bank adds it, else "not counted".
  ids.forEach((id) => {
    const r = rows[id];
    expect(r.net).toBe(198000);
    expect(r.used).toBe(r.net + r.added);
    if (entries.find((e) => e.bankId === id).coApplicantAdded) expect(r.items).toContain('Co-applicant ₹50,000 × 100%');
    else expect(r.notCounted).toContain('Co-applicant — not counted');
  });
});

test('Income used by each bank: rent entered but not verified', () => {
  const { incomeByBankRows } = require('./underwritingAdapters');
  const { fmtINR } = require('./underwritingEngine');
  const run = (id, rentVerified) => {
    const p = require(`./${id}_pl_policy.json`);
    const draft = { netSalary: 198000, otherIncome: { rentMonthly: 30000, rentVerified } };
    const result = evaluateBank(p, { ...draft, grossSalary: 230000, cibilScore: 787, ownHouse: true, city: 'Pune', loans: [], cards: [], credit: {}, company: { category: 'CAT A' } });
    return incomeByBankRows([{ bankId: id, label: id, salaryBase: 198000, result }], draft, fmtINR)[0];
  };
  // Kotak counts verified rent: unticked = "(not verified)", ticked = counted.
  expect(run('kotak', false).notCounted).toEqual(['Rent — not counted (not verified)']);
  expect(run('kotak', false).added).toBe(0);
  expect(run('kotak', true).notCounted).toEqual([]);
  expect(run('kotak', true).added).toBeGreaterThan(0);
  // HDFC has no rental rule: verifying would not help, so no "(not verified)".
  expect(run('hdfc', false).notCounted).toEqual(['Rent — not counted']);
  expect(run('hdfc', true).notCounted).toEqual(['Rent — not counted']);
});
