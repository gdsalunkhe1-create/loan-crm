// Axis Finance (12th lender, policy v3-2026-12-09), through the screen: its company list is used
// like every other bank's — the search finds the category (TYPE-GRADE code, e.g. UPC-C) and the card
// is worked out; a company not in the list is not eligible (unlisted not done), with no picker on
// the card. ICS band select shows "(default Yellow — Axis Finance system decides)" until picked.
import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import UnderwritingDesk from '../UnderwritingDesk';

const axisFin = require('../../utils/axis_finance_pl_policy.json');

const LEAD = { id: 'lead-1', full_name: 'Test Customer', mobile: '9000000000', company_name: 'ACME PVT LTD', city: 'Pune' };
const CIBIL_ROW = { lead_id: 'lead-1', cibil_score: 770, report_date: '2026-12-09', accounts: [] };
const acmeRow = (category) => ({ bank: 'axis_finance_ltd', company_name: 'ACME PVT LTD', category, match_type: 'exact', cin: null, incorporation_year: 2012 });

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
    supabase: { from: (t) => builder(t), rpc: (name) => Promise.resolve(results[`rpc:${name}`] || { data: [], error: null }) },
    supabaseAdmin: { from: (t) => builder(t) },
  };
});

const setResults = (r) => Object.assign(require('../../supabase').__results, r);

beforeEach(() => {
  jest.useFakeTimers();
  setResults({
    underwriting_policies: { data: [{ bank_id: 'axis_finance_ltd', version: axisFin.policy_version, policy: axisFin }], error: null },
    company_categories: { data: null, error: null, count: 91292 },   // Axis Finance list uploaded
    company_category_banks: { data: [], error: null },
    leads: { data: [LEAD], error: null },
    customer_cibil_data: { data: CIBIL_ROW, error: null },
    customer_bank_statement_data: { data: null, error: null },
    'rpc:search_company_category': { data: [acmeRow('UPC-C')], error: null },
  });
});
afterEach(() => { jest.useRealTimers(); });

const typeInto = (el, value) => fireEvent.change(el, { target: { value } });
const afCard = () => document.getElementById('uw-bank-axis_finance_ltd');
const bandSelect = () => Array.from(afCard().querySelectorAll('select')).find((s) => Array.from(s.options).some((o) => o.value === 'Amber'));

async function openCase() {
  render(<UnderwritingDesk userId="u1" orgId="o1" />);
  typeInto(screen.getByPlaceholderText('Search customer name…'), 'Test');
  await act(async () => { jest.advanceTimersByTime(400); });
  fireEvent.click(await screen.findByText('Test Customer'));
  await screen.findByText('Net monthly salary (₹)');
  typeInto(screen.getByPlaceholderText('From payslip'), '80000');
  await waitFor(() => expect(afCard()).not.toBeNull());
}

test('company found in the Axis Finance list (UPC-C): the card is worked out, no category picker', async () => {
  await openCase();
  await waitFor(() => expect(afCard().textContent).not.toMatch(/Needs input/));
  const text = afCard().textContent;
  expect(text).not.toMatch(/list not uploaded|Pick the Axis Finance category|not in Axis Finance category list|policy error/);
  expect(document.getElementById('uw-cat-axis_finance_ltd')).toBeNull();
  expect(screen.getByDisplayValue('UPC-C')).toBeInTheDocument();   // category from the list, in the company panel
});

test('company not in the Axis Finance list: not eligible (unlisted not done), still no picker on the card', async () => {
  setResults({ 'rpc:search_company_category': { data: [], error: null } });
  await openCase();
  await waitFor(() => expect(afCard().textContent).toMatch(/Company not in Axis Finance category list \(unlisted not allowed\)/));
  expect(afCard().textContent).not.toMatch(/list not uploaded/);
  expect(document.getElementById('uw-cat-axis_finance_ltd')).toBeNull();
});

test('KPROP company (code not mapped in the policy yet): clear reason on the card, no policy error', async () => {
  setResults({ 'rpc:search_company_category': { data: [acmeRow('KPROP')], error: null } });
  await openCase();
  await waitFor(() => expect(afCard().textContent)
    .toMatch(/Axis Finance category "KPROP" isn't covered by the policy yet — check with the Axis Finance banker/));
  expect(afCard().textContent).not.toMatch(/policy error|Couldn.t evaluate/);
});

test('ICS band: "(default Yellow — Axis Finance system decides)" until the agent picks; Red / CAT D Amber not done', async () => {
  await openCase();
  expect(bandSelect().value).toBe('Yellow');
  expect(afCard().textContent).toMatch(/ICS band:.*\(default Yellow — Axis Finance system decides\)/);
  fireEvent.change(bandSelect(), { target: { value: 'Red' } });
  await waitFor(() => expect(afCard().textContent).toMatch(/ICS band Red: not done/));
  expect(afCard().textContent).not.toMatch(/default Yellow/);
});

test('UPC-D company with ICS band Amber: not done under Flexi Plus CAT D / U', async () => {
  setResults({ 'rpc:search_company_category': { data: [acmeRow('UPC-D')], error: null } });
  await openCase();
  await waitFor(() => expect(screen.getByDisplayValue('UPC-D')).toBeInTheDocument());
  fireEvent.change(bandSelect(), { target: { value: 'Amber' } });
  await waitFor(() => expect(afCard().textContent).toMatch(/ICS band Amber: not done under Flexi Plus CAT D \/ U \(60 months\)/));
});
