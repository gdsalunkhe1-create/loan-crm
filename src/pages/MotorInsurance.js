/* eslint-disable react-hooks/exhaustive-deps */
// MotorInsurance.js — Motor Insurance division of CALL-Q PRO, kept fully separate from loans.
// Roles:
//   admin          → everything (also sees loans)
//   motor_manager  → sub-admin for motor only: upload data, assign, manage motor agents, reports
//   motor_agent    → calls only the motor leads assigned to them
// Data: public.motor_leads + public.motor_calls (RLS: motor admins see the org, agents see their own).
// Policy renewal date = next anniversary of the vehicle's registration date.
// Usage in Dashboard.js: <MotorInsurance role={role} userId={profile.id} orgId={profile.org_id} userName={profile.full_name}/>

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import * as XLSX from 'xlsx'
import { supabase } from '../supabase'
import { exportToExcel } from '../utils/spreadsheet'
import { openTelDialer } from '../utils/clickToCall'
import DateInput from '../components/DateInput'
import { IconPhone, IconEye, IconCar, IconDownload, IconRefresh, IconArrowsShuffle, IconAlarm, IconCalendarDue, IconPhoneOff, IconList, IconSearch, IconX, IconDeviceFloppy, IconFileSpreadsheet, IconCircleCheck, IconClock, IconBrandWhatsapp, IconBell, IconTarget, IconTrophy, IconPlayerSkipForward, IconPlayerStop, IconPlayerPlay, IconMessage, IconExternalLink } from '@tabler/icons-react'
import TimeInput from '../components/TimeInput'
import { istToday, scheduleDueDate, callbackTimeProblem, defaultCallbackSlot, CALLBACK_TIME_MESSAGES } from '../utils/callbackTime'

export const MOTOR_ROLES = ['motor_manager', 'motor_agent']
const MOTOR_ADMIN_ROLES = ['admin', 'motor_manager']

// Same pattern as the loan CRM: Disposition = what happened on this call,
// Lead Stage = where the lead stands. Picking a disposition auto-syncs the stage
// unless the lead is already in a protected (advanced) stage.
const CALL_DISPOSITIONS = ['Ringing', 'Busy', 'Call Cut', 'Switched Off', 'Voice Mail', 'Not Required Hup', 'Not Required Polite', 'Wrong Number/ Invalid Number', 'Already Renewed', 'Sold Vehicle', 'Interested', 'Quote Sent', 'Lead', 'Callback', 'Converted']
const STAGE_OPTIONS = ['New', 'Interested', 'Callback', 'Lead', 'Quote Sent', 'Payment Pending', 'Converted', 'Not Interested', 'Already Renewed', 'Sold Vehicle', 'Ringing', 'Busy', 'Call Cut', 'Switched Off', 'Voice Mail', 'Not Required Hup', 'Not Required Polite', 'Wrong Number/ Invalid Number', 'DND']
const STATUSES = STAGE_OPTIONS
const PROTECTED_STAGES = ['Callback', 'Lead', 'Interested', 'Quote Sent', 'Payment Pending', 'Converted']
const SCHEDULE_DISPOSITIONS = ['Callback', 'Lead', 'Interested', 'Quote Sent']   // show the date/time picker
const REQUIRED_SCHEDULE = ['Callback', 'Lead']                                   // date/time is mandatory
const QUOTE_DISPOSITIONS = ['Interested', 'Quote Sent', 'Lead', 'Converted']
const CLOSED_STAGES = ['Converted', 'Already Renewed', 'Sold Vehicle', 'Wrong Number/ Invalid Number', 'Not Interested', 'DND', 'Not Required Polite', 'Not Required Hup']
const inList = arr => '(' + arr.map(x => '"' + x + '"').join(',') + ')'
// Keep any legacy/unknown saved status selectable, so a <select> never silently falls back to the first option
const stageOptionsFor = cur => (cur && !STAGE_OPTIONS.includes(cur) ? [cur, ...STAGE_OPTIONS] : STAGE_OPTIONS)
const STATUS_STYLE = {
  'New': { bg: '#E6F1FB', color: '#0C447C' },
  'Interested': { bg: '#FAEEDA', color: '#633806' },
  'Callback': { bg: '#F1EFE8', color: '#444441' },
  'Lead': { bg: '#FEF3C7', color: '#92400E' },
  'Quote Sent': { bg: '#EDE9FE', color: '#5B21B6' },
  'Payment Pending': { bg: '#FFEDD5', color: '#9A3412' },
  'Converted': { bg: '#D1FAE5', color: '#065F46' },
  'Already Renewed': { bg: '#CFFAFE', color: '#155E75' },
  'Not Interested': { bg: '#FCEBEB', color: '#791F1F' },
  'DND': { bg: '#FCEBEB', color: '#791F1F' },
  'Wrong Number/ Invalid Number': { bg: '#FCEBEB', color: '#991B1B' },
  'Sold Vehicle': { bg: '#FEF3C7', color: '#78350F' },
}
const styleOf = st => STATUS_STYLE[st] || { bg: '#F3F4F6', color: '#4B5563' }
const LBL = { display: 'block', fontSize: 11, fontWeight: 600, color: '#6B7280', marginBottom: 5, textTransform: 'uppercase', letterSpacing: '0.04em' }
const FIELD = { width: '100%', padding: '9px 10px', border: '1.5px solid #E2E8F0', borderRadius: 8, fontSize: 13, background: 'white', color: '#111827', outline: 'none', boxSizing: 'border-box' }
const BAR = { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '12px 16px', borderRadius: 12, background: 'white', border: '1px solid #e5e7eb', boxShadow: '0 1px 4px rgba(0,0,0,0.06)', marginBottom: 12 }
// Action buttons — same look as the loan CRM (tabler line icons, no emoji)
const BTN_CALL = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, background: '#16a34a', color: 'white', border: '1px solid #15803d', borderRadius: 8, padding: '7px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer', boxShadow: '0 1px 2px rgba(22,163,74,0.25)', whiteSpace: 'nowrap' }
const BTN_ICON = (color, bg, border) => ({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 34, height: 34, background: bg, color, border: `1px solid ${border}`, borderRadius: 8, cursor: 'pointer', padding: 0 })
const BTN_VIEW = BTN_ICON('#185FA5', '#EFF6FF', '#BFDBFE')
const BTN_WA = BTN_ICON('#15803d', '#F0FDF4', '#BBF7D0')
const TH = { padding: '10px 12px', fontSize: 11, whiteSpace: 'nowrap' }
const TD = { padding: '10px 12px', verticalAlign: 'middle' }
const CLAMP1 = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
const CLAMP2 = { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }
function useIsMobile() {
  const [m, setM] = useState(typeof window !== 'undefined' && window.innerWidth < 768)
  useEffect(() => { const h = () => setM(window.innerWidth < 768); window.addEventListener('resize', h); return () => window.removeEventListener('resize', h) }, [])
  return m
}

// ── Field mapping for uploads ──────────────────────────────────────────────
const FIELDS = [
  { key: 'reg_no', label: 'Reg No', aliases: ['regno', 'registrationno', 'registrationnumber', 'regnumber', 'vehicleno', 'vehiclenumber', 'vehicleregno', 'rcno'] },
  { key: 'reg_date', label: 'Reg Date', aliases: ['regdate', 'registrationdate', 'dateofregistration', 'regdt', 'saledate', 'purchasedate'] },
  { key: 'owner_name', label: 'Owner Name', aliases: ['ownername', 'owner', 'customername', 'custname', 'name', 'fullname'] },
  { key: 'mobile', label: 'Mobile', aliases: ['mobile', 'mobileno', 'mobilenumber', 'phone', 'phoneno', 'contact', 'contactno', 'mob', 'cell'] },
  { key: 'address', label: 'Address', aliases: ['currentaddress', 'address', 'presentaddress', 'owneraddress'] },
  { key: 'engine_no', label: 'Engine No', aliases: ['enginenumber', 'engineno', 'engine'] },
  { key: 'chassis_no', label: 'Chassis No', aliases: ['chasisno', 'chassisno', 'chasisnumber', 'chassisnumber', 'chassis', 'chasis'] },
  { key: 'make', label: 'Make', aliases: ['vehiclemake', 'make', 'manufacturer', 'maker', 'brand'] },
  { key: 'model', label: 'Model', aliases: ['vehiclemodel', 'model'] },
  { key: 'variant', label: 'Variant', aliases: ['variant', 'vehiclevariant'] },
  { key: 'renewal_date', label: 'Policy Expiry', aliases: ['policyexpiry', 'policyexpirydate', 'expirydate', 'expiry', 'renewaldate', 'policyenddate', 'policytodate', 'insuranceexpiry', 'insuranceupto', 'insurancevalidupto'] },
  { key: 'sale_amount', label: 'Sale Amount', aliases: ['saleamount', 'saleamt', 'exshowroom', 'invoiceamount', 'price', 'amount'] },
  { key: 'fuel_type', label: 'Fuel Type', aliases: ['fueltype', 'fuel'] },
  { key: 'seats', label: 'Seats', aliases: ['seats', 'seatingcapacity', 'seat', 'noofseats'] },
]
const COMBINED = '__make_model_variant__'
const normH = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

function autoMap(headers) {
  const map = {}
  const used = new Set()
  // A single "VEHICLE MAKE, VEHICLE MODEL, VARIANT" column → split on commas
  const combined = headers.find(h => { const n = normH(h); return n.includes('make') && n.includes('model') })
  if (combined) { map.make = COMBINED; used.add(combined) }
  for (const f of FIELDS) {
    if (map[f.key]) continue
    const h = headers.find(x => !used.has(x) && f.aliases.includes(normH(x)))
    if (h) { map[f.key] = h; used.add(h) }
  }
  for (const f of FIELDS) {
    if (map[f.key]) continue
    const h = headers.find(x => !used.has(x) && f.aliases.some(a => a.length >= 4 && normH(x).includes(a)))
    if (h) { map[f.key] = h; used.add(h) }
  }
  if (combined) map.__combined = combined
  return map
}

// ── Value helpers ──────────────────────────────────────────────────────────
const pad = n => String(n).padStart(2, '0')
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 }

export function parseDateCell(v) {
  if (v === null || v === undefined || v === '') return null
  if (v instanceof Date && !isNaN(v)) return ymd(v)
  if (typeof v === 'number' || /^\d{5}(\.\d+)?$/.test(String(v).trim())) {
    const c = XLSX.SSF.parse_date_code(Number(v))
    return c ? `${c.y}-${pad(c.m)}-${pad(c.d)}` : null
  }
  const s = String(v).trim()
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/)
  if (m) return valid(+m[1], +m[2], +m[3])
  m = s.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})/)
  if (m) return valid(fixYear(+m[3]), +m[2], +m[1]) // Indian sheets: DD-MM-YYYY
  m = s.match(/^(\d{1,2})[-/. ]([A-Za-z]{3,4})[A-Za-z]*[-/., ]+(\d{2,4})/)
  if (m && MONTHS[m[2].toLowerCase()]) return valid(fixYear(+m[3]), MONTHS[m[2].toLowerCase()], +m[1])
  return null
}
function fixYear(y) { return y < 100 ? (y <= 50 ? 2000 + y : 1900 + y) : y }
function valid(y, mo, d) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1950 || y > 2100) return null
  const dt = new Date(y, mo - 1, d)
  return dt.getMonth() === mo - 1 ? `${y}-${pad(mo)}-${pad(d)}` : null
}
export function normMobile(v) {
  let d = String(v || '').replace(/\D/g, '')
  if (d.length > 10 && (d.startsWith('91') || d.startsWith('0'))) d = d.slice(-10)
  return /^[6-9]\d{9}$/.test(d) ? d : null
}
const toNum = v => { const n = parseFloat(String(v ?? '').replace(/[^0-9.]/g, '')); return isNaN(n) ? null : n }
const toInt = v => { const n = parseInt(String(v ?? '').replace(/[^0-9]/g, ''), 10); return isNaN(n) ? null : n }
const clean = v => { const s = String(v ?? '').trim(); return s === '' ? null : s }

// Next registration anniversary on or after today (policy renewal due date)
export function nextRenewal(regDate, today = new Date()) {
  if (!regDate) return null
  const [, m, d] = regDate.split('-').map(Number)
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  const mk = y => { const x = new Date(y, m - 1, d); if (x.getMonth() !== m - 1) x.setDate(0); return x } // 29-Feb → 28-Feb
  let r = mk(t0.getFullYear())
  if (r < t0) r = mk(t0.getFullYear() + 1)
  return r
}
// Effective renewal date: the actual policy expiry if an agent entered it, otherwise the
// estimate from the registration anniversary.
export function effRenewal(lead) {
  if (lead?.renewal_date) { const [y, m, d] = lead.renewal_date.split('-').map(Number); return new Date(y, m - 1, d) }
  return nextRenewal(lead?.reg_date)
}
const isRenewalActual = lead => !!lead?.renewal_date
const daysUntil = (date, today = new Date()) => {
  if (!date) return null
  const t0 = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  return Math.round((date - t0) / 86400000)
}
const fmtD = d => d ? d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'
const fmtYmd = s => { if (!s) return '—'; const [y, m, d] = s.split('-').map(Number); return fmtD(new Date(y, m - 1, d)) }
const fmtDT = s => s ? new Date(s).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'
const fmtINR = n => (n || n === 0) ? '₹' + Number(n).toLocaleString('en-IN') : '—'
const mmdd = d => (d.getMonth() + 1) * 100 + d.getDate()
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d }
const endOfToday = () => { const d = new Date(); d.setHours(23, 59, 59, 999); return d }
const startOfMonth = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1) }
const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out }

// Short, readable vehicle names for display ("MAHINDRA MAHINDRA LIMITED" → "Mahindra",
// "XUV3XO AX5 DS MT Code-AATN0024E01-004" → "XUV3XO AX5 DS MT"). Stored data is unchanged.
const MAKE_NOISE = /\b(LIMITED|LTD|PVT|PRIVATE|INDIA|MOTORS?|CORPORATION|CORP|COMPANY|CO|AUTOMOTIVE|AUTO|INDUSTRIES|TECHNOLOGIES)\b\.?/gi
export function shortMake(make) {
  if (!make) return ''
  let w = String(make).replace(MAKE_NOISE, ' ').replace(/[&.,]/g, ' ').split(/\s+/).filter(Boolean)
  w = w.filter((x, i) => i === 0 || x.toUpperCase() !== w[i - 1].toUpperCase())   // "MAHINDRA MAHINDRA" → "MAHINDRA"
  const out = w.slice(0, 2).join(' ') || String(make)
  return out.length <= 3 ? out.toUpperCase() : out.toLowerCase().replace(/\b\w/g, c => c.toUpperCase())
}
export function shortModel(model) {
  return model ? String(model).replace(/\s*code[-:\s]\S*/gi, '').replace(/\s{2,}/g, ' ').trim() : ''
}
const vehicleLabel = l => [shortMake(l.make), shortModel(l.model)].filter(Boolean).join(' ')

// Registration date + vehicle age ("3 yrs 2 mths old")
function vehicleAge(regDate, today = new Date()) {
  if (!regDate) return ''
  const [y, m, d] = regDate.split('-').map(Number)
  let months = (today.getFullYear() - y) * 12 + (today.getMonth() + 1 - m) - (today.getDate() < d ? 1 : 0)
  if (months < 0) return ''
  const yrs = Math.floor(months / 12), mo = months % 12
  if (!yrs) return `${mo} mth${mo === 1 ? '' : 's'} old`
  return `${yrs} yr${yrs === 1 ? '' : 's'}${mo ? ` ${mo} mth${mo === 1 ? '' : 's'}` : ''} old`
}
function RenewalBadge({ lead }) {
  const r = effRenewal(lead)
  if (!r) return <span style={{ color: '#94A3B8' }}>—</span>
  const n = daysUntil(r), actual = isRenewalActual(lead)
  const bg = n < 0 ? '#FEE2E2' : n <= 7 ? '#FEE2E2' : n <= 30 ? '#FEF3C7' : '#F1F5F9'
  const fg = n < 0 ? '#991B1B' : n <= 7 ? '#B91C1C' : n <= 30 ? '#92400E' : '#475569'
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', lineHeight: 1.25, whiteSpace: 'nowrap' }}>
      <span style={{ fontWeight: 600 }}>{fmtD(r)}</span>
      <span style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
        <span style={{ fontSize: 11, background: bg, color: fg, borderRadius: 6, padding: '0 6px', width: 'fit-content' }}>{n < 0 ? `Expired ${-n}d ago` : n === 0 ? 'Today' : `in ${n} days`}</span>
        <span title={actual ? 'Actual policy expiry entered by agent' : 'Estimated from registration date'} style={{ fontSize: 10, color: actual ? '#15803d' : '#94A3B8', fontWeight: 600 }}>{actual ? 'Policy' : 'Est.'}</span>
      </span>
    </span>
  )
}
function StatusPill({ s }) {
  const st = styleOf(s || 'New')
  return <span style={{ fontSize: 11.5, fontWeight: 700, color: st.color, background: st.bg, borderRadius: 20, padding: '3px 10px', whiteSpace: 'nowrap' }}>{s || 'New'}</span>
}
// Inline stage dropdown (same as the loan leads list)
function StageSelect({ lead, onSaved, toast }) {
  const [val, setVal] = useState(lead.status || 'New')
  useEffect(() => { setVal(lead.status || 'New') }, [lead.status])
  const st = styleOf(val)
  const change = async e => {
    const v = e.target.value, prev = val
    setVal(v)
    const { error } = await supabase.from('motor_leads').update({ status: v }).eq('id', lead.id)
    if (error) { setVal(prev); toast('Stage update failed: ' + error.message, 'error'); return }
    toast('Stage → ' + v); onSaved && onSaved()
  }
  return (
    <select value={val} onChange={change} onClick={e => e.stopPropagation()}
      style={{ background: st.bg, color: st.color, border: 'none', padding: '4px 8px', borderRadius: 20, fontSize: 11.5, fontWeight: 700, cursor: 'pointer', outline: 'none', maxWidth: 150, width: '100%' }}>
      {stageOptionsFor(val).map(o => <option key={o} value={o} style={{ background: 'white', color: '#111827' }}>{o}</option>)}
    </select>
  )
}
function Toast({ toast }) {
  if (!toast) return null
  return <div className={'toast ' + (toast.type === 'error' ? 'toast-error' : 'toast-success')} style={{ position: 'fixed', bottom: 24, right: 24, zIndex: 2000 }}>{toast.msg}</div>
}
function Stat({ label, value, color = '#185FA5', onClick }) {
  return (
    <div className="stat-card" onClick={onClick} style={{ cursor: onClick ? 'pointer' : 'default', padding: '14px 16px' }}>
      <div style={{ fontSize: 12, color: '#64748B', fontWeight: 600 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color, marginTop: 4 }}>{value ?? '…'}</div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
export default function MotorInsurance({ role, userId, orgId, userName }) {
  const isManager = MOTOR_ADMIN_ROLES.includes(role)
  const [tab, setTab] = useState(isManager ? 'overview' : 'my')
  const [agents, setAgents] = useState([])
  const [toastState, setToastState] = useState(null)
  const toastTimer = useRef(null)
  const toast = useCallback((msg, type = 'success') => {
    setToastState({ msg, type }); clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToastState(null), 3500)
  }, [])
  const [presetFilter, setPresetFilter] = useState(null)

  const fetchAgents = useCallback(async () => {
    const { data, error } = await supabase.from('profiles').select('id,full_name,email,mobile,role,status')
      .in('role', ['motor_agent', 'motor_manager']).order('full_name')
    if (error) { toast('Could not load team: ' + error.message, 'error'); return }
    setAgents(data || [])
  }, [toast])
  useEffect(() => { if (isManager) fetchAgents() }, [isManager])

  const [templates, reloadTemplates] = useMotorTemplates()
  const [refreshKey, setRefreshKey] = useState(0)          // bumps after each saved call (targets, alerts)
  const [callRequest, setCallRequest] = useState(null)     // { lead, ts } — open Log Call from an alert
  const requestCall = lead => { if (!isManager && tab !== 'my') setTab('my'); setCallRequest({ lead, ts: Date.now() }) }
  const onCallSaved = () => setRefreshKey(k => k + 1)
  const motorAgents = useMemo(() => agents.filter(a => a.role === 'motor_agent'), [agents])
  const activeAgents = useMemo(() => motorAgents.filter(a => a.status !== 'inactive'), [motorAgents])

  const tabs = isManager
    ? [['overview', 'Overview'], ['leads', 'All Leads'], ['upload', 'Upload Data'], ['team', 'Team'], ['templates', 'WhatsApp Templates']]
    : [['my', 'My Leads'], ['mycalls', 'My Calls']]

  return (
    <div>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <div>
          <h1><IconCar size={22} stroke={1.8} color="#185FA5" /> Motor Insurance</h1>
          <p>{isManager ? 'Upload vehicle data, assign to callers and track renewals' : `Renewal calling — ${userName || ''}`}</p>
        </div>
        {!isManager && <CallbackCenter userId={userId} onCall={requestCall} toast={toast} refreshKey={refreshKey} />}
      </div>
      <div className="page-body">
        <div className="tabs">
          {tabs.map(([k, l]) => <div key={k} className={'tab' + (tab === k ? ' active' : '')} onClick={() => { setPresetFilter(null); setTab(k) }}>{l}</div>)}
        </div>
        {tab === 'overview' && <><TeamLeaderboard agents={motorAgents} toast={toast} /><Overview agents={motorAgents} goLeads={f => { setPresetFilter(f); setTab('leads') }} toast={toast} /></>}
        {tab === 'leads' && <LeadsTable key={JSON.stringify(presetFilter)} isManager userId={userId} userName={userName} templates={templates} agents={motorAgents} activeAgents={activeAgents} preset={presetFilter} toast={toast} onCallSaved={onCallSaved} />}
        {tab === 'templates' && <TemplateEditor toast={toast} onSaved={reloadTemplates} />}
        {tab === 'upload' && <Upload activeAgents={activeAgents} orgId={orgId} toast={toast} onDone={() => setTab('leads')} />}
        {tab === 'team' && <Team role={role} orgId={orgId} agents={agents} refresh={fetchAgents} toast={toast} />}
        {tab === 'my' && <>
          <TargetCard userId={userId} refreshKey={refreshKey} toast={toast} />
          <LeadsTable isManager={false} userId={userId} userName={userName} templates={templates} agents={[]} activeAgents={[]} preset={{ view: 'followups' }} toast={toast} onCallSaved={onCallSaved} callRequest={callRequest} />
        </>}
        {tab === 'mycalls' && <MyCalls userId={userId} toast={toast} />}
      </div>
      <Toast toast={toastState} />
    </div>
  )
}

// ═══ Call report download (date range) ══════════════════════════════════════
function CallReport({ agentId, toast }) {
  const [from, setFrom] = useState(istToday())
  const [to, setTo] = useState(istToday())
  const [busy, setBusy] = useState(false)
  const download = async () => {
    if (!from || !to || from > to) { toast('Pick a valid date range', 'error'); return }
    setBusy(true)
    try {
      const fromISO = scheduleDueDate(from, '00:00'), toISO = new Date(new Date(scheduleDueDate(to, '23:59')).getTime() + 59999).toISOString()
      let all = [], off = 0
      while (true) {
        let q = supabase.from('motor_calls').select('created_at,disposition,notes,follow_up_at,agent:agent_id(full_name),lead:motor_lead_id(owner_name,mobile,reg_no,make,model,status,insurer,quoted_premium,final_premium,policy_no)')
          .gte('created_at', fromISO).lte('created_at', toISO).order('created_at').range(off, off + 999)
        if (agentId) q = q.eq('agent_id', agentId)
        const { data, error } = await q
        if (error) throw error
        all = all.concat(data || [])
        if (!data || data.length < 1000) break
        off += 1000
      }
      const head = ['Call Time', 'Agent', 'Owner Name', 'Mobile', 'Reg No', 'Vehicle', 'Disposition', 'Notes', 'Follow-up', 'Current Stage', 'Insurer', 'Quoted Premium', 'Final Premium', 'Policy No']
      exportToExcel(`motor_calls_${from}_to_${to}`, [head, ...all.map(c => [fmtDT(c.created_at), c.agent?.full_name, c.lead?.owner_name, c.lead?.mobile, c.lead?.reg_no, [c.lead?.make, c.lead?.model].filter(Boolean).join(' '), c.disposition, c.notes, c.follow_up_at ? fmtDT(c.follow_up_at) : '', c.lead?.status, c.lead?.insurer, c.lead?.quoted_premium, c.lead?.final_premium, c.lead?.policy_no])], 'Calls')
      toast(`Downloaded ${all.length} calls`)
    } catch (e) { toast('Download failed: ' + e.message, 'error') }
    setBusy(false)
  }
  const dateStyle = { padding: '8px 10px', border: '1.5px solid #E2E8F0', borderRadius: 8, fontSize: 13, outline: 'none', boxSizing: 'border-box', color: '#111827', width: 150 }
  return (
    <div style={BAR}>
      <b style={{ fontSize: 13.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}><IconFileSpreadsheet size={17} stroke={1.8} color="#16a34a" />Call Report</b>
      <span style={{ fontSize: 12, color: '#64748B' }}>From</span><DateInput value={from} onChange={e => setFrom(e.target.value)} style={dateStyle} />
      <span style={{ fontSize: 12, color: '#64748B' }}>To</span><DateInput value={to} onChange={e => setTo(e.target.value)} style={dateStyle} />
      <button className="btn btn-outline btn-sm" disabled={busy} onClick={download}>{busy ? 'Preparing…' : <><IconDownload size={15} stroke={1.8} style={{ verticalAlign: '-3px', marginRight: 4 }} />Download Excel</>}</button>
    </div>
  )
}

// ═══ Overview ══════════════════════════════════════════════════════════════
function Overview({ agents, goLeads, toast }) {
  const [s, setS] = useState({})
  const [rows, setRows] = useState(null)

  const load = useCallback(async () => {
    const cnt = q => q.then(r => { if (r.error) throw r.error; return r.count || 0 })
    const base = () => supabase.from('motor_leads').select('id', { count: 'exact', head: true })
    const t = startOfToday(), mStart = startOfMonth()
    const T = mmdd(t), E = mmdd(new Date(t.getTime() + 30 * 86400000))
    const due30 = E >= T ? base().gte('renewal_mmdd', T).lte('renewal_mmdd', E) : base().or(`renewal_mmdd.gte.${T},renewal_mmdd.lte.${E}`)
    try {
      const [total, unassigned, fresh, due, converted, callsToday] = await Promise.all([
        cnt(base()), cnt(base().is('assigned_to', null)), cnt(base().eq('status', 'New')),
        cnt(due30.not('status', 'in', inList(CLOSED_STAGES))),
        cnt(base().eq('status', 'Converted').gte('updated_at', mStart.toISOString())),
        cnt(supabase.from('motor_calls').select('id', { count: 'exact', head: true }).gte('created_at', t.toISOString())),
      ])
      setS({ total, unassigned, fresh, due, converted, callsToday })
      // Per-agent: this month's calls (paged) + assigned counts
      let calls = [], from = 0
      while (true) {
        const { data, error } = await supabase.from('motor_calls').select('agent_id,disposition,created_at')
          .gte('created_at', mStart.toISOString()).order('created_at').range(from, from + 999)
        if (error) throw error
        calls = calls.concat(data || [])
        if (!data || data.length < 1000) break
        from += 1000
      }
      const assigned = await Promise.all(agents.map(a => cnt(base().eq('assigned_to', a.id))))
      const tISO = t.toISOString()
      setRows(agents.map((a, i) => {
        const mine = calls.filter(c => c.agent_id === a.id)
        return {
          ...a, assigned: assigned[i],
          today: mine.filter(c => c.created_at >= tISO).length,
          month: mine.length,
          hot: mine.filter(c => ['Interested', 'Quote Sent', 'Lead'].includes(c.disposition)).length,
          converted: mine.filter(c => c.disposition === 'Converted').length,
        }
      }).sort((x, y) => y.today - x.today))
    } catch (e) { toast('Overview error: ' + e.message, 'error') }
  }, [agents])
  useEffect(() => { load() }, [load])

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(160px,1fr))', gap: 12, marginBottom: 18 }}>
        <Stat label="Total Vehicles" value={s.total} onClick={() => goLeads({})} />
        <Stat label="Unassigned" value={s.unassigned} color="#DC2626" onClick={() => goLeads({ agent: 'none' })} />
        <Stat label="Not Called Yet" value={s.fresh} color="#D97706" onClick={() => goLeads({ status: 'New' })} />
        <Stat label="Renewal in 30 Days" value={s.due} color="#7C3AED" onClick={() => goLeads({ window: '30' })} />
        <Stat label="Converted (Month)" value={s.converted} color="#16A34A" onClick={() => goLeads({ status: 'Converted' })} />
        <Stat label="Calls Today" value={s.callsToday} color="#0891B2" />
      </div>
      <CallReport toast={toast} />
      <div className="card">
        <div className="card-header"><h3>Team Performance — This Month</h3><button className="btn btn-ghost btn-sm" onClick={load}><IconRefresh size={15} stroke={1.8} style={{ verticalAlign: '-3px', marginRight: 4 }} />Refresh</button></div>
        <div className="table-container" style={{ border: 'none' }}>
          <table>
            <thead><tr><th>Agent</th><th>Assigned</th><th>Calls Today</th><th>Calls (Month)</th><th>Interested / Quote</th><th>Converted</th></tr></thead>
            <tbody>
              {rows === null && <tr><td colSpan={6}>Loading…</td></tr>}
              {rows && rows.length === 0 && <tr><td colSpan={6} style={{ color: '#64748B' }}>No motor agents yet — add them in the Team tab.</td></tr>}
              {rows && rows.map(r => (
                <tr key={r.id} style={{ opacity: r.status === 'inactive' ? 0.5 : 1 }}>
                  <td style={{ fontWeight: 600 }}>{r.full_name}</td><td>{r.assigned}</td><td>{r.today}</td><td>{r.month}</td><td>{r.hot}</td>
                  <td style={{ color: '#16A34A', fontWeight: 700 }}>{r.converted}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

// ═══ Leads table (manager: all leads + bulk actions; agent: own leads) ═══════
const PAGE_SIZES = [50, 100, 200]
function LeadsTable({ isManager, userId, userName, templates = DEFAULT_MOTOR_WA, agents, activeAgents, preset, toast, onCallSaved, callRequest }) {
  const [view, setView] = useState(preset?.view || 'all') // agent presets: followups | due | new | all
  const [status, setStatus] = useState(preset?.status || '')
  const [agent, setAgent] = useState(preset?.agent || '')
  const [win, setWin] = useState(preset?.window || '')
  const [search, setSearch] = useState('')
  const [batch, setBatch] = useState('')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState(50)
  const [rows, setRows] = useState([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState(new Set())
  const [openLead, setOpenLead] = useState(null)
  const [logLead, setLogLead] = useState(null)
  const [showDistribute, setShowDistribute] = useState(false)
  const reqId = useRef(0)

  // Agent preset tabs map onto the same filters
  const effective = useMemo(() => {
    if (isManager) return { status, agent, win, search, batch, followups: false }
    if (view === 'followups') return { status: '', win: '', search, followups: true }
    if (view === 'due') return { status: '', win: '30', search, followups: false, openOnly: true }
    if (view === 'new') return { status: 'New', win: '', search, followups: false }
    return { status, win, search, followups: false }
  }, [isManager, view, status, agent, win, search, batch])

  const applyFilters = useCallback((q) => {
    const f = effective
    if (f.status) q = q.eq('status', f.status)
    if (f.openOnly) q = q.not('status', 'in', inList(CLOSED_STAGES))
    if (isManager && f.agent === 'none') q = q.is('assigned_to', null)
    else if (isManager && f.agent) q = q.eq('assigned_to', f.agent)
    if (!isManager) q = q.eq('assigned_to', userId)
    if (f.batch) q = q.eq('batch_name', f.batch)
    if (f.followups) q = q.not('follow_up_at', 'is', null).lte('follow_up_at', endOfToday().toISOString())
    const s = (f.search || '').trim()
    if (s) {
      const digits = s.replace(/\D/g, '')
      if (/^\d{4,}$/.test(s.replace(/\s/g, ''))) q = q.ilike('mobile', `%${digits}%`)
      else if (/\d/.test(s) && /[a-z]/i.test(s)) q = q.ilike('reg_no_norm', `%${s.toUpperCase().replace(/[^A-Z0-9]/g, '')}%`)
      else q = q.ilike('owner_name', `%${s}%`)
    }
    if (f.win) {
      const t = startOfToday(), T = mmdd(t), E = mmdd(new Date(t.getTime() + Number(f.win) * 86400000))
      q = E >= T ? q.gte('renewal_mmdd', T).lte('renewal_mmdd', E) : q.or(`renewal_mmdd.gte.${T},renewal_mmdd.lte.${E}`)
    }
    return q
  }, [effective, isManager, userId])

  // Renewal-window and follow-up views are sorted client-side (renewal order wraps across year end)
  const clientSorted = !!(effective.win || effective.followups)

  const fetchAllMatching = useCallback(async (cap = 20000) => {
    let all = [], from = 0
    while (all.length < cap) {
      const { data, error } = await applyFilters(supabase.from('motor_leads').select('*')).order('id').range(from, from + 999)
      if (error) throw error
      all = all.concat(data || [])
      if (!data || data.length < 1000) break
      from += 1000
    }
    return all
  }, [applyFilters])

  const load = useCallback(async () => {
    const my = ++reqId.current
    setLoading(true)
    try {
      if (clientSorted) {
        const all = await fetchAllMatching(10000)
        if (effective.followups) all.sort((a, b) => (a.follow_up_at || '').localeCompare(b.follow_up_at || ''))
        else all.sort((a, b) => (daysUntil(effRenewal(a)) ?? 9999) - (daysUntil(effRenewal(b)) ?? 9999))
        if (my !== reqId.current) return
        setTotal(all.length); setRows(all.slice(page * pageSize, (page + 1) * pageSize))
      } else {
        const { data, count, error } = await applyFilters(supabase.from('motor_leads').select('*', { count: 'exact' }))
          .order('created_at', { ascending: false }).order('id').range(page * pageSize, (page + 1) * pageSize - 1)
        if (error) throw error
        if (my !== reqId.current) return
        setTotal(count || 0); setRows(data || [])
      }
    } catch (e) { toast('Load error: ' + e.message, 'error') }
    if (my === reqId.current) setLoading(false)
  }, [applyFilters, clientSorted, fetchAllMatching, page, pageSize, effective.followups])

  useEffect(() => { load() }, [load])
  useEffect(() => { setPage(0); setSelected(new Set()) }, [view, status, agent, win, search, batch, pageSize])
  useEffect(() => { // refresh when the tab regains focus (agent gets newly assigned leads)
    const h = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', h)
    return () => document.removeEventListener('visibilitychange', h)
  }, [load])

  // Batch names for the filter (manager only)
  const [batches, setBatches] = useState([])
  useEffect(() => {
    if (!isManager) return
    supabase.from('motor_leads').select('batch_name').not('batch_name', 'is', null).order('created_at', { ascending: false }).limit(2000)
      .then(({ data }) => setBatches([...new Set((data || []).map(r => r.batch_name))]))
  }, [isManager])

  // Restore an unsaved call-log draft (the browser may kill the tab during the phone call)
  useEffect(() => {
    if (isManager) return
    try {
      const d = JSON.parse(localStorage.getItem(draftKey(userId)) || 'null')
      if (d?.leadId) supabase.from('motor_leads').select('*').eq('id', d.leadId).single().then(({ data }) => {
        if (data) { setLogLead(data); toast('Restored your unsaved call log') }
      })
    } catch (_) { }
  }, [])

  const toggle = id => setSelected(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n })
  const allOnPage = rows.length > 0 && rows.every(r => selected.has(r.id))
  const togglePage = () => setSelected(p => { const n = new Set(p); rows.forEach(r => allOnPage ? n.delete(r.id) : n.add(r.id)); return n })

  const bulkAssign = async (agentId) => {
    const ids = [...selected]; if (!ids.length) return
    for (const c of chunk(ids, 200)) {
      const { error } = await supabase.from('motor_leads').update({ assigned_to: agentId || null }).in('id', c)
      if (error) { toast('Assign failed: ' + error.message, 'error'); return }
    }
    toast(`${ids.length} lead(s) ${agentId ? 'assigned' : 'unassigned'}`); setSelected(new Set()); load()
  }
  const bulkDelete = async () => {
    const ids = [...selected]; if (!ids.length) return
    if (!window.confirm(`Permanently delete ${ids.length} motor lead(s) and their call history? This cannot be undone.`)) return
    for (const c of chunk(ids, 200)) {
      const { error } = await supabase.from('motor_leads').delete().in('id', c)
      if (error) { toast('Delete failed: ' + error.message, 'error'); return }
    }
    toast(`${ids.length} lead(s) deleted`); setSelected(new Set()); load()
  }
  const exportXlsx = async () => {
    try {
      toast('Preparing Excel…')
      const all = await fetchAllMatching()
      const head = ['Owner Name', 'Mobile', 'Reg No', 'Reg Date', 'Renewal Due', 'Renewal Source', 'Days to Renewal', 'Make', 'Model', 'Variant', 'Fuel', 'Seats', 'Sale Amount', 'Address', 'Engine No', 'Chassis No', 'Stage', 'Last Disposition', 'Last Called', 'Follow-up', 'Insurer', 'Quoted Premium', 'Final Premium', 'Policy No', 'Assigned To', 'Upload', 'Notes']
      const body = all.map(r => {
        const rn = effRenewal(r)
        return [r.owner_name, r.mobile, r.reg_no, r.reg_date ? fmtYmd(r.reg_date) : '', rn ? fmtD(rn) : '', r.renewal_date ? 'Policy expiry' : (rn ? 'Estimated (reg date)' : ''), rn ? daysUntil(rn) : '', r.make, r.model, r.variant, r.fuel_type, r.seats, r.sale_amount, r.address, r.engine_no, r.chassis_no, r.status, r.last_disposition, r.last_called_at ? fmtDT(r.last_called_at) : '', r.follow_up_at ? fmtDT(r.follow_up_at) : '', r.insurer, r.quoted_premium, r.final_premium, r.policy_no, r.assigned_to_name, r.batch_name, r.notes]
      })
      exportToExcel((isManager ? 'motor_leads_' : 'my_motor_leads_') + ymd(new Date()), [head, ...body], 'Motor Leads')
      toast(`Downloaded ${all.length} leads`)
    } catch (e) { toast('Export error: ' + e.message, 'error') }
  }
  // ── Next-lead dialer: after each saved call, offer the next lead on this page ──
  const [dialerOn, setDialerOn] = useState(() => { try { return localStorage.getItem('motor_dialer_on') === '1' } catch (_) { return false } })
  const [queue, setQueue] = useState([])
  const [showNext, setShowNext] = useState(false)
  useEffect(() => { try { localStorage.setItem('motor_dialer_on', dialerOn ? '1' : '0') } catch (_) { } }, [dialerOn])
  // nextQueue: when calling from the dialer bar, the rest of the queue carries over unchanged
  const call = (lead, nextQueue) => {
    openTelDialer(lead.mobile)
    setLogLead(lead)
    setShowNext(false)
    if (dialerOn) {
      if (nextQueue) setQueue(nextQueue)
      else { const i = rows.findIndex(r => r.id === lead.id); setQueue(i >= 0 ? rows.slice(i + 1).filter(r => r.mobile) : queue.filter(r => r.id !== lead.id)) }
    }
  }
  const callFresh = async (lead, nextQueue) => {
    const { data } = await supabase.from('motor_leads').select('*').eq('id', lead.id).maybeSingle()
    call(data || lead, nextQueue)
  }
  const startDialer = () => {
    const q = rows.filter(r => r.mobile)
    if (!q.length) { toast('No leads with a mobile number on this page', 'error'); return }
    setDialerOn(true); setQueue(q); setShowNext(true)
  }
  const stopDialer = () => { setDialerOn(false); setShowNext(false); setQueue([]) }
  const afterSave = () => {
    setLogLead(null); load(); onCallSaved && onCallSaved()
    if (dialerOn) { if (queue.length) setShowNext(true); else { setShowNext(false); toast(page + 1 < Math.ceil(total / pageSize) ? 'End of this page — open the next page and tap Start Calling' : 'All leads in this list are done') } }
  }
  // Open Log Call when a callback alert's "Call now" is tapped
  useEffect(() => { if (callRequest?.lead) callFresh(callRequest.lead) }, [callRequest?.ts])

  const pages = Math.max(1, Math.ceil(total / pageSize))

  // Agent tab counts (follow-ups due today/overdue, renewals ≤30 days, not called)
  const [counts, setCounts] = useState({})
  useEffect(() => {
    if (isManager) return
    const base = () => supabase.from('motor_leads').select('id', { count: 'exact', head: true }).eq('assigned_to', userId)
    const t = startOfToday(), T = mmdd(t), E = mmdd(new Date(t.getTime() + 30 * 86400000))
    const due = base().not('status', 'in', inList(CLOSED_STAGES))
    Promise.all([
      base().not('follow_up_at', 'is', null).lte('follow_up_at', endOfToday().toISOString()),
      E >= T ? due.gte('renewal_mmdd', T).lte('renewal_mmdd', E) : due.or(`renewal_mmdd.gte.${T},renewal_mmdd.lte.${E}`),
      base().eq('status', 'New'),
      base(),
    ]).then(r => setCounts({ followups: r[0].count, due: r[1].count, new: r[2].count, all: r[3].count }))
  }, [isManager, userId, rows])

  const isMobile = useIsMobile()
  const now = new Date()
  const fieldStyle = { ...FIELD, width: 'auto', padding: '8px 10px' }

  return (
    <div>
      {!isManager && (
        <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
          {[['followups', 'Follow-ups Due', IconAlarm], ['due', 'Renewal ≤ 30 days', IconCalendarDue], ['new', 'Not Called', IconPhoneOff], ['all', 'All My Leads', IconList]].map(([k, l, Ic]) => (
            <button key={k} onClick={() => setView(k)}
              style={{ padding: '8px 14px', borderRadius: 20, fontSize: 13, fontWeight: 600, cursor: 'pointer', border: view === k ? '1.5px solid #185FA5' : '1.5px solid #E2E8F0', background: view === k ? '#185FA5' : 'white', color: view === k ? 'white' : '#334155', display: 'flex', alignItems: 'center', gap: 6 }}>
              <Ic size={15} stroke={1.8} />{l}
              {counts[k] != null && <span style={{ background: view === k ? 'rgba(255,255,255,0.25)' : (k === 'followups' && counts[k] > 0 ? '#FEE2E2' : '#F1F5F9'), color: view === k ? 'white' : (k === 'followups' && counts[k] > 0 ? '#B91C1C' : '#475569'), borderRadius: 10, padding: '0 7px', fontSize: 11.5 }}>{counts[k]}</span>}
            </button>
          ))}
        </div>
      )}
      <div style={BAR}>
        <div style={{ position: 'relative', flex: '1 1 200px', maxWidth: 280 }}>
          <IconSearch size={15} stroke={1.8} color="#94A3B8" style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)' }} />
          <input style={{ ...fieldStyle, width: '100%', paddingLeft: 32 }} placeholder="Search name / mobile / reg no" value={search} onChange={e => setSearch(e.target.value)} />
        </div>
        {(isManager || view === 'all') && (
          <select style={fieldStyle} value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All Stages</option>{STATUSES.map(s => <option key={s}>{s}</option>)}
          </select>
        )}
        {(isManager || view === 'all') && (
          <select style={fieldStyle} value={win} onChange={e => setWin(e.target.value)}>
            <option value="">Any Renewal Date</option>
            {['7', '15', '30', '45', '60', '90'].map(d => <option key={d} value={d}>Renewal in {d} days</option>)}
          </select>
        )}
        {isManager && (
          <>
            <select style={fieldStyle} value={agent} onChange={e => setAgent(e.target.value)}>
              <option value="">All Agents</option><option value="none">— Unassigned —</option>
              {agents.map(a => <option key={a.id} value={a.id}>{a.full_name}{a.status === 'inactive' ? ' (inactive)' : ''}</option>)}
            </select>
            <select style={fieldStyle} value={batch} onChange={e => setBatch(e.target.value)}>
              <option value="">All Uploads</option>{batches.map(b => <option key={b}>{b}</option>)}
            </select>
          </>
        )}
        <button onClick={load} title="Refresh" style={BTN_ICON('#475569', 'white', '#E2E8F0')}><IconRefresh size={16} stroke={1.8} /></button>
        <button className="btn btn-outline btn-sm" onClick={exportXlsx} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><IconDownload size={15} stroke={1.8} />Download Excel</button>
        {dialerOn
          ? <button type="button" onClick={stopDialer} style={{ ...BTN_CALL, background: '#0f172a', border: '1px solid #0f172a', padding: '6px 12px' }}><IconPlayerStop size={15} stroke={1.9} />Stop Auto-Next</button>
          : <button type="button" onClick={startDialer} title="Call leads one after another — after each saved call the next lead pops up" style={{ ...BTN_CALL, padding: '6px 12px' }}><IconPlayerPlay size={15} stroke={1.9} />Start Calling</button>}
        {isManager && <button className="btn btn-primary btn-sm" onClick={() => setShowDistribute(true)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><IconArrowsShuffle size={15} stroke={1.8} />Distribute Unassigned</button>}
        <span style={{ marginLeft: 'auto', fontSize: 13, color: '#64748B' }}>{loading ? 'Loading…' : `${total.toLocaleString('en-IN')} leads`}</span>
      </div>

      {isManager && selected.size > 0 && (
        <div className="info-box info-box-blue" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <b>{selected.size} selected</b>
          <select className="form-input" style={{ maxWidth: 220 }} defaultValue="" onChange={e => { if (e.target.value !== '') bulkAssign(e.target.value === 'none' ? null : e.target.value); e.target.value = '' }}>
            <option value="" disabled>Assign to…</option><option value="none">— Unassign —</option>
            {activeAgents.map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}
          </select>
          <button className="btn btn-danger btn-sm" onClick={bulkDelete}>Delete</button>
          <button className="btn btn-ghost btn-sm" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}

      {!loading && rows.length === 0 && (
        <div style={{ textAlign: 'center', color: '#64748B', padding: 40, background: 'white', borderRadius: 12, border: '1px solid #e5e7eb' }}>
          {view === 'followups' && !isManager ? 'No follow-ups due right now.' : 'No leads here.'}
        </div>
      )}

      {isMobile ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map(r => {
            const overdue = r.follow_up_at && new Date(r.follow_up_at) < now
            return (
              <div key={r.id} style={{ background: 'white', border: '1px solid #e5e7eb', borderRadius: 12, padding: 12, boxShadow: '0 1px 3px rgba(0,0,0,0.05)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}>
                  <div style={{ minWidth: 0, display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                    {isManager && <input type="checkbox" style={{ marginTop: 4 }} checked={selected.has(r.id)} onChange={() => toggle(r.id)} />}
                    <div style={{ minWidth: 0 }} onClick={() => setOpenLead(r)}>
                      <div style={{ fontWeight: 700, fontSize: 14.5, color: '#0f172a' }}>{r.owner_name || '—'}</div>
                      <div style={{ fontSize: 12.5, color: '#475569' }}>{r.mobile} · {r.reg_no || 'No reg no'}</div>
                      <div style={{ fontSize: 12, color: '#64748B' }}>{vehicleLabel(r)}{r.fuel_type ? ' · ' + r.fuel_type : ''}</div>
                      {r.reg_date && <div style={{ fontSize: 12, color: '#64748B' }}>Reg: {fmtYmd(r.reg_date)} · {vehicleAge(r.reg_date)}</div>}
                    </div>
                  </div>
                  {r.mobile && <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}><WhatsAppMenu lead={r} templates={templates} agentName={userName} size={40} /><button onClick={() => call(r)} title="Call" style={{ ...BTN_CALL, width: 40, height: 40, padding: 0 }}><IconPhone size={19} stroke={1.8} /></button></div>}
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginTop: 10, flexWrap: 'wrap' }}>
                  <StageSelect lead={r} toast={toast} />
                  <RenewalBadge lead={r} />
                </div>
                {(r.follow_up_at || isManager) && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 8, fontSize: 12 }}>
                    <span style={{ color: overdue ? '#DC2626' : '#475569', fontWeight: overdue ? 700 : 500 }}>{r.follow_up_at ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}><IconClock size={13} stroke={1.8} />{fmtDT(r.follow_up_at)}</span> : ''}</span>
                    {isManager && <span style={{ color: r.assigned_to_name ? '#475569' : '#DC2626' }}>{r.assigned_to_name || 'Unassigned'}</span>}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      ) : rows.length > 0 && (
        <div className="table-container" style={{ overflowX: 'auto' }}>
          {/* Compact 6-column layout (7 with the manager's checkbox) so the whole row fits a laptop screen:
              related fields are stacked in one cell instead of spread over separate columns. */}
          <table style={{ width: '100%', tableLayout: 'auto' }}>
            <thead><tr>
              {isManager && <th style={{ ...TH, width: 34 }}><input type="checkbox" checked={allOnPage} onChange={togglePage} /></th>}
              <th style={TH}>Customer</th>
              <th style={TH}>Vehicle</th>
              <th style={TH}>Renewal</th>
              <th style={TH}>Stage{isManager ? ' / Agent' : ''}</th>
              <th style={TH}>Last call / Follow-up</th>
              <th style={{ ...TH, textAlign: 'right' }}>Actions</th>
            </tr></thead>
            <tbody>
              {rows.map(r => {
                const overdue = r.follow_up_at && new Date(r.follow_up_at) < now
                return (
                  <tr key={r.id}>
                    {isManager && <td style={TD}><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>}
                    <td style={{ ...TD, cursor: 'pointer', minWidth: 150 }} onClick={() => setOpenLead(r)}>
                      <div style={{ fontWeight: 600, color: '#0f172a', ...CLAMP2 }}>{r.owner_name || '—'}</div>
                      <div style={{ fontSize: 12.5, color: '#475569', marginTop: 2 }}>{r.mobile || '—'}</div>
                      {isManager && r.batch_name && <div style={{ fontSize: 11, color: '#94A3B8', ...CLAMP1 }}>{r.batch_name}</div>}
                    </td>
                    <td style={{ ...TD, minWidth: 170, maxWidth: 260 }} title={[r.make, r.model, r.variant].filter(Boolean).join(' · ')}>
                      <div style={{ fontWeight: 600, color: '#0f172a', ...CLAMP2 }}>{vehicleLabel(r) || '—'}</div>
                      <div style={{ fontSize: 12, color: '#475569', marginTop: 2, whiteSpace: 'nowrap' }}><b style={{ fontWeight: 600 }}>{r.reg_no || 'No reg no'}</b>{r.fuel_type ? ' · ' + r.fuel_type : ''}</div>
                    </td>
                    <td style={{ ...TD, whiteSpace: 'nowrap' }}>
                      <RenewalBadge lead={r} />
                      {r.reg_date && <div style={{ fontSize: 11, color: '#94A3B8', marginTop: 2 }}>Reg {fmtYmd(r.reg_date)} · {vehicleAge(r.reg_date).replace(' old', '')}</div>}
                    </td>
                    <td style={TD}>
                      <StageSelect lead={r} toast={toast} />
                      {isManager && <div style={{ fontSize: 11.5, marginTop: 4, color: r.assigned_to_name ? '#475569' : '#DC2626', ...CLAMP1 }}>{r.assigned_to_name || 'Unassigned'}</div>}
                    </td>
                    <td style={{ ...TD, fontSize: 12.5, color: '#475569', minWidth: 120 }}>
                      <div>{r.last_disposition || <span style={{ color: '#94A3B8' }}>Not called</span>}</div>
                      {r.last_called_at && <div style={{ fontSize: 11, color: '#94A3B8' }}>{fmtDT(r.last_called_at)}</div>}
                      {r.follow_up_at && <div style={{ fontSize: 11.5, marginTop: 3, color: overdue ? '#DC2626' : '#B45309', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 3, whiteSpace: 'nowrap' }}><IconClock size={12} stroke={2} />{fmtDT(r.follow_up_at)}</div>}
                    </td>
                    <td style={{ ...TD, whiteSpace: 'nowrap', textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                        {r.mobile && <button onClick={() => call(r)} title="Call and log the outcome" style={{ ...BTN_CALL, padding: '7px 12px' }}><IconPhone size={15} stroke={1.9} />Call</button>}
                        <WhatsAppMenu lead={r} templates={templates} agentName={userName} />
                        <button onClick={() => setOpenLead(r)} title="View details" style={BTN_VIEW}><IconEye size={17} stroke={1.8} /></button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', marginTop: 10, fontSize: 13, flexWrap: 'wrap' }}>
        <select style={{ ...fieldStyle, padding: '6px 8px' }} value={pageSize} onChange={e => setPageSize(Number(e.target.value))}>{PAGE_SIZES.map(n => <option key={n} value={n}>{n}/page</option>)}</select>
        <button className="btn btn-ghost btn-sm" disabled={page === 0} onClick={() => setPage(p => p - 1)}>‹ Prev</button>
        <span>Page {page + 1} of {pages}</span>
        <button className="btn btn-ghost btn-sm" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next ›</button>
      </div>

      {openLead && <LeadDrawer lead={openLead} isManager={isManager} activeAgents={activeAgents} toast={toast} onClose={() => setOpenLead(null)} onChanged={() => { setOpenLead(null); load() }} onCall={l => { setOpenLead(null); call(l) }} />}
      {logLead && <LogCallModal lead={logLead} userId={userId} toast={toast} onClose={() => { setLogLead(null); if (dialerOn && queue.length) setShowNext(true) }} onSaved={afterSave} />}
      {dialerOn && showNext && !logLead && queue.length > 0 && (
        <NextLeadBar lead={queue[0]} remaining={queue.length} onCall={() => callFresh(queue[0], queue.slice(1))} onSkip={() => setQueue(q => { const n = q.slice(1); if (!n.length) setShowNext(false); return n })} onStop={stopDialer} />
      )}
      {showDistribute && <DistributeModal activeAgents={activeAgents} toast={toast} onClose={() => setShowDistribute(false)} onDone={() => { setShowDistribute(false); load() }} />}
    </div>
  )
}

// ═══ Lead detail drawer ════════════════════════════════════════════════════
function LeadDrawer({ lead, isManager, activeAgents, toast, onClose, onChanged, onCall }) {
  const [calls, setCalls] = useState(null)
  const [edit, setEdit] = useState({ renewal_date: lead.renewal_date || '', status: lead.status, assigned_to: lead.assigned_to || '', insurer: lead.insurer || '', quoted_premium: lead.quoted_premium ?? '', final_premium: lead.final_premium ?? '', policy_no: lead.policy_no || '' })
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    supabase.from('motor_calls').select('*, agent:agent_id(full_name)').eq('motor_lead_id', lead.id).order('created_at', { ascending: false })
      .then(({ data, error }) => { if (error) toast(error.message, 'error'); setCalls(data || []) })
  }, [lead.id])
  const save = async () => {
    setSaving(true)
    const patch = { renewal_date: edit.renewal_date || null, status: edit.status, insurer: clean(edit.insurer), quoted_premium: toNum(edit.quoted_premium), final_premium: toNum(edit.final_premium), policy_no: clean(edit.policy_no) }
    if (isManager) patch.assigned_to = edit.assigned_to || null
    const { error } = await supabase.from('motor_leads').update(patch).eq('id', lead.id)
    setSaving(false)
    if (error) { toast('Save failed: ' + error.message, 'error'); return }
    toast('Lead updated'); onChanged()
  }
  const renewal = effRenewal(lead)
  const info = [
    ['Reg No', lead.reg_no], ['Reg Date', fmtYmd(lead.reg_date)], ['Renewal Due', renewal ? `${fmtD(renewal)} (${daysUntil(renewal) < 0 ? 'expired ' + -daysUntil(renewal) + ' days ago' : daysUntil(renewal) + ' days'}) · ${isRenewalActual(lead) ? 'policy expiry' : 'estimated'}` : '—'],
    ['Mobile', lead.mobile], ['Make / Model', [lead.make, lead.model].filter(Boolean).join(' ')], ['Variant', lead.variant],
    ['Fuel', lead.fuel_type], ['Seats', lead.seats], ['Sale Amount', fmtINR(lead.sale_amount)],
    ['Engine No', lead.engine_no], ['Chassis No', lead.chassis_no], ['Upload', lead.batch_name],
  ]
  return (
    <>
      <div className="panel-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.4)', zIndex: 1000 }} onClick={onClose} />
      <div className="side-panel" style={{ position: 'fixed', top: 0, right: 0, bottom: 0, width: 'min(520px,100%)', background: 'white', zIndex: 1001, overflowY: 'auto', boxShadow: '-8px 0 30px rgba(0,0,0,0.15)' }}>
        <div className="side-panel-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '16px 20px', borderBottom: '1px solid #E2E8F0' }}>
          <div><div style={{ fontSize: 17, fontWeight: 700 }}>{lead.owner_name || 'Unnamed owner'}</div><StatusPill s={lead.status} /></div>
          <div><div style={{ display: 'flex', gap: 6 }}>{lead.mobile && <button onClick={() => onCall(lead)} style={BTN_CALL}><IconPhone size={15} stroke={1.9} />Call</button>}<button onClick={onClose} title="Close" style={BTN_ICON('#475569', 'white', '#E2E8F0')}><IconX size={16} stroke={1.8} /></button></div></div>
        </div>
        <div style={{ padding: '16px 20px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 16px' }}>
            {info.map(([k, v]) => <div key={k}><div className="form-label" style={{ marginBottom: 2 }}>{k}</div><div style={{ fontSize: 13.5 }}>{v || '—'}</div></div>)}
            <div style={{ gridColumn: '1/-1' }}><div className="form-label" style={{ marginBottom: 2 }}>Address</div><div style={{ fontSize: 13.5 }}>{lead.address || '—'}</div></div>
          </div>
          <div className="divider" style={{ margin: '16px 0', borderTop: '1px solid #E2E8F0' }} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div><label className="form-label">Status</label><select className="form-input" value={edit.status} onChange={e => setEdit({ ...edit, status: e.target.value })}>{stageOptionsFor(edit.status).map(s => <option key={s}>{s}</option>)}</select></div>
            {isManager && <div><label className="form-label">Assigned To</label><select className="form-input" value={edit.assigned_to} onChange={e => setEdit({ ...edit, assigned_to: e.target.value })}><option value="">— Unassigned —</option>{activeAgents.map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}{lead.assigned_to && !activeAgents.some(a => a.id === lead.assigned_to) && <option value={lead.assigned_to}>{lead.assigned_to_name}</option>}</select></div>}
            <div style={{ gridColumn: '1/-1' }}>
              <label className="form-label">Policy Expiry / Renewal Date</label>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <DateInput value={edit.renewal_date} onChange={e => setEdit({ ...edit, renewal_date: e.target.value })} style={{ padding: '8px 10px', border: '1.5px solid #E2E8F0', borderRadius: 8, fontSize: 13, width: 170 }} />
                {edit.renewal_date && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEdit({ ...edit, renewal_date: '' })}>Clear</button>}
              </div>
              <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 3 }}>{lead.reg_date ? `Estimate from reg date: ${fmtD(nextRenewal(lead.reg_date))}. ` : ''}Leave empty to use the estimate.</div>
            </div>
            <div><label className="form-label">Insurer</label><input className="form-input" value={edit.insurer} onChange={e => setEdit({ ...edit, insurer: e.target.value })} /></div>
            <div><label className="form-label">Quoted Premium ₹</label><input className="form-input" inputMode="numeric" value={edit.quoted_premium} onChange={e => setEdit({ ...edit, quoted_premium: e.target.value })} /></div>
            <div><label className="form-label">Final Premium ₹</label><input className="form-input" inputMode="numeric" value={edit.final_premium} onChange={e => setEdit({ ...edit, final_premium: e.target.value })} /></div>
            <div><label className="form-label">Policy No</label><input className="form-input" value={edit.policy_no} onChange={e => setEdit({ ...edit, policy_no: e.target.value })} /></div>
          </div>
          <button className="btn btn-primary" style={{ marginTop: 12 }} disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save Changes'}</button>
          <div style={{ marginTop: 18 }}>
            <div className="form-label">Notes</div>
            <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', color: '#334155' }}>{lead.notes || '—'}</div>
          </div>
          <div style={{ marginTop: 18 }}>
            <div className="form-label">Call History</div>
            {calls === null && <div style={{ fontSize: 13 }}>Loading…</div>}
            {calls && calls.length === 0 && <div style={{ fontSize: 13, color: '#64748B' }}>No calls logged yet.</div>}
            {calls && calls.map(c => (
              <div key={c.id} style={{ padding: '8px 0', borderBottom: '1px solid #F1F5F9', fontSize: 13 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}><b>{c.disposition}</b><span style={{ color: '#64748B' }}>{fmtDT(c.created_at)} · {c.agent?.full_name || ''}</span></div>
                {c.notes && <div style={{ color: '#475569', marginTop: 2 }}>{c.notes}</div>}
                {c.follow_up_at && <div style={{ color: '#D97706', fontSize: 12 }}>Follow-up: {fmtDT(c.follow_up_at)}</div>}
              </div>
            ))}
          </div>
        </div>
      </div>
    </>
  )
}

// ═══ Log call modal ═══════════════════════════════════════════════════════
const draftKey = uid => `motor_calllog_draft_${uid}`
// "2026-12-20T10:30:00Z" → IST { date:'YYYY-MM-DD', time:'HH:MM' } for the date/time pickers
function isoToIstParts(iso) {
  if (!iso) return null
  const d = new Date(new Date(iso).getTime() + 330 * 60000)
  return { date: d.toISOString().slice(0, 10), time: d.toISOString().slice(11, 16) }
}

function LogCallModal({ lead, userId, toast, onClose, onSaved }) {
  const isMobile = useIsMobile()
  const restored = (() => { try { const d = JSON.parse(localStorage.getItem(draftKey(userId)) || 'null'); return d?.leadId === lead.id ? d.form : null } catch (_) { return null } })()
  const existing = lead.follow_up_at && new Date(lead.follow_up_at) > new Date() ? isoToIstParts(lead.follow_up_at) : null
  const slot = defaultCallbackSlot()
  const [form, setForm] = useState(restored || {
    disposition: '', stage: lead.status || 'New', notes: '', renewal_date: lead.renewal_date || '',
    cbDate: existing?.date || slot.date, cbTime: existing?.time || slot.time,
    insurer: lead.insurer || '', quoted_premium: lead.quoted_premium ?? '', final_premium: lead.final_premium ?? '', policy_no: lead.policy_no || '',
  })
  const [saving, setSaving] = useState(false)
  const [history, setHistory] = useState([])
  const set = patch => setForm(f => ({ ...f, ...patch }))
  useEffect(() => { try { localStorage.setItem(draftKey(userId), JSON.stringify({ leadId: lead.id, form })) } catch (_) { } }, [form])
  useEffect(() => {
    supabase.from('motor_calls').select('disposition,notes,created_at').eq('motor_lead_id', lead.id).order('created_at', { ascending: false }).limit(20)
      .then(({ data }) => setHistory(data || []))
  }, [lead.id])
  const close = () => { try { localStorage.removeItem(draftKey(userId)) } catch (_) { } onClose() }

  const onDisposition = val => {
    const patch = { disposition: val }
    // Auto-sync Lead Stage to the disposition, unless the lead is already in a protected stage
    // (a routine "Busy" must not knock an Interested / Quote Sent lead back down).
    if (STAGE_OPTIONS.includes(val) && !(PROTECTED_STAGES.includes(lead.status) && !PROTECTED_STAGES.includes(val))) patch.stage = val
    set(patch)
  }
  const showSchedule = SCHEDULE_DISPOSITIONS.includes(form.disposition) || ['Callback', 'Lead'].includes(form.stage)
  const scheduleRequired = REQUIRED_SCHEDULE.includes(form.disposition) || ['Callback', 'Lead'].includes(form.stage)
  const problem = showSchedule && (scheduleRequired || form.cbDate || form.cbTime) ? callbackTimeProblem(form.cbDate, form.cbTime) : null
  const showQuote = QUOTE_DISPOSITIONS.includes(form.disposition) || ['Quote Sent', 'Payment Pending', 'Converted'].includes(form.stage)
  const showPolicy = form.disposition === 'Converted' || form.stage === 'Converted'

  const save = async () => {
    if (!form.disposition) { toast('Select a disposition', 'error'); return }
    if (problem) { toast(CALLBACK_TIME_MESSAGES[problem], 'error'); return }
    setSaving(true)
    const followISO = showSchedule && form.cbDate && form.cbTime ? scheduleDueDate(form.cbDate, form.cbTime) : null
    const now = new Date()
    const { error: e1 } = await supabase.from('motor_calls').insert([{ motor_lead_id: lead.id, agent_id: userId, disposition: form.disposition, notes: clean(form.notes), follow_up_at: followISO }])
    if (e1) { setSaving(false); toast('Could not log call: ' + e1.message, 'error'); return }
    const patch = {
      renewal_date: form.renewal_date || null, status: form.stage || lead.status, last_disposition: form.disposition, last_called_at: now.toISOString(), follow_up_at: followISO,
      insurer: clean(form.insurer), quoted_premium: toNum(form.quoted_premium), final_premium: toNum(form.final_premium), policy_no: clean(form.policy_no),
    }
    if (clean(form.notes)) {
      const stamp = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
      patch.notes = (lead.notes ? lead.notes + '\n' : '') + `[${stamp} (${form.disposition})]: ${form.notes.trim()}`
    }
    const { error: e2 } = await supabase.from('motor_leads').update(patch).eq('id', lead.id)
    setSaving(false)
    if (e2) { toast('Call logged, but lead update failed: ' + e2.message, 'error'); return }
    try { localStorage.removeItem(draftKey(userId)) } catch (_) { }
    toast('Call logged for ' + (lead.owner_name || lead.mobile)); onSaved()
  }

  const focus = e => { e.target.style.borderColor = '#185FA5' }, blur = e => { e.target.style.borderColor = '#E2E8F0' }
  return (
    <>
      <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 1100 }} onClick={close} />
      <div style={{ position: 'fixed', top: isMobile ? 'auto' : '50%', bottom: isMobile ? 0 : 'auto', left: isMobile ? 0 : '50%', transform: isMobile ? 'none' : 'translate(-50%,-50%)', background: 'white', borderRadius: isMobile ? '16px 16px 0 0' : 16, boxShadow: '0 24px 60px rgba(0,0,0,0.2)', zIndex: 1101, width: isMobile ? '100%' : '90%', maxWidth: 480, maxHeight: isMobile ? '92vh' : '90vh', overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        <div style={{ background: 'linear-gradient(135deg,#166534,#16a34a)', padding: '14px 18px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0, color: 'white' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'rgba(255,255,255,0.18)', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}><IconPhone size={18} stroke={1.8} /></div>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700, fontSize: 15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Log Call — {lead.owner_name || 'Customer'}</div>
            <div style={{ fontSize: 12, opacity: 0.85 }}>{lead.mobile}{lead.reg_no ? ' · ' + lead.reg_no : ''}</div>
            <div style={{ fontSize: 11.5, opacity: 0.75, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{vehicleLabel(lead)}{effRenewal(lead) ? ' · Renewal ' + fmtD(effRenewal(lead)) + (isRenewalActual(lead) ? '' : ' (est.)') : ''}</div>
          </div>
          </div>
          <button onClick={close} style={{ background: 'rgba(255,255,255,0.18)', border: 'none', color: 'white', width: 30, height: 30, borderRadius: '50%', cursor: 'pointer', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><IconX size={15} stroke={2} /></button>
        </div>
        <div style={{ padding: '16px 18px', overflowY: 'auto', flex: 1 }}>
          <div style={{ marginBottom: 12 }}>
            <label style={LBL}>Disposition *</label>
            <select value={form.disposition} onChange={e => onDisposition(e.target.value)} style={FIELD} onFocus={focus} onBlur={blur}>
              <option value="">— Select Disposition —</option>
              {CALL_DISPOSITIONS.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>
          {history.length > 0 ? (
            <div style={{ marginBottom: 14 }}>
              <div style={LBL}>Previous Outcomes</div>
              <div style={{ maxHeight: 100, overflowY: 'auto', border: '1px solid #e5e7eb', borderRadius: 8, padding: '6px 10px' }}>
                {history.map((o, i) => (
                  <div key={i} style={{ fontSize: 12, color: '#374151', padding: '4px 0', borderBottom: i < history.length - 1 ? '1px solid #f3f4f6' : 'none' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}><span style={{ fontWeight: 600 }}>{o.disposition}</span><span style={{ color: '#9ca3af' }}>{fmtDT(o.created_at)}</span></div>
                    {o.notes && <div style={{ color: '#6B7280' }}>{o.notes}</div>}
                  </div>
                ))}
              </div>
            </div>
          ) : <div style={{ fontSize: 12, color: '#9ca3af', marginBottom: 14, fontStyle: 'italic' }}>No previous call outcomes for this lead</div>}
          <div style={{ marginBottom: 12 }}>
            <label style={LBL}>Lead Stage</label>
            <select value={form.stage} onChange={e => set({ stage: e.target.value })} style={FIELD} onFocus={focus} onBlur={blur}>
              {stageOptionsFor(form.stage).map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          {showSchedule && (
            <div style={{ background: '#EFF6FF', border: '1px solid #93C5FD', borderRadius: 8, padding: 12, marginBottom: 12 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: '#1e40af', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{form.disposition === 'Callback' ? 'Schedule Callback' : 'Schedule Follow-up'}{scheduleRequired ? '' : ' (optional)'}</div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <div>
                  <label style={{ ...LBL, textTransform: 'none' }}>Date{scheduleRequired ? ' *' : ''}</label>
                  <DateInput min={istToday()} value={form.cbDate} onChange={e => set({ cbDate: e.target.value })}
                    style={{ width: '100%', padding: '8px 10px', border: '1.5px solid #93C5FD', borderRadius: 6, fontSize: 13, outline: 'none', boxSizing: 'border-box', color: '#111827' }} />
                  {problem === 'date' && <div style={{ color: '#DC2626', fontSize: 12, marginTop: 4 }}>{CALLBACK_TIME_MESSAGES.date}</div>}
                </div>
                <div>
                  <label style={{ ...LBL, textTransform: 'none' }}>Time{scheduleRequired ? ' *' : ''}</label>
                  <TimeInput value={form.cbTime} onChange={e => set({ cbTime: e.target.value })}
                    error={problem === 'time' || problem === 'past' ? CALLBACK_TIME_MESSAGES[problem] : null}
                    style={{ width: '100%', padding: '8px 10px', border: '1.5px solid #93C5FD', borderRadius: 6, fontSize: 13, outline: 'none', boxSizing: 'border-box', color: '#111827' }} />
                </div>
              </div>
            </div>
          )}
          {showQuote && (
            <div style={{ background: '#F5F3FF', border: '1px solid #C4B5FD', borderRadius: 8, padding: 12, marginBottom: 12, display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div><label style={{ ...LBL, textTransform: 'none' }}>Insurer</label><input style={FIELD} value={form.insurer} onChange={e => set({ insurer: e.target.value })} placeholder="e.g. ICICI Lombard" /></div>
              <div><label style={{ ...LBL, textTransform: 'none' }}>Quoted Premium ₹</label><input style={FIELD} inputMode="numeric" value={form.quoted_premium} onChange={e => set({ quoted_premium: e.target.value })} /></div>
              {showPolicy && <>
                <div><label style={{ ...LBL, textTransform: 'none' }}>Final Premium ₹</label><input style={FIELD} inputMode="numeric" value={form.final_premium} onChange={e => set({ final_premium: e.target.value })} /></div>
                <div><label style={{ ...LBL, textTransform: 'none' }}>Policy No</label><input style={FIELD} value={form.policy_no} onChange={e => set({ policy_no: e.target.value })} /></div>
              </>}
            </div>
          )}
          <div style={{ marginBottom: 12, background: '#F8FAFC', border: '1px solid #E2E8F0', borderRadius: 8, padding: 12 }}>
            <label style={LBL}>Policy Expiry / Renewal Date</label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <DateInput value={form.renewal_date} onChange={e => set({ renewal_date: e.target.value })}
                style={{ padding: '8px 10px', border: '1.5px solid #E2E8F0', borderRadius: 6, fontSize: 13, outline: 'none', boxSizing: 'border-box', color: '#111827', width: 160 }} />
              {form.renewal_date && <button type="button" onClick={() => set({ renewal_date: '' })} style={{ background: 'none', border: 'none', color: '#64748B', fontSize: 12, cursor: 'pointer', textDecoration: 'underline' }}>Clear</button>}
            </div>
            <div style={{ fontSize: 11.5, color: '#64748B', marginTop: 4 }}>
              {lead.reg_date ? <>Estimated from reg date: <b>{fmtD(nextRenewal(lead.reg_date))}</b>. </> : null}Ask the customer for the actual expiry date on their current policy.
            </div>
          </div>
          <div style={{ marginBottom: 16 }}>
            <label style={LBL}>Notes</label>
            <textarea value={form.notes} onChange={e => set({ notes: e.target.value })} rows={3} placeholder="Add call notes here…"
              style={{ ...FIELD, resize: 'vertical', fontFamily: 'inherit' }} onFocus={focus} onBlur={blur} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={save} disabled={saving || !!problem}
              style={{ flex: 1, padding: 12, background: saving ? '#93C5FD' : problem ? '#CBD5E0' : '#185FA5', color: 'white', border: 'none', borderRadius: 8, fontSize: 14, fontWeight: 600, cursor: saving || problem ? 'not-allowed' : 'pointer' }}>
              {saving ? 'Saving…' : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><IconDeviceFloppy size={16} stroke={1.8} />Save Call Log</span>}
            </button>
            <button onClick={close} style={{ padding: '12px 16px', background: 'transparent', border: '1.5px solid #E2E8F0', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', color: '#6B7280' }}>Cancel</button>
          </div>
        </div>
      </div>
    </>
  )
}

// ═══ Distribute unassigned leads equally ════════════════════════════════════
function DistributeModal({ activeAgents, toast, onClose, onDone }) {
  const [picked, setPicked] = useState(new Set(activeAgents.map(a => a.id)))
  const [perAgent, setPerAgent] = useState(100)
  const [order, setOrder] = useState('renewal')
  const [busy, setBusy] = useState(false)
  const run = async () => {
    const ids = activeAgents.filter(a => picked.has(a.id)).map(a => a.id)
    if (!ids.length) { toast('Pick at least one agent', 'error'); return }
    setBusy(true)
    try {
      const need = ids.length * Number(perAgent)
      let pool = [], from = 0
      while (pool.length < (order === 'renewal' ? 50000 : need)) {
        const { data, error } = await supabase.from('motor_leads').select('id,reg_date,renewal_date').is('assigned_to', null).eq('status', 'New')
          .order('created_at', { ascending: order === 'oldest' }).order('id').range(from, from + 999)
        if (error) throw error
        pool = pool.concat(data || [])
        if (!data || data.length < 1000) break
        from += 1000
      }
      if (order === 'renewal') pool.sort((a, b) => (daysUntil(effRenewal(a)) ?? 9999) - (daysUntil(effRenewal(b)) ?? 9999))
      pool = pool.slice(0, need)
      if (!pool.length) { toast('No unassigned "New" leads left'); setBusy(false); return }
      const byAgent = Object.fromEntries(ids.map(i => [i, []]))
      pool.forEach((r, i) => byAgent[ids[i % ids.length]].push(r.id))
      for (const [aid, leadIds] of Object.entries(byAgent)) {
        for (const c of chunk(leadIds, 200)) {
          const { error } = await supabase.from('motor_leads').update({ assigned_to: aid }).in('id', c)
          if (error) throw error
        }
      }
      toast(`Distributed ${pool.length} leads across ${ids.length} agent(s)`); onDone()
    } catch (e) { toast('Distribute failed: ' + e.message, 'error') }
    setBusy(false)
  }
  return (
    <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
      <div className="modal" style={{ background: 'white', borderRadius: 14, width: 'min(460px,100%)', padding: 18 }}>
        <h3 style={{ marginTop: 0 }}>Distribute Unassigned Leads</h3>
        <label className="form-label">Agents</label>
        <div style={{ maxHeight: 180, overflowY: 'auto', border: '1px solid #E2E8F0', borderRadius: 8, padding: 8, marginBottom: 10 }}>
          {activeAgents.length === 0 && <div style={{ fontSize: 13, color: '#64748B' }}>No active motor agents.</div>}
          {activeAgents.map(a => <label key={a.id} style={{ display: 'flex', gap: 8, fontSize: 13.5, padding: '3px 0' }}><input type="checkbox" checked={picked.has(a.id)} onChange={() => setPicked(p => { const n = new Set(p); n.has(a.id) ? n.delete(a.id) : n.add(a.id); return n })} />{a.full_name}</label>)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
          <div><label className="form-label">Leads per agent</label><input type="number" min={1} className="form-input" value={perAgent} onChange={e => setPerAgent(e.target.value)} /></div>
          <div><label className="form-label">Priority</label><select className="form-input" value={order} onChange={e => setOrder(e.target.value)}><option value="renewal">Nearest renewal first</option><option value="newest">Newest upload first</option><option value="oldest">Oldest upload first</option></select></div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
          <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={busy} onClick={run}>{busy ? 'Assigning…' : 'Distribute'}</button>
        </div>
      </div>
    </div>
  )
}

// ═══ Upload ═══════════════════════════════════════════════════════════════
function readSheet(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Could not read file'))
    reader.onload = ev => {
      try {
        const isText = /\.(csv|txt)$/i.test(file.name)
        const wb = isText ? XLSX.read(String(ev.target.result).replace(/^﻿/, ''), { type: 'string', cellDates: true, raw: false })
          : XLSX.read(new Uint8Array(ev.target.result), { type: 'array', cellDates: true })
        const ws = wb.Sheets[wb.SheetNames[0]]
        const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '', raw: true })
        // Header row: first row (of the top 10) that maps a reg no / mobile / owner
        let hi = aoa.slice(0, 10).findIndex(r => { const m = autoMap(r.map(h => String(h).trim())); return (m.reg_no && (m.mobile || m.owner_name)) || (m.mobile && m.owner_name) })
        if (hi < 0) hi = 0
        const headers = (aoa[hi] || []).map((h, i) => String(h).trim() || `Column ${i + 1}`)
        const rows = aoa.slice(hi + 1).map(r => { const o = {}; headers.forEach((h, i) => { o[h] = r[i] ?? '' }); return o })
          .filter(o => Object.values(o).some(v => String(v).trim() !== ''))
        resolve({ headers, rows })
      } catch (e) { reject(e) }
    }
    if (/\.(csv|txt)$/i.test(file.name)) reader.readAsText(file, 'UTF-8'); else reader.readAsArrayBuffer(file)
  })
}

function buildRow(raw, map) {
  const g = k => (map[k] && map[k] !== COMBINED ? raw[map[k]] : '')
  let make = clean(g('make')), model = clean(g('model')), variant = clean(g('variant'))
  if (map.make === COMBINED && map.__combined) {
    const parts = String(raw[map.__combined] || '').split(',').map(s => s.trim()).filter(Boolean)
    make = make || parts[0] || null; model = model || parts[1] || null; variant = variant || parts.slice(2).join(', ') || null
  }
  return {
    reg_no: clean(g('reg_no'))?.toUpperCase() || null,
    reg_date: parseDateCell(g('reg_date')),
    renewal_date: parseDateCell(g('renewal_date')),
    owner_name: clean(g('owner_name')),
    address: clean(g('address')),
    engine_no: clean(g('engine_no')),
    chassis_no: clean(g('chassis_no')),
    make, model, variant,
    sale_amount: toNum(g('sale_amount')),
    fuel_type: clean(g('fuel_type')),
    seats: toInt(g('seats')),
    mobile: normMobile(g('mobile')),
    _rawMobile: String(g('mobile') || ''),
    _rawDate: g('reg_date'),
  }
}
const regKey = r => (r.reg_no || '').replace(/[^A-Z0-9]/gi, '').toUpperCase()

function Upload({ activeAgents, orgId, toast, onDone }) {
  const [file, setFile] = useState(null)
  const [sheet, setSheet] = useState(null)
  const [map, setMap] = useState({})
  const [batchName, setBatchName] = useState('')
  const [assignMode, setAssignMode] = useState('none')
  const [oneAgent, setOneAgent] = useState('')
  const [splitAgents, setSplitAgents] = useState(new Set())
  const [check, setCheck] = useState(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [result, setResult] = useState(null)
  const inputRef = useRef(null)

  const pick = async f => {
    if (!f) return
    setResult(null); setCheck(null)
    try {
      const s = await readSheet(f)
      if (!s.rows.length) { toast('No rows found in that file', 'error'); return }
      setFile(f); setSheet(s); setMap(autoMap(s.headers))
      setBatchName(f.name.replace(/\.(xlsx|xls|csv|txt)$/i, '') + ' — ' + new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }))
    } catch (e) { toast('Could not read file: ' + e.message, 'error') }
  }

  const built = useMemo(() => sheet ? sheet.rows.map((r, i) => ({ ...buildRow(r, map), _i: i })) : [], [sheet, map])

  // Validate + duplicate check (in-sheet and against the database)
  const runCheck = async () => {
    setBusy(true); setProgress('Checking duplicates…')
    try {
      const seen = new Set(), seenMob = new Set()
      const valid = [], invalid = [], dupSheet = []
      for (const r of built) {
        if (!r.mobile) { invalid.push({ ...r, _why: r._rawMobile ? 'Bad mobile: ' + r._rawMobile : 'No mobile' }); continue }
        const k = regKey(r)
        if (k ? seen.has(k) : seenMob.has(r.mobile)) { dupSheet.push(r); continue }
        k ? seen.add(k) : seenMob.add(r.mobile)
        valid.push(r)
      }
      const keys = [...seen]
      const existing = new Set()
      for (const c of chunk(keys, 300)) {
        const { data, error } = await supabase.from('motor_leads').select('reg_no_norm').in('reg_no_norm', c)
        if (error) throw error
        ;(data || []).forEach(d => existing.add(d.reg_no_norm))
      }
      const fresh = valid.filter(r => !regKey(r) || !existing.has(regKey(r)))
      const dupDb = valid.filter(r => regKey(r) && existing.has(regKey(r)))
      const badDates = fresh.filter(r => r._rawDate !== '' && r._rawDate != null && !r.reg_date).length
      setCheck({ fresh, invalid, dupSheet, dupDb, badDates })
    } catch (e) { toast('Check failed: ' + e.message, 'error') }
    setBusy(false); setProgress('')
  }
  useEffect(() => { if (sheet) runCheck() }, [built])

  const doImport = async () => {
    if (!check?.fresh.length) return
    let agentsForSplit = []
    if (assignMode === 'one' && !oneAgent) { toast('Pick an agent', 'error'); return }
    if (assignMode === 'split') { agentsForSplit = activeAgents.filter(a => splitAgents.has(a.id)).map(a => a.id); if (!agentsForSplit.length) { toast('Pick agents to split between', 'error'); return } }
    setBusy(true)
    const rows = check.fresh.map((r, i) => {
      const { _rawMobile, _rawDate, _i, ...row } = r
      return { ...row, org_id: orgId, batch_name: clean(batchName), assigned_to: assignMode === 'one' ? oneAgent : assignMode === 'split' ? agentsForSplit[i % agentsForSplit.length] : null }
    })
    let ok = 0, skipped = 0, failed = 0, firstErr = ''
    const parts = chunk(rows, 300)
    for (let i = 0; i < parts.length; i++) {
      setProgress(`Importing ${Math.min((i + 1) * 300, rows.length)} / ${rows.length}…`)
      const { error } = await supabase.from('motor_leads').insert(parts[i])
      if (!error) { ok += parts[i].length; continue }
      // A duplicate somewhere in the chunk (e.g. uploaded concurrently) → retry row by row
      for (const r of parts[i]) {
        const { error: e2 } = await supabase.from('motor_leads').insert([r])
        if (!e2) ok++
        else if (e2.code === '23505') skipped++
        else { failed++; firstErr = firstErr || e2.message }
      }
    }
    setBusy(false); setProgress('')
    setResult({ ok, skipped: skipped + check.dupDb.length + check.dupSheet.length, invalid: check.invalid.length, failed, firstErr })
    if (ok) toast(`Imported ${ok} vehicles`)
    if (failed) toast(`${failed} rows failed: ${firstErr}`, 'error')
  }

  const downloadRejected = () => {
    const why = new Map()
    check.invalid.forEach(r => why.set(r._i, r._why))
    check.dupSheet.forEach(r => why.set(r._i, 'Repeated in sheet'))
    check.dupDb.forEach(r => why.set(r._i, 'Already in CRM'))
    const rowsOut = [...why.entries()].sort((a, b) => a[0] - b[0]).map(([i, w]) => [w, ...sheet.headers.map(h => sheet.rows[i][h])])
    exportToExcel('motor_upload_skipped', [['Reason', ...sheet.headers], ...rowsOut])
  }
  const reset = () => { setFile(null); setSheet(null); setCheck(null); setResult(null); if (inputRef.current) inputRef.current.value = '' }

  return (
    <div style={{ maxWidth: 980 }}>
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="card-header"><h3>1. Choose File</h3></div>
        <div className="card-body">
          <input ref={inputRef} type="file" accept=".xlsx,.xls,.csv,.txt" onChange={e => pick(e.target.files[0])} />
          <p style={{ fontSize: 12.5, color: '#64748B', marginTop: 8 }}>Expected columns: REG NO, REG DATE, OWNER NAME, CURRENT ADDRESS, ENGINE NUMBER, CHASIS NO, VEHICLE MAKE, VEHICLE MODEL, VARIANT, SALE AMOUNT, FUEL TYPE, SEATS, MOBILE. Vehicles already in the CRM (same Reg No) are skipped automatically. Renewal due date = next anniversary of REG DATE.</p>
          {file && <div style={{ fontSize: 13 }}><b>{file.name}</b> — {sheet?.rows.length.toLocaleString('en-IN')} rows</div>}
        </div>
      </div>

      {sheet && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-header"><h3>2. Check Column Mapping</h3></div>
          <div className="card-body" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(210px,1fr))', gap: 10 }}>
            {FIELDS.map(f => (
              <div key={f.key}>
                <label className="form-label">{f.label}{['mobile'].includes(f.key) ? ' *' : ''}</label>
                <select className="form-input" value={map[f.key] || ''} onChange={e => setMap(m => ({ ...m, [f.key]: e.target.value || null }))}>
                  <option value="">— none —</option>
                  {f.key === 'make' && map.__combined && <option value={COMBINED}>{map.__combined} (split make, model, variant)</option>}
                  {sheet.headers.map(h => <option key={h} value={h}>{h}</option>)}
                </select>
              </div>
            ))}
          </div>
          <div className="card-body" style={{ paddingTop: 0 }}>
            <div className="form-label">Preview (first 5 rows)</div>
            <div className="table-container" style={{ overflowX: 'auto' }}>
              <table><thead><tr><th>Reg No</th><th>Reg Date</th><th>Renewal</th><th>Owner</th><th>Mobile</th><th>Make / Model / Variant</th><th>Fuel</th><th>Sale ₹</th></tr></thead>
                <tbody>{built.slice(0, 5).map((r, i) => (
                  <tr key={i}><td>{r.reg_no || '—'}</td><td>{r.reg_date ? fmtYmd(r.reg_date) : <span style={{ color: '#DC2626' }}>{String(r._rawDate || '—')}</span>}</td>
                    <td>{effRenewal(r) ? fmtD(effRenewal(r)) : '—'}</td><td>{r.owner_name || '—'}</td>
                    <td style={{ color: r.mobile ? undefined : '#DC2626' }}>{r.mobile || r._rawMobile || '—'}</td>
                    <td>{[r.make, r.model, r.variant].filter(Boolean).join(' / ') || '—'}</td><td>{r.fuel_type || '—'}</td><td>{r.sale_amount ? Number(r.sale_amount).toLocaleString('en-IN') : '—'}</td></tr>
                ))}</tbody></table>
            </div>
          </div>
        </div>
      )}

      {sheet && check && !result && (
        <div className="card" style={{ marginBottom: 14 }}>
          <div className="card-header"><h3>3. Assign & Import</h3></div>
          <div className="card-body">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 10, marginBottom: 14 }}>
              <Stat label="Ready to import" value={check.fresh.length} color="#16A34A" />
              <Stat label="Already in CRM" value={check.dupDb.length} color="#64748B" />
              <Stat label="Repeated in sheet" value={check.dupSheet.length} color="#64748B" />
              <Stat label="Invalid / no mobile" value={check.invalid.length} color="#DC2626" />
            </div>
            {check.badDates > 0 && <div className="info-box info-box-yellow" style={{ marginBottom: 10 }}>{check.badDates} row(s) have a REG DATE that couldn't be read — they'll import without a renewal date.</div>}
            {(check.invalid.length + check.dupDb.length + check.dupSheet.length) > 0 && <button className="btn btn-outline btn-sm" style={{ marginBottom: 12 }} onClick={downloadRejected}><IconDownload size={15} stroke={1.8} style={{ verticalAlign: '-3px', marginRight: 4 }} />Download skipped rows</button>}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
              <div><label className="form-label">Upload name (to filter later)</label><input className="form-input" value={batchName} onChange={e => setBatchName(e.target.value)} /></div>
              <div><label className="form-label">Assignment</label>
                <select className="form-input" value={assignMode} onChange={e => setAssignMode(e.target.value)}>
                  <option value="none">Keep unassigned (assign later)</option>
                  <option value="one">All to one agent</option>
                  <option value="split">Split equally between agents</option>
                </select>
              </div>
            </div>
            {assignMode === 'one' && <div style={{ marginTop: 10 }}><label className="form-label">Agent</label><select className="form-input" value={oneAgent} onChange={e => setOneAgent(e.target.value)}><option value="">Select agent</option>{activeAgents.map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}</select></div>}
            {assignMode === 'split' && (
              <div style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 12 }}>
                {activeAgents.length === 0 && <span style={{ fontSize: 13, color: '#64748B' }}>No active motor agents yet — add them in the Team tab.</span>}
                {activeAgents.map(a => <label key={a.id} style={{ display: 'flex', gap: 6, fontSize: 13.5 }}><input type="checkbox" checked={splitAgents.has(a.id)} onChange={() => setSplitAgents(p => { const n = new Set(p); n.has(a.id) ? n.delete(a.id) : n.add(a.id); return n })} />{a.full_name}</label>)}
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 14, alignItems: 'center' }}>
              <button className="btn btn-primary" disabled={busy || !check.fresh.length} onClick={doImport}>{busy ? 'Working…' : `Import ${check.fresh.length.toLocaleString('en-IN')} Vehicles`}</button>
              <button className="btn btn-ghost" disabled={busy} onClick={reset}>Cancel</button>
              <span style={{ fontSize: 13, color: '#64748B' }}>{progress}</span>
            </div>
          </div>
        </div>
      )}
      {busy && !check && <div style={{ fontSize: 13, color: '#64748B' }}>{progress}</div>}

      {result && (
        <div className="card">
          <div className="card-body">
            <h3 style={{ marginTop: 0, display: 'flex', alignItems: 'center', gap: 8 }}><IconCircleCheck size={22} stroke={1.8} color="#16a34a" />Upload finished</h3>
            <p style={{ fontSize: 14 }}>Imported <b>{result.ok}</b> · Skipped as duplicates <b>{result.skipped}</b> · Invalid <b>{result.invalid}</b>{result.failed ? <> · <span style={{ color: '#DC2626' }}>Failed <b>{result.failed}</b> ({result.firstErr})</span></> : null}</p>
            <div style={{ display: 'flex', gap: 8 }}><button className="btn btn-primary" onClick={onDone}>View Leads</button><button className="btn btn-ghost" onClick={reset}>Upload another file</button></div>
          </div>
        </div>
      )}
    </div>
  )
}

// ═══ Team ════════════════════════════════════════════════════════════════
function Team({ role, orgId, agents, refresh, toast }) {
  const [form, setForm] = useState({ full_name: '', email: '', mobile: '', role: 'motor_agent' })
  const [busy, setBusy] = useState(false)
  const create = async e => {
    e.preventDefault(); setBusy(true)
    try {
      const { data, error } = await supabase.functions.invoke('admin-users', { body: { action: 'create', email: form.email.trim() } })
      const u = data?.user
      if (error || !u?.id) {
        let msg = data?.error || error?.message || 'Could not create login'
        try { const body = await error?.context?.json?.(); if (body?.error) msg = body.error } catch (_) { }
        if (/already (been )?registered|already exists/i.test(msg)) msg = `${form.email.trim()} is already used by another login — use a different email.`
        throw new Error(msg)
      }
      const { error: pe } = await supabase.from('profiles').insert([{ id: u.id, full_name: form.full_name.trim(), email: form.email.trim(), mobile: form.mobile.trim() || null, role: form.role, status: 'active', department: 'Motor Insurance', org_id: orgId }])
      if (pe) throw new Error('Login created but profile failed: ' + pe.message)
      alert(`${form.role === 'motor_manager' ? 'Motor manager' : 'Motor agent'} created\nEmail: ${form.email.trim()}\nPassword: Capital@123\nAsk them to change it after first login.`)
      setForm({ full_name: '', email: '', mobile: '', role: 'motor_agent' }); refresh()
    } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  const toggleStatus = async a => {
    const { error } = await supabase.from('profiles').update({ status: a.status === 'inactive' ? 'active' : 'inactive' }).eq('id', a.id)
    if (error) toast(error.message, 'error'); else refresh()
  }
  const resetPw = async a => {
    if (!window.confirm(`Reset ${a.full_name}'s password to the default (Capital@123)?`)) return
    const { data, error } = await supabase.functions.invoke('admin-users', { body: { action: 'reset_password', userId: a.id } })
    if (error || data?.error) toast('Reset failed: ' + (error?.message || data?.error), 'error'); else toast('Password reset to Capital@123')
  }
  const canEdit = a => role === 'admin' || a.role === 'motor_agent'
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(320px,1fr))', gap: 16, alignItems: 'start' }}>
      <div className="card">
        <div className="card-header"><h3>Motor Team</h3></div>
        <div className="table-container" style={{ border: 'none' }}>
          <table><thead><tr><th>Name</th><th>Role</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {agents.length === 0 && <tr><td colSpan={4} style={{ color: '#64748B' }}>No motor team members yet.</td></tr>}
              {agents.map(a => (
                <tr key={a.id}>
                  <td><b>{a.full_name}</b><div style={{ fontSize: 11.5, color: '#64748B' }}>{a.email}{a.mobile ? ' · ' + a.mobile : ''}</div></td>
                  <td style={{ fontSize: 12.5 }}>{a.role === 'motor_manager' ? 'Manager' : 'Agent'}</td>
                  <td><span className={'badge ' + (a.status === 'inactive' ? 'badge-gray' : 'badge-green')}>{a.status || 'active'}</span></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{canEdit(a) && <>
                    <button className="btn btn-ghost btn-sm" onClick={() => toggleStatus(a)}>{a.status === 'inactive' ? 'Activate' : 'Deactivate'}</button>
                    <button className="btn btn-ghost btn-sm" onClick={() => resetPw(a)}>Reset PW</button>
                  </>}</td>
                </tr>
              ))}
            </tbody></table>
        </div>
      </div>
      <div className="card">
        <div className="card-header"><h3>Add {role === 'admin' ? 'Team Member' : 'Motor Agent'}</h3></div>
        <div className="card-body">
          <form onSubmit={create} style={{ display: 'grid', gap: 10 }}>
            <div><label className="form-label">Full Name *</label><input className="form-input" required value={form.full_name} onChange={e => setForm({ ...form, full_name: e.target.value })} /></div>
            <div><label className="form-label">Email (login) *</label><input type="email" className="form-input" required value={form.email} onChange={e => setForm({ ...form, email: e.target.value })} /></div>
            <div><label className="form-label">Mobile</label><input className="form-input" value={form.mobile} onChange={e => setForm({ ...form, mobile: e.target.value })} /></div>
            {role === 'admin' && <div><label className="form-label">Role</label><select className="form-input" value={form.role} onChange={e => setForm({ ...form, role: e.target.value })}><option value="motor_agent">Motor Agent (caller)</option><option value="motor_manager">Motor Manager (sub-admin)</option></select></div>}
            <button className="btn btn-primary" disabled={busy}>{busy ? 'Creating…' : 'Create Login'}</button>
            <p style={{ fontSize: 12, color: '#64748B', margin: 0 }}>Default password is Capital@123. Motor users only see the Motor Insurance section — no loan data.</p>
          </form>
        </div>
      </div>
    </div>
  )
}

// ═══ Agent: my calls summary ═══════════════════════════════════════════════
function MyCalls({ userId, toast }) {
  const [calls, setCalls] = useState(null)
  useEffect(() => {
    supabase.from('motor_calls').select('*, lead:motor_lead_id(owner_name,reg_no,mobile)').eq('agent_id', userId)
      .gte('created_at', startOfMonth().toISOString()).order('created_at', { ascending: false }).limit(1000)
      .then(({ data }) => setCalls(data || []))
  }, [userId])
  if (!calls) return <div>Loading…</div>
  const tISO = startOfToday().toISOString()
  const today = calls.filter(c => c.created_at >= tISO)
  const count = (arr, d) => arr.filter(c => c.disposition === d).length
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(150px,1fr))', gap: 12, marginBottom: 16 }}>
        <Stat label="Calls Today" value={today.length} />
        <Stat label="Calls This Month" value={calls.length} color="#0891B2" />
        <Stat label="Interested / Quote (Month)" value={count(calls, 'Interested') + count(calls, 'Quote Sent') + count(calls, 'Lead')} color="#7C3AED" />
        <Stat label="Converted (Month)" value={count(calls, 'Converted')} color="#16A34A" />
      </div>
      <CallReport agentId={userId} toast={toast} />
      <div className="table-container">
        <table><thead><tr><th>Time</th><th>Customer</th><th>Reg No</th><th>Disposition</th><th>Notes</th></tr></thead>
          <tbody>
            {calls.length === 0 && <tr><td colSpan={5} style={{ color: '#64748B' }}>No calls this month yet.</td></tr>}
            {calls.slice(0, 200).map(c => <tr key={c.id}><td style={{ whiteSpace: 'nowrap' }}>{fmtDT(c.created_at)}</td><td>{c.lead?.owner_name || '—'}</td><td>{c.lead?.reg_no || '—'}</td><td>{c.disposition}</td><td style={{ fontSize: 12.5 }}>{c.notes || ''}</td></tr>)}
          </tbody></table>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// Agent productivity: WhatsApp templates · callback alerts · daily targets · next-lead dialer
// ═══════════════════════════════════════════════════════════════════════════

// ── WhatsApp templates ─────────────────────────────────────────────────────
// Placeholders: {name} {vehicle} {reg_no} {expiry} {days} {insurer} {premium} {policy_no} {agent} {company}
export const DEFAULT_MOTOR_WA = [
  { id: 'renewal', name: 'Renewal reminder', message: 'Namaste {name} ji,\n\nYour {vehicle} ({reg_no}) motor insurance is due for renewal on *{expiry}*.\n\nWe compare quotes from top insurers and can help you save on premium while keeping your NCB benefit. Reply *YES* and we will share your best quote today.\n\n– {agent}, {company}' },
  { id: 'docs', name: 'Ask for policy copy / RC', message: 'Hi {name} ji, to prepare the best renewal quote for your {vehicle} ({reg_no}), please share:\n\n1. Current policy copy\n2. RC copy (front & back)\n\nYou can send photos here on WhatsApp.\n\n– {agent}, {company}' },
  { id: 'quote', name: 'Quote shared', message: 'Hi {name} ji, here is your renewal quote for {vehicle} ({reg_no}):\n\nInsurer: *{insurer}*\nPremium: *₹{premium}*\nPolicy expiry: {expiry}\n\nShall I go ahead and issue the policy? Reply *YES* to confirm.\n\n– {agent}, {company}' },
  { id: 'followup', name: 'Follow-up (no response)', message: 'Hi {name} ji, just a gentle reminder — your {vehicle} ({reg_no}) insurance expires in {days} days ({expiry}). A lapsed policy can mean losing your NCB discount and a vehicle inspection. Can I call you for 2 minutes?\n\n– {agent}, {company}' },
  { id: 'issued', name: 'Policy issued – thank you', message: 'Thank you {name} ji! Your motor insurance for {vehicle} ({reg_no}) is renewed with {insurer}. Policy no: {policy_no}.\n\nWe will remind you before next year\'s renewal. For any claim help, just message us here.\n\n– {agent}, {company}' },
]
const WA_PLACEHOLDERS = ['{name}', '{vehicle}', '{reg_no}', '{expiry}', '{days}', '{insurer}', '{premium}', '{policy_no}', '{agent}', '{company}']
const WA_COMPANY = 'Capital Volts'

function useMotorTemplates() {
  const [tpls, setTpls] = useState(DEFAULT_MOTOR_WA)
  const load = useCallback(async () => {
    const { data } = await supabase.from('settings').select('value').eq('key', 'motor_wa_templates').maybeSingle()
    if (data?.value) { try { const t = JSON.parse(data.value); if (Array.isArray(t) && t.length) setTpls(t) } catch (_) { } }
  }, [])
  useEffect(() => { load() }, [load])
  return [tpls, load]
}
export function fillTemplate(message, lead, agentName) {
  const rn = effRenewal(lead)
  const title = s => String(s || '').toLowerCase().replace(/\b\w/g, c => c.toUpperCase())
  const vals = {
    name: title(lead.owner_name) || 'Customer',
    vehicle: vehicleLabel(lead) || 'vehicle',
    reg_no: lead.reg_no || '',
    expiry: rn ? fmtD(rn) : '',
    days: rn ? Math.max(daysUntil(rn), 0) : '',
    insurer: lead.insurer || '',
    premium: lead.final_premium || lead.quoted_premium ? Number(lead.final_premium || lead.quoted_premium).toLocaleString('en-IN') : '',
    policy_no: lead.policy_no || '',
    agent: agentName || '',
    company: WA_COMPANY,
  }
  return String(message || '').replace(/\{(\w+)\}/g, (m, k) => (k in vals ? String(vals[k]) : m))
}
function openWhatsApp(mobile, text) {
  const url = `https://wa.me/91${mobile}` + (text ? `?text=${encodeURIComponent(text)}` : '')
  const a = document.createElement('a'); a.href = url; a.target = '_blank'; a.rel = 'noreferrer'; document.body.appendChild(a); a.click(); a.remove()
}

function WhatsAppMenu({ lead, templates, agentName, size = 34 }) {
  const [pos, setPos] = useState(null)          // null = closed; else { top|bottom, right }
  const btnRef = useRef(null), menuRef = useRef(null)
  const MENU_W = 260
  const toggle = () => {
    if (pos) { setPos(null); return }
    const r = btnRef.current.getBoundingClientRect()
    const estH = 56 + templates.length * 38 + 48
    const below = window.innerHeight - r.bottom
    const right = Math.max(8, window.innerWidth - r.right)
    setPos(below >= estH || below >= r.top ? { top: r.bottom + 6, right } : { bottom: window.innerHeight - r.top + 6, right })
  }
  useEffect(() => {
    if (!pos) return
    const close = e => { if (menuRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return; setPos(null) }
    const closeNow = () => setPos(null)
    document.addEventListener('mousedown', close); document.addEventListener('touchstart', close)
    window.addEventListener('scroll', closeNow, true); window.addEventListener('resize', closeNow)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('touchstart', close); window.removeEventListener('scroll', closeNow, true); window.removeEventListener('resize', closeNow) }
  }, [pos])
  if (!lead.mobile) return null
  const item = { display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: '9px 10px', borderRadius: 7, fontSize: 13, color: '#0f172a', cursor: 'pointer' }
  return (
    <>
      <button ref={btnRef} type="button" onClick={toggle} title="Send WhatsApp message" aria-haspopup="menu" aria-expanded={!!pos}
        style={{ ...BTN_WA, width: size, height: size, ...(pos ? { background: '#DCFCE7', borderColor: '#86EFAC' } : null) }}>
        <IconBrandWhatsapp size={size > 36 ? 19 : 17} stroke={1.8} />
      </button>
      {pos && createPortal(
        <div ref={menuRef} role="menu" style={{ position: 'fixed', ...pos, zIndex: 3000, width: MENU_W, maxWidth: 'calc(100vw - 16px)', maxHeight: '70vh', overflowY: 'auto', background: 'white', border: '1px solid #E2E8F0', borderRadius: 12, boxShadow: '0 16px 40px rgba(15,23,42,0.18)', padding: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px 6px' }}>
            <IconBrandWhatsapp size={16} stroke={1.8} color="#16a34a" />
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: '#0f172a', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{lead.owner_name || lead.mobile}</div>
              <div style={{ fontSize: 11, color: '#64748B' }}>+91 {lead.mobile}</div>
            </div>
          </div>
          <div style={{ borderTop: '1px solid #F1F5F9', margin: '2px 0 4px' }} />
          {templates.map(t => (
            <button key={t.id} type="button" role="menuitem" onClick={() => { openWhatsApp(lead.mobile, fillTemplate(t.message, lead, agentName)); setPos(null) }}
              style={item} onMouseEnter={e => { e.currentTarget.style.background = '#F0FDF4' }} onMouseLeave={e => { e.currentTarget.style.background = 'none' }}>
              <IconMessage size={15} stroke={1.8} color="#16a34a" />{t.name}
            </button>
          ))}
          <div style={{ borderTop: '1px solid #F1F5F9', margin: '4px 0' }} />
          <button type="button" role="menuitem" onClick={() => { openWhatsApp(lead.mobile, ''); setPos(null) }}
            style={{ ...item, color: '#475569' }} onMouseEnter={e => { e.currentTarget.style.background = '#F8FAFC' }} onMouseLeave={e => { e.currentTarget.style.background = 'none' }}>
            <IconExternalLink size={15} stroke={1.8} />Open chat without message
          </button>
        </div>, document.body)}
    </>
  )
}

function TemplateEditor({ toast, onSaved }) {
  const [tpls, setTpls] = useState(null)
  const [busy, setBusy] = useState(false)
  const sample = { owner_name: 'RAHUL SHARMA', make: 'MARUTI SUZUKI', model: 'SWIFT VXI', reg_no: 'MH14AB1234', reg_date: '2022-12-26', insurer: 'ICICI Lombard', quoted_premium: 8450, policy_no: 'ICL123456' }
  useEffect(() => {
    supabase.from('settings').select('value').eq('key', 'motor_wa_templates').maybeSingle().then(({ data }) => {
      let t = DEFAULT_MOTOR_WA
      if (data?.value) { try { const p = JSON.parse(data.value); if (Array.isArray(p) && p.length) t = p } catch (_) { } }
      setTpls(t)
    })
  }, [])
  if (!tpls) return <div>Loading…</div>
  const upd = (i, k, v) => setTpls(p => p.map((t, j) => j === i ? { ...t, [k]: v } : t))
  const save = async () => {
    if (tpls.some(t => !t.name.trim() || !t.message.trim())) { toast('Every template needs a name and message', 'error'); return }
    setBusy(true)
    const value = JSON.stringify(tpls)
    const { data: ex } = await supabase.from('settings').select('id').eq('key', 'motor_wa_templates').maybeSingle()
    const { error } = ex ? await supabase.from('settings').update({ value }).eq('key', 'motor_wa_templates')
      : await supabase.from('settings').insert([{ key: 'motor_wa_templates', value }])
    setBusy(false)
    if (error) { toast('Save failed: ' + error.message, 'error'); return }
    toast('WhatsApp templates saved'); onSaved && onSaved()
  }
  return (
    <div style={{ maxWidth: 980 }}>
      <div className="info-box info-box-blue" style={{ marginBottom: 14, fontSize: 13 }}>
        These messages appear when agents tap the WhatsApp button on a motor lead. Placeholders are filled in automatically: {WA_PLACEHOLDERS.map(p => <code key={p} style={{ background: 'white', padding: '1px 5px', borderRadius: 4, marginRight: 4, fontSize: 12 }}>{p}</code>)}
      </div>
      {tpls.map((t, i) => (
        <div key={t.id} className="card" style={{ marginBottom: 12 }}>
          <div className="card-body" style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 14 }}>
            <div>
              <label style={LBL}>Template name</label>
              <input style={FIELD} value={t.name} onChange={e => upd(i, 'name', e.target.value)} />
              <label style={{ ...LBL, marginTop: 10 }}>Message</label>
              <textarea style={{ ...FIELD, minHeight: 150, fontFamily: 'inherit', resize: 'vertical' }} value={t.message} onChange={e => upd(i, 'message', e.target.value)} />
              <button type="button" className="btn btn-ghost btn-sm" style={{ marginTop: 6, color: '#DC2626' }} onClick={() => setTpls(p => p.filter((_, j) => j !== i))}>Delete template</button>
            </div>
            <div>
              <label style={LBL}>Preview</label>
              <div style={{ background: '#E7FFDB', borderRadius: 10, padding: '10px 12px', fontSize: 13, whiteSpace: 'pre-wrap', color: '#111827', border: '1px solid #C6F0B4' }}>{fillTemplate(t.message, sample, 'Yash Lad')}</div>
            </div>
          </div>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn btn-outline" onClick={() => setTpls(p => [...p, { id: 'tpl_' + Date.now(), name: 'New template', message: 'Hi {name} ji, ' }])}>+ Add template</button>
        <button className="btn btn-ghost" onClick={() => { if (window.confirm('Replace all templates with the defaults?')) setTpls(DEFAULT_MOTOR_WA) }}>Reset to defaults</button>
        <button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save Templates'}</button>
      </div>
    </div>
  )
}

// ── Callback alerts (agent) ────────────────────────────────────────────────
function playCallbackBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const play = (f, st, d) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.connect(g); g.connect(ctx.destination); o.frequency.value = f; o.type = 'sine'; g.gain.setValueAtTime(0, ctx.currentTime + st); g.gain.linearRampToValueAtTime(0.35, ctx.currentTime + st + 0.05); g.gain.linearRampToValueAtTime(0, ctx.currentTime + st + d); o.start(ctx.currentTime + st); o.stop(ctx.currentTime + st + d + 0.05) }
    play(880, 0, 0.3); play(660, 0.35, 0.3); play(880, 0.7, 0.4)
  } catch (_) { }
}
const ALERTED_KEY = uid => `motor_cb_alerted_${uid}`

function CallbackCenter({ userId, onCall, toast, refreshKey }) {
  const [items, setItems] = useState([])
  const [popups, setPopups] = useState([])
  const [open, setOpen] = useState(false)
  const ref = useRef(null)

  const load = useCallback(async () => {
    const { data, error } = await supabase.from('motor_leads').select('*').eq('assigned_to', userId)
      .not('follow_up_at', 'is', null).lte('follow_up_at', endOfToday().toISOString()).order('follow_up_at').limit(300)
    if (error) return
    const list = data || []
    setItems(list)
    // Pop up each follow-up once, when it becomes due (and anything that fell due in the last 15 minutes)
    let alerted = {}
    try { alerted = JSON.parse(localStorage.getItem(ALERTED_KEY(userId)) || '{}') } catch (_) { }
    const now = Date.now()
    const fresh = list.filter(l => { const t = new Date(l.follow_up_at).getTime(); return t <= now + 30000 && t >= now - 15 * 60000 && !alerted[l.id + '|' + l.follow_up_at] })
    if (fresh.length) {
      fresh.forEach(l => { alerted[l.id + '|' + l.follow_up_at] = 1 })
      try { localStorage.setItem(ALERTED_KEY(userId), JSON.stringify(alerted)) } catch (_) { }
      setPopups(p => [...p, ...fresh.filter(f => !p.some(x => x.id === f.id))])
      playCallbackBeep()
      try {
        if ('Notification' in window && Notification.permission === 'granted') {
          fresh.forEach(l => new Notification('Callback due — ' + (l.owner_name || l.mobile), { body: [l.make, l.model, l.reg_no].filter(Boolean).join(' · '), tag: 'motor-' + l.id }))
        }
      } catch (_) { }
    }
  }, [userId])
  useEffect(() => { load(); const t = setInterval(load, 30000); return () => clearInterval(t) }, [load, refreshKey])
  useEffect(() => {
    if (!open) return
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h)
  }, [open])

  const now = new Date()
  const due = items.filter(l => new Date(l.follow_up_at) <= now)
  const later = items.filter(l => new Date(l.follow_up_at) > now)
  const snooze = async (lead, mins) => {
    const t = new Date(Date.now() + mins * 60000).toISOString()
    const { error } = await supabase.from('motor_leads').update({ follow_up_at: t }).eq('id', lead.id)
    if (error) { toast('Snooze failed: ' + error.message, 'error'); return }
    setPopups(p => p.filter(x => x.id !== lead.id)); toast(`Snoozed ${mins} min`); load()
  }
  const askNotify = () => { try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission() } catch (_) { } }

  return (
    <>
      <div ref={ref} style={{ position: 'relative' }}>
        <button type="button" onClick={() => { askNotify(); setOpen(o => !o) }} title="Today's callbacks"
          style={{ position: 'relative', ...BTN_ICON(due.length ? '#B91C1C' : '#334155', due.length ? '#FEF2F2' : 'white', due.length ? '#FECACA' : '#E2E8F0'), width: 40, height: 40 }}>
          <IconBell size={20} stroke={1.8} />
          {due.length > 0 && <span style={{ position: 'absolute', top: -5, right: -5, background: '#DC2626', color: 'white', borderRadius: 10, fontSize: 11, fontWeight: 700, minWidth: 18, height: 18, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '0 4px' }}>{due.length}</span>}
        </button>
        {open && (
          <div style={{ position: 'absolute', right: 0, top: 46, zIndex: 950, width: 330, maxHeight: 420, overflowY: 'auto', background: 'white', border: '1px solid #E2E8F0', borderRadius: 12, boxShadow: '0 16px 40px rgba(0,0,0,0.18)' }}>
            <div style={{ padding: '12px 14px', borderBottom: '1px solid #F1F5F9', fontWeight: 700, fontSize: 14 }}>Today's Callbacks</div>
            {items.length === 0 && <div style={{ padding: 16, fontSize: 13, color: '#64748B' }}>No callbacks scheduled for today.</div>}
            {[['Due now / overdue', due, '#B91C1C'], ['Later today', later, '#475569']].map(([title, arr, c]) => arr.length > 0 && (
              <div key={title}>
                <div style={{ padding: '8px 14px 4px', fontSize: 11, fontWeight: 700, color: c, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{title} ({arr.length})</div>
                {arr.map(l => (
                  <div key={l.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 14px', borderBottom: '1px solid #F8FAFC' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.owner_name || l.mobile}</div>
                      <div style={{ fontSize: 11.5, color: '#64748B', display: 'flex', alignItems: 'center', gap: 4 }}><IconClock size={12} stroke={1.8} />{fmtDT(l.follow_up_at)} · {l.status}</div>
                    </div>
                    <button type="button" onClick={() => { setOpen(false); onCall(l) }} style={{ ...BTN_CALL, padding: '5px 10px', fontSize: 12 }}><IconPhone size={13} stroke={1.9} />Call</button>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      {popups.length > 0 && (
        <div style={{ position: 'fixed', right: 18, bottom: 18, zIndex: 1050, display: 'flex', flexDirection: 'column', gap: 10, width: 'min(340px, calc(100vw - 36px))' }}>
          {popups.slice(-3).map(l => (
            <div key={l.id} style={{ background: 'white', borderRadius: 12, boxShadow: '0 16px 40px rgba(0,0,0,0.22)', borderLeft: '5px solid #D97706', padding: '12px 14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#B45309', textTransform: 'uppercase', letterSpacing: '0.04em', display: 'flex', alignItems: 'center', gap: 4 }}><IconAlarm size={13} stroke={2} />Callback due</div>
                  <div style={{ fontWeight: 700, fontSize: 14.5, marginTop: 2 }}>{l.owner_name || l.mobile}</div>
                  <div style={{ fontSize: 12, color: '#64748B' }}>{vehicleLabel(l)}{l.reg_no ? ' · ' + l.reg_no : ''}</div>
                  <div style={{ fontSize: 12, color: '#64748B' }}>{fmtDT(l.follow_up_at)} · {l.status}</div>
                </div>
                <button type="button" onClick={() => setPopups(p => p.filter(x => x.id !== l.id))} title="Dismiss" style={{ background: 'none', border: 'none', color: '#94A3B8', cursor: 'pointer', padding: 2 }}><IconX size={16} stroke={2} /></button>
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
                <button type="button" onClick={() => { setPopups(p => p.filter(x => x.id !== l.id)); onCall(l) }} style={{ ...BTN_CALL, flex: 1 }}><IconPhone size={15} stroke={1.9} />Call now</button>
                <button type="button" onClick={() => snooze(l, 10)} style={{ background: 'white', border: '1px solid #E2E8F0', borderRadius: 8, padding: '7px 10px', fontSize: 12.5, fontWeight: 600, color: '#475569', cursor: 'pointer' }}>Snooze 10m</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

// ── Daily targets + leaderboard ────────────────────────────────────────────
function useLeaderboard(period, refreshKey) {
  const [rows, setRows] = useState(null)
  useEffect(() => {
    const from = period === 'month' ? startOfMonth() : startOfToday()
    const to = new Date(Date.now() + 86400000)
    supabase.rpc('motor_leaderboard', { p_from: from.toISOString(), p_to: to.toISOString() })
      .then(({ data, error }) => setRows(error ? [] : (data || [])))
  }, [period, refreshKey])
  return rows
}
function Bar({ value, target, color }) {
  const pct = target > 0 ? Math.min(100, Math.round((value / target) * 100)) : 0
  return (
    <div style={{ height: 8, background: '#F1F5F9', borderRadius: 6, overflow: 'hidden' }}>
      <div style={{ width: pct + '%', height: '100%', background: pct >= 100 ? '#16a34a' : color, borderRadius: 6, transition: 'width .4s' }} />
    </div>
  )
}
function LeaderboardList({ rows, highlightId, targets }) {
  if (!rows) return <div style={{ fontSize: 13, color: '#64748B' }}>Loading…</div>
  if (!rows.length) return <div style={{ fontSize: 13, color: '#64748B' }}>No motor agents yet.</div>
  return (
    <div>
      {rows.map((r, i) => {
        const tgt = targets?.[r.agent_id]
        return (
          <div key={r.agent_id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 8px', borderRadius: 8, background: r.agent_id === highlightId ? '#EFF6FF' : 'transparent' }}>
            <div style={{ width: 24, height: 24, borderRadius: '50%', background: i === 0 ? '#FDE68A' : i === 1 ? '#E5E7EB' : i === 2 ? '#FED7AA' : '#F1F5F9', color: '#334155', fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{i + 1}</div>
            <div style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: r.agent_id === highlightId ? 700 : 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r.full_name}{r.agent_id === highlightId ? ' (you)' : ''}</div>
            <div style={{ fontSize: 12.5, color: '#475569', whiteSpace: 'nowrap' }}><b>{r.calls}</b>{tgt ? `/${tgt.daily_calls}` : ''} calls</div>
            <div style={{ fontSize: 12.5, color: '#16a34a', whiteSpace: 'nowrap', minWidth: 62, textAlign: 'right' }}><b>{r.conversions}</b> conv.</div>
          </div>
        )
      })}
    </div>
  )
}

function TargetCard({ userId, refreshKey, toast }) {
  const [target, setTarget] = useState(null)
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState({ daily_calls: 80, daily_conversions: 2 })
  const [period, setPeriod] = useState('today')
  const [showBoard, setShowBoard] = useState(false)
  const today = useLeaderboard('today', refreshKey)
  const board = useLeaderboard(period, refreshKey)
  useEffect(() => {
    supabase.from('motor_agent_targets').select('*').eq('agent_id', userId).maybeSingle().then(({ data }) => {
      const t = data || { daily_calls: 80, daily_conversions: 2 }
      setTarget(t); setForm({ daily_calls: t.daily_calls, daily_conversions: t.daily_conversions })
    })
  }, [userId])
  const save = async () => {
    const row = { agent_id: userId, daily_calls: toInt(form.daily_calls) ?? 0, daily_conversions: toInt(form.daily_conversions) ?? 0, updated_at: new Date().toISOString() }
    const { error } = await supabase.from('motor_agent_targets').upsert([row], { onConflict: 'agent_id' })
    if (error) { toast('Could not save target: ' + error.message, 'error'); return }
    setTarget(row); setEditing(false); toast('Daily target saved')
  }
  const me = (today || []).find(r => r.agent_id === userId) || { calls: 0, conversions: 0, interested: 0 }
  const rank = (today || []).findIndex(r => r.agent_id === userId)
  if (!target) return null
  return (
    <div style={{ ...BAR, display: 'block', padding: '14px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', marginBottom: 10 }}>
        <div style={{ fontWeight: 700, fontSize: 14, display: 'flex', alignItems: 'center', gap: 6 }}><IconTarget size={18} stroke={1.8} color="#185FA5" />Today's Target{rank >= 0 && today?.length > 1 && <span style={{ fontSize: 12, fontWeight: 600, color: '#7C3AED', background: '#F5F3FF', borderRadius: 10, padding: '1px 8px' }}><IconTrophy size={12} stroke={2} style={{ verticalAlign: '-2px', marginRight: 3 }} />Rank #{rank + 1} of {today.length}</span>}</div>
        <div style={{ display: 'flex', gap: 6 }}>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowBoard(b => !b)}>{showBoard ? 'Hide leaderboard' : 'Leaderboard'}</button>
          {!editing && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>Edit target</button>}
        </div>
      </div>
      {editing ? (
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <div><label style={LBL}>Calls per day</label><input style={{ ...FIELD, width: 120 }} inputMode="numeric" value={form.daily_calls} onChange={e => setForm({ ...form, daily_calls: e.target.value })} /></div>
          <div><label style={LBL}>Conversions per day</label><input style={{ ...FIELD, width: 140 }} inputMode="numeric" value={form.daily_conversions} onChange={e => setForm({ ...form, daily_conversions: e.target.value })} /></div>
          <button type="button" className="btn btn-primary btn-sm" onClick={save}>Save</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(false)}>Cancel</button>
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 14 }}>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 4 }}><span style={{ color: '#475569', fontWeight: 600 }}>Calls</span><span><b>{me.calls}</b> / {target.daily_calls}</span></div>
            <Bar value={me.calls} target={target.daily_calls} color="#185FA5" />
          </div>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 4 }}><span style={{ color: '#475569', fontWeight: 600 }}>Conversions</span><span><b>{me.conversions}</b> / {target.daily_conversions}</span></div>
            <Bar value={me.conversions} target={target.daily_conversions} color="#16a34a" />
          </div>
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, marginBottom: 4 }}><span style={{ color: '#475569', fontWeight: 600 }}>Interested / Quote</span><span><b>{me.interested}</b></span></div>
            <div style={{ fontSize: 11.5, color: '#94A3B8' }}>{target.daily_calls > me.calls ? `${target.daily_calls - me.calls} calls to go` : 'Call target done!'}</div>
          </div>
        </div>
      )}
      {showBoard && (
        <div style={{ marginTop: 12, borderTop: '1px solid #F1F5F9', paddingTop: 10 }}>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            {[['today', 'Today'], ['month', 'This Month']].map(([k, l]) => <button key={k} type="button" onClick={() => setPeriod(k)} className={'btn btn-sm ' + (period === k ? 'btn-primary' : 'btn-ghost')}>{l}</button>)}
          </div>
          <LeaderboardList rows={board} highlightId={userId} />
        </div>
      )}
    </div>
  )
}

// Manager: leaderboard with each agent's targets (editable)
function TeamLeaderboard({ agents, toast }) {
  const [period, setPeriod] = useState('today')
  const [key, setKey] = useState(0)
  const rows = useLeaderboard(period, key)
  const [targets, setTargets] = useState({})
  const [editFor, setEditFor] = useState(null)
  const [form, setForm] = useState({ daily_calls: 80, daily_conversions: 2 })
  useEffect(() => {
    supabase.from('motor_agent_targets').select('*').then(({ data }) => setTargets(Object.fromEntries((data || []).map(t => [t.agent_id, t]))))
  }, [key])
  const save = async () => {
    const row = { agent_id: editFor, daily_calls: toInt(form.daily_calls) ?? 0, daily_conversions: toInt(form.daily_conversions) ?? 0, updated_at: new Date().toISOString() }
    const { error } = await supabase.from('motor_agent_targets').upsert([row], { onConflict: 'agent_id' })
    if (error) { toast('Could not save: ' + error.message, 'error'); return }
    setEditFor(null); setKey(k => k + 1); toast('Target updated')
  }
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <h3 style={{ display: 'flex', alignItems: 'center', gap: 6 }}><IconTrophy size={18} stroke={1.8} color="#D97706" />Leaderboard</h3>
        <div style={{ display: 'flex', gap: 6 }}>{[['today', 'Today'], ['month', 'This Month']].map(([k, l]) => <button key={k} type="button" onClick={() => setPeriod(k)} className={'btn btn-sm ' + (period === k ? 'btn-primary' : 'btn-ghost')}>{l}</button>)}</div>
      </div>
      <div className="card-body">
        <LeaderboardList rows={rows} targets={period === 'today' ? targets : null} />
        <div style={{ marginTop: 10, display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap', borderTop: '1px solid #F1F5F9', paddingTop: 10 }}>
          <div><label style={LBL}>Set daily target for</label>
            <select style={{ ...FIELD, width: 200 }} value={editFor || ''} onChange={e => { const id = e.target.value || null; setEditFor(id); const t = targets[id]; setForm({ daily_calls: t?.daily_calls ?? 80, daily_conversions: t?.daily_conversions ?? 2 }) }}>
              <option value="">Select agent</option>{agents.filter(a => a.status !== 'inactive').map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}
            </select></div>
          {editFor && <>
            <div><label style={LBL}>Calls/day</label><input style={{ ...FIELD, width: 100 }} inputMode="numeric" value={form.daily_calls} onChange={e => setForm({ ...form, daily_calls: e.target.value })} /></div>
            <div><label style={LBL}>Conversions/day</label><input style={{ ...FIELD, width: 120 }} inputMode="numeric" value={form.daily_conversions} onChange={e => setForm({ ...form, daily_conversions: e.target.value })} /></div>
            <button type="button" className="btn btn-primary btn-sm" onClick={save}>Save</button>
          </>}
        </div>
      </div>
    </div>
  )
}

// ── Next-lead dialer bar ───────────────────────────────────────────────────
function NextLeadBar({ lead, remaining, onCall, onSkip, onStop }) {
  const rn = effRenewal(lead)
  return (
    <div style={{ position: 'fixed', left: '50%', bottom: 18, transform: 'translateX(-50%)', zIndex: 1040, width: 'min(560px, calc(100vw - 24px))', background: '#0f172a', color: 'white', borderRadius: 14, boxShadow: '0 18px 40px rgba(0,0,0,0.3)', padding: '12px 14px', display: 'flex', alignItems: 'center', gap: 12 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 11, opacity: 0.7, textTransform: 'uppercase', letterSpacing: '0.05em', fontWeight: 700 }}>Next lead · {remaining} left on this page</div>
        <div style={{ fontWeight: 700, fontSize: 15, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{lead.owner_name || lead.mobile}</div>
        <div style={{ fontSize: 12, opacity: 0.75, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{vehicleLabel(lead)}{rn ? ` · renewal ${fmtD(rn)}` : ''}</div>
      </div>
      <button type="button" onClick={onCall} style={{ ...BTN_CALL, padding: '9px 14px' }}><IconPhone size={16} stroke={1.9} />Call</button>
      <button type="button" onClick={onSkip} title="Skip" style={{ ...BTN_ICON('white', 'rgba(255,255,255,0.12)', 'rgba(255,255,255,0.2)'), width: 38, height: 38 }}><IconPlayerSkipForward size={17} stroke={1.8} /></button>
      <button type="button" onClick={onStop} title="Stop auto-dialer" style={{ ...BTN_ICON('white', 'rgba(255,255,255,0.12)', 'rgba(255,255,255,0.2)'), width: 38, height: 38 }}><IconPlayerStop size={17} stroke={1.8} /></button>
    </div>
  )
}
