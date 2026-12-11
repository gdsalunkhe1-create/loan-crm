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
import * as XLSX from 'xlsx'
import { supabase } from '../supabase'
import { exportToExcel } from '../utils/spreadsheet'
import { openTelDialer } from '../utils/clickToCall'

export const MOTOR_ROLES = ['motor_manager', 'motor_agent']
const MOTOR_ADMIN_ROLES = ['admin', 'motor_manager']

const STATUSES = ['New', 'Interested', 'Quote Sent', 'Callback', 'Converted', 'Not Interested', 'Already Renewed', 'Not Reachable', 'Wrong Number', 'Sold Vehicle']
const DISPOSITIONS = [
  { label: 'Interested', status: 'Interested', color: '#2563EB' },
  { label: 'Quote Sent', status: 'Quote Sent', color: '#7C3AED' },
  { label: 'Callback', status: 'Callback', color: '#D97706' },
  { label: 'Converted', status: 'Converted', color: '#16A34A' },
  { label: 'Not Interested', status: 'Not Interested', color: '#64748B' },
  { label: 'Already Renewed', status: 'Already Renewed', color: '#0891B2' },
  { label: 'Busy', status: 'Not Reachable', color: '#94A3B8' },
  { label: 'Switched Off', status: 'Not Reachable', color: '#94A3B8' },
  { label: 'Not Reachable', status: 'Not Reachable', color: '#94A3B8' },
  { label: 'Wrong Number', status: 'Wrong Number', color: '#DC2626' },
  { label: 'Sold Vehicle', status: 'Sold Vehicle', color: '#B45309' },
]
const STATUS_COLOR = Object.fromEntries(DISPOSITIONS.map(d => [d.status, d.color]))
STATUS_COLOR.New = '#185FA5'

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

function RenewalBadge({ regDate }) {
  const r = nextRenewal(regDate)
  if (!r) return <span style={{ color: '#94A3B8' }}>—</span>
  const n = daysUntil(r)
  const bg = n <= 7 ? '#FEE2E2' : n <= 30 ? '#FEF3C7' : '#F1F5F9'
  const fg = n <= 7 ? '#B91C1C' : n <= 30 ? '#92400E' : '#475569'
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', lineHeight: 1.25 }}>
      <span style={{ fontWeight: 600 }}>{fmtD(r)}</span>
      <span style={{ fontSize: 11, background: bg, color: fg, borderRadius: 6, padding: '0 6px', width: 'fit-content' }}>{n === 0 ? 'Today' : `in ${n} days`}</span>
    </span>
  )
}
function StatusPill({ s }) {
  const c = STATUS_COLOR[s] || '#64748B'
  return <span style={{ fontSize: 11.5, fontWeight: 600, color: c, background: c + '18', borderRadius: 10, padding: '2px 9px', whiteSpace: 'nowrap' }}>{s || 'New'}</span>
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

  const motorAgents = useMemo(() => agents.filter(a => a.role === 'motor_agent'), [agents])
  const activeAgents = useMemo(() => motorAgents.filter(a => a.status !== 'inactive'), [motorAgents])

  const tabs = isManager
    ? [['overview', 'Overview'], ['leads', 'All Leads'], ['upload', 'Upload Data'], ['team', 'Team']]
    : [['my', 'My Leads'], ['mycalls', 'My Calls']]

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>🚗 Motor Insurance</h1>
          <p>{isManager ? 'Upload vehicle data, assign to callers and track renewals' : `Renewal calling — ${userName || ''}`}</p>
        </div>
      </div>
      <div className="page-body">
        <div className="tabs">
          {tabs.map(([k, l]) => <div key={k} className={'tab' + (tab === k ? ' active' : '')} onClick={() => { setPresetFilter(null); setTab(k) }}>{l}</div>)}
        </div>
        {tab === 'overview' && <Overview agents={motorAgents} goLeads={f => { setPresetFilter(f); setTab('leads') }} toast={toast} />}
        {tab === 'leads' && <LeadsTable key={JSON.stringify(presetFilter)} isManager userId={userId} agents={motorAgents} activeAgents={activeAgents} preset={presetFilter} toast={toast} />}
        {tab === 'upload' && <Upload activeAgents={activeAgents} orgId={orgId} toast={toast} onDone={() => setTab('leads')} />}
        {tab === 'team' && <Team role={role} orgId={orgId} agents={agents} refresh={fetchAgents} toast={toast} />}
        {tab === 'my' && <LeadsTable isManager={false} userId={userId} agents={[]} activeAgents={[]} preset={{ view: 'followups' }} toast={toast} />}
        {tab === 'mycalls' && <MyCalls userId={userId} />}
      </div>
      <Toast toast={toastState} />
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
    const due30 = E >= T ? base().gte('reg_mmdd', T).lte('reg_mmdd', E) : base().or(`reg_mmdd.gte.${T},reg_mmdd.lte.${E}`)
    try {
      const [total, unassigned, fresh, due, converted, callsToday] = await Promise.all([
        cnt(base()), cnt(base().is('assigned_to', null)), cnt(base().eq('status', 'New')),
        cnt(due30.not('status', 'in', '("Converted","Already Renewed","Sold Vehicle","Wrong Number")')),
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
          hot: mine.filter(c => c.disposition === 'Interested' || c.disposition === 'Quote Sent').length,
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
      <div className="card">
        <div className="card-header"><h3>Team Performance — This Month</h3><button className="btn btn-ghost btn-sm" onClick={load}>↻ Refresh</button></div>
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
function LeadsTable({ isManager, userId, agents, activeAgents, preset, toast }) {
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
    if (f.openOnly) q = q.not('status', 'in', '("Converted","Already Renewed","Sold Vehicle","Wrong Number","Not Interested")')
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
      q = E >= T ? q.gte('reg_mmdd', T).lte('reg_mmdd', E) : q.or(`reg_mmdd.gte.${T},reg_mmdd.lte.${E}`)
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
        else all.sort((a, b) => (daysUntil(nextRenewal(a.reg_date)) ?? 9999) - (daysUntil(nextRenewal(b.reg_date)) ?? 9999))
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
      const all = await fetchAllMatching()
      const head = ['Reg No', 'Reg Date', 'Renewal Due', 'Owner Name', 'Mobile', 'Address', 'Make', 'Model', 'Variant', 'Fuel', 'Seats', 'Sale Amount', 'Engine No', 'Chassis No', 'Status', 'Last Disposition', 'Follow-up', 'Insurer', 'Quoted Premium', 'Final Premium', 'Policy No', 'Assigned To', 'Batch', 'Notes']
      exportToExcel('motor_leads_' + ymd(new Date()), [head, ...all.map(r => [r.reg_no, r.reg_date, r.reg_date ? ymd(nextRenewal(r.reg_date)) : '', r.owner_name, r.mobile, r.address, r.make, r.model, r.variant, r.fuel_type, r.seats, r.sale_amount, r.engine_no, r.chassis_no, r.status, r.last_disposition, r.follow_up_at ? fmtDT(r.follow_up_at) : '', r.insurer, r.quoted_premium, r.final_premium, r.policy_no, r.assigned_to_name, r.batch_name, r.notes])], 'Motor Leads')
      toast(`Exported ${all.length} leads`)
    } catch (e) { toast('Export error: ' + e.message, 'error') }
  }
  const call = (lead) => {
    openTelDialer(lead.mobile)
    setLogLead(lead)
  }

  const pages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div>
      {!isManager && (
        <div className="tabs-pill" style={{ display: 'flex', gap: 6, marginBottom: 12, flexWrap: 'wrap' }}>
          {[['followups', '⏰ Follow-ups Due'], ['due', '📅 Renewal ≤ 30 days'], ['new', '🆕 Not Called'], ['all', 'All My Leads']].map(([k, l]) => (
            <button key={k} className={'btn btn-sm ' + (view === k ? 'btn-primary' : 'btn-outline')} onClick={() => setView(k)}>{l}</button>
          ))}
        </div>
      )}
      <div className="filter-bar" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12, alignItems: 'center' }}>
        <input className="form-input" style={{ maxWidth: 240 }} placeholder="Search name / mobile / reg no" value={search} onChange={e => setSearch(e.target.value)} />
        {(isManager || view === 'all') && (
          <select className="form-input" style={{ maxWidth: 170 }} value={status} onChange={e => setStatus(e.target.value)}>
            <option value="">All Statuses</option>{STATUSES.map(s => <option key={s}>{s}</option>)}
          </select>
        )}
        {(isManager || view === 'all') && (
          <select className="form-input" style={{ maxWidth: 190 }} value={win} onChange={e => setWin(e.target.value)}>
            <option value="">Any Renewal Date</option>
            {['7', '15', '30', '45', '60', '90'].map(d => <option key={d} value={d}>Renewal in {d} days</option>)}
          </select>
        )}
        {isManager && (
          <>
            <select className="form-input" style={{ maxWidth: 180 }} value={agent} onChange={e => setAgent(e.target.value)}>
              <option value="">All Agents</option><option value="none">— Unassigned —</option>
              {agents.map(a => <option key={a.id} value={a.id}>{a.full_name}{a.status === 'inactive' ? ' (inactive)' : ''}</option>)}
            </select>
            <select className="form-input" style={{ maxWidth: 200 }} value={batch} onChange={e => setBatch(e.target.value)}>
              <option value="">All Uploads</option>{batches.map(b => <option key={b}>{b}</option>)}
            </select>
          </>
        )}
        <button className="btn btn-ghost btn-sm" onClick={load}>↻</button>
        {isManager && <button className="btn btn-outline btn-sm" onClick={exportXlsx}>⬇ Export</button>}
        {isManager && <button className="btn btn-primary btn-sm" onClick={() => setShowDistribute(true)}>⇄ Distribute Unassigned</button>}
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

      <div className="table-container" style={{ overflowX: 'auto' }}>
        <table>
          <thead><tr>
            {isManager && <th style={{ width: 30 }}><input type="checkbox" checked={allOnPage} onChange={togglePage} /></th>}
            <th>Owner</th><th>Mobile</th><th>Vehicle</th><th>Reg No</th><th>Renewal Due</th><th>Status</th><th>Follow-up</th>
            {isManager && <th>Agent</th>}
            <th></th>
          </tr></thead>
          <tbody>
            {!loading && rows.length === 0 && <tr><td colSpan={10} style={{ textAlign: 'center', color: '#64748B', padding: 30 }}>No leads here.</td></tr>}
            {rows.map(r => {
              const overdue = r.follow_up_at && new Date(r.follow_up_at) < new Date()
              return (
                <tr key={r.id}>
                  {isManager && <td><input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} /></td>}
                  <td style={{ fontWeight: 600, cursor: 'pointer' }} onClick={() => setOpenLead(r)}>{r.owner_name || '—'}<div style={{ fontSize: 11, color: '#94A3B8', fontWeight: 400 }}>{r.batch_name || ''}</div></td>
                  <td>{r.mobile || '—'}</td>
                  <td>{[r.make, r.model].filter(Boolean).join(' ') || '—'}<div style={{ fontSize: 11, color: '#94A3B8' }}>{[r.variant, r.fuel_type].filter(Boolean).join(' · ')}</div></td>
                  <td style={{ whiteSpace: 'nowrap' }}>{r.reg_no || '—'}</td>
                  <td><RenewalBadge regDate={r.reg_date} /></td>
                  <td><StatusPill s={r.status} /></td>
                  <td style={{ fontSize: 12, color: overdue ? '#DC2626' : '#475569', fontWeight: overdue ? 700 : 400 }}>{r.follow_up_at ? fmtDT(r.follow_up_at) : '—'}</td>
                  {isManager && <td style={{ fontSize: 12.5 }}>{r.assigned_to_name || <span style={{ color: '#DC2626' }}>Unassigned</span>}</td>}
                  <td style={{ whiteSpace: 'nowrap' }}>
                    {r.mobile && <button className="btn btn-success btn-sm" onClick={() => call(r)} title="Call & log">📞</button>}{' '}
                    <button className="btn btn-ghost btn-sm" onClick={() => setOpenLead(r)} title="View">👁</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'flex-end', marginTop: 10, fontSize: 13 }}>
        <select className="form-input" style={{ maxWidth: 90 }} value={pageSize} onChange={e => setPageSize(Number(e.target.value))}>{PAGE_SIZES.map(n => <option key={n} value={n}>{n}/page</option>)}</select>
        <button className="btn btn-ghost btn-sm" disabled={page === 0} onClick={() => setPage(p => p - 1)}>‹ Prev</button>
        <span>Page {page + 1} of {pages}</span>
        <button className="btn btn-ghost btn-sm" disabled={page + 1 >= pages} onClick={() => setPage(p => p + 1)}>Next ›</button>
      </div>

      {openLead && <LeadDrawer lead={openLead} isManager={isManager} activeAgents={activeAgents} toast={toast} onClose={() => setOpenLead(null)} onChanged={() => { setOpenLead(null); load() }} onCall={l => { setOpenLead(null); call(l) }} />}
      {logLead && <LogCallModal lead={logLead} userId={userId} toast={toast} onClose={() => setLogLead(null)} onSaved={() => { setLogLead(null); load() }} />}
      {showDistribute && <DistributeModal activeAgents={activeAgents} toast={toast} onClose={() => setShowDistribute(false)} onDone={() => { setShowDistribute(false); load() }} />}
    </div>
  )
}

// ═══ Lead detail drawer ════════════════════════════════════════════════════
function LeadDrawer({ lead, isManager, activeAgents, toast, onClose, onChanged, onCall }) {
  const [calls, setCalls] = useState(null)
  const [edit, setEdit] = useState({ status: lead.status, assigned_to: lead.assigned_to || '', insurer: lead.insurer || '', quoted_premium: lead.quoted_premium ?? '', final_premium: lead.final_premium ?? '', policy_no: lead.policy_no || '' })
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    supabase.from('motor_calls').select('*, agent:agent_id(full_name)').eq('motor_lead_id', lead.id).order('created_at', { ascending: false })
      .then(({ data, error }) => { if (error) toast(error.message, 'error'); setCalls(data || []) })
  }, [lead.id])
  const save = async () => {
    setSaving(true)
    const patch = { status: edit.status, insurer: clean(edit.insurer), quoted_premium: toNum(edit.quoted_premium), final_premium: toNum(edit.final_premium), policy_no: clean(edit.policy_no) }
    if (isManager) patch.assigned_to = edit.assigned_to || null
    const { error } = await supabase.from('motor_leads').update(patch).eq('id', lead.id)
    setSaving(false)
    if (error) { toast('Save failed: ' + error.message, 'error'); return }
    toast('Lead updated'); onChanged()
  }
  const renewal = nextRenewal(lead.reg_date)
  const info = [
    ['Reg No', lead.reg_no], ['Reg Date', fmtYmd(lead.reg_date)], ['Renewal Due', renewal ? `${fmtD(renewal)} (${daysUntil(renewal)} days)` : '—'],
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
          <div>{lead.mobile && <button className="btn btn-success btn-sm" onClick={() => onCall(lead)}>📞 Call</button>} <button className="btn btn-ghost btn-sm" onClick={onClose}>✕</button></div>
        </div>
        <div style={{ padding: '16px 20px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 16px' }}>
            {info.map(([k, v]) => <div key={k}><div className="form-label" style={{ marginBottom: 2 }}>{k}</div><div style={{ fontSize: 13.5 }}>{v || '—'}</div></div>)}
            <div style={{ gridColumn: '1/-1' }}><div className="form-label" style={{ marginBottom: 2 }}>Address</div><div style={{ fontSize: 13.5 }}>{lead.address || '—'}</div></div>
          </div>
          <div className="divider" style={{ margin: '16px 0', borderTop: '1px solid #E2E8F0' }} />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
            <div><label className="form-label">Status</label><select className="form-input" value={edit.status} onChange={e => setEdit({ ...edit, status: e.target.value })}>{STATUSES.map(s => <option key={s}>{s}</option>)}</select></div>
            {isManager && <div><label className="form-label">Assigned To</label><select className="form-input" value={edit.assigned_to} onChange={e => setEdit({ ...edit, assigned_to: e.target.value })}><option value="">— Unassigned —</option>{activeAgents.map(a => <option key={a.id} value={a.id}>{a.full_name}</option>)}{lead.assigned_to && !activeAgents.some(a => a.id === lead.assigned_to) && <option value={lead.assigned_to}>{lead.assigned_to_name}</option>}</select></div>}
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
const FINAL_STATUSES = ['Converted']
function defaultFollowUp() { const d = new Date(Date.now() + 2 * 3600000); d.setMinutes(0, 0, 0); return toLocalInput(d) }
function toLocalInput(d) { return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}` }

function LogCallModal({ lead, userId, toast, onClose, onSaved }) {
  const saved = (() => { try { const d = JSON.parse(localStorage.getItem(draftKey(userId)) || 'null'); return d?.leadId === lead.id ? d.form : null } catch (_) { return null } })()
  const [form, setForm] = useState(saved || { disposition: '', notes: '', follow_up: '', insurer: lead.insurer || '', quoted_premium: lead.quoted_premium ?? '', final_premium: lead.final_premium ?? '', policy_no: lead.policy_no || '' })
  const [saving, setSaving] = useState(false)
  useEffect(() => { try { localStorage.setItem(draftKey(userId), JSON.stringify({ leadId: lead.id, form })) } catch (_) { } }, [form])
  const close = () => { try { localStorage.removeItem(draftKey(userId)) } catch (_) { } onClose() }
  const disp = DISPOSITIONS.find(d => d.label === form.disposition)
  const needsFollowUp = ['Callback', 'Interested', 'Quote Sent'].includes(form.disposition)

  const save = async () => {
    if (!disp) { toast('Pick a disposition', 'error'); return }
    if (form.disposition === 'Callback' && !form.follow_up) { toast('Set a callback time', 'error'); return }
    setSaving(true)
    const followISO = needsFollowUp && form.follow_up ? new Date(form.follow_up).toISOString() : null
    const now = new Date()
    const stamp = `[${now.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })} (${form.disposition})]`
    const { error: e1 } = await supabase.from('motor_calls').insert([{ motor_lead_id: lead.id, agent_id: userId, disposition: form.disposition, notes: clean(form.notes), follow_up_at: followISO }])
    if (e1) { setSaving(false); toast('Could not log call: ' + e1.message, 'error'); return }
    const patch = {
      // A converted lead keeps "Converted" unless the manager changes it
      status: FINAL_STATUSES.includes(lead.status) && !FINAL_STATUSES.includes(disp.status) ? lead.status : disp.status,
      last_disposition: form.disposition, last_called_at: now.toISOString(), follow_up_at: followISO,
      insurer: clean(form.insurer), quoted_premium: toNum(form.quoted_premium), final_premium: toNum(form.final_premium), policy_no: clean(form.policy_no),
    }
    if (clean(form.notes)) patch.notes = (lead.notes ? lead.notes + '\n' : '') + `${stamp}: ${form.notes.trim()}`
    const { error: e2 } = await supabase.from('motor_leads').update(patch).eq('id', lead.id)
    setSaving(false)
    if (e2) { toast('Call logged, but lead update failed: ' + e2.message, 'error'); return }
    try { localStorage.removeItem(draftKey(userId)) } catch (_) { }
    toast('Call logged'); onSaved()
  }

  return (
    <div className="modal-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.5)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}>
      <div className="modal" style={{ background: 'white', borderRadius: 14, width: 'min(520px,100%)', maxHeight: '92vh', overflowY: 'auto' }}>
        <div className="modal-header" style={{ padding: '14px 18px', borderBottom: '1px solid #E2E8F0', display: 'flex', justifyContent: 'space-between' }}>
          <div><b>Log Call — {lead.owner_name || lead.mobile}</b><div style={{ fontSize: 12, color: '#64748B' }}>{[lead.make, lead.model, lead.reg_no].filter(Boolean).join(' · ')}</div></div>
          <button className="btn btn-ghost btn-sm" onClick={close}>✕</button>
        </div>
        <div className="modal-body" style={{ padding: 18 }}>
          <label className="form-label">Disposition *</label>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }}>
            {DISPOSITIONS.map(d => (
              <button key={d.label} type="button" onClick={() => setForm(f => ({ ...f, disposition: d.label, follow_up: ['Callback', 'Interested', 'Quote Sent'].includes(d.label) ? (f.follow_up || defaultFollowUp()) : '' }))}
                style={{ border: `1.5px solid ${d.color}`, background: form.disposition === d.label ? d.color : 'white', color: form.disposition === d.label ? 'white' : d.color, borderRadius: 18, padding: '5px 12px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}>{d.label}</button>
            ))}
          </div>
          {needsFollowUp && <div style={{ marginBottom: 10 }}><label className="form-label">Follow-up {form.disposition === 'Callback' ? '*' : ''}</label><input type="datetime-local" className="form-input" value={form.follow_up} onChange={e => setForm({ ...form, follow_up: e.target.value })} /></div>}
          {['Interested', 'Quote Sent', 'Converted'].includes(form.disposition) && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginBottom: 10 }}>
              <div><label className="form-label">Insurer</label><input className="form-input" value={form.insurer} onChange={e => setForm({ ...form, insurer: e.target.value })} /></div>
              <div><label className="form-label">Quoted Premium ₹</label><input className="form-input" inputMode="numeric" value={form.quoted_premium} onChange={e => setForm({ ...form, quoted_premium: e.target.value })} /></div>
              {form.disposition === 'Converted' && <>
                <div><label className="form-label">Final Premium ₹</label><input className="form-input" inputMode="numeric" value={form.final_premium} onChange={e => setForm({ ...form, final_premium: e.target.value })} /></div>
                <div><label className="form-label">Policy No</label><input className="form-input" value={form.policy_no} onChange={e => setForm({ ...form, policy_no: e.target.value })} /></div>
              </>}
            </div>
          )}
          <label className="form-label">Notes</label>
          <textarea className="form-input" rows={3} value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} placeholder="What did the customer say?" />
        </div>
        <div className="modal-footer" style={{ padding: '12px 18px', borderTop: '1px solid #E2E8F0', display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-ghost" onClick={close}>Cancel</button>
          <button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save Call'}</button>
        </div>
      </div>
    </div>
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
        const { data, error } = await supabase.from('motor_leads').select('id,reg_date').is('assigned_to', null).eq('status', 'New')
          .order('created_at', { ascending: order === 'oldest' }).order('id').range(from, from + 999)
        if (error) throw error
        pool = pool.concat(data || [])
        if (!data || data.length < 1000) break
        from += 1000
      }
      if (order === 'renewal') pool.sort((a, b) => (daysUntil(nextRenewal(a.reg_date)) ?? 9999) - (daysUntil(nextRenewal(b.reg_date)) ?? 9999))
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
                    <td>{r.reg_date ? fmtD(nextRenewal(r.reg_date)) : '—'}</td><td>{r.owner_name || '—'}</td>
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
            {(check.invalid.length + check.dupDb.length + check.dupSheet.length) > 0 && <button className="btn btn-outline btn-sm" style={{ marginBottom: 12 }} onClick={downloadRejected}>⬇ Download skipped rows</button>}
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
            <h3 style={{ marginTop: 0 }}>✅ Upload finished</h3>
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
      if (error || !u?.id) throw new Error(error?.message || data?.error || 'Could not create login')
      const { error: pe } = await supabase.from('profiles').insert([{ id: u.id, full_name: form.full_name.trim(), email: form.email.trim(), mobile: form.mobile.trim() || null, role: form.role, status: 'active', department: 'Motor Insurance', org_id: orgId }])
      if (pe) throw new Error('Login created but profile failed: ' + pe.message)
      alert(`✅ ${form.role === 'motor_manager' ? 'Motor manager' : 'Motor agent'} created\nEmail: ${form.email.trim()}\nPassword: Capital@123\nAsk them to change it after first login.`)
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
function MyCalls({ userId }) {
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
        <Stat label="Interested (Month)" value={count(calls, 'Interested') + count(calls, 'Quote Sent')} color="#7C3AED" />
        <Stat label="Converted (Month)" value={count(calls, 'Converted')} color="#16A34A" />
      </div>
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
