// bsaUnderwriting.js - underwriting intelligence layer for the Bank
// Statement Analyzer (2026-12 enhancement).
//
// Pure functions only: no DICT, no PDF parsing. bankBehaviour.js tags every
// transaction ONCE (tagTransaction) and passes the tags in here, so this
// module never re-runs its own keyword matching and can't drift out of sync
// with the rest of the analyzer.
//
// Ground rules (from the enhancement spec, enforced throughout):
//  - Never fabricate a transaction or amount: every finding carries the
//    actual supporting rows (txn_id, date, narration, debit, credit).
//  - A similar amount on its own is NEVER a finding. Every pattern needs
//    supporting evidence (repetition, a related counterparty, a wallet/
//    aggregator/card leg, an onward transfer) and its confidence is derived
//    from an explicit indicator list that is printed with the finding.
//  - HIGH needs >=2 STRONG indicators AND a repeated sequence. Transaction
//    count or value never raises confidence by itself.
//  - LOW = informational. LOW findings never become risk flags.
//  - Observation (what the statement shows) is kept separate from
//    inference (what it might mean) and from the verification needed.

const DAY = 86400000;
const round2 = n => Math.round((Number(n) || 0) * 100) / 100;
const fmt = n => 'Rs.' + round2(n).toLocaleString('en-IN');
const monthKey = d => (d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` : '');
const monthLabel = d => (d ? d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }).replace(' ', '-') : '');
const sum = (arr, f) => arr.reduce((s, x) => s + (f ? f(x) : x), 0);

export const DEFAULT_FUND_FLOW_CONFIG = {
  amountTolerancePct: 0.03, // "similar amount" = within 3% ...
  amountToleranceAbs: 200, //  ... or Rs.200, whichever is larger
  feeBandMin: 0.9, // outgoing/incoming ratio still treated as "same money after fees"
  minAmount: 2000, // sequence matching ignores smaller transactions
  windows: [0, 1, 2, 3, 7, 15], // reporting windows (days)
  pairMaxDays: 3, // pass-through / round-trip window
  payoutWindowDays: 3, // wallet load -> bank credit window
  ccCycleWindowDays: 20, // payout/settlement credit -> card bill window
  aggregationWindowDays: 3, // N credits -> 1 debit window
  onwardWindowDays: 2, // credit -> onward transfer window
  onwardTransferRatio: 0.85,
  repeatMinOccurrences: 3,
  largeWalletDebit: 10000,
  roundUnit: 1000,
  maxFindings: 80,
};

export const PATTERN_TYPES = [
  'WALLET_LOADING_SUSPECTED', 'WALLET_PAYOUT_SUSPECTED', 'CARD_CASHOUT_SUSPECTED', 'MERCHANT_SETTLEMENT_PATTERN',
  'REPEATED_MERCHANT_CREDITS', 'MATCHED_ROUND_TRIP', 'REPEATED_SAME_PARTY_CREDITS', 'REPEATED_SAME_PARTY_DEBITS',
  'AGGREGATED_CREDIT_PATTERN', 'SELF_TRANSFER_PATTERN', 'TRADING_FUND_ROTATION', 'UNUSUAL_FUND_MOVEMENT',
];

const VERIFY = {
  CARD: 'The card leg is not visible in a bank statement. Verify with the customer\'s credit card statement and wallet/payment-app transaction history for the same dates.',
  WALLET: 'Verify with the wallet statement (load source - bank or card - and withdrawals) for the same dates.',
  MERCHANT: 'Verify with merchant settlement reports / MDR invoices and the customer\'s credit card statement; confirm the business is genuine (GST, invoices).',
  PARTY: 'Verify the relationship with the counterparty and the purpose of the transfers (agreement, counterparty statement).',
  SELF: 'Verify with statements of the customer\'s other own accounts.',
  TRADING: 'Verify with the broker ledger / contract notes. Trading profit or loss cannot be determined from a bank statement.',
};

// ── small helpers ─────────────────────────────────────────────────────────
const byTime = (a, b) => (a.d && b.d ? a.d - b.d : 0) || (a.txn_id - b.txn_id);
const isAfter = (a, b) => !!(a.d && b.d) && (b.d - a.d > 0 || (b.d - a.d === 0 && b.txn_id > a.txn_id));
const daysGap = (a, b) => (a.d && b.d ? Math.round(Math.abs(b.d - a.d) / DAY) : 999);
const similar = (a, b, cfg) => Math.abs(a - b) <= Math.max(cfg.amountToleranceAbs, cfg.amountTolerancePct * Math.max(a, b));
const inFeeBand = (outAmt, inAmt, cfg) => inAmt > 0 && outAmt / inAmt >= cfg.feeBandMin && (outAmt <= inAmt || similar(outAmt, inAmt, cfg));
const isRound = (x, unit) => x >= 5000 && Math.abs(x / unit - Math.round(x / unit)) < 1e-9;
const monthsSpanned = txns => new Set(txns.map(t => monthKey(t.d)).filter(Boolean)).size;
const distinctDates = txns => new Set(txns.map(t => t.date)).size;
// Merchant-discount fingerprint: credit = round gross minus a typical
// MDR+GST (1%-3% x 1.18). Supporting evidence only - coincidence rate is
// low (gross must land within Rs.5 of a Rs.5,000 multiple) but not zero.
const MDR_RATES = [0.01, 0.015, 0.018, 0.02, 0.025, 0.03].map(r => round2(r * 1.18 * 10000) / 10000);
function feeAdjustedGross(credit) {
  for (const r of MDR_RATES) {
    const gross = credit / (1 - r);
    const nearest = Math.round(gross / 5000) * 5000;
    if (nearest >= 10000 && Math.abs(gross - nearest) <= 5) return { gross: nearest, fee_pct: round2(r * 100) };
  }
  return null;
}

function evidenceRow(t, role) {
  return {
    txn_id: t.txn_id, date: t.date, description: t.description, debit: t.debit || 0, credit: t.credit || 0,
    amount: t.amount, direction: t.dir === 'CR' ? 'CREDIT' : 'DEBIT', balance: t.balance, role: role || '',
  };
}

function scoreConfidence(indicators, { repeated, cap } = {}) {
  const strong = indicators.filter(i => i.strength === 'STRONG').length;
  const support = indicators.filter(i => i.strength === 'SUPPORTING').length;
  const mitig = indicators.filter(i => i.strength === 'MITIGATING').length;
  let level = 'LOW';
  if (strong >= 2 && repeated) level = 'HIGH';
  else if (strong >= 1 && (repeated || support >= 1)) level = 'MEDIUM';
  else if (strong >= 2) level = 'MEDIUM';
  if (mitig >= 1 && level === 'HIGH') level = 'MEDIUM';
  else if (mitig >= 2 && level === 'MEDIUM') level = 'LOW';
  if (cap === 'LOW') level = 'LOW';
  if (cap === 'MEDIUM' && level === 'HIGH') level = 'MEDIUM';
  const why = `${strong} strong, ${support} supporting${mitig ? `, ${mitig} mitigating` : ''} indicator(s); sequence ${repeated ? 'repeated' : 'not repeated'}`;
  const rule = level === 'HIGH' ? 'HIGH requires >=2 strong indicators and a repeated sequence - met.'
    : level === 'MEDIUM' ? 'MEDIUM: a relevant sequence/amount correlation exists but needs verification.'
      : 'LOW / INFORMATIONAL: pattern exists but is consistent with normal banking behaviour; not a risk flag on its own.';
  return { confidence: level, explanation: `${why}. ${rule}${cap ? ` (capped at ${cap}: ${cap === 'LOW' ? 'single occurrence or insufficient corroboration' : 'mitigating context'})` : ''}` };
}

function makeFinding(type, legs, { counterparty, indicators, repeated, cap, observation, inference, verification, roles }) {
  const sorted = [...legs].sort(byTime);
  const uniq = [];
  const seen = new Set();
  sorted.forEach(t => { if (!seen.has(t.txn_id)) { seen.add(t.txn_id); uniq.push(t); } });
  const { confidence, explanation } = scoreConfidence(indicators, { repeated, cap });
  return {
    finding_id: '',
    pattern_type: type,
    date: uniq[0] ? uniq[0].date : '',
    counterparty: counterparty || '',
    debit_total: round2(sum(uniq.filter(t => t.dir === 'DR'), t => t.amount)),
    credit_total: round2(sum(uniq.filter(t => t.dir === 'CR'), t => t.amount)),
    gap_days: uniq.length > 1 ? daysGap(uniq[0], uniq[uniq.length - 1]) : 0,
    confidence,
    observation,
    inference,
    verification,
    explanation,
    indicators,
    occurrences: uniq.length,
    months: monthsSpanned(uniq),
    transactions: uniq.map(t => evidenceRow(t, roles ? roles.get(t.txn_id) : '')),
    // Back-compat with the pre-2026-12 cashout_patterns shape (notes).
    notes: `${observation} ${inference}`.trim(),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Manual reclassification → tag adjustments. A forced category wins over
// every automatic signal for that one transaction.
// ─────────────────────────────────────────────────────────────────────────
const NEUTRAL_MANUAL = new Set(['SALARY', 'OTHER_INCOME', 'BUSINESS_RECEIPT', 'LOAN_EMI', 'LOAN_DISBURSAL', 'BANK_CHARGES', 'REFUND', 'IGNORE', 'INVESTMENT']);
export function applyManualToTag(tag) {
  const m = tag.manual_category;
  if (!m) return tag;
  const t = { ...tag, wallet: null, wallet_strength: null, aggregator: null, payout_platform: null, is_cc_bill: false, card_cash_service: false, trading_sub: null, broker: null, is_self: false };
  if (NEUTRAL_MANUAL.has(m)) t.neutral_manual = true;
  if (m === 'BUSINESS_RECEIPT') t.genuine_business = true;
  if (m === 'CC_BILL_PAYMENT') { t.is_cc_bill = t.dir === 'DR'; t.counterparty_type = 'CARD_ISSUER'; }
  if (m === 'WALLET_LOAD' || m === 'WALLET_PAYOUT') { t.wallet = 'MANUAL: WALLET'; t.wallet_strength = 'STRONG'; t.counterparty_type = 'WALLET'; }
  if (m === 'MERCHANT_SETTLEMENT') { t.aggregator = 'MANUAL: MERCHANT'; t.counterparty_type = 'AGGREGATOR'; }
  if (m === 'SELF_TRANSFER') { t.is_self = true; t.counterparty_type = 'SELF'; }
  if (m === 'PERSONAL_TRANSFER') t.counterparty_type = 'INDIVIDUAL';
  if (m === 'TRADING') { t.broker = 'MANUAL: BROKER'; t.trading_sub = t.dir === 'DR' ? 'TRADING_DEPOSIT' : 'TRADING_WITHDRAWAL'; t.counterparty_type = 'BROKER'; }
  if (m === 'CASH') { t.is_atm = t.dir === 'DR'; t.is_cash_deposit = t.dir === 'CR'; t.counterparty_type = 'CASH'; }
  return t;
}

// ─────────────────────────────────────────────────────────────────────────
// FUND-FLOW ENGINE (Parts 2 + 7)
// ─────────────────────────────────────────────────────────────────────────
// ctx: { salaryIds:Set, emiIds:Set, bounceIds:Set, isSalaried:bool,
//        gstPresent:bool, config }
export function analyzeFundFlows(taggedIn, ctx = {}) {
  const cfg = { ...DEFAULT_FUND_FLOW_CONFIG, ...(ctx.config || {}) };
  const salaryIds = ctx.salaryIds || new Set();
  const emiIds = ctx.emiIds || new Set();
  const bounceIds = ctx.bounceIds || new Set();
  const tagged = taggedIn.map(applyManualToTag).filter(t => t.d && t.amount > 0).sort(byTime);
  const findings = [];
  const claimed = new Map(); // txn_id -> pattern that used it as primary evidence

  // Neutral = never a leg in a rotation/pass-through/aggregation pattern.
  const isNeutral = t => t.neutral_manual || salaryIds.has(t.txn_id) || emiIds.has(t.txn_id) || bounceIds.has(t.txn_id) ||
    t.is_refund || t.is_bank_internal || t.is_insurance || t.is_gst || t.counterparty_type === 'LENDER';
  const claim = (legs, type) => legs.forEach(t => { if (!claimed.has(t.txn_id)) claimed.set(t.txn_id, type); });
  const credits = tagged.filter(t => t.dir === 'CR');
  const debits = tagged.filter(t => t.dir === 'DR');

  // Onward transfer: debits after credit c within onwardWindowDays whose
  // (single or up-to-3 consecutive) total is >= onwardTransferRatio of c,
  // going to a personal/wallet/card/cash destination.
  const ONWARD_TYPES = new Set(['INDIVIDUAL', 'WALLET', 'CARD_ISSUER', 'CASH', 'SELF', 'UNKNOWN']);
  function findOnward(c, { types = ONWARD_TYPES } = {}) {
    const cand = debits.filter(d => isAfter(c, d) && daysGap(c, d) <= cfg.onwardWindowDays && !isNeutral(d) && (types.has(d.counterparty_type) || d.is_cc_bill || d.is_atm));
    for (const d of cand) if (d.amount >= c.amount * cfg.onwardTransferRatio && d.amount <= c.amount * 1.05) return [d];
    for (let i = 0; i < cand.length; i++) {
      let s = 0; const grp = [];
      for (let j = i; j < Math.min(cand.length, i + 3); j++) {
        s += cand[j].amount; grp.push(cand[j]);
        if (grp.length >= 2 && s >= c.amount * cfg.onwardTransferRatio && s <= c.amount * 1.05) return [...grp];
      }
    }
    return null;
  }
  const destLabel = d => (d.is_atm ? 'cash withdrawal' : d.is_cc_bill ? 'credit-card bill payment' : d.counterparty_type === 'WALLET' ? 'wallet' : d.counterparty_type === 'SELF' ? 'own account' : d.counterparty_type === 'INDIVIDUAL' ? 'individual' : 'other party');

  const ccBills = debits.filter(t => t.is_cc_bill);
  // ── Card cash-out cycles (payout/settlement credit -> card bill / cash) ─
  // Computed first; a cycle whose source credit is already evidence in a
  // wallet finding is reported INSIDE that finding (one finding per money
  // trail), the rest become CARD_CASHOUT_SUSPECTED findings below.
  const cycleSources = credits.filter(t => !isNeutral(t) && t.amount >= cfg.minAmount && !t.genuine_business && ((t.wallet && t.wallet_strength === 'STRONG') || t.payout_platform || t.aggregator || t.card_cash_service));
  const usedBill = new Set();
  const cycles = [];
  const consumedCycles = new Set();
  cycleSources.forEach(S => {
    const bill = ccBills.find(B => !usedBill.has(B.txn_id) && isAfter(S, B) && daysGap(S, B) <= cfg.ccCycleWindowDays && B.amount / S.amount >= 0.8 && B.amount / S.amount <= 1.1);
    if (bill) { usedBill.add(bill.txn_id); cycles.push({ src: S, out: bill, kind: 'CC_BILL' }); return; }
    const cash = debits.find(D => D.is_atm && isAfter(S, D) && daysGap(S, D) <= 2 && D.amount >= S.amount * cfg.onwardTransferRatio && D.amount <= S.amount * 1.02);
    if (cash) cycles.push({ src: S, out: cash, kind: 'CASH' });
  });
  // ── A. Wallet loading / payouts ──────────────────────────────────────
  const walletLoads = debits.filter(t => t.wallet && t.wallet_strength === 'STRONG' && !t.is_cc_bill && !isNeutral(t) && t.amount >= cfg.minAmount / 2);
  const walletPayouts = credits.filter(t => (t.wallet && t.wallet_strength === 'STRONG') || t.payout_platform).filter(t => !isNeutral(t));

  // Link each wallet load to the bank credit(s) that follow it (A4-A8).
  const loadLinks = []; // { loads:[], credits:[], kind }
  const usedCreditForLoad = new Set();
  walletLoads.forEach(L => {
    const after = credits.filter(c => isAfter(L, c) && daysGap(L, c) <= cfg.payoutWindowDays && !isNeutral(c) && !usedCreditForLoad.has(c.txn_id));
    const single = after.find(c => c.amount / L.amount >= 0.7 && c.amount / L.amount <= 1.02);
    if (single) { usedCreditForLoad.add(single.txn_id); loadLinks.push({ loads: [L], credits: [single], kind: 'ONE_TO_ONE' }); return; }
    // A7: one wallet payment followed by multiple bank credits
    for (let i = 0; i < after.length; i++) {
      let s = 0; const grp = [];
      for (let j = i; j < Math.min(after.length, i + 5); j++) {
        s += after[j].amount; grp.push(after[j]);
        if (grp.length >= 2 && s / L.amount >= 0.85 && s / L.amount <= 1.02) { grp.forEach(g => usedCreditForLoad.add(g.txn_id)); loadLinks.push({ loads: [L], credits: [...grp], kind: 'ONE_TO_MANY' }); return; }
      }
    }
  });
  // A6: multiple wallet payments followed by ONE consolidated bank credit
  const linkedLoadIds = new Set(loadLinks.flatMap(l => l.loads.map(x => x.txn_id)));
  credits.filter(c => !isNeutral(c) && !usedCreditForLoad.has(c.txn_id) && c.amount >= cfg.minAmount).forEach(c => {
    const before = walletLoads.filter(L => !linkedLoadIds.has(L.txn_id) && isAfter(L, c) && daysGap(L, c) <= cfg.payoutWindowDays);
    if (before.length < 2) return;
    const s = sum(before, x => x.amount);
    if (c.amount / s >= 0.85 && c.amount / s <= 1.02) { before.forEach(L => linkedLoadIds.add(L.txn_id)); usedCreditForLoad.add(c.txn_id); loadLinks.push({ loads: before, credits: [c], kind: 'MANY_TO_ONE' }); }
  });

  const walletNames = [...new Set(walletLoads.map(t => t.wallet))];
  walletNames.forEach(name => {
    const loads = walletLoads.filter(t => t.wallet === name);
    const links = loadLinks.filter(l => l.loads.some(x => x.wallet === name));
    const repeated = loads.length >= cfg.repeatMinOccurrences;
    const large = loads.filter(t => t.amount >= cfg.largeWalletDebit);
    if (!repeated && !large.length && !links.length) return; // a lone small top-up is normal
    const indicators = [];
    if (repeated) indicators.push({ text: `${loads.length} payments to ${name} in the statement period (A1)`, strength: 'SUPPORTING' });
    if (large.length) indicators.push({ text: `${large.length} payment(s) of ${fmt(cfg.largeWalletDebit)} or more (largest ${fmt(Math.max(...large.map(t => t.amount)))}) (A2)`, strength: 'SUPPORTING' });
    const roundShare = loads.filter(t => isRound(t.amount, cfg.roundUnit)).length / loads.length;
    if (loads.length >= 2 && roundShare >= 0.5) indicators.push({ text: `${Math.round(roundShare * 100)}% of loads are round amounts`, strength: 'SUPPORTING' });
    const burst = loads.some(t => loads.filter(x => x.d >= t.d && daysGap(t, x) <= 2).length >= 3);
    if (burst) indicators.push({ text: '3+ wallet payments within 2 days (high-frequency burst, A9)', strength: 'SUPPORTING' });
    if (links.length) {
      const fromWallet = links.filter(l => l.credits.some(c => c.wallet || c.payout_platform)).length;
      indicators.push({ text: `${links.length} wallet payment(s) followed within ${cfg.payoutWindowDays} day(s) by bank credit(s) of ~equal value (${[...new Set(links.map(l => l.kind))].join(', ')}) (A4-A7)`, strength: 'STRONG' });
      if (fromWallet) indicators.push({ text: `${fromWallet} of those credits came back FROM a wallet/payout platform (wallet-to-bank, A8)`, strength: 'STRONG' });
      const shrink = links.filter(l => { const r = sum(l.credits, c => c.amount) / sum(l.loads, x => x.amount); return r >= 0.9 && r < 0.995; }).length;
      if (shrink) indicators.push({ text: `${shrink} return leg(s) at 90-99.5% of the load (consistent with a fee deduction)`, strength: 'SUPPORTING' });
    }
    const loadMonths = monthsSpanned(loads);
    if (loadMonths >= 2 && loads.length >= 4) indicators.push({ text: `Wallet payments recur across ${loadMonths} months (A10)`, strength: 'SUPPORTING' });
    const linkedCreditIds = new Set(links.flatMap(l => l.credits.map(c => c.txn_id)));
    const onCycles = cycles.filter(c => !consumedCycles.has(c) && linkedCreditIds.has(c.src.txn_id));
    if (onCycles.length) indicators.push({ text: `${onCycles.length} of the returned amounts were then used for a ${[...new Set(onCycles.map(c => c.kind === 'CASH' ? 'cash withdrawal' : 'credit-card bill payment'))].join(' / ')} of similar value (card-limit recycling)`, strength: 'STRONG' });
    onCycles.forEach(c => consumedCycles.add(c));
    const legs = [...loads, ...links.flatMap(l => l.credits), ...onCycles.map(c => c.out)];
    const roles = new Map(); loads.forEach(t => roles.set(t.txn_id, 'Wallet payment')); links.forEach(l => l.credits.forEach(c => roles.set(c.txn_id, 'Linked bank credit'))); onCycles.forEach(c => roles.set(c.out.txn_id, c.kind === 'CASH' ? 'Cash withdrawal' : 'Credit-card bill payment'));
    claim(onCycles.map(c => c.out), 'WALLET_LOADING_SUSPECTED');
    claim(links.flatMap(l => l.credits), 'WALLET_LOADING_SUSPECTED');
    findings.push(makeFinding('WALLET_LOADING_SUSPECTED', legs, {
      counterparty: name, indicators, repeated: distinctDates(links.flatMap(l => l.loads)) >= 2, roles,
      cap: links.length ? null : 'LOW',
      observation: `${loads.length} payment(s) totalling ${fmt(sum(loads, t => t.amount))} to ${name}${links.length ? `; ${links.length} followed by bank credit(s) totalling ${fmt(sum(links.flatMap(l => l.credits), c => c.amount))}` : '; no linked return credits found'}.`,
      inference: links.length ? 'Money leaving to a wallet and returning to the bank shortly after, at a similar value, is consistent with wallet-based fund rotation; if the wallet is topped up from a credit card, this can be card monetisation.' : 'Wallet usage only - no funding-and-payout relationship found. May be ordinary wallet spending.',
      verification: VERIFY.WALLET,
    }));
  });

  // Wallet / payout-platform credits (A3).
  const payoutNames = [...new Set(walletPayouts.map(t => t.payout_platform || t.wallet))];
  payoutNames.forEach(name => {
    const pays = walletPayouts.filter(t => (t.payout_platform || t.wallet) === name && !claimed.has(t.txn_id));
    if (!pays.length) return;
    const large = pays.filter(t => t.amount >= cfg.largeWalletDebit);
    if (pays.length < 2 && !large.length) return;
    const indicators = [];
    indicators.push({ text: `${pays.length} credit(s) received from ${name}`, strength: 'SUPPORTING' });
    const isRentPlatform = pays.some(t => t.payout_platform && t.payout_platform !== 'CRED');
    if (isRentPlatform) indicators.push({ text: `${name} is a card-funded rent/payment platform - credits from it are payments someone made on a card`, strength: 'STRONG' });
    const preceded = pays.filter(p => walletLoads.some(L => isAfter(L, p) && daysGap(L, p) <= cfg.payoutWindowDays));
    if (preceded.length) indicators.push({ text: `${preceded.length} credit(s) arrived within ${cfg.payoutWindowDays} day(s) of a wallet payment (A4)`, strength: 'STRONG' });
    // Money coming OUT of a wallet that was never loaded from this account
    // was loaded from somewhere else - for large amounts, typically a credit
    // card (the classic card -> wallet -> bank route). Evidence, not proof.
    const loadedHere = sum(walletLoads.filter(L => L.wallet === name), t => t.amount);
    const paidOut = sum(pays, t => t.amount);
    if (!isRentPlatform && paidOut >= 50000 && paidOut > loadedHere * 1.2) indicators.push({ text: `${fmt(paidOut)} withdrawn from ${name} to this account vs ${fmt(loadedHere)} loaded into it from this account - the wallet was funded from another source (often a credit card)`, strength: 'STRONG' });
    const pm = monthsSpanned(pays);
    if (pm >= 2) indicators.push({ text: `Credits recur across ${pm} months`, strength: 'SUPPORTING' });
    if (pays.filter(t => isRound(t.amount, cfg.roundUnit)).length >= Math.max(2, pays.length / 2)) indicators.push({ text: 'Mostly round amounts', strength: 'SUPPORTING' });
    const payIds = new Set(pays.map(t => t.txn_id));
    const payCycles = cycles.filter(c => !consumedCycles.has(c) && payIds.has(c.src.txn_id));
    if (payCycles.length) indicators.push({ text: `${payCycles.length} credit(s) then used for a credit-card bill / cash withdrawal of similar value`, strength: 'STRONG' });
    payCycles.forEach(c => consumedCycles.add(c));
    claim([...pays, ...payCycles.map(c => c.out)], 'WALLET_PAYOUT_SUSPECTED');
    findings.push(makeFinding('WALLET_PAYOUT_SUSPECTED', [...pays, ...payCycles.map(c => c.out)], {
      counterparty: name, indicators, repeated: distinctDates(pays) >= 2,
      observation: `${pays.length} credit(s) from ${name} totalling ${fmt(sum(pays, t => t.amount))}${large.length ? ` (largest ${fmt(Math.max(...pays.map(t => t.amount)))})` : ''}.`,
      inference: 'Wallet/payout-platform credits can be ordinary refunds or withdrawals, or the payout leg of card monetisation (card -> wallet/rent platform -> bank).',
      verification: VERIFY.WALLET,
    }));
  });

  const serviceLegs = tagged.filter(t => t.card_cash_service && !isNeutral(t));
  const cycleGroups = {};
  cycles.filter(c => !consumedCycles.has(c)).forEach(c => { const k = c.src.payout_platform || c.src.wallet || c.src.aggregator || 'CARD-TO-BANK SERVICE'; (cycleGroups[k] = cycleGroups[k] || []).push(c); });
  Object.entries(cycleGroups).forEach(([source, list]) => {
    const indicators = [];
    const billCycles = list.filter(c => c.kind === 'CC_BILL');
    const cashCycles = list.filter(c => c.kind === 'CASH');
    indicators.push({ text: `Credits originate from a wallet / payout / payment-aggregator platform (${source})`, strength: 'SUPPORTING' });
    if (billCycles.length) indicators.push({ text: `${billCycles.length} credit(s) followed within ${cfg.ccCycleWindowDays} days by a credit-card bill payment of 80-110% of the credit (B8)`, strength: 'STRONG' });
    if (cashCycles.length) indicators.push({ text: `${cashCycles.length} credit(s) withdrawn as cash (>=${Math.round(cfg.onwardTransferRatio * 100)}%) within 2 days (B6)`, strength: 'STRONG' });
    const tight = list.filter(c => similar(c.out.amount, c.src.amount, cfg) || (c.out.amount / c.src.amount >= 0.95 && c.out.amount / c.src.amount <= 1.05)).length;
    if (tight) indicators.push({ text: `${tight} cycle(s) where the outflow is within ~5% of the credit (near-identical amounts)`, strength: 'STRONG' });
    const feeFit = list.filter(c => feeAdjustedGross(c.src.amount)).length;
    if (feeFit) indicators.push({ text: `${feeFit} credit(s) equal a round figure minus a typical card MDR+GST (e.g. ${(() => { const f = feeAdjustedGross(list.find(c => feeAdjustedGross(c.src.amount)).src.amount); return `${fmt(f.gross)} less ${f.fee_pct}%`; })()})`, strength: 'SUPPORTING' });
    if (ctx.isSalaried && list.some(c => c.src.aggregator)) indicators.push({ text: 'Merchant settlement credits in a salaried customer\'s account (inconsistent with salary income, B10)', strength: 'SUPPORTING' });
    if (ctx.gstPresent && list.every(c => c.src.aggregator)) indicators.push({ text: 'GST payments present - account may belong to a genuine business receiving card payments', strength: 'MITIGATING' });
    const legs = list.flatMap(c => [c.src, c.out]);
    const roles = new Map(); list.forEach(c => { roles.set(c.src.txn_id, 'Payout / settlement credit'); roles.set(c.out.txn_id, c.kind === 'CASH' ? 'Cash withdrawal' : 'Credit-card bill payment'); });
    claim(legs, 'CARD_CASHOUT_SUSPECTED');
    findings.push(makeFinding('CARD_CASHOUT_SUSPECTED', legs, {
      counterparty: source, indicators, roles, repeated: list.length >= 2 && distinctDates(list.map(c => c.src)) >= 2,
      observation: `${list.length} cycle(s): ${fmt(sum(list, c => c.src.amount))} received from ${source}, then ${fmt(sum(list, c => c.out.amount))} paid out (${billCycles.length} card bill, ${cashCycles.length} cash).`,
      inference: 'Receiving money from a wallet/payout/merchant channel and using it to pay a credit-card bill (or withdrawing it in cash) is the bank-side footprint of credit-card monetisation (card limit converted to cash and recycled).',
      verification: VERIFY.CARD,
    }));
  });
  if (serviceLegs.length) {
    claim(serviceLegs, 'CARD_CASHOUT_SUSPECTED');
    findings.push(makeFinding('CARD_CASHOUT_SUSPECTED', serviceLegs, {
      counterparty: [...new Set(serviceLegs.map(t => t.counterparty).filter(Boolean))].slice(0, 3).join(', ') || 'CARD-TO-BANK TRANSFER',
      indicators: [{ text: 'Narration shows money moving from a credit card (card issuer / card-to-bank service) into this bank account', strength: 'STRONG' }, { text: `${serviceLegs.length} such transaction(s), largest ${fmt(Math.max(...serviceLegs.map(t => t.amount)))}`, strength: 'SUPPORTING' }],
      repeated: distinctDates(serviceLegs) >= 2,
      observation: `${serviceLegs.length} credit(s) from a credit-card account / card-to-bank service totalling ${fmt(sum(serviceLegs, t => t.amount))}.`,
      inference: 'Credit-card limit moved into the bank account - either a loan on the card (e.g. a personal-loan-on-card disbursal) or card cash-out. Either way it is additional borrowing that may not yet be in CIBIL.',
      verification: VERIFY.CARD,
    }));
  }

  // ── B. Merchant settlement & merchant credits ──────────────────────────
  function merchantIndicators(list, label) {
    const ind = [];
    const byDay = {}; list.forEach(t => { byDay[t.date] = (byDay[t.date] || 0) + 1; });
    const sameDayMax = Math.max(0, ...Object.values(byDay));
    if (sameDayMax >= 2) ind.push({ text: `Up to ${sameDayMax} credits from ${label} on the same day (B2)`, strength: 'SUPPORTING' });
    const winCounts = [3, 7, 15].map(w => Math.max(0, ...list.map(t => list.filter(x => x.d >= t.d && daysGap(t, x) <= w).length)));
    if (winCounts[2] >= 3) ind.push({ text: `Max credits within 3/7/15 days: ${winCounts.join('/')} (B3)`, strength: 'SUPPORTING' });
    const roundish = list.filter(t => isRound(t.amount, cfg.roundUnit) || feeAdjustedGross(t.amount)).length;
    if (list.length >= 2 && roundish / list.length >= 0.5) ind.push({ text: `${roundish} of ${list.length} credits are round amounts or round-minus-MDR amounts (B4)`, strength: 'SUPPORTING' });
    const onward = list.map(c => ({ c, out: findOnward(c) })).filter(x => x.out);
    if (onward.length) {
      const kinds = [...new Set(onward.flatMap(x => x.out.map(destLabel)))];
      ind.push({ text: `${onward.length} of ${list.length} credits moved on within ${cfg.onwardWindowDays} days (>=${Math.round(cfg.onwardTransferRatio * 100)}%) to: ${kinds.join(', ')} (B5-B9)`, strength: 'STRONG' });
    } else ind.push({ text: 'Credits are not followed by near-equivalent onward transfers', strength: 'MITIGATING' });
    if (ctx.isSalaried) ind.push({ text: 'Customer has a salary credit - merchant-type receipts are not explained by the salary profile (B10)', strength: 'SUPPORTING' });
    if (ctx.gstPresent) ind.push({ text: 'GST payments present in the statement (consistent with a genuine business)', strength: 'MITIGATING' });
    return { ind, onward };
  }

  const settlements = credits.filter(t => t.aggregator && !t.is_refund && !t.is_return && !bounceIds.has(t.txn_id) && !t.neutral_manual && !t.genuine_business && !claimed.has(t.txn_id));
  [...new Set(settlements.map(t => t.aggregator))].forEach(agg => {
    const list = settlements.filter(t => t.aggregator === agg);
    const { ind, onward } = merchantIndicators(list, agg);
    const legs = [...list, ...onward.flatMap(x => x.out)];
    const roles = new Map(); list.forEach(t => roles.set(t.txn_id, 'Settlement credit')); onward.forEach(x => x.out.forEach(o => roles.set(o.txn_id, `Onward: ${destLabel(o)}`)));
    claim(legs, 'MERCHANT_SETTLEMENT_PATTERN');
    findings.push(makeFinding('MERCHANT_SETTLEMENT_PATTERN', legs, {
      counterparty: agg, indicators: ind, roles, repeated: distinctDates(onward.map(x => x.c)) >= 2,
      observation: `${list.length} settlement credit(s) from ${agg} totalling ${fmt(sum(list, t => t.amount))}; ${onward.length} followed by onward transfer(s).`,
      inference: onward.length ? 'Settlement money leaving quickly to individuals / wallets / card bills / cash is consistent with card-swipe monetisation through a merchant account.' : 'Settlement credits that stay in the account are consistent with genuine merchant / business receipts.',
      verification: VERIFY.MERCHANT,
    }));
  });

  const bizCredits = credits.filter(t => t.counterparty_type === 'BUSINESS' && !salaryIds.has(t.txn_id) && !isNeutral(t) && !t.genuine_business && !claimed.has(t.txn_id) && t.amount >= cfg.minAmount && t.counterparty);
  const bizGroups = {};
  bizCredits.forEach(t => { (bizGroups[t.counterparty] = bizGroups[t.counterparty] || []).push(t); });
  Object.entries(bizGroups).forEach(([party, list]) => {
    const sameDay = Object.values(list.reduce((m, t) => { m[t.date] = (m[t.date] || 0) + 1; return m; }, {})).some(n => n >= 2);
    const in15 = list.some(t => list.filter(x => x.d >= t.d && daysGap(t, x) <= 15).length >= 3);
    if (!sameDay && !in15) return;
    const { ind, onward } = merchantIndicators(list, party);
    ind.unshift({ text: `Merchant category from name: ${list[0].merchant_category}`, strength: 'INFO' });
    const legs = [...list, ...onward.flatMap(x => x.out)];
    const roles = new Map(); list.forEach(t => roles.set(t.txn_id, 'Merchant credit')); onward.forEach(x => x.out.forEach(o => roles.set(o.txn_id, `Onward: ${destLabel(o)}`)));
    claim(legs, 'REPEATED_MERCHANT_CREDITS');
    findings.push(makeFinding('REPEATED_MERCHANT_CREDITS', legs, {
      counterparty: party, indicators: ind, roles, repeated: distinctDates(onward.map(x => x.c)) >= 2,
      observation: `${list.length} credits from ${party} (${list[0].merchant_category}) totalling ${fmt(sum(list, t => t.amount))}${sameDay ? ', including multiple on the same day' : ''}; ${onward.length} moved on within ${cfg.onwardWindowDays} days.`,
      inference: onward.length ? 'Repeated credits from a merchant that are passed on immediately can indicate the customer\'s card being swiped at this merchant and the proceeds remitted back (card monetisation).' : 'Repeated receipts from the same business are common for genuine commercial relationships (client payments, commissions, reimbursements).',
      verification: VERIFY.MERCHANT,
    }));
  });

  // ── Trading fund rotation ─────────────────────────────────────────────
  const tradeOut = credits.filter(t => ['TRADING_WITHDRAWAL', 'CLEARING_CREDIT', 'MF_REDEMPTION'].includes(t.trading_sub));
  const tradeIn = debits.filter(t => t.trading_sub === 'TRADING_DEPOSIT');
  const tradeOnward = tradeOut.map(c => ({ c, out: findOnward(c) })).filter(x => x.out);
  const parking = [];
  tradeIn.forEach(d => { const w = tradeOut.find(c => c.broker === d.broker && isAfter(d, c) && daysGap(d, c) <= 3 && similar(c.amount, d.amount, cfg)); if (w) parking.push({ d, w }); });
  if (tradeOnward.length || parking.length >= 2) {
    const indicators = [];
    if (tradeOnward.length) indicators.push({ text: `${tradeOnward.length} trading/MF withdrawal(s) moved on within ${cfg.onwardWindowDays} days to: ${[...new Set(tradeOnward.flatMap(x => x.out.map(destLabel)))].join(', ')}`, strength: 'STRONG' });
    if (parking.length) indicators.push({ text: `${parking.length} deposit(s) withdrawn back from the same broker within 3 days at a similar amount (funds parked briefly)`, strength: 'SUPPORTING' });
    const legs = [...tradeOnward.flatMap(x => [x.c, ...x.out]), ...parking.flatMap(p => [p.d, p.w])];
    claim(legs, 'TRADING_FUND_ROTATION');
    findings.push(makeFinding('TRADING_FUND_ROTATION', legs, {
      counterparty: [...new Set([...tradeOnward.map(x => x.c.broker || 'MF'), ...parking.map(p => p.d.broker)])].join(', '),
      indicators, repeated: tradeOnward.length >= 2 || parking.length >= 2,
      observation: `${tradeOnward.length} broker withdrawal(s) passed on quickly; ${parking.length} short deposit-withdrawal round trip(s).`,
      inference: 'Money moving through trading accounts and straight out again can inflate turnover or fund other obligations. It says nothing about trading profit or loss.',
      verification: VERIFY.TRADING,
    }));
  }

  // ── Self transfers (D) ────────────────────────────────────────────────
  const selfTx = tagged.filter(t => t.is_self && !t.neutral_manual);
  if (selfTx.length >= 2) {
    const sIn = selfTx.filter(t => t.dir === 'CR'), sOut = selfTx.filter(t => t.dir === 'DR');
    const totalCr = sum(credits, t => t.amount) || 1;
    const indicators = [{ text: `${sIn.length} in (${fmt(sum(sIn, t => t.amount))}) / ${sOut.length} out (${fmt(sum(sOut, t => t.amount))}) between the customer's own accounts`, strength: 'INFO' }];
    const share = sum(sIn, t => t.amount) / totalCr;
    if (share >= 0.25) indicators.push({ text: `Own-account inflows are ${Math.round(share * 100)}% of all credits (inflate apparent turnover)`, strength: 'SUPPORTING' });
    const passOn = sIn.map(c => ({ c, out: findOnward(c, { types: new Set(['INDIVIDUAL', 'WALLET', 'CARD_ISSUER', 'CASH', 'UNKNOWN']) }) })).filter(x => x.out);
    if (passOn.length) indicators.push({ text: `${passOn.length} own-account inflow(s) passed straight to third parties within ${cfg.onwardWindowDays} days`, strength: 'STRONG' });
    findings.push(makeFinding('SELF_TRANSFER_PATTERN', [...selfTx, ...passOn.flatMap(x => x.out)], {
      counterparty: 'OWN ACCOUNTS', indicators, repeated: passOn.length >= 2,
      observation: `${selfTx.length} own-account transfer(s); net ${fmt(sum(sIn, t => t.amount) - sum(sOut, t => t.amount))} into this account. Excluded from income.`,
      inference: passOn.length ? 'Own accounts being used as a pass-through to third parties may hide the real source of funds.' : 'Ordinary movement between the customer\'s own accounts - informational only.',
      verification: VERIFY.SELF,
    }));
  }

  // ── C. Generic credit/debit sequence engine ───────────────────────────
  const pool = tagged.filter(t => !isNeutral(t) && !claimed.has(t.txn_id) && t.amount >= cfg.minAmount && !t.trading_sub && !t.is_self && !t.is_cc_bill);
  const pCredits = pool.filter(t => t.dir === 'CR');
  const pDebits = pool.filter(t => t.dir === 'DR');
  const usedPair = new Set();
  const pairs = [];
  // credit -> debit (pass-through / round trip back to the sender)
  pCredits.forEach(c => {
    const d = pDebits.filter(x => !usedPair.has(x.txn_id) && !x.is_atm && isAfter(c, x) && daysGap(c, x) <= cfg.pairMaxDays && inFeeBand(x.amount, c.amount, cfg))
      .sort((a, b) => daysGap(c, a) - daysGap(c, b) || Math.abs(c.amount - a.amount) - Math.abs(c.amount - b.amount))[0];
    if (d) { usedPair.add(c.txn_id); usedPair.add(d.txn_id); pairs.push({ first: c, second: d, dir: 'IN_OUT' }); }
  });
  // debit -> credit back from the same party (round trip)
  pDebits.filter(d => !usedPair.has(d.txn_id) && !d.is_atm && d.counterparty).forEach(d => {
    const c = pCredits.find(x => !usedPair.has(x.txn_id) && x.counterparty === d.counterparty && isAfter(d, x) && daysGap(d, x) <= Math.max(cfg.pairMaxDays, 5) && similar(x.amount, d.amount, { ...cfg, amountTolerancePct: Math.max(cfg.amountTolerancePct, 0.1) }));
    if (c) { usedPair.add(c.txn_id); usedPair.add(d.txn_id); pairs.push({ first: d, second: c, dir: 'OUT_IN' }); }
  });

  // MATCHED_ROUND_TRIP: both legs with the same counterparty.
  const rtByParty = {};
  pairs.filter(p => p.first.counterparty && p.first.counterparty === p.second.counterparty).forEach(p => { (rtByParty[p.first.counterparty] = rtByParty[p.first.counterparty] || []).push(p); });
  Object.entries(rtByParty).forEach(([party, list]) => {
    const legs = list.flatMap(p => [p.first, p.second]);
    const indicators = [{ text: `Money went to and came back from the same counterparty (${party}) within ${Math.max(...list.map(p => daysGap(p.first, p.second)))} day(s), ${list.length} time(s)`, strength: 'STRONG' }];
    const near = list.filter(p => similar(p.first.amount, p.second.amount, cfg)).length;
    if (near) indicators.push({ text: `${near} pair(s) with near-identical amounts (within ${Math.round(cfg.amountTolerancePct * 100)}% / ${fmt(cfg.amountToleranceAbs)})`, strength: 'SUPPORTING' });
    const fee = list.filter(p => { const r = Math.min(p.first.amount, p.second.amount) / Math.max(p.first.amount, p.second.amount); return r >= cfg.feeBandMin && r < 0.995; }).length;
    if (fee) indicators.push({ text: `${fee} pair(s) differ by 0.5-10% (possible fee/deduction)`, strength: 'SUPPORTING' });
    if (list.length >= 2 && monthsSpanned(legs) >= 2) indicators.push({ text: `Repeats across ${monthsSpanned(legs)} months`, strength: 'SUPPORTING' });
    if (list.length >= 3) indicators.push({ text: `${list.length} round trips - a recurring rotation rather than a one-off loan and repayment`, strength: 'STRONG' });
    claim(legs, 'MATCHED_ROUND_TRIP');
    findings.push(makeFinding('MATCHED_ROUND_TRIP', legs, {
      counterparty: party, indicators, repeated: list.length >= 2, cap: list.length < 2 ? 'LOW' : null,
      observation: list.map(p => `${p.first.date} ${p.first.dir === 'CR' ? 'in' : 'out'} ${fmt(p.first.amount)} -> ${p.second.date} ${p.second.dir === 'CR' ? 'in' : 'out'} ${fmt(p.second.amount)}`).join('; ') + '.',
      inference: 'Repeated two-way flows of the same money with one party can indicate rotation to inflate turnover, or an informal loan being repaid.',
      verification: VERIFY.PARTY,
    }));
  });

  // Pass-through (credit from A forwarded to B).
  const pass = pairs.filter(p => p.dir === 'IN_OUT' && !(p.first.counterparty && p.first.counterparty === p.second.counterparty));
  if (pass.length >= 2) {
    const srcCount = {}, dstCount = {};
    pass.forEach(p => { srcCount[p.first.counterparty || '?'] = (srcCount[p.first.counterparty || '?'] || 0) + 1; dstCount[p.second.counterparty || '?'] = (dstCount[p.second.counterparty || '?'] || 0) + 1; });
    const repeatSrc = Object.entries(srcCount).filter(([k, n]) => k !== '?' && n >= 2).map(([k]) => k);
    const repeatDst = Object.entries(dstCount).filter(([k, n]) => k !== '?' && n >= 2).map(([k]) => k);
    const legs = pass.flatMap(p => [p.first, p.second]);
    const indicators = [{ text: `${pass.length} credit(s) forwarded to another party within ${cfg.pairMaxDays} days at ${Math.round(cfg.feeBandMin * 100)}-100% of the amount`, strength: 'STRONG' }];
    if (repeatSrc.length || repeatDst.length) indicators.push({ text: `Same parties recur in the chain (source: ${repeatSrc.join(', ') || '-'}; destination: ${repeatDst.join(', ') || '-'})`, strength: 'STRONG' });
    if (monthsSpanned(legs) >= 2) indicators.push({ text: `Spread across ${monthsSpanned(legs)} months`, strength: 'SUPPORTING' });
    const indiv = legs.filter(t => t.counterparty_type === 'INDIVIDUAL').length;
    if (indiv >= legs.length / 2) indicators.push({ text: 'Mostly individuals on both sides', strength: 'SUPPORTING' });
    const roles = new Map(); pass.forEach(p => { roles.set(p.first.txn_id, 'Incoming'); roles.set(p.second.txn_id, 'Forwarded'); });
    claim(legs, 'UNUSUAL_FUND_MOVEMENT');
    findings.push(makeFinding('UNUSUAL_FUND_MOVEMENT', legs, {
      counterparty: [...new Set([...repeatSrc, ...repeatDst])].join(', ') || 'MULTIPLE PARTIES', indicators, roles,
      repeated: pass.length >= 2, cap: pass.length < 3 && !repeatSrc.length && !repeatDst.length ? 'LOW' : null,
      observation: `Pass-through: ${pass.length} incoming credits (${fmt(sum(pass, p => p.first.amount))}) were sent on to other parties (${fmt(sum(pass, p => p.second.amount))}) within ${cfg.pairMaxDays} days.`,
      inference: 'An account used as a conduit (money in, same money out) does not reflect the customer\'s own income or spending.',
      verification: VERIFY.PARTY,
    }));
  }

  // Credit almost entirely withdrawn as cash (legacy CREDIT_THEN_CASH_WITHDRAWAL).
  const cashOut = [];
  pCredits.filter(c => !claimed.has(c.txn_id)).forEach(c => {
    const atm = debits.find(d => d.is_atm && !claimed.has(d.txn_id) && isAfter(c, d) && daysGap(c, d) <= 2 && d.amount / c.amount >= 0.97 && d.amount / c.amount <= 1.0);
    if (atm) { cashOut.push({ c, atm }); claimed.set(atm.txn_id, 'UNUSUAL_FUND_MOVEMENT'); }
  });
  if (cashOut.length) {
    const legs = cashOut.flatMap(x => [x.c, x.atm]);
    const srcs = {}; cashOut.forEach(x => { if (x.c.counterparty) srcs[x.c.counterparty] = (srcs[x.c.counterparty] || 0) + 1; });
    const repSrc = Object.entries(srcs).filter(([, n]) => n >= 2).map(([k]) => k);
    const indicators = [
      { text: `${cashOut.length} credit(s) withdrawn as cash at 97-100% within 2 days`, strength: 'STRONG' },
      { text: 'Cash withdrawal leaves no traceable onward use of the funds', strength: 'SUPPORTING' },
    ];
    if (repSrc.length) indicators.push({ text: `Same source repeats: ${repSrc.join(', ')}`, strength: 'STRONG' });
    claim(legs, 'UNUSUAL_FUND_MOVEMENT');
    findings.push(makeFinding('UNUSUAL_FUND_MOVEMENT', legs, {
      counterparty: repSrc.join(', ') || [...new Set(cashOut.map(x => x.c.counterparty).filter(Boolean))].slice(0, 3).join(', ') || 'CASH',
      indicators, repeated: cashOut.length >= 2,
      observation: cashOut.map(x => `${x.c.date} credit ${fmt(x.c.amount)} -> ${x.atm.date} cash ${fmt(x.atm.amount)}`).join('; ') + '.',
      inference: 'Credits converted to cash almost immediately are a common footprint of cash-out arrangements (including card-to-cash).',
      verification: VERIFY.PARTY,
    }));
  }

  // AGGREGATED_CREDIT_PATTERN: N credits consolidated into one large debit.
  const aggGroups = [];
  const freeCredits = pCredits.filter(c => !claimed.has(c.txn_id) && !usedPair.has(c.txn_id));
  pDebits.filter(d => !claimed.has(d.txn_id) && !usedPair.has(d.txn_id) && d.amount >= cfg.minAmount * 2).forEach(D => {
    const before = freeCredits.filter(c => isAfter(c, D) && daysGap(c, D) <= cfg.aggregationWindowDays && !aggGroups.some(g => g.credits.includes(c)));
    for (let i = 0; i < before.length; i++) {
      let s = 0; const grp = [];
      for (let j = i; j < Math.min(before.length, i + 6); j++) {
        s += before[j].amount; grp.push(before[j]);
        if (grp.length >= 2 && inFeeBand(D.amount, s, cfg)) { aggGroups.push({ credits: [...grp], debit: D }); return; }
      }
    }
  });
  if (aggGroups.length) {
    const legs = aggGroups.flatMap(g => [...g.credits, g.debit]);
    const indicators = [{ text: `${aggGroups.length} instance(s) of ${aggGroups.map(g => g.credits.length).join('/')} credits within ${cfg.aggregationWindowDays} days consolidated into one debit of ~the same total (C3)`, strength: 'STRONG' }];
    const multiSrc = aggGroups.filter(g => new Set(g.credits.map(c => c.counterparty)).size >= 2).length;
    if (multiSrc) indicators.push({ text: `${multiSrc} instance(s) pooled money from 2+ different senders`, strength: 'SUPPORTING' });
    const ROUND_LIMITS = [50000, 100000, 200000, 500000, 1000000];
    const limitHit = aggGroups.filter(g => ROUND_LIMITS.some(l => Math.abs(sum(g.credits, c => c.amount) - l) / l <= 0.05)).length;
    if (limitHit) indicators.push({ text: `${limitHit} pooled total(s) within 5% of a round card-limit figure`, strength: 'SUPPORTING' });
    const roles = new Map(); aggGroups.forEach(g => { g.credits.forEach(c => roles.set(c.txn_id, 'Pooled credit')); roles.set(g.debit.txn_id, 'Consolidated debit'); });
    claim(legs, 'AGGREGATED_CREDIT_PATTERN');
    findings.push(makeFinding('AGGREGATED_CREDIT_PATTERN', legs, {
      counterparty: [...new Set(aggGroups.map(g => g.debit.counterparty).filter(Boolean))].join(', ') || 'MULTIPLE', indicators, roles,
      repeated: aggGroups.length >= 2, cap: aggGroups.length < 2 && !multiSrc ? 'LOW' : null,
      observation: aggGroups.map(g => `${g.credits.map(c => `${c.date} ${fmt(c.amount)}`).join(' + ')} -> ${g.debit.date} out ${fmt(g.debit.amount)}`).join('; ') + '.',
      inference: 'Pooling several incoming amounts and sending them out together is consistent with collection-and-remittance (fund circulation) rather than personal income.',
      verification: VERIFY.PARTY,
    }));
  }

  // One credit distributed to several parties (C4).
  const distGroups = [];
  pCredits.filter(c => !claimed.has(c.txn_id) && !usedPair.has(c.txn_id) && c.amount >= cfg.minAmount * 2).forEach(C => {
    const after = pDebits.filter(d => !claimed.has(d.txn_id) && !usedPair.has(d.txn_id) && isAfter(C, d) && daysGap(C, d) <= cfg.aggregationWindowDays && !distGroups.some(g => g.debits.includes(d)));
    for (let i = 0; i < after.length; i++) {
      let s = 0; const grp = [];
      for (let j = i; j < Math.min(after.length, i + 6); j++) {
        s += after[j].amount; grp.push(after[j]);
        if (grp.length >= 2 && new Set(grp.map(g => g.counterparty)).size >= 2 && inFeeBand(s, C.amount, cfg)) { distGroups.push({ credit: C, debits: [...grp] }); return; }
      }
    }
  });
  if (distGroups.length >= 2) {
    const legs = distGroups.flatMap(g => [g.credit, ...g.debits]);
    claim(legs, 'UNUSUAL_FUND_MOVEMENT');
    findings.push(makeFinding('UNUSUAL_FUND_MOVEMENT', legs, {
      counterparty: 'MULTIPLE PARTIES',
      indicators: [{ text: `${distGroups.length} large credit(s) split out to several parties within ${cfg.aggregationWindowDays} days, totalling ~the credit (C4)`, strength: 'STRONG' }, { text: 'Repeated distribution sequence', strength: 'SUPPORTING' }],
      repeated: distGroups.length >= 2,
      observation: distGroups.map(g => `${g.credit.date} in ${fmt(g.credit.amount)} -> ${g.debits.length} payments ${fmt(sum(g.debits, d => d.amount))}`).join('; ') + '.',
      inference: 'Splitting one receipt across several recipients immediately is consistent with fund distribution on behalf of others.',
      verification: VERIFY.PARTY,
    }));
  }

  // ── D. Repeated same-party credits / debits ───────────────────────────
  // Small amounts and person-to-MERCHANT (UPI/P2M) spending are excluded:
  // 30 Jio recharges or daily tea-stall payments are ordinary spending, not
  // a counterparty relationship worth underwriting attention (real
  // statement produced MEDIUM findings on Rs.310 of vegetable payments).
  const partyPool = tagged.filter(t => !isNeutral(t) && !claimed.has(t.txn_id) && t.counterparty && t.amount >= cfg.minAmount && !(t.is_p2m && t.dir === 'DR') && t.counterparty_type !== 'MERCHANT' && !t.is_self && !t.trading_sub && !t.aggregator && !t.is_cc_bill && !(t.wallet && t.wallet_strength === 'STRONG') && t.counterparty_type !== 'BUSINESS' && !t.is_atm && !t.is_cash_deposit);
  ['CR', 'DR'].forEach(dir => {
    const groups = {};
    partyPool.filter(t => t.dir === dir).forEach(t => { (groups[t.counterparty] = groups[t.counterparty] || []).push(t); });
    Object.entries(groups).forEach(([party, list]) => {
      if (list.length < 3) return;
      const win = list.find(t => list.filter(x => x.d >= t.d && daysGap(t, x) <= 30).length >= 3);
      if (!win) return;
      const indicators = [{ text: `${list.length} ${dir === 'CR' ? 'credits from' : 'debits to'} ${party} (3+ within 30 days)`, strength: 'SUPPORTING' }];
      if (list[0].counterparty_type === 'INDIVIDUAL') indicators.push({ text: 'Counterparty appears to be an individual', strength: 'SUPPORTING' });
      const roundShare = list.filter(t => isRound(t.amount, cfg.roundUnit)).length / list.length;
      if (roundShare >= 0.6) indicators.push({ text: `${Math.round(roundShare * 100)}% round amounts`, strength: 'SUPPORTING' });
      const opposite = tagged.filter(t => t.counterparty === party && t.dir !== dir && t.amount >= cfg.minAmount && !isNeutral(t));
      if (opposite.length >= 2) indicators.push({ text: `Money also flows the other way with this party (${opposite.length} ${dir === 'CR' ? 'debits to' : 'credits from'} them)`, strength: 'STRONG' });
      let extra = [];
      const roles = new Map(); list.forEach(t => roles.set(t.txn_id, dir === 'CR' ? 'Credit from party' : 'Debit to party'));
      if (dir === 'CR') {
        const onward = list.map(c => ({ c, out: findOnward(c) })).filter(x => x.out);
        if (onward.length) { indicators.push({ text: `${onward.length} credit(s) passed on within ${cfg.onwardWindowDays} days (D: received and transferred elsewhere)`, strength: 'STRONG' }); extra = onward.flatMap(x => x.out); extra.forEach(o => roles.set(o.txn_id, `Onward: ${destLabel(o)}`)); }
      } else {
        const funded = list.filter(d => credits.some(c => !isNeutral(c) && isAfter(c, d) && daysGap(c, d) <= cfg.onwardWindowDays && similar(c.amount, d.amount, cfg)));
        if (funded.length >= 2) indicators.push({ text: `${funded.length} debit(s) immediately preceded by an incoming credit of the same amount (pass-through)`, strength: 'STRONG' });
        const amts = new Set(list.map(t => Math.round(t.amount)));
        if (amts.size === 1 && monthsSpanned(list) >= list.length - 1) indicators.push({ text: 'Same fixed amount roughly monthly - consistent with rent / household support / a regular commitment', strength: 'MITIGATING' });
      }
      const type = dir === 'CR' ? 'REPEATED_SAME_PARTY_CREDITS' : 'REPEATED_SAME_PARTY_DEBITS';
      claim(list, type);
      findings.push(makeFinding(type, [...list, ...extra], {
        counterparty: party, indicators, roles, repeated: monthsSpanned(list) >= 2 || list.length >= 4,
        observation: `${list.length} ${dir === 'CR' ? 'credits from' : 'debits to'} ${party} totalling ${fmt(sum(list, t => t.amount))} between ${list[0].date} and ${list[list.length - 1].date}.`,
        inference: 'Frequent transfers with one party are usually family support, rent or an informal arrangement; they matter for underwriting only when combined with onward transfers or two-way flows.',
        verification: VERIFY.PARTY,
      }));
    });
  });

  // ── order, id, cap ────────────────────────────────────────────────────
  const rank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  findings.sort((a, b) => rank[a.confidence] - rank[b.confidence] || PATTERN_TYPES.indexOf(a.pattern_type) - PATTERN_TYPES.indexOf(b.pattern_type));
  const capped = findings.slice(0, cfg.maxFindings);
  capped.forEach((f, i) => { f.finding_id = `F${String(i + 1).padStart(2, '0')}`; });

  // ── summaries (counts each transaction once) ──────────────────────────
  const walletSummary = {};
  tagged.filter(t => t.wallet).forEach(t => {
    const k = t.wallet;
    if (!walletSummary[k]) walletSummary[k] = { platform: k, loads_count: 0, loads_total: 0, payouts_count: 0, payouts_total: 0, weak_mentions: 0, last_date: '' };
    const w = walletSummary[k];
    if (t.wallet_strength !== 'STRONG' || t.is_cc_bill) { w.weak_mentions += 1; return; }
    if (t.dir === 'DR') { w.loads_count += 1; w.loads_total += t.amount; } else { w.payouts_count += 1; w.payouts_total += t.amount; }
    w.last_date = t.date;
  });
  tagged.filter(t => t.payout_platform && t.dir === 'CR' && !t.wallet).forEach(t => {
    const k = t.payout_platform;
    if (!walletSummary[k]) walletSummary[k] = { platform: k, loads_count: 0, loads_total: 0, payouts_count: 0, payouts_total: 0, weak_mentions: 0, last_date: '' };
    walletSummary[k].payouts_count += 1; walletSummary[k].payouts_total += t.amount; walletSummary[k].last_date = t.date;
  });
  const ccBillSummary = {};
  ccBills.forEach(t => { const k = t.wallet || (/\bCRED\b/.test((t.description || '').toUpperCase()) ? 'CRED' : t.counterparty || 'CARD ISSUER'); if (!ccBillSummary[k]) ccBillSummary[k] = { channel: k, count: 0, total: 0, last_date: '' }; ccBillSummary[k].count += 1; ccBillSummary[k].total += t.amount; ccBillSummary[k].last_date = t.date; });
  const merchantSummary = {};
  credits.filter(t => (t.aggregator || t.counterparty_type === 'BUSINESS') && !t.is_refund && !t.is_return && !bounceIds.has(t.txn_id) && !salaryIds.has(t.txn_id)).forEach(t => {
    const k = t.aggregator || t.counterparty || 'BUSINESS';
    if (!merchantSummary[k]) merchantSummary[k] = { source: k, type: t.aggregator ? 'PAYMENT AGGREGATOR' : `BUSINESS (${t.merchant_category})`, count: 0, total: 0, first_date: t.date, last_date: '' };
    merchantSummary[k].count += 1; merchantSummary[k].total += t.amount; merchantSummary[k].last_date = t.date;
  });
  const r2 = o => Object.values(o).map(x => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, typeof v === 'number' ? round2(v) : v])));

  return {
    config: cfg,
    findings: capped,
    wallet_summary: r2(walletSummary),
    cc_bill_summary: r2(ccBillSummary),
    merchant_summary: r2(merchantSummary).sort((a, b) => b.total - a.total),
    pairs_examined: pairs.length,
    counts: { HIGH: capped.filter(f => f.confidence === 'HIGH').length, MEDIUM: capped.filter(f => f.confidence === 'MEDIUM').length, LOW: capped.filter(f => f.confidence === 'LOW').length },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// EMI LEDGER (Part 4): one row per instalment cycle - bounce + recovery is
// ONE obligation, ONE bounce, ONE recovery (never two EMIs).
// ─────────────────────────────────────────────────────────────────────────
// ctx: { isReturn(t), isCharge(t), lenderOf(desc), partyKey(desc),
//        reversedIds:Set, driftFindings:[], parseDate(str) }
export function buildEmiLedger(obligations, txns, ctx) {
  const parse = ctx.parseDate;
  const T = txns.map(t => ({ ...t, d: parse(t.date) })).filter(t => t.d);
  const byId = new Map(T.map(t => [t.txn_id, t]));
  const active = (obligations || []).filter(o => !o.probable_charges && !o.one_time_repayment);
  const tol = a => Math.max(500, a * 0.1);

  // Bounce events from explicit return lines, de-duplicated (same amount,
  // +/-1 day) so a bank that prints two lines for one return isn't counted twice.
  const returnLines = T.filter(t => ctx.isReturn(t));
  const events = [];
  returnLines.forEach(r => {
    const amt = Number(r.debit) || Number(r.credit) || 0;
    const dup = events.find(e => Math.abs(e.amount - amt) <= 1 && Math.abs(e.d - r.d) <= DAY);
    if (dup) { dup.lines.push(r); return; }
    events.push({ d: r.d, date: r.date, amount: amt, lines: [r], desc: r.description });
  });
  const chargeLines = T.filter(t => ctx.isCharge(t));
  const reversed = T.filter(t => ctx.reversedIds && ctx.reversedIds.has(t.txn_id));

  // Assign events to obligations.
  const modalDay = ob => { const c = {}; (ob.transactions || []).forEach(t => { const d = parse(t.date); if (d) c[d.getDate()] = (c[d.getDate()] || 0) + 1; }); const e = Object.entries(c).sort((a, b) => b[1] - a[1])[0]; return e ? +e[0] : null; };
  events.forEach(ev => {
    let best = null, bestScore = 1;
    // A bounce whose own narration names a specific loan/lender/mandate that
    // has NO recurring obligation (e.g. a first instalment that bounced) is
    // its own row - never borrowed by another loan on amount alone (real
    // statement: a Rs.46,500 Cashfree bounce was pinned on Moneyview).
    const evKey = ctx.groupKeyOf ? ctx.groupKeyOf(ev.desc) : null;
    const keyed = evKey && active.filter(ob => ob.party === evKey || ob.party.split(' → ').includes(evKey)).sort((a, b) => Math.abs(a.amount - ev.amount) - Math.abs(b.amount - ev.amount))[0];
    if (keyed) { ev.obligation = keyed; ev.attempt = reversed.find(rd => Math.abs((Number(rd.debit) || 0) - ev.amount) <= 1 && ev.d - rd.d >= 0 && ev.d - rd.d <= 3 * DAY) || null; return; }
    if (evKey && ctx.lenderOf && (ctx.lenderOf(ev.desc) || /^(LOAN A\/C|.*MANDATE)/.test(evKey))) { ev.obligation = null; ev.key = evKey; ev.attempt = reversed.find(rd => Math.abs((Number(rd.debit) || 0) - ev.amount) <= 1 && ev.d - rd.d >= 0 && ev.d - rd.d <= 3 * DAY) || null; return; }
    active.forEach(ob => {
      let s = 0;
      // Same grouping key as the obligation itself = certainly this loan.
      if (ctx.groupKeyOf && ob.party.split(' → ').includes(ctx.groupKeyOf(ev.desc))) s += 5;
      const lender = ctx.lenderOf(ev.desc) || ctx.partyKey(ev.desc);
      if (lender && ob.party && (lender === ob.party || lender.includes(ob.party.split(' ')[0]) || ob.party.includes((lender || '').split(' ')[0] || '#'))) s += 3;
      if (ev.amount && Math.abs(ev.amount - ob.amount) <= tol(ob.amount)) s += 2;
      const md = modalDay(ob);
      if (md && Math.abs(ev.d.getDate() - md) <= 5) s += 1;
      if (s > bestScore) { bestScore = s; best = ob; }
    });
    ev.obligation = best;
    ev.attempt = reversed.find(rd => Math.abs((Number(rd.debit) || 0) - ev.amount) <= 1 && ev.d - rd.d >= 0 && ev.d - rd.d <= 3 * DAY) || null;
  });

  const usedRecovery = new Set();
  const alternateIds = [];
  const rows = [];
  const cycleOf = new Map();
  // Group events per obligation into cycles (re-presentation bounces within 10 days = same cycle).
  const groupsByOb = new Map();
  events.forEach(ev => { const k = ev.obligation || null; if (!groupsByOb.has(k)) groupsByOb.set(k, []); groupsByOb.get(k).push(ev); });
  groupsByOb.forEach((evs, ob) => {
    evs.sort((a, b) => a.d - b.d);
    const cycles = [];
    evs.forEach(ev => { const last = cycles[cycles.length - 1]; const prev = last && last.events[last.events.length - 1]; if (prev && ev.d - prev.d <= 10 * DAY && Math.abs(ev.amount - prev.amount) <= 1) last.events.push(ev); else cycles.push({ events: [ev] }); });
    cycles.forEach(cy => {
      const first = cy.events[0], lastEv = cy.events[cy.events.length - 1];
      const emiAmt = ob ? ob.amount : first.amount;
      const startD = (first.attempt && first.attempt.d) || first.d;
      // Recovery: the next successful payment for this obligation, else any
      // later debit naming the same lender at ~the EMI amount (manual/UPI pay).
      const payments = ob ? (ob.transactions || []).map(p => byId.get(p.txn_id)).filter(Boolean) : [];
      const isLater = p => p.d - lastEv.d > 0 || (p.d - lastEv.d === 0 && p.txn_id > Math.max(...lastEv.lines.map(l => l.txn_id)));
      let rec = payments.find(p => !usedRecovery.has(p.txn_id) && isLater(p) && p.d - lastEv.d <= 35 * DAY && (Number(p.debit) || 0) >= emiAmt * 0.9);
      if (!rec) {
        rec = T.find(p => !usedRecovery.has(p.txn_id) && (Number(p.debit) || 0) > 0 && !ctx.isCharge(p) && !ctx.isReturn(p) && isLater(p) && p.d - lastEv.d <= 35 * DAY &&
          Math.abs((Number(p.debit) || 0) - emiAmt) <= tol(emiAmt) && (!ob || (ctx.lenderOf(p.description) === ob.party || ctx.partyKey(p.description) === ob.party || (ctx.groupKeyOf && ob.party.split(' → ').includes(ctx.groupKeyOf(p.description))))));
      }
      if (rec) usedRecovery.add(rec.txn_id);
      const charges = chargeLines.filter(c => c.d - first.d >= 0 && c.d - lastEv.d <= 5 * DAY && !cycleOf.has(c.txn_id));
      charges.forEach(c => cycleOf.set(c.txn_id, true));
      const recoveryDays = rec ? Math.round((rec.d - startD) / DAY) : null;
      rows.push({
        lender: ob ? ob.party : (first.key || ctx.lenderOf(first.desc) || ctx.partyKey(first.desc) || 'UNIDENTIFIED'),
        loan_type: ob ? ob.loan_type : '',
        emi_amount: round2(emiAmt),
        due_month: monthLabel(startD),
        debit_date: first.attempt ? first.attempt.date : first.date,
        successful_debit: rec ? rec.date : '',
        failed_debit: cy.events.map(e => e.date).join(', '),
        bounce_count: cy.events.length,
        bounce_charges: round2(sum(charges, c => Number(c.debit) || 0)),
        recovery_date: rec ? rec.date : '',
        recovery_amount: rec ? round2(Number(rec.debit) || 0) : 0,
        days_to_recover: recoveryDays,
        final_status: rec ? 'BOUNCED - RECOVERED' : 'BOUNCED - NOT RECOVERED IN STATEMENT',
        bounce_type: 'CONFIRMED',
        evidence_txn_ids: [...cy.events.flatMap(e => e.lines.map(l => l.txn_id)), ...(first.attempt ? [first.attempt.txn_id] : []), ...charges.map(c => c.txn_id), ...(rec ? [rec.txn_id] : [])],
        _d: startD,
        _ob: ob,
      });
    });
  });

  // Successful on-time payments (recoveries excluded - they belong to the bounce row).
  const driftKeys = new Set((ctx.driftFindings || []).map(f => `${f.party}|${f.date}`));
  active.forEach(ob => {
    (ob.transactions || []).forEach(p => {
      if (usedRecovery.has(p.txn_id)) return;
      const d = parse(p.date);
      const suspected = driftKeys.has(`${ob.party}|${p.date}`);
      rows.push({
        lender: ob.party, loan_type: ob.loan_type, emi_amount: round2(ob.amount), due_month: monthLabel(d), debit_date: p.date,
        successful_debit: p.date, failed_debit: '', bounce_count: 0, bounce_charges: 0, recovery_date: '', recovery_amount: 0, days_to_recover: null,
        final_status: suspected ? 'PAID - LATER THAN USUAL (SUSPECTED FAILURE)' : 'PAID', bounce_type: suspected ? 'SUSPECTED' : '',
        evidence_txn_ids: [p.txn_id], _d: d, _ob: ob, amount_paid: round2(p.amount),
      });
    });
  });
  // Same EMI paid through a different channel: a month with no recorded
  // payment, but a debit of EXACTLY the EMI amount (+/- Re.1) within 5 days
  // of the usual due day. Exact-amount matching is specific enough to count
  // (real statement: KreditBee Rs.23,897 paid via "KBSURY"/"KBAUBL" UPI
  // handles in two months was reported as 2 missed months).
  const usedIds = new Set([...rows.flatMap(r => r.evidence_txn_ids || []), ...(obligations || []).flatMap(o => (o.transactions || []).map(t => t.txn_id))]);
  const periodEndAlt = T.length ? new Date(Math.max(...T.map(t => t.d))) : null;
  active.filter(ob => (ob.transactions || []).length >= 3).forEach(ob => {
    const md = modalDay(ob);
    const first = parse(ob.first_seen);
    if (!md || !first || !periodEndAlt) return;
    let c = new Date(first.getFullYear(), first.getMonth(), 1);
    let guard = 0;
    while (c <= periodEndAlt && guard++ < 120) {
      const k = monthKey(c);
      const has = rows.some(r => r._ob === ob && monthKey(r._d) === k);
      if (!has) {
        const alt = T.find(t => !usedIds.has(t.txn_id) && (Number(t.debit) || 0) > 0 && Math.abs((Number(t.debit) || 0) - ob.amount) <= 1 && monthKey(t.d) === k && Math.abs(t.d.getDate() - md) <= 5);
        if (alt) {
          usedIds.add(alt.txn_id);
          rows.push({ lender: ob.party, loan_type: ob.loan_type, emi_amount: round2(ob.amount), due_month: monthLabel(alt.d), debit_date: alt.date, successful_debit: alt.date, failed_debit: '', bounce_count: 0, bounce_charges: 0, recovery_date: '', recovery_amount: 0, days_to_recover: null, final_status: 'PAID (exact EMI amount via a different channel - verify)', bounce_type: '', evidence_txn_ids: [alt.txn_id], _d: alt.d, _ob: ob, amount_paid: round2(Number(alt.debit)) });
          alternateIds.push(alt.txn_id);
        }
      }
      c = new Date(c.getFullYear(), c.getMonth() + 1, 1);
    }
  });

  // Lender-collected charge clusters (probable_charges obligations).
  (obligations || []).filter(o => o.probable_charges).forEach(ob => {
    (ob.transactions || []).forEach(p => {
      const d = parse(p.date);
      rows.push({ lender: ob.party, loan_type: 'CHARGES', emi_amount: 0, due_month: monthLabel(d), debit_date: p.date, successful_debit: '', failed_debit: '', bounce_count: 0, bounce_charges: round2(p.amount), recovery_date: '', recovery_amount: 0, days_to_recover: null, final_status: 'LENDER CHARGE (probable bounce/penal charge)', bounce_type: '', evidence_txn_ids: [p.txn_id], _d: d, _ob: ob });
    });
  });
  rows.sort((a, b) => (a._d && b._d ? a._d - b._d : 0));

  // Payment grid per obligation built from the ledger.
  const allD = T.map(t => t.d);
  const periodEnd = allD.length ? new Date(Math.max(...allD)) : null;
  const grid = active.map(ob => {
    const first = parse(ob.first_seen);
    const obRows = rows.filter(r => r._ob === ob);
    const firstD = [first, ...obRows.map(r => r._d)].filter(Boolean).sort((a, b) => a - b)[0];
    const monthly = [];
    if (firstD && periodEnd) {
      let c = new Date(firstD.getFullYear(), firstD.getMonth(), 1);
      const end = new Date(periodEnd.getFullYear(), periodEnd.getMonth(), 1);
      let guard = 0;
      while (c <= end && guard++ < 120) {
        const k = monthKey(c);
        const mRows = obRows.filter(r => monthKey(r._d) === k);
        let status = 'MISSED';
        // Statement ends before this month's usual due day (e.g. ends 4th,
        // EMI due 7th) - not due yet, never "missed".
        const md = modalDay(ob);
        if (!mRows.length && k === monthKey(periodEnd) && md && periodEnd.getDate() < md) status = 'NOT_DUE_YET';
        if (mRows.some(r => r.final_status === 'BOUNCED - NOT RECOVERED IN STATEMENT')) status = 'BOUNCED';
        else if (mRows.some(r => r.final_status === 'BOUNCED - RECOVERED')) status = 'BOUNCED_RECOVERED';
        else if (mRows.some(r => r.final_status.startsWith('PAID'))) status = 'PAID';
        // Same loan, different EMI amount that month (EMI revised, or two
        // amount clusters of one loan account) - the loan WAS paid.
        else if (rows.some(r => r._ob && r._ob !== ob && r._ob.party === ob.party && monthKey(r._d) === k && (r.final_status.startsWith('PAID') || r.recovery_amount))) status = 'PAID';
        const paid = mRows.find(r => r.final_status.startsWith('PAID') || r.recovery_amount);
        monthly.push({ month: monthLabel(c), status, amount: paid ? (paid.amount_paid || paid.recovery_amount || paid.emi_amount) : 0 });
        c = new Date(c.getFullYear(), c.getMonth() + 1, 1);
      }
    }
    const missed = monthly.filter(m => m.status === 'MISSED').length;
    return { ...ob, monthly_grid: monthly, missed_count: missed, paid_count: monthly.filter(m => m.status === 'PAID' || m.status === 'BOUNCED_RECOVERED').length, bounced_count: monthly.filter(m => m.status.startsWith('BOUNCED')).length };
  });

  const bounceRows = rows.filter(r => r.bounce_type === 'CONFIRMED');
  const recovered = bounceRows.filter(r => r.recovery_date);
  const summary = {
    obligations: active.length,
    instalments_observed: rows.filter(r => r.loan_type !== 'CHARGES').length,
    paid_on_time: rows.filter(r => r.final_status === 'PAID').length,
    paid_other_channel: rows.filter(r => r.final_status.startsWith('PAID (exact')).length,
    confirmed_bounce_events: sum(bounceRows, r => r.bounce_count),
    bounced_instalments: bounceRows.length,
    recovered: recovered.length,
    not_recovered: bounceRows.length - recovered.length,
    suspected_failures: rows.filter(r => r.bounce_type === 'SUSPECTED').length,
    total_bounce_charges: round2(sum(rows, r => r.bounce_charges)),
    avg_days_to_recover: recovered.length ? round2(sum(recovered, r => r.days_to_recover || 0) / recovered.length) : null,
  };
  const clean = rows.map(({ _d, _ob, amount_paid, ...r }) => r);
  return { rows: clean, grid, summary, recovery_txn_ids: [...usedRecovery, ...alternateIds] };
}

// ─────────────────────────────────────────────────────────────────────────
// INCOME ANALYSIS (Part 5)
// ─────────────────────────────────────────────────────────────────────────
export function buildIncomeAnalysis(salary, txns, { parseDate, secondary = [], irregular = [], periodStart, periodEnd }) {
  const months = [];
  if (periodStart && periodEnd) {
    let c = new Date(periodStart.getFullYear(), periodStart.getMonth(), 1);
    const end = new Date(periodEnd.getFullYear(), periodEnd.getMonth(), 1);
    let g = 0;
    while (c <= end && g++ < 120) { months.push({ key: monthKey(c), label: monthLabel(c) }); c = new Date(c.getFullYear(), c.getMonth() + 1, 1); }
  }
  if (!salary) {
    return { detected: false, basis: '', employer: '', salary_date: '', monthly: months.map(m => ({ month: m.label, total: 0, credits: 0, dates: '', split: false, delay_days: null })), avg_3m: 0, avg_6m: 0, avg_all: 0, cv: null, consistency: 'NOT DETECTED', delays: [], variations: [], split_months: [], reversals: [], other_income_sources: secondary, irregular_credit_total: round2(sum(irregular, c => c.amount)) };
  }
  const list = salary.list.map(t => ({ ...t, d: parseDate(t.date) })).filter(t => t.d).sort((a, b) => a.d - b.d);
  const dayFreq = {}; list.forEach(t => { dayFreq[t.d.getDate()] = (dayFreq[t.d.getDate()] || 0) + 1; });
  const modal = +Object.entries(dayFreq).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  const monthly = months.map(m => {
    const inM = list.filter(t => monthKey(t.d) === m.key);
    const firstDay = inM.length ? inM[0].d.getDate() : null;
    let delay = null;
    if (firstDay !== null) { delay = firstDay - modal; if (modal >= 25 && firstDay <= 5) delay = 0; if (delay < 0) delay = 0; }
    return { month: m.label, total: round2(sum(inM, t => Number(t.credit))), credits: inM.length, dates: inM.map(t => t.date).join(', '), split: inM.length >= 2, delay_days: delay };
  });
  // Month-end salaries paid on the 1st-3rd of the next month leave the
  // first statement month empty only because of the statement start; skip
  // leading/trailing partial months when averaging.
  const withSal = monthly.filter(m => m.total > 0);
  const firstIdx = monthly.findIndex(m => m.total > 0);
  let lastIdx = -1; monthly.forEach((m, i) => { if (m.total > 0) lastIdx = i; });
  const span = firstIdx >= 0 ? monthly.slice(firstIdx, lastIdx + 1) : [];
  const avgLast = n => { const s = span.slice(-n); return s.length ? round2(sum(s, m => m.total) / s.length) : 0; };
  const totals = withSal.map(m => m.total);
  const mean = totals.length ? sum(totals) / totals.length : 0;
  const cv = mean ? Math.sqrt(sum(totals, x => (x - mean) ** 2) / totals.length) / mean : null;
  const variations = [];
  for (let i = 1; i < span.length; i++) {
    const prev = span[i - 1].total, cur = span[i].total;
    if (prev > 0 && cur > 0 && Math.abs(cur - prev) / prev > 0.1) variations.push({ month: span[i].month, previous: prev, current: cur, change_pct: round2(((cur - prev) / prev) * 100) });
    if (prev > 0 && cur === 0) variations.push({ month: span[i].month, previous: prev, current: 0, change_pct: -100 });
  }
  const T = txns.map(t => ({ ...t, d: parseDate(t.date) })).filter(t => t.d);
  const reversals = [];
  list.forEach(s => {
    const r = T.find(x => (Number(x.debit) || 0) > 0 && Math.abs(Number(x.debit) - Number(s.credit)) <= 1 && x.d - s.d >= 0 && x.d - s.d <= 7 * DAY && /REV|REVERSAL|RETURN|RECALL/i.test(x.description || ''));
    if (r) reversals.push({ salary_date: s.date, amount: Number(s.credit), reversal_date: r.date, reversal_description: r.description });
  });
  return {
    detected: true,
    basis: salary.basis || '',
    employer: salary.employer_name || salary.key || '',
    salary_date: salary.salary_date || '',
    modal_day: modal,
    monthly,
    avg_3m: avgLast(3),
    avg_6m: avgLast(6),
    avg_all: round2(mean),
    cv: cv === null ? null : round2(cv),
    consistency: cv === null ? 'N/A' : cv < 0.1 ? 'CONSISTENT' : cv < 0.25 ? 'MODERATE VARIATION' : 'HIGH VARIATION',
    missing_months: span.filter(m => m.total === 0).map(m => m.month),
    delays: monthly.filter(m => m.delay_days && m.delay_days > 3).map(m => ({ month: m.month, delay_days: m.delay_days, dates: m.dates })),
    variations,
    split_months: monthly.filter(m => m.split).map(m => ({ month: m.month, credits: m.credits, dates: m.dates, total: m.total })),
    reversals,
    other_income_sources: secondary,
    irregular_credit_total: round2(sum(irregular, c => c.amount)),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// TRADING & INVESTMENT (Part 3) - net bank cash movement, never P&L.
// ─────────────────────────────────────────────────────────────────────────
export function buildTradingInvestment(taggedIn) {
  const tagged = taggedIn.map(applyManualToTag);
  const rel = tagged.filter(t => t.trading_sub);
  const brokers = {};
  rel.filter(t => !['MF_SIP', 'MF_LUMPSUM', 'MF_REDEMPTION', 'DIVIDEND', 'IPO_APPLICATION', 'IPO_REFUND'].includes(t.trading_sub)).forEach(t => {
    const k = t.broker || (t.trading_sub === 'CLEARING_CREDIT' ? 'NSE/BSE CLEARING' : t.trading_sub === 'CHARGES' ? 'DEMAT / DP' : 'OTHER');
    if (!brokers[k]) brokers[k] = { broker: k, deposits_count: 0, deposits_total: 0, withdrawals_count: 0, withdrawals_total: 0, charges_count: 0, charges_total: 0, transaction_count: 0, last_date: '' };
    const b = brokers[k];
    b.transaction_count += 1; b.last_date = t.date;
    if (t.trading_sub === 'CHARGES') { b.charges_count += 1; b.charges_total += t.amount; }
    else if (t.dir === 'DR') { b.deposits_count += 1; b.deposits_total += t.amount; }
    else { b.withdrawals_count += 1; b.withdrawals_total += t.amount; }
  });
  const brokerRows = Object.values(brokers).map(b => ({ ...b, deposits_total: round2(b.deposits_total), withdrawals_total: round2(b.withdrawals_total), charges_total: round2(b.charges_total), net_bank_outflow: round2(b.deposits_total + b.charges_total - b.withdrawals_total) }));
  const pick = sub => rel.filter(t => t.trading_sub === sub);
  const rows = l => l.map(t => ({ txn_id: t.txn_id, date: t.date, description: t.description, amount: t.amount, direction: t.dir === 'CR' ? 'CREDIT' : 'DEBIT', broker: t.broker || '' }));
  const mfInv = [...pick('MF_SIP'), ...pick('MF_LUMPSUM')];
  const out = sum(rel.filter(t => t.dir === 'DR'), t => t.amount);
  const inn = sum(rel.filter(t => t.dir === 'CR'), t => t.amount);
  return {
    detected: rel.length > 0,
    broker_summary: brokerRows.sort((a, b) => b.transaction_count - a.transaction_count),
    trading_deposits: { count: pick('TRADING_DEPOSIT').length, total: round2(sum(pick('TRADING_DEPOSIT'), t => t.amount)) },
    trading_withdrawals: { count: pick('TRADING_WITHDRAWAL').length, total: round2(sum(pick('TRADING_WITHDRAWAL'), t => t.amount)) },
    clearing_credits: { count: pick('CLEARING_CREDIT').length, total: round2(sum(pick('CLEARING_CREDIT'), t => t.amount)) },
    charges: { count: pick('CHARGES').length, total: round2(sum(pick('CHARGES'), t => t.amount)), transactions: rows(pick('CHARGES')) },
    mf_investments: { count: mfInv.length, total: round2(sum(mfInv, t => t.amount)), sip_count: pick('MF_SIP').length },
    mf_redemptions: { count: pick('MF_REDEMPTION').length, total: round2(sum(pick('MF_REDEMPTION'), t => t.amount)) },
    ipo_applications: { count: pick('IPO_APPLICATION').length, total: round2(sum(pick('IPO_APPLICATION'), t => t.amount)), refunds_total: round2(sum(pick('IPO_REFUND'), t => t.amount)), transactions: rows([...pick('IPO_APPLICATION'), ...pick('IPO_REFUND')]) },
    dividends: { count: pick('DIVIDEND').length, total: round2(sum(pick('DIVIDEND'), t => t.amount)), transactions: rows(pick('DIVIDEND')) },
    total_outflow: round2(out),
    total_inflow: round2(inn),
    net_bank_cash_movement: round2(inn - out),
    transaction_ids: rel.map(t => t.txn_id),
    note: 'Net bank cash movement = money received from trading/investment platforms minus money sent to them, as seen on this bank statement. It is NOT trading profit or loss - that cannot be determined from a bank statement. Investment debits are never counted as EMI obligations.',
  };
}

// ─────────────────────────────────────────────────────────────────────────
// BANKING BEHAVIOUR (Part 6): day-weighted balances, channel mix, balance
// before/after EMI and large transactions.
// ─────────────────────────────────────────────────────────────────────────
export function buildBankingSummary(taggedIn, { emiIds = new Set(), thresholds = [1000, 5000, 10000] } = {}) {
  const tagged = taggedIn.filter(t => t.d).sort(byTime);
  const withBal = tagged.filter(t => t.balance !== null && t.balance !== undefined);
  // End-of-day balance per calendar date (last transaction of the day),
  // carried forward over days with no transactions.
  const eod = new Map();
  withBal.forEach(t => eod.set(t.d.getTime(), t.balance));
  const days = [];
  if (withBal.length) {
    const start = withBal[0].d, end = withBal[withBal.length - 1].d;
    const firstBal = withBal[0].balance - (withBal[0].credit || 0) + (withBal[0].debit || 0);
    let cur = firstBal;
    for (let x = new Date(start); x <= end; x = new Date(x.getFullYear(), x.getMonth(), x.getDate() + 1)) {
      if (eod.has(x.getTime())) cur = eod.get(x.getTime());
      days.push({ d: new Date(x), balance: cur });
    }
  }
  const monthsMap = {};
  days.forEach(dd => { const k = monthKey(dd.d); if (!monthsMap[k]) monthsMap[k] = { key: k, label: monthLabel(dd.d), days: 0, sum: 0, min: Infinity, low: {} }; const m = monthsMap[k]; m.days += 1; m.sum += dd.balance; m.min = Math.min(m.min, dd.balance); thresholds.forEach(th => { if (dd.balance < th) m.low[th] = (m.low[th] || 0) + 1; }); });
  const monthly_balances = Object.values(monthsMap).sort((a, b) => (a.key < b.key ? -1 : 1)).map(m => {
    const inM = withBal.filter(t => monthKey(t.d) === m.key);
    const first = inM[0];
    return { month: m.label, opening_balance: first ? round2(first.balance - (first.credit || 0) + (first.debit || 0)) : null, closing_balance: inM.length ? round2(inM[inM.length - 1].balance) : null, average_daily_balance: round2(m.sum / m.days), min_eod_balance: round2(m.min), ...Object.fromEntries(thresholds.map(th => [`days_below_${th}`, m.low[th] || 0])) };
  });
  const channel = {};
  tagged.forEach(t => { const k = `${t.channel}|${t.dir}`; if (!channel[k]) channel[k] = { channel: t.channel, direction: t.dir === 'CR' ? 'IN' : 'OUT', count: 0, total: 0 }; channel[k].count += 1; channel[k].total += t.amount; });
  const amounts = tagged.map(t => t.amount).sort((a, b) => a - b);
  const median = amounts.length ? amounts[Math.floor(amounts.length / 2)] : 0;
  const largeCut = Math.max(50000, median * 5);
  const major = tagged.filter(t => emiIds.has(t.txn_id) || t.amount >= largeCut).map(t => ({
    txn_id: t.txn_id, date: t.date, description: t.description, type: emiIds.has(t.txn_id) ? 'EMI DEBIT' : t.dir === 'CR' ? 'LARGE CREDIT' : 'LARGE DEBIT',
    debit: t.debit || 0, credit: t.credit || 0,
    balance_before: t.balance === null ? null : round2(t.balance - (t.credit || 0) + (t.debit || 0)),
    balance_after: t.balance,
    thin_buffer: t.balance !== null && t.dir === 'DR' && t.balance < 1000,
  }));
  return {
    average_daily_balance: days.length ? round2(sum(days, x => x.balance) / days.length) : 0,
    min_eod_balance: days.length ? round2(Math.min(...days.map(x => x.balance))) : 0,
    calendar_days: days.length,
    eod_low_balance_days: thresholds.map(th => ({ threshold: th, days: days.filter(x => x.balance < th).length })),
    monthly_balances,
    channel_summary: Object.values(channel).map(c => ({ ...c, total: round2(c.total) })).sort((a, b) => b.total - a.total),
    large_transaction_threshold: round2(largeCut),
    major_transactions: major,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// RECONCILIATION (Part 9 #12): every rupee lands in exactly one primary
// category; category totals must add back to statement totals.
// ─────────────────────────────────────────────────────────────────────────
export function buildReconciliation(allTxns, summary) {
  const byCat = {};
  allTxns.forEach(t => { const k = t.primary_category || 'UNCLASSIFIED'; if (!byCat[k]) byCat[k] = { category: k, section: t.report_section || '', count: 0, credit: 0, debit: 0 }; byCat[k].count += 1; byCat[k].credit += Number(t.credit) || 0; byCat[k].debit += Number(t.debit) || 0; });
  const rows = Object.values(byCat).map(r => ({ ...r, credit: round2(r.credit), debit: round2(r.debit) })).sort((a, b) => (b.credit + b.debit) - (a.credit + a.debit));
  const catCredit = round2(sum(rows, r => r.credit)), catDebit = round2(sum(rows, r => r.debit));
  let breaks = 0;
  for (let i = 1; i < allTxns.length; i++) {
    const p = allTxns[i - 1], t = allTxns[i];
    if (p.balance === undefined || t.balance === undefined || p.balance === null || t.balance === null) continue;
    const expected = round2((Number(p.balance) || 0) + (Number(t.credit) || 0) - (Number(t.debit) || 0));
    if (Math.abs(expected - (Number(t.balance) || 0)) > 1) breaks += 1;
  }
  const expectedClosing = round2((summary.opening_balance || 0) + (summary.total_credits || 0) - (summary.total_debits || 0));
  return {
    rows,
    category_total_credit: catCredit,
    category_total_debit: catDebit,
    statement_total_credit: round2(summary.total_credits || 0),
    statement_total_debit: round2(summary.total_debits || 0),
    credit_difference: round2(catCredit - (summary.total_credits || 0)),
    debit_difference: round2(catDebit - (summary.total_debits || 0)),
    expected_closing_balance: expectedClosing,
    reported_closing_balance: round2(summary.closing_balance || 0),
    closing_difference: round2(expectedClosing - (summary.closing_balance || 0)),
    balance_chain_breaks: breaks,
    reconciled: Math.abs(catCredit - (summary.total_credits || 0)) < 1 && Math.abs(catDebit - (summary.total_debits || 0)) < 1,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// FINAL ANALYST ASSESSMENT (Part 8) - four lists an underwriter acts on.
// Never an approval or rejection.
// ─────────────────────────────────────────────────────────────────────────
export function buildAnalystAssessment(r) {
  const ca = r.credit_assessment || {};
  const inc = r.income_analysis || {};
  const led = (r.emi_ledger && r.emi_ledger.summary) || {};
  const bank = r.banking_summary || {};
  const tr = r.trading_investment || {};
  const ff = r.fund_flow || { counts: {} };
  const findings = r.cashout_patterns || [];
  const pos = [], att = [], risk = [], verify = [];

  if (inc.detected) {
    if (['SALARY_KEYWORD_IN_NARRATION', 'MANUAL_RECLASSIFICATION', 'SALARY_ACCOUNT_EMPLOYER_CREDIT'].includes(inc.basis)) pos.push(`Salary identified from ${inc.employer || 'employer'} credits (${inc.salary_date || 'date varies'}), 3-month average ${fmt(inc.avg_3m)}.`);
    else att.push(`Recurring credit from ${inc.employer || 'one source'} used as income, but the narration does not say SALARY - confirm with salary slips.`);
    if (inc.consistency === 'CONSISTENT') pos.push('Monthly salary amount is consistent.');
    if (inc.delays && inc.delays.length) att.push(`Salary credited late in ${inc.delays.length} month(s): ${inc.delays.map(d => `${d.month} (+${d.delay_days}d)`).join(', ')}.`);
    if (inc.variations && inc.variations.length) att.push(`Salary changed by more than 10% in ${inc.variations.length} month(s): ${inc.variations.map(v => `${v.month} ${v.change_pct > 0 ? '+' : ''}${v.change_pct}%`).join(', ')}.`);
    if (inc.split_months && inc.split_months.length) att.push(`Salary split into 2+ credits in ${inc.split_months.length} month(s) - income uses the monthly total.`);
    if (inc.missing_months && inc.missing_months.length) att.push(`No salary credit in: ${inc.missing_months.join(', ')}.`);
    (inc.reversals || []).forEach(x => { risk.push(`Salary of ${fmt(x.amount)} on ${x.salary_date} appears reversed on ${x.reversal_date}.`); verify.push({ ref: 'SALARY', date: x.reversal_date, amount: x.amount, description: x.reversal_description, reason: 'Possible salary reversal' }); });
  } else att.push('No salary pattern identified - income is estimated from average credits and must be verified.');

  if ((ca.foir_estimate || 0) >= 50) risk.push(`FOIR ~${ca.foir_estimate}% (EMI ${fmt(ca.total_emi_burden)} vs income ${fmt(ca.estimated_monthly_income)}).`);
  else if ((ca.foir_estimate || 0) >= 30) att.push(`FOIR ~${ca.foir_estimate}% - moderate existing obligations.`);
  else if (ca.estimated_monthly_income > 0) pos.push(`FOIR ~${ca.foir_estimate || 0}% on obligations visible in the statement.`);

  if (led.obligations && !led.confirmed_bounce_events) pos.push(`${led.obligations} EMI obligation(s) serviced with no confirmed bounces in the statement.`);
  if (led.recovered) att.push(`${led.recovered} bounced instalment(s) later recovered (avg ${led.avg_days_to_recover} day(s) to recover).`);
  if (led.not_recovered) risk.push(`${led.not_recovered} bounced instalment(s) with no recovery seen in the statement.`);
  if (led.suspected_failures) att.push(`${led.suspected_failures} EMI debit(s) landed later than the usual date - possible first-presentment failure (not bank-confirmed).`);
  ((r.emi_ledger && r.emi_ledger.rows) || []).filter(x => x.final_status === 'BOUNCED - NOT RECOVERED IN STATEMENT').forEach(x => verify.push({ ref: 'EMI', date: x.failed_debit.split(', ')[0], amount: x.emi_amount, description: `${x.lender} ${x.due_month} instalment`, reason: 'Bounce with no recovery - confirm current status with lender/CIBIL' }));
  (r.emi_obligations || []).filter(o => o.probable_charges || o.one_time_repayment).forEach(o => verify.push({ ref: 'EMI', date: o.first_seen, amount: o.amount, description: `${o.party} recurring ${fmt(o.amount)}`, reason: o.charge_note }));
  (r.emi_payment_grid || []).filter(o => o.missed_count >= 2).forEach(o => att.push(`${o.party}: ${o.missed_count} month(s) with no payment seen - loan closed or payment stopped?`));

  if (bank.average_daily_balance !== undefined) {
    if (ca.total_emi_burden > 0 && bank.average_daily_balance >= ca.total_emi_burden) pos.push(`Average daily balance ${fmt(bank.average_daily_balance)} covers the monthly EMI burden.`);
    else if (ca.total_emi_burden > 0) att.push(`Average daily balance ${fmt(bank.average_daily_balance)} is below the monthly EMI burden ${fmt(ca.total_emi_burden)}.`);
    const low = (bank.eod_low_balance_days || []).find(x => x.threshold === 1000);
    if (low && low.days > 0) att.push(`${low.days} day(s) ended with balance below Rs.1,000.`);
    (bank.major_transactions || []).filter(m => m.thin_buffer && m.type === 'EMI DEBIT').slice(0, 3).forEach(m => att.push(`Balance after EMI on ${m.date} was ${fmt(m.balance_after)} (thin buffer).`));
  }
  if ((r.positive_signals || []).some(p => p.type === 'EPF')) pos.push('EPF contributions visible.');
  (r.watchlist || []).filter(w => w.type === 'PF_WITHDRAWAL').forEach(w => { att.push(`Provident fund withdrawal of ${fmt(w.amount)} on ${w.date} - retirement savings being drawn down; ask why.`); verify.push({ ref: 'PF', date: w.date, amount: w.amount, description: w.description, reason: 'PF withdrawal - confirm purpose (loan closure / emergency)' }); });
  if ((r.positive_signals || []).some(p => p.type === 'INSURANCE_PREMIUM')) pos.push('Insurance premiums paid regularly.');
  if (tr.mf_investments && tr.mf_investments.sip_count >= 2) pos.push(`Regular SIP investments (${tr.mf_investments.sip_count} debits).`);
  if (tr.detected && (tr.trading_deposits.count || tr.trading_withdrawals.count)) att.push(`Trading activity: ${fmt(tr.total_outflow)} sent to and ${fmt(tr.total_inflow)} received from trading/investment platforms (net ${fmt(tr.net_bank_cash_movement)}); profit or loss cannot be determined from the statement.`);

  const cd = r.cash_deposits || {};
  if (cd.detected) att.push(`${cd.transaction_count} cash deposit(s) totalling ${fmt(cd.total_amount)} - source not traceable.`);
  if (r.small_loan_disbursals && r.small_loan_disbursals.frequent) risk.push(`Multiple app-loan disbursals (${r.small_loan_disbursals.disbursal_count}) - possible loan stacking.`);
  (r.risk_flags || []).filter(f => f.type === 'GAMBLING').slice(0, 1).forEach(() => risk.push('Gambling / betting platform transactions present.'));
  (r.risk_flags || []).filter(f => f.type === 'LARGE_CREDIT_INFLOW').forEach(f => verify.push({ ref: 'CREDIT', date: f.date, amount: f.amount, description: f.description.replace(/^.*?: /, ''), reason: 'Large one-time credit - possible undisclosed loan disbursal' }));

  const ws = ff.wallet_summary || [];
  const walletLoads = sum(ws, w => w.loads_total), walletPay = sum(ws, w => w.payouts_total);
  if (walletLoads + walletPay >= 10000) att.push(`Wallet activity: ${fmt(walletLoads)} loaded, ${fmt(walletPay)} received from wallets/payout platforms.`);
  const ms = (ff.merchant_summary || []).filter(m => m.type === 'PAYMENT AGGREGATOR');
  if (ms.length) att.push(`Merchant settlement credits: ${fmt(sum(ms, m => m.total))} from ${ms.map(m => m.source).join(', ')}.`);
  findings.filter(f => f.confidence === 'HIGH').forEach(f => risk.push(`[${f.finding_id}] ${f.pattern_type}: ${f.observation}`));
  findings.filter(f => f.confidence === 'MEDIUM').forEach(f => att.push(`[${f.finding_id}] ${f.pattern_type}: ${f.observation}`));
  findings.filter(f => f.confidence !== 'LOW').forEach(f => verify.push({ ref: f.finding_id, date: f.date, amount: Math.max(f.debit_total, f.credit_total), description: `${f.pattern_type} - ${f.counterparty}`, reason: f.verification }));
  if (!findings.some(f => f.confidence !== 'LOW')) pos.push('No medium/high fund-rotation or card-monetisation pattern found.');

  const rec = r.reconciliation;
  if (rec && !rec.reconciled) att.push('Category totals do not reconcile to statement totals - check parsing.');
  if (rec && rec.balance_chain_breaks > 0) att.push(`${rec.balance_chain_breaks} row(s) where the running balance does not follow from the previous row - possible parsing gap; verify against the PDF.`);

  return {
    positive_indicators: pos,
    attention_required: att,
    potential_risk_indicators: risk,
    manual_verification: verify,
    disclaimer: 'Automated bank-statement screen. It does not approve or reject a loan. Patterns are inferred from bank-side transactions only; the card, wallet and merchant legs are not visible and need the customer\'s credit card statement, wallet statement or merchant settlement records to confirm.',
  };
}
