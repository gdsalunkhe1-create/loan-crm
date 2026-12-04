import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { supabase } from '../supabase'
import { openTelDialer } from '../utils/clickToCall'
import DateRangeFilter from './DateRangeFilter'
import { IconSearch, IconPhone, IconNote, IconUserPlus, IconRefresh, IconUsersGroup } from '@tabler/icons-react'

// ─────────────────────────────────────────────────────────────────────────────
// Partner Applications: website sign-ups from would-be agents (partner_applications)
// and customer enquiries (customer_enquiries). Visible to admin / manager /
// team_leader. RLS scopes every read to the user's org; updates are allowed for
// those same three roles.
// ─────────────────────────────────────────────────────────────────────────────

export const PARTNER_ROLES = ['admin', 'manager', 'team_leader']

const PAGE = 1000

const APP_STATUSES = ['applied', 'called', 'interested', 'kyc', 'training', 'certified', 'active', 'not_interested', 'rejected']
const ENQ_STATUSES = ['new', 'contacted', 'converted_to_lead', 'not_interested', 'closed']

const STATUS_BADGE = {
  applied: 'badge-blue', new: 'badge-blue',
  called: 'badge-yellow', contacted: 'badge-yellow', interested: 'badge-yellow',
  kyc: 'badge-purple', training: 'badge-purple', certified: 'badge-purple',
  active: 'badge-green', converted_to_lead: 'badge-green',
  not_interested: 'badge-gray', closed: 'badge-gray', rejected: 'badge-red',
}

const TABS = {
  applications: {
    label: 'Agent applications',
    table: 'partner_applications',
    statuses: APP_STATUSES,
    newStatus: 'applied',
    extraHeader: 'Occupation',
  },
  enquiries: {
    label: 'Customer enquiries',
    table: 'customer_enquiries',
    statuses: ENQ_STATUSES,
    newStatus: 'new',
    extraHeader: 'Product',
  },
}

// Fired after this page changes a status, so the nav badge recounts without
// waiting for the next INSERT.
const BADGE_REFRESH_EVENT = 'partner-badge-refresh'

const prettyStatus = s => (s || '').replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase())
const last10 = m => String(m || '').replace(/\D/g, '').slice(-10)

const fmtDate = iso => {
  if (!iso) return '—'
  return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

// Same stamp format as the leads Note button: [dd/mm/yyyy hh:mm - Name]: text
const stampNote = (existing, text, author) => {
  const now = new Date()
  const p = n => String(n).padStart(2, '0')
  const stamp = `[${p(now.getDate())}/${p(now.getMonth() + 1)}/${now.getFullYear()} ${p(now.getHours())}:${p(now.getMinutes())} - ${author || 'User'}]`
  const entry = `${stamp}: ${text.trim()}`
  return existing ? existing + '\n' + entry : entry
}

// Fetch every row in 1000-row batches; never rely on the default 1000-row cap.
async function fetchAllRows(build) {
  let all = []
  let from = 0
  while (true) {
    const { data, error } = await build().range(from, from + PAGE - 1)
    if (error) return { data: all, error }
    if (!data || data.length === 0) break
    all = all.concat(data)
    if (data.length < PAGE) break
    from += PAGE
  }
  return { data: all, error: null }
}

// ─────────────────────────────────────────────────────────────────────────────
// Nav badge: count of new applications (applied) + new enquiries (new).
// Refreshed by realtime INSERTs on both tables (debounced) and by this page's
// own status changes.
// ─────────────────────────────────────────────────────────────────────────────
export function usePartnerBadgeCount(enabled, orgId) {
  const [count, setCount] = useState(0)
  const timerRef = useRef(null)

  const refresh = useCallback(async () => {
    if (!enabled) return
    const [a, e] = await Promise.all([
      supabase.from('partner_applications').select('id', { count: 'exact', head: true }).eq('status', 'applied'),
      supabase.from('customer_enquiries').select('id', { count: 'exact', head: true }).eq('status', 'new'),
    ])
    if (a.error || e.error) { console.error('[PartnerBadge] count failed', a.error || e.error); return }
    setCount((a.count || 0) + (e.count || 0))
  }, [enabled])

  useEffect(() => {
    if (!enabled) { setCount(0); return }
    refresh()
    const debounced = () => {
      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(refresh, 1000)
    }
    const filter = orgId ? { filter: `org_id=eq.${orgId}` } : {}
    const ch = supabase
      .channel('partner-badge-' + (orgId || 'org'))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'partner_applications', ...filter }, debounced)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'customer_enquiries', ...filter }, debounced)
      .subscribe()
    window.addEventListener(BADGE_REFRESH_EVENT, debounced)
    return () => {
      clearTimeout(timerRef.current)
      window.removeEventListener(BADGE_REFRESH_EVENT, debounced)
      supabase.removeChannel(ch)
    }
  }, [enabled, orgId, refresh])

  return count
}

// ─────────────────────────────────────────────────────────────────────────────
export default function PartnerApplications({ userId, orgId, userName }) {
  const [tab, setTab] = useState('applications')
  const [rows, setRows] = useState({ applications: [], enquiries: [] })
  const [loaded, setLoaded] = useState({ applications: false, enquiries: false })
  const [loading, setLoading] = useState(false)
  const [users, setUsers] = useState([])

  const [search, setSearch] = useState('')
  const [filterStatus, setFilterStatus] = useState('')
  const [filterCity, setFilterCity] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const [noteRow, setNoteRow] = useState(null)
  const [noteText, setNoteText] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [toast, setToast] = useState(null)
  const toastTimer = useRef(null)

  const cfg = TABS[tab]

  const showToast = (msg, type = 'success') => {
    clearTimeout(toastTimer.current)
    setToast({ msg, type })
    toastTimer.current = setTimeout(() => setToast(null), type === 'error' ? 6000 : 3500)
  }
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const fetchTab = useCallback(async (key) => {
    setLoading(true)
    const { data, error } = await fetchAllRows(() =>
      supabase.from(TABS[key].table).select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
    )
    setLoading(false)
    if (error) { showToast('Could not load ' + TABS[key].label.toLowerCase() + ': ' + error.message, 'error'); return }
    setRows(prev => ({ ...prev, [key]: data }))
    setLoaded(prev => ({ ...prev, [key]: true }))
  }, [])

  useEffect(() => { if (!loaded[tab]) fetchTab(tab) }, [tab, loaded, fetchTab])

  useEffect(() => {
    if (!orgId) return
    ;(async () => {
      const { data, error } = await fetchAllRows(() =>
        supabase.from('profiles').select('id,full_name,role').eq('org_id', orgId).order('full_name')
      )
      if (error) console.error('[PartnerApplications] profiles load failed', error)
      setUsers(data || [])
    })()
  }, [orgId])

  // New rows arriving while the page is open go straight to the top of their list.
  useEffect(() => {
    const filter = orgId ? { filter: `org_id=eq.${orgId}` } : {}
    const add = key => payload => {
      const row = payload.new
      if (!row?.id) return
      setRows(prev => prev[key].some(r => r.id === row.id) ? prev : { ...prev, [key]: [row, ...prev[key]] })
    }
    const ch = supabase
      .channel('partner-page-' + (orgId || 'org'))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'partner_applications', ...filter }, add('applications'))
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'customer_enquiries', ...filter }, add('enquiries'))
      .subscribe()
    return () => { supabase.removeChannel(ch) }
  }, [orgId])

  // Reset filters when switching tabs (status sets differ between the two).
  const switchTab = key => {
    setTab(key); setFilterStatus(''); setFilterCity(''); setSearch('')
  }

  const list = rows[tab]
  const cities = useMemo(
    () => [...new Set(list.map(r => (r.city || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b)),
    [list]
  )
  const nameOf = id => users.find(u => u.id === id)?.full_name

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    const qDigits = q.replace(/\D/g, '')
    const fromTs = dateFrom ? new Date(dateFrom + 'T00:00:00').getTime() : null
    const toTs = dateTo ? new Date(dateTo + 'T23:59:59.999').getTime() : null
    return list.filter(r => {
      if (filterStatus && r.status !== filterStatus) return false
      if (filterCity && (r.city || '').trim().toLowerCase() !== filterCity.toLowerCase()) return false
      const t = new Date(r.created_at).getTime()
      if (fromTs !== null && t < fromTs) return false
      if (toTs !== null && t > toTs) return false
      if (q) {
        const nameHit = (r.full_name || '').toLowerCase().includes(q)
        const mobileHit = qDigits.length > 0 && String(r.mobile || '').replace(/\D/g, '').includes(qDigits)
        if (!nameHit && !mobileHit) return false
      }
      return true
    })
  }, [list, search, filterStatus, filterCity, dateFrom, dateTo])

  // Optimistic update with updated_at stamped; reverts on failure.
  const patchRow = async (row, patch, okMsg) => {
    const key = tab
    const before = row
    const optimistic = { ...row, ...patch, updated_at: new Date().toISOString() }
    setRows(prev => ({ ...prev, [key]: prev[key].map(r => r.id === row.id ? optimistic : r) }))
    const { data, error } = await supabase.from(TABS[key].table).update(patch).eq('id', row.id).select('id')
    if (error || !data || data.length === 0) {
      setRows(prev => ({ ...prev, [key]: prev[key].map(r => r.id === row.id ? before : r) }))
      showToast('Update failed: ' + (error?.message || 'no permission to update this row'), 'error')
      return false
    }
    if ('status' in patch) window.dispatchEvent(new Event(BADGE_REFRESH_EVENT))
    if (okMsg) showToast(okMsg)
    return true
  }

  const saveNote = async () => {
    if (!noteRow || !noteText.trim()) return
    const updated = stampNote(noteRow.notes, noteText, userName)
    const ok = await patchRow(noteRow, { notes: updated }, 'Note saved for ' + noteRow.full_name)
    if (ok) { setNoteRow(null); setNoteText('') }
  }

  const linkEnquiry = (row, leadId, msg) =>
    patchRow(row, { status: 'converted_to_lead', lead_id: leadId }, msg)

  const convertToLead = async row => {
    if (busyId) return
    if (!orgId) { showToast('Your profile has no organisation; cannot create a lead.', 'error'); return }
    const mob = last10(row.mobile)
    if (mob.length !== 10) { showToast('Mobile number looks invalid: ' + row.mobile, 'error'); return }
    setBusyId(row.id)
    try {
      // Duplicate check: any lead in this org with the same 10-digit mobile.
      const { data: existing, error: dupErr } = await supabase
        .from('leads')
        .select('id,full_name,status,assigned_to_name,archived')
        .eq('org_id', orgId)
        .like('mobile', '%' + mob)
        .limit(5)
      if (dupErr) { showToast('Duplicate check failed: ' + dupErr.message, 'error'); return }
      if (existing && existing.length > 0) {
        const l = existing.find(x => !x.archived) || existing[0]
        const who = l.assigned_to_name ? ', assigned to ' + l.assigned_to_name : ', unassigned'
        const ok = window.confirm(
          `A lead with mobile ${mob} already exists: ${l.full_name || '(no name)'} (${l.status || 'New'}${who}${l.archived ? ', archived' : ''}).\n\n` +
          'No new lead will be created.\n\nPress OK to link this enquiry to that existing lead and mark it converted, or Cancel to leave it as is.'
        )
        if (ok) await linkEnquiry(row, l.id, 'Enquiry linked to existing lead ' + (l.full_name || mob))
        else showToast('Duplicate mobile: lead not created', 'warning')
        return
      }

      const notesParts = [
        'Converted from website enquiry.',
        row.product ? 'Product: ' + row.product + '.' : '',
        row.note ? 'Customer note: ' + row.note : '',
        row.ref_code ? 'Ref code: ' + row.ref_code : '',
      ].filter(Boolean).join(' ')
      const nowIso = new Date().toISOString()
      const assignee = row.assigned_to || null
      const { data: lead, error: insErr } = await supabase
        .from('leads')
        .insert([{
          full_name: row.full_name,
          mobile: mob,
          city: row.city || null,
          loan_type: row.product || null,
          notes: stampNote(row.notes ? row.notes : '', notesParts, userName),
          status: 'New',
          lead_temperature: 'Cold',
          source: 'Website Enquiry',
          assigned_to: assignee,
          assigned_to_name: assignee ? (nameOf(assignee) || null) : null,
          assigned_at: assignee ? nowIso : null,
          org_id: orgId,
        }])
        .select('id')
        .single()
      if (insErr) {
        if (insErr.code === '23505') showToast('This agent already has a lead with mobile ' + mob + '. Not duplicated.', 'warning')
        else showToast('Lead not created: ' + insErr.message, 'error')
        return
      }
      const linked = await linkEnquiry(row, lead.id, 'Lead created for ' + row.full_name)
      if (!linked) showToast('Lead was created, but the enquiry could not be marked converted. Refresh and retry linking.', 'error')
    } finally {
      setBusyId(null)
    }
  }

  const callNumber = mobile => { if (mobile) openTelDialer(mobile) }

  const newCount = list.filter(r => r.status === cfg.newStatus).length
  const filtersOn = filterStatus || filterCity || search || dateFrom || dateTo

  const selStyle = { padding: '5px 8px', fontSize: 12, borderRadius: 6, border: '1px solid var(--border)', background: 'var(--surface)', maxWidth: 160 }

  return (
    <div>
      <div className="page-header">
        <div>
          <h1><IconUsersGroup size={20} /> Partner Applications</h1>
          <p>{list.length} {cfg.label.toLowerCase()} · {newCount} {prettyStatus(cfg.newStatus).toLowerCase()}</p>
        </div>
        <button className="btn btn-outline btn-sm" onClick={() => fetchTab(tab)} disabled={loading}>
          <IconRefresh size={14} /> {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      <div className="page-body">
        <div className="tabs">
          {Object.entries(TABS).map(([key, t]) => (
            <button key={key} className={'tab' + (tab === key ? ' active' : '')} onClick={() => switchTab(key)}>
              {t.label}
            </button>
          ))}
        </div>

        <div className="filter-bar">
          <div className="search-bar" style={{ flex: '1 1 220px', minWidth: 200 }}>
            <IconSearch size={15} />
            <input className="form-input" placeholder="Search name or mobile" value={search} onChange={e => setSearch(e.target.value)} />
          </div>
          <select className="form-input" style={{ width: 170 }} value={filterStatus} onChange={e => setFilterStatus(e.target.value)}>
            <option value="">All statuses</option>
            {cfg.statuses.map(s => <option key={s} value={s}>{prettyStatus(s)}</option>)}
          </select>
          <select className="form-input" style={{ width: 160 }} value={filterCity} onChange={e => setFilterCity(e.target.value)}>
            <option value="">All cities</option>
            {cities.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <DateRangeFilter from={dateFrom} to={dateTo} onChange={(f, t) => { setDateFrom(f); setDateTo(t) }} />
          {filtersOn && (
            <button className="btn btn-ghost btn-sm" onClick={() => { setSearch(''); setFilterStatus(''); setFilterCity(''); setDateFrom(''); setDateTo('') }}>
              Clear
            </button>
          )}
        </div>

        <div className="table-container" style={{ overflowX: 'auto' }}>
          {loading && !loaded[tab] ? (
            <div className="empty-state"><div className="spinner" style={{ margin: '0 auto' }} /></div>
          ) : filtered.length === 0 ? (
            <div className="empty-state">
              <h3>No {cfg.label.toLowerCase()} found</h3>
              <p>{filtersOn ? 'Try clearing the filters.' : 'New submissions from the website will appear here.'}</p>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Name</th><th>Mobile</th><th>City</th><th>{cfg.extraHeader}</th><th>Ref code</th>
                  <th>Status</th><th>Assigned to</th><th>Created</th><th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map(r => {
                  const extra = tab === 'applications'
                    ? [r.occupation, Array.isArray(r.products) && r.products.length ? r.products.join(', ') : null].filter(Boolean).join(' · ')
                    : r.product
                  const converted = tab === 'enquiries' && (r.status === 'converted_to_lead' || r.lead_id)
                  return (
                    <tr key={r.id}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.full_name || '—'}</div>
                        {r.email && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.email}</div>}
                        {r.notes && <div style={{ fontSize: 10, color: '#059669', fontWeight: 600, marginTop: 1 }}>📝 Has notes</div>}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button className="btn btn-ghost btn-sm" style={{ padding: '3px 6px', color: 'var(--primary)', fontWeight: 600 }}
                          title="Call" onClick={() => callNumber(r.mobile)}>
                          <IconPhone size={13} /> {r.mobile}
                        </button>
                      </td>
                      <td>{r.city || '—'}</td>
                      <td style={{ maxWidth: 200 }}>{extra || '—'}</td>
                      <td>{r.ref_code || '—'}</td>
                      <td>
                        <span className={'badge ' + (STATUS_BADGE[r.status] || 'badge-gray')} style={{ marginBottom: 4 }}>{prettyStatus(r.status)}</span>
                        <div>
                          <select style={selStyle} value={r.status || ''} onChange={e => patchRow(r, { status: e.target.value })}>
                            {cfg.statuses.map(s => (
                              <option key={s} value={s} disabled={s === 'converted_to_lead' && !r.lead_id}>{prettyStatus(s)}</option>
                            ))}
                          </select>
                        </div>
                      </td>
                      <td>
                        <select style={selStyle} value={r.assigned_to || ''}
                          onChange={e => patchRow(r, { assigned_to: e.target.value || null }, e.target.value ? 'Assigned to ' + (nameOf(e.target.value) || 'user') : 'Unassigned')}>
                          <option value="">Unassigned</option>
                          {r.assigned_to && !users.some(u => u.id === r.assigned_to) && <option value={r.assigned_to}>(unknown user)</option>}
                          {users.map(u => <option key={u.id} value={u.id}>{u.full_name || u.id}</option>)}
                        </select>
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>{fmtDate(r.created_at)}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <button className="btn btn-outline btn-sm" onClick={() => { setNoteRow(r); setNoteText('') }}>
                            <IconNote size={13} /> Note
                          </button>
                          {tab === 'enquiries' && (
                            converted
                              ? <span className="badge badge-green">Lead created</span>
                              : <button className="btn btn-primary btn-sm" disabled={busyId === r.id} onClick={() => convertToLead(r)}>
                                  <IconUserPlus size={13} /> {busyId === r.id ? 'Converting…' : 'Convert to lead'}
                                </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {noteRow && (
        <div className="modal-overlay" onClick={() => setNoteRow(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <div className="modal-header">
              <h3>Notes: {noteRow.full_name}</h3>
              <button className="btn btn-ghost btn-sm" onClick={() => setNoteRow(null)}>✕</button>
            </div>
            <div className="modal-body">
              {tab === 'enquiries' && noteRow.note && (
                <div className="info-box info-box-blue" style={{ marginBottom: 12, fontSize: 13 }}>
                  <strong>Customer's message:</strong> {noteRow.note}
                </div>
              )}
              {tab === 'applications' && (noteRow.hours || noteRow.has_posp) && (
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10 }}>
                  {noteRow.hours && <>Hours: <strong>{noteRow.hours}</strong> </>}
                  {noteRow.has_posp && <>· POSP: <strong>{noteRow.has_posp}</strong></>}
                </div>
              )}
              <div style={{ fontSize: 13, whiteSpace: 'pre-wrap', lineHeight: 1.5, background: '#F8FAFC', border: '1px solid var(--border)', borderRadius: 8, padding: 10, maxHeight: 220, overflowY: 'auto', marginBottom: 12, color: noteRow.notes ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                {noteRow.notes || 'No notes yet.'}
              </div>
              <textarea className="form-input" rows={3} value={noteText} autoFocus
                onChange={e => setNoteText(e.target.value)} placeholder="Add a note…" />
            </div>
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setNoteRow(null)}>Cancel</button>
              <button className="btn btn-primary" disabled={!noteText.trim()} onClick={saveNote}>Save Note</button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={'toast toast-' + toast.type}>{toast.msg}</div>}
    </div>
  )
}
