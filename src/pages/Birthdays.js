// Birthdays.js — customer birthday reminders for CALL-Q PRO
//
// <BirthdayPopup>  : once a day, on first load, lists TODAY's birthdays that nobody has wished yet.
// <BirthdayStrip>  : compact strip on the Dashboard ("🎂 1 today · 19 this week ▸"), expands to a list.
//
// Data: rpc get_birthdays(p_days) — admin/manager get the whole org, everyone else only their own
// customers (MIS rows linked to them + leads assigned to them, matched by mobile).
// "Wished" is logged in public.birthday_wishes so a customer is wished once and admin can see who did it.
// Bell entries (type 'birthday') are created at 08:30 IST by the pg_cron job create_birthday_notifications().

import React, { useCallback, useEffect, useState } from 'react';
import { supabase } from '../supabase';
import { openTelDialer } from '../utils/clickToCall';

const C = {
  text: '#111827', muted: '#6B7280', border: '#E5E7EB', bg: '#F9FAFB',
  pink: '#DB2777', pinkSoft: '#FDF2F8', green: '#15803D', greenSoft: '#F0FDF4',
  amber: '#B45309', amberSoft: '#FFFBEB', blue: '#185FA5', blueSoft: '#EFF6FF', wa: '#25D366',
};

const todayIST = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
const fmtDate = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const fmtDay = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' }) : '');
const fmtAmt = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e7) return '₹' + (v / 1e7).toFixed(2).replace(/\.?0+$/, '') + ' Cr';
  if (v >= 1e5) return '₹' + (v / 1e5).toFixed(2).replace(/\.?0+$/, '') + ' L';
  return '₹' + v.toLocaleString('en-IN');
};
const firstName = (s) => {
  const parts = String(s || '').trim().split(/\s+/).filter(Boolean);
  const w = parts.find((p) => p.length > 1) || parts[0] || 'there';
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
};
const mobile10 = (m) => String(m || '').replace(/\D/g, '').slice(-10);
const whenLabel = (days) => (days === 0 ? 'Today' : days === 1 ? 'Tomorrow' : `in ${days} days`);

export const birthdayWishText = (customerName, agentName) =>
  `Happy Birthday ${firstName(customerName)}! 🎂 Wishing you a wonderful year ahead. – ${firstName(agentName || 'Team')}, Capital Volts`;

// ─── data hook ──────────────────────────────────────────────────────────────
export function useBirthdays(days, enabled = true) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    if (!enabled) return;
    setLoading(true); setError('');
    const { data, error: err } = await supabase.rpc('get_birthdays', { p_days: days });
    if (err) setError(err.message || String(err)); else setRows(data || []);
    setLoading(false); setLoaded(true);
  }, [days, enabled]);
  useEffect(() => { load(); }, [load]);
  return { rows, setRows, loading, loaded, error, reload: load };
}

async function markWished(row, channel) {
  const { error } = await supabase.from('birthday_wishes').upsert(
    { cust_key: row.cust_key, customer_name: row.name, mobile: row.mobile, birthday: row.next_birthday, channel },
    { onConflict: 'org_id,cust_key,birthday', ignoreDuplicates: true },
  );
  return error;
}
async function unmarkWished(row) {
  const { error } = await supabase.from('birthday_wishes').delete()
    .eq('cust_key', row.cust_key).eq('birthday', row.next_birthday);
  return error;
}

// ─── one customer row (shared by popup + strip) ─────────────────────────────
function BirthdayRow({ r, userName, showAgent, onChange }) {
  const [busy, setBusy] = useState(false);
  const mob = mobile10(r.mobile);
  const set = async (fn) => { setBusy(true); const err = await fn(); setBusy(false); if (err) alert('Could not save: ' + err.message); else onChange(); };
  const wa = () => {
    if (!mob) return;
    window.open(`https://wa.me/91${mob}?text=${encodeURIComponent(birthdayWishText(r.name, userName))}`, '_blank', 'noopener');
    if (!r.wished) set(() => markWished(r, 'whatsapp'));
  };
  const chip = (txt, fg, bg) => <span style={{ fontSize: 11, fontWeight: 600, color: fg, background: bg, borderRadius: 20, padding: '2px 8px', whiteSpace: 'nowrap' }}>{txt}</span>;
  const btn = (bg, fg = '#fff') => ({ background: bg, color: fg, border: bg === '#fff' ? `1px solid ${C.border}` : 'none', borderRadius: 7, padding: '6px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' });

  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 12px', borderBottom: `1px solid ${C.border}`, background: r.wished ? '#FAFAFA' : '#fff', flexWrap: 'wrap' }}>
      <div style={{ fontSize: 22, lineHeight: 1, paddingTop: 2 }}>{r.days_until === 0 ? '🎂' : '🎁'}</div>
      <div style={{ flex: 1, minWidth: 200 }}>
        <div style={{ fontWeight: 700, fontSize: 14, color: C.text }}>
          {r.name} <span style={{ fontWeight: 500, color: C.muted, fontSize: 12 }}>· turning {r.turning} · {r.days_until === 0 ? 'today' : fmtDay(r.next_birthday)}</span>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 5 }}>
          {r.ever_disbursed
            ? chip(`Disbursed${r.last_disb_bank ? ' · ' + r.last_disb_bank : ''}${r.last_disb_amt ? ' · ' + fmtAmt(r.last_disb_amt) : ''}${r.last_disb_date ? ' · ' + fmtDate(r.last_disb_date) : ''}`, C.green, C.greenSoft)
            : r.last_bank ? chip(`Last login: ${r.last_bank}${r.last_status ? ' · ' + r.last_status : ''}`, C.muted, C.bg) : null}
          {r.topup_eligible && chip('Top-up / BT eligible', C.amber, C.amberSoft)}
          {showAgent && chip(r.agent_names ? `Agent: ${r.agent_names}` : `TME: ${r.tme || '—'} (no login)`, C.blue, C.blueSoft)}
          {r.wished && chip(`✓ Wished${r.wished_by_name ? ' by ' + r.wished_by_name : ''}${r.wished_channel ? ' (' + r.wished_channel + ')' : ''}`, C.pink, C.pinkSoft)}
        </div>
        {mob && <div style={{ fontSize: 12, color: C.muted, marginTop: 4 }}>📱 {mob}</div>}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {mob && <button style={btn('#fff', C.text)} disabled={busy} onClick={() => openTelDialer(mob)}>📞 Call</button>}
        {mob && <button style={btn(C.wa)} disabled={busy} onClick={wa}>WhatsApp wish</button>}
        {r.wished
          ? <button style={btn('#fff', C.muted)} disabled={busy} onClick={() => set(() => unmarkWished(r))}>Undo</button>
          : <button style={btn(C.pink)} disabled={busy} onClick={() => set(() => markWished(r, 'call'))}>✓ Wished</button>}
      </div>
    </div>
  );
}

// ─── once-a-day popup ───────────────────────────────────────────────────────
export function BirthdayPopup({ userId, userName }) {
  const key = `bday_popup_${userId}_${todayIST()}`;
  const seen = (() => { try { return window.localStorage.getItem(key) === '1'; } catch (e) { return false; } })();
  const { rows, reload } = useBirthdays(0, !!userId && !seen);
  const [open, setOpen] = useState(true);
  const [armed, setArmed] = useState(false); // stays open after the last wish until "Done"
  const pending = rows.filter((r) => r.days_until === 0 && !r.wished);
  const today = rows.filter((r) => r.days_until === 0);
  useEffect(() => { if (pending.length) setArmed(true); }, [pending.length]);
  if (!userId || seen || !open || !armed) return null;

  const done = () => { try { window.localStorage.setItem(key, '1'); } catch (e) { /* ignore */ } setOpen(false); };
  return (
    <>
      <div onClick={() => setOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', zIndex: 900 }} />
      <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', width: '94%', maxWidth: 620, maxHeight: '85vh', background: '#fff', borderRadius: 16, boxShadow: '0 24px 60px rgba(0,0,0,0.25)', zIndex: 901, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ background: 'linear-gradient(135deg,#DB2777,#9333EA)', color: '#fff', padding: '16px 20px' }}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>🎂 {today.length} customer{today.length > 1 ? 's have' : ' has'} a birthday today{pending.length < today.length ? ` · ${today.length - pending.length} wished` : ''}</div>
          <div style={{ fontSize: 12, opacity: 0.9, marginTop: 3 }}>A quick wish is the easiest opener for a top-up, BT or referral.</div>
        </div>
        <div style={{ overflowY: 'auto', flex: 1 }}>
          {today.map((r) => <BirthdayRow key={r.cust_key} r={r} userName={userName} showAgent={false} onChange={reload} />)}
        </div>
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', padding: '12px 16px', borderTop: `1px solid ${C.border}` }}>
          <button onClick={() => setOpen(false)} style={{ background: '#fff', border: `1px solid ${C.border}`, borderRadius: 8, padding: '8px 14px', fontSize: 13, cursor: 'pointer' }}>Remind me later</button>
          <button onClick={done} style={{ background: C.pink, color: '#fff', border: 'none', borderRadius: 8, padding: '8px 14px', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>Done for today</button>
        </div>
      </div>
    </>
  );
}

// ─── compact dashboard strip ────────────────────────────────────────────────
export function BirthdayStrip({ userId, userName, role }) {
  const full = ['admin', 'manager'].includes(String(role || '').toLowerCase());
  const [range, setRange] = useState(7);
  const [expanded, setExpanded] = useState(false);
  const [filter, setFilter] = useState('all'); // all | pending | topup
  const { rows, loading, loaded, error, reload } = useBirthdays(range, !!userId);

  const todayN = rows.filter((r) => r.days_until === 0).length;
  const pendingToday = rows.filter((r) => r.days_until === 0 && !r.wished).length;
  const topupN = rows.filter((r) => r.topup_eligible).length;
  const shown = rows.filter((r) => (filter === 'pending' ? !r.wished : filter === 'topup' ? r.topup_eligible : true));
  // stay invisible until the first load, and for users with no birthdays in the coming week
  if (!userId || !loaded || (!error && rows.length === 0 && range === 7)) return null;

  const pill = (active) => ({ border: `1px solid ${active ? C.pink : C.border}`, background: active ? C.pinkSoft : '#fff', color: active ? C.pink : C.text, borderRadius: 20, padding: '4px 10px', fontSize: 12, fontWeight: 600, cursor: 'pointer' });

  return (
    <div style={{ background: '#fff', border: `1px solid ${C.border}`, borderLeft: `4px solid ${C.pink}`, borderRadius: 10, margin: '0 0 14px' }}>
      <div onClick={() => setExpanded((e) => !e)} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', cursor: 'pointer', flexWrap: 'wrap' }}>
        <span style={{ fontSize: 18 }}>🎂</span>
        <span style={{ fontWeight: 700, fontSize: 14, color: C.text }}>Customer birthdays</span>
        <span style={{ fontSize: 13, color: C.muted }}>
          {loading ? 'loading…' : error ? 'could not load' : <>
            <b style={{ color: todayN ? C.pink : C.text }}>{todayN} today</b>{pendingToday ? ` (${pendingToday} not wished)` : ''} · {rows.length} in next {range} days{topupN ? ` · ${topupN} top-up/BT eligible` : ''}
          </>}
        </span>
        <span style={{ marginLeft: 'auto', fontSize: 12, color: C.blue, fontWeight: 600 }}>{expanded ? 'Hide ▴' : 'Show ▾'}</span>
      </div>
      {expanded && (
        <div style={{ borderTop: `1px solid ${C.border}` }}>
          <div style={{ display: 'flex', gap: 6, padding: '10px 14px', flexWrap: 'wrap', alignItems: 'center' }}>
            {[[0, 'Today'], [7, '7 days'], [30, '30 days']].map(([d, l]) => <button key={d} style={pill(range === d)} onClick={() => setRange(d)}>{l}</button>)}
            <span style={{ width: 10 }} />
            {[['all', 'All'], ['pending', 'Not wished'], ['topup', 'Top-up / BT']].map(([k, l]) => <button key={k} style={pill(filter === k)} onClick={() => setFilter(k)}>{l}</button>)}
            <button style={{ ...pill(false), marginLeft: 'auto' }} onClick={reload}>↻ Refresh</button>
          </div>
          {error && <div style={{ padding: '8px 14px', color: '#B91C1C', fontSize: 13 }}>{error}</div>}
          <div style={{ maxHeight: 420, overflowY: 'auto' }}>
            {shown.map((r) => (
              <div key={r.cust_key}>
                {r.days_until > 0 && <div style={{ fontSize: 11, color: C.muted, padding: '6px 14px 0', fontWeight: 600 }}>{whenLabel(r.days_until)}</div>}
                <BirthdayRow r={r} userName={userName} showAgent={full} onChange={reload} />
              </div>
            ))}
            {!loading && !shown.length && <div style={{ padding: 20, textAlign: 'center', color: C.muted, fontSize: 13 }}>No birthdays in this range.</div>}
          </div>
          {full && <div style={{ padding: '8px 14px', fontSize: 11, color: C.muted, borderTop: `1px solid ${C.border}` }}>
            Agents see only their own customers. Rows marked "no login" belong to TMEs without a CRM account — link them from MIS → Link TME → Agent.
          </div>}
        </div>
      )}
    </div>
  );
}
