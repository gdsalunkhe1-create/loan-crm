// Screen-level reproduction (7 Dec 2026): typing gross salary in the Income panel must reach
// evaluateBank as profile.grossSalary. Real case: net ₹59,000, gross ₹63,000, cards ₹22,824 /
// ₹2,501 / ₹1,78,755 (SBI marked BT). Chola checks cards against 3 × GROSS (₹1,89,000), so it
// takes SBI in BT and counts the two Axis cards ₹0 — not "3 × net salary = ₹1,77,000".
import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import UnderwritingDesk from '../UnderwritingDesk';

const chola = require('../../utils/chola_pl_policy.json');

const LEAD = { id: 'lead-1', full_name: 'Test Customer', mobile: '9000000000', company_name: 'ACME PVT LTD', city: 'Pune' };
const card = (bankName, outstanding, limit) => ({ loanType: 'Credit Card', bankName, outstanding, loanAmount: limit, openDate: '01/01/2022', status: 'Active', ownership: 'Individual' });
const CIBIL_ROW = { lead_id: 'lead-1', cibil_score: 770, report_date: '2026-12-07',
  accounts: [card('AXIS BANK', 22824, 100000), card('AXIS BANK', 2501, 50000), card('SBI CARD', 178755, 300000)] };

// Chainable stand-in for the supabase query builder: every call returns the builder,
// awaiting it (or .maybeSingle()) resolves to the table's canned result.
jest.mock('../../supabase', () => {
  const results = {};
  const builder = (table) => {
    const res = () => results[table] || { data: null, error: null, count: 0 };
    const b = {};
    ['select', 'eq', 'ilike', 'limit', 'order', 'in', 'neq', 'upsert', 'insert'].forEach((m) => { b[m] = () => b; });
    b.maybeSingle = () => Promise.resolve(res());
    b.single = () => Promise.resolve(res());
    b.then = (ok, bad) => Promise.resolve(res()).then(ok, bad);
    return b;
  };
  return {
    __results: results,
    supabase: { from: (t) => builder(t), rpc: () => Promise.resolve({ data: [], error: null }) },
    supabaseAdmin: { from: (t) => builder(t) },
  };
});

const setResults = (r) => Object.assign(require('../../supabase').__results, r);

beforeEach(() => {
  jest.useFakeTimers();
  setResults({
    underwriting_policies: { data: [{ bank_id: 'chola', version: chola.policy_version, policy: chola }], error: null },
    company_categories: { data: null, error: null, count: 0 },          // Chola list not uploaded → category picker
    company_category_banks: { data: [], error: null },
    leads: { data: [LEAD], error: null },
    customer_cibil_data: { data: CIBIL_ROW, error: null },
    customer_bank_statement_data: { data: null, error: null },
  });
});
afterEach(() => { jest.useRealTimers(); });

const typeInto = (el, value) => fireEvent.change(el, { target: { value } });
const cholaCard = () => document.getElementById('uw-bank-chola');

async function openCase() {
  render(<UnderwritingDesk userId="u1" orgId="o1" />);
  typeInto(screen.getByPlaceholderText('Search customer name…'), 'Test');
  await act(async () => { jest.advanceTimersByTime(400); });
  fireEvent.click(await screen.findByText('Test Customer'));
  await screen.findByText('Net monthly salary (₹)');
  typeInto(screen.getByPlaceholderText('From payslip'), '59000');
  await waitFor(() => expect(document.getElementById('uw-cat-chola')).not.toBeNull());
  fireEvent.change(document.getElementById('uw-cat-chola'), { target: { value: 'CAT A' } });
  fireEvent.change(document.getElementById('uw-own-house'), { target: { value: 'yes' } });
  // SBI card → Treatment "BT" (the card row whose issuer input says SBI CARD).
  const sbiRow = screen.getByDisplayValue('SBI CARD').closest('tr');
  fireEvent.change(within(sbiRow).getByDisplayValue('Auto (bank decides)'), { target: { value: 'bt' } });
}

test('without gross: Chola uses net, warns "Gross salary not entered" and refuses SBI against 3 × net', async () => {
  await openCase();
  const text = cholaCard().textContent;
  expect(text).toMatch(/Gross salary not entered — Chola checks cards against gross salary/);
  expect(text).toMatch(/SBI CARD: marked BT but ₹1,78,755 is above Chola's card BT limit \(3 × net salary = ₹1,77,000\)/);
});

test('gross typed by hand reaches the engine: Chola takes SBI in BT, Axis cards count ₹0', async () => {
  await openCase();
  const gross = document.getElementById('uw-gross-salary');
  typeInto(gross, '63000');
  expect(gross.value).toBe('63,000');   // shown with Indian grouping once typed
  await waitFor(() => expect(cholaCard().textContent).not.toMatch(/Gross salary not entered/));
  const text = cholaCard().textContent;
  expect(text).not.toMatch(/3 × net salary/);
  expect(text).not.toMatch(/marked BT but/);
  // BT plan chip for the SBI card.
  expect(text).toMatch(/SBI CARD · ₹1,78,755 \(card\)/);
  // Obligations panel (Counted for = Chola): both Axis card rows show 0, "Not counted".
  const axisRows = screen.getAllByDisplayValue('AXIS BANK').map((el) => el.closest('tr'));
  expect(axisRows).toHaveLength(2);
  for (const row of axisRows) {
    const cells = row.querySelectorAll('td');
    const counted = cells[cells.length - 2].textContent;
    expect(counted).toMatch(/^0Not counted — total below salary$/);
  }
});

// The live bug: the box was type="number", so "63,000" showed in the box but reached React as ''
// (grossSalary null → Chola fell back to 3 × net = ₹1,77,000). Typed with a comma or ₹ it must still count.
test.each(['63,000', '₹ 63,000'])('gross typed as %s reaches the engine too', async (typed) => {
  await openCase();
  typeInto(document.getElementById('uw-gross-salary'), typed);
  await waitFor(() => expect(cholaCard().textContent).not.toMatch(/Gross salary not entered/));
  expect(cholaCard().textContent).not.toMatch(/3 × net salary/);
  expect(cholaCard().textContent).toMatch(/SBI CARD · ₹1,78,755 \(card\)/);
});

test('net salary typed with a comma counts as well', async () => {
  await openCase();
  typeInto(screen.getByPlaceholderText('From payslip'), '59,000');
  typeInto(document.getElementById('uw-gross-salary'), '63,000');
  await waitFor(() => expect(cholaCard().textContent).toMatch(/SBI CARD · ₹1,78,755 \(card\)/));
  expect(screen.getByPlaceholderText('From payslip').value).toBe('59,000');
});

// Joint home loan (7 Dec): unticked → full EMI at every bank, amber hint with the selected bank's %;
// ticking "Co-applicant income OK" removes the hint and applies the bank's reduction.
test('joint HL row: amber "Tick … to count" hint from the selected bank, gone once ticked', async () => {
  setResults({
    underwriting_policies: { data: [{ bank_id: 'tata_capital', version: 't', policy: require('../../utils/tata_pl_policy.json') }], error: null },
    company_categories: { data: null, error: null, count: 58590 },   // Tata list uploaded (a 0 here = no list → category picker)
    customer_cibil_data: { data: { ...CIBIL_ROW, accounts: [{ loanType: 'Housing Loan', bankName: 'SBI', outstanding: 3000000, loanAmount: 3500000, emi: 30000,
      openDate: '01/01/2022', status: 'Active', ownership: 'Joint' }] }, error: null },
  });
  render(<UnderwritingDesk userId="u1" orgId="o1" />);
  typeInto(screen.getByPlaceholderText('Search customer name…'), 'Test');
  await act(async () => { jest.advanceTimersByTime(400); });
  fireEvent.click(await screen.findByText('Test Customer'));
  await screen.findByText('Net monthly salary (₹)');
  typeInto(screen.getByPlaceholderText('From payslip'), '150000');
  const hint = "Tick 'Co-applicant income OK' to count 50%";
  expect(await screen.findByText(hint)).toBeInTheDocument();
  const row = screen.getByDisplayValue('SBI').closest('tr');
  expect(within(row).getByText("Joint HL — full EMI until 'Co-applicant income OK' is ticked")).toBeInTheDocument();
  fireEvent.click(within(row).getByLabelText('Co-applicant income OK'));
  await waitFor(() => expect(screen.queryByText(hint)).toBeNull());
  expect(within(row).getByText('Joint HL — 50% of EMI (whoever pays)')).toBeInTheDocument();
});

test('"Co-applicant income OK" box has the tooltip', async () => {
  setResults({
    underwriting_policies: { data: [{ bank_id: 'tata_capital', version: 't', policy: require('../../utils/tata_pl_policy.json') }], error: null },
    customer_cibil_data: { data: { ...CIBIL_ROW, accounts: [{ loanType: 'Housing Loan', bankName: 'SBI', outstanding: 3000000, loanAmount: 3500000, emi: 30000,
      openDate: '01/01/2022', status: 'Active', ownership: 'Joint' }] }, error: null },
  });
  render(<UnderwritingDesk userId="u1" orgId="o1" />);
  typeInto(screen.getByPlaceholderText('Search customer name…'), 'Test');
  await act(async () => { jest.advanceTimersByTime(400); });
  fireEvent.click(await screen.findByText('Test Customer'));
  const box = await screen.findByLabelText('Co-applicant income OK');
  expect(box.closest('label')).toHaveAttribute('title', 'Spouse / co-applicant with good income and obligations within FOIR');
});
