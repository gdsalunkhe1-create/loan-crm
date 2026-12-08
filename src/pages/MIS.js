// MIS.js — Monthly MIS (login / disbursement register) for CALL-Q PRO
// Separate from leads / "Disbursed" lead stage: this is the bank-login register
// that used to live in the yearly MIS Excel files.
//
// Admin / manager : every column, add / edit / delete, Excel import, TME→agent linking, export.
// Agent / TL      : only their own rows, only 13 columns (via RPC get_my_mis), filters + export.
// Data: public.mis_entries (org-scoped RLS, admin/manager only) + rpc get_my_mis() for agents.
// Usage in Dashboard.js: <MIS userRole={role} userId={profile?.id} />

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { supabase } from '../supabase';

// ─── column definitions ─────────────────────────────────────────────────────
const AGENT_COLS = [
  { k: 'entry_date', l: 'DATE', t: 'date' },
  { k: 'app_id', l: 'APP ID' },
  { k: 'name', l: 'NAME' },
  { k: 'mobile', l: 'MOB' },
  { k: 'dob', l: 'DOB', t: 'date' },
  { k: 'salary', l: 'SALARY', t: 'amt' },
  { k: 'company_name', l: 'COMPANY NAME' },
  { k: 'tme', l: 'TME' },
  { k: 'tl', l: 'TL' },
  { k: 'bank', l: 'BANK' },
  { k: 'field', l: 'FIELD', t: 'status' },
  { k: 'login_amt', l: 'LOGIN AMT', t: 'amt' },
  { k: 'disb_amt', l: 'DISB', t: 'amt' },
];
const ADMIN_COLS = [
  { k: 'entry_date', l: 'DATE', t: 'date' },
  { k: 'location', l: 'LOCATION' },
  { k: 'app_id', l: 'APP ID / LOS' },
  { k: 'name', l: 'NAME' },
  { k: 'mobile', l: 'MOB' },
  { k: 'dob', l: 'DOB', t: 'date' },
  { k: 'salary', l: 'SALARY', t: 'amt' },
  { k: 'company_name', l: 'COMPANY NAME' },
  { k: 'company_cat', l: 'COMPANY CAT' },
  { k: 'source', l: 'SOURCE' },
  { k: 'salary_account', l: 'SALARY ACCOUNT' },
  { k: 'tme', l: 'TME' },
  { k: 'tl', l: 'TL' },
  { k: 'bank', l: 'BANK' },
  { k: 'field', l: 'FIELD', t: 'status' },
  { k: 'login_amt', l: 'LOGIN AMT', t: 'amt' },
  { k: 'disb_amt', l: 'DISB', t: 'amt' },
  { k: 'personal_email', l: 'PERSONAL MAIL ID' },
  { k: 'revenue', l: 'REVENUE', t: 'amt' },
  { k: 'dsa', l: 'DSA' },
  { k: 'remark', l: 'REMARK' },
];
// Columns hidden in the table by default (still kept in the data, Edit form and Export).
// Each user can show them again from the "Columns" button; the choice is remembered in this browser.
const DEFAULT_HIDDEN = ['app_id', 'company_cat', 'source', 'salary_account', 'tl', 'personal_email', 'revenue', 'dsa', 'remark', '__agent'];
const AGENT_COL = { k: '__agent', l: 'CRM AGENT' };
const loadHidden = (key) => {
  try { const v = JSON.parse(window.localStorage.getItem(key)); if (Array.isArray(v)) return new Set(v); } catch (e) { /* ignore */ }
  return new Set(DEFAULT_HIDDEN);
};
const NUM_KEYS = ['salary', 'login_amt', 'disb_amt', 'revenue'];
const DATE_KEYS = ['entry_date', 'dob'];
const STATUSES = ['LOGIN', 'PENDING', 'APPROVED', 'DISB', 'REJECT', 'CANCEL', 'ABND'];

// Excel header → column key (covers every header variant seen in the 2022–2026 MIS files)
const HEADER_MAP = {
  'DATE': 'entry_date', 'LOCATION': 'location', 'LOS': 'app_id', 'APP ID': 'app_id', 'APPID': 'app_id',
  'NAME': 'name', 'MOB': 'mobile', 'MOBILE': 'mobile', 'CONTACT NUMBER': 'mobile', 'DOB': 'dob', 'SALARY': 'salary',
  'COMPANY': 'company_name', 'COMPANY NAME': 'company_name', 'COMPANY CAT': 'company_cat', 'SOURCE': 'source',
  'SALARY ACCOUNT': 'salary_account', 'TME': 'tme', 'TL': 'tl', 'BANK': 'bank', 'FIELD': 'field', 'STATUS': 'field',
  'LOGIN AMT': 'login_amt', 'DISB': 'disb_amt', 'DISB AMT': 'disb_amt', 'PERSONAL MAIL ID': 'personal_email',
  'EMAIL': 'personal_email', 'REVENUE': 'revenue', 'DSA': 'dsa', 'REMARK': 'remark', 'PENDING DOCS': 'remark',
};
const STATUS_FIX = { APPORVED: 'APPROVED', PENGING: 'PENDING', REJECTED: 'REJECT', 'ALREADY LOGIN': 'LOGIN', DISBURSED: 'DISB' };
const BANK_FIX = {
  INCREAD: 'INCRED', INCRID: 'INCRED', FINNBLE: 'FINABLE', POONWALA: 'POONAWALA', PAYSENCE: 'PAYSENSE',
  'SHRIRAM FIANNCE': 'SHRIRAM FINANCE', 'L & T': 'L&T', FULLTRON: 'FULLETRON', 'AXIS F': 'AXIS FINANCE',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// ─── helpers ────────────────────────────────────────────────────────────────
const clean = (v) => (v == null ? null : typeof v === 'string' ? (v.replace(/ /g, ' ').replace(/\s+/g, ' ').trim() || null) : v);
const toNum = (v) => {
  v = clean(v); if (v == null) return null;
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  const s = String(v).replace(/[^0-9.]/g, ''); const n = parseFloat(s);
  return isNaN(n) ? null : n;
};
const pad = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toDate = (v) => {
  v = clean(v); if (v == null) return null;
  if (v instanceof Date && !isNaN(v)) return isoOf(v);
  if (typeof v === 'number' && v > 0 && v < 80000) { const p = XLSX.SSF.parse_date_code(v); return p ? `${p.y}-${pad(p.m)}-${pad(p.d)}` : null; }
  const s = String(v);
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return `${m[1]}-${pad(m[2])}-${pad(m[3])}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (m) { const y = m[3].length === 2 ? '20' + m[3] : m[3]; return `${y}-${pad(m[2])}-${pad(m[1])}`; }
  return null;
};
const toText = (v) => {
  v = clean(v); if (v == null || v instanceof Date) return null;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(v);
  return String(v);
};
const monthFromTitle = (title) => {
  const m = String(title).match(/([A-Za-z]+)\s*[-']?\s*(\d{4})/);
  if (!m) return null; const i = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
  return i < 0 ? null : `${m[2]}-${pad(i + 1)}-01`;
};
const firstOfMonth = (iso) => (iso ? iso.slice(0, 7) + '-01' : null);
const monthLabel = (iso) => { if (!iso) return '—'; const [y, m] = iso.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' }); };
const fyOf = (iso) => { if (!iso) return ''; const [y, m] = iso.split('-').map(Number); const s = m >= 4 ? y : y - 1; return `FY ${s}-${String(s + 1).slice(2)}`; };
const fmtDate = (iso) => { if (!iso) return ''; const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }); };
const fmtAmt = (n) => (n == null || n === '' ? '' : '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 }));
const fmtCompact = (n) => {
  n = Number(n) || 0;
  if (n >= 1e7) return '₹' + (n / 1e7).toFixed(2) + 'Cr';
  if (n >= 1e5) return '₹' + (n / 1e5).toFixed(2) + 'L';
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
};
const normStatus = (f) => {
  if (!f) return null; let s = f.toUpperCase(); let extra = null;
  const m = s.match(/^(\w+)\s*\((.*)\)\s*$/); if (m) { s = m[1]; extra = m[2].trim(); }
  return { field: STATUS_FIX[s] || s, extra };
};
const firstName = (s) => (s || '').trim().split(/\s+/)[0].toUpperCase();

const C = {
  primary: '#4f46e5', primarySoft: '#eef2ff', border: '#e5e7eb', text: '#111827', muted: '#6b7280',
  green: '#059669', greenSoft: '#ecfdf5', red: '#dc2626', redSoft: '#fef2f2', amber: '#b45309', amberSoft: '#fffbeb',
  blue: '#2563eb', blueSoft: '#eff6ff', teal: '#0f766e', tealSoft: '#f0fdfa', bg: '#f9fafb',
};
const STATUS_STYLE = {
  DISB: [C.green, C.greenSoft], LOGIN: [C.blue, C.blueSoft], APPROVED: [C.teal, C.tealSoft], PENDING: [C.amber, C.amberSoft],
  REJECT: [C.red, C.redSoft], CANCEL: ['#6b7280', '#f3f4f6'], ABND: ['#6b7280', '#f3f4f6'],
};
const btn = (v = 'ghost') => ({
  padding: '7px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap',
  border: v === 'primary' ? 'none' : `1px solid ${v === 'danger' ? '#fecaca' : C.border}`,
  background: v === 'primary' ? C.primary : v === 'danger' ? C.redSoft : '#fff',
  color: v === 'primary' ? '#fff' : v === 'danger' ? C.red : C.text,
});
const inp = { padding: '7px 9px', border: `1px solid ${C.border}`, borderRadius: 8, fontSize: 13, boxSizing: 'border-box', background: '#fff' };
const lbl = { fontSize: 11, fontWeight: 600, color: C.muted, marginBottom: 3, display: 'block' };

const AMOUNT_PRESETS = [
  { id: 'all', l: 'Any amount', min: null, max: null },
  { id: 'lt5', l: '< ₹5L', min: null, max: 500000 },
  { id: '5to10', l: '₹5L – 10L', min: 500000, max: 1000000 },
  { id: '10to20', l: '₹10L – 20L', min: 1000000, max: 2000000 },
  { id: 'gt20', l: '₹20L +', min: 2000000, max: null },
  { id: 'custom', l: 'Custom…' },
];

// ─── fetch helpers (paginate past the 1000-row PostgREST cap) ───────────────
async function fetchAllPaged(build) {
  const out = []; const size = 1000;
  for (let from = 0; ; from += size) {
    const { data, error } = await build().range(from, from + size - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < size) break;
  }
  return out;
}

export default function MIS({ userRole }) {
  const role = (userRole || '').toLowerCase();
  const full = role === 'admin' || role === 'manager';
  const ALL_COLS = full ? ADMIN_COLS : AGENT_COLS;
  const colKey = `mis_hidden_cols_v1_${full ? 'admin' : 'agent'}`;
  const [hidden, setHidden] = useState(() => loadHidden(colKey));
  const [colsOpen, setColsOpen] = useState(false);
  const saveHidden = (h) => { setHidden(h); try { window.localStorage.setItem(colKey, JSON.stringify(Array.from(h))); } catch (e) { /* ignore */ } };
  const toggleCol = (k) => { const h = new Set(hidden); h.has(k) ? h.delete(k) : h.add(k); saveHidden(h); };
  const COLS = ALL_COLS.filter((c) => !hidden.has(c.k));
  const showAgentCol = full && !hidden.has('__agent');
  const pickable = full ? [...ALL_COLS, AGENT_COL] : ALL_COLS;
  const hiddenCount = pickable.filter((c) => hidden.has(c.k)).length;

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [agents, setAgents] = useState([]);
  const [toast, setToast] = useState('');
  const showToast = (m) => { setToast(m); setTimeout(() => setToast(''), 3000); };

  // filters
  const [fy, setFy] = useState('All');
  const [month, setMonth] = useState('All');
  const [bank, setBank] = useState('All');
  const [status, setStatus] = useState('All');
  const [tme, setTme] = useState('All');
  const [amtBasis, setAmtBasis] = useState('login_amt');
  const [amtPreset, setAmtPreset] = useState('all');
  const [amtMin, setAmtMin] = useState('');
  const [amtMax, setAmtMax] = useState('');
  const [search, setSearch] = useState('');
  const [view, setView] = useState('entries'); // entries | summary
  const [sort, setSort] = useState({ k: 'entry_date', dir: -1 });
  const [page, setPage] = useState(0);
  const PAGE = 50;

  // admin modals
  const [editing, setEditing] = useState(null);
  const [importOpen, setImportOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [selected, setSelected] = useState(() => new Set());

  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      await supabase.auth.getSession();
      let data;
      if (full) {
        data = await fetchAllPaged(() => supabase.from('mis_entries').select('*')
          .order('mis_month', { ascending: false }).order('entry_date', { ascending: false, nullsFirst: false }).order('id'));
        const { data: ag } = await supabase.from('profiles').select('id, full_name, role, status')
          .in('role', ['agent', 'team_leader']).order('full_name');
        setAgents((ag || []).filter((a) => (a.full_name || '').trim()));
      } else {
        data = await fetchAllPaged(() => supabase.rpc('get_my_mis'));
      }
      setRows(data);
    } catch (e) { setError(e.message || String(e)); }
    setLoading(false);
  }, [full]);
  useEffect(() => { load(); }, [load]);

  const agentName = useMemo(() => Object.fromEntries(agents.map((a) => [a.id, a.full_name.trim()])), [agents]);

  // filter option lists
  const fys = useMemo(() => ['All', ...Array.from(new Set(rows.map((r) => fyOf(r.mis_month)))).filter(Boolean).sort().reverse()], [rows]);
  const months = useMemo(() => {
    const s = new Set(rows.filter((r) => fy === 'All' || fyOf(r.mis_month) === fy).map((r) => r.mis_month));
    return ['All', ...Array.from(s).filter(Boolean).sort().reverse()];
  }, [rows, fy]);
  const banks = useMemo(() => ['All', ...Array.from(new Set(rows.map((r) => r.bank).filter(Boolean))).sort()], [rows]);
  const statuses = useMemo(() => {
    const s = new Set(rows.map((r) => r.field).filter(Boolean));
    return ['All', ...STATUSES.filter((x) => s.has(x)), ...Array.from(s).filter((x) => !STATUSES.includes(x)).sort()];
  }, [rows]);
  const tmes = useMemo(() => ['All', ...Array.from(new Set(rows.map((r) => r.tme).filter(Boolean))).sort()], [rows]);

  const [amin, amax] = useMemo(() => {
    if (amtPreset === 'custom') return [amtMin === '' ? null : Number(amtMin), amtMax === '' ? null : Number(amtMax)];
    const p = AMOUNT_PRESETS.find((x) => x.id === amtPreset); return [p?.min ?? null, p?.max ?? null];
  }, [amtPreset, amtMin, amtMax]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const out = rows.filter((r) => {
      if (fy !== 'All' && fyOf(r.mis_month) !== fy) return false;
      if (month !== 'All' && r.mis_month !== month) return false;
      if (bank !== 'All' && r.bank !== bank) return false;
      if (status !== 'All' && r.field !== status) return false;
      if (full && tme !== 'All' && r.tme !== tme) return false;
      if (amin != null || amax != null) {
        const a = Number(r[amtBasis]); if (!r[amtBasis] && r[amtBasis] !== 0) return false;
        if (amin != null && a < amin) return false;
        if (amax != null && a >= amax) return false;
      }
      if (q) {
        const hay = [r.name, r.mobile, r.app_id, r.company_name, r.location, r.remark].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const { k, dir } = sort;
    out.sort((a, b) => {
      let x = a[k], y = b[k];
      if (k === 'entry_date') { x = x || a.mis_month; y = y || b.mis_month; }
      if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
      if (NUM_KEYS.includes(k)) return (Number(x) - Number(y)) * dir;
      return String(x).localeCompare(String(y)) * dir;
    });
    return out;
  }, [rows, fy, month, bank, status, tme, full, amin, amax, amtBasis, search, sort]);
  useEffect(() => { setPage(0); }, [fy, month, bank, status, tme, amtPreset, amtMin, amtMax, amtBasis, search]);

  const stats = useMemo(() => {
    const s = { total: filtered.length, loginAmt: 0, disbN: 0, disbAmt: 0, appr: 0, pend: 0, rej: 0, rev: 0 };
    filtered.forEach((r) => {
      s.loginAmt += Number(r.login_amt) || 0; s.rev += Number(r.revenue) || 0;
      if (r.field === 'DISB' || Number(r.disb_amt) > 0) { s.disbN++; s.disbAmt += Number(r.disb_amt) || 0; }
      if (r.field === 'APPROVED') s.appr++;
      if (r.field === 'PENDING' || r.field === 'LOGIN') s.pend++;
      if (['REJECT', 'CANCEL', 'ABND'].includes(r.field)) s.rej++;
    });
    return s;
  }, [filtered]);

  const clearFilters = () => { setFy('All'); setMonth('All'); setBank('All'); setStatus('All'); setTme('All'); setAmtPreset('all'); setAmtMin(''); setAmtMax(''); setSearch(''); };

  // ─── export ──
  const exportXlsx = () => {
    const data = filtered.map((r) => {
      const o = { MONTH: monthLabel(r.mis_month) };
      ALL_COLS.forEach((c) => { o[c.l] = c.t === 'date' ? (r[c.k] ? fmtDate(r[c.k]) : '') : (r[c.k] ?? ''); });
      if (full) o['CRM AGENT'] = agentName[r.agent_id] || '';
      return o;
    });
    const ws = XLSX.utils.json_to_sheet(data); const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'MIS');
    XLSX.writeFile(wb, `MIS_${month !== 'All' ? monthLabel(month).replace(' ', '_') : fy !== 'All' ? fy.replace(/\s/g, '_') : 'All'}.xlsx`);
  };

  // ─── admin actions ──
  const removeRows = async (ids) => {
    if (!ids.length) return;
    if (!window.confirm(`Delete ${ids.length} MIS entr${ids.length === 1 ? 'y' : 'ies'}? This cannot be undone.`)) return;
    for (let i = 0; i < ids.length; i += 200) {
      const { error: e } = await supabase.from('mis_entries').delete().in('id', ids.slice(i, i + 200));
      if (e) return showToast('Delete failed: ' + e.message);
    }
    const s = new Set(ids); setRows((p) => p.filter((r) => !s.has(r.id))); setSelected(new Set());
    showToast(`Deleted ${ids.length}`);
  };

  const pageRows = filtered.slice(page * PAGE, page * PAGE + PAGE);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE));
  const allPageSelected = pageRows.length > 0 && pageRows.every((r) => selected.has(r.id));
  const unlinkedTmes = useMemo(() => full ? new Set(rows.filter((r) => r.tme && !r.agent_id).map((r) => r.tme)).size : 0, [rows, full]);

  const Sel = ({ label, value, onChange, opts, render, w = 140 }) => (
    <div><span style={lbl}>{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} style={{ ...inp, width: w }}>
        {opts.map((o) => <option key={o} value={o}>{o === 'All' ? 'All' : render ? render(o) : o}</option>)}
      </select></div>
  );

  return (
    <div style={{ padding: 20, color: C.text, fontFamily: 'inherit' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
        <div>
          <h2 style={{ margin: 0, fontSize: 22 }}>MIS</h2>
          <div style={{ fontSize: 13, color: C.muted }}>
            {full ? 'Bank login & disbursement register — all agents' : 'Your bank logins & disbursements'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', border: `1px solid ${C.border}`, borderRadius: 8, overflow: 'hidden' }}>
            {['entries', 'summary'].map((v) => (
              <button key={v} onClick={() => setView(v)} style={{ ...btn(), border: 'none', borderRadius: 0, background: view === v ? C.primarySoft : '#fff', color: view === v ? C.primary : C.text }}>
                {v === 'entries' ? 'Entries' : 'Summary'}
              </button>
            ))}
          </div>
          <div style={{ position: 'relative' }}>
            <button style={btn()} onClick={() => setColsOpen((o) => !o)}>☰ Columns{hiddenCount ? ` (${hiddenCount} hidden)` : ''}</button>
            {colsOpen && (<>
              <div onClick={() => setColsOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 40 }} />
              <div style={{ position: 'absolute', right: 0, top: '110%', zIndex: 41, background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 8px 24px rgba(0,0,0,.12)', padding: 10, width: 230, maxHeight: 420, overflowY: 'auto' }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
                  <button style={{ ...btn(), padding: '3px 8px', fontSize: 12 }} onClick={() => saveHidden(new Set())}>Show all</button>
                  <button style={{ ...btn(), padding: '3px 8px', fontSize: 12 }} onClick={() => saveHidden(new Set(DEFAULT_HIDDEN))}>Compact</button>
                </div>
                {pickable.map((c) => (
                  <label key={c.k} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 2px', fontSize: 13, cursor: 'pointer' }}>
                    <input type="checkbox" checked={!hidden.has(c.k)} onChange={() => toggleCol(c.k)} />{c.l}
                  </label>))}
                <div style={{ fontSize: 11, color: C.muted, marginTop: 6 }}>Hidden columns stay in Edit and Export.</div>
              </div>
            </>)}
          </div>
          <button style={btn()} onClick={exportXlsx} disabled={!filtered.length}>⬇ Export</button>
          {full && <button style={btn()} onClick={() => setLinkOpen(true)}>🔗 Link TME → Agent{unlinkedTmes ? ` (${unlinkedTmes})` : ''}</button>}
          {full && <button style={btn()} onClick={() => setImportOpen(true)}>⬆ Import Excel</button>}
          {full && <button style={btn('primary')} onClick={() => setEditing({ mis_month: firstOfMonth(isoOf(new Date())), entry_date: isoOf(new Date()), field: 'LOGIN' })}>+ Add Entry</button>}
        </div>
      </div>

      {/* stats */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10, marginBottom: 14 }}>
        {[
          ['Logins', stats.total, fmtCompact(stats.loginAmt), C.blue],
          ['Disbursed', stats.disbN, fmtCompact(stats.disbAmt), C.green],
          ['Approved', stats.appr, null, C.teal],
          ['Login / Pending', stats.pend, null, C.amber],
          ['Reject / Cancel', stats.rej, null, C.red],
          ['Conversion', stats.total ? ((stats.disbN / stats.total) * 100).toFixed(1) + '%' : '—', stats.loginAmt ? ((stats.disbAmt / stats.loginAmt) * 100).toFixed(1) + '% by amt' : null, C.primary],
          ...(full ? [['Revenue', fmtCompact(stats.rev), null, '#7c3aed']] : []),
        ].map(([t, v, sub, col]) => (
          <div key={t} style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, padding: '10px 12px', borderTop: `3px solid ${col}` }}>
            <div style={{ fontSize: 12, color: C.muted, fontWeight: 600 }}>{t}</div>
            <div style={{ fontSize: 20, fontWeight: 700 }}>{v}</div>
            {sub && <div style={{ fontSize: 12, color: col, fontWeight: 600 }}>{sub}</div>}
          </div>
        ))}
      </div>

      {/* filters */}
      <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, padding: 12, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end', marginBottom: 12 }}>
        <Sel label="Financial year" value={fy} onChange={(v) => { setFy(v); setMonth('All'); }} opts={fys} w={120} />
        <Sel label="Month" value={month} onChange={setMonth} opts={months} render={monthLabel} w={120} />
        <Sel label="Bank" value={bank} onChange={setBank} opts={banks} w={140} />
        <Sel label="Status (Field)" value={status} onChange={setStatus} opts={statuses} w={130} />
        {full && <Sel label="TME" value={tme} onChange={setTme} opts={tmes} w={130} />}
        <div><span style={lbl}>Amount on</span>
          <select value={amtBasis} onChange={(e) => setAmtBasis(e.target.value)} style={{ ...inp, width: 110 }}>
            <option value="login_amt">Login amt</option><option value="disb_amt">Disb amt</option><option value="salary">Salary</option>
          </select></div>
        <div><span style={lbl}>Amount</span>
          <select value={amtPreset} onChange={(e) => setAmtPreset(e.target.value)} style={{ ...inp, width: 130 }}>
            {AMOUNT_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.l}</option>)}
          </select></div>
        {amtPreset === 'custom' && (<>
          <div><span style={lbl}>Min ₹</span><input type="number" value={amtMin} onChange={(e) => setAmtMin(e.target.value)} style={{ ...inp, width: 110 }} /></div>
          <div><span style={lbl}>Max ₹</span><input type="number" value={amtMax} onChange={(e) => setAmtMax(e.target.value)} style={{ ...inp, width: 110 }} /></div>
        </>)}
        <div style={{ flex: 1, minWidth: 180 }}><span style={lbl}>Search</span>
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, mobile, app ID, company…" style={{ ...inp, width: '100%' }} /></div>
        <button style={btn()} onClick={clearFilters}>Clear</button>
      </div>

      {error && <div style={{ background: C.redSoft, color: C.red, padding: 10, borderRadius: 8, marginBottom: 10 }}>{error}</div>}
      {loading ? <div style={{ padding: 40, textAlign: 'center', color: C.muted }}>Loading MIS…</div>
        : view === 'summary' ? <Summary rows={filtered} full={full} />
          : (
            <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10 }}>
              {full && selected.size > 0 && (
                <div style={{ padding: '8px 12px', background: C.primarySoft, display: 'flex', gap: 10, alignItems: 'center', fontSize: 13 }}>
                  <b>{selected.size} selected</b>
                  <button style={btn('danger')} onClick={() => removeRows(Array.from(selected))}>Delete selected</button>
                  <button style={btn()} onClick={() => setSelected(new Set())}>Clear</button>
                </div>
              )}
              <div style={{ overflowX: 'auto' }}>
                <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12.5 }}>
                  <thead><tr style={{ background: C.bg }}>
                    {full && <th style={th}><input type="checkbox" checked={allPageSelected} onChange={() => {
                      const s = new Set(selected); pageRows.forEach((r) => (allPageSelected ? s.delete(r.id) : s.add(r.id))); setSelected(s);
                    }} /></th>}
                    <th style={th}>MONTH</th>
                    {COLS.map((c) => (
                      <th key={c.k} style={{ ...th, cursor: 'pointer', textAlign: c.t === 'amt' ? 'right' : 'left' }}
                        onClick={() => setSort((s) => ({ k: c.k, dir: s.k === c.k ? -s.dir : -1 }))}>
                        {c.l}{sort.k === c.k ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}
                      </th>))}
                    {showAgentCol && <th style={th}>CRM AGENT</th>}
                    {full && <th style={th}></th>}
                  </tr></thead>
                  <tbody>
                    {pageRows.map((r) => (
                      <tr key={r.id} style={{ borderTop: `1px solid ${C.border}` }}>
                        {full && <td style={td}><input type="checkbox" checked={selected.has(r.id)} onChange={() => { const s = new Set(selected); s.has(r.id) ? s.delete(r.id) : s.add(r.id); setSelected(s); }} /></td>}
                        <td style={{ ...td, color: C.muted, whiteSpace: 'nowrap' }}>{monthLabel(r.mis_month)}</td>
                        {COLS.map((c) => <td key={c.k} style={{ ...td, textAlign: c.t === 'amt' ? 'right' : 'left', whiteSpace: c.k === 'company_name' || c.k === 'remark' ? 'normal' : 'nowrap', maxWidth: c.k === 'company_name' || c.k === 'remark' ? 220 : undefined }}>{cell(r, c)}</td>)}
                        {showAgentCol && <td style={{ ...td, whiteSpace: 'nowrap', color: r.agent_id ? C.text : C.muted }}>{agentName[r.agent_id] || '—'}</td>}
                        {full && <td style={{ ...td, whiteSpace: 'nowrap' }}>
                          <button style={{ ...btn(), padding: '3px 8px' }} onClick={() => setEditing(r)}>Edit</button>{' '}
                          <button style={{ ...btn('danger'), padding: '3px 8px' }} onClick={() => removeRows([r.id])}>✕</button>
                        </td>}
                      </tr>))}
                    {!pageRows.length && <tr><td colSpan={COLS.length + 4} style={{ padding: 30, textAlign: 'center', color: C.muted }}>
                      {rows.length ? 'No entries match these filters.' : full ? 'No MIS entries yet — use Import Excel or + Add Entry.' : 'No MIS entries linked to you yet.'}
                    </td></tr>}
                  </tbody>
                </table>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '8px 12px', fontSize: 13, color: C.muted, borderTop: `1px solid ${C.border}` }}>
                <span>{filtered.length.toLocaleString('en-IN')} entries{filtered.length !== rows.length ? ` (of ${rows.length.toLocaleString('en-IN')})` : ''}</span>
                <span style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <button style={btn()} disabled={page === 0} onClick={() => setPage((p) => p - 1)}>‹</button>
                  Page {page + 1} / {pages}
                  <button style={btn()} disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)}>›</button>
                </span>
              </div>
            </div>)}

      {editing && <EditModal entry={editing} agents={agents} onClose={() => setEditing(null)} onSaved={(saved, isNew) => {
        setRows((p) => (isNew ? [saved, ...p] : p.map((r) => (r.id === saved.id ? saved : r)))); setEditing(null); showToast(isNew ? 'Entry added' : 'Entry updated');
      }} />}
      {importOpen && <ImportModal agents={agents} existing={rows} onClose={() => setImportOpen(false)} onDone={(n) => { setImportOpen(false); showToast(`Imported ${n} entries`); load(); }} />}
      {linkOpen && <LinkModal rows={rows} agents={agents} onClose={() => setLinkOpen(false)} onDone={(msg) => { setLinkOpen(false); showToast(msg); load(); }} />}
      {toast && <div style={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', background: '#111827', color: '#fff', padding: '10px 18px', borderRadius: 8, fontSize: 14, zIndex: 3000 }}>{toast}</div>}
    </div>
  );
}

const th = { padding: '9px 10px', fontSize: 11.5, fontWeight: 700, color: C.muted, textAlign: 'left', whiteSpace: 'nowrap', borderBottom: `1px solid ${C.border}` };
const td = { padding: '7px 10px', verticalAlign: 'top' };

function StatusPill({ v }) {
  if (!v) return null; const [c, bg] = STATUS_STYLE[v] || [C.muted, '#f3f4f6'];
  return <span style={{ color: c, background: bg, padding: '2px 8px', borderRadius: 999, fontWeight: 700, fontSize: 11 }}>{v}</span>;
}
function cell(r, c) {
  const v = r[c.k];
  if (c.t === 'date') return fmtDate(v);
  if (c.t === 'amt') return fmtAmt(v);
  if (c.t === 'status') return <StatusPill v={v} />;
  return v ?? '';
}

// ─── Summary: month-wise and bank-wise pivots ───────────────────────────────
function Summary({ rows, full }) {
  const group = (keyFn) => {
    const m = new Map();
    rows.forEach((r) => {
      const k = keyFn(r) || '—'; if (!m.has(k)) m.set(k, { k, n: 0, la: 0, dn: 0, da: 0, rj: 0, rev: 0 });
      const g = m.get(k); g.n++; g.la += Number(r.login_amt) || 0; g.rev += Number(r.revenue) || 0;
      if (r.field === 'DISB' || Number(r.disb_amt) > 0) { g.dn++; g.da += Number(r.disb_amt) || 0; }
      if (['REJECT', 'CANCEL', 'ABND'].includes(r.field)) g.rj++;
    });
    return Array.from(m.values());
  };
  const byMonth = group((r) => r.mis_month).sort((a, b) => String(b.k).localeCompare(String(a.k)));
  const byBank = group((r) => r.bank).sort((a, b) => b.da - a.da || b.n - a.n);
  const byTme = full ? group((r) => r.tme).sort((a, b) => b.da - a.da || b.n - a.n) : null;
  const Table = ({ title, data, label }) => (
    <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 10, overflow: 'hidden' }}>
      <div style={{ padding: '10px 12px', fontWeight: 700, borderBottom: `1px solid ${C.border}` }}>{title}</div>
      <div style={{ overflowX: 'auto', maxHeight: 520 }}>
        <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12.5 }}>
          <thead><tr style={{ background: C.bg }}>
            {[label, 'Logins', 'Login Amt', 'Disb', 'Disb Amt', 'Conv %', 'Rej/Cancel', ...(full ? ['Revenue'] : [])].map((h, i) => <th key={h} style={{ ...th, textAlign: i ? 'right' : 'left', position: 'sticky', top: 0, background: C.bg }}>{h}</th>)}
          </tr></thead>
          <tbody>{data.map((g) => (
            <tr key={g.k} style={{ borderTop: `1px solid ${C.border}` }}>
              <td style={{ ...td, fontWeight: 600 }}>{label === 'Month' ? monthLabel(g.k) : g.k}</td>
              <td style={{ ...td, textAlign: 'right' }}>{g.n}</td>
              <td style={{ ...td, textAlign: 'right' }}>{fmtCompact(g.la)}</td>
              <td style={{ ...td, textAlign: 'right', color: C.green, fontWeight: 600 }}>{g.dn}</td>
              <td style={{ ...td, textAlign: 'right', color: C.green, fontWeight: 600 }}>{fmtCompact(g.da)}</td>
              <td style={{ ...td, textAlign: 'right' }}>{g.n ? ((g.dn / g.n) * 100).toFixed(0) + '%' : '—'}</td>
              <td style={{ ...td, textAlign: 'right', color: C.red }}>{g.rj}</td>
              {full && <td style={{ ...td, textAlign: 'right' }}>{fmtCompact(g.rev)}</td>}
            </tr>))}
            {!data.length && <tr><td colSpan={8} style={{ padding: 20, textAlign: 'center', color: C.muted }}>No data</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(420px,1fr))', gap: 12 }}>
      <Table title="Month-wise" data={byMonth} label="Month" />
      <Table title="Bank-wise" data={byBank} label="Bank" />
      {byTme && <Table title="TME-wise" data={byTme} label="TME" />}
    </div>
  );
}

// ─── Add / Edit modal (admin) ───────────────────────────────────────────────
function Modal({ title, onClose, children, width = 760 }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(17,24,39,.45)', zIndex: 2000, display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '40px 12px', overflowY: 'auto' }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div style={{ background: '#fff', borderRadius: 12, width: '100%', maxWidth: width, boxShadow: '0 20px 50px rgba(0,0,0,.2)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '14px 18px', borderBottom: `1px solid ${C.border}` }}>
          <b style={{ fontSize: 16 }}>{title}</b><button style={{ ...btn(), padding: '3px 9px' }} onClick={onClose}>✕</button>
        </div>
        <div style={{ padding: 18 }}>{children}</div>
      </div>
    </div>
  );
}

function EditModal({ entry, agents, onClose, onSaved }) {
  const isNew = !entry.id;
  const [f, setF] = useState(() => ({ ...entry }));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }));
  const activeAgents = agents.filter((a) => a.status !== 'inactive' || a.id === f.agent_id);

  const pickAgent = (id) => {
    const a = agents.find((x) => x.id === id);
    setF((p) => ({ ...p, agent_id: id || null, tme: a ? firstName(a.full_name) : p.tme }));
  };
  const save = async () => {
    if (!f.name?.trim()) return setErr('Name is required');
    if (!f.mis_month) return setErr('MIS month is required');
    setSaving(true); setErr('');
    const payload = {};
    ADMIN_COLS.forEach(({ k }) => {
      let v = f[k]; if (v === '' || v === undefined) v = null;
      if (NUM_KEYS.includes(k) && v != null) v = toNum(v);
      if (typeof v === 'string' && ['tme', 'tl', 'bank', 'field', 'dsa'].includes(k)) v = v.trim().toUpperCase();
      payload[k] = v;
    });
    payload.mis_month = firstOfMonth(f.mis_month);
    payload.agent_id = f.agent_id || null;
    const q = isNew ? supabase.from('mis_entries').insert(payload).select().single()
      : supabase.from('mis_entries').update(payload).eq('id', f.id).select().single();
    const { data, error } = await q;
    setSaving(false);
    if (error) return setErr(error.message);
    onSaved(data, isNew);
  };
  const field = (k, label, type = 'text', opts) => (
    <div key={k}><span style={lbl}>{label}</span>
      {opts ? (
        <select value={f[k] || ''} onChange={(e) => set(k, e.target.value)} style={{ ...inp, width: '100%' }}>
          <option value="">—</option>{opts.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
      ) : <input type={type} value={f[k] ?? ''} onChange={(e) => set(k, e.target.value)} style={{ ...inp, width: '100%' }} />}
    </div>
  );
  const statusOpts = Array.from(new Set([...STATUSES, ...(f.field ? [f.field] : [])]));
  return (
    <Modal title={isNew ? 'Add MIS entry' : `Edit — ${entry.name || ''}`} onClose={onClose}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 10 }}>
        <div><span style={lbl}>MIS month *</span>
          <input type="month" value={(f.mis_month || '').slice(0, 7)} onChange={(e) => set('mis_month', e.target.value ? e.target.value + '-01' : '')} style={{ ...inp, width: '100%' }} /></div>
        {field('entry_date', 'Date', 'date')}
        {field('name', 'Name *')}
        {field('mobile', 'Mobile')}
        {field('app_id', 'App ID / LOS')}
        {field('dob', 'DOB', 'date')}
        {field('salary', 'Salary', 'number')}
        {field('company_name', 'Company name')}
        {field('company_cat', 'Company cat')}
        {field('location', 'Location')}
        {field('source', 'Source')}
        {field('salary_account', 'Salary account')}
        <div><span style={lbl}>CRM agent (agent sees this row)</span>
          <select value={f.agent_id || ''} onChange={(e) => pickAgent(e.target.value)} style={{ ...inp, width: '100%' }}>
            <option value="">— Not linked —</option>
            {activeAgents.map((a) => <option key={a.id} value={a.id}>{a.full_name.trim()}{a.status === 'inactive' ? ' (inactive)' : ''}</option>)}
          </select></div>
        {field('tme', 'TME')}
        {field('tl', 'TL')}
        {field('bank', 'Bank')}
        {field('field', 'Field (status)', 'text', statusOpts)}
        {field('login_amt', 'Login amt', 'number')}
        {field('disb_amt', 'Disb amt', 'number')}
        {field('revenue', 'Revenue', 'number')}
        {field('dsa', 'DSA')}
        {field('personal_email', 'Personal mail ID', 'email')}
      </div>
      <div style={{ marginTop: 10 }}><span style={lbl}>Remark</span>
        <textarea value={f.remark || ''} onChange={(e) => set('remark', e.target.value)} rows={2} style={{ ...inp, width: '100%', resize: 'vertical' }} /></div>
      {err && <div style={{ color: C.red, fontSize: 13, marginTop: 8 }}>{err}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button style={btn()} onClick={onClose}>Cancel</button>
        <button style={btn('primary')} onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
    </Modal>
  );
}

// ─── Excel import (admin) ───────────────────────────────────────────────────
function parseWorkbook(wb, fileName) {
  const out = []; const sheets = [];
  wb.SheetNames.forEach((sn) => {
    const ws = wb.Sheets[sn];
    const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: false });
    if (!aoa.length) return;
    // header = first row (within top 5) that contains NAME and BANK
    let hi = aoa.slice(0, 5).findIndex((r) => { const u = r.map((x) => (typeof x === 'string' ? x.trim().toUpperCase() : '')); return u.includes('NAME') && u.includes('BANK'); });
    if (hi < 0) { sheets.push({ sn, n: 0, skipped: 'no NAME/BANK header' }); return; }
    const hdr = aoa[hi].map((h) => (typeof h === 'string' ? h.replace(/ /g, ' ').trim().toUpperCase() : ''));
    if (!hdr[0]) hdr[0] = 'DATE'; // e.g. header cell stored as a time value
    if (!hdr.includes('MOB') && !hdr.includes('CONTACT NUMBER') && !hdr.includes('MOBILE')) {
      const j = hdr.indexOf('NAME') + 1; if (j > 0 && hdr[j] === '') hdr[j] = 'MOB';
    }
    const cols = {}; const used = new Set();
    hdr.forEach((h, i) => { const k = HEADER_MAP[h]; if (k && !used.has(k)) { cols[i] = k; used.add(k); } });
    const sheetMonth = monthFromTitle(sn);
    let n = 0;
    aoa.slice(hi + 1).forEach((r) => {
      const rec = {};
      Object.entries(cols).forEach(([i, k]) => {
        const v = r[i];
        if (DATE_KEYS.includes(k)) rec[k] = toDate(v);
        else if (NUM_KEYS.includes(k)) rec[k] = toNum(v);
        else rec[k] = toText(v);
      });
      if (!rec.name || ['TOTAL', 'NAME', 'GRAND TOTAL'].includes(rec.name.toUpperCase())) return;
      if (rec.mobile) { const d = rec.mobile.replace(/\D/g, ''); rec.mobile = d ? d.slice(-10) : rec.mobile; }
      ['tme', 'tl', 'bank', 'field', 'dsa'].forEach((k) => { if (rec[k]) rec[k] = rec[k].toUpperCase(); });
      if (rec.field) { const s = normStatus(rec.field); rec.field = s.field; if (s.extra) rec.remark = [rec.remark, s.extra].filter(Boolean).join(' · '); }
      if (rec.bank) rec.bank = BANK_FIX[rec.bank] || rec.bank;
      rec.mis_month = sheetMonth || firstOfMonth(rec.entry_date);
      if (!rec.mis_month) return;
      rec.import_sheet = `${fileName} / ${sn}`;
      out.push(rec); n++;
    });
    sheets.push({ sn, n, month: sheetMonth });
  });
  return { rows: out, sheets };
}
const dupKey = (r) => [r.mis_month, (r.name || '').toUpperCase().replace(/\s+/g, ''), r.bank || '', r.mobile || r.app_id || ''].join('|');

function guessAgent(tme, agents) {
  if (!tme) return null; const t = tme.toUpperCase().trim();
  const hits = agents.filter((a) => a.status !== 'inactive' && (firstName(a.full_name) === t || a.full_name.toUpperCase().trim() === t));
  return hits.length === 1 ? hits[0].id : null;
}

function ImportModal({ agents, existing, onClose, onDone }) {
  const [parsed, setParsed] = useState(null);
  const [map, setMap] = useState({});
  const [skipDup, setSkipDup] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [err, setErr] = useState('');
  const existingKeys = useMemo(() => new Set(existing.map(dupKey)), [existing]);

  const onFiles = async (files) => {
    setErr(''); const all = []; const sheets = [];
    for (const file of files) {
      try {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array', cellDates: false });
        const r = parseWorkbook(wb, file.name.replace(/\.xlsx?$/i, ''));
        all.push(...r.rows); sheets.push(...r.sheets.map((s) => ({ ...s, file: file.name })));
      } catch (e) {
        setErr(`${file.name}: could not read (${/password|encrypt/i.test(e.message) ? 'file is password-protected — remove the password in Excel and save again' : e.message})`);
      }
    }
    const m = {}; Array.from(new Set(all.map((r) => r.tme).filter(Boolean))).forEach((t) => { m[t] = guessAgent(t, agents) || ''; });
    setMap(m); setParsed({ rows: all, sheets });
  };

  const dupCount = parsed ? parsed.rows.filter((r) => existingKeys.has(dupKey(r))).length : 0;
  const toInsert = parsed ? parsed.rows.filter((r) => !skipDup || !existingKeys.has(dupKey(r))) : [];

  const run = async () => {
    setBusy(true); setErr('');
    const payload = toInsert.map((r) => ({ ...r, agent_id: (r.tme && map[r.tme]) || null }));
    let done = 0;
    for (let i = 0; i < payload.length; i += 300) {
      const { error } = await supabase.from('mis_entries').insert(payload.slice(i, i + 300));
      if (error) { setBusy(false); setErr(`Stopped after ${done} rows: ${error.message}`); return; }
      done += Math.min(300, payload.length - i); setProgress(`${done} / ${payload.length}`);
    }
    setBusy(false); onDone(done);
  };

  return (
    <Modal title="Import MIS from Excel" onClose={busy ? () => {} : onClose} width={820}>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 10 }}>
        Upload one or more yearly MIS workbooks. Each month sheet (e.g. "May 2025") becomes that MIS month; non-MIS sheets
        (obligation tables, links) are skipped automatically. Status/bank spelling typos are cleaned up.
      </div>
      <input type="file" accept=".xlsx,.xls" multiple disabled={busy} onChange={(e) => e.target.files?.length && onFiles(Array.from(e.target.files))} />
      {err && <div style={{ color: C.red, fontSize: 13, marginTop: 10 }}>{err}</div>}
      {parsed && (<>
        <div style={{ marginTop: 14, maxHeight: 180, overflowY: 'auto', border: `1px solid ${C.border}`, borderRadius: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead><tr style={{ background: C.bg }}><th style={th}>File</th><th style={th}>Sheet</th><th style={th}>MIS month</th><th style={{ ...th, textAlign: 'right' }}>Rows</th></tr></thead>
            <tbody>{parsed.sheets.map((s, i) => (
              <tr key={i} style={{ borderTop: `1px solid ${C.border}`, color: s.n ? C.text : C.muted }}>
                <td style={td}>{s.file}</td><td style={td}>{s.sn}</td>
                <td style={td}>{s.skipped ? `skipped — ${s.skipped}` : s.month ? monthLabel(s.month) : 'from DATE column'}</td>
                <td style={{ ...td, textAlign: 'right' }}>{s.n}</td></tr>))}</tbody>
          </table>
        </div>
        {Object.keys(map).length > 0 && (
          <div style={{ marginTop: 14 }}>
            <b style={{ fontSize: 13 }}>Link TME names to CRM agents</b>
            <div style={{ fontSize: 12, color: C.muted, marginBottom: 6 }}>Linked rows show up in that agent's MIS. Leave blank for ex-employees — you can link later.</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(240px,1fr))', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
              {Object.keys(map).sort().map((t) => (
                <div key={t} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 90, fontSize: 12.5, fontWeight: 600 }}>{t}</span>
                  <select value={map[t]} onChange={(e) => setMap((p) => ({ ...p, [t]: e.target.value }))} style={{ ...inp, flex: 1, padding: '4px 6px' }}>
                    <option value="">— none —</option>
                    {agents.map((a) => <option key={a.id} value={a.id}>{a.full_name.trim()}{a.status === 'inactive' ? ' (inactive)' : ''}</option>)}
                  </select>
                </div>))}
            </div>
          </div>)}
        <div style={{ marginTop: 14, fontSize: 13, display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap' }}>
          <span><b>{parsed.rows.length}</b> rows found</span>
          {dupCount > 0 && <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={skipDup} onChange={(e) => setSkipDup(e.target.checked)} />
            Skip {dupCount} already in MIS (same month + name + bank + mobile)</label>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14, alignItems: 'center' }}>
          {busy && <span style={{ fontSize: 13, color: C.muted }}>Importing {progress}…</span>}
          <button style={btn()} onClick={onClose} disabled={busy}>Cancel</button>
          <button style={btn('primary')} onClick={run} disabled={busy || !toInsert.length}>Import {toInsert.length} rows</button>
        </div>
      </>)}
    </Modal>
  );
}

// ─── TME → agent linking for existing rows (admin) ──────────────────────────
function LinkModal({ rows, agents, onClose, onDone }) {
  const tmes = useMemo(() => {
    const m = new Map();
    rows.forEach((r) => { if (!r.tme) return; const g = m.get(r.tme) || { tme: r.tme, n: 0, linked: new Set() }; g.n++; if (r.agent_id) g.linked.add(r.agent_id); m.set(r.tme, g); });
    return Array.from(m.values()).sort((a, b) => a.tme.localeCompare(b.tme));
  }, [rows]);
  const [map, setMap] = useState(() => Object.fromEntries(tmes.map((g) => [g.tme, g.linked.size === 1 ? [...g.linked][0] : (g.linked.size ? '' : guessAgent(g.tme, agents) || '')])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const save = async () => {
    setBusy(true); setErr(''); let changed = 0;
    for (const g of tmes) {
      const target = map[g.tme] || null;
      if (!rows.some((r) => r.tme === g.tme && (r.agent_id || null) !== target)) continue;
      const { error, count } = await supabase.from('mis_entries').update({ agent_id: target }, { count: 'exact' }).eq('tme', g.tme);
      if (error) { setBusy(false); return setErr(`${g.tme}: ${error.message}`); }
      changed += count || 0;
    }
    setBusy(false); onDone(`Updated ${changed} entries`);
  };
  return (
    <Modal title="Link TME → CRM agent" onClose={busy ? () => {} : onClose} width={620}>
      <div style={{ fontSize: 13, color: C.muted, marginBottom: 10 }}>
        Every MIS row with this TME name will be shown in the chosen agent's MIS. Choose "none" to hide it from all agents.
      </div>
      <div style={{ maxHeight: 420, overflowY: 'auto' }}>
        {tmes.map((g) => (
          <div key={g.tme} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 0', borderBottom: `1px solid ${C.border}` }}>
            <span style={{ width: 120, fontWeight: 600, fontSize: 13 }}>{g.tme}</span>
            <span style={{ width: 70, fontSize: 12, color: C.muted }}>{g.n} rows</span>
            <select value={map[g.tme] || ''} onChange={(e) => setMap((p) => ({ ...p, [g.tme]: e.target.value }))} style={{ ...inp, flex: 1 }}>
              <option value="">— none —</option>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.full_name.trim()}{a.status === 'inactive' ? ' (inactive)' : ''}</option>)}
            </select>
          </div>))}
        {!tmes.length && <div style={{ color: C.muted, padding: 20, textAlign: 'center' }}>No TME names yet.</div>}
      </div>
      {err && <div style={{ color: C.red, fontSize: 13, marginTop: 8 }}>{err}</div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 14 }}>
        <button style={btn()} onClick={onClose} disabled={busy}>Cancel</button>
        <button style={btn('primary')} onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save links'}</button>
      </div>
    </Modal>
  );
}
