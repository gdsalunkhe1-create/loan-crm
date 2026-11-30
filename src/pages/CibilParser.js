/* eslint-disable */
import { useState, useCallback, useEffect, useRef } from 'react'
import { supabase } from '../supabase'
import { downloadCibilWorkbook } from './cibilExcelExport'

export function loadPdfJs() {
  return new Promise((resolve, reject) => {
    if (window['pdfjs-dist/build/pdf']) { resolve(window['pdfjs-dist/build/pdf']); return }
    const s = document.createElement('script')
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'
    s.onload = () => {
      window['pdfjs-dist/build/pdf'].GlobalWorkerOptions.workerSrc =
        'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
      resolve(window['pdfjs-dist/build/pdf'])
    }
    // Without this, a blocked/failed CDN load left this promise pending forever — parseFile then
    // sat on "Parsing…" with no error at all.
    s.onerror = () => reject(new Error('Failed to load PDF library — check your network connection'))
    document.head.appendChild(s)
  })
}

// Hard ceiling on the normal text-layer parse (see parseFile). Every real CIBIL/PaisaBazaar report
// tested — up to 510 pages — extracts and parses in a few seconds, so hitting this means something
// is genuinely stuck rather than just slow. OCR recovery is NOT covered by this: it runs detached
// from parseFile with its own progress UI and legitimately takes minutes.
export const PARSE_TIMEOUT_MS = 30000
export const PARSE_TIMEOUT_MSG_NO_DOC = 'Parsing took too long — the PDF could not be opened. Check your connection and try again, or contact support with this file.'
export const PARSE_TIMEOUT_MSG ='Parsing took too long — this report may be unusually large or have unexpected formatting. Try the OCR recovery option, or contact support with this file.'

// TEMP instrumentation for the 99-page "stuck on Parsing…" report — remove once the culprit is found.
async function timeStep(label, fn) {
  console.time(`[cibil] ${label}`)
  try { return await fn() } finally { console.timeEnd(`[cibil] ${label}`) }
}
function timeStepSync(label, fn) {
  console.time(`[cibil] ${label}`)
  try { return fn() } finally { console.timeEnd(`[cibil] ${label}`) }
}

// Loaded on-demand only (not on every page load) since Tesseract's wasm binary is several MB
// and OCR is slow — this is a manual "recover this page" action, not something that runs by default.
function loadTesseract() {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) { resolve(window.Tesseract); return }
    const s = document.createElement('script')
    s.src = 'https://cdnjs.cloudflare.com/ajax/libs/tesseract.js/5.0.4/tesseract.min.js'
    s.onload = () => resolve(window.Tesseract)
    s.onerror = () => reject(new Error('Failed to load OCR library'))
    document.head.appendChild(s)
  })
}

// Renders a single PDF page to a canvas image and runs OCR on it, for pages whose text layer
// pdf.js couldn't read at all (see detectMissingPages) — most commonly disputed-account blocks
// CIBIL renders as a flattened image instead of selectable text. Takes an already-initialized
// Tesseract worker (see runOcrRecovery) rather than the Tesseract module itself, so the 'eng'
// model is loaded once per run instead of once per page.
async function ocrPage(pdf, pageNum, worker) {
  const page = await pdf.getPage(pageNum)
  const viewport = page.getViewport({ scale: 2.5 })
  const canvas = document.createElement('canvas')
  canvas.width = viewport.width
  canvas.height = viewport.height
  const ctx = canvas.getContext('2d')
  await page.render({ canvasContext: ctx, viewport }).promise
  const { data } = await worker.recognize(canvas)
  return { text: data.text || '' }
}

// NOTE: OCR'd page text used to be parsed per page, independently, as each page finished (see
// runOcrRecovery). That broke any account whose fields span a page boundary — e.g. a bank's
// "Member Name"/"Sanctioned Amount" on one recovered page and "Current Balance"/"EMI Amount" on
// the next — since a single page's isolated text never contains both halves. runOcrRecovery now
// joins every recovered page's OCR text into one continuous string (in page order) and runs the
// real parseCibil/parsePaisaBazaar just once against the joined result, the same way the normal
// text-layer path already does — so multi-page accounts join correctly and multiple accounts
// among the recovered pages are all still found (a single-shot per-field regex over the whole
// joined string, as the old per-page extractor did, would only ever have caught the first one).

// pdf.js emits text items in content-stream order, which for grid/table-based printed
// reports (like CIBIL.com's and PaisaBazaar's account-detail pages) does not always match
// the *visual* row order — a label and its value can sit on the same on-page line but arrive
// out of order in the stream, or a page break can split a row's cells across two pages'
// worth of items. Reconstructing rows from each item's actual (x, y) position — the same
// approach pdftotext's -layout mode uses — keeps every label next to its own value in the
// extracted text, which is what every "Label\s+(value)" regex in this file depends on.
export function reconstructPageText(items) {
  const Y_TOL = 2 // points — items within this y-distance are treated as the same visual row
  const rows = []
  for (const it of items) {
    const s = it.str
    if (!s || !s.trim()) continue
    const tr = it.transform
    // Defensive fallback: if an item has no usable transform, just append it to the last row
    // rather than dropping it, so nothing silently disappears from the extracted text.
    if (!Array.isArray(tr) || tr.length < 6 || !isFinite(tr[5])) {
      if (rows.length) rows[rows.length - 1].items.push({ x: Infinity, str: s })
      else rows.push({ y: 0, items: [{ x: 0, str: s }] })
      continue
    }
    const x = tr[4], y = tr[5]
    let row = rows.find(r => Math.abs(r.y - y) <= Y_TOL)
    if (!row) { row = { y, items: [] }; rows.push(row) }
    row.items.push({ x, str: s })
  }
  rows.sort((a, b) => b.y - a.y) // PDF y-axis grows upward; top of page = highest y
  for (const row of rows) row.items.sort((a, b) => a.x - b.x)
  return rows.map(r => r.items.map(i => i.str).join(' ')).join('\n')
}

// How many leading pages to sample before committing to full text extraction. A real text-layer
// CIBIL/PaisaBazaar report always has text on its first page (score/name header), so a few pages
// with essentially nothing on them means there's no text layer at all.
const TEXT_PROBE_PAGES = 3
const TEXT_PROBE_MIN_CHARS = 50

export async function extractTextFromPDF(file, password = '', { isStale = () => false, onDoc, onPhase = () => {} } = {}) {
  onPhase('loading pdf.js')
  const pdfjsLib = await timeStep('loadPdfJs', loadPdfJs)
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = async (e) => {
      try {
        const task = pdfjsLib.getDocument({
          data: new Uint8Array(e.target.result),
          ...(password ? { password } : {})
        })
        task.onPassword = (cb, reason) => {
          reject(new Error(reason === 2 ? 'WRONG_PASSWORD' : 'NEEDS_PASSWORD'))
        }
        onPhase('opening PDF')
        const pdf = await timeStep('getDocument', () => task.promise)
        // Handed back early so parseFile can still offer OCR recovery if page extraction stalls.
        if (onDoc) onDoc(pdf)

        // Cheap text-layer probe before the full page walk: raw getTextContent() on the first few
        // pages only. No text there → hand back empty text straight away so parseFile goes to its
        // no-text-layer (auto-OCR) branch without extracting every page first.
        onPhase('text-layer probe')
        const probeCount = Math.min(TEXT_PROBE_PAGES, pdf.numPages)
        const probed = []
        let probeChars = 0
        for (let i = 1; i <= probeCount; i++) {
          if (isStale()) return
          const content = await (await pdf.getPage(i)).getTextContent()
          probed.push(content)
          for (const it of content.items) probeChars += (it.str || '').trim().length
        }
        if (probeChars < TEXT_PROBE_MIN_CHARS) {
          console.log(`[cibil] text-layer probe: ${probeChars} chars on first ${probeCount} page(s) — no text layer`)
          resolve({ text: '', pdf, pdfjsLib })
          return
        }

        let text = ''
        console.time('[cibil] page text extraction')
        for (let i = 1; i <= pdf.numPages; i++) {
          // Stop walking pages once parseFile has given up on this run (timeout / newer upload).
          if (isStale()) { console.timeEnd('[cibil] page text extraction'); return }
          onPhase(`text extraction (page ${i}/${pdf.numPages})`)
          const content = probed[i - 1] || await (await pdf.getPage(i)).getTextContent()
          text += reconstructPageText(content.items) + '\n'
        }
        console.timeEnd('[cibil] page text extraction')
        console.log(`[cibil] extracted ${pdf.numPages} pages, ${text.length} chars`)
        resolve({ text, pdf, pdfjsLib })
      } catch (err) { reject(err) }
    }
    reader.onerror = reject
    reader.readAsArrayBuffer(file)
  })
}

// CIBIL.com PDFs inject page headers throughout text AND space out letters
export function cleanCibilText(raw) {
  let t = raw
  // NOTE: header date can print as DD/MM/YYYY *or* single-digit M/D/YY (e.g. "7/28/26, 7:25 PM")
  // depending on how the report was exported — \d{1,2}\/\d{1,2}\/\d{2,4} covers both so this
  // junk actually gets stripped instead of silently surviving on every one of the ~100+ pages.
  t = t.replace(/\d{1,2}\/\d{1,2}\/\d{2,4},?\s*\d{1,2}:\d{2}\s*(?:AM|PM)?\s*CIBIL\s*Report\s*https?:\/\/\S+\s*\d+\/\d+/gi, ' ')
  // page-footer URL sometimes has the page number stuck to it (e.g. "...print=true&& 154/297"),
  // and can appear either before or after the header-date + "CIBIL Report" fragment
  // depending on where pdf.js splits the page — strip both fragments independently so order doesn't matter
  t = t.replace(/https?:\/\/myscore\.cibil\.com\/\S+(?:\s+\d{1,3}\/\d{1,3})?/gi, ' ')
  // orphaned page-number fragment (e.g. "4/103") often sits right before the date+"CIBIL Report"
  // text once the URL it used to be attached to is stripped above — eat it here too
  t = t.replace(/(?:\b\d{1,3}\/\d{1,3}\s+)?\d{1,2}\/\d{1,2}\/\d{2,4},?\s*\d{1,2}:\d{2}\s*(?:AM|PM)?\s*CIBIL\s*Report/gi, ' ')
  for (let i = 0; i < 12; i++) {
    t = t.replace(/([A-Za-z]) ([A-Z]) ([A-Za-z])/g, '$1$2$3')
    t = t.replace(/([A-Z]) ([A-Z]) ([A-Z])/g, '$1$2$3')
    t = t.replace(/\b([A-Z]) ([A-Z])\b/g, '$1$2')
    t = t.replace(/\b([A-Z]) ([a-z])/g, '$1$2')
    t = t.replace(/\b([A-Z]) ([A-Z]{2,})/g, '$1$2')
  }
  return t
}

export function detectFormat(raw) {
  const t = raw.toLowerCase()
  if (t.includes('enquiry control number') ||
      t.includes('credit health report') ||
      t.includes('paisabazaar') ||
      t.includes('back to top') ||
      (t.includes('hey ') && t.includes('here is your credit'))) return 'paisabazaar'
  if (t.includes('myscore.cibil.com') ||
      t.includes('control number :') ||
      t.includes('member name')) return 'cibil'
  const c = cleanCibilText(raw).toLowerCase()
  if (c.includes('product type') || c.includes('paisabazaar')) return 'paisabazaar'
  if (c.includes('member name')) return 'cibil'
  return 'unknown'
}

const NOISE = new Set([
  'BACK TO TOP','CREDIT FACTORS','BACK TO TOP CREDIT FACTORS',
  'ACTIVE LOAN ACCOUNTS','ACTIVE CREDIT CARD ACCOUNTS','CLOSED LOAN ACCOUNTS',
  'CLOSED CREDIT CARD ACCOUNTS','ACTIVE ACCOUNTS','CLOSED ACCOUNTS',
  'ALL ACCOUNTS','OPEN ACCOUNTS','PAYMENT STATUS','PAYMENT HISTORY',
  'ACCOUNT DETAILS','ACCOUNT SUMMARY','ENQUIRY DETAILS','EMPLOYMENT DETAILS',
  'ALL OPEN ACCOUNTS','ALL CLOSED ACCOUNTS','STD','DBT','LSS','SUB','SMA',
])
function isNoise(name) {
  const n = name.toUpperCase().trim()
  if (!n || n.length < 2) return true
  if (NOISE.has(n)) return true
  if (/^(BACK TO|ACTIVE |CLOSED |OPEN |ALL |PAYMENT |ACCOUNT |ENQUIRY |EMPLOYMENT )/.test(n)) return true
  if (/https?:\/\//.test(n)) return true
  if (/CIBIL REPORT/.test(n)) return true
  if (/\d{2}\/\d{2}\/\d{4}/.test(n)) return true
  if (/^\d/.test(n)) return true
  if (!/[A-Z]{2,}/.test(n)) return true
  return false
}

// ── PART A: Enquiry helpers (anchored to report date) ────────────────────────
const MON = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11 }
function mkDate(d, mon, y) { return new Date(+y, MON[String(mon).slice(0,3).toLowerCase()], +d) }
const fmtD = d => d ? new Date(d).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'}) : ''


// ── PART B: Late-payment extraction via pdf.js operator list ─────────────────
// PaisaBazaar draws the month grid as colored filled circles; getTextContent()
// never sees them. We read fill-color + path coordinates from the draw operators.
export async function extractLatePayments(pdf, pdfjsLib) {
  const { OPS, Util } = pdfjsLib
  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']
  const ORANGE = [255,138,0], RED = [214,38,23]
  const near = (c, r, t = 26) => Math.abs(c[0]-r[0]) + Math.abs(c[1]-r[1]) + Math.abs(c[2]-r[2]) < t
  const result = {}
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p)
    const tc = await page.getTextContent()
    const items = tc.items.map(it => ({ s: it.str.trim(), x: it.transform[4], y: it.transform[5] }))
    const accNum = (items.map(i => i.s).join(' ').match(/Account Number\s+(X+\d+)/i) || [])[1]
    const mcol = MONTHS.map(m => { const it = items.find(i => i.s === m); return it ? it.x : null })
    const years = items.filter(i => /^20\d\d$/.test(i.s)).map(i => ({ yr: i.s, y: i.y })).sort((a,b)=>b.y-a.y)
    if (!accNum || mcol.filter(Boolean).length < 6 || !years.length) continue
    const ops = await page.getOperatorList()
    const names = {}; for (const k in OPS) names[OPS[k]] = k
    let ctm = [1,0,0,1,0,0]; const stack = []; let fill = null; const raw = []
    for (let i = 0; i < ops.fnArray.length; i++) {
      const op = names[ops.fnArray[i]], a = ops.argsArray[i]
      if (op === 'save') stack.push(ctm.slice())
      else if (op === 'restore') ctm = stack.pop() || [1,0,0,1,0,0]
      else if (op === 'transform') ctm = Util.transform(ctm, a)
      else if (op === 'setFillRGBColor') fill = [a[0], a[1], a[2]]
      else if (op === 'fill' || op === 'eoFill') {
        if (fill && (near(fill, ORANGE) || near(fill, RED)))
          raw.push({ st: near(fill, ORANGE) ? 'L' : 'XL', x: ctm[4], y: ctm[5] })
      }
    }
    const marks = []
    for (const r of raw) if (!marks.some(m => Math.abs(m.x-r.x) < 6 && Math.abs(m.y-r.y) < 6 && m.st === r.st)) marks.push(r)
    const acc = result[accNum] || (result[accNum] = { late1_89: 0, late90: 0, months: [] })
    for (const k of marks) {
      let mi = -1, bx = 8
      mcol.forEach((cx, j) => { if (cx != null && Math.abs(cx - k.x) < bx) { bx = Math.abs(cx - k.x); mi = j } })
      if (mi < 0) continue
      let yr = null, by = 18
      years.forEach(y => { if (Math.abs(y.y - k.y) < by) { by = Math.abs(y.y - k.y); yr = y.yr } })
      if (!yr) continue
      if (k.st === 'XL') acc.late90++; else acc.late1_89++
      acc.months.push(`${yr} ${MONTHS[mi]}${k.st === 'XL' ? ' (90+)' : ''}`)
    }
    console.log(`[ops p${p}] ${accNum}: late1_89=${acc.late1_89} late90=${acc.late90} marks=${marks.length}`)
  }
  console.log('[ops] result:', JSON.stringify(Object.fromEntries(Object.entries(result).map(([k,v])=>[k,{l1_89:v.late1_89,l90:v.late90}]))))
  return result
}

// Per-account monthly obligation: 5% for credit cards, 1% for gold loans, EMI otherwise
function monthlyObligation(acc) {
  const out = parseInt(String(acc.outstanding || '0').replace(/[^0-9]/g, '')) || 0
  const emi = parseInt(String(acc.emi || '0').replace(/[^0-9]/g, '')) || 0
  const type = (acc.loanType || '').toLowerCase()
  if (type.includes('credit card')) return Math.round(out * 0.05)
  if (type.includes('gold'))        return Math.round(out * 0.01)
  return emi
}

// ── Ownership (Individual / Joint / Guarantor / Authorised User) ─────────────
export const OWNERSHIP_OPTIONS = ['Individual', 'Joint', 'Guarantor', 'Authorised User']
const OWN_VAL_RX = 'Individual|Joint|Guarantor|Authori[sz]ed\\s*User|Add[- ]?on\\s*Card\\s*Holder|Supplementary\\s*Card\\s*Holder'
export function normOwnership(v) {
  const s = String(v || '').toLowerCase()
  if (!s) return ''
  if (s.includes('guarant')) return 'Guarantor'
  if (s.includes('joint')) return 'Joint'
  if (s.includes('author') || s.includes('add-on') || s.includes('addon') || s.includes('add on') || s.includes('supplement')) return 'Authorised User'
  if (s.includes('individual')) return 'Individual'
  return ''
}
// Reads ownership from one account block. Both formats print a label ("Ownership",
// "Ownership Type", "Account Holder Type") next to the value; when the row-reconstructed text
// puts a run of labels first and the values on the next line, the value isn't adjacent — then
// take the first ownership word anywhere in the block. The loan-type text is removed first so a
// "JLG" / "Joint Liability Group" product isn't read as a Joint account.
export function extractOwnership(block, loanType = '') {
  const adj = block.match(new RegExp(`(?:Ownership(?:\\s*Type)?|Account\\s*Holder\\s*Type|Ownership\\s*Indicator)\\s*:?\\s*(${OWN_VAL_RX})\\b`, 'i'))
  if (adj) return normOwnership(adj[1])
  if (!/Ownership|Account\s*Holder\s*Type/i.test(block)) return ''
  let b = block
  if (loanType) b = b.split(loanType).join(' ')
  b = b.replace(/Joint\s*Liability\s*Group/gi, ' ')
  const any = b.match(new RegExp(`\\b(${OWN_VAL_RX})\\b`, 'i'))
  return any ? normOwnership(any[1]) : ''
}
const isGuarantor = acc => normOwnership(acc.ownership) === 'Guarantor'

// ── CIBIL.COM PARSER ──────────────────────────────────────────────────────────
// Detects pages whose text never made it into pdf.js's extraction at all (as opposed to pages
// that extracted fine but in an unexpected order, which the other cleanup/regex fixes handle).
// A missing page number in the "N/TOTAL" footer stamp sequence means that whole page's content —
// including any account or enquiry it held — is invisible to the parser, most commonly caused by
// a disputed-account block or similar section CIBIL renders as a flattened image instead of text.
function detectMissingPages(raw) {
  const stamps = [...raw.matchAll(/myscore\.cibil\.com\/\S*?\s+(\d{1,4})\/(\d{1,4})\b/gi)]
  if (!stamps.length) return null
  const total = Math.max(...stamps.map(m => +m[2]))
  const seen = new Set(stamps.map(m => +m[1]))
  const missing = []
  for (let n = 1; n <= total; n++) if (!seen.has(n)) missing.push(n)
  return missing.length ? { missing, total } : null
}

// Some extractions print ACCOUNT DETAILS as a run of labels followed by their values in the
// same order ("Sanctioned Amount Current Balance … Repayment Tenure ₹ 14,70,000 ₹ 13,14,664 … 50"),
// often with "EMI Amount ₹ 46,500" printed separately after. Maps each label to its value by
// position; '-' becomes ''. Only the first such run in the block is read.
const GROUPED_LABELS = [
  ['creditLimit', 'Credit\\s*Limit'], ['sanctioned', 'Sanctioned\\s*Amount'], ['highCredit', 'High\\s*Credit'],
  ['balance', 'Current\\s*Balance'], ['cashLimit', 'Cash\\s*Limit'], ['overdue', 'Amount\\s*Overdue'],
  ['rate', 'Rate\\s*of\\s*Interest'], ['tenure', 'Repayment\\s*Tenure'], ['emi', 'EMI\\s*Amount'],
]
const GROUPED_LABEL_RX = GROUPED_LABELS.map(([, rx]) => rx).join('|')
const GROUPED_VALUE_RX = '[₹₹]\\s*[\\d,]+|-(?=\\s|$)|\\d+(?:\\.\\d+)?(?![\\d\\/])'
function groupedAmounts(block) {
  const run = block.match(new RegExp(`((?:(?:${GROUPED_LABEL_RX})\\s+){2,})((?:(?:${GROUPED_VALUE_RX})\\s*)+)`, 'i'))
  if (!run) return {}
  const labels = [...run[1].matchAll(new RegExp(GROUPED_LABEL_RX, 'gi'))].map(m => m[0])
  const values = [...run[2].matchAll(new RegExp(GROUPED_VALUE_RX, 'g'))].map(m => m[0])
  if (values.length < labels.length) return {}
  const out = {}
  labels.forEach((label, i) => {
    const key = GROUPED_LABELS.find(([, rx]) => new RegExp(`^${rx}$`, 'i').test(label))[0]
    out[key] = values[i] === '-' ? '' : values[i].replace(/[₹₹,\s]/g, '')
  })
  return out
}

export function parseCibil(raw) {
  const pageGaps = detectMissingPages(raw)
  const text = cleanCibilText(raw)
  const MONTHS_RX = 'Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec'
  const dmy = s => { const p = s.split('/'); return new Date(+p[2], +p[1] - 1, +p[0]) }
  const score = parseInt((text.match(/Your\s*CIBIL\s*Score\s*is\s*(\d{3})/i) || [])[1]) || null
  // Title prefix (Mr/Ms/Mrs/Dr) is OPTIONAL - a real CIBIL report tested
  // (customer: PRADYUMNA ISHWAR GONDIL) prints "Name  PRADYUMNA ISHWAR..."
  // with no title at all, which the old title-required regex silently
  // missed entirely, leaving customerName as ''.
  const nf = raw.match(/(?<!Member\s)\bName\s+(?:(MR|MS|MRS|DR)\.?\s+)?([A-Z][A-Z .\/'-]{3,60}?)(?=\s*Date|\s*Gender|\n)/i)
  const customerName = nf ? ((nf[1] ? nf[1] + ' ' : '') + nf[2]).replace(/\s+/g, ' ').trim() : ''
  const panM = raw.match(/(?:Income\s*Tax\s*ID\s*Number\s*\(PAN\)|PAN\s*Card\s*Number)[\s\S]{0,300}?\b([A-Z]{5}\d{4}[A-Z])\b/i)
  const pan = panM ? panM[1] : ''
  const mobileM = raw.match(/Mobile\s*Phone[\s\S]{0,60}?\b(\d{10})\b/i)
  const mobile = mobileM ? mobileM[1] : ''
  const emailM = raw.match(/\bEmail\b[\s\S]{0,300}?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i)
  const email = emailM ? emailM[1] : ''
  const rd = text.match(/(?:CIBIL\s*Score\s*is\s*\d{3}\s*as\s*of\s*Date|Report\s*Date)\s*:\s*(\d{2}\/\d{2}\/\d{4})/i) ||
             text.match(/\bDate\s*:\s*(\d{2}\/\d{2}\/\d{4})/)
  const anchor = rd ? dmy(rd[1]) : new Date()
  const enqStart = text.search(/ENQUIRY\s*DETAILS/i)
  const acctRegion = enqStart >= 0 ? text.slice(0, enqStart) : text
  const enqRegion = enqStart >= 0 ? text.slice(enqStart) : ''
  const enqDetails = []
  const ENQ = /Member\s*Name\s+((?:(?!Disclaimer|End of report|Member\s*Name).)+?)\s+Date\s*Of\s*Enquiry\s+(\d{2}\/\d{2}\/\d{4})\s+Enquiry\s*Purpose\s+(.+?)(?=\s*Member\s*Name|\s*Disclaimer|\s*End of report|$)/gis
  for (const m of enqRegion.matchAll(ENQ)) {
    const purposeBlock = m[3]
    const amtM = purposeBlock.match(/Enquiry\s*Amount\s*[₹₹]?\s*([\d,]+)/i)
    enqDetails.push({
      institution: m[1].trim(),
      date: dmy(m[2]),
      product: purposeBlock.split('–')[0].replace(/\s+/g, ' ').trim(),
      amount: amtM ? amtM[1].replace(/,/g, '') : ''
    })
  }
  // total and the 30/60/90-day windows count Personal Loan enquiries only, like
  // parsePaisaBazaar (auto loan / credit card enquiries don't count); `details` keeps every type.
  const enqPersonal = enqDetails.filter(e => /\bpersonal\s+loan\b/i.test(e.product))
  const inWin = n => enqPersonal.filter(e => { const x = (anchor - e.date) / 86400000; return x >= 0 && x <= n })
  const byType = {}; enqDetails.forEach(e => { byType[e.product] = (byType[e.product] || 0) + 1 })
  const enquiries = {
    total: enqPersonal.length,
    last30: inWin(30).length, last60: inWin(60).length, last90: inWin(90).length,
    items30: inWin(30).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    items60: inWin(60).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    items90: inWin(90).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    byType, details: enqDetails,
  }
  const anchors = [...acctRegion.matchAll(/Member\s*Name/gi)].map(m => m.index)
  console.log('[parseCibil] score:', score, 'anchors:', anchors.length, 'text snippet:', text.slice(0, 300))
  const accounts = []
  for (let i = 0; i < anchors.length; i++) {
    const pos = anchors[i]
    const nextPos = i + 1 < anchors.length ? anchors[i + 1] : acctRegion.length
    const payWin = acctRegion.slice(pos, nextPos)
    const bm = acctRegion.slice(pos).match(/Member\s*Name\s+(.+?)\s+(?:Account\s*Type|Credit\s*Limit|Sanctioned\s*Amount|High\s*Credit|Current\s*Balance|Cash\s*Limit)/is)
    const bankName = bm ? bm[1].replace(/\s+/g, ' ').trim() : ''
    if (!bankName || isNoise(bankName)) continue
    const tm = payWin.match(/Account\s*Type\s+(.+?)\s+(?:Account\s*Number|Ownership|Credit\s*Limit|Sanctioned\s*Amount|High\s*Credit)/is)
    const loanType = tm ? tm[1].replace(/\s+/g, ' ').trim() : ''
    if (!loanType || /employment/i.test(loanType)) continue
    // Keep '-', '/' and '_' inside the number ("306-720029633", "SBM-6-CRE-333369-5IFES8",
    // "ACC_109628961880014806") — [A-Za-z0-9]+ alone saved these as "306" / "SBM" / "ACC".
    const accNumM = payWin.match(/Account\s*Number\s+([A-Za-z0-9]+(?:[-\/_][A-Za-z0-9]+)*)/i)
    const accountNum = accNumM ? accNumM[1] : ''
    // The account's own block (payWin) is read first. The 450 chars before the anchor are only a
    // fallback, used when the label isn't in the block at all: taking the first match across both
    // gave this account the PREVIOUS account's values (a ₹100 EMI shown on a ₹14.7L NAVI loan).
    const lookback = acctRegion.slice(Math.max(0, pos - 450), pos)
    const grouped = groupedAmounts(payWin)
    const g = (s, rx) => { const m = s.match(rx); return m ? m[1].replace(/,/g, '').trim() : '' }
    // label: regex source for the field's label; value: regex source for what follows it.
    const gAcc = (label, value, key) => {
      const own = g(payWin, new RegExp(label + value, 'i'))
      if (own) return own
      if (key && grouped[key]) return grouped[key]
      if (new RegExp(label, 'i').test(payWin)) return ''
      const hits = [...lookback.matchAll(new RegExp(label + value, 'gi'))]
      return hits.length ? hits[hits.length - 1][1].replace(/,/g, '').trim() : ''
    }
    const AMT = '\\s*[₹₹]\\s*([\\d,]+)'
    const loanAmount = gAcc('Sanctioned\\s*Amount', AMT, 'sanctioned') || gAcc('Credit\\s*Limit', AMT, 'creditLimit') || gAcc('High\\s*Credit', AMT, 'highCredit')
    const outstandingRaw = gAcc('Current\\s*Balance', AMT, 'balance')
    const emi = gAcc('EMI\\s*Amount', AMT, 'emi')
    const overdue = gAcc('Amount\\s*Overdue', AMT, 'overdue')
    const settlement = gAcc('Settlement\\s*Amount', AMT)
    const writtenOffRaw = gAcc('Written[- ]?off\\s*Amount\\s*\\(\\s*Total\\s*\\)', '\\s*[₹₹]?\\s*([\\d,]+)') ||
                          gAcc('Written[- ]?off\\s*Amount\\s*\\(\\s*Principal\\s*\\)', '\\s*[₹₹]?\\s*([\\d,]+)')
    const openDate = gAcc('Date\\s*Opened\\s*\\/?\\s*Disbursed', '\\s+(\\d{2}\\/\\d{2}\\/\\d{4})')
    const closedDate = gAcc('Date\\s*Closed', '\\s+(\\d{2}\\/\\d{2}\\/\\d{4})')
    const tenure = gAcc('Repayment\\s*Tenure', '\\s+(\\d+)', 'tenure')
    const interestRate = gAcc('Rate\\s*of\\s*Interest', '\\s+([\\d.]+)', 'rate')
    const ownership = extractOwnership(payWin, loanType)
    const isClosed = !!closedDate
    const settlementVal = (!settlement || settlement === '0' || settlement === '-') ? '' : settlement
    const writtenOffVal  = (!writtenOffRaw || writtenOffRaw === '0' || writtenOffRaw === '-') ? '' : writtenOffRaw
    // Real status text CIBIL.com prints — e.g. Standard, Closed, Written-off, Settled,
    // Post (WO) Settled, Suit Filed. "-" means the field wasn't populated for this account.
    const creditFacilityStatusRaw = gAcc('Credit\\s*Facility\\s*Status', '\\s+(-|.+?)(?=\\s*Written[- ]?off\\s*Amount|\\s*Settlement\\s*Amount|\\s*PAYMENT\\s*STATUS|$)')
    const creditFacilityStatus = (creditFacilityStatusRaw && creditFacilityStatusRaw !== '-') ? creditFacilityStatusRaw.trim() : ''
    const suitFiledRaw = gAcc('Suit\\s*-?\\s*Filed\\s*\\/?\\s*Wilful\\s*Default', '\\s+(-|.+?)(?=\\s*Credit\\s*Facility\\s*Status|$)')
    const suitFiled = (suitFiledRaw && suitFiledRaw !== '-') ? suitFiledRaw.trim() : ''
    const cibilStatusTag = creditFacilityStatus
      ? creditFacilityStatus
      : (isClosed
          ? (settlementVal ? 'Closed · Settled' : writtenOffVal ? 'Closed · Written-off' : 'Closed')
          : 'Active')
    const dpdHits = [...payWin.matchAll(new RegExp('((?:' + MONTHS_RX + ')\\s+20\\d{2})\\s+(\\d{1,3})\\b', 'gi'))]
    const lateMonthsCibil = dpdHits.filter(m => +m[2] > 0 && +m[2] <= 365).map(m => `${m[1]} (${m[2]}d)`)
    const dpdNums = dpdHits.map(m => +m[2]).filter(n => n > 0 && n <= 365)
    const maxDpd = dpdNums.length ? Math.max(...dpdNums) : 0
    accounts.push({
      bankName, loanType, loanAmount, accountNum, ownership,
      outstanding: isClosed ? '0' : outstandingRaw,
      emi, openDate, closedDate, tenure, interestRate, dpds: String(maxDpd), lateMonths: lateMonthsCibil,
      overdue: (!overdue || overdue === '0') ? '' : overdue,
      settlement: settlementVal,
      writtenOff: writtenOffVal,
      suitFiled,
      status: cibilStatusTag,
    })
  }
  return { accounts, score, customerName, pan, mobile, email, enquiries, reportDate: anchor, pageGaps }
}

// ── PAISABAZAAR PARSER ────────────────────────────────────────────────────────
export function parsePaisaBazaar(text) {
  // Score
  const sm = text.match(/Credit\s*Health\s*Report\s*\n?\s*(\d{3})(?!\d)/i) ||
             text.match(/Powered\s*by\s*\n?\s*(\d{3})(?!\d)/i) ||
             text.match(/(\d{3})(?!\d)\s*\n?\s*(?:Very Good|Good|Fair|Poor|Excellent)/i) ||
             text.match(/score[^\d]*(\d{3})(?!\d)/i)
  const score = sm ? parseInt(sm[1]) : null

  // Name
  const nm = text.match(/Hey\s+([A-Za-z][A-Za-z ]{2,60}?),/i) ||
             text.match(/Hey\s+([A-Za-z][A-Za-z ]{2,60})\s*\n/i)
  const customerName = nm ? nm[1].trim() : ''

  const panM = text.match(/(?:Income\s*Tax\s*ID\s*Number\s*\(PAN\)|PAN\s*Card\s*Number)[\s\S]{0,300}?\b([A-Z]{5}\d{4}[A-Z])\b/i)
  const pan = panM ? panM[1] : ''
  const mobileM = text.match(/Mobile\s*Phone[\s\S]{0,60}?\b(\d{10})\b/i)
  const mobile = mobileM ? mobileM[1] : ''
  const emailM = text.match(/\bEmail\b[\s\S]{0,300}?([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i)
  const email = emailM ? emailM[1] : ''

  const rdM = text.match(/Report\s*Date\s*:?\s*(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})/i)
  const anchor = rdM ? mkDate(rdM[1], rdM[2], rdM[3]) : new Date()
  const reportDate = anchor

  const enqSec = (text.match(/Financial\s*Institution\s+Product\s*Type\s+Reported\s*Date\s+Amount([\s\S]*?)(?=\bTip\b|Employment\s*Details|$)/i) || [])[1] || ''
  const ENQ_ROW = /([A-Z][A-Za-z0-9 .&'\-]{1,40}?)\s+(Personal Loan|Gold Loan|Credit Card|Consumer Loan|Home Loan|Housing Loan|Auto Loan|Business Loan|Two[- ]?Wheeler Loan|Education Loan|Overdraft)\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+[₹₹]?\s*([\d,]+)/g
  const enqDetails = []
  for (const m of enqSec.matchAll(ENQ_ROW)) {
    enqDetails.push({ institution: m[1].trim(), product: m[2], date: mkDate(m[3], m[4], m[5]), amount: (m[6] || '').replace(/,/g, '') })
  }
  const enqPersonal = enqDetails.filter(e => e.product === 'Personal Loan')
  const inWin = n => enqPersonal.filter(e => { const x = (anchor - e.date) / 86400000; return x >= 0 && x <= n })
  const byType = {}; enqDetails.forEach(e => { byType[e.product] = (byType[e.product] || 0) + 1 })
  const enquiries = {
    total: enqPersonal.length,
    last30: inWin(30).length, last60: inWin(60).length, last90: inWin(90).length,
    items30: inWin(30).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    items60: inWin(60).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    items90: inWin(90).map(e => ({ institution: e.institution, product: e.product, date: fmtD(e.date) })),
    byType, details: enqDetails,
  }

  // ── Accounts ─────────────────────────────────────────────────────────────────
  const accounts = []
  const seen = new Set()

  // TASK 2: collect ALL matches first so each block is bounded to the next match
  const rx = /(?:Back\s+to\s+Top\s+Credit\s+Factors\s+)?([A-Z][A-Z0-9 &]{1,40}?)\s+Product\s+Type\s*[-–]\s*(.+?)\s+Status:\s*([A-Za-z][A-Za-z0-9()./\-\s]*?)\s*(?=Account\s*Number)/gi
  const allMatches = [...text.matchAll(rx)]

  for (let mi = 0; mi < allMatches.length; mi++) {
    const m = allMatches[mi]

    // TASK 3: clean bank name — strip all leading noise tokens repeatedly
    let rawName = m[1].trim()
    // Strip repeating "Back to Top", "Credit Factors", dates, "Report Date", ECN lines
    let prev = null
    while (prev !== rawName) {
      prev = rawName
      rawName = rawName
        .replace(/^(BACK\s+TO\s+TOP\s+CREDIT\s+FACTORS|BACK\s+TO\s+TOP|CREDIT\s+FACTORS)\s*/gi, '')
        .replace(/^(ACTIVE LOAN ACCOUNTS|ACTIVE CREDIT CARD ACCOUNTS|CLOSED LOAN ACCOUNTS|CLOSED CREDIT CARD ACCOUNTS|ACTIVE ACCOUNTS|CLOSED ACCOUNTS|OPEN ACCOUNTS|ALL ACCOUNTS)\s*/gi, '')
        .replace(/^\d{1,2}\s+\w+\s+\d{4}\s*/g, '')
        .replace(/^Report\s*Date\s*:?\s*/gi, '')
        .replace(/^Enquiry\s+Control\s+Number\s*\S*\s*/gi, '')
        .trim()
    }
    // Keep only the trailing uppercase institution token-run
    // e.g. "y 2026 Back to Top Credit Factors BOB" → after stripping → "BOB"
    // Use the last contiguous run of [A-Z0-9 &.] that looks like an institution
    const instM = rawName.match(/([A-Z][A-Z0-9 &.'\/\-]{1,39}?)$/)
    let bankName = instM ? instM[1].trim() : rawName.trim()
    // Final fallback: take last word-run after any lowercase contamination
    if (/[a-z]/.test(bankName)) {
      const parts = rawName.split(/[^A-Z0-9 &.'\/\-]+/)
      bankName = parts.filter(p => /[A-Z]{2,}/.test(p) && p.trim().length >= 2).pop()?.trim() || ''
    }
    if (!bankName || isNoise(bankName)) continue

    const loanType  = m[2].trim()
    const rawStatus = m[3].replace(/\s+/g, ' ').trim()
    const status    = /^payment delayed$/i.test(rawStatus) ? 'Active' : rawStatus

    // TASK 2: bound block to start of next match (prevents field bleed into next account)
    const blockStart = m.index
    const blockEnd   = allMatches[mi + 1]?.index ?? text.length
    const block      = text.slice(blockStart, blockEnd)

    const g = (rx) => { const x = block.match(rx); return x ? x[1].replace(/,/g,'').trim() : '' }

    // TASK 4: credit cards use Credit Limit, loans use Sanction Amount
    const isCard = /credit\s*card/i.test(loanType)
    const sanctioned  = g(/Sanction(?:ed)?\s*Amount\s*[₹₹]?\s*([\d,]+)/i)
    const creditLimit = g(/Credit\s*Limit\s*[₹₹]?\s*([\d,]+)/i)
    const loanAmount  = isCard ? (creditLimit || sanctioned) : (sanctioned || creditLimit)

    const outstanding = g(/Current\s*Outstanding\s*[₹₹]?\s*([\d,]+)/i) ||
                        g(/Current\s*Balance\s*[₹₹]?\s*([\d,]+)/i)
    const overdue     = g(/Overdue\s*Amount\s*[₹₹]?\s*([\d,]+)/i)
    const emi         = g(/EMI\s*Amount\s*[₹₹]?\s*([\d,]+)/i)
    const openDate    = g(/Date\s*Opened\s+(\d{2}\s+\w+\s+\d{4})/i)
    const tenure      = g(/(?:Repayment\s*)?Tenure\s+(\d+)/i)
    const interestRate = g(/(?:Rate\s*of\s*Interest|Interest\s*Rate)\s+([\d.]+)/i)

    // TASK 2: closed = only a real date (not "NA") in Date Closed field
    const closedRaw   = block.match(/Date\s*Closed\s+(\d{2}\s+\w+\s+\d{4}|NA)/i)?.[1] || ''
    const closedDate  = (closedRaw && closedRaw !== 'NA') ? closedRaw : ''
    const isClosed    = !/^active$/i.test(status) || !!closedDate

    const accountNum  = g(/Account\s*Number\s+(X+[\w]+)/i)
    const ownership   = extractOwnership(block, loanType)

    // TASK 6B: DPD — PaisaBazaar grid is icons (not text); use summary line only
    // Historical late markers in the payment grid are NOT recoverable from PDF text extraction
    const dpdM = block.match(/Payment\s*Delayed\s*by:\s*(\d+)\s*days/i)
    const dpds = dpdM ? dpdM[1] : '0'

    // With row-reconstructed text (see reconstructPageText), the 5 column headers here wrap
    // across several short lines ("Credit" / "Facility" / "Status" etc.) but the 5 values —
    // Settled Amount, Principal Write-off, Total Write-off, Credit Facility Status, Suit-Filed
    // Status — always land together on one clean line. Anchor on the first 3 (unambiguous,
    // amount-shaped) tokens of that line rather than trying to parse the wrapped labels or the
    // free-text status columns, which is fragile since "Post (WO) Settled" is itself multi-word.
    const AMT = '(NA|[₹₹]\\s*-?[\\d,]+)'
    const valueLineM = block.match(new RegExp('^\\s*' + AMT + '\\s+' + AMT + '\\s+' + AMT + '(?=\\s)', 'm'))
    const amtOrBlank = (raw) => {
      if (!raw || raw === 'NA' || /-/.test(raw)) return ''
      const v = parseInt(raw.replace(/[^0-9]/g, '')) || 0
      return v > 0 ? String(v) : ''
    }
    const settlement       = valueLineM ? amtOrBlank(valueLineM[1]) : ''
    const writtenOff       = valueLineM ? amtOrBlank(valueLineM[2]) : ''
    const writtenOffTotal  = valueLineM ? amtOrBlank(valueLineM[3]) : ''
    // Suit-Filed Status's own free-text value isn't reliably separable from the preceding
    // Credit Facility Status text (both can be multi-word) — and in every real report seen so
    // far it's "NA" regardless. Leave it unextracted rather than risk a wrong split; the header
    // "Status:" text already captured above is the reliable source for the account's status.
    const suitFiled = ''
    // The header "Status:" text (now captured in full, not restricted to an enum) is the
    // source of truth for the account's displayed status — it already matches the
    // Credit Facility Status field verbatim in every real report.

    const key = `${bankName}|${loanType}|${accountNum}`
    if (seen.has(key)) continue
    seen.add(key)

    accounts.push({
      bankName, loanType, loanAmount, accountNum, ownership,
      outstanding: isClosed ? '0' : outstanding,
      emi, openDate, closedDate, tenure, interestRate,
      dpds, overdue: (!overdue || overdue === '0') ? '' : overdue,
      settlement, writtenOff, writtenOffTotal, suitFiled, status
    })
  }
  return { accounts, score, customerName, pan, mobile, email, enquiries, reportDate }
}

const inr = (v) => {
  if (!v || v === '0') return '—'
  const n = parseInt(String(v).replace(/[^0-9]/g, ''))
  if (isNaN(n) || n === 0) return '—'
  return '₹' + n.toLocaleString('en-IN')
}

export default function CibilParser({ userRole, userId, source, onUseInCam }) {
  const [accounts,setAccounts]           = useState([])
  const [parsing,setParsing]             = useState(false)
  const [error,setError]                 = useState('')
  const [fileName,setFileName]           = useState('')
  const [pendingFile,setPendingFile]     = useState(null)
  const [format,setFormat]               = useState('')
  const [formatWarning,setFormatWarning] = useState('')
  const [pageGapWarning,setPageGapWarning] = useState('')
  const [pageGapInfo,setPageGapInfo]       = useState(null)
  const [ocrBusy,setOcrBusy]               = useState(false)
  const [ocrLog,setOcrLog]                 = useState('')
  const pdfDocRef = useRef(null)
  const ocrCancelRef = useRef(false)
  const [score,setScore]                 = useState(null)
  const [customerName,setCustomerName]   = useState('')
  const [customerPAN,setCustomerPAN]     = useState('')
  const [customerMobile,setCustomerMobile] = useState('')
  const [customerEmail,setCustomerEmail] = useState('')
  const [enquiries,setEnquiries]         = useState(null)
  const [reportDate,setReportDate]       = useState(null)
  const [showAll,setShowAll]             = useState(false)
  // Guarantor loans: the customer isn't the borrower, but most credit teams still want the EMI
  // in the obligation. Counted by default; untick to leave them out of the total.
  const [includeGuarantor,setIncludeGuarantor] = useState(true)
  const [editIdx,setEditIdx]             = useState(null)
  const [editData,setEditData]           = useState({})
  const [saving,setSaving]               = useState(false)
  const [savedMsg,setSavedMsg]           = useState('')
  const [leadSearch,setLeadSearch]       = useState('')
  const [leads,setLeads]                 = useState([])
  const [selectedLead,setSelectedLead]   = useState(null)
  const [showLeadDrop,setShowLeadDrop]   = useState(false)
  const [debugText,setDebugText]         = useState('')
  const [showDebug,setShowDebug]         = useState(false)
  const [needsPwd,setNeedsPwd]           = useState(false)
  const [pwd,setPwd]                     = useState('')
  const [pwdErr,setPwdErr]               = useState('')
  const [showPwd,setShowPwd]             = useState(false)
  const [showEnqDetail,setShowEnqDetail] = useState(false)
  const pwdRef = useRef(null)
  // Per-instance file input. Dashboard keeps BOTH analyzers (CIBIL.com + PaisaBazaar) mounted at
  // once, so the old document.getElementById('cibil-inp') always found the first (hidden CIBIL.com)
  // copy — picking a file on the PaisaBazaar page sent it to the invisible analyzer and nothing
  // appeared to happen.
  const fileInpRef = useRef(null)
  const parseRunRef = useRef(0)

  // Warm-up preload only — a failure here is retried and reported by parseFile's own load.
  useEffect(()=>{ loadPdfJs().catch(()=>{}) },[])
  // CibilParser is always-mounted (see Dashboard.js), so a page-by-page OCR run left going after
  // the user navigates away would otherwise keep burning CPU in the background pointlessly.
  useEffect(()=>()=>{ ocrCancelRef.current = true },[])
  useEffect(()=>{ if(needsPwd&&pwdRef.current) pwdRef.current.focus() },[needsPwd])
  useEffect(()=>{
    if(!leadSearch||leadSearch.length<2){setLeads([]);return}
    const t=setTimeout(async()=>{ const{data}=await supabase.from('leads').select('id,full_name,mobile').ilike('full_name',`%${leadSearch}%`).limit(8); setLeads(data||[]) },300)
    return()=>clearTimeout(t)
  },[leadSearch])

  const parseFile = useCallback(async(file,password='')=>{
    // Each parse gets a run id. Once a run times out (or a newer upload supersedes it) its id goes
    // stale, and every state write below is skipped from then on — so a stuck run that eventually
    // finishes can't overwrite the timeout error, or flip parsing off under a newer upload.
    const runId = ++parseRunRef.current
    const isStale = () => parseRunRef.current !== runId
    const startedAt = Date.now()
    // Which step is running right now — logged on timeout so we can see where the time went.
    let phase = 'starting'
    const setPhase = p => { phase = p }
    const abortForTimeout = () => {
      if (isStale()) return
      parseRunRef.current++
      console.error(`[cibil] parse exceeded ${PARSE_TIMEOUT_MS}ms — aborted during: ${phase}`)
      // If the PDF itself loaded, put up the OCR banner + "Retry OCR recovery" button so the
      // message's suggestion is actionable. NOT auto-started: the file may well have a real text
      // layer and just be huge, so whole-document OCR is left as the user's call.
      const doc = pdfDocRef.current
      if (doc) {
        const total = doc.numPages
        setError(PARSE_TIMEOUT_MSG)
        setPageGapInfo({ missing: Array.from({length: total}, (_,i)=>i+1), total })
        setPageGapWarning(`Normal text extraction didn't finish for this ${total}-page report. You can run OCR recovery below instead — it reads every page as an image, so for a report this size it can take several minutes.`)
      } else {
        // pdf.js never opened the document, so there's nothing for OCR to read either.
        setError(PARSE_TIMEOUT_MSG_NO_DOC)
      }
      setParsing(false)
    }
    // A timer can only interrupt an async stall (pdf.js / CDN / FileReader never settling). A
    // synchronous overrun in detectFormat/parseCibil can't be pre-empted on the main thread, so
    // that case is caught by the elapsed-time check after parsing instead.
    const timer = setTimeout(abortForTimeout, PARSE_TIMEOUT_MS)
    pdfDocRef.current = null
    setError('');setParsing(true);setPwdErr('');setFormatWarning('')
    setAccounts([]);setFormat('');setScore(null);setCustomerName('');setCustomerPAN('');setCustomerMobile('');setCustomerEmail('');setEnquiries(null);setDebugText('');setReportDate(null);setPageGapWarning('');setPageGapInfo(null);setOcrLog('')
    console.time('[cibil] parseFile total')
    try{
      const { text, pdf, pdfjsLib } = await extractTextFromPDF(file,password,{
        isStale,
        onDoc: doc => { if (!isStale()) pdfDocRef.current = doc },
        onPhase: setPhase,
      })
      if (isStale()) return
      pdfDocRef.current = pdf
      setDebugText(text)
      if(!text||text.trim().length<50){
        // Whole-document version of the same gap the OCR recovery flow already handles per-page:
        // some export paths (e.g. "Microsoft: Print to PDF") flatten every page's text into vector
        // outlines with no text layer, so pdf.js reads 0 chars on every page. Previously this just
        // threw and dead-ended (showing a "Parse failed" error and waiting for a manual OCR-recovery
        // click) — now it auto-starts OCR recovery immediately instead of stopping. No throw/setError
        // here: this isn't a failure state anymore, so it shouldn't show one — the warning banner
        // below still explains what's happening while OCR runs underneath it. gapInfo is passed
        // directly into runOcrRecovery() rather than relying on the pageGapInfo state setter having
        // taken effect yet (state updates aren't synchronous, and runOcrRecovery is called in the
        // same tick as setPageGapInfo below).
        const total = pdf.numPages
        const gapInfo = { missing: Array.from({length: total}, (_,i)=>i+1), total }
        setPageGapInfo(gapInfo)
        setPageGapWarning(`This PDF has no readable text layer (${total} pages) — it looks like it was exported with a "print to PDF" tool that flattens text into vector shapes instead of selectable text. If you can, re-download the report directly from CIBIL/PaisaBazaar as a normal PDF — that will parse instantly. Otherwise, OCR recovery has started automatically below — for a ${total}-page report that can take a few minutes, so just let it run.`)
        runOcrRecovery(gapInfo)
        return
      }

      setPhase('parse')
      const detected = timeStepSync('detectFormat', () => detectFormat(text))

      // TASK 1: if source prop provided, force that parser; warn if mismatch
      const fmt = source || detected
      setFormat(fmt)
      if (source && detected !== 'unknown' && detected !== source) {
        setFormatWarning(`This looks like a ${detected === 'cibil' ? 'CIBIL.com' : 'PaisaBazaar'} report — you may want the other tool`)
      }

      let result = { accounts:[], score:null, customerName:'', enquiries:null }
      if (fmt === 'cibil')            result = timeStepSync('parseCibil', () => parseCibil(text))
      else if (fmt === 'paisabazaar') result = timeStepSync('parsePaisaBazaar', () => parsePaisaBazaar(text))
      else { setError(`Format not recognised. Preview: "${text.slice(0,200)}"`); setShowDebug(true); setParsing(false); return }
      if (Date.now() - startedAt > PARSE_TIMEOUT_MS) { abortForTimeout(); return }

      // PART B: enrich PaisaBazaar accounts with canvas-extracted late payment data
      if (fmt === 'paisabazaar' && result.accounts.length > 0) {
        try {
          setPhase('DPD operator walk')
          const late = await timeStep('extractLatePayments', () => extractLatePayments(pdf, pdfjsLib))
          if (isStale()) return
          console.log('[PART B] account accountNums:', result.accounts.map(a=>a.accountNum))
          console.log('[PART B] late keys:', Object.keys(late))
          result.accounts.forEach(a => {
            const lp = a.accountNum && late[a.accountNum]
            console.log(`[PART B] ${a.bankName} (${a.accountNum||'?'}):`, lp ? `late1_89=${lp.late1_89} late90=${lp.late90}` : 'no canvas match')
            if (lp) {
              a.latePayments = lp
              a.dpds = lp.late90   ? `90+ days (×${lp.late90})`
                     : lp.late1_89 ? `1-89 days (×${lp.late1_89})`
                     : a.dpds
              if (lp.late90 || lp.late1_89) a.lateMonths = lp.months
            }
          })
        } catch (lpErr) {
          // Canvas extraction failed — silently continue with text-only DPDs
          console.warn('Late payment extraction failed:', lpErr)
        }
      }

      if(result.accounts.length===0){ setError(`Detected "${fmt}" but 0 accounts found. Check Debug Panel.`); setShowDebug(true) }
      setAccounts(result.accounts); setScore(result.score); setCustomerName(result.customerName); setEnquiries(result.enquiries||null)
      setCustomerPAN(result.pan||''); setCustomerMobile(result.mobile||''); setCustomerEmail(result.email||'')
      setReportDate(result.reportDate || null)
      if (result.pageGaps) {
        const { missing, total } = result.pageGaps
        const list = missing.slice(0, 8).join(', ') + (missing.length > 8 ? `, +${missing.length - 8} more` : '')
        setPageGapWarning(`This PDF has ${missing.length} of ${total} pages that didn't extract any readable text (page${missing.length > 1 ? 's' : ''} ${list}). Any account or enquiry on ${missing.length > 1 ? 'those pages' : 'that page'} — including disputed accounts, which CIBIL sometimes renders as an image — won't appear below. Please check ${missing.length > 1 ? 'those pages' : 'that page'} manually in the PDF, or try OCR recovery below.`)
        setPageGapInfo({ missing, total })
      } else {
        setPageGapWarning('')
        setPageGapInfo(null)
      }
      setNeedsPwd(false); setPwd('')
    }catch(e){
      if (isStale()) return
      if(e.message==='NEEDS_PASSWORD'){ setNeedsPwd(true); setPendingFile(file); setParsing(false); return }
      if(e.message==='WRONG_PASSWORD'){ setPwdErr('Incorrect password. Try again.'); setParsing(false); return }
      setError('Parse failed: '+e.message)
    }finally{
      clearTimeout(timer)
      console.timeEnd('[cibil] parseFile total')
      if (!isStale()) setParsing(false)
    }
  },[source])

  const handleFile = useCallback((file)=>{
    // Some Windows setups report an empty MIME type for PDFs, so also accept a .pdf extension.
    if(!file||!(file.type==='application/pdf'||/\.pdf$/i.test(file.name||''))){ setError('Please upload a valid PDF.'); return }
    setFileName(file.name); setNeedsPwd(false); setPwd(''); setPwdErr('')
    parseFile(file,'')
  },[parseFile])

  const handleDrop=(e)=>{ e.preventDefault(); handleFile(e.dataTransfer.files[0]) }
  const submitPwd=()=>{ if(pendingFile) parseFile(pendingFile,pwd) }

  const save=async()=>{
    if(!selectedLead){ setError('Select a customer first.'); return }
    setSaving(true); setSavedMsg('')
    try{
      const{error:err}=await supabase.from('customer_cibil_data').upsert({
        lead_id:selectedLead.id, customer_name:customerName||selectedLead.full_name,
        cibil_score:score, report_source:format,
        report_date:new Date().toISOString().split('T')[0],
        accounts, enquiries, uploaded_by:userId, uploaded_at:new Date().toISOString()
      },{onConflict:'lead_id'})
      if(err) throw err
      setSavedMsg('✅ Saved!'); setTimeout(()=>setSavedMsg(''),3000)
    }catch(e){ setError('Save failed: '+e.message) }
    finally{ setSaving(false) }
  }

  const exportExcel=async()=>{
    try{
      const accountsForExport = accounts.map(a=>({...a, ownership: normOwnership(a.ownership) || 'Individual', emi: monthlyObligation(a) || a.emi}))
      await downloadCibilWorkbook({
        customerName, score, format, reportDate,
        mobile: customerMobile, email: customerEmail, pan: customerPAN,
        accounts: accountsForExport, enquiries,
        fileLabel: customerName || 'Report'
      })
    }catch(e){ setError('Excel export failed: '+e.message) }
  }

  // "Recover this page" action for pages the text layer missed entirely (see detectMissingPages).
  // Runs OCR across a pool of POOL_SIZE concurrent workers (each with its own independent queue
  // of pages, round-robin assigned) rather than one page at a time, auto-continuing through every
  // missing page on a single click and updating ocrLog as pages finish so progress is visible
  // without repeated clicks. Cancellable via ocrCancelRef — see the unmount effect above.
  //
  // Auto-started by parseFile the instant a no-text-layer PDF is detected (gapInfoOverride is
  // passed in that case, since pageGapInfo state hasn't committed yet at that point) — the manual
  // "Try OCR recovery" button below still calls this too, as a fallback/retry, in which case it
  // reads pageGapInfo from state as before. A raw DOM event (e.g. the button's click event) isn't
  // a valid override — the .missing check below rejects it and falls back to state.
  //
  // Each page's OCR text is only collected here as it finishes — the actual account/summary
  // parsing runs once, at the end, against all recovered pages joined in document order (see the
  // NOTE above ocrPage()) so that fields split across a page boundary (label on one recovered
  // page, values on the next) get joined correctly instead of being parsed in isolation per page.
  const runOcrRecovery = async (gapInfoOverride) => {
    const gapInfo = (gapInfoOverride && gapInfoOverride.missing) ? gapInfoOverride : pageGapInfo
    if (!gapInfo || !pdfDocRef.current) return
    setOcrBusy(true)
    // Clear the initial "PDF appears empty or image-only" failure from parseFile — that error
    // fired once, synchronously, before OCR ever ran, and nothing since has cleared it. Without
    // this it sits on screen forever showing a stale failure while OCR recovery runs fine underneath.
    setError('')
    ocrCancelRef.current = false
    const pagesToTry = gapInfo.missing
    // Whole-document-empty case: no page anywhere had a text layer, so parseCibil/parsePaisaBazaar
    // never ran at all — recover score/customerName/reportDate/enquiries/etc. from the joined OCR
    // text too, the same way parseFile would have from a real text layer.
    const wholeDocEmpty = gapInfo.missing.length === gapInfo.total
    const log = []
    // 4 concurrent workers is a balance point, not an arbitrary round number: each Tesseract
    // worker loads its own ~10-20MB 'eng' model into browser memory (independent of the others —
    // workers don't share loaded models), so going much higher risks slowing down or crashing
    // lower-end machines rather than helping, while lower leaves speed on the table.
    const POOL_SIZE = 4
    let workers = []
    // Keyed by page number, not push order — workers finish pages out of order relative to each
    // other, so this has to be joined back by page number afterward rather than relying on
    // completion order.
    const pageTexts = {}
    try {
      const Tesseract = await loadTesseract()
      // A pool of workers processed concurrently (one page per worker) instead of a single
      // worker running every page sequentially — cuts total OCR time on multi-page documents
      // roughly POOL_SIZE-fold. createWorker('eng') loads the English model and initializes
      // each worker once, up front.
      workers = await Promise.all(Array.from({ length: POOL_SIZE }, () => Tesseract.createWorker('eng')))

      const processPage = async (pageNum, worker) => {
        try {
          const { text } = await ocrPage(pdfDocRef.current, pageNum, worker)
          pageTexts[pageNum] = text
          if (!ocrCancelRef.current) log.push(`Page ${pageNum}: OCR complete`)
        } catch (pageErr) {
          console.error(`OCR failed on page ${pageNum}:`, pageErr)
          log.push(`Page ${pageNum}: OCR failed — ${pageErr.message}`)
        }
        if (!ocrCancelRef.current) setOcrLog(log.join('\n'))
      }

      setOcrLog(`Recovering ${pagesToTry.length} page(s) across ${POOL_SIZE} workers...`)
      // Round-robin: each worker gets its own slice of pages and works through it sequentially,
      // independent of the other workers. A fixed-size-batch loop (wait for all N pages in a
      // round before starting the next round) would let one slow page stall the other workers
      // that already finished their page in that round — a per-worker queue doesn't have that
      // stall, since a worker moves on to its own next page as soon as it's free, regardless of
      // what the other workers are doing. A per-page try/catch already exists above, so one
      // page failing doesn't stop that worker's loop (or the other workers) from continuing.
      const workerQueues = Array.from({ length: POOL_SIZE }, (_, i) =>
        pagesToTry.filter((_, idx) => idx % POOL_SIZE === i)
      )
      await Promise.all(workerQueues.map(async (pages, i) => {
        for (const pageNum of pages) {
          if (ocrCancelRef.current) return
          await processPage(pageNum, workers[i])
        }
      }))
      if (ocrCancelRef.current) return

      // Join in page order (not completion order) — same principle as extractTextFromPDF's own
      // page-by-page concatenation for the normal text-layer path.
      const joinedText = pagesToTry.map(p => pageTexts[p] || '').join('\n')
      const tagOcr = accts => accts.map(a => ({ ...a, ocrExtracted: true }))

      if (wholeDocEmpty) {
        const fmt = source || detectFormat(joinedText)
        let result = { accounts: [], score: null, customerName: '', pan: '', mobile: '', email: '', enquiries: null, reportDate: null }
        if (fmt === 'cibil')            result = parseCibil(joinedText)
        else if (fmt === 'paisabazaar') result = parsePaisaBazaar(joinedText)
        setFormat(fmt)
        setAccounts(prev => [...prev, ...tagOcr(result.accounts)])
        setScore(result.score)
        setCustomerName(result.customerName)
        setCustomerPAN(result.pan || '')
        setCustomerMobile(result.mobile || '')
        setCustomerEmail(result.email || '')
        setEnquiries(result.enquiries || null)
        setReportDate(result.reportDate || null)
        log.push(`OCR complete — recovered ${result.accounts.length} account(s) from ${pagesToTry.length} page(s) (verify against PDF).`)
      } else {
        // Partial gap: score/customerName/etc. already came from the real text layer on the
        // non-gap pages — only the recovered pages' accounts need adding here.
        let result = { accounts: [] }
        if (format === 'cibil')            result = parseCibil(joinedText)
        else if (format === 'paisabazaar') result = parsePaisaBazaar(joinedText)
        setAccounts(prev => [...prev, ...tagOcr(result.accounts)])
        log.push(`OCR complete — recovered ${result.accounts.length} account(s) from ${pagesToTry.length} page(s) (verify against PDF).`)
      }
      setOcrLog(log.join('\n'))
    } catch (e) {
      if (!ocrCancelRef.current) setOcrLog('OCR recovery failed to start: ' + e.message)
    } finally {
      await Promise.all(workers.map(w => w.terminate()))
      if (!ocrCancelRef.current) setOcrBusy(false)
    }
  }

  const reset=()=>{
    setAccounts([]);setFileName('');setFormat('');setScore(null);setCustomerName('')
    setCustomerPAN('');setCustomerMobile('');setCustomerEmail('')
    setSelectedLead(null);setLeadSearch('');setEnquiries(null);setFormatWarning('');setReportDate(null);setPageGapWarning('');setPageGapInfo(null);setOcrLog('');pdfDocRef.current=null
    setDebugText('');setShowDebug(false);setNeedsPwd(false);setPwd('');setPwdErr('')
  }

  const active  = accounts.filter(a=>a.status==='Active')
  const shown   = showAll ? accounts : active
  const totOut  = active.reduce((s,a)=>s+(parseInt(String(a.outstanding||'0').replace(/[^0-9]/g,''))||0),0)
  const guarActive = active.filter(isGuarantor)
  const guarObl = guarActive.reduce((s,a)=>s+monthlyObligation(a),0)
  const totObl  = active.reduce((s,a)=>s+((isGuarantor(a)&&!includeGuarantor)?0:monthlyObligation(a)),0)
  const totLoan = active.reduce((s,a)=>s+(parseInt(String(a.loanAmount||'0').replace(/[^0-9]/g,''))||0),0)
  const highDpd = accounts.some(a=>{ const d=parseInt(a.dpds)||0; return d>90||(a.dpds&&String(a.dpds).includes('90+')) })
  const hasSett    = accounts.some(a=>a.settlement&&a.settlement!=='0')
  const hasWritten = accounts.some(a=>a.writtenOff&&a.writtenOff!=='0')
  // PAN/mobile are report-level fields (one per customer, not per account) so these live outside
  // the accounts array; see the header card.
  const identityWarnings = []
  if (customerPAN && !/^[A-Z]{5}\d{4}[A-Z]$/.test(customerPAN)) identityWarnings.push('PAN does not match the expected format (5 letters, 4 digits, 1 letter)')
  if (customerMobile && !/^\d{10}$/.test(customerMobile)) identityWarnings.push('Mobile number is not exactly 10 digits')

  // Page title / subtitle based on source prop
  const pageTitle    = source==='paisabazaar' ? '📊 PaisaBazaar Analyzer' : source==='cibil' ? '📊 CIBIL.com Analyzer' : '📊 CIBIL Parser'
  const pageSubtitle = source==='paisabazaar' ? 'Upload PaisaBazaar Credit Health Report PDF'
                     : source==='cibil'       ? 'Upload CIBIL.com myscore PDF'
                     : 'Upload CIBIL report to auto-extract loan data'

  const S={
    pg:  {padding:'24px',background:'var(--bg,#F8FAFC)',minHeight:'100vh'},
    crd: {background:'#fff',borderRadius:12,border:'1px solid #E2E8F0',marginBottom:16,overflow:'hidden'},
    hdr: {padding:'16px 20px',borderBottom:'1px solid #F1F5F9',display:'flex',alignItems:'center',justifyContent:'space-between'},
    ttl: {fontSize:14,fontWeight:700,color:'#1A202C',margin:0},
    bdg: (bg,fg)=>({background:bg,color:fg,padding:'3px 10px',borderRadius:20,fontSize:11,fontWeight:600}),
    btn: (bg,fg='#fff')=>({background:bg,color:fg,border:'none',borderRadius:8,padding:'9px 18px',cursor:'pointer',fontSize:13,fontWeight:600,display:'inline-flex',alignItems:'center',gap:6}),
    inp: {border:'1px solid #E2E8F0',borderRadius:8,padding:'8px 12px',fontSize:13,width:'100%',outline:'none',boxSizing:'border-box'},
    th:  {padding:'10px 14px',fontSize:11,fontWeight:600,color:'#718096',textAlign:'left',textTransform:'uppercase',letterSpacing:'0.5px',background:'#F9FAFB',borderBottom:'1px solid #E2E8F0',whiteSpace:'nowrap'},
    td:  {padding:'11px 14px',fontSize:13,color:'#2D3748',borderBottom:'1px solid #F7FAFC'},
  }

  // Score band: PaisaBazaar uses 800+ = Excellent, 750-799 = Very Good
  const scC = s => s>=750?'#276749':s>=650?'#B45309':'#DC2626'
  const scB = s => s>=750?'#F0FFF4':s>=650?'#FFFBEB':'#FEF2F2'
  const scL = s => {
    if (s>=800) return 'Excellent'
    if (s>=750) return source==='paisabazaar' ? 'Very Good' : 'Excellent'
    if (s>=700) return 'Good'
    if (s>=650) return 'Fair'
    return 'Poor'
  }

  return (
    <div style={S.pg}>
      <div style={{marginBottom:20,display:'flex',alignItems:'center',justifyContent:'space-between',flexWrap:'wrap',gap:10}}>
        <div>
          <h2 style={{margin:0,fontSize:18,fontWeight:700,color:'#1A202C'}}>{pageTitle}</h2>
          <p style={{margin:'2px 0 0',fontSize:13,color:'#718096'}}>{pageSubtitle}</p>
        </div>
        {format&&<span style={S.bdg(format==='cibil'?'#EFF6FF':'#F0FFF4',format==='cibil'?'#1D4ED8':'#15803D')}>📄 {format==='cibil'?'CIBIL.com':'PaisaBazaar'} Format Detected</span>}
      </div>

      {formatWarning&&<div style={{background:'#FFFBEB',border:'1px solid #FDE68A',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#B45309',fontSize:13,fontWeight:500}}>⚠️ {formatWarning}</div>}
      {pageGapWarning&&(
        <div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#B91C1C',fontSize:13,fontWeight:500}}>
          <div>⚠️ {pageGapWarning}</div>
          <div style={{marginTop:8}}>
            <button
              onClick={()=>runOcrRecovery()}
              disabled={ocrBusy}
              style={{background:ocrBusy?'#FCA5A5':'#DC2626',color:'#fff',border:'none',borderRadius:6,padding:'6px 12px',fontSize:12,fontWeight:600,cursor:ocrBusy?'default':'pointer'}}
            >
              {/* OCR recovery auto-starts as soon as a no-text-layer PDF is detected (see parseFile) —
                  this button is now just a manual fallback/retry in case that auto-start ever doesn't fire. */}
              {ocrBusy ? '🔍 Reading page(s) with OCR — this can take a bit…' : '🔍 Retry OCR recovery on missing page(s)'}
            </button>
          </div>
          {ocrLog&&<pre style={{marginTop:8,whiteSpace:'pre-wrap',fontSize:12,fontFamily:'inherit',fontWeight:400,color:'#7F1D1D'}}>{ocrLog}</pre>}
        </div>
      )}
      {highDpd&&<div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#DC2626',fontSize:13,fontWeight:500}}>⚠️ One or more accounts have DPD over 90 days</div>}
      {hasSett&&<div style={{background:'#FFFBEB',border:'1px solid #FDE68A',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#B45309',fontSize:13,fontWeight:500}}>⚠️ Settlement found on one or more accounts</div>}
      {hasWritten&&<div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#DC2626',fontSize:13,fontWeight:500}}>⚠️ Written-off amount found on one or more accounts</div>}
      {score!==null&&score<650&&<div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#DC2626',fontSize:13,fontWeight:500}}>⚠️ Low CIBIL Score: {score}</div>}
      {error&&<div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#DC2626',fontSize:13}}>{error}</div>}
      {savedMsg&&<div style={{background:'#F0FFF4',border:'1px solid #9AE6B4',borderRadius:8,padding:'10px 16px',marginBottom:12,color:'#276749',fontSize:13,fontWeight:600}}>{savedMsg}</div>}

      {needsPwd&&(
        <div style={{position:'fixed',top:0,left:0,right:0,bottom:0,background:'rgba(0,0,0,0.55)',zIndex:1000,display:'flex',alignItems:'center',justifyContent:'center'}}>
          <div style={{background:'#fff',borderRadius:16,padding:32,width:400,boxShadow:'0 20px 60px rgba(0,0,0,0.3)'}}>
            <div style={{fontSize:40,textAlign:'center',marginBottom:12}}>🔐</div>
            <h3 style={{margin:'0 0 6px',fontSize:16,fontWeight:700,color:'#1A202C',textAlign:'center'}}>PDF is Password Protected</h3>
            <p style={{margin:'0 0 20px',fontSize:13,color:'#718096',textAlign:'center'}}>
              <strong>PaisaBazaar default:</strong> Date of Birth in <code style={{background:'#F7FAFC',padding:'1px 6px',borderRadius:4}}>DDMMYYYY</code> format
            </p>
            {pwdErr&&<div style={{background:'#FEF2F2',border:'1px solid #FECACA',borderRadius:8,padding:'8px 12px',marginBottom:12,color:'#DC2626',fontSize:13}}>{pwdErr}</div>}
            <div style={{position:'relative',marginBottom:16}}>
              <input ref={pwdRef} type={showPwd?'text':'password'} value={pwd}
                onChange={e=>setPwd(e.target.value)} onKeyDown={e=>e.key==='Enter'&&submitPwd()}
                placeholder="e.g. 14121979" style={{...S.inp,paddingRight:44,fontSize:15}}/>
              <button onClick={()=>setShowPwd(v=>!v)} style={{position:'absolute',right:10,top:'50%',transform:'translateY(-50%)',background:'none',border:'none',cursor:'pointer',fontSize:18,color:'#718096'}}>
                {showPwd?'🙈':'👁️'}
              </button>
            </div>
            <div style={{display:'flex',gap:10}}>
              <button style={{...S.btn('#185FA5'),flex:1,justifyContent:'center'}} onClick={submitPwd} disabled={parsing}>{parsing?'⏳ Unlocking…':'🔓 Unlock & Parse'}</button>
              <button style={{...S.btn('#F1F5F9','#718096'),flex:1,justifyContent:'center'}} onClick={()=>{setNeedsPwd(false);setPwd('');setPwdErr('')}}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {accounts.length===0&&!parsing&&!needsPwd&&(
        <div style={S.crd}>
          <div onDrop={handleDrop} onDragOver={e=>e.preventDefault()} onClick={()=>fileInpRef.current&&fileInpRef.current.click()}
            style={{padding:'48px 32px',textAlign:'center',cursor:'pointer',border:'2px dashed #CBD5E0',borderRadius:12,margin:16}}
            onMouseEnter={e=>e.currentTarget.style.borderColor='#185FA5'}
            onMouseLeave={e=>e.currentTarget.style.borderColor='#CBD5E0'}>
            <div style={{fontSize:40,marginBottom:12}}>☁️</div>
            <h3 style={{margin:'0 0 6px',color:'#2D3748',fontSize:15}}>Upload CIBIL Report PDF</h3>
            <p style={{color:'#718096',margin:'0 0 4px',fontSize:13}}>Drag and drop or click to browse</p>
            <p style={{color:'#A0AEC0',margin:0,fontSize:12}}>
              {source==='cibil'?'CIBIL.com myscore PDFs':source==='paisabazaar'?'PaisaBazaar Credit Health Reports':'CIBIL.com · PaisaBazaar · Password-protected PDFs ✓'}
            </p>
            <input ref={fileInpRef} id={source==='paisabazaar'?'cibil-inp-pb':'cibil-inp'} type="file" accept=".pdf" style={{display:'none'}}
              onClick={e=>e.stopPropagation()}
              onChange={e=>{ const f=e.target.files[0]; e.target.value=''; handleFile(f) }}/>
          </div>
        </div>
      )}

      {parsing&&<div style={{...S.crd,padding:32,textAlign:'center'}}><div style={{fontSize:32,marginBottom:10}}>⏳</div><p style={{color:'#718096',margin:0}}>Parsing…</p></div>}

      {debugText&&(
        <div style={{...S.crd,marginBottom:16}}>
          <div style={{...S.hdr,background:'#1A202C'}}>
            <h3 style={{...S.ttl,color:'#F7FAFC'}}>🔧 Debug Panel</h3>
            <div style={{display:'flex',gap:8}}>
              <button style={S.btn('#3182CE')} onClick={()=>navigator.clipboard.writeText(debugText.slice(0,5000)).then(()=>alert('Copied!')).catch(()=>alert('Select manually'))}>📋 Copy</button>
              <button style={S.btn('#718096')} onClick={()=>setShowDebug(v=>!v)}>{showDebug?'Hide':'Show'} Raw</button>
            </div>
          </div>
          {showDebug&&(
            <div style={{padding:16}}>
              <div style={{background:'#F7FAFC',border:'1px solid #E2E8F0',borderRadius:8,padding:12,marginBottom:12,fontSize:11,color:'#4A5568'}}>
                <b>Format:</b> {format||'NONE'} &nbsp;|&nbsp; <b>Chars:</b> {debugText.length} &nbsp;|&nbsp; <b>Accounts:</b> {accounts.length} &nbsp;|&nbsp; <b>Score:</b> {score||'—'}
              </div>
              <textarea readOnly value={debugText.slice(0,3000)} style={{width:'100%',height:260,fontSize:11,fontFamily:'monospace',background:'#1A202C',color:'#68D391',border:'none',borderRadius:8,padding:12,resize:'vertical',boxSizing:'border-box'}}/>
            </div>
          )}
        </div>
      )}

      {accounts.length>0&&(
        <>
          <div style={{...S.crd,padding:'20px 24px',display:'flex',alignItems:'center',gap:20,flexWrap:'wrap'}}>
            {customerName&&<div style={{fontSize:15,fontWeight:700,color:'#2D3748'}}>👤 {customerName}</div>}
            {reportDate&&<div style={{fontSize:15,fontWeight:700,color:'#2D3748'}}>📅 {fmtD(reportDate)}</div>}
            {score!==null&&(
              <div style={{display:'flex',alignItems:'center',gap:10}}>
                <div style={{background:scB(score),color:scC(score),padding:'8px 20px',borderRadius:24,fontWeight:800,fontSize:22}}>{score}</div>
                <div>
                  <div style={{fontSize:11,color:'#718096'}}>CIBIL Score</div>
                  <div style={{fontSize:13,fontWeight:700,color:scC(score)}}>{scL(score)}</div>
                </div>
              </div>
            )}
            {identityWarnings.length>0&&(
              <div title={identityWarnings.join(' · ')} style={{fontSize:11,fontWeight:600,color:'#B91C1C',background:'#FEF2F2',padding:'5px 10px',borderRadius:8,cursor:'help'}}>⚠️ {identityWarnings.join(' · ')}</div>
            )}
            <div style={{fontSize:12,color:'#718096',marginLeft:'auto'}}>📄 {fileName}</div>
          </div>

          <div style={{display:'flex',gap:12,marginBottom:16,flexWrap:'wrap'}}>
            {[
              {label:'Active Loans',       value:active.length,    color:'#185FA5',bg:'#E6F1FB'},
              {label:'Total Accounts',     value:accounts.length,  color:'#534AB7',bg:'#EEEDFE'},
              {label:'Total Outstanding',  value:inr(totOut),      color:'#854F0B',bg:'#FAEEDA'},
              {label:'Total EMI/Obligation',value:inr(totObl),     color:'#0F6E56',bg:'#E1F5EE'},
            ].map(s=>(
              <div key={s.label} style={{background:s.bg,borderRadius:10,padding:'12px 18px',flex:'1 1 140px'}}>
                <div style={{fontSize:11,color:s.color,fontWeight:600,textTransform:'uppercase'}}>{s.label}</div>
                <div style={{fontSize:20,fontWeight:700,color:s.color,marginTop:2}}>{s.value}</div>
              </div>
            ))}
          </div>

          {enquiries&&(
            <div style={{...S.crd,padding:'16px 20px',marginBottom:16}}>
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12}}>
                <div style={{fontSize:13,fontWeight:700,color:'#1A202C'}}>🔍 Credit Enquiries</div>
                {enquiries.details&&enquiries.details.length>0&&(
                  <button style={S.btn('#EFF6FF','#1D4ED8')} onClick={()=>setShowEnqDetail(v=>!v)}>
                    {showEnqDetail?'Hide Details':'Show Details'}
                  </button>
                )}
              </div>

              {/* 30/60/90 window cards */}
              <div style={{display:'flex',gap:12,flexWrap:'wrap',marginBottom:12}}>
                {[
                  {l:'Last 30 Days', v:enquiries.last30, items:enquiries.items30||[], w:3},
                  {l:'Last 60 Days', v:enquiries.last60, items:enquiries.items60||[], w:5},
                  {l:'Last 90 Days', v:enquiries.last90, items:enquiries.items90||[], w:8},
                ].map(e=>{
                  const bad=e.v>e.w
                  return(
                    <div key={e.l} style={{background:bad?'#FEF2F2':'#F7FAFC',border:`1px solid ${bad?'#FECACA':'#E2E8F0'}`,borderRadius:10,padding:'12px 16px',flex:'1 1 160px'}}>
                      <div style={{fontSize:28,fontWeight:800,color:bad?'#DC2626':'#2D3748'}}>{e.v}</div>
                      <div style={{fontSize:11,fontWeight:600,color:bad?'#DC2626':'#718096',marginTop:2}}>{e.l}</div>
                      {bad&&<div style={{fontSize:10,color:'#DC2626',marginTop:4,fontWeight:600}}>⚠️ HIGH</div>}
                      {e.items.length>0&&(
                        <div style={{marginTop:6,fontSize:10,color:'#4A5568',lineHeight:1.5}}>
                          {e.items.map((b,i)=><div key={i}>• {b.institution}{b.product?' — '+b.product:''}{b.date?' · '+b.date:''}</div>)}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {/* Detailed enquiry table */}
              {showEnqDetail&&enquiries.details&&enquiries.details.length>0&&(
                <div style={{marginTop:12,overflowX:'auto'}}>
                  <table style={{width:'100%',borderCollapse:'collapse'}}>
                    <thead><tr>{['Institution','Product','Date','Amount'].map(h=><th key={h} style={S.th}>{h}</th>)}</tr></thead>
                    <tbody>
                      {enquiries.details.map((d,i)=>(
                        <tr key={i} style={{background:i%2===0?'#fff':'#FAFAFA'}}>
                          <td style={{...S.td,fontWeight:500}}>{d.institution||'—'}</td>
                          <td style={S.td}>{d.product||'—'}</td>
                          <td style={S.td}>{d.date?d.date.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'}):'—'}</td>
                          <td style={S.td}>{d.amount?inr(d.amount):'—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div style={{...S.crd,overflow:'visible'}}>
            <div style={S.hdr}><h3 style={S.ttl}>🔗 Link to Customer Profile</h3></div>
            <div style={{padding:'14px 20px',display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
              <div style={{position:'relative',flex:'1 1 260px'}}>
                <input style={S.inp} placeholder="Search customer name…" value={leadSearch}
                  onChange={e=>{setLeadSearch(e.target.value);setShowLeadDrop(true)}} onFocus={()=>setShowLeadDrop(true)}/>
                {showLeadDrop&&leads.length>0&&(
                  <div style={{position:'absolute',top:'100%',left:0,right:0,background:'#fff',border:'1px solid #E2E8F0',borderRadius:8,zIndex:100,boxShadow:'0 4px 16px rgba(0,0,0,0.1)',maxHeight:200,overflowY:'auto'}}>
                    {leads.map(l=>(
                      <div key={l.id} onClick={()=>{setSelectedLead(l);setLeadSearch(l.full_name);setShowLeadDrop(false)}}
                        style={{padding:'10px 14px',cursor:'pointer',fontSize:13,borderBottom:'1px solid #F7FAFC'}}
                        onMouseEnter={e=>e.currentTarget.style.background='#F7FAFC'}
                        onMouseLeave={e=>e.currentTarget.style.background='#fff'}>
                        <strong style={{color:'#2D3748'}}>{l.full_name}</strong><span style={{color:'#718096',marginLeft:8}}>{l.mobile}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              {selectedLead&&<span style={S.bdg('#F0FFF4','#276749')}>✓ {selectedLead.full_name}</span>}
              <button style={S.btn('#185FA5')} onClick={save} disabled={saving}>{saving?'⏳ Saving…':'💾 Save to Profile'}</button>
            </div>
          </div>

          <div style={S.crd}>
            <div style={S.hdr}>
              <h3 style={S.ttl}>Loan Summary ({shown.length} accounts)</h3>
              <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
                {guarActive.length>0&&(
                  <label style={{...S.btn(includeGuarantor?'#FFFBEB':'#F9FAFB',includeGuarantor?'#B45309':'#718096'),border:'1px solid #FDE68A'}}
                    title="Count the EMI of loans where the customer is only the guarantor in the total obligation">
                    <input type="checkbox" checked={includeGuarantor} onChange={e=>setIncludeGuarantor(e.target.checked)} style={{margin:0}}/>
                    Count guarantor EMI ({guarActive.length})
                  </label>
                )}
                <button style={S.btn(showAll?'#EFF6FF':'#F9FAFB',showAll?'#1D4ED8':'#718096')} onClick={()=>setShowAll(!showAll)}>{showAll?'Active Only':'Show All'}</button>
                <button
                  style={{...S.btn('#217346'), display:'flex', alignItems:'center', gap:6}}
                  onClick={exportExcel}
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <rect x="2" y="2" width="20" height="20" rx="3" fill="white" fillOpacity="0.15"/>
                    <path d="M7 7L11 12L7 17M13 7H18M13 12H18M13 17H18"
                      stroke="white" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                  </svg>
                  Export Excel
                </button>
                {onUseInCam && <button style={S.btn('#185FA5')} onClick={() => {
                  try {
                    sessionStorage.setItem('cam_import_payload', JSON.stringify({
                      accounts,
                      score,
                      customerName,
                      source: format,
                      flags: { highDpd, hasSett, hasWritten }
                    }));
                    if (onUseInCam) onUseInCam();
                  } catch (e) { console.error('CAM handoff failed', e); }
                }}>📋 Build CAM from this report</button>}
                <button style={S.btn('#F1F5F9','#718096')} onClick={reset}>↩ New Upload</button>
              </div>
            </div>
            <div style={{overflowX:'auto'}}>
              <table style={{width:'100%',borderCollapse:'collapse'}}>
                <thead><tr>{['Bank Name','Loan Type','Ownership','Loan Amount','Outstanding','EMI/Obligation','Open Date','Closed Date','DPDs','Overdue','Settlement','Status',''].map(h=><th key={h} style={S.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {shown.map((acc,i)=>{
                    const ri=accounts.indexOf(acc); const isE=editIdx===ri; const dpd=parseInt(acc.dpds)||0
                    const obl = monthlyObligation(acc)
                    const isCard = /credit\s*card/i.test(acc.loanType||'')
                    const isGold = /gold/i.test(acc.loanType||'')
                    const oblNote = isCard ? '5% of o/s' : isGold ? '1% of o/s' : ''
                    const own = normOwnership(acc.ownership) || 'Individual'
                    const guar = own==='Guarantor'
                    const oblExcluded = guar && !includeGuarantor
                    const ownSel = (val, onChange) => (
                      <select value={val} onChange={onChange}
                        style={{...S.inp,padding:'4px 6px',width:'auto',fontSize:12,fontWeight:600,
                          background:val==='Guarantor'?'#FFFBEB':val==='Joint'?'#EFF6FF':val==='Authorised User'?'#F5F3FF':'#fff',
                          color:val==='Guarantor'?'#B45309':val==='Joint'?'#1D4ED8':val==='Authorised User'?'#6D28D9':'#2D3748'}}>
                        {OWNERSHIP_OPTIONS.map(o=><option key={o} value={o}>{o}</option>)}
                      </select>
                    )
                    return(
                      <tr key={i} style={{background:i%2===0?'#fff':'#FAFAFA'}}>
                        {isE?(<>
                          {['bankName','loanType','ownership','loanAmount','outstanding','emi','openDate','closedDate','dpds','overdue','settlement'].map(f=>(
                            f==='ownership'
                              ? <td key={f} style={S.td}>{ownSel(normOwnership(editData.ownership)||'Individual', e=>setEditData({...editData,ownership:e.target.value}))}</td>
                              : <td key={f} style={S.td}><input value={editData[f]||''} onChange={e=>setEditData({...editData,[f]:e.target.value})} style={{...S.inp,padding:'5px 8px',minWidth:70}}/></td>
                          ))}
                          <td style={S.td}><span style={S.bdg('#E1F5EE','#0F6E56')}>{editData.status}</span></td>
                          <td style={{...S.td,whiteSpace:'nowrap'}}>
                            <button style={S.btn('#185FA5')} onClick={()=>{const u=[...accounts];u[ri]=editData;setAccounts(u);setEditIdx(null)}}>Save</button>
                            <button style={{...S.btn('#F1F5F9','#718096'),marginLeft:6}} onClick={()=>setEditIdx(null)}>Cancel</button>
                          </td>
                        </>):(<>
                          <td style={{...S.td,fontWeight:600}}>{acc.bankName}</td>
                          <td style={S.td}>{acc.loanType}</td>
                          <td style={S.td}>{ownSel(own, e=>{const u=[...accounts];u[ri]={...acc,ownership:e.target.value};setAccounts(u)})}</td>
                          <td style={S.td}>{inr(acc.loanAmount)}</td>
                          <td style={{...S.td,color:acc.outstanding&&acc.outstanding!=='0'?'#854F0B':'#718096',fontWeight:500}}>{inr(acc.outstanding)}</td>
                          <td style={{...S.td,color:oblExcluded?'#A0AEC0':'#534AB7',fontWeight:500}}>
                            {obl>0
                              ? <div>
                                  <span style={oblExcluded?{textDecoration:'line-through'}:undefined}>{inr(obl)}</span>
                                  {oblNote&&<div style={{fontSize:10,color:'#718096',marginTop:1}}>{oblNote}</div>}
                                  {guar&&<div style={{fontSize:10,color:'#B45309',marginTop:1,fontWeight:600}}>{oblExcluded?'Guarantor · not in total':'Guarantor · counted'}</div>}
                                </div>
                              : <span style={{color:'#A0AEC0'}}>—</span>
                            }
                          </td>
                          <td style={{...S.td,color:'#718096'}}>{acc.openDate||'—'}</td>
                          <td style={{...S.td,color:'#718096'}}>{acc.closedDate||'—'}</td>
                          <td style={S.td}>{(()=>{
                            const ds=String(acc.dpds||'0')
                            const isHigh=dpd>90||ds.includes('90+')
                            const hasLate=dpd>0||ds.includes('1-89')||ds.includes('90+')
                            const label=ds.includes('days')||ds.includes('+')?ds:dpd>0?ds+' days':null
                            return hasLate&&label?(
                              <div>
                                <span style={S.bdg(isHigh?'#FEF2F2':'#FFFBEB',isHigh?'#DC2626':'#B45309')}>{label}</span>
                                {acc.lateMonths&&acc.lateMonths.length>0&&(
                                  <div style={{fontSize:9,color:'#A0AEC0',marginTop:3,lineHeight:1.4,maxWidth:150}}>{acc.lateMonths.join(', ')}</div>
                                )}
                              </div>
                            ):<span style={{color:'#A0AEC0',fontSize:12}}>—</span>
                          })()}</td>
                          <td style={{...S.td,color:acc.overdue?'#DC2626':'#718096'}}>{inr(acc.overdue)}</td>
                          <td style={{...S.td,color:acc.settlement?'#DC2626':'#718096'}}>{inr(acc.settlement)}</td>
                          <td style={S.td}>{(()=>{
                            const isActive=acc.status==='Active', isSett=acc.status?.includes('Settled'), isWO=acc.status?.includes('Written-off')
                            const sbg=isActive?'#E1F5EE':isSett?'#FFFBEB':isWO?'#FEF2F2':'#F1F5F9'
                            const sfg=isActive?'#0F6E56':isSett?'#B45309':isWO?'#DC2626':'#718096'
                            return <>
                              <span style={S.bdg(sbg,sfg)}>{acc.status}</span>
                              {acc.ocrExtracted&&<span title="Recovered via OCR from an image-only page — double check against the PDF" style={{...S.bdg('#FEF2F2','#B91C1C'),marginLeft:4}}>🔍 verify</span>}
                            </>
                          })()}</td>
                          <td style={{...S.td,whiteSpace:'nowrap'}}>
                            <button style={{background:'none',border:'1px solid #E2E8F0',borderRadius:6,padding:'4px 8px',cursor:'pointer',fontSize:12,marginRight:4}} onClick={()=>{setEditIdx(ri);setEditData({...acc})}}>✏️</button>
                            <button style={{background:'none',border:'1px solid #FECACA',borderRadius:6,padding:'4px 8px',cursor:'pointer',fontSize:12}} onClick={()=>setAccounts(accounts.filter((_,j)=>j!==ri))}>🗑</button>
                          </td>
                        </>)}
                      </tr>
                    )
                  })}
                  {active.length>0&&(
                    <tr style={{background:'#EFF6FF',borderTop:'2px solid #BEE3F8'}}>
                      <td style={{...S.td,fontWeight:700,color:'#1A202C',fontSize:12}}>TOTAL</td>
                      <td style={S.td}></td><td style={S.td}></td>
                      <td style={{...S.td,fontWeight:700,color:'#185FA5'}}>{totLoan?'₹'+totLoan.toLocaleString('en-IN'):'—'}</td>
                      <td style={{...S.td,fontWeight:700,color:'#854F0B'}}>{totOut?'₹'+totOut.toLocaleString('en-IN'):'—'}</td>
                      <td style={{...S.td,fontWeight:700,color:'#0F6E56'}}>
                        {totObl?'₹'+totObl.toLocaleString('en-IN'):'—'}
                        {guarObl>0&&<div style={{fontSize:10,fontWeight:600,color:'#B45309',marginTop:2}}>
                          {includeGuarantor?'incl.':'excl.'} guarantor ₹{guarObl.toLocaleString('en-IN')}
                        </div>}
                      </td>
                      <td style={S.td}></td><td style={S.td}></td><td style={S.td}></td>
                      <td style={S.td}></td><td style={S.td}></td><td style={S.td}></td><td style={S.td}></td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {!showAll&&accounts.length>active.length&&(
              <div style={{padding:'12px 20px',fontSize:12,color:'#718096',textAlign:'center'}}>
                {accounts.length-active.length} closed accounts hidden · <span style={{color:'#185FA5',cursor:'pointer'}} onClick={()=>setShowAll(true)}>Show all</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}
