// bankBehaviour.js - client-side bank-statement behaviour detector (no API).
import * as pdfjsLib from 'pdfjs-dist';
import { analyzeFundFlows, buildEmiLedger, buildIncomeAnalysis, buildTradingInvestment, buildBankingSummary, buildReconciliation, buildAnalystAssessment, DEFAULT_FUND_FLOW_CONFIG } from './bsaUnderwriting';
pdfjsLib.GlobalWorkerOptions.workerSrc = `${process.env.PUBLIC_URL}/pdf.worker.min.mjs`;

const DICT = {
  brokers: ['ZERODHA','GROWW','UPSTOX','ANGEL ONE','ANGEL BROKING','ANGELONE','ICICI DIRECT','ICICIDIRECT','IDIRECT','I DIRECT','HDFC SEC','HDFC SECURITIES','HDFCSEC','KOTAK SEC','KOTAK SECURITIES','MOTILAL','SHAREKHAN','5PAISA','IIFL SEC','IIFL SECURITIES','PAYTM MONEY','DHAN','FYERS','ALICEBLUE','EDELWEISS','NUVAMA','SAMCO','NSE CLEARING','NSCCL','ICCL','INDIAN CLEARING','NSE CM','NSE FO','BSE LTD',
    // Broader consumer/full-service trading platform coverage - SEBI's
    // registered-broker list runs into the thousands, so this can never be
    // complete on its own (see BROKER_FALLBACK_HINTS below for the catch-all).
    'CHOICE BROKING','ANAND RATHI','GEOJIT','VENTURA','MASTERTRUST','JAINAM','TRADESMART','DEFINEDGE','FINVASIA','SHOONYA','M.STOCK','MSTOCK','INDMONEY','SHARE.MARKET','JM FINANCIAL','PRABHUDAS LILLADHER','RELIGARE','SMC GLOBAL','ASHIKA','MARWADI','TRUSTLINE'],
  // GROWW, PAYTM MONEY and INDMONEY are dual-purpose - already in
  // DICT.brokers because the same platform does both equity trading and
  // MF/SIP investing. That overlap is deliberate (see isMutualFundTxn()
  // below for how a transaction on one of those platforms gets
  // disambiguated) - don't remove them from DICT.brokers. AMC names
  // (HDFC MUTUAL FUND, SBI MF, etc.) are MF-only and always tag as mutual
  // fund activity.
  mutualFundPlatforms: ['ZERODHA COIN', 'COIN BY ZERODHA', 'GROWW', 'KUVERA', 'ETMONEY', 'PAYTM MONEY', 'INDMONEY', 'SCRIPBOX', 'FUNDSINDIA', 'ANGEL BEE', 'MFCENTRAL', 'CAMS', 'KFINTECH', 'KARVY MF',
    'HDFC MUTUAL FUND', 'HDFC MF', 'SBI MUTUAL FUND', 'SBI MF', 'ICICI PRUDENTIAL MF', 'ICICI PRU MF', 'AXIS MUTUAL FUND', 'AXIS MF', 'NIPPON INDIA MF', 'KOTAK MF', 'ADITYA BIRLA SUN LIFE', 'UTI MUTUAL FUND', 'UTI MF', 'FRANKLIN TEMPLETON', 'MIRAE ASSET MF', 'DSP MUTUAL FUND', 'TATA MUTUAL FUND', 'QUANT MUTUAL FUND', 'PPFAS', 'PARAG PARIKH'],
  posAggregators: ['RAZORPAY','PINE LABS','PINELABS','MSWIPE','EZETAP','BHARATPE','BHARAT PE','PAYTM POS','PHONEPE MERCHANT','INNOVITI','MOSAMBEE','WORLDLINE','POS SETTLEMENT','MERCHANT SETTLEMENT','CARD SETTLEMENT','CASH @ POS','CC FUNDING','PAYU','CCAVENUE','CASHFREE','BILLDESK MERCHANT'],
  returnWords: ['ECS RTN','ECS RETURN','NACH RTN','NACH RETURN','INWARD RTN','INW RTN','I/W RETURN','O/W RETURN','CHQ RETURN','CHEQUE RETURN','CHQ RTN','DISHONOUR','DISHONOR','INSUFFICIENT','UNPAID','RETURN UNPAID','BOUNCE','ACH RTN','ACH RETURN','MANDATE FAIL','DR RETN','ACH RETN'],
  chargeWords: ['RETURN CHARGES','RETURN CHARGE','RTN CHRG','RTN CHARGES','RET CHRG','RET CHARGES','RETURN CHG','RTN CHG','INW CHQ RTN','ECS RET','NACH RET','ACH RET CHRG','PENAL CHARGES','CHEQUE RETURN CHARGE','I/W CHQ RTN CHG'],
  lenders: ['KREDITBEE','KREDIT BEE','KRAZYBEE','NAVI','LAZYPAY','LAZY PAY','MONEYTAP','MONEY TAP','CASHE','EARLYSALARY','EARLY SALARY','FIBE','KISSHT','PAYSENSE','PAY SENSE','SMARTCOIN','SMART COIN','STASHFIN','STASH FIN','MPOKKET','M POKKET','SLICE','BRANCH INTERNATIONAL','BRANCH PAYMENTS','BRANCHAPP','DHANI','RUPEEREDEE','TRUEBALANCE','TRUE BALANCE','AVAIL FINANCE','BHARAT LOAN','LOANTAP','LOAN TAP','POCKETCASH','KREDITONE','ZESTMONEY','ZEST MONEY','KISETSU','KISETSU SAISON','RESPO FINANCIAL','RESPO','INCRED FINANCE','INCRED','AMAZON PAY LATER',
    // Mainstream traditional NBFCs - previously missing, which left every
    // recurring EMI auto-debit to one of these completely undetected (see
    // BAJAJ FINANCE confirmed bug: neither "BAJAJ_AUTO_CD" nor
    // "AD~1ADBAJAJFINNEW~" matched anything here before this list existed).
    // NOTE for whoever next edits this list: any entry whose first word is
    // ALSO a private-sector bank name (see DICT.banks) needs that word added
    // to GENERIC_ROOT_STOPWORDS below - see the MAHINDRA FINANCE / "Kotak
    // Mahindra Bank" collision comment there. A hypothetical future "KOTAK
    // ..." lender entry would carry the exact same risk (KOTAK is already a
    // bank name) - no such entry exists today, so no stopword is needed yet.
    'BAJAJ FINANCE','BAJAJ FINSERV','HDB FINANCIAL','TATA CAPITAL','L&T FINANCE','LNT FINANCE','MAHINDRA FINANCE','CHOLAMANDALAM','CHOLA FINANCE','SUNDARAM FINANCE','MUTHOOT FINANCE','IIFL FINANCE','POONAWALLA FINCORP','AU FINANCE','PIRAMAL FINANCE','HERO FINCORP','SBI CARD',
    // 2026-12 (real Axis statement): narration spellings that glue/truncate the lender name.
    'HEROFINC','AKARA CAPITAL','AKARACAP','VIVIFI','EARLYSALAR','FLEXSALARY',
    // 2026-12 (real HDFC statement): Innofin Solutions (Kissht), Moneyview.
    'INNOFIN','MONEYVIEW','MONEY VIEW',
    // 2026-12 (real HSBC statement): ECS-<ORIGINATOR> glues the name.
    'SMFG INDIA CREDIT','SMFGINDIACREDIT','L&TFINANCE','UNIFINZ','LTCV CREDIT'],
  wallets: ['PAYTM WALLET','PHONEPE WALLET','AMAZON PAY','AMAZONPAY','MOBIKWIK','FREECHARGE','OLA MONEY','OLAMONEY','AIRTEL MONEY','JIO MONEY','JIOMONEY','SLICE WALLET'],
  // Apps customers route a credit-card bill payment through rather than
  // paying the bank/card-issuer directly. Distinct category from
  // DICT.wallets (top-ups/reversals) even though some app names overlap -
  // categorizeTxn() tags these CREDIT_CARD_BILL_PAYMENT specifically.
  // 'CRED' is deliberately NOT in this list as a bare substring - see
  // CRED_APP_RE below for why.
  billPaymentApps: ['PAYZAPP', 'MOBIKWIK', 'AMAZON PAY', 'FREECHARGE'],
  // Wallet/fintech platforms relevant to the card-cash-out detector
  // (detectCardCashoutPatterns) specifically - overlaps DICT.wallets and
  // DICT.lenders/billPaymentApps by design (e.g. SLICE, AMAZON PAY): a
  // lender-disbursal match and a wallet-cashout match are different
  // findings from the same narration, and both are meant to fire. 'CRED'
  // is deliberately NOT in this list either - see CRED_APP_RE below.
  walletPlatforms: ['PAYZAPP', 'MOBIKWIK', 'PAYTM', 'PHONEPE', 'AMAZON PAY', 'FREECHARGE', 'AIRTEL PAYMENTS BANK', 'JIOFINANCE', 'TATA NEU', 'SLICE'],
  // Services that specifically move money between a card and a bank
  // account (e.g. ESYCASH loads a bank account from a credit card for a
  // fee) - narrower and more direct a signal than the general wallet list
  // above. Generic "CASH"+"CARD"/"CARD TO BANK"/"CC TO BANK" phrasing is
  // matched separately in isCardCashTransferTxn() since it isn't a single
  // fixed keyword.
  cardCashTransferServices: ['ESYCASH'],
  forex: ['OCTAFX','OCTA FX','EXNESS','IQ OPTION','IQOPTION','OLYMP TRADE','OLYMPTRADE','BINOMO','ETORO','XM GLOBAL','FXTM','AVATRADE','AVA TRADE','FBS','FOREX','FX TRADING','CFD TRADING'],
  transferRails: ['IMPS','NEFT','RTGS','UPI','TFR','MMT','P2A','INFT'],
  gambling: ['DREAM11','DREAM 11','MPL','MY11CIRCLE','MY 11 CIRCLE','PAYTM FIRST GAMES','BALLEBAAZI','BETWAY','1XBET','RUMMY','POKERBAAZI','ADDA52','ADDA 52','JUNGLEE RUMMY','RUMMYCIRCLE'],
  gst: ['GST ', 'GSTN', 'GOODS AND SERVICE TAX', 'GST PAYMENT', 'GSTIN'],
  insurance: ['LIC ', 'LIC PREMIUM', 'HDFC LIFE', 'ICICI PRU', 'ICICI PRUDENTIAL', 'SBI LIFE', 'MAX LIFE', 'BAJAJ ALLIANZ', 'TATA AIA', 'STAR HEALTH', 'HDFC ERGO', 'RELIANCE GENERAL', 'PREMIUM PAYMENT'],
  epf: ['EPFO', 'EPF CONTRIBUTION', 'PROVIDENT FUND', 'PF CONTRIBUTION', 'PF TRF'],
  // 'EMI' and 'PLA' are deliberately NOT in this list as bare substrings -
  // see EMI_BARE_RE below for why (they collide with "PREMIUM" and
  // "MARKETPLACE" respectively).
  emiKeywords: ['ACH D', 'ACH DEBIT', 'ACH-DR', 'ACH DR', 'NACH DEBIT', 'NACH TRXN', 'NACH TRANSACTION', 'ECS DEBIT', 'LOAN INSTALLMENT', 'LOAN INSTALMENT', 'INSTALLMENT', 'INSTALMENT', 'STANDING INSTRUCTION', 'SI DEBIT',
    // 'AUTO_CD'/'AUTO CD' catch CMS-style auto-debit narrations
    // ("BAJAJ_AUTO_CD"); 'AD~' catches ICICI's "AD~1AD<LENDER>~<date>~<bank>"
    // standing-instruction format; 'LNPY' is literally in ICICI's own
    // statement legend ("LNPY - Linked loan payment") and was never added.
    'AUTO_CD', 'AUTO CD', 'AD~', 'LNPY'],
  salaryKeywords: ['SALARY', 'SAL CR', 'SAL-', 'SAL/', 'PAYROLL', 'CMS', 'SAL TRF', 'MONTHLY SALARY', 'WAGES'],
  atm: ['ATM', 'CASH WDL', 'CASH WITHDRAWAL', 'ATM WDL', 'ATW'],
  // Cash-deposit narrations vary a lot by bank ("BY CASH -<branch>", "CASH
  // DEP-Other", "CDM DEP", "CASH CR") but all indicate money entering the
  // account with no traceable source - a standard underwriting red flag
  // (RBI-aligned "unexplained cash deposit" category) distinct from a
  // regular bank-transfer credit.
  cashDeposit: ['BY CASH', 'CASH DEP', 'CASH DEPOSIT', 'CDM DEP', 'CASH CR', 'DEPOSIT BY CASH', 'CASH REMIT'],
  // Full names AND common short forms are both listed - detectBankName()
  // always keeps the longest match it finds, so having both present never
  // lets an abbreviation win over a fuller name that's also there; it just
  // means the abbreviation-only statements (many PSU banks print just
  // "PNB" / "SBI" on the letterhead, not the full name) still match.
  banks: [
    // Public sector banks
    'STATE BANK OF INDIA','SBI',
    'BANK OF INDIA','BOI',
    'BANK OF MAHARASHTRA',
    'CANARA BANK',
    'CENTRAL BANK OF INDIA',
    'INDIAN BANK',
    'INDIAN OVERSEAS BANK','IOB',
    'PUNJAB AND SIND BANK','PUNJAB & SIND BANK',
    'PUNJAB NATIONAL BANK','PNB',
    'UCO BANK',
    'UNION BANK OF INDIA','UNION BANK',
    'BANK OF BARODA','BOB',
    // Private sector banks
    'AXIS BANK',
    'BANDHAN BANK',
    'CSB BANK','CATHOLIC SYRIAN BANK',
    'CITY UNION BANK',
    'DCB BANK','DEVELOPMENT CREDIT BANK',
    'DHANLAXMI BANK','DHANALAKSHMI BANK',
    'FEDERAL BANK',
    'HDFC BANK','HDFC',
    'ICICI BANK','ICICI',
    'INDUSIND BANK',
    'IDFC FIRST BANK','IDFC BANK',
    'JAMMU AND KASHMIR BANK','JAMMU & KASHMIR BANK','J&K BANK',
    'KARNATAKA BANK',
    'KARUR VYSYA BANK',
    'KOTAK MAHINDRA BANK','KOTAK MAHINDRA','KOTAK',
    'NAINITAL BANK',
    'RBL BANK',
    'SOUTH INDIAN BANK',
    'TAMILNAD MERCANTILE BANK',
    'YES BANK',
    'IDBI BANK',
    // Foreign / small-finance banks already in scope
    'CITIBANK','CITI BANK','HSBC','STANDARD CHARTERED','DBS BANK',
    'AU SMALL FINANCE BANK','EQUITAS SMALL FINANCE','UJJIVAN SMALL FINANCE',
  ],
};

const up = s => (s || '').toUpperCase();
const has = (text, list) => list.find(k => up(text).includes(k));
// HSBC bills a bounce as "SVC CHG | Ach Ecs debit | INSUFFICIENT FUNDS |
// <mandate ref> | <bounce date>" the following month (Rs.275 + CGST/SGST
// rows). It carries the return word INSUFFICIENT but no charge word, so it
// was being counted as a bounce itself (real HSBC statement, 2026-12:
// 4 charge lines inflated 11 real bounces to 13).
const HSBC_BOUNCE_CHG_RE = /\bSVC\s*CHG\b.*\bINSUFFICIENT\b|\bCHG\b.*\bACH\s*ECS\s*DEBIT\b.*\bINSUFFICIENT\b/;
const isChargeDesc = text => has(text, DICT.chargeWords) || (HSBC_BOUNCE_CHG_RE.test(up(text)) ? 'SVC CHG' : undefined);
// Mandate / UMRN-style reference numbers (HSBC prints the same 10-digit
// reference on the ECS debit, its "ACH DR RETN" return and the later charge).
const refsOf = text => up(text).match(/\b\d{9,13}\b/g) || [];
const num = v => Number(v) || 0;
const round2 = n => Math.round(n * 100) / 100;

// Word-boundary matching for SHORT dictionary entries (2026-12 fix).
// Plain substring includes() produced real false positives:
//  - gambling 'MPL' inside "SAMPLE", "COMPLETE", "TEMPLE", "SIMPLE";
//  - lender 'NAVI' inside "NAVIN" (a common first name) and the city
//    "NAVI MUMBAI" - a salary credit from a Navi Mumbai employer, or from
//    someone named Navin, was excluded from income and counted as a loan
//    disbursal;
//  - lender 'BRANCH' (the Branch app) inside every "BY CASH - BRANCH"
//    cash-deposit narration (now 'BRANCH INTERNATIONAL' etc. in DICT).
// Multi-word and long entries stay plain substrings (distinctive enough).
const _wbCache = new Map();
const wordRe = k => { if (!_wbCache.has(k)) _wbCache.set(k, new RegExp(`(?:^|[^A-Z0-9])${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^A-Z0-9]|$)`)); return _wbCache.get(k); };
// Up to 5 characters needs a word boundary (NAVI, FIBE, SLICE, MPL, FBS);
// INCRED too ("INCREDIBLE"). 6+ letter brand tokens stay substrings so a
// glued narration still matches ("VIVIFIIN" -> VIVIFI).
const BOUNDARY_ALWAYS = new Set(['INCRED']);
const hasWordSafe = (text, list) => { const u = up(text); return list.find(k => ((k.trim().length <= 5 || BOUNDARY_ALWAYS.has(k.trim())) && !/\s/.test(k.trim()) ? wordRe(k.trim()).test(u) : u.includes(k))); };
const NAVI_CITY_RE = /NAVI\s*MUMBAI/;
const hasLender = text => { const hit = hasWordSafe(text, DICT.lenders); if (hit === 'NAVI' && NAVI_CITY_RE.test(up(text)) && !/NAVI\s*(?:FINSERV|LOANS?|TECH)/.test(up(text))) return undefined; return hit; };
const hasGambling = text => hasWordSafe(text, DICT.gambling);
const hasForex = text => hasWordSafe(text, DICT.forex);

// ICICI Direct's own narration ("iDirect trxn ... EBA/F&O Trade ...",
// "EBA//20260805181744") never contains "ICICI" anywhere - DICT.brokers'
// 'ICICI DIRECT'/'ICICIDIRECT' entries never match it, only the added
// 'IDIRECT' entry does. But some legs print as a BARE "EBA//..." rail code
// with no "iDirect" text at all - EBA is ICICI's own legend code for
// "Transaction on ICICI Direct". A bare 3-letter 'EBA' substring would be
// too promiscuous to add to DICT.brokers directly (risks matching
// unrelated narrations), so it's gated here to require the "/" that always
// follows it in every real EBA narration (EBA/F&O, EBA/EQ, EBA//<ref>).
const EBA_RAIL_RE = /EBA\//i;
// SEBI's registered-broker list runs into the thousands - DICT.brokers will
// never name all of them. Any narration containing one of these generic
// broker-industry words that ISN'T already a named match still counts as
// broker activity, tagged 'UNLISTED BROKER' rather than falling through to
// OTHER/UPI uncategorized. 'STOCK' is deliberately NOT in this list - it's
// too dangerous a bare substring on its own (see STOCK_HINT_RE below for
// why) and needs its own, stricter check.
const BROKER_FALLBACK_HINTS = ['SECURITIES', 'BROKING', 'CAPITAL MARKETS'];
// A plain substring match on 'STOCK' (the same style as the hints above)
// would false-positive on STOCKIST, LIVESTOCK, or a merchant/place name
// like "WOODSTOCK CAFE" - the same class of risk the INF transfer-rail fix
// addressed last session (INF inside INFY/CONFIRM). A word-boundary check
// alone (matching the INF_RAIL_RE pattern) already rules those three out,
// since "STOCK" there is glued inside a longer word with no boundary
// before it at all.
const STOCK_HINT_RE = /\bSTOCK\b/;
// Even word-bounded, a lone "STOCK" with nothing else around it ("STOCK",
// or "STOCK 500.00" once amounts are stripped) isn't company-name context -
// real broker narrations always pair it with other words ("XYZ STOCK
// BROKING", "ABC STOCK MARKETS"). Rather than try to enumerate every
// ordinary (non-broker) word that could legitimately sit next to "stock" -
// an unwinnable list, since real narrations are free text - this just
// requires STOCK to be part of a two-or-more-word phrase, matching what was
// asked: not a precise test, just enough to rule out a bare isolated hit.
function hasStockBrokerHint(desc) {
  const u = up(desc);
  if (!STOCK_HINT_RE.test(u)) return false;
  const words = u.split(/[^A-Z&]+/).filter(Boolean);
  return words.length > 1;
}
// isMutualFundTxn is defined further below, but referenced here safely -
// it's only ever CALLED later (once real transactions are being analyzed),
// never at module-evaluation time, so its declaration position doesn't
// matter. A dual-purpose platform (GROWW/PAYTM MONEY/INDMONEY) that
// disambiguates to mutual-fund activity is excluded from isBrokerTxn so
// the same transaction never double-counts in both stock_market_activity
// and mutual_fund_activity.
const isBrokerTxn = desc => (!!has(desc, DICT.brokers) || EBA_RAIL_RE.test(desc || '') || !!has(desc, BROKER_FALLBACK_HINTS) || hasStockBrokerHint(desc || '')) && !isMutualFundTxn(desc);
const brokerLabel = desc => has(desc, DICT.brokers) || (EBA_RAIL_RE.test(desc || '') ? 'ICICI DIRECT (EBA)' : null) || (has(desc, BROKER_FALLBACK_HINTS) ? 'UNLISTED BROKER' : null) || (hasStockBrokerHint(desc || '') ? 'UNLISTED BROKER' : null);
// Splits ICICI Direct activity into risk-relevant sub-types: F&O trades are
// a leveraged/derivatives signal, EQ margin calls are a distinct risk
// signal from a plain equity trade, and a bare "EBA//<ref>" with no
// trade-type suffix is just a net settlement transfer to/from the trading
// account, not a trade itself.
function detectBrokerSubType(desc) {
  const u = up(desc);
  if (u.includes('EBA/F&O') || u.includes('EBA/FNO')) return 'F&O';
  if (u.includes('EBA/EQ') && u.includes('MARGIN')) return 'MARGIN_CALL';
  if (u.includes('EBA/EQ')) return 'EQUITY';
  if (u.includes('EBA//')) return 'NET_SETTLEMENT';
  return 'OTHER';
}

// Mutual fund / SIP detection - a separate category from stock brokers.
// GROWW/PAYTM MONEY/INDMONEY are "dual-purpose": the same platform legally
// does both equity trading and MF/SIP investing, so a plain platform-name
// match alone can't tell which. Narration sub-text ("SIP"/"MF"/"MUTUAL
// FUND"/"COIN") disambiguates those, the same way detectBrokerSubType()
// splits F&O/EQUITY/MARGIN for ICICI Direct. AMC-only names (HDFC MUTUAL
// FUND, SBI MF, etc. - not present in DICT.brokers at all) always count as
// mutual fund activity regardless of sub-text.
const MF_SUBTEXT_RE = /\bSIP\b|\bMF\b|MUTUAL\s*FUND|\bCOIN\b/i;
// Confirmed real: ICICI's own NEFT settlement narration prints "ICICI
// PRUDENTIAL M F REDEMPTION POOL A/C..." - a space between every letter of
// the abbreviation, not "MF" as one token. That defeats BOTH the plain
// substring DICT.mutualFundPlatforms check (no entry there has a space in
// the middle of "MF") and the MF_SUBTEXT_RE word-boundary regex above,
// since neither ever expected the abbreviation itself to be spaced out.
// "S I P" is the same risk for SIP debits, per the same real-statement
// audit. Collapsed once here, called from every match site below, rather
// than duplicating the same regex three times and risking them drifting
// out of sync.
const SPACED_ABBREV_RE = /\bM\s+F\b|\bS\s+I\s+P\b/gi;
const normalizeSpacedAbbrev = desc => (desc || '').replace(SPACED_ABBREV_RE, m => m.replace(/\s+/g, ''));
function isMutualFundTxn(desc) {
  const d = normalizeSpacedAbbrev(desc);
  if (!has(d, DICT.mutualFundPlatforms)) return false;
  const isDualPurposePlatform = !!has(d, DICT.brokers);
  return isDualPurposePlatform ? MF_SUBTEXT_RE.test(d) : true;
}
const mutualFundLabel = desc => has(normalizeSpacedAbbrev(desc), DICT.mutualFundPlatforms) || null;
// Direction is the primary signal (a credit on a recognized MF platform is
// redemption proceeds - there's no other reason money flows FROM a mutual
// fund platform back to a bank account), narration text only distinguishes
// SIP from a one-off lumpsum purchase among debits.
function detectMfSubType(desc, isCredit) {
  if (isCredit) return 'REDEMPTION';
  return /\bSIP\b/i.test(normalizeSpacedAbbrev(desc)) ? 'SIP' : 'LUMPSUM';
}

// ICICI's own legend defines INFT ("Internal Fund Transfer (Within ICICI
// Bank)") as a DIFFERENT rail code from NEFT - self-transfer narrations
// using it were previously invisible to every transferRails-gated
// detector. INF ("Internet fund transfer in linked accounts") is also a
// distinct real code, but bare "INF" is a dangerous 3-letter substring to
// add to the plain includes()-based DICT.transferRails list (it would
// false-positive on "INFY"/"INFOSYS" as a transfer counterparty, or
// "CONFIRM"), so it's matched only as a whole word here instead.
const INF_RAIL_RE = /\bINF\b/;
const hasTransferRail = desc => has(desc, DICT.transferRails) || (INF_RAIL_RE.test(up(desc)) ? 'INF' : undefined);

// Shared self-transfer signal - originally local to runBehaviourDetectors'
// frequent_transfers grouping (as `selfRe`), hoisted here so detectSalary()
// and detectSecondaryIncome() can reuse the EXACT same check rather than a
// second, possibly-inconsistent one. Confirmed real: 7 credits narrated
// "Fund transfer INF/INFT/000081245209/Self" (varying amounts, Rs.29,697.58
// to Rs.1,00,000) were adopted as "salary" - partyKey() strips the literal
// word SELF as a stopword before grouping, so a holderTokens-name check
// alone (already used elsewhere) can't catch this shape: there's no
// account-holder name anywhere in the narration to match against, only the
// generic word "Self". Must be tested against the RAW description, before
// partyKey() has a chance to strip it away.
const SELF_TRANSFER_RE = /\b(SELF|OWN\s*A\/?C|OWN\s*ACCOUNT)\b/i;
const isSelfTransferTxn = desc => SELF_TRANSFER_RE.test(desc || '');

// The English word "Credit" contains "CRED" as a substring - a bare
// includes()-based match (the same style as the other billPaymentApps/
// walletPlatforms entries) would mistag any generic "Credit trxn ..."
// narration (extremely common across Indian bank statements, e.g. a plain
// self-transfer credit) as a CRED-app transaction. Same class of risk as
// INF_RAIL_RE/STOCK_HINT_RE above - gated to a whole word. The other app
// names (PAYZAPP, MOBIKWIK, etc.) are distinctive enough as bare
// substrings and don't need this.
const CRED_APP_RE = /\bCRED\b/;
const hasBillPaymentApp = desc => has(desc, DICT.billPaymentApps) || (CRED_APP_RE.test(up(desc)) ? 'CRED' : undefined);

// Same class of risk again, this time inside DICT.emiKeywords: a bare
// 'PLA' includes()-match collides with "...MARKETPLACE..." - confirmed
// real statement where 9 recurring Zepto grocery debits ("ZEPTO
// MARKETPLACE PRI") were misclassified as an EMI obligation purely because
// "MARKETPLACE" contains "PLA", with no actual lender or loan signal
// anywhere in the narration. Auditing the same list turned up a second,
// latent instance of the identical bug: bare 'EMI' matches "...PREMIUM..."
// (LIC/insurance premium debits, already their own DICT.insurance
// category) - not yet evidenced in a real statement, but the exact same
// substring-collision shape, fixed here alongside PLA rather than left for
// the next real-PDF round to rediscover separately.
// Underscore counts as a boundary too: Axis prints its own loan EMIs as
// "PPR181713740590_EMI_05-04-2026_..." (real statement, 2026-12).
const EMI_BARE_RE = /(?:^|[^A-Z0-9])(?:EMI|PLA)(?:[^A-Z0-9]|$)/;
// 'PDC' (post-dated cheque) only as a whole word - as a substring it matched
// "TGSPDCL" (Telangana electricity board) and turned power-bill payments
// into EMIs (real HDFC statement, 2026-12).
const PDC_RE = /(?:^|[^A-Z0-9])PDC(?:[^A-Z0-9]|$)/;
// HSBC prints mandate debits as "ECS-<ORIGINATOR> <ref>" (no ACH/NACH/EMI word).
const ECS_DASH_RE = /(?:^|[^A-Z0-9])ECS-[A-Z]/;
const hasEmiKeyword = desc => has(desc, DICT.emiKeywords) || (ECS_DASH_RE.test(up(desc)) ? 'ECS-' : undefined) || (up(desc).match(EMI_BARE_RE) || [])[0] || (PDC_RE.test(up(desc)) ? 'PDC' : undefined);

// Canonicalizes a lender name across the different narration styles the
// SAME lender prints under. Beyond the exact DICT.lenders phrase match,
// this also recognizes: (a) ICICI's "AD~1AD<LENDER>~<date>~<bank>" standing
// -instruction format via regex extraction, and (b) any known lender's
// first significant word appearing as a whole word elsewhere (so
// "BAJAJ_AUTO_CD" and "AD~1ADBAJAJFINNEW~06AUG26~ICIC" - two genuinely
// different narration styles for the same BAJAJ FINANCE auto-debit - group
// into ONE obligation instead of two separate under-threshold ones). Only
// used to canonicalize transactions that have ALREADY passed an EMI/lender
// keyword gate, so the broader word-root match doesn't risk pulling in
// unrelated transactions.
const AD_SI_RE = /AD~1AD([A-Z]+)~/;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\&]/g, '\\$&');
// A plain \b word-boundary regex does NOT fire between a letter and an
// underscore or tilde (both count as "word" characters in JS regex), so it
// would silently fail to match "BAJAJ" inside "BAJAJ_AUTO_CD" - real bank
// narrations glue lender names to adjoining tokens with exactly these
// characters, not just spaces. Treat any non-A-Z character as a boundary
// instead.
const rootBoundaryRe = root => new RegExp(`(?:^|[^A-Z])${escapeRe(root)}(?:[^A-Z]|$)`);
// A first-word root that is itself a common English word (not a distinctive
// brand token) is too dangerous to fuzzy-match on regardless of length -
// confirmed via "LOAN TAP" -> root "LOAN": ANY personal/home/business loan
// EMI narration contains the word "loan" somewhere, so without this
// exclusion virtually every non-fintech-app EMI in the country would get
// miscategorized as the "Loan Tap" BNPL app specifically. Same shape of
// risk for the other two-word entries below (a common adjective/noun paired
// with a finance suffix, e.g. "Money Tap", "Zest Money").
// AMAZON (root of "AMAZON PAY LATER") and BHARAT (root of "BHARAT LOAN")
// carry the same risk as the original eight: AMAZON.in shopping-merchant
// debits are far more common in a real account than Amazon Pay Later EMI
// debits, and BHARAT collides with Bharat Petroleum/Bharat Gas/BharatPe
// merchant-settlement narrations - all common, all unrelated to the
// "Bharat Loan" fintech lender.
// TATA is a closer call - it isn't itself a DICT.lenders root directly
// (BAJAJ FINANCE etc. added it as "TATA CAPITAL" in an earlier session,
// making TATA a root there too). Included here anyway: Tata Sky/Tata Play
// DTH recharges and Tata AIA insurance premiums are common recurring
// consumer debits sharing the same root, and any genuine Tata Capital EMI
// narration almost always spells out the full phrase (matched directly via
// DICT.lenders, untouched by this exclusion) or the AD~ standing
// -instruction format (handled by its own extractor) - so the fuzzy root
// match's added recall here is low relative to its false-positive risk.
// MAHINDRA (root of "MAHINDRA FINANCE") is the highest-impact of these:
// confirmed real statement where ordinary Zepto grocery debits routed
// "...Paymen/KOTAK MAHINDRA BANK" (the payee's own bank, not a lender) got
// folded into a fictitious MAHINDRA FINANCE EMI obligation. Kotak Mahindra
// Bank is one of India's largest private banks, so its name routinely
// appears as a payee's bank in UPI narrations across a large fraction of
// all statements - this isn't a rare edge case like the others above. The
// real "MAHINDRA FINANCE" lender phrase still matches directly via the
// exact-phrase DICT.lenders check in detectLenderName() (untouched by this
// exclusion) - only the fuzzy root fallback is affected.
// BRANCH (city-branch narrations) and NAVI ("NAVI MUMBAI", the name Navin) added 2026-12 - the exact-entry match in hasLender() still recognises the real apps.
const GENERIC_ROOT_STOPWORDS = new Set(['LOAN', 'MONEY', 'SMART', 'TRUE', 'EARLY', 'ZEST', 'LAZY', 'AVAIL', 'STASH', 'AMAZON', 'BHARAT', 'TATA', 'MAHINDRA', 'BRANCH', 'NAVI']);
const LENDER_ROOTS = DICT.lenders.map(l => ({ full: l, root: l.split(/\s+/)[0] })).filter(r => r.root.length >= 4 && !GENERIC_ROOT_STOPWORDS.has(r.root));
const LENDER_CANONICAL = { HEROFINC: 'HERO FINCORP', AKARACAP: 'AKARA CAPITAL', VIVIFI: 'VIVIFI (FLEXSALARY)', FLEXSALARY: 'VIVIFI (FLEXSALARY)', EARLYSALAR: 'EARLYSALARY (FIBE)', INNOFIN: 'INNOFIN SOLUTIONS (KISSHT)', SMFGINDIACREDIT: 'SMFG INDIA CREDIT', 'L&TFINANCE': 'L&T FINANCE', UNIFINZ: 'UNIFINZ CAPITAL', 'LTCV CREDIT': 'LTCV CREDIT', 'MONEY VIEW': 'MONEYVIEW', EARLYSALARY: 'EARLYSALARY (FIBE)', 'EARLY SALARY': 'EARLYSALARY (FIBE)', FIBE: 'EARLYSALARY (FIBE)' };
function detectLenderName(desc) {
  const known = hasLender(desc);
  if (known) return LENDER_CANONICAL[known] || known;
  const u = up(desc);
  // ICICI's "AD~1AD<LENDER><date>~<bank>" format glues the lender token
  // directly onto "AD" with no separator at all (e.g. "AD~1ADBAJAJFINNEW~"
  // has no boundary before "BAJAJ" either), so it's checked via extraction
  // + substring match BEFORE the generic root-boundary scan below, which
  // wouldn't find a boundary there.
  const adMatch = u.match(AD_SI_RE);
  if (adMatch) {
    const extracted = adMatch[1];
    const rootHit = LENDER_ROOTS.find(({ root }) => extracted.includes(root));
    return rootHit ? rootHit.full : extracted;
  }
  const rootHit = LENDER_ROOTS.find(({ root }) => rootBoundaryRe(root).test(u));
  if (rootHit) return rootHit.full;
  return null;
}

function partyKey(desc) {
  let s = up(desc);
  // Some banks (e.g. HSBC) glue the rail code straight onto its reference
  // number with no separator - "UPI20260715000339403" - so the \b-bounded
  // word list below never matches (no boundary between "I" and "2"). Strip
  // that form first, then fall through to the normal bounded-word pass.
  s = s.replace(/\b(IMPS|NEFT|RTGS|UPI|TFR|MMT|P2A)\d+/g, ' ');
  // Strip UPI VPA handles wholesale ("9160870767@ybl", "sathyabandaru5@axl")
  // BEFORE digit stripping. Stripping only the digit run first leaves the
  // bare PSP-bank-code suffix ("ybl"/"axl"/"ibl") behind as a stray word,
  // and that suffix varies transaction-to-transaction for the SAME real
  // counterparty (same person routing through different banks), so the
  // same party would otherwise fragment into different keys across their
  // own transaction history - breaking self-transfer, EMI-lender, and
  // repeat-party grouping continuity.
  s = s.replace(/[A-Z0-9.]+@[A-Z0-9]+/g, ' ');
  // NEFT/RTGS UTR-style reference tokens ("HDFCH00964097799",
  // "IN22614707086836", "IDFB6205M3636822") - letters glued to a long digit
  // run. Stripping only the digits left "HDFCH"/"IDFB" as fake name words
  // (real statement: employer came out as "HDFCH YASH TECHNOLOGIES").
  s = s.replace(/\b[A-Z]{2,6}\d[A-Z0-9]{7,}\b/g, ' ');
  s = s.replace(/\b(TRANSFER|CLEARING\s*CHEQUES?|IMPS|NEFT|RTGS|UPI|MMT|TFR|WDL|DEP|P2A|P2M|TO|FROM|BY|CR|DR|REF|RRN|TXN|UTR|CMS|ME|SELF|OWN|ACCOUNT|ACCT|AC|A\/C)\b/g, ' ');
  s = s.replace(/[0-9]{4,}/g, ' '); s = s.replace(/[^A-Z ]/g, ' '); s = s.replace(/\s+/g, ' ').trim();
  return s.split(' ').filter(w => w.length > 2).slice(0, 3).join(' ');
}
// MUST use parseDateFlexible, never the native Date constructor directly -
// JS's Date parser silently misreads dot-separated dates (treats
// "09.04.2026" as if it were slash-formatted and swaps day/month, and
// rejects "31.10.2025" outright as an invalid month "31"). Every bank that
// prints DD.MM.YYYY with dots (ICICI included) would silently corrupt every
// days-between comparison - bounce/charge pairing, round-trip pairing -
// without ever throwing an error to reveal it.
function daysBetween(a, b) { const da = parseDateFlexible(a), db = parseDateFlexible(b); if (!da || !db) return 999; return Math.abs((da - db) / 86400000); }

const MON = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 };
function parseDateFlexible(str) {
  if (!str) return null;
  const s = String(str).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) {
    let [, d, mo, y] = m;
    y = y.length === 2 ? (+y > 50 ? '19' + y : '20' + y) : y;
    return new Date(+y, +mo - 1, +d);
  }
  m = s.match(/^(\d{1,2})[-\s]([A-Za-z]{3})[-\s]?(\d{2,4})$/);
  if (m) {
    let [, d, mon, y] = m;
    const mi = MON[mon.slice(0, 3).toLowerCase()];
    if (mi === undefined) return null;
    y = y.length === 2 ? (+y > 50 ? '19' + y : '20' + y) : y;
    return new Date(+y, mi, +d);
  }
  return null;
}
const monthLabel = d => d ? d.toLocaleDateString('en-GB', { month: 'short', year: '2-digit' }).replace(' ', '-') : '';
// Sorts an array of raw date STRINGS (whatever format the bank prints -
// DD.MM.YYYY, DD/MM/YYYY, DD-MMM-YYYY) chronologically, by parsing each
// through parseDateFlexible before comparing. A plain .sort() on the raw
// strings (what every first_seen/last_seen computation used before this)
// sorts by the DAY digit first, which is essentially arbitrary with
// respect to real chronological order - "02.01.2026" (2 Jan) string-sorts
// BEFORE "08.12.2025" (8 Dec) even though Dec 2025 is five weeks earlier.
// Found via building the EMI payment grid: an obligation's real first
// payment (Nov 2025) was being reported as starting in Jan 2026 because
// of this. Returns the ORIGINAL strings, just correctly ordered - display
// stays in whatever format the source used.
function sortDateStrings(dateStrs) {
  return [...dateStrs].sort((a, b) => {
    const da = parseDateFlexible(a), db = parseDateFlexible(b);
    if (!da || !db) return 0;
    return da - db;
  });
}
const monthSortKey = d => d ? d.getFullYear() * 12 + d.getMonth() : -1;

function isCardCashTransferTxn(desc) {
  if (has(desc, DICT.cardCashTransferServices)) return true;
  const u = up(desc);
  if (u.includes('CARD TO BANK') || u.includes('CC TO BANK')) return true;
  return u.includes('CASH') && u.includes('CARD');
}

// detectCardCashoutPatterns() (2026-09 legacy, 7 sub-patterns) was
// replaced in 2026-12 by the evidence-scored fund-flow engine in
// bsaUnderwriting.js (analyzeFundFlows). Each legacy sub-pattern maps to a
// new pattern family there: CARD_CASHOUT_SUSPECTED -> CARD_CASHOUT_SUSPECTED
// (fee-shrunk wallet return leg), MATCHED_ROUND_TRIP -> MATCHED_ROUND_TRIP
// (now requires a related counterparty or repetition), CREDIT_THEN_CASH_
// WITHDRAWAL -> CARD_CASHOUT_SUSPECTED / UNUSUAL_FUND_MOVEMENT,
// REPEATED_SAME_PARTY_CREDITS -> unchanged name, AGGREGATED_LIMIT_MATCH ->
// AGGREGATED_CREDIT_PATTERN, CREDIT_FUNDS_CC_REPAYMENT -> CARD_CASHOUT_
// SUSPECTED only when the funding credit is a wallet/merchant/payout
// credit. POST_MERCHANT_CREDIT (timing-only, no amount link) is now a
// supporting indicator inside wallet findings, never a finding on its own -
// the spec forbids flagging on timing/amount coincidence alone.

// Mutual fund / SIP / redemption activity - mirrors stock_market_activity's
// shape (detected/transaction_count/total_invested/total_withdrawn-style
// totals, a per-platform rollup, per-transaction sub_type). SIP obligations
// are grouped the same way detectEmiObligations groups lender debits: same
// platform + same (rounded) amount, >=2 occurrences - a real SIP is a fixed
// amount debited on a recurring cadence, so amount+platform is a reliable
// grouping key without needing to separately verify monthly spacing.
function detectMutualFundActivity(txns) {
  const mfTxns = txns.filter(t => isMutualFundTxn(t.description));
  const platformRollup = {};
  const transactions = mfTxns.map(t => {
    const isCredit = num(t.credit) > 0;
    const amount = num(t.debit) || num(t.credit);
    const platform = mutualFundLabel(t.description);
    const sub_type = detectMfSubType(t.description, isCredit);
    if (!platformRollup[platform]) platformRollup[platform] = { platform, transaction_count: 0, total_invested: 0, total_redeemed: 0 };
    platformRollup[platform].transaction_count += 1;
    if (isCredit) platformRollup[platform].total_redeemed += amount; else platformRollup[platform].total_invested += amount;
    return { platform, sub_type, date: t.date, amount, direction: isCredit ? 'CREDIT' : 'DEBIT', description: t.description };
  });

  const sipGroups = {};
  mfTxns.filter(t => num(t.debit) > 0 && detectMfSubType(t.description, false) === 'SIP').forEach(t => {
    const platform = mutualFundLabel(t.description) || 'UNKNOWN';
    const k = `${platform}::${Math.round(num(t.debit))}`;
    (sipGroups[k] = sipGroups[k] || []).push(t);
  });
  const sip_obligations = Object.values(sipGroups).filter(list => list.length >= 2).map(list => {
    const dates = sortDateStrings(list.map(t => t.date).filter(Boolean));
    return { platform: mutualFundLabel(list[0].description), amount: round2(num(list[0].debit)), count: list.length, first_seen: dates[0] || '', last_seen: dates[dates.length - 1] || '' };
  });

  return {
    detected: mfTxns.length > 0,
    transaction_count: mfTxns.length,
    total_invested: round2(mfTxns.reduce((s, t) => s + num(t.debit), 0)),
    total_redeemed: round2(mfTxns.reduce((s, t) => s + num(t.credit), 0)),
    platforms_seen: [...new Set(mfTxns.map(t => mutualFundLabel(t.description)))],
    platform_summary: Object.values(platformRollup).map(r => ({ ...r, total_invested: round2(r.total_invested), total_redeemed: round2(r.total_redeemed) })),
    sip_obligations,
    transactions,
  };
}

// Low-balance-day banking behaviour - a thin buffer against upcoming
// debits is a real underwriting signal distinct from an actual bounce
// (which ecs_returns already covers): this flags days the balance merely
// got uncomfortably close to zero, whether or not anything actually
// failed. thresholds is a parameter (not hardcoded once) so a caller can
// tune it per lending product instead of editing this function.
function detectLowBalanceDays(txns, thresholds = [1000, 5000]) {
  // Sort defensively into chronological order - PDF row order and
  // statement date order usually agree, but "longest consecutive streak"
  // is meaningless if they don't.
  const sorted = [...txns]
    .filter(t => t.balance !== undefined && t.balance !== null && parseDateFlexible(t.date))
    .sort((a, b) => parseDateFlexible(a.date) - parseDateFlexible(b.date));

  const low_balance_days = thresholds.map(threshold => {
    const days = sorted.filter(t => num(t.balance) < threshold).map(t => ({ date: t.date, balance: num(t.balance) }));
    let longest_streak = 0, current = 0;
    sorted.forEach(t => { if (num(t.balance) < threshold) { current += 1; longest_streak = Math.max(longest_streak, current); } else current = 0; });
    return { threshold, count: days.length, days, longest_streak };
  });

  // Frequent ATM/cash withdrawals per month, flagged once a month's count
  // OR total is meaningfully (>1.5x) above the statement's own per-month
  // average - relative to the account's own pattern, not a fixed figure,
  // since a "normal" withdrawal cadence varies enormously person to person.
  const byMonth = {};
  sorted.filter(t => has(t.description, DICT.atm) && num(t.debit) > 0).forEach(t => {
    const d = parseDateFlexible(t.date);
    const key = monthSortKey(d);
    if (!byMonth[key]) byMonth[key] = { key, label: monthLabel(d), count: 0, total: 0 };
    byMonth[key].count += 1;
    byMonth[key].total += num(t.debit);
  });
  const monthList = Object.values(byMonth).sort((a, b) => a.key - b.key).map(m => ({ ...m, total: round2(m.total) }));
  const FREQUENT_MULTIPLIER = 1.5;
  const avgCount = monthList.length ? monthList.reduce((s, m) => s + m.count, 0) / monthList.length : 0;
  const avgTotal = monthList.length ? monthList.reduce((s, m) => s + m.total, 0) / monthList.length : 0;
  const frequent_withdrawals = monthList.map(({ key, ...m }) => ({
    ...m,
    frequent_withdrawal_month: (avgCount > 0 && m.count > avgCount * FREQUENT_MULTIPLIER) || (avgTotal > 0 && m.total > avgTotal * FREQUENT_MULTIPLIER),
  }));

  return { low_balance_days, frequent_withdrawals };
}

// Recurring credit-card bill payments via a bill-payment app (CRED,
// PayZapp, etc.) or an explicit "PAVC"/"CREDIT CARD"/"CC PAYMENT"
// narration - grouped the same way detectEmiObligations groups lender
// debits (by app/party, >=2 occurrences). Kept as its OWN list rather than
// merged into emi_obligations: detectEmiObligations' own gate
// (emiKeywords/DICT.lenders/literal "EMI") essentially never matches a
// bill-payment-app debit, so there's no natural overlap to double-count -
// keeping this separate avoids having to reconcile the two lists' distinct
// grouping keys.
function detectCreditCardObligations(txns) {
  // 2026-12: uses the tagger's wallet-vs-card-bill disambiguation - a plain
  // MobiKwik/Freecharge top-up is no longer counted as a card obligation.
  // Debits that already qualify as an EMI (e.g. "PAVC EMI ...", a card EMI
  // conversion) are left to emi_obligations so the same debit is never
  // counted in both lists.
  const debits = txns.filter(t => num(t.debit) > 0 && (t.manual_category === 'CC_BILL_PAYMENT' || (!t.manual_category && tagTransaction(t).is_cc_bill && !isEmiCandidate(t))));
  const groups = {};
  debits.forEach(t => {
    const k = (CRED_APP_RE.test(up(t.description)) ? 'CRED' : null) || hasBillPaymentApp(t.description) || partyKey(t.description) || 'CREDIT CARD';
    (groups[k] = groups[k] || []).push(t);
  });
  return Object.entries(groups).filter(([, list]) => list.length >= 2).map(([party, list]) => {
    const amounts = list.map(t => num(t.debit));
    const dates = sortDateStrings(list.map(t => t.date).filter(Boolean));
    return {
      party,
      loan_type: 'CREDIT_CARD',
      average_monthly_amount: round2(amounts.reduce((a, b) => a + b, 0) / amounts.length),
      count: list.length,
      first_seen: dates[0] || '',
      last_seen: dates[dates.length - 1] || '',
      transactions: list.map(t => ({ date: t.date, amount: num(t.debit) })),
    };
  });
}

// Top-line ATM/cash withdrawal total across the whole statement - the same
// DICT.atm tag already used inside detectLowBalanceDays' frequent-withdrawal
// logic and in categorizeTxn(), just rolled up into one simple summary
// rather than only living inside a per-month breakdown.
function detectCashWithdrawalSummary(txns) {
  const withdrawals = txns.filter(t => has(t.description, DICT.atm) && num(t.debit) > 0);
  const total_amount = round2(withdrawals.reduce((s, t) => s + num(t.debit), 0));
  return {
    total_count: withdrawals.length,
    total_amount,
    average_amount: withdrawals.length ? round2(total_amount / withdrawals.length) : 0,
  };
}

export function runBehaviourDetectors(txns, accountHolder = '') {
  markNarrationReversals(txns);
  // Links return credits to their debits (sets reversal_of) so ecs_returns
  // can name the lender.
  findReversedDebits(txns);
  const holderTokens = up(accountHolder).split(/\s+/).filter(w => w.length > 2);
  const stock = txns.filter(t => isBrokerTxn(t.description));
  const stockSubRollup = {};
  const stockTransactions = stock.map(t => {
    const sub_type = detectBrokerSubType(t.description);
    const amount = num(t.debit) || num(t.credit);
    if (!stockSubRollup[sub_type]) stockSubRollup[sub_type] = { sub_type, transaction_count: 0, total_amount: 0 };
    stockSubRollup[sub_type].transaction_count += 1;
    stockSubRollup[sub_type].total_amount += amount;
    return { broker: brokerLabel(t.description), sub_type, date: t.date, amount, direction: num(t.debit) ? 'DEBIT' : 'CREDIT', description: t.description };
  });
  const stock_market_activity = { detected: stock.length > 0, transaction_count: stock.length, total_invested: stock.reduce((s, t) => s + num(t.debit), 0), total_withdrawn: stock.reduce((s, t) => s + num(t.credit), 0), brokers_seen: [...new Set(stock.map(t => brokerLabel(t.description)))], sub_type_summary: Object.values(stockSubRollup).map(r => ({ ...r, total_amount: round2(r.total_amount) })), transactions: stockTransactions };
  const rot = txns.filter(t => num(t.credit) > 0 && has(t.description, DICT.posAggregators));
  const cc_card_rotation = { detected: rot.length > 0, transaction_count: rot.length, total_amount: rot.reduce((s, t) => s + num(t.credit), 0), transactions: rot.map(t => ({ vendor: has(t.description, DICT.posAggregators), date: t.date, amount: num(t.credit), description: t.description })) };
  const returns = txns.filter(t => (has(t.description, DICT.returnWords) && !isChargeDesc(t.description)) || isReversalCredit(t));
  const charges = txns.filter(t => isChargeDesc(t.description));
  const usedCharge = new Set();
  // balance_before/balance_after - the account balance immediately
  // preceding the bounce attempt vs. after it, so an underwriter can see
  // whether the account genuinely lacked funds. txns is already in
  // statement (chronological) order (every other detector in this file
  // makes the same assumption, e.g. buildEmiPaymentGrid/
  // detectMonthlyCashflow), so the transaction at r's own index minus one
  // is "immediately before it" - a plain O(n) reference lookup since r is
  // the SAME object instance found in txns (returns is a filter() of txns,
  // which preserves object identity).
  // Charge pairing: by shared mandate reference first (HSBC bills the
  // charge a month later, naming the bounced reference), then the old
  // 3-day window for banks that charge immediately.
  const chargeOf = new Map();
  returns.forEach(r => {
    const rRefs = refsOf(r.description);
    if (!rRefs.length) return;
    const i = charges.findIndex((c, ci) => !usedCharge.has(ci) && refsOf(c.description).some(x => rRefs.includes(x)));
    if (i >= 0) { usedCharge.add(i); chargeOf.set(r, charges[i]); }
  });
  returns.forEach(r => {
    if (chargeOf.has(r)) return;
    const i = charges.findIndex((c, ci) => !usedCharge.has(ci) && daysBetween(r.date, c.date) <= 3);
    if (i >= 0) { usedCharge.add(i); chargeOf.set(r, charges[i]); }
  });
  const byId = new Map(txns.map(t => [t.txn_id, t]));
  const ecs_returns = returns.map(r => {
    const match = chargeOf.get(r) || null;
    const idx = txns.indexOf(r);
    const prevTxn = idx > 0 ? txns[idx - 1] : null;
    const orig = isReversalCredit(r) ? byId.get(r.reversal_of) : null;
    return { party: (orig && emiGroupKey(orig.description)) || (isReversalCredit(r) && detectLenderName(r.description)) || partyKey(r.description) || 'UNKNOWN', reversed_txn_id: orig ? orig.txn_id : null, return_type: isReversalCredit(r) ? 'AUTO_DEBIT_REVERSED' : up(r.description).includes('NACH') ? 'NACH' : up(r.description).includes('ECS') ? 'ECS' : (up(r.description).includes('CHQ') || up(r.description).includes('CHEQUE')) ? 'CHEQUE' : 'AUTO_DEBIT', return_date: r.date, return_amount: num(r.debit) || num(r.credit), balance_before: prevTxn ? num(prevTxn.balance) : null, balance_after: num(r.balance), charge_date: match ? match.date : '', charge_amount: match ? num(match.debit) : 0, charge_description: match ? match.description : '' };
  });
  charges.forEach((c, i) => { if (!usedCharge.has(i)) ecs_returns.push({ party: 'UNMATCHED', return_type: 'AUTO_DEBIT', return_date: '', return_amount: 0, balance_before: null, balance_after: num(c.balance), charge_date: c.date, charge_amount: num(c.debit), charge_description: c.description }); });
  // Rs.1,000 floor: lender-named credits of a few hundred rupees are NCD/bond
  // interest or cashback (real statement: three Rs.153-158 "NAVI FINSERV"
  // credits had been flagged as loan stacking).
  const disb = txns.filter(t => num(t.credit) >= 1000 && hasLender(t.description) && !has(t.description, DICT.returnWords) && !REFUND_RE.test(up(t.description)));
  const lendersSeen = [...new Set(disb.map(t => hasLender(t.description)))];
  const small_loan_disbursals = { detected: disb.length > 0, frequent: disb.length >= 2 || lendersSeen.length >= 3, disbursal_count: disb.length, total_disbursed: disb.reduce((s, t) => s + num(t.credit), 0), lenders_seen: lendersSeen, disbursals: disb.map(t => ({ lender: hasLender(t.description), date: t.date, amount: num(t.credit), description: t.description })) };
  const wallet_to_bank = txns.filter(t => has(t.description, DICT.wallets)).map(t => ({ wallet: has(t.description, DICT.wallets), date: t.date, amount: num(t.debit) || num(t.credit), direction: num(t.credit) ? 'WALLET_TO_BANK' : 'BANK_TO_WALLET' }));
  const groups = {};
  txns.filter(t => hasTransferRail(t.description)).forEach(t => { const k = partyKey(t.description); if (!k) return; if (!groups[k]) groups[k] = { beneficiary: k, total_amount: 0, transfer_count: 0, dates: [], self_hint: false }; groups[k].total_amount += num(t.debit) || num(t.credit); groups[k].transfer_count += 1; groups[k].dates.push(t.date); if (isSelfTransferTxn(t.description)) groups[k].self_hint = true; });
  const frequent_transfers = Object.values(groups).filter(g => g.transfer_count >= 3).map(g => { const sorted = sortDateStrings(g.dates.filter(Boolean)); const is_self = g.self_hint || holderTokens.some(tok => g.beneficiary.includes(tok)); return { beneficiary: g.beneficiary, is_self, total_amount: g.total_amount, transfer_count: g.transfer_count, first_date: sorted[0] || '', last_date: sorted[sorted.length - 1] || '' }; }).sort((a, b) => b.transfer_count - a.transfer_count).slice(0, 10);
  const forex_trading = txns.filter(t => hasForex(t.description)).map(t => ({ platform: hasForex(t.description), date: t.date, amount: num(t.debit) || num(t.credit), direction: num(t.debit) ? 'DEBIT' : 'CREDIT', description: t.description }));

  // Unexplained cash deposits - flags every credit whose narration matches
  // a cash-deposit pattern for ANY bank format, since the wording is not
  // standardized ("BY CASH -BRANCH", "CASH DEP-Other/date/txnid", "CDM DEP").
  const cashTxns = txns.filter(t => num(t.credit) > 0 && has(t.description, DICT.cashDeposit));
  const cash_deposits = { detected: cashTxns.length > 0, transaction_count: cashTxns.length, total_amount: round2(cashTxns.reduce((s, t) => s + num(t.credit), 0)), transactions: cashTxns.map(t => ({ date: t.date, amount: num(t.credit), description: t.description })) };

  // Circular / round-tripping transactions - the same counterparty (by
  // partyKey) receiving a debit and then sending back a credit (or vice
  // versa) within a short window, repeated more than once. This is the
  // "inflate apparent turnover" fraud pattern - distinct from a plain
  // frequent-transfer relationship, which frequent_transfers already
  // covers but doesn't specifically test the debit<->credit round-trip.
  const circGroups = {};
  txns.filter(t => hasTransferRail(t.description)).forEach(t => {
    const k = partyKey(t.description);
    if (!k) return;
    if (!circGroups[k]) circGroups[k] = [];
    circGroups[k].push(t);
  });
  const ROUND_TRIP_DAYS = 5;
  const circular_transactions = Object.entries(circGroups).map(([party, list]) => {
    const debits = list.filter(t => num(t.debit) > 0).sort((a, b) => (parseDateFlexible(a.date) || 0) - (parseDateFlexible(b.date) || 0));
    const credits = list.filter(t => num(t.credit) > 0).sort((a, b) => (parseDateFlexible(a.date) || 0) - (parseDateFlexible(b.date) || 0));
    if (!debits.length || !credits.length) return null;
    const usedCredit = new Set();
    const pairs = [];
    debits.forEach(d => {
      const match = credits.find((c, i) => !usedCredit.has(i) && daysBetween(d.date, c.date) <= ROUND_TRIP_DAYS);
      if (match) { usedCredit.add(credits.indexOf(match)); pairs.push({ out_date: d.date, out_amount: num(d.debit), in_date: match.date, in_amount: num(match.credit) }); }
    });
    if (pairs.length < 2) return null;
    return { party, round_trip_count: pairs.length, total_debit: round2(list.reduce((s, t) => s + num(t.debit), 0)), total_credit: round2(list.reduce((s, t) => s + num(t.credit), 0)), pairs };
  }).filter(Boolean).sort((a, b) => b.round_trip_count - a.round_trip_count).slice(0, 10);

  const mutual_fund_activity = detectMutualFundActivity(txns);
  const banking_behaviour = detectLowBalanceDays(txns);
  const credit_card_obligations = detectCreditCardObligations(txns);
  const cash_withdrawal_summary = detectCashWithdrawalSummary(txns);

  // Irregular credits - the leftover credits that don't fall into ANY known
  // bucket (salary, secondary income, broker/MF activity, wallet top-ups,
  // lender disbursals). Purely informational, by exclusion - never summed
  // into any income figure since nothing here is established as recurring.
  // detectSalary/detectSecondaryIncome are defined further below in this
  // file but safe to call here (same hoisting reasoning as isMutualFundTxn
  // above) - computeCreditAssessment() calls them again independently for
  // the actual income assessment, so this is a small amount of redundant
  // work, but it keeps this self-contained within runBehaviourDetectors
  // rather than threading extra state through computeCreditAssessment.
  const salaryForIrregular = detectSalary(txns, holderTokens);
  const secondaryForIrregular = detectSecondaryIncome(txns, holderTokens, salaryForIrregular ? salaryForIrregular.key : null);
  const salaryCreditSet = new Set(salaryForIrregular ? salaryForIrregular.list : []);
  const secondarySources = new Set(secondaryForIrregular.map(s => s.source));
  const irregular_credits = txns.filter(t => {
    if (num(t.credit) <= 0) return false;
    if (salaryCreditSet.has(t)) return false;
    if (isReversalCredit(t)) return false;
    if (isBrokerTxn(t.description)) return false;
    if (isMutualFundTxn(t.description)) return false;
    if (has(t.description, DICT.wallets)) return false;
    if (hasLender(t.description)) return false;
    const key = partyKey(t.description);
    if (key && secondarySources.has(key)) return false;
    return true;
  }).map(t => ({ date: t.date, amount: num(t.credit), description: t.description }));

  return { stock_market_activity, cc_card_rotation, ecs_returns, small_loan_disbursals, wallet_to_bank, frequent_transfers, forex_trading, cash_deposits, circular_transactions, mutual_fund_activity, banking_behaviour, credit_card_obligations, cash_withdrawal_summary, irregular_credits };
}

// Bank name must come from the statement's own header/letterhead area, not
// the whole document - the ledger body is full of NEFT/IMPS/UPI transaction
// descriptions that reference OTHER banks as transfer counterparties, and a
// generic "first array match wins" lookup over the full text will latch onto
// whichever bank name happens to sit earliest/longest (e.g. a NEFT
// counterparty like "Canara Bank") rather than the issuing bank.
function detectBankName(headerText, fullTextUpper) {
  // Strongest signal: an explicit self-declaration such as "Statement of
  // Axis Account No: ..." or "AXIS BANK LIMITED - STATEMENT OF ACCOUNT".
  // Some banks (e.g. Axis) never print their own name as an exact "X BANK"
  // phrase anywhere in the text layer (the logo is an image, not text) -
  // only this kind of self-declaration reveals it.
  const selfDeclare = (fullTextUpper || '').match(/STATEMENT\s+OF\s+([A-Z][A-Z\s]{2,30}?)\s+(?:BANK\s+)?ACCOUNT/) || (fullTextUpper || '').match(/([A-Z][A-Z\s]{2,30}?BANK[A-Z\s]{0,20})\s*(?:LIMITED|LTD)?\s*-\s*STATEMENT/);
  if (selfDeclare) {
    const candidate = selfDeclare[1].trim();
    const known = DICT.banks.find(b => candidate.includes(b) || b.includes(candidate));
    if (known) return known;
  }
  // Fallback: longest bank name match within the header block ONLY (text
  // before the transaction ledger begins) - never the whole document, or
  // ledger-body counterparty banks win instead of the issuing bank.
  const matches = DICT.banks.filter(b => headerText.includes(b));
  if (matches.length) return matches.reduce((longest, b) => (b.length > longest.length ? b : longest), matches[0]);
  // Last resort: some banks' name appears ONLY as a logo image in the PDF
  // (confirmed for a Punjab National Bank statement - zero occurrences of
  // "PUNJAB" or "PNB" anywhere in the extracted text layer), so there is
  // literally nothing for the checks above to match. The IFSC code is
  // still real text and its 4-letter bank prefix is a reliable identifier.
  const ifscMatch = headerText.match(/IFSC\s*CODE\s*:?\s*([A-Z]{4})/);
  if (ifscMatch) {
    const prefix = ifscMatch[1];
    const IFSC_PREFIX_BANKS = { PUNB: 'PUNJAB NATIONAL BANK', HDFC: 'HDFC BANK', ICIC: 'ICICI BANK', UTIB: 'AXIS BANK', KKBK: 'KOTAK MAHINDRA BANK', SBIN: 'STATE BANK OF INDIA', BARB: 'BANK OF BARODA', SCBL: 'STANDARD CHARTERED', IDFB: 'IDFC FIRST BANK', YESB: 'YES BANK', UBIN: 'UNION BANK OF INDIA', CNRB: 'CANARA BANK', IOBA: 'INDIAN OVERSEAS BANK', IDIB: 'INDIAN BANK', PSIB: 'PUNJAB AND SIND BANK', MAHB: 'BANK OF MAHARASHTRA', UCBA: 'UCO BANK', CBIN: 'CENTRAL BANK OF INDIA' };
    if (IFSC_PREFIX_BANKS[prefix]) return IFSC_PREFIX_BANKS[prefix];
  }
  return '';
}

function detectHeader(fullText, transactions) {
  const t = up(fullText);
  // Restrict header-block matching to text before the ledger actually
  // starts (before "OPENING BALANCE" / the "Particulars ... Balance"
  // column header / "Tran Date"), so per-transaction bank mentions can't
  // be mistaken for the issuing bank.
  const ledgerStart = t.search(/OPENING BALANCE|PARTICULARS\s+DEBIT|TRAN\s+DATE|CHEQUE\s+DEPOSIT\s+WITHDRAWAL|WITHDRAWAL\s+DEPOSIT\s+BALANCE|DESCRIPTION\s+CHEQUE/);
  const headerBlock = ledgerStart > 0 ? t.slice(0, ledgerStart) : t.slice(0, 2000);
  const bank_name = detectBankName(headerBlock, t);
  let account_number = '';
  // HSBC prints "Account number: 083-360511-006" - hyphenated, not one
  // contiguous digit run, so the plain \d{9,18} branch never matches it.
  let m = t.match(/A\/?C(?:COUNT)?\s*(?:NO|NUMBER|NUM)?\.?\s*[:-]?\s*(X{2,}[\d-]{2,}|[\d]{2,}(?:-[\d]{2,}){1,3}|\d{9,18})/);
  if (m) account_number = m[1];
  let account_holder = '';
  m = fullText.match(/(?:Account\s*Name|Customer\s*Name|Name\s*of\s*(?:the\s*)?(?:Account\s*)?Holder|Dear)\s*[:-]?\s*([A-Z][A-Za-z .]{4,40})/i);
  if (m) account_holder = m[1].trim().replace(/\s{2,}/g, ' ');
  else {
    // Some statements (e.g. Axis) print the holder's name as the bare
    // first line of the document with no preceding label at all. Fall
    // back to it only when it looks like a plausible name - short,
    // letters/spaces only, and not itself a bank name or generic banner.
    const firstLine = (fullText.split('\n')[0] || '').trim();
    const looksLikeName = /^[A-Z][A-Za-z.\s]{2,40}$/.test(firstLine) && firstLine.split(/\s+/).length <= 5 && !DICT.banks.some(b => up(firstLine).includes(b));
    if (looksLikeName) account_holder = firstLine;
    else {
      // HSBC (and similar letterhead-style statements) print the holder's
      // name a few lines down, right after an account-type banner line
      // ("SAVINGS ACCOUNT - RES" / "CURRENT ACCOUNT" etc.) rather than on
      // line 1 and with no label at all - take the line immediately after
      // that banner, stripping a leading courtesy title (MR/MRS/MS/M/S).
      const rawLines = fullText.split('\n').map(l => l.trim()).filter(Boolean);
      const bannerIdx = rawLines.findIndex(l => /^(SAVINGS\s+BANK|SAVINGS|CURRENT|SALARY|NRE|NRO|SB|CASA)\s+ACCOUNT/i.test(l));
      if (bannerIdx >= 0 && rawLines[bannerIdx + 1]) {
        const candidate = rawLines[bannerIdx + 1].replace(/^(MR|MRS|MS|M\/S)\.?\s+/i, '').replace(/\s+(?:Available\s+balance|Overdraft\s+limit|Date\s+of\s+statement).*$/i, '').trim();
        if (/^[A-Z][A-Za-z.\s]{2,40}$/.test(candidate) && candidate.split(/\s+/).length <= 5 && !DICT.banks.some(b => up(candidate).includes(b))) {
          account_holder = candidate;
        }
      }
      // Final, lower-confidence fallback: some statements (ICICI included)
      // print the holder's name a few lines into the header/address block
      // with NO preceding label at all AND not on line 1 either (e.g.
      // after the bank's own letterhead lines) - neither check above
      // catches this layout. Scans a small window near the top of the
      // document (tried last, deliberately conservative) for a line that
      // looks like a name and ISN'T itself generic statement/address
      // boilerplate - without the BANNER_WORDS exclusion, a line like
      // "Statement of Account" would otherwise coincidentally match the
      // same short/title-case shape as a real name.
      if (!account_holder) {
        const BANNER_WORDS = ['STATEMENT', 'ACCOUNT', 'PERIOD', 'ADDRESS', 'BRANCH', 'IFSC', 'MICR', 'PAGE', 'SUMMARY', 'BALANCE', 'REGISTERED', 'OFFICE', 'CUSTOMER', 'PRIVILEGE', 'BANKING', 'LIMITED', 'CIN', 'SEARCH RESULTS', 'RESULTS'];
        const nameLike = rawLines.slice(0, 15).find(l =>
          /^[A-Z][A-Za-z.\s]{2,40}$/.test(l) &&
          l.split(/\s+/).length <= 5 &&
          !DICT.banks.some(b => up(l).includes(b)) &&
          !BANNER_WORDS.some(w => up(l).includes(w))
        );
        if (nameLike) account_holder = nameLike;
      }
    }
  }
  const dates = transactions.map(t2 => parseDateFlexible(t2.date)).filter(Boolean).sort((a, b) => a - b);
  const statement_period = dates.length ? `${dates[0].toLocaleDateString('en-GB')} - ${dates[dates.length - 1].toLocaleDateString('en-GB')}` : '';
  const typeMatch = fullText.match(/SCHEME\s*:?\s*([A-Za-z][A-Za-z ]{2,40}?ACCOUNT)/i) || fullText.match(/\b((?:SALARY|SAVINGS|CURRENT)\s+ACCOUNT)\b/i);
  const account_type = typeMatch ? typeMatch[1].trim().toUpperCase() : '';
  return { bank_name, account_number, account_holder, statement_period, account_type };
}

// Ordinal-suffixed day-of-month label ("1st", "28th") for salary-date
// display.
function ordinal(n) {
  const rem100 = n % 100;
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}
// Modal (most common) day-of-month across a salary group's transaction
// dates. Salary near month-end sometimes lands the 1st-3rd of the
// following month instead (weekends/holidays push the credit), so a mix
// of "high" (>=28) and "low" (<=3) days is treated as one wraparound
// cluster ("28th-1st") rather than reported as a wide, unclustered spread.
// A tight (<=3 day) non-wraparound spread is also reported as a window;
// anything wider/noisier falls back to just the single modal day rather
// than forcing a misleading exact date.
function computeSalaryDate(list) {
  const days = list.map(t => { const d = parseDateFlexible(t.date); return d ? d.getDate() : null; }).filter(Boolean);
  if (!days.length) return '';
  const uniqueDays = [...new Set(days)];
  if (uniqueDays.length === 1) return ordinal(uniqueDays[0]);
  const freq = {};
  days.forEach(d => { freq[d] = (freq[d] || 0) + 1; });
  const modal = Number(Object.entries(freq).sort((a, b) => b[1] - a[1])[0][0]);
  const isMonthEndCluster = uniqueDays.every(d => d >= 28 || d <= 3) && uniqueDays.some(d => d >= 28) && uniqueDays.some(d => d <= 3);
  if (isMonthEndCluster) {
    const high = Math.min(...uniqueDays.filter(d => d >= 28));
    const low = Math.max(...uniqueDays.filter(d => d <= 3));
    return `${ordinal(high)}-${ordinal(low)}`;
  }
  const spread = Math.max(...uniqueDays) - Math.min(...uniqueDays);
  if (spread <= 3) return `${ordinal(Math.min(...uniqueDays))}-${ordinal(Math.max(...uniqueDays))}`;
  return ordinal(modal);
}

function detectSalary(txns, holderTokens) {
  // Broker settlement credits (iDirect/EBA trade proceeds), mutual-fund
  // redemptions, wallet top-ups/reversals, lender disbursals, and
  // self-transfers can all recur monthly at plausible-looking amounts, but
  // none of them are salary - without this exclusion the highest-scoring
  // recurring-credit group could be built entirely out of e.g. ICICI Direct
  // trade settlements (or MF redemptions, or a customer moving money
  // between their own accounts) and get reported as "Monthly Salary
  // Credits", inflating estimated income and understating FOIR. Confirmed
  // real: 7 credits narrated "Fund transfer INF/INFT/000081245209/Self"
  // (varying amounts) were adopted as salary, with employer_name surfacing
  // as the nonsense "FUND INF INFT" once partyKey() stripped the transfer-
  // rail codes and the word SELF out of the grouping key - the same tell
  // seen in the broker/MF false positives before those got excluded here.
  // isSelfTransferTxn() is the SAME check frequent_transfers uses for its
  // own is_self flag - tested against the raw description, since partyKey()
  // strips the word SELF before grouping and a holderTokens-name check
  // alone can't catch a narration that never prints the holder's name at
  // all. Mirrors the same exclusion detectSecondaryIncome uses below.
  // 2026-12 additions (spec: never classify personal transfers, loan
  // disbursals, merchant settlements or trading withdrawals as salary):
  // payment-aggregator settlements, card-funded rent/payout platforms,
  // strong wallet payouts, refunds/cashbacks, IPO refunds/dividends, and
  // UPI person-to-person credits with no salary wording are excluded.
  // Manual reclassification wins both ways: a credit forced to SALARY is
  // always a candidate (grouped under its own key), any other forced
  // category never is.
  const credits = txns.filter(t => {
    if (num(t.credit) <= 0) return false;
    if (t.manual_category) return t.manual_category === 'SALARY';
    if (isReversalCredit(t)) return false;
    if (isBrokerTxn(t.description) || isMutualFundTxn(t.description) || has(t.description, DICT.wallets) || hasLender(t.description) || isSelfTransferTxn(t.description)) return false;
    const tag = tagTransaction(t, holderTokens);
    if (tag.aggregator || tag.payout_platform || tag.is_refund || tag.trading_sub || tag.is_self) return false;
    if (tag.wallet && tag.wallet_strength === 'STRONG') return false;
    if (tag.channel === 'UPI' && !tag.is_salary_kw && tag.counterparty_type === 'INDIVIDUAL') return false;
    return true;
  });
  const groups = {};
  credits.forEach(t => {
    let key = t.manual_category === 'SALARY' ? 'SALARY::MANUAL ' + (partyKey(t.description) || 'SALARY') : has(t.description, DICT.salaryKeywords) ? 'SALARY::' + partyKey(t.description) : partyKey(t.description);
    if (!key) return;
    if (!groups[key]) groups[key] = [];
    groups[key].push(t);
  });
  let best = null, bestScore = -1;
  // Two shape checks for groups with no salary wording (2026-12):
  //  - cadence: salary is monthly (occasionally split in two). A group
  //    averaging more than 2 credits per month is a trading/business/
  //    personal-transfer relationship, not payroll.
  //  - direction: an employer does not receive money back. If the customer
  //    also pays this same party at least half as much as it receives, the
  //    relationship is a two-way personal/business flow, not salary.
  const debitByParty = {};
  txns.forEach(t => { if (num(t.debit) > 0) { const k = partyKey(t.description); if (k) debitByParty[k] = (debitByParty[k] || 0) + num(t.debit); } });
  Object.entries(groups).forEach(([key, list]) => {
    if (list.length < 2 && !key.startsWith('SALARY::MANUAL')) return;
    if (!key.startsWith('SALARY::')) {
      const months = new Set(list.map(t => { const d = parseDateFlexible(t.date); return d ? monthSortKey(d) : t.date; })).size;
      if (list.length / Math.max(1, months) > 2) return;
      const creditTotal = list.reduce((s, t) => s + num(t.credit), 0);
      if ((debitByParty[key] || 0) >= creditTotal * 0.5) return;
    }
    const amounts = list.map(t => num(t.credit));
    const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
    const variance = amounts.reduce((a, b) => a + (b - mean) ** 2, 0) / amounts.length;
    const cv = mean ? Math.sqrt(variance) / mean : 1;
    const salaryHint = key.startsWith('SALARY::MANUAL') ? 1000 : key.startsWith('SALARY::') ? 2 : 1;
    const score = list.length * salaryHint * (cv < 0.3 ? 1.5 : 1) * mean;
    if (score > bestScore) { bestScore = score; best = { key: key.replace('SALARY::MANUAL ', '').replace('SALARY::', ''), list, mean, cv, basis: key.startsWith('SALARY::MANUAL') ? 'MANUAL_RECLASSIFICATION' : key.startsWith('SALARY::') ? 'SALARY_KEYWORD_IN_NARRATION' : 'RECURRING_PATTERN_ONLY' }; }
  });
  if (best) {
    // Best-effort only - employer_name is just the same canonical party
    // key already used for grouping, surfaced under a clearer name rather
    // than recomputed. If the narration is a personal name or generic
    // ("SAL CR"), this legitimately comes back looking unclear - that's
    // partyKey()'s existing behavior, not something to paper over here.
    best.employer_name = best.key;
    best.salary_date = computeSalaryDate(best.list);
  }
  return best;
}

// detectSalary only ever surfaces the single best-scoring recurring credit
// group as "the" income - a genuine second income stream (a side business
// payout, a recurring commission, freelance income) that isn't the primary
// salary gets computed internally then silently discarded. This rebuilds
// the same grouping and returns every OTHER recurring, stable credit group
// so a second income source shows up as its own line instead of vanishing
// into "other credits".
function detectSecondaryIncome(txns, holderTokens, primaryKey) {
  const credits = txns.filter(t => num(t.credit) > 0);
  const groups = {};
  credits.forEach(t => {
    const key = partyKey(t.description);
    if (!key || key === primaryKey) return;
    // Exclude self/family transfers and recognized lenders/wallets - those
    // are already surfaced by frequent_transfers / small_loan_disbursals
    // and would double-count as "income" here otherwise. Two DIFFERENT
    // self-transfer shapes, both needed: holderTokens catches a narration
    // that prints the account holder's own name as the beneficiary;
    // isSelfTransferTxn() (the same check frequent_transfers/detectSalary
    // use) catches the generic ".../Self" narration shape that never prints
    // the holder's name at all and would otherwise sail through this first
    // check untouched.
    if (holderTokens.some(tok => key.includes(tok))) return;
    if (t.manual_category && !['OTHER_INCOME', 'BUSINESS_RECEIPT'].includes(t.manual_category)) return;
    if (isReversalCredit(t)) return;
    if (!t.manual_category) {
      if (hasLender(t.description) || has(t.description, DICT.wallets) || isBrokerTxn(t.description) || isMutualFundTxn(t.description) || isSelfTransferTxn(t.description)) return;
      const tag = tagTransaction(t, holderTokens);
      if (tag.aggregator || tag.payout_platform || tag.is_refund || (tag.wallet && tag.wallet_strength === 'STRONG')) return;
    }
    if (!groups[key]) groups[key] = [];
    groups[key].push(t);
  });
  return Object.entries(groups)
    .filter(([, list]) => list.length >= 3)
    .map(([key, list]) => {
      const amounts = list.map(t => num(t.credit));
      const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
      const variance = amounts.reduce((a, b) => a + (b - mean) ** 2, 0) / amounts.length;
      const cv = mean ? Math.sqrt(variance) / mean : 1;
      const dates = sortDateStrings(list.map(t => t.date).filter(Boolean));
      return { source: key, count: list.length, mean: round2(mean), cv: round2(cv), first_seen: dates[0] || '', last_seen: dates[dates.length - 1] || '' };
    })
    .filter(g => g.cv < 0.4)
    .sort((a, b) => (b.count * b.mean) - (a.count * a.mean))
    .slice(0, 5);
}

// The original fintech/BNPL-app lender list, BEFORE the mainstream NBFC
// additions (Bajaj Finance, Tata Capital, etc. fund consumer/auto loans,
// not BNPL/app-based small loans, so they're deliberately excluded here).
const BNPL_APP_LENDERS = ['KREDITBEE', 'KREDIT BEE', 'KRAZYBEE', 'NAVI', 'LAZYPAY', 'LAZY PAY', 'MONEYTAP', 'MONEY TAP', 'CASHE', 'EARLYSALARY', 'EARLY SALARY', 'FIBE', 'KISSHT', 'PAYSENSE', 'PAY SENSE', 'SMARTCOIN', 'SMART COIN', 'STASHFIN', 'STASH FIN', 'MPOKKET', 'M POKKET', 'SLICE', 'BRANCH', 'DHANI', 'RUPEEREDEE', 'TRUEBALANCE', 'TRUE BALANCE', 'AVAIL FINANCE', 'BHARAT LOAN', 'LOANTAP', 'LOAN TAP', 'POCKETCASH', 'KREDITONE', 'ZESTMONEY', 'ZEST MONEY', 'KISETSU', 'KISETSU SAISON', 'RESPO FINANCIAL', 'RESPO', 'INCRED FINANCE', 'INCRED', 'AMAZON PAY LATER'];
const HOME_LOAN_HINTS = ['HOME LOAN', 'HOUSING LOAN', 'HL '];
const HOME_LOAN_LENDERS = ['LIC HOUSING', 'PNB HOUSING', 'INDIABULLS HOUSING', 'HDFC LTD'];
// 'CC LIMIT' requires the word LIMIT alongside it - bare 'CC' alone is too
// ambiguous with "credit card" to use as a business-loan signal on its own.
const BUSINESS_LOAN_HINTS = ['BUSINESS LOAN', 'MSME', 'WORKING CAPITAL', 'OD LIMIT', 'CC LIMIT'];
// Classifies a recognized EMI/lender debit into a loan-type bucket for
// underwriting. Order matters: CREDIT_CARD and the other specific-narration
// buckets are checked before the generic BNPL-app-lender/PERSONAL fallback,
// so a narration matching more than one hint resolves to its most specific
// bucket rather than always falling through to PERSONAL.
function classifyLoanType(party, description) {
  const p = up(party || '');
  if (hasBillPaymentApp(description) || /\bPAVC\b/i.test(description) || /CREDIT\s*CARD|CC\s*PAYMENT/i.test(description)) return 'CREDIT_CARD';
  if (has(description, HOME_LOAN_HINTS) || HOME_LOAN_LENDERS.some(l => p.includes(l))) return 'HOME';
  if (has(description, BUSINESS_LOAN_HINTS)) return 'BUSINESS';
  // Only an EXPLICIT auto/vehicle-loan phrase counts - the generic AUTO_CD/
  // AUTO CD autodebit-marker keywords (still in DICT.emiKeywords, kept
  // there for detecting that a debit is EMI-like AT ALL) are NOT a
  // vehicle-loan signal on their own. Confirmed real: a Bajaj Finance
  // PERSONAL loan auto-debited via "CMS/.../BAJAJ_AUTO_CD__ICIC..." was
  // wrongly classified AUTO purely because the narration contains the bare
  // substring "AUTO" - "AUTO_CD" here is almost certainly generic NACH
  // terminology ("Automatic Clearing Debit"), not "auto/vehicle loan". No
  // lender in DICT.lenders is unambiguously auto-loan-specific today - if
  // one is ever added (e.g. a manufacturer-captive auto-finance arm with
  // its own distinct brand name), add it as a lender-name check here
  // rather than loosening this description match back to a bare 'AUTO'.
  if (has(description, ['VEHICLE LOAN', 'CAR LOAN', 'AUTO LOAN'])) return 'AUTO';
  if (BNPL_APP_LENDERS.some(l => p.includes(l))) return 'BNPL';
  return 'PERSONAL';
}

// Splits a list of debits that already share the same lender/party
// grouping key into amount-consistent clusters, using the SAME Rs.500
// -or-15% tolerance style reconcileCibilVsBank() (cibilReconciliation.js)
// already uses to match CIBIL obligations to bank-statement EMIs.
// detectLenderName() only confirms WHO the lender is, not that every debit
// under that name is the SAME loan/product - a customer can genuinely have
// two obligations with the same NBFC (e.g. a large personal loan and a
// small BNPL-style purchase EMI). Confirmed real-world failure: 5 "Bajaj
// Finance" debits (~Rs.22,198, ~Rs.590, ~Rs.1,212, ~Rs.365, ~Rs.225) - two
// financially distinct obligations sharing a lender name - were previously
// collapsed into ONE obligation at the median (~Rs.590), silently
// discarding the ~Rs.22,198 figure entirely and understating FOIR. Sorted
// ascending first so nearby amounts cluster together in order rather than
// by chance transaction sequence; each new amount is compared only against
// the MOST RECENT cluster's running mean (sufficient for the small, mostly
// -monotonic amount sets a single lender's debits form in one statement).
function clusterByAmount(list) {
  const sorted = [...list].sort((a, b) => num(a.debit) - num(b.debit));
  const clusters = [];
  sorted.forEach(t => {
    const amt = num(t.debit);
    const last = clusters[clusters.length - 1];
    const tol = last ? Math.max(500, last.refAmount * 0.15) : 0;
    if (last && Math.abs(amt - last.refAmount) <= tol) {
      last.items.push(t);
      last.refAmount = last.items.reduce((s, x) => s + num(x.debit), 0) / last.items.length;
    } else {
      clusters.push({ refAmount: amt, items: [t] });
    }
  });
  return clusters.map(c => c.items);
}

// NACH/ACH mandate debits carry a per-presentment random reference
// ("ACH-DR-DIGIOPRESENTMENT-WME7XMFTPFQK7H-UTIB701300") that differs every
// month, so partyKey() produced a different group key each month and a
// real recurring EMI never reached the >=2-occurrence threshold (real Axis
// statement: Digio Rs.21,688 and EarlySalary-via-Razorpay Rs.28,659, 8
// months each, both missed). The originator name between "ACH-DR-" and the
// next "-" is stable, so it is the grouping key.
const ACH_ORIGINATOR_RE = /\b(?:N?ACH)[\s-]*D(?:R|EBIT)?[\s-]+([A-Z0-9][A-Z0-9 .&]*?[A-Z0-9])\s*-/;
const ACH_ORIGINATOR_LABEL = { DIGIOPRESENTMENT: 'DIGIO MANDATE (LENDER NOT NAMED)', RAZORPAYSOFTWAREPRIV: 'RAZORPAY MANDATE', 'CASHFREE PAYMENTS IN': 'CASHFREE MANDATE (LENDER NOT NAMED)' };
function achOriginator(desc) {
  const m = up(desc).match(ACH_ORIGINATOR_RE);
  if (!m) return null;
  const name = m[1].replace(/\s+/g, ' ').trim();
  if (/^[A-Z]{0,5}\d{6,}$/.test(name)) return `LOAN A/C ${name}`; // "PLA14610740501" / "191764719" = a loan account number
  return ACH_ORIGINATOR_LABEL[name] || name;
}
// HSBC "ECS-<ORIGINATOR> <sub-merchant/ref> <mandate ref>". For a payment
// gateway mandate (Razorpay/Cashfree/...) the real lender is the
// sub-merchant: Razorpay prints a 13-char token = 10-char merchant prefix +
// 3-char per-mandate suffix ("EARLYSALART9x", "ARHAMFINANTTZ",
// "FLOTXXXXXXTkj"). Without this every gateway mandate was one blob and
// non-gateway originators (SMFGINDIACREDITCOLTD, L&TFINANCELIMITED) were
// never recognised as EMIs at all (real HSBC statement, 2026-12).
const ECS_GATEWAY_RE = /^(?:CT)?(RAZORPAY|CASHFREE|EASEBUZZ|PAYU|BILLDESK|DIGIO)/;
function ecsOriginator(desc) {
  const u = up(desc);
  const i = u.search(/(?:^|[^A-Z0-9])ECS-[A-Z]/);
  if (i < 0) return null;
  const toks = u.slice(u.indexOf('ECS-', i) + 4).split(/\s+/).filter(Boolean);
  const nameToks = [];
  for (const t of toks) { if (/\d/.test(t) || /@/.test(t)) break; nameToks.push(t); }
  if (!nameToks.length) return null;
  const gw = (nameToks.join('').match(ECS_GATEWAY_RE) || [])[1];
  if (!gw) {
    const compact = nameToks.join('').replace(/\s/g, '');
    const lender = DICT.lenders.find(l => l.replace(/\s/g, '').length >= 6 && compact.includes(l.replace(/\s/g, '')));
    return lender ? (LENDER_CANONICAL[lender] || lender) : nameToks.join(' ');
  }
  const sub = toks.slice(0, nameToks.length + 1).find(t => /^[A-Z]{3}[A-Z0-9]{10}$/.test(t) && !ECS_GATEWAY_RE.test(t));
  if (!sub) return `${gw} MANDATE (LENDER NOT NAMED)`;
  const prefix = sub.slice(0, 10).replace(/X{2,}$/, '');
  const lender = detectLenderName(prefix);
  return lender ? (LENDER_CANONICAL[lender] || lender) : `${prefix} (VIA ${gw} MANDATE)`;
}
// The single grouping key for an EMI debit (and for matching a bounce /
// reversal line back to its loan): canonical lender name, else NACH
// originator, else HDFC "EMI <loan no> CHQ" loan number, else partyKey.
export function emiGroupKey(desc) {
  const hdfcLoan = (up(desc).match(/^EMI\s+(\d{6,})\s+CHQ/) || [])[1];
  return detectLenderName(desc) || achOriginator(desc) || ecsOriginator(desc) || (hdfcLoan ? `LOAN A/C ${hdfcLoan}` : null) || partyKey(desc) || 'EMI';
}

// Single EMI-candidate gate (2026-12), shared by detectEmiObligations and
// detectCreditCardObligations so a debit can never land in both. Beyond the
// original keyword/lender test it now also excludes:
//  - bounce RETURN / bounce CHARGE lines ("ACH D... RTN CHRG" passes the
//    'ACH D' keyword but is a charge, not an instalment);
//  - mutual-fund SIPs and IPO/ASBA blocks ("ACH-DR ... MUTUAL FUND SIP" is
//    an investment mandate, not a loan obligation - spec: investment
//    deposits are never EMI);
//  - pure card-issuer bill debits ("SBI CARD" is in DICT.lenders, but a
//    card bill with no EMI wording belongs to credit_card_obligations).
// A manual LOAN_EMI reclassification always qualifies; any other manual
// category always disqualifies.
function isEmiCandidate(t) {
  if (t.manual_category) return t.manual_category === 'LOAN_EMI';
  // Under Rs.100 = mandate-verification / penny debits (Rs.1, Rs.2, Rs.12),
  // never an instalment.
  if (num(t.debit) < 100) return false;
  const d = t.description;
  if (isBrokerTxn(d) || isMutualFundTxn(d) || IPO_RE.test(up(d))) return false;
  if (has(d, DICT.returnWords) || isChargeDesc(d)) return false;
  const emiKw = hasEmiKeyword(d);
  const lender = hasLender(d);
  if (!emiKw && !lender) return false;
  if (!emiKw && lender === 'SBI CARD') return false;
  return true;
}

// HDFC (and others) print a failed auto-debit as the debit followed by a
// credit of the SAME amount with the SAME narration - no RETURN/BOUNCE
// wording at all; only the balance dipping negative and the later "ACH
// DEBIT RETURN CHARGES" lines give it away. (Real HDFC statement 2026-12:
// 5 bounced EMIs across 4 lenders were invisible.) Marks each such credit
// with reversal_of = <debit txn_id>; idempotent.
const normNarr = d => up(d).replace(/[^A-Z0-9]/g, '');
export function markNarrationReversals(txns) {
  ensureTxnIds(txns);
  const used = new Set();
  txns.forEach((d, i) => {
    if (num(d.debit) <= 0 || d.manual_category) return;
    for (let j = i + 1; j < Math.min(txns.length, i + 6); j++) {
      const c = txns[j];
      if (used.has(c) || num(c.credit) <= 0) continue;
      if (Math.abs(num(c.credit) - num(d.debit)) <= 0.01 && normNarr(c.description) === normNarr(d.description) && daysBetween(d.date, c.date) <= 3) {
        c.reversal_of = d.txn_id; d.reversed_by = c.txn_id; used.add(c); break;
      }
    }
  });
  return txns;
}
const isReversalCredit = t => num(t.credit) > 0 && t.reversal_of !== undefined && t.reversal_of !== null;

// Debits reversed by a return credit: an EMI-like debit followed within 3
// days by a CREDIT of the same amount (+/- Rs.1) whose narration carries a
// return/reversal word, or that is an identical-narration reversal (see
// markNarrationReversals). The pair nets to zero - the EMI was never
// actually paid. Returns a Set of the reversed DEBIT objects.
function findReversedDebits(txns) {
  const out = new Set();
  const used = new Set();
  txns.forEach(d => {
    if (num(d.debit) <= 0) return;
    const desc = d.description || '';
    if (!(hasEmiKeyword(desc) || hasLender(desc))) return;
    const cands = txns.filter(c => !used.has(c) && num(c.credit) > 0 && Math.abs(num(c.credit) - num(d.debit)) <= 1 && (c.reversal_of === d.txn_id || has(c.description, DICT.returnWords) || REFUND_RE.test(up(c.description))) && (parseDateFlexible(c.date) - parseDateFlexible(d.date)) >= 0 && daysBetween(d.date, c.date) <= 3);
    // Same-day, same-amount bounces (HSBC: four Rs.13,400 mandates on one
    // day) pair by the shared mandate reference, not by position.
    const dRefs = refsOf(desc);
    const rev = cands.find(c => c.reversal_of === d.txn_id) || cands.find(c => refsOf(c.description).some(r => dRefs.includes(r))) || cands[0];
    if (rev) {
      out.add(d); used.add(rev);
      // Record the link so the bounce is reported under the debit's lender.
      if (rev.reversal_of === undefined || rev.reversal_of === null) rev.reversal_of = d.txn_id;
      if (d.reversed_by === undefined || d.reversed_by === null) d.reversed_by = rev.txn_id;
    }
  });
  return out;
}

function detectEmiObligations(txns) {
  // A repayment debit qualifies either because the line itself is
  // EMI/ACH/NACH-labeled, OR because the counterparty is a recognized
  // fintech/NBFC lender (KreditBee, Navi, KISETSU, RESPO, INCRED, Amazon
  // Pay Later, etc.) even though the line has no literal "EMI" text at all
  // - which is the normal case for UPI-routed loan repayments in India.
  // Excludes recognized stock/mutual-fund brokers (e.g. "ACH-DR-Indian
  // Clearing Corp") - the generic ACH-DR keyword would otherwise catch
  // routine broker settlement debits as if they were loan EMIs.
  // 2026-12: gate moved into isEmiCandidate() (shared with the card-bill
  // rollup so the two lists can't overlap) and tightened - see its comment.
  // Debits reversed by a same-amount return credit are excluded from the
  // obligation's PAYMENT list (a reversed debit is a failed attempt, not a
  // paid EMI); buildEmiLedger() in bsaUnderwriting.js reports them as
  // bounces instead.
  const reversed = findReversedDebits(txns);
  const debits = txns.filter(t => isEmiCandidate(t) && !reversed.has(t));
  const groups = {};
  debits.forEach(t => {
    // Group by the canonical lender name when one is recognized, so the
    // same lender printed under different description wording across
    // months (e.g. "Navi Finserv Limited" vs "Navi Loans", or "BAJAJ_AUTO_CD"
    // vs "AD~1ADBAJAJFINNEW~...") is counted as one obligation instead of
    // splitting into separate under-threshold groups. Falls back to the
    // free-text party parser for EMI-labeled debits with no recognized
    // lender name (e.g. bank ACH-DR auto-debits).
    const lenderMatch = detectLenderName(t.description);
    // HDFC's own loans print "EMI 165624616 CHQ S165624616..." - the loan
    // number identifies the loan (partyKey alone lumped every HDFC loan
    // into one "EMI CHQ" group).
    const k = lenderMatch ? (LENDER_CANONICAL[lenderMatch] || lenderMatch) : emiGroupKey(t.description);
    if (!groups[k]) groups[k] = [];
    groups[k].push(t);
  });
  const obligations = [];
  Object.entries(groups).filter(([, list]) => list.length >= 2).forEach(([party, list]) => {
    // Every amount cluster becomes its OWN obligation row - never merged
    // or arbitrarily picked - so a genuine second product with the same
    // lender surfaces distinctly instead of corrupting one blended figure.
    // The >=2-occurrence filter above (unchanged from before this fix)
    // already establishes this lender/party is a real recurring
    // counterparty, not a coincidental one-off match, so an individual
    // cluster is trusted even if it itself only has one payment in this
    // statement window (e.g. a second loan taken out late in the period) -
    // dropping it would silently understate the obligation again, exactly
    // the bug being fixed here.
    clusterByAmount(list).forEach(clusterList => {
      const amounts = clusterList.map(t => num(t.debit)).sort((a, b) => a - b);
      const median = amounts[Math.floor(amounts.length / 2)];
      const dates = sortDateStrings(clusterList.map(t => t.date).filter(Boolean));
      // Individual transaction dates/amounts kept alongside the aggregate
      // stats - buildEmiPaymentGrid() needs these to know WHICH months
      // this obligation was actually paid in, not just the overall count.
      obligations.push({ party, amount: median, type: has(clusterList[0].description, ['NACH']) ? 'NACH' : has(clusterList[0].description, ['ECS']) ? 'ECS' : 'EMI', loan_type: classifyLoanType(party, clusterList[0].description), first_seen: dates[0] || '', last_seen: dates[dates.length - 1] || '', count: clusterList.length, transactions: clusterList.map(t => ({ date: t.date, amount: num(t.debit), txn_id: t.txn_id, description: t.description, balance: t.balance })) });
    });
  });
  // Mandate change: the same loan re-registered under a new mandate/loan
  // reference shows up as two obligations of the identical amount, one
  // ending as the other begins (real HDFC statement: PLA14610740501
  // Rs.3,707 Jun-Sep, then "191764719" Rs.3,707 Oct-Nov). Counting both
  // double-counts the EMI and flags the old one as "missed". Merged when the
  // amounts match to the rupee and the second starts within 45 days of the
  // first ending, with no overlap.
  for (let i = 0; i < obligations.length; i++) {
    for (let j = 0; j < obligations.length; j++) {
      const a = obligations[i], b = obligations[j];
      if (i === j || !a || !b || a.merged || b.merged || Math.abs(a.amount - b.amount) > 1) continue;
      const aEnd = parseDateFlexible(a.last_seen), bStart = parseDateFlexible(b.first_seen);
      if (!aEnd || !bStart || bStart <= aEnd || (bStart - aEnd) / 86400000 > 45) continue;
      a.transactions = [...a.transactions, ...b.transactions];
      a.count += b.count; a.last_seen = b.last_seen;
      a.party = `${a.party} → ${b.party}`; a.mandate_changed = true;
      b.merged = true;
    }
  }
  for (let i = obligations.length - 1; i >= 0; i--) if (obligations[i].merged) obligations.splice(i, 1);
  // Probable bounce / penal-charge clusters. Lenders collect bounce charges
  // through the SAME mandate as the EMI, so they print under the lender's
  // name and pass every EMI gate. Bajaj Finance's standard bounce charge is
  // Rs.500 + 18% GST = Rs.590 - a real statement produced a phantom
  // "Rs.590/month Bajaj obligation" this way. A cluster is tagged (never
  // silently dropped) when its amount is exactly a GST-inclusive charge
  // figure (Rs.50-multiple x 1.18) AND the same lender has a much larger
  // obligation (>=10x). Tagged clusters are excluded from total EMI burden
  // and shown in the EMI ledger as charges, for the analyst to confirm.
  // One-time repayments (a lump foreclosure, or a first part-month EMI) are
  // not monthly obligations. A single-payment amount cluster is kept in the
  // EMI burden only if it falls in the last 45 days of the statement (a new
  // loan whose second EMI isn't due yet); otherwise it is tagged
  // one_time_repayment and left out of FOIR. (Real statement: two Vivifi
  // lump repayments of Rs.1.33L and Rs.1.07L had pushed FOIR to 259%.)
  const allD = txns.map(t => parseDateFlexible(t.date)).filter(Boolean);
  const periodEndD = allD.length ? new Date(Math.max(...allD)) : null;
  obligations.forEach(ob => {
    if (ob.count !== 1 || !periodEndD) return;
    const d = parseDateFlexible(ob.last_seen);
    // Recent single payments are kept only as a genuinely NEW loan: not when
    // the same lender already has a recurring EMI (then it's a foreclosure /
    // part-payment - real statement: a one-off Rs.50,000 Moneyview payment
    // next to a Rs.5,611 Moneyview EMI), and not under Rs.1,000 (fees).
    const sameLenderRecurring = obligations.some(o => o !== ob && o.party === ob.party && o.count >= 2);
    // A single successful payment that follows a bounced attempt of the
    // same amount is that instalment's RECOVERY, not a one-off.
    const recoversBounce = [...reversed].some(r => Math.abs(num(r.debit) - ob.amount) <= 1 && emiGroupKey(r.description) === ob.party);
    if (!recoversBounce && d && ((periodEndD - d) / 86400000 > 45 || sameLenderRecurring || ob.amount < 1000)) {
      ob.one_time_repayment = true;
      ob.charge_note = `Single payment of Rs.${ob.amount.toLocaleString('en-IN')} on ${ob.last_seen} with no repeat - treated as a one-time repayment / loan closure, not a monthly EMI (verify).`;
    }
  });
  const isGstChargeAmount = a => { for (let base = 100; base <= 1500; base += 50) { if (Math.abs(a - round2(base * 1.18)) <= 0.5) return true; } return false; };
  obligations.forEach(ob => {
    const bigger = obligations.find(o => o !== ob && o.party === ob.party && o.amount >= ob.amount * 10);
    if (bigger && ob.transactions.every(t => isGstChargeAmount(t.amount))) {
      ob.probable_charges = true;
      ob.charge_note = `Rs.${ob.amount.toLocaleString('en-IN')} matches a GST-inclusive bounce/penal charge figure and the same lender has a Rs.${bigger.amount.toLocaleString('en-IN')} EMI - treated as charges, excluded from EMI burden (verify).`;
    }
  });
  return obligations;
}

// buildEmiPaymentGrid() was replaced (2026-12) by the ledger-driven grid in
// bsaUnderwriting.js buildEmiLedger(): a bounced-then-recovered instalment
// now shows as BOUNCED_RECOVERED in its due month instead of the recovery
// being counted as a second paid EMI.

// Inferred bounce via EMI due-date drift. The keyword-driven ecs_returns
// detector (see runBehaviourDetectors above) can only catch a bounce the
// bank itself printed an explicit RETURN/BOUNCE/INSUFFICIENT-FUNDS/charge
// line for - but a real NACH first-presentment failure very often retries
// automatically the next business day with NO separate "returned" line at
// all. Confirmed real: a Bajaj Finance EMI that debits on the 2nd of the
// month in 7 of its 8 occurrences debited on the 3rd exactly once, with
// zero explicit bounce/charge text anywhere in the statement for that
// month - the ONLY evidence is the date itself landing later than usual.
// This can NEVER be a confirmed bounce from bank-statement text alone (a
// due date landing on a weekend/bank holiday can also shift a genuinely
// healthy payment by a day or two) - every finding here is a MEDIUM
// -confidence inference for manual verification, not folded into the
// HIGH-confidence bank-confirmed ecs_returns list at the same weight (see
// how computeCreditAssessment() merges the two below).
function detectEmiDateDrift(emiObligations, txns) {
  const findings = [];
  (emiObligations || []).forEach(ob => {
    const dated = (ob.transactions || [])
      .map(t => ({ ...t, d: parseDateFlexible(t.date) }))
      .filter(t => t.d)
      .sort((a, b) => a.d - b.d);
    // Needs enough occurrences to establish a real "usual day" pattern - a
    // 2-payment obligation has nothing meaningful to drift away from.
    if (dated.length < 3) return;
    const dayCounts = {};
    dated.forEach(t => { const day = t.d.getDate(); dayCounts[day] = (dayCounts[day] || 0) + 1; });
    // Most frequent day-of-month wins; ties broken toward the earlier day
    // (arbitrary but deterministic - a genuine tie is rare in practice).
    const modal_day = +Object.entries(dayCounts).sort(([dayA, cA], [dayB, cB]) => cB - cA || dayA - dayB)[0][0];
    dated.forEach(t => {
      const actual_day = t.d.getDate();
      const drift_days = actual_day - modal_day;
      // Only LATER-than-usual counts - paid early is never a bounce signal.
      if (drift_days <= 0) return;
      findings.push({
        pattern_type: 'EMI_DATE_DRIFT_SUSPECTED',
        confidence: 'MEDIUM',
        party: ob.party,
        date: t.date,
        amount: t.amount,
        modal_day,
        actual_day,
        drift_days,
        notes: `Inferred from date drift - usual due date is the ${ordinal(modal_day)}, this month's debit landed on the ${ordinal(actual_day)}. Not an explicit bank-reported return; verify manually before treating as a confirmed bounce.`,
      });
    });
  });
  return findings;
}

function detectCcVendorFunding(txns) {
  return txns.filter(t => num(t.credit) > 0 && hasLender(t.description)).map(t => ({ vendor: hasLender(t.description), date: t.date, amount: num(t.credit), description: t.description }));
}

function detectMonthlyCashflow(txns, ecsReturns) {
  const byMonth = {};
  txns.forEach(t => {
    const d = parseDateFlexible(t.date);
    const key = d ? monthSortKey(d) : -1;
    if (!byMonth[key]) byMonth[key] = { key, label: monthLabel(d), total_credit: 0, total_debit: 0, closing_balance: 0, minimum_balance: Infinity, lastDate: d, bounce_count: 0 };
    byMonth[key].total_credit += num(t.credit);
    byMonth[key].total_debit += num(t.debit);
    if (!byMonth[key].lastDate || (d && d >= byMonth[key].lastDate)) { byMonth[key].closing_balance = num(t.balance); byMonth[key].lastDate = d; }
    // Lowest point this account touched during the month - distinct from
    // (and complements) detectLowBalanceDays, which flags specific days
    // crossing a FIXED threshold; this is useful even for an account that
    // never crosses any threshold at all.
    byMonth[key].minimum_balance = Math.min(byMonth[key].minimum_balance, num(t.balance));
  });
  ecsReturns.forEach(r => {
    const d = parseDateFlexible(r.return_date);
    if (!d) return;
    const key = monthSortKey(d);
    if (byMonth[key]) byMonth[key].bounce_count += 1;
  });
  return Object.values(byMonth).filter(m => m.key >= 0).sort((a, b) => a.key - b.key).map(m => ({ month: m.label, total_credit: round2(m.total_credit), total_debit: round2(m.total_debit), closing_balance: round2(m.closing_balance), minimum_balance: round2(m.minimum_balance === Infinity ? 0 : m.minimum_balance), bounce_count: m.bounce_count }));
}

function detectRepeatParties(txns) {
  const groups = {};
  txns.forEach(t => {
    const k = partyKey(t.description);
    if (!k) return;
    if (!groups[k]) groups[k] = { party: k, total_debit: 0, total_credit: 0, transaction_count: 0 };
    groups[k].total_debit += num(t.debit);
    groups[k].total_credit += num(t.credit);
    groups[k].transaction_count += 1;
  });
  return Object.values(groups).filter(g => g.transaction_count >= 2).sort((a, b) => b.transaction_count - a.transaction_count).slice(0, 10).map(g => ({ ...g, total_debit: round2(g.total_debit), total_credit: round2(g.total_credit), flag: (g.total_debit > 0 && g.total_credit > 0 && g.transaction_count >= 4) ? 'SUSPICIOUS' : 'NORMAL' }));
}

function detectRiskFlagsWatchlistPositive(txns, detectors, salaryList, emiPaymentGrid, extras = {}) {
  const risk_flags = [];
  const watchlist = [];
  const positive_signals = [];
  const ledger = extras.emi_ledger;
  const findings = extras.fund_flow_findings || [];

  // Bounces: one flag per bounced INSTALMENT from the EMI ledger (a bounce
  // and its later recovery are one obligation, one bounce - never two
  // flags). Falls back to raw return lines only if no ledger was built.
  if (ledger) {
    ledger.rows.filter(r => r.bounce_type === 'CONFIRMED').forEach(r => risk_flags.push({
      type: 'BOUNCE', date: r.failed_debit.split(', ')[0], amount: r.emi_amount,
      description: `${r.lender}: ${r.bounce_count} bounce(s) on the ${r.due_month} instalment - ${r.recovery_date ? `recovered ${r.recovery_date} (${r.days_to_recover} day(s))` : 'no recovery seen in statement'}${r.bounce_charges ? `, charges Rs.${r.bounce_charges.toLocaleString('en-IN')}` : ''}`,
      severity: r.recovery_date ? 'MEDIUM' : 'HIGH',
    }));
  } else {
    detectors.ecs_returns.forEach(r => { if (r.return_date) risk_flags.push({ type: 'BOUNCE', date: r.return_date, description: `${r.return_type} return - ${r.party}`, amount: r.return_amount, severity: 'HIGH' }); });
  }

  // Missed EMI months - >=2 missed months required (not >=1) to avoid a
  // false positive from a loan simply nearing its own natural end near
  // the statement boundary. This tool has no CIBIL closedDate context by
  // default, so it can't tell "loan ended" from "stopped paying" -
  // framed as a pattern to verify, not a confirmed default.
  (emiPaymentGrid || []).forEach(ob => {
    if (ob.missed_count >= 2) {
      const missedMonths = ob.monthly_grid.filter(g => g.status === 'MISSED').map(g => g.month).join(', ');
      risk_flags.push({ type: 'MISSED_EMI_MONTHS', date: ob.last_seen, description: `${ob.party}: ${ob.missed_count} month(s) with no matching payment (${missedMonths}) - verify against CIBIL whether this loan closed or payments stopped`, amount: ob.amount, severity: ob.missed_count >= 3 ? 'HIGH' : 'MEDIUM' });
    }
  });

  const gamble = txns.filter(t => hasGambling(t.description));
  gamble.forEach(t => risk_flags.push({ type: 'GAMBLING', date: t.date, description: t.description, amount: num(t.debit) || num(t.credit), severity: num(t.debit) > 5000 ? 'HIGH' : 'MEDIUM' }));

  if (detectors.small_loan_disbursals.frequent) risk_flags.push({ type: 'LOAN_STACKING', date: detectors.small_loan_disbursals.disbursals[0]?.date || '', description: `${detectors.small_loan_disbursals.disbursal_count} app-loan disbursals across ${detectors.small_loan_disbursals.lenders_seen.length} lender(s)`, amount: detectors.small_loan_disbursals.total_disbursed, severity: 'HIGH' });

  // (2026-12) The blanket "any POS/aggregator credit = CC_FUNDING" flag and
  // the evidence-free CIRCULAR_TRANSACTION flag were removed: the spec
  // forbids assuming a merchant settlement is a card swipe, or flagging on
  // similar amounts alone. Both shapes are now scored with evidence by the
  // fund-flow engine and only MEDIUM/HIGH findings become flags below.

  // Unexplained cash deposits - flagged whenever they exist at all (no
  // source is traceable by definition); severity escalates once the total
  // becomes large enough to matter to income assessment.
  if (detectors.cash_deposits.detected) {
    const cd = detectors.cash_deposits;
    risk_flags.push({ type: 'UNEXPLAINED_CASH', date: cd.transactions[0]?.date || '', description: `${cd.transaction_count} cash deposit(s) totalling Rs.${cd.total_amount.toLocaleString('en-IN')} with no traceable source`, amount: cd.total_amount, severity: cd.total_amount >= 100000 ? 'HIGH' : 'MEDIUM' });
  }

  // Fund-flow / card-monetisation findings. LOW = informational, never a flag.
  findings.filter(f => f.confidence !== 'LOW').forEach(f => {
    risk_flags.push({ type: f.pattern_type, finding_id: f.finding_id, date: f.date, description: `[${f.finding_id}] ${f.counterparty ? f.counterparty + ': ' : ''}${f.observation}`, amount: Math.max(f.debit_total, f.credit_total), severity: f.confidence === 'HIGH' ? 'HIGH' : 'MEDIUM' });
  });

  const nearZero = txns.filter(t => t.balance !== undefined && t.balance !== null && num(t.balance) >= 0 && num(t.balance) < 500);
  nearZero.forEach(t => risk_flags.push({ type: 'MIN_BAL_CHARGE', date: t.date, description: `Near-zero balance (Rs.${num(t.balance)})`, amount: num(t.balance), severity: 'MEDIUM' }));

  // Large one-time credit inflow via bank transfer (RTGS/NEFT/IMPS) that
  // isn't a recognized salary credit - a strong signal of a new loan
  // disbursal that may not have shown up in a CIBIL pull yet. Threshold is
  // deliberately conservative (>=1.5x avg salary, floor Rs.1,00,000) to
  // limit noise; own-account transfers are now excluded (2026-12).
  const avgSalaryForCredit = salaryList ? salaryList.mean : 0;
  const salaryDates = new Set(salaryList ? salaryList.list.map(r => r.date) : []);
  const bigCredits = txns.filter(t => num(t.credit) > 0 && !salaryDates.has(t.date) && !isSelfTransferTxn(t.description) && !(extras.selfIds && extras.selfIds.has(t.txn_id)) && num(t.credit) >= Math.max(100000, avgSalaryForCredit * 1.5) && /RTGS|NEFT|IMPS/i.test(t.description));
  bigCredits.forEach(t => risk_flags.push({ type: 'LARGE_CREDIT_INFLOW', date: t.date, description: `Large one-time bank-transfer credit - possible new loan disbursal (verify against CIBIL/self-transfers): ${t.description}`, amount: num(t.credit), severity: 'HIGH' }));

  txns.forEach(t => {
    const amt = num(t.debit) || num(t.credit);
    if (amt >= 5000 && amt % 1000 === 0) watchlist.push({ type: 'ROUND_FIGURE', date: t.date, description: t.description, amount: amt });
    if (amt >= 20000 && /UPI/i.test(t.description)) watchlist.push({ type: 'UPI_LARGE', date: t.date, description: t.description, amount: amt });
  });
  // Provident-fund withdrawal - money is being pulled from retirement
  // savings, often a sign of financial need (real statement: Rs.4.15L PF
  // claim, then a Rs.4.05L payout to a bank two days later).
  txns.filter(t => num(t.credit) > 0 && /CLAIM\s*PAYMENT\s*FOR\s*PF|\bPF\s*CLAIM|EPF\w*\s*(?:CLAIM|WITHDRAW|SETTLEMENT|FINAL)|PROVIDENT\s*FUND\s*(?:CLAIM|WITHDRAW|SETTLEMENT)/i.test(t.description)).forEach(t => watchlist.unshift({ type: 'PF_WITHDRAWAL', date: t.date, description: t.description, amount: num(t.credit) }));
  const cheq = detectors.ecs_returns.filter(r => r.return_type === 'CHEQUE' && r.return_date);
  cheq.forEach(r => watchlist.push({ type: 'INWARD_CHEQUE_RETURN', date: r.return_date, description: r.party, amount: r.return_amount }));
  const atmTxns = txns.filter(t => has(t.description, DICT.atm) && num(t.debit) > 0);
  if (atmTxns.length >= 5) watchlist.push({ type: 'FREQUENT_ATM', date: atmTxns[atmTxns.length - 1].date, description: `${atmTxns.length} ATM withdrawals in statement period`, amount: round2(atmTxns.reduce((s, t) => s + num(t.debit), 0)) });
  // LOW fund-flow findings go to the watchlist (informational), not risk flags.
  findings.filter(f => f.confidence === 'LOW').slice(0, 5).forEach(f => watchlist.push({ type: f.pattern_type, date: f.date, description: `[${f.finding_id}] informational: ${f.observation}`, amount: Math.max(f.debit_total, f.credit_total) }));

  if (salaryList) salaryList.list.forEach(t => positive_signals.push({ type: 'REGULAR_SALARY', date: t.date, description: t.description, amount: num(t.credit) }));
  txns.filter(t => has(t.description, DICT.gst) && !BANK_INTERNAL_RE.test(up(t.description))).forEach(t => positive_signals.push({ type: 'GST_PAYMENT', date: t.date, description: t.description, amount: num(t.debit) || num(t.credit) }));
  txns.filter(t => has(t.description, DICT.insurance)).forEach(t => positive_signals.push({ type: 'INSURANCE_PREMIUM', date: t.date, description: t.description, amount: num(t.debit) }));
  txns.filter(t => has(t.description, DICT.epf)).forEach(t => positive_signals.push({ type: 'EPF', date: t.date, description: t.description, amount: num(t.debit) || num(t.credit) }));

  return {
    risk_flags: risk_flags.slice(0, 40),
    watchlist: watchlist.slice(0, 20),
    positive_signals: positive_signals.slice(0, 24),
  };
}

// One primary category per transaction (Part 9 #7: never double-count a
// transaction across report sections). Order is the precedence: a bounce
// line is a bounce before it is a lender debit, an EMI before a NACH
// debit, salary before a business credit, etc.
const TRADING_SUB_CATEGORY = { TRADING_DEPOSIT: 'TRADING_DEPOSIT', TRADING_WITHDRAWAL: 'TRADING_WITHDRAWAL', CLEARING_CREDIT: 'TRADING_CLEARING_CREDIT', CHARGES: 'TRADING_DEMAT_CHARGES', MF_SIP: 'MF_SIP', MF_LUMPSUM: 'MF_INVESTMENT', MF_REDEMPTION: 'MF_REDEMPTION', IPO_APPLICATION: 'IPO_APPLICATION', IPO_REFUND: 'IPO_REFUND', DIVIDEND: 'DIVIDEND' };
export const REPORT_SECTION_OF = cat => {
  if (['SALARY', 'OTHER_INCOME', 'BUSINESS_RECEIPT'].includes(cat)) return 'Executive Summary (Income)';
  if (['LOAN_EMI', 'BOUNCE_RETURN', 'BOUNCE_CHARGE', 'EMI_ATTEMPT_REVERSED', 'LENDER_CHARGES', 'LOAN_DISBURSAL', 'LOAN_REPAYMENT_OTHER', 'CC_BILL_PAYMENT'].includes(cat)) return 'EMI Tracker & Bounces';
  if (/^(TRADING|MF_|IPO_|DIVIDEND|INVESTMENT)/.test(cat)) return 'Trading & Investment';
  if (/^(WALLET_|MERCHANT_SETTLEMENT|SELF_TRANSFER|PERSONAL_TRANSFER|BUSINESS_CREDIT|GAMBLING|FOREX)/.test(cat)) return 'Rotation & Risk Analysis';
  if (/^(CASH_|BANK_CHARGES|INTEREST|UPI_|TRANSFER_|CARD_SPEND|AUTO_DEBIT|ACH_CREDIT|INSURANCE|TAX_GST|EPF|REFUND)/.test(cat)) return 'Banking Behaviour';
  return 'Transaction Details';
};
function primaryCategory(t, tag, sets) {
  if (t.manual_category) return t.manual_category === 'IGNORE' ? 'MANUAL_EXCLUDED' : t.manual_category;
  const id = t.txn_id, cr = tag.dir === 'CR', d = t.description;
  if (sets.returnIds.has(id)) return 'BOUNCE_RETURN';
  if (sets.chargeIds.has(id)) return 'BOUNCE_CHARGE';
  if (sets.reversedIds.has(id)) return 'EMI_ATTEMPT_REVERSED';
  if (sets.lenderChargeIds.has(id)) return 'LENDER_CHARGES';
  if (sets.emiIds.has(id)) return 'LOAN_EMI';
  if (sets.oneTimeRepaymentIds && sets.oneTimeRepaymentIds.has(id)) return 'LOAN_REPAYMENT_OTHER';
  if (sets.salaryIds.has(id)) return 'SALARY';
  if (cr && tag.lender) return 'LOAN_DISBURSAL';
  if (tag.trading_sub) return TRADING_SUB_CATEGORY[tag.trading_sub] || 'TRADING_OTHER';
  if (tag.is_cc_bill) return 'CC_BILL_PAYMENT';
  if (cr && tag.payout_platform) return 'WALLET_PAYOUT';
  if (tag.wallet && tag.wallet_strength === 'STRONG') return cr ? 'WALLET_PAYOUT' : 'WALLET_LOAD';
  if (cr && tag.aggregator && !tag.is_refund) return 'MERCHANT_SETTLEMENT';
  if (tag.is_refund) return 'REFUND';
  if (tag.is_self) return cr ? 'SELF_TRANSFER_IN' : 'SELF_TRANSFER_OUT';
  if (tag.is_atm) return 'CASH_WITHDRAWAL';
  if (tag.is_cash_deposit) return 'CASH_DEPOSIT';
  if (hasGambling(d)) return 'GAMBLING';
  if (hasForex(d)) return 'FOREX';
  if (tag.is_bank_internal) return cr ? 'INTEREST_OR_BANK_CREDIT' : 'BANK_CHARGES';
  if (!cr && tag.lender) return 'LOAN_REPAYMENT_OTHER';
  if (tag.is_insurance) return 'INSURANCE';
  if (tag.is_gst) return 'TAX_GST';
  if (has(d, DICT.epf)) return 'EPF';
  if (sets.secondaryIds.has(id)) return 'OTHER_INCOME';
  if (cr && tag.counterparty_type === 'BUSINESS') return 'BUSINESS_CREDIT';
  if (tag.channel === 'UPI') return cr ? 'UPI_IN' : 'UPI_OUT';
  if (['NEFT', 'IMPS', 'RTGS', 'INTERNAL_TRANSFER', 'CHEQUE'].includes(tag.channel)) return cr ? 'TRANSFER_IN' : 'TRANSFER_OUT';
  if (tag.channel === 'CARD_POS') return cr ? 'CARD_REFUND_OR_CREDIT' : 'CARD_SPEND';
  if (tag.channel === 'NACH_ECS') return cr ? 'ACH_CREDIT' : 'AUTO_DEBIT_OTHER';
  return cr ? 'OTHER_CREDIT' : 'OTHER_DEBIT';
}

const RECOMMENDATION = { LOW: 'STANDARD REVIEW', MEDIUM: 'VERIFY BEFORE DECISION', HIGH: 'DETAILED MANUAL REVIEW' };

// options: { header, config } - header lets rebuildAnalysis() re-run the
// assessment on already-parsed transactions without the original PDF text.
export function computeCreditAssessment(transactions, fullText, detectors, accountHolderOverride = '', options = {}) {
  ensureTxnIds(transactions);
  const header = options.header || detectHeader(fullText, transactions);
  const account_holder = accountHolderOverride || header.account_holder;
  const holderTokens = up(account_holder).split(/\s+/).filter(w => w.length > 2);

  const total_credits = round2(transactions.reduce((s, t) => s + num(t.credit), 0));
  const total_debits = round2(transactions.reduce((s, t) => s + num(t.debit), 0));
  const balances = transactions.map(t => num(t.balance)).filter(b => b > 0 || b === 0);
  const average_monthly_balance = balances.length ? round2(balances.reduce((a, b) => a + b, 0) / balances.length) : 0;
  const closing_balance = transactions.length ? num(transactions[transactions.length - 1].balance) : 0;
  const first = transactions[0];
  const opening_balance = first ? round2(num(first.balance) - num(first.credit) + num(first.debit)) : 0;

  const salary = detectSalary(transactions, holderTokens);
  // A monthly company credit into an account the bank itself labels a
  // SALARY account is salary even when the narration doesn't say so (real
  // Axis "PRESTIGE SALARY ACCOUNT": employer NEFT never contains SALARY).
  if (salary && salary.basis === 'RECURRING_PATTERN_ONLY' && /SALARY/.test(up(header.account_type || '')) && salary.list.length >= 3 && /\b(?:LTD|LIMITED|PVT|PRIVATE|LLP|TECHNOLOGIES|SERVICES|SOLUTIONS|CORP\w*|INDUSTRIES)\b/.test(up(salary.list[0].description))) salary.basis = 'SALARY_ACCOUNT_EMPLOYER_CREDIT';
  const secondary_income = detectSecondaryIncome(transactions, holderTokens, salary ? salary.key : null);
  const allDates = transactions.map(t => parseDateFlexible(t.date)).filter(Boolean);
  const periodStart = allDates.length ? new Date(Math.min(...allDates)) : null;
  const periodEnd = allDates.length ? new Date(Math.max(...allDates)) : null;
  const monthsInPeriod = periodStart ? Math.max(1, Math.round((periodEnd - periodStart) / (30 * 86400000))) : 1;
  const income_analysis = buildIncomeAnalysis(salary, transactions, { parseDate: parseDateFlexible, secondary: secondary_income, irregular: detectors.irregular_credits || [], periodStart, periodEnd });
  // Split salary (2+ credits a month from the employer) would halve a
  // per-credit mean - use the per-MONTH average whenever splits exist.
  const estimated_monthly_income = salary ? (income_analysis.split_months.length ? income_analysis.avg_all : round2(salary.mean)) : (total_credits > 0 ? round2(total_credits / monthsInPeriod) : 0);
  const income_stability = !salary ? 'IRREGULAR' : salary.cv < 0.15 ? 'STABLE' : salary.cv < 0.35 ? 'IRREGULAR' : 'UNSTABLE';

  const emi_obligations = detectEmiObligations(transactions);
  const activeObligations = emi_obligations.filter(o => !o.probable_charges && !o.one_time_repayment);
  const total_emi_burden = round2(activeObligations.reduce((s, e) => s + e.amount, 0));
  const foir_estimate = estimated_monthly_income > 0 ? Math.round((total_emi_burden / estimated_monthly_income) * 100) : 0;
  const emi_date_drift_raw = detectEmiDateDrift(activeObligations, transactions);
  const reversedSet = findReversedDebits(transactions);
  markNarrationReversals(transactions);
  const isReturnLine = t => (has(t.description, DICT.returnWords) && !isChargeDesc(t.description)) || isReversalCredit(t);
  const isChargeLine = t => !!isChargeDesc(t.description) && num(t.debit) > 0;
  const emi_ledger = buildEmiLedger(emi_obligations, transactions, {
    isReturn: isReturnLine, isCharge: isChargeLine, lenderOf: d => detectLenderName(d), partyKey, groupKeyOf: emiGroupKey,
    reversedIds: new Set([...reversedSet].map(t => t.txn_id)), driftFindings: emi_date_drift_raw, parseDate: parseDateFlexible,
  });
  const emi_payment_grid = emi_ledger.grid;
  // A late debit that is actually the RECOVERY of a confirmed bounce is not
  // a separate "suspected failure" - drop it from the drift list.
  const recoveryIds = new Set(emi_ledger.recovery_txn_ids);
  const emi_date_drift = emi_date_drift_raw.filter(f => !transactions.some(t => recoveryIds.has(t.txn_id) && t.date === f.date && round2(num(t.debit)) === round2(f.amount)));
  // Merges the bank-confirmed (keyword-matched) bounces with the
  // inferred-from-date-drift ones into ONE list, tagged so an underwriter
  // can tell them apart (bounce_type: 'CONFIRMED' vs
  // 'INFERRED_DATE_DRIFT'). An unverified date-drift inference never
  // escalates overall_risk the way an explicit, bank-confirmed return does.
  const ecs_returns = [
    ...detectors.ecs_returns.map(r => ({ ...r, bounce_type: 'CONFIRMED' })),
    ...emi_date_drift.map(f => {
      const idx = transactions.findIndex(x => x.date === f.date && round2(num(x.debit)) === round2(f.amount));
      const src = idx >= 0 ? transactions[idx] : null;
      const prev = idx > 0 ? transactions[idx - 1] : null;
      return {
        party: f.party,
        return_type: 'EMI_DATE_DRIFT',
        return_date: f.date,
        return_amount: f.amount,
        balance_before: prev ? num(prev.balance) : null,
        balance_after: src ? num(src.balance) : null,
        charge_date: '',
        charge_amount: 0,
        charge_description: f.notes,
        bounce_type: 'INFERRED_DATE_DRIFT',
      };
    }),
  ];

  // ── Tag once, then run the underwriting layer ────────────────────────
  const tagged = transactions.map(t => tagTransaction(t, holderTokens));
  // Learn the customer's own other-account reference(s) (e.g. "X457385")
  // from transfers already identified as own-account, then treat every
  // other transfer to/from the same reference as own-account too.
  const ownRefs = new Set();
  tagged.forEach(t => { if (t.is_self) (up(t.description).match(/\bX\d{5,8}\b/g) || []).forEach(r => ownRefs.add(r)); });
  if (ownRefs.size) tagged.forEach(t => { if (!t.is_self && !t.manual_category && (up(t.description).match(/\bX\d{5,8}\b/g) || []).some(r => ownRefs.has(r))) { t.is_self = true; t.counterparty_type = 'SELF'; } });
  const salaryIds = new Set(salary ? salary.list.map(t => t.txn_id) : []);
  const emiIds = new Set([...activeObligations.flatMap(o => o.transactions.map(t => t.txn_id)), ...emi_ledger.recovery_txn_ids]);
  const lenderChargeIds = new Set(emi_obligations.filter(o => o.probable_charges).flatMap(o => o.transactions.map(t => t.txn_id)));
  const oneTimeRepaymentIds = new Set(emi_obligations.filter(o => o.one_time_repayment).flatMap(o => o.transactions.map(t => t.txn_id)));
  const returnIds = new Set(transactions.filter(isReturnLine).map(t => t.txn_id));
  const chargeIds = new Set(transactions.filter(isChargeLine).map(t => t.txn_id));
  const reversedIds = new Set([...reversedSet].map(t => t.txn_id));
  const bounceIds = new Set([...returnIds, ...chargeIds, ...reversedIds, ...lenderChargeIds]);
  const gstPresent = tagged.some(t => t.is_gst && t.dir === 'DR');
  const fund_flow = analyzeFundFlows(tagged, { salaryIds, emiIds, bounceIds, isSalaried: !!salary && salary.basis !== 'RECURRING_PATTERN_ONLY', gstPresent, config: options.config });
  const trading_investment = buildTradingInvestment(tagged);
  const banking_summary = buildBankingSummary(tagged, { emiIds });

  const secondarySources = new Set(secondary_income.map(s => s.source));
  const secondaryIds = new Set(transactions.filter(t => num(t.credit) > 0 && secondarySources.has(partyKey(t.description))).map(t => t.txn_id));
  const sets = { salaryIds, emiIds, lenderChargeIds, oneTimeRepaymentIds, returnIds, chargeIds, reversedIds, secondaryIds };
  const findingIdsByTxn = {};
  fund_flow.findings.forEach(f => f.transactions.forEach(e => { (findingIdsByTxn[e.txn_id] = findingIdsByTxn[e.txn_id] || []).push(f.finding_id); }));
  const transaction_classification = {};
  transactions.forEach((t, i) => {
    const cat = primaryCategory(t, tagged[i], sets);
    transaction_classification[t.txn_id] = { primary_category: cat, report_section: REPORT_SECTION_OF(cat), counterparty_type: tagged[i].counterparty_type, channel: tagged[i].channel, finding_ids: (findingIdsByTxn[t.txn_id] || []).join(', '), manual: !!t.manual_category };
  });
  const summaryBlock = { account_holder, bank_name: header.bank_name, account_number: header.account_number, statement_period: header.statement_period, total_credits, total_debits, average_monthly_balance, closing_balance, opening_balance, average_daily_balance: banking_summary.average_daily_balance };
  const reconciliation = buildReconciliation(transactions.map(t => ({ ...t, ...transaction_classification[t.txn_id] })), summaryBlock);

  const cc_vendor_funding = detectCcVendorFunding(transactions);
  const monthly_cashflow = detectMonthlyCashflow(transactions, detectors.ecs_returns);
  const repeat_parties = detectRepeatParties(transactions);
  const { risk_flags, watchlist, positive_signals } = detectRiskFlagsWatchlistPositive(transactions, detectors, salary, emi_payment_grid, { emi_ledger, fund_flow_findings: fund_flow.findings, selfIds: new Set(tagged.filter(t => t.is_self).map(t => t.txn_id)) });

  const bounceCount = emi_ledger.summary.confirmed_bounce_events;
  const unrecovered = emi_ledger.summary.not_recovered;
  let overall_risk = 'LOW';
  if (foir_estimate >= 50 || bounceCount >= 2 || (bounceCount >= 1 && unrecovered >= 1 && foir_estimate >= 30) || detectors.small_loan_disbursals.frequent || fund_flow.counts.HIGH > 0) overall_risk = 'HIGH';
  else if (foir_estimate >= 30 || bounceCount === 1 || fund_flow.counts.MEDIUM > 0) overall_risk = 'MEDIUM';
  // Never an automatic approve/reject (spec Part 8) - the recommendation is
  // the depth of manual review the automated screen suggests.
  const recommendation = RECOMMENDATION[overall_risk];

  const summary_notes = [
    salary ? `${['SALARY_KEYWORD_IN_NARRATION', 'MANUAL_RECLASSIFICATION', 'SALARY_ACCOUNT_EMPLOYER_CREDIT'].includes(income_analysis.basis) ? 'Salary' : 'Recurring credit (salary not confirmed by narration)'} detected (${salary.list.length}x, avg Rs.${estimated_monthly_income.toLocaleString('en-IN')}/month).` : 'No clear recurring salary pattern found - income estimate uses average monthly credits.',
    bounceCount > 0 ? `${bounceCount} confirmed auto-debit bounce(s); ${emi_ledger.summary.recovered} recovered, ${unrecovered} not recovered in the statement.` : 'No confirmed auto-debit bounces.',
    fund_flow.counts.HIGH + fund_flow.counts.MEDIUM > 0 ? `${fund_flow.counts.HIGH} HIGH / ${fund_flow.counts.MEDIUM} MEDIUM fund-rotation or card-monetisation finding(s) need verification.` : '',
    secondary_income.length ? `Possible secondary income source(s) detected: ${secondary_income.map(s => `${s.source} (${s.count}x, avg Rs.${s.mean.toLocaleString('en-IN')})`).join('; ')}.` : '',
    detectors.cash_deposits.detected ? `${detectors.cash_deposits.transaction_count} unexplained cash deposit(s) totalling Rs.${detectors.cash_deposits.total_amount.toLocaleString('en-IN')}.` : '',
    `FOIR ~ ${foir_estimate}% against total EMI burden of Rs.${total_emi_burden.toLocaleString('en-IN')}.`,
    'Automated screen only - not a loan approval or rejection. Verify against salary slips / CIBIL / card and wallet statements before deciding.'
  ].filter(Boolean).join(' ');

  const partial = {
    summary: { ...summaryBlock, account_type: header.account_type || '' },
    credit_assessment: {
      overall_risk, income_stability, estimated_monthly_income, total_emi_burden, foir_estimate, recommendation, summary_notes,
      employer_name: salary ? salary.employer_name : '',
      salary_date: salary ? salary.salary_date : '',
      income_basis: salary ? salary.basis : '',
      decision_note: 'Automated bank-statement screen. It does not approve or reject a loan.',
    },
    risk_flags, watchlist, positive_signals, emi_obligations, emi_payment_grid, emi_date_drift, ecs_returns, cc_vendor_funding, monthly_cashflow, repeat_parties, secondary_income,
    emi_ledger: { rows: emi_ledger.rows, summary: emi_ledger.summary },
    income_analysis, trading_investment, banking_summary, reconciliation,
    fund_flow: { config: fund_flow.config, wallet_summary: fund_flow.wallet_summary, cc_bill_summary: fund_flow.cc_bill_summary, merchant_summary: fund_flow.merchant_summary, counts: fund_flow.counts, pairs_examined: fund_flow.pairs_examined },
    // Kept under the historical key so stored results, the UI and the
    // Excel export all read one consolidated list.
    cashout_patterns: fund_flow.findings,
    transaction_classification,
  };
  partial.analyst_assessment = buildAnalystAssessment({ ...detectors, ...partial });
  return partial;
}

const AMT = /\d{1,2}(?:,\d{2})*,\d{3}(?:\.\d{1,2})?|\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+\.\d{2}/g;
const DATE = /(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})|(\d{1,2}[-\s][A-Za-z]{3}[-\s]\d{2,4})|(\d{4}-\d{2}-\d{2})/;
// SCB (and possibly others) print per-row dates as "May 19" - month name
// FIRST, day SECOND, NO year at all on the row (the year only appears once,
// in the statement header block, e.g. "STATEMENT DATE : 19 May 2026"). The
// DATE regex above requires a year on every row, so these lines never
// matched at all and the whole statement silently produced zero
// transactions. Tried only as a fallback when DATE finds nothing; the
// missing year is borrowed from a defaultYear passed in from the header.
const MONTH_DAY_NO_YEAR = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})\b/i;
const toNum = s => Number(String(s).replace(/,/g, '')) || 0;
// Labeled summary/banner fields (opening balance, statement period, page
// totals, etc.) commonly repeat on every page of a statement and often sit
// right next to a date stamp - without this exclusion they get misread as
// real transaction rows, corrupting both the opening balance and any total
// derived from summing transactions.
const NON_TXN_LABELS = ['OPENING BALANCE', 'CLOSING BALANCE', 'AVAILABLE BALANCE', 'STATEMENT PERIOD', 'STATEMENT DATE', 'TOTAL DEBIT', 'TOTAL CREDIT', 'TOTAL WITHDRAWAL', 'TOTAL DEPOSIT', 'BROUGHT FORWARD', 'CARRIED FORWARD', 'PAGE NO', 'ACCOUNT SUMMARY', 'STATEMENT SUMMARY',
  // Page-footer boilerplate that repeats on every page of most Indian bank
  // statements. Harmless when trailing-narration capture was restricted to
  // a narrow set of generic-looking descriptions, but now that TRAILING_ONLY
  // and HEADER_AND_TRAILING strategies let any transaction absorb trailing
  // lines (see linesToTransactions), an unfiltered footer would otherwise
  // get silently appended to whichever transaction happens to be last on
  // that page.
  'NEVER SHARE YOUR OTP', 'DIAL YOUR BANK', 'REGISTERED OFFICE', 'COMPUTER GENERATED STATEMENT', 'SYSTEM GENERATED STATEMENT', 'DOES NOT REQUIRE ANY SIGNATURE', 'DOES NOT REQUIRE A SIGNATURE', 'END OF STATEMENT', 'END OF REPORT', 'THIS IS A COMPUTER', 'PLEASE CALL FROM YOUR REGISTERED MOBILE', 'CIN:', 'IFSC CODE:', 'TOLL FREE', 'CUSTOMER CARE', 'GSTIN', 'DISCLAIMER', 'STATEMENT GENERATED ON', 'HDFC BANK LIMITED', 'CLOSING BALANCE INCLUDES', 'CONTENTS OF THIS STATEMENT', 'ABOUT:BLANK', 'TRANSACTION CHEQUE', 'NARRATION DATE NUMBER', 'WITHDRAWAL DEPOSIT BALANCE', 'TRANSACTION REMARKS', 'S NO. TRANSACTION', 'WITHDRAWAL AMOUNT', 'DEPOSIT AMOUNT', 'CHEQUE NUMBER TRANSACTION', 'BALANCE (INR)', 'AMOUNT (INR)', 'DATE DESCRIPTION CREDIT DEBIT BALANCE', 'DESCRIPTION CREDIT DEBIT BALANCE'];
// A description left with nothing but the bank's own transaction-type label
// after date/amount stripping ("TRANSFER", "INTEREST", "CLEARING CHEQUES
// 181208") used to be the signal for HSBC-style trailing narration. That
// heuristic was replaced by the bank-aware mergeStrategy selection above
// (see detectMergeStrategy) once it was found to corrupt other banks'
// layouts - kept only as a note here since HSBC's actual behavior (dated
// line already says "TRANSFER"/"INTEREST", detail follows after) is still
// exactly this shape, just now handled via TRAILING_ONLY instead.
const MAX_TRAILING_LINES = 8;
// Footer labels are matched as substrings of a WHOLE line, so a label that
// is also a common counterparty name deletes real transaction narration.
// Confirmed real (Axis statement, 2026-12): 'HDFC BANK LIMITED' (meant for
// HDFC's own page footer) deleted the "ACH-DR-HDFC BANK LIMITED-" header
// line of BOTH of a customer's HDFC loan EMIs every month - Rs.59,497/month
// of obligations invisible to FOIR, and the same would happen to any HDFC
// loan/card narration on any bank's statement. A line carrying a payment
// rail marker is a transaction line, never footer boilerplate.
const TXN_RAIL_MARKER_RE = /\b(?:ACH|NACH|UPI|NEFT|IMPS|RTGS|ECS|INFT|MMT)\b|ACH-|NACH-|UPI\/|NEFT\/|IMPS\/|RTGS\//i;
const isNonTxnLine = line => { const u = line.toUpperCase(); const hit = NON_TXN_LABELS.find(l => u.includes(l)); if (!hit) return false; if (/BALANCE|TOTAL|BROUGHT|CARRIED|STATEMENT|PAGE/.test(hit)) return true; return !TXN_RAIL_MARKER_RE.test(line); };
export function linesToTransactions(lines, defaultYear = '', mergeStrategy = 'TRAILING_ONLY') {
  const txns = []; let prevBal = null; let seededOpening = null;
  // Real-world bank statement PDFs wrap the "Particulars"/description
  // column across physical lines in genuinely DIFFERENT ways depending on
  // the bank, and no single content-based rule can tell all of them apart
  // (this was tried, twice, and each fix that solved one bank's format
  // broke another's - see the comment on detectMergeStrategy() for what
  // was tried and why). Two real strategies exist, selected up front from
  // the detected bank name:
  //
  //  - HEADER_BEFORE (ICICI, Axis): a bare (no date/amount) line
  //    immediately precedes each dated line and IS that transaction's own
  //    header/particulars - merged into `pending`. ICICI additionally has
  //    MORE wrapped detail lines AFTER the dated line (multi-line UPI
  //    remarks); Axis does not. Distinguishing those two needs a second
  //    signal: whether the dated line itself, after stripping date and
  //    amounts, has any real narration left over.
  //
  //  - TRAILING_ONLY (Kotak, SCB, PNB, HDFC, HSBC, and the default for any
  //    unrecognized bank): every dated line is fully self-contained from
  //    the start (date+description+amount+balance together, nothing ever
  //    precedes it) EXCEPT the description occasionally wraps FORWARD
  //    onto a bare continuation line - which always belongs to whichever
  //    transaction most recently closed, never to the transaction after
  //    it. A bare line is therefore NEVER treated as an upcoming
  //    transaction's header in this mode - it commits straight to
  //    trailingTarget (or is discarded, if nothing has been parsed yet -
  //    that's page-header boilerplate before the first real row).
  let pending = '';
  let trailingTarget = null, trailingCount = 0;
  // Only used by HEADER_BEFORE - a 1-line lookahead buffer so a bare line
  // isn't committed until it's known whether ANOTHER bare line follows
  // (confirming it as trailing detail of the transaction before it) or a
  // dated line follows instead (confirming it as the header of the new
  // one).
  let heldLine = null;
  const flushHeld = () => {
    if (heldLine === null) return;
    if (trailingTarget && trailingCount < MAX_TRAILING_LINES) {
      trailingTarget.description = (trailingTarget.description + ' ' + heldLine).replace(/\s+/g, ' ').trim();
      trailingCount++;
    } else {
      pending = pending ? pending + ' ' + heldLine : heldLine;
    }
    heldLine = null;
  };
  // ICICI's PDF table renders the S.No. column at a slightly different
  // baseline than the rest of its own row often enough that pdfToLines()'s
  // row-bucketing keeps it on the SAME reconstructed line as the date, but
  // the S.No. is otherwise indistinguishable from real narration text - a
  // bare "9 04.08.2026 ... EBA//20260804183025 1300.00 279940.65" row would
  // otherwise leave a stray "9" in the parsed description. Only strips a
  // short (1-3 digit) leading token when it's immediately followed by
  // something date-shaped, so this can't eat a legitimate narration that
  // happens to start with a number. Scoped to HEADER_AND_TRAILING
  // (ICICI/PNB) since that's the only observed layout with this artifact.
  const SNO_PREFIX_RE = /^(\d{1,3})\s+(?=\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b|\d{1,2}[-\s][A-Za-z]{3}\b)/;
  // Confirmed real (not a rendering artifact): some ICICI statement export
  // templates embed literal `<style fontName='...' fontSize='...'>text
  // </style>` markup directly in the extracted PDF text layer around each
  // narration fragment. Stripped as early as possible - right when `line`
  // is first built from the raw row text, before ANY keyword matching,
  // partyKey(), or display - so every downstream consumer benefits, not
  // just this function. Keeps the inner text, drops only the tags
  // themselves.
  const STYLE_TAG_RE = /<\/?style[^>]*>/gi;
  // Pre-pass: find the index of the LAST line that will actually parse as
  // a real transaction row (has both a date and an amount). Anything AFTER
  // it, if it never becomes part of a LATER transaction (there is none by
  // definition), is trailing text at the TRUE end of the document - a
  // bank's own sign-off/footer boilerplate ("Sincerly, Team ICICI Bank" -
  // the bank's own wording, typo included, confirmed real) rather than a
  // continuation of the last real transaction's narration. Every bank's
  // exact sign-off wording differs, so this is positional (before vs.
  // after the last real row), not a keyword list to maintain - the same
  // root problem class as the S.No. leak above, just at the other end of
  // the document.
  // HDFC prints the true opening balance only in the end-of-statement
  // summary ("Opening Balance  Dr Count  Cr Count ..." header, values on
  // the next line). Used to seed the first row (verified the same way).
  let summaryOpening = null;
  lines.forEach((raw, i) => {
    if (summaryOpening === null && /OPENING\s+BALANCE/i.test(raw) && /DR\s*COUNT|DEBITS/i.test(raw) && lines[i + 1]) {
      const m = lines[i + 1].match(AMT);
      if (m) summaryOpening = toNum(m[0]);
    }
  });
  let lastTxnLineIndex = -1;
  lines.forEach((raw, i) => {
    const cleaned = raw.replace(STYLE_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!cleaned || isNonTxnLine(cleaned)) return;
    const hasDate = DATE.test(cleaned) || (defaultYear && MONTH_DAY_NO_YEAR.test(cleaned));
    const hasAmount = !!cleaned.match(AMT);
    if (hasDate && hasAmount) lastTxnLineIndex = i;
  });
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const raw = lines[lineIdx];
    let line = raw.replace(STYLE_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
    // HSBC prints the column word "Balance" between rows at random heights:
    // alone, or glued after a row's balance. It is never narration.
    if (/^balance$/i.test(line)) continue;
    line = line.replace(/(\d)\s+Balance$/i, '$1');
    if (!line) continue;
    if (isNonTxnLine(line)) {
      // Axis (and others) print "OPENING BALANCE 170375.98" right before the
      // first row. Without it the first row has no prior balance, its
      // debit/credit can't be derived from the balance delta, and it was
      // silently recorded as Rs.0 (real Axis statement: a Rs.2,000 first
      // debit vanished, opening balance came out Rs.2,000 wrong).
      // Only a bare "OPENING BALANCE <amount>" line counts (IDFC repeats an
      // "OPENING BALANCE AS ON <date> : <amount>" banner on every page with
      // an unrelated figure), and the seed is verified against the first
      // row below before it is trusted.
      const obm = line.trim().match(/^OPENING\s+BALANCE\s*:?\s*(?:INR|RS\.?)?\s*([\d,]+\.\d{2})\s*(?:CR)?$/i);
      if (!txns.length && prevBal === null && obm) seededOpening = toNum(obm[1]);
      heldLine = null; pending = ''; trailingTarget = null; continue;
    }
    if (mergeStrategy === 'HEADER_AND_TRAILING') {
      const snoMatch = line.match(SNO_PREFIX_RE);
      if (snoMatch) line = line.slice(snoMatch[0].length);
    }
    let dm = line.match(DATE);
    let resolvedDate = dm ? dm[0] : '';
    if (!dm && defaultYear) {
      const mdm = line.match(MONTH_DAY_NO_YEAR);
      if (mdm) { dm = mdm; resolvedDate = `${mdm[2]}-${mdm[1]}-${defaultYear}`; }
    }
    const amounts = line.match(AMT);
    if (!dm || !amounts) {
      // Nothing left to attach to at the true end of the document -
      // discard rather than merging into the last transaction's
      // description or holding it for a "next" header that will never come.
      if (lastTxnLineIndex >= 0 && lineIdx > lastTxnLineIndex) { heldLine = null; continue; }
      if (mergeStrategy === 'TRAILING_ONLY') {
        if (trailingTarget && trailingCount < MAX_TRAILING_LINES) {
          trailingTarget.description = (trailingTarget.description + ' ' + line).replace(/\s+/g, ' ').trim();
          trailingCount++;
        }
        // else: boilerplate before the first real transaction - discard.
      } else {
        flushHeld();
        heldLine = line;
      }
      continue;
    }
    // The LAST amount on a row is the running balance - it can legitimately
    // be 0.00 or negative (overdrawn by a failed debit). Two real HDFC bugs
    // (2026-12): (a) "0.00" was filtered out as "not an amount", so the
    // previous number on the row was taken as the balance; (b) the minus
    // sign in "-4,277.53" was never read, so an overdrawn balance became
    // positive and the debit/credit amounts derived from the balance
    // change came out wrong (a Rs.4,358.18 bounced EMI read as Rs.4,196.88).
    const lastAmt = amounts[amounts.length - 1];
    const lastIdx = line.lastIndexOf(lastAmt);
    const balNeg = lastIdx > 0 && /-\s*$/.test(line.slice(Math.max(0, lastIdx - 2), lastIdx));
    const balVal = toNum(lastAmt) * (balNeg ? -1 : 1);
    const nums = [...amounts.slice(0, -1).map(toNum).filter(n => n > 0), balVal];
    if (nums.length === 1 && balVal <= 0) { heldLine = null; pending = ''; trailingTarget = null; continue; }
    if (mergeStrategy !== 'TRAILING_ONLY' && heldLine !== null) { pending = pending ? pending + ' ' + heldLine : heldLine; heldLine = null; }
    const balance = nums[nums.length - 1]; let debit = 0, credit = 0, amount = 0, isFirst = false;
    if (prevBal === null && seededOpening === null && summaryOpening !== null) seededOpening = summaryOpening;
    if (prevBal === null && seededOpening !== null) {
      const delta = Math.abs(round2(balance - seededOpening));
      if (nums.slice(0, -1).some(n => Math.abs(n - delta) < 0.01)) prevBal = seededOpening;
      seededOpening = null;
    }
    if (prevBal !== null) { const delta = round2(balance - prevBal); amount = Math.abs(delta); if (delta >= 0) credit = amount; else debit = amount; }
    else { amount = nums.length > 1 ? Math.max(...nums.slice(0, -1)) : 0; isFirst = true; }
    prevBal = balance;
    const fullLine = pending ? pending + ' ' + line : line;
    pending = ''; trailingTarget = null; trailingCount = 0;
    let desc = fullLine.replace(dm[0], ' ');
    // Remove the overdrawn balance together with its minus sign, so the
    // narration of a failed debit stays identical to its reversal's.
    if (balNeg) { const bi = desc.lastIndexOf(lastAmt); if (bi >= 0) desc = desc.slice(0, bi).replace(/-\s*$/, '') + ' ' + desc.slice(bi + lastAmt.length); }
    amounts.forEach(a => { desc = desc.replace(a, ' '); });
    desc = desc.replace(/\s+/g, ' ').trim();
    // Axis prints an "Init. Br" branch code (e.g. "008", "245") as the last
    // column - not part of the narration.
    if (mergeStrategy === 'HEADER_ONLY') desc = desc.replace(/\s\d{3,4}$/, '');
    if (isFirst && amount > 0) {
      const u = desc.toUpperCase();
      if (/\bCR\b|CREDIT/.test(u) || has(desc, DICT.salaryKeywords)) credit = amount;
      else if (/\bDR\b|DEBIT/.test(u) || has(desc, DICT.returnWords) || hasEmiKeyword(desc)) debit = amount;
    }
    const txn = { date: resolvedDate, description: desc, debit, credit, balance, _amts: nums.slice(0, -1) };
    txns.push(txn);
    // TRAILING_ONLY and HEADER_AND_TRAILING both always capture whatever
    // bare lines follow as this transaction's own continuation.
    // HEADER_ONLY (Axis) never does - nothing ever follows a dated line
    // there, so any bare line that DOES appear is unambiguously the next
    // transaction's header, not trailing detail of this one. An earlier
    // version tried to decide this per-transaction from whether the dated
    // line's own residual text contained letters, but PNB's dated lines
    // always end in a bare "Cr."/"Dr." suffix that defeated that test
    // (looked "complete" like Axis, but PNB genuinely needs trailing
    // capture just as much as ICICI does) - a fixed per-bank strategy
    // sidesteps that false signal entirely.
    trailingTarget = (mergeStrategy === 'HEADER_ONLY') ? null : txn;
  }
  flushHeld();
  normalizeStatementOrder(txns);
  txns.forEach(t => { delete t._amts; });
  return txns;
}

// Statements printed NEWEST-FIRST (HSBC "Search results" export) were read
// as oldest-first: every debit/credit is derived from the balance change
// against the previous row, so each amount came from the neighbouring row
// and debits/credits flipped (real HSBC statement, 2026-12: opening and
// closing balance swapped, salary Rs.1.1L read as Rs.26k, 9 of 11 bounce
// amounts wrong). Detected from the dates (first row later than last row),
// or - for a one-day statement - from which direction the balance chain
// matches the printed amounts. Reversed in place and amounts re-derived.
// Idempotent: an ascending list is left alone.
export function isStatementDescending(txns) {
  if (!Array.isArray(txns) || txns.length < 2) return false;
  const dates = txns.map(t => parseDateFlexible(t.date));
  const firstD = dates.find(Boolean), lastD = [...dates].reverse().find(Boolean);
  if (firstD && lastD && +firstD !== +lastD) return firstD > lastD;
  if (!txns.some(t => t._amts)) return false;
  const hit = (a, b, t) => (t._amts || []).some(x => Math.abs(Math.abs(round2(num(a.balance) - num(b.balance))) - x) < 0.01);
  let asc = 0, desc = 0;
  for (let i = 1; i < txns.length; i++) { if (hit(txns[i], txns[i - 1], txns[i])) asc++; if (hit(txns[i - 1], txns[i], txns[i - 1])) desc++; }
  return desc > asc;
}
export function normalizeStatementOrder(txns) {
  if (!isStatementDescending(txns)) return txns;
  txns.reverse();
  txns.forEach((t, i) => {
    t.debit = 0; t.credit = 0;
    if (i > 0) {
      const delta = round2(num(t.balance) - num(txns[i - 1].balance));
      if (delta >= 0) t.credit = delta; else t.debit = -delta;
      return;
    }
    // Oldest row: no earlier balance to compare with - same keyword
    // heuristic linesToTransactions uses for a first row.
    const amt = t._amts && t._amts.length ? Math.max(...t._amts) : 0;
    if (!amt) return;
    const u = up(t.description);
    if (/\bCR\b|CREDIT/.test(u) || has(t.description, DICT.salaryKeywords)) t.credit = amt;
    else if (/\bDR\b|DEBIT/.test(u) || has(t.description, DICT.returnWords) || hasEmiKeyword(t.description)) t.debit = amt;
  });
  return txns;
}
// Picks which linesToTransactions() merge strategy to use, from the bank
// name detected in the header block. Tried a single universal
// content-based heuristic twice before this (see linesToTransactions'
// comment) and each attempt fixed some banks' layouts while corrupting
// others' - the layouts are genuinely incompatible, not just differently
// worded, so bank-aware selection is the actual fix.
//  - HEADER_AND_TRAILING: a bare header line precedes each dated line AND
//    more wrapped detail always follows it (ICICI, Punjab National Bank).
//  - HEADER_ONLY: a bare header line precedes each dated line and NOTHING
//    follows it (Axis).
//  - TRAILING_ONLY (default for everything else, including any
//    unrecognized bank): every dated line is self-contained from the
//    start; a bare line that appears afterward is always this same
//    transaction's description wrapping forward, never a new header
//    (Kotak, HDFC, HSBC, Standard Chartered).
const HEADER_AND_TRAILING_BANKS = ['ICICI BANK', 'ICICI', 'PUNJAB NATIONAL BANK', 'PNB'];
const HEADER_ONLY_BANKS = ['AXIS BANK'];
function detectMergeStrategy(bankName) {
  if (HEADER_AND_TRAILING_BANKS.includes(bankName)) return 'HEADER_AND_TRAILING';
  if (HEADER_ONLY_BANKS.includes(bankName)) return 'HEADER_ONLY';
  return 'TRAILING_ONLY';
}
async function pdfToLines(arrayBuffer, password = '') {
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer, ...(password ? { password } : {}) }).promise; const allLines = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p); const content = await page.getTextContent(); const rows = {};
    content.items.forEach(it => { if (!it.str || !it.str.trim()) return; const y = Math.round(it.transform[5]); const key = Math.round(y / 3) * 3; (rows[key] = rows[key] || []).push({ x: it.transform[4], s: it.str }); });
    Object.keys(rows).map(Number).sort((a, b) => b - a).forEach(k => {
      const line = rows[k].sort((a, b) => a.x - b.x).map(o => o.s).join(' ').replace(/\s+/g, ' ').trim();
      // Some PDF generators (accessibility/tagged text layers, table-cell
      // rendering quirks) emit the exact same row twice in a row - without
      // this, every duplicated transaction row gets counted twice.
      if (line && line === allLines[allLines.length - 1]) return;
      allLines.push(line);
    });
  }
  return allLines;
}

// ─────────────────────────────────────────────────────────────────────────
// UNDERWRITING TAGGER (2026-12 enhancement)
// One structured tag per transaction, computed ONCE, so every downstream
// section (fund-flow engine, trading, salary, banking behaviour,
// reconciliation) reads the same classification instead of re-running its
// own keyword match and drifting out of sync. Pure narration/amount facts
// only - no inference lives here; bsaUnderwriting.js does the inferring.
// ─────────────────────────────────────────────────────────────────────────

// UPI VPA handles ("rahul@paytm", "9876543210@ybl") name the PAYER'S APP,
// not a counterparty - "@paytm" in a narration says nothing about a Paytm
// wallet. Stripped before any wallet match so a plain P2P UPI transfer from
// a Paytm/PhonePe user is never mistaken for a wallet transaction.
const VPA_HANDLE_RE = /[A-Z0-9._-]+@[A-Z][A-Z0-9]*/g;
const stripVpa = u => u.replace(VPA_HANDLE_RE, ' ');

// STRONG = the narration names the wallet company/product as the
// counterparty. WEAK = a bare brand mention that is just as likely the
// payer's/payee's UPI app ("PAYMENT FROM PHONEPE") or a merchant purchase
// routed through the brand's gateway - listed for visibility, never used
// alone as wallet-loading evidence.
const WALLET_LOAD_WORDS_RE = /ADD\s*MONEY|\bWALLET\b|TOP\s*-?\s*UP|TOPUP|LOAD\s*MONEY|WALLET\s*LOAD|WALLET\s*WITHDRAW/;
const WALLET_ENTITIES = [
  { name: 'MOBIKWIK', strong: /MOBIKWIK|ONE\s*MOBIKWIK/ },
  { name: 'FREECHARGE', strong: /FREECHARGE/ },
  // "AIRTEL PAYMENTS BANK" at the end of a UPI narration is just the PAYEE'S
  // BANK (real statement: a Rs.48,711 P2A transfer to a person banking with
  // Airtel Payments Bank was read as a wallet load). Strong only with
  // explicit wallet wording.
  { name: 'AIRTEL PAYMENTS BANK', strong: /AIRTEL\s*MONEY/, weak: /AIRTEL\s*PAYMENTS?\s*BANK/ },
  { name: 'OLA MONEY', strong: /OLA\s*MONEY|OLAMONEY/ },
  { name: 'JIO PAYMENTS', strong: /JIO\s*MONEY|JIOMONEY/, weak: /JIO\s*PAYMENTS?\s*BANK/ },
  { name: 'PAYZAPP', strong: /PAYZAPP/ },
  { name: 'AMAZON PAY', strong: /AMAZON\s*PAY\s*(?:WALLET|BALANCE|ADD\s*MONEY)|ADD\s*MONEY.*AMAZON/, weak: /AMAZON\s*PAY(?!\s*LATER)|AMAZONPAY|\bAPAY\b/ },
  { name: 'PAYTM', strong: /PAYTM\s*WALLET|PAYTMWALLET|\bONE\s*97\b|ONE97|PAYTM\s*ADD\s*MONEY/, weak: /PAYTM(?!\s*(?:PAYMENTS?\s*SERVICES?|PAYMENT\s*GATEWAY|PG\b|MONEY|FIRST\s*GAMES|POS|QR|MALL))/ },
  { name: 'PHONEPE', strong: /PHONE\s*PE\s*(?:WALLET|PRIVATE|PVT)|PPE\s*WALLET|PHONEPE\s*WD\b/, weak: /PHONE\s*PE(?!\s*(?:PG\b|PAYMENT\s*GATEWAY|MERCHANT))/ },
];
// Card-funded rent / education / tax payment platforms. A CREDIT from one
// of these is money a cardholder paid on a card landing in a bank account -
// a known card-monetisation payout route (self-paid "rent" to a relative's
// or own second account). A DEBIT to them is just a payment.
const PAYOUT_PLATFORM_RE = /NOBROKER|RED\s*GIRAFFE|REDGIRAFFE|HOUSING\.?\s*COM|HOUSING\s*PAY|CRED\s*RENT|RENT\s*PAY|RENTPAY|MAGICBRICKS\s*PAY|PAYTM\s*RENT/;
// Credit-card bill payment signal. CRED is overwhelmingly a card-bill app;
// MobiKwik/Freecharge/Amazon Pay only count as a CARD BILL when the
// narration says so explicitly (otherwise they are wallet top-ups).
// "IB BILLPAY DR-HDFC5X-653029XXXXXX5131" = HDFC net-banking credit-card bill
// payment (masked card number) - real HDFC statement, 2026-12.
const CC_BILL_RE = /\bCRED\b|BILLPAY\b.*X{4,}\d{3,4}|CREDIT\s*CARD|CREDITCARD|\bCC\s*(?:BILL|PAYMENT|PAY|DUES?)\b|CARD\s*(?:BILL|DUES?)\b|CCBILL|\bBBPS\b.*CARD|\bPAVC\b|SBI\s*CARD|SBICARD|\bAMEX\b|AMERICAN\s*EXPRESS|\bONECARD\b|\bCCPAY/;
// A CRED debit that explicitly says rent/education/tax is a payment made
// through CRED, not a card bill.
const CRED_NON_BILL_RE = /RENT|EDUCATION|SCHOOL\s*FEE|TAX|MAINTENANCE|DEPOSIT/;
// Payment aggregators / merchant-settlement providers. Matched on CREDITS
// only - a debit through Razorpay/PayU is just an online purchase.
const AGGREGATOR_ENTITIES = [
  ['RAZORPAY', /RAZORPAY|RAZOR\s*PAY/], ['CASHFREE', /CASHFREE/], ['PAYU', /\bPAYU/], ['PINE LABS', /PINE\s*LABS|PINELABS/],
  ['PAYTM PAYMENTS SERVICES', /PAYTM\s*PAYMENTS?\s*SERVICES?|\bPPSL\b|PAYTM\s*SETTLEMENT|PAYTM\s*MERCHANT/],
  ['PHONEPE PG', /PHONE\s*PE\s*(?:PG\b|PAYMENT\s*GATEWAY|MERCHANT|SETTLEMENT)/],
  ['BHARATPE', /BHARAT\s*PE|RESILIENT\s*INNOVATIONS/], ['BILLDESK', /BILLDESK/], ['EASEBUZZ', /EASEBUZZ/], ['MSWIPE', /MSWIPE/],
  ['INNOVITI', /INNOVITI/], ['EZETAP', /EZETAP/], ['MOSAMBEE', /MOSAMBEE/], ['WORLDLINE', /WORLDLINE/], ['CCAVENUE', /CCAVENUE|AVENUES\s*INDIA/],
  ['JUSPAY', /JUSPAY/], ['INSTAMOJO', /INSTAMOJO/], ['ZAAKPAY', /ZAAKPAY/], ['GETEPAY', /GETEPAY/], ['PAYGLOCAL', /PAYGLOCAL/], ['ATOM', /ATOM\s*TECH/],
  ['POS / MERCHANT SETTLEMENT', /POS\s*SETTLEMENT|MERCHANT\s*SETTLEMENT|CARD\s*SETTLEMENT|\bMSF\b|CASH\s*@\s*POS|CC\s*FUNDING/],
];
const REFUND_RE = /\b(?:REFUND|RFND|REVERSAL|REVERSED|REV|CASHBACK|CASH\s*BACK|CHARGEBACK|CHARGE\s*BACK)\b|INCENTIVE|CASHBACK|REWARD/;
// Merchant/business category from counterparty-name tokens (B: merchant
// categories to examine). Order matters - first hit wins.
const MERCHANT_CATEGORY_RULES = [
  ['EDUCATION', /\b(?:SCHOOL|COLLEGE|ACADEMY|INSTITUTE|EDUCATION|EDUCATIONAL|UNIVERSITY|CLASSES|TUTORIALS?|COACHING|VIDYALAYA|VIDYA)\b/],
  ['HEALTHCARE', /\b(?:HOSPITALS?|CLINIC|PHARMA|PHARMACY|MEDICALS?|DIAGNOSTICS?|HEALTHCARE|NURSING|DENTAL|LABS)\b/],
  ['TRAVEL', /\b(?:TRAVELS?|TOURS?|HOLIDAYS|TOURISM|YATRA)\b/],
  ['CONSULTANCY', /\b(?:CONSULT\w*|ADVISORY|ADVISORS|SOLUTIONS)\b/],
  ['RETAIL', /\b(?:TRADERS|ENTERPRISES?|STORES?|MART|RETAIL|AGENC(?:Y|IES)|MOBILES|ELECTRONICS|JEWELL?ERS|GARMENTS|SUPERMARKET|KIRANA)\b/],
  ['SERVICES', /\b(?:SERVICES|MOTORS|AUTOMOBILES|INFRA|BUILDERS|DEVELOPERS|CONSTRUCTIONS?|LOGISTICS|CATERERS|EVENTS)\b/],
  ['COMMERCIAL', /\b(?:PVT|PRIVATE\s+LIMITED|LIMITED|LTD|LLP|CORPORATION|CORP|INDUSTRIES|& CO|AND CO)\b/],
];
const TRADING_CHARGE_RE = /BROKERAGE|\bDP\s*CH|DEMAT|\bAMC\s*CH|CDSL|NSDL|DP\s*CHARGES|STT\b/;
const CLEARING_RE = /NSCCL|NSE\s*CLEARING|\bICCL\b|INDIAN\s*CLEARING|CLEARING\s*CORP/;
const IPO_RE = /\bIPO\b|\bASBA\b|IPO\s*MANDATE|BLOCK\s*AMOUNT.*IPO/;
const DIVIDEND_RE = /\bDIV\b|DIVIDEND|INT\s*DIV|FINAL\s*DIV|INTERIM\s*DIV/;
const SALARY_KW_RE = /SALARY|\bSAL\b|SAL\s*CR|SAL-|SAL\/|PAYROLL|WAGES/;
// Accrued interest / bank's own charges - money that is not a counterparty
// movement at all and must never pair into a rotation finding.
const BANK_INTERNAL_RE = /\b[CSIU]GST\s*@|INT\.?\s*PD|INTEREST\s*(?:PAID|CREDIT|CR)|\bINT\s*CR\b|SMS\s*CHG|CHARGES?\b.*(?:SMS|ATM|DEBIT\s*CARD|AMC|GST)|\bGST\s*ON\s*CHG|ANNUAL\s*FEE|CONSOLIDATED\s*CHARGES|MIN\s*BAL|NON\s*MAINT|TDS\b/;

function detectChannel(u) {
  if (has(u, DICT.cashDeposit)) return 'CASH_DEPOSIT';
  if (has(u, DICT.atm)) return 'ATM_CASH';
  if (/\bUPI\b|UPI\/|UPI-/.test(u)) return 'UPI';
  if (/\bRTGS\b/.test(u)) return 'RTGS';
  if (/\bNEFT\b/.test(u)) return 'NEFT';
  if (/\bIMPS\b|\bMMT\b|P2A/.test(u)) return 'IMPS';
  if (/\bNACH\b|\bACH\b|ACH-|\bECS\b|AUTO_?CD|AD~|STANDING\s*INSTRUCTION|\bSI\b/.test(u)) return 'NACH_ECS';
  if (/\bCHQ\b|CHEQUE|\bCLG\b|CLEARING/.test(u)) return 'CHEQUE';
  if (/\bPOS\b|\bPCD\b|\bVPS\b|\bIPS\b|DEBIT\s*CARD|\bECOM\b/.test(u)) return 'CARD_POS';
  if (/\bINFT\b|\bINF\b|\bTFR\b|TRANSFER/.test(u)) return 'INTERNAL_TRANSFER';
  return 'OTHER';
}

// Exported so tests and the reclassification UI can inspect exactly what
// the tagger saw. `holderTokens` = account holder's name tokens (>2 chars).
export function tagTransaction(t, holderTokens = []) {
  const desc = t.description || '';
  const u = up(desc);
  const uNoVpa = stripVpa(u);
  const credit = num(t.credit), debit = num(t.debit);
  const dir = credit > 0 ? 'CR' : 'DR';
  const amount = credit || debit;
  const counterparty = partyKey(desc);

  let wallet = null, wallet_strength = null;
  for (const w of WALLET_ENTITIES) {
    if (w.strong.test(uNoVpa)) { wallet = w.name; wallet_strength = 'STRONG'; break; }
    if (w.weak && w.weak.test(uNoVpa)) { wallet = w.name; wallet_strength = WALLET_LOAD_WORDS_RE.test(uNoVpa) ? 'STRONG' : 'WEAK'; break; }
  }
  const isCredApp = CRED_APP_RE.test(uNoVpa);
  let is_cc_bill = dir === 'DR' && CC_BILL_RE.test(uNoVpa) && !(isCredApp && CRED_NON_BILL_RE.test(uNoVpa));
  // A wallet top-up that merely names the card used to fund it is still a
  // top-up, but "MOBIKWIK CREDIT CARD BILL" is a card bill - the explicit
  // card wording wins only when no wallet-load wording is present.
  if (is_cc_bill && wallet && WALLET_LOAD_WORDS_RE.test(uNoVpa)) is_cc_bill = false;
  if (is_cc_bill) { wallet = wallet && wallet_strength === 'STRONG' && !CC_BILL_RE.test(uNoVpa) ? wallet : null; }
  const payout_platform = (PAYOUT_PLATFORM_RE.exec(uNoVpa) || [])[0] || (dir === 'CR' && isCredApp ? 'CRED' : null);
  const aggregatorHit = dir === 'CR' ? AGGREGATOR_ENTITIES.find(([, re]) => re.test(uNoVpa)) : null;
  const aggregator = aggregatorHit ? aggregatorHit[0] : null;
  const is_refund = REFUND_RE.test(u) && !has(u, DICT.returnWords);
  const is_return = (has(u, DICT.returnWords) && !isChargeDesc(u)) || isReversalCredit(t);
  const is_charge = !!isChargeDesc(u);
  const broker = isBrokerTxn(desc) ? brokerLabel(desc) : null;
  const is_mf = isMutualFundTxn(desc);
  const lender = hasLender(desc) ? detectLenderName(desc) : null;
  // Own-account detection. Beyond SELF/OWN A/C wording and 2+ name tokens,
  // real narrations truncate or glue the holder's name: "AMBATISIVAPRASADRED"
  // (IMPS), "AMBATISI/STATEBAN" (IMPS, 8 chars), "AMBATI S/SBIN" (UPI,
  // surname + first initial). Compact-prefix and surname+initial rules catch
  // those. (Real Axis statement, 2026-12: Rs.20L+ of own-account money had
  // been read as third-party pass-through.)
  const holderCompact = holderTokens.join('');
  const cpCompact = counterparty.replace(/\s+/g, '');
  const initialRe = holderTokens.length >= 2 ? new RegExp(`(?:^|[^A-Z])${holderTokens[0]}\\s*${holderTokens[1][0]}(?:[^A-Z]|$)`) : null;
  const is_self = isSelfTransferTxn(desc) || (holderTokens.length >= 2 && holderTokens.filter(tok => counterparty.includes(tok)).length >= 2) || (holderTokens.length === 1 && counterparty === holderTokens[0]) ||
    (holderCompact.length >= 10 && cpCompact.includes(holderCompact.slice(0, 8))) || (!!initialRe && initialRe.test(uNoVpa));
  const merchantRule = MERCHANT_CATEGORY_RULES.find(([, re]) => re.test(uNoVpa));
  const merchant_category = merchantRule ? merchantRule[0] : null;
  const channel = detectChannel(u);

  let trading_sub = null;
  if (IPO_RE.test(u)) trading_sub = dir === 'DR' ? 'IPO_APPLICATION' : 'IPO_REFUND';
  else if (broker || CLEARING_RE.test(u) || is_mf) {
    if (TRADING_CHARGE_RE.test(u)) trading_sub = 'CHARGES';
    else if (is_mf) trading_sub = dir === 'DR' ? (/\bSIP\b/.test(normalizeSpacedAbbrev(u)) ? 'MF_SIP' : 'MF_LUMPSUM') : 'MF_REDEMPTION';
    else if (CLEARING_RE.test(u) && dir === 'CR') trading_sub = 'CLEARING_CREDIT';
    else trading_sub = dir === 'DR' ? 'TRADING_DEPOSIT' : 'TRADING_WITHDRAWAL';
  } else if (TRADING_CHARGE_RE.test(u) && /DEMAT|CDSL|NSDL|\bDP\b/.test(u)) trading_sub = 'CHARGES';
  if (!trading_sub && dir === 'CR' && DIVIDEND_RE.test(u) && !SALARY_KW_RE.test(u)) trading_sub = 'DIVIDEND';

  let counterparty_type = 'UNKNOWN';
  if (is_self) counterparty_type = 'SELF';
  else if (lender) counterparty_type = 'LENDER';
  else if (broker || is_mf || trading_sub) counterparty_type = 'BROKER';
  else if (aggregator) counterparty_type = 'AGGREGATOR';
  else if (wallet && wallet_strength === 'STRONG') counterparty_type = 'WALLET';
  else if (is_cc_bill) counterparty_type = 'CARD_ISSUER';
  else if (merchant_category) counterparty_type = 'BUSINESS';
  else if (channel === 'ATM_CASH' || channel === 'CASH_DEPOSIT') counterparty_type = 'CASH';
  // Individual: a P2P rail and a short, purely alphabetic party name with no
  // business token. Heuristic only - used to weight evidence, never as a
  // finding on its own.
  else if (['UPI', 'IMPS', 'NEFT', 'RTGS'].includes(channel) && counterparty && counterparty.split(' ').length <= 3) counterparty_type = /UPI\/P2M\//.test(u) ? 'MERCHANT' : 'INDIVIDUAL';

  return {
    txn_id: t.txn_id, date: t.date, d: parseDateFlexible(t.date), description: desc, debit, credit, amount, dir,
    balance: t.balance === undefined || t.balance === null ? null : num(t.balance),
    channel, counterparty, counterparty_type, wallet, wallet_strength, is_cc_bill, payout_platform, aggregator,
    is_refund, is_return, is_charge, broker, is_mf, lender, is_self, merchant_category, trading_sub,
    is_salary_kw: SALARY_KW_RE.test(u), is_atm: channel === 'ATM_CASH' && dir === 'DR', is_cash_deposit: channel === 'CASH_DEPOSIT' && dir === 'CR',
    is_bank_internal: BANK_INTERNAL_RE.test(u) || (is_charge && !is_return),
    is_gst: !!has(desc, DICT.gst), is_insurance: !!has(desc, DICT.insurance),
    // A CREDIT from a card issuer naming the card ("ICICI BANK LTD CREDIT
    // CARD W/.../CC ICICI PLCC", Rs.3.65L, real statement) is card limit
    // moved into the bank account - card-to-bank cash or a loan on card.
    card_cash_service: channel !== 'ATM_CASH' && (isCardCashTransferTxn(desc) || (dir === 'CR' && !is_refund && /CREDIT\s*CARD|\bPLCC\b|LOAN\s*ON\s*CARD/.test(uNoVpa))),
    is_p2m: /UPI\/P2M\//.test(u),
    manual_category: t.manual_category || null,
  };
}

// Assigns a stable 1-based txn_id (statement order) to any transaction that
// doesn't already carry one. Mutates in place on purpose - the same object
// identity flows through every detector, and the id is what manual
// reclassification overrides and Excel evidence rows key on.
export function ensureTxnIds(txns) {
  txns.forEach((t, i) => { if (t.txn_id === undefined || t.txn_id === null) t.txn_id = i + 1; });
  return txns;
}

// Manual reclassification categories an analyst can force on a transaction.
// A forced category always wins over every automatic classification for
// that transaction (see applyManualCategory consumers).
export const MANUAL_CATEGORIES = ['SALARY', 'OTHER_INCOME', 'BUSINESS_RECEIPT', 'LOAN_EMI', 'LOAN_DISBURSAL', 'CC_BILL_PAYMENT', 'WALLET_LOAD', 'WALLET_PAYOUT', 'MERCHANT_SETTLEMENT', 'SELF_TRANSFER', 'PERSONAL_TRANSFER', 'TRADING', 'INVESTMENT', 'REFUND', 'CASH', 'BANK_CHARGES', 'IGNORE'];

function categorizeTxn(t) {
  const d = t.description;
  if (t.manual_category) return t.manual_category;
  if (has(d, DICT.returnWords) || isChargeDesc(d)) return 'BOUNCE';
  if (hasGambling(d)) return 'GAMBLING';
  if (num(t.credit) > 0 && hasLender(d)) return 'LOAN_DISBURSAL';
  if (num(t.credit) > 0 && AGGREGATOR_ENTITIES.some(([, re]) => re.test(stripVpa(up(d))))) return 'MERCHANT_SETTLEMENT';
  if (num(t.credit) > 0 && has(d, DICT.salaryKeywords)) return 'SALARY';
  if (num(t.debit) > 0 && hasEmiKeyword(d)) return 'EMI';
  if (has(d, DICT.atm)) return 'ATM';
  if (has(d, DICT.gst)) return 'GST';
  if (has(d, DICT.insurance)) return 'INSURANCE';
  if (has(d, DICT.epf)) return 'EPF';
  if (isMutualFundTxn(d)) return 'MUTUAL_FUND';
  if (isBrokerTxn(d)) return 'STOCK';
  if (hasForex(d)) return 'FOREX';
  // Wallet vs card-bill disambiguation: a MobiKwik/Freecharge/Amazon Pay
  // debit is a CARD BILL only when the narration says so; otherwise it is a
  // wallet top-up. CRED debits default to card bill (see CC_BILL_RE).
  {
    const tag = tagTransaction(t);
    if (num(t.debit) > 0 && tag.is_cc_bill) return 'CREDIT_CARD_BILL_PAYMENT';
    if (tag.payout_platform && num(t.credit) > 0) return 'WALLET_PAYOUT';
    if (tag.wallet && tag.wallet_strength === 'STRONG') return num(t.credit) > 0 ? 'WALLET_PAYOUT' : 'WALLET_LOAD';
  }
  if (/UPI/i.test(d)) return 'UPI';
  if (hasTransferRail(d)) return 'TRANSFER';
  return 'OTHER';
}
// Exported (unlike most helpers in this file) specifically so external
// tooling - e.g. scripts/smoke-test-bsa.js - can build a complete,
// analyzeBankStatement()-shaped result object from a synthetic/pre-parsed
// transaction list without duplicating this mapping logic.
// `classification` (optional) = computeCreditAssessment().transaction_
// classification - adds the single primary category / owning report
// section / fund-flow finding refs to each row.
export function buildAllTransactions(transactions, classification = null) {
  ensureTxnIds(transactions);
  return transactions.map(t => {
    const category = categorizeTxn(t);
    const cls = classification ? classification[t.txn_id] || {} : {};
    // Same partyKey() every other detector in this file already uses for
    // internal grouping, just surfaced directly here rather than only
    // computed and discarded - empty string (partyKey()'s own existing
    // behavior) when nothing distinctive is left after stripping, never a
    // fabricated fallback.
    return {
      txn_id: t.txn_id, date: t.date, description: t.description, debit: t.debit, credit: t.credit, balance: t.balance, category,
      flag: (category === 'BOUNCE' || category === 'GAMBLING') ? category : (cls.finding_ids ? 'FUND_FLOW' : ''),
      entity: partyKey(t.description),
      primary_category: cls.primary_category || '', report_section: cls.report_section || '', counterparty_type: cls.counterparty_type || '', channel: cls.channel || '',
      finding_ids: cls.finding_ids || '', manual_category: t.manual_category || '',
    };
  });
}

// Runs every detector + the underwriting layer over already-parsed
// transactions. Shared by analyzeBankStatement() (fresh PDF) and
// rebuildAnalysis() (manual reclassification re-run).
function runFullAnalysis(transactions, { fullText = '', header = null, accountHolderOverride = '', resolvedAccountHolder = '', config } = {}) {
  ensureTxnIds(transactions);
  const detectors = runBehaviourDetectors(transactions, resolvedAccountHolder || accountHolderOverride);
  const assessment = computeCreditAssessment(transactions, fullText, detectors, accountHolderOverride, { header, config });
  return {
    transactionCount: transactions.length,
    transactions,
    all_transactions: buildAllTransactions(transactions, assessment.transaction_classification),
    ...detectors,
    ...assessment,
  };
}

// Manual transaction reclassification (spec Part 9 #11). `overrides` maps
// txn_id -> one of MANUAL_CATEGORIES ('' / null clears an override). Re-runs
// the whole analysis on the SAME parsed transactions (no PDF needed), so
// every section - salary, EMI, FOIR, fund-flow findings, reconciliation -
// reflects the analyst's correction. The previous result is not mutated.
export function rebuildAnalysis(previousResult, overrides = {}, { config } = {}) {
  const prev = previousResult || {};
  const base = (prev.transactions || []).map(t => ({ ...t }));
  // Results stored before the order fix are still newest-first with
  // shifted amounts; the balances are right, so re-derive from them.
  normalizeStatementOrder(base);
  const merged = { ...(prev.manual_overrides || {}), ...overrides };
  Object.keys(merged).forEach(k => { if (!merged[k]) delete merged[k]; });
  base.forEach(t => { t.manual_category = merged[t.txn_id] || null; if (!t.manual_category) delete t.manual_category; });
  const sm = prev.summary || {};
  const header = { bank_name: sm.bank_name || '', account_number: sm.account_number || '', account_holder: sm.account_holder || '', statement_period: sm.statement_period || '', account_type: sm.account_type || '' };
  const out = runFullAnalysis(base, { header, accountHolderOverride: sm.account_holder || '', resolvedAccountHolder: sm.account_holder || '', config: config || (prev.fund_flow && prev.fund_flow.config) });
  out.manual_overrides = merged;
  return out;
}

export { DEFAULT_FUND_FLOW_CONFIG };

// `password` is optional (Underwriting Desk passes it for protected statements);
// without it a protected PDF rejects with pdf.js's PasswordException.
// `options` (optional): { config } - fund-flow engine tolerances/windows
// (see DEFAULT_FUND_FLOW_CONFIG in bsaUnderwriting.js).
export async function analyzeBankStatement(arrayBuffer, accountHolderOverride = '', password = '', options = {}) {
  const lines = await pdfToLines(arrayBuffer, password);
  // Bound the header block the same way detectHeader() does - before the
  // ledger actually starts - not a fixed line count. A crude "first N
  // lines" cutoff lets transaction narration text leak in on short
  // statements (SCB's 1-page sample has its first transaction row,
  // containing "HDFC0MERUPI", within the first 30 lines) and falsely
  // matches the wrong bank.
  const fullUpperEarly = lines.join('\n').toUpperCase();
  const ledgerStartEarly = fullUpperEarly.search(/OPENING BALANCE|PARTICULARS\s+DEBIT|TRAN\s+DATE|CHEQUE\s+DEPOSIT\s+WITHDRAWAL|WITHDRAWAL\s+DEPOSIT\s+BALANCE|DESCRIPTION\s+CHEQUE/);
  const headerText = ledgerStartEarly > 0 ? fullUpperEarly.slice(0, ledgerStartEarly) : lines.slice(0, 20).join('\n').toUpperCase();
  const headerUpper = headerText.toUpperCase();
  // Statements that print rows as "May 19" (no year) always still have a
  // full year SOMEWHERE in the header block ("STATEMENT DATE : 19 May
  // 2026 To 26 May 2026") - borrow the first one found there as the
  // default year for MONTH_DAY_NO_YEAR fallback matches.
  const yearMatch = headerText.match(/\b(20\d{2})\b/);
  const defaultYear = yearMatch ? yearMatch[1] : '';
  const earlyBankName = detectBankName(headerUpper, headerUpper);
  const mergeStrategy = detectMergeStrategy(earlyBankName);
  const transactions = ensureTxnIds(linesToTransactions(lines, defaultYear, mergeStrategy));
  const fullText = lines.join('\n');
  // Resolve the account holder the SAME way computeCreditAssessment()
  // resolves it internally (override, falling back to the statement's own
  // detected header) before handing it to runBehaviourDetectors() - see
  // the holderTokens-drift regression test for why the two must agree.
  const resolvedAccountHolder = accountHolderOverride || detectHeader(fullText, transactions).account_holder;
  return runFullAnalysis(transactions, { fullText, accountHolderOverride, resolvedAccountHolder, config: options.config });
}
