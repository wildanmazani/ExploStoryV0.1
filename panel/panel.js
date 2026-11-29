/* ExploStory Panel: Admin, Guru and Ibu Bapa.
 * Plain JS + supabase-js. Every read and change goes through the Postgres
 * functions in supabase/patch_panel.sql, which check the caller's role.
 * All user text goes in with textContent (h() below), never innerHTML. */
'use strict';

// ------------------------------------------------------------------ game data
const CHAPTERS = {
  1: { title: 'Warisan Negara Bangsa', zones: ['1_1', '1_2', '1_3', '1_4'] },
  2: { title: 'Kebangkitan Nasionalisme', zones: ['2_1', '2_2', '2_3', '2_4', '2_5', '2_6', '2_7', '2_8'] },
};
const ZONES = {
  '1_1': 'Gerbang Masa', '1_2': 'Pelabuhan Melaka', '1_3': 'Balai Penghadapan', '1_4': 'Bukit Siguntang',
  '2_1': 'Dewan Kedaulatan Rakyat', '2_2': 'Rumah Falsafah Sejagat', '2_3': 'Dermaga Asia', '2_4': 'Balai Serantau',
  '2_5': 'Tugu Pahlawan', '2_6': 'Kompleks Intelektual', '2_7': 'Maktab SITC', '2_8': 'Menara Pentadbiran',
};
const SKIN_FACES = ['melayu', 'pengakap', 'sukan', 'bomba', 'pahlawan'];
const ROLES = ['student', 'teacher', 'parent', 'admin'];
const PAGE = 50;

// ------------------------------------------------------------------ language
let lang = 'ms';
try { lang = localStorage.getItem('panel_lang') || 'ms'; } catch (e) { /* private mode */ }
const L = (ms, en) => (lang === 'en' ? en : ms);
const ROLE_NAME = {
  student: () => L('Pelajar', 'Student'), teacher: () => L('Guru', 'Teacher'),
  parent: () => L('Ibu Bapa', 'Parent'), admin: () => 'Admin', pending: () => L('Menunggu', 'Pending'),
};

// ------------------------------------------------------------------ DOM helpers
const $ = (s) => document.querySelector(s);

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const icon = (name) => h('img', { class: 'ico', src: `../assets/icons/${name}.png`, alt: '' });

function face(skin) {
  const f = SKIN_FACES.includes(skin) ? `alif_${skin}_neutral` : 'alif_neutral';
  return h('img', { class: 'face', src: `../assets/portraits/${f}.png`, alt: '',
    onerror: (e) => { e.target.style.visibility = 'hidden'; } });
}

function toast(msg, kind = '') {
  const t = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 3200);
}

function openModal(box) {
  const m = $('#modal');
  m.replaceChildren(box);
  m.hidden = false;
  m.onclick = (e) => { if (e.target === m) closeModal(); };
}
function closeModal() { $('#modal').hidden = true; $('#modal').replaceChildren(); }

// yes/no pop-up. With `typed`, the OK button waits until that word is typed.
function ask(msg, okLabel, { danger = false, typed = '' } = {}) {
  return new Promise((resolve) => {
    const done = (v) => { closeModal(); resolve(v); };
    const ok = h('button', { class: `btn ${danger ? 'red' : ''}`, onclick: () => done(true), disabled: !!typed }, okLabel);
    const input = typed ? h('input', { placeholder: typed, oninput: (e) => { ok.disabled = e.target.value !== typed; } }) : null;
    openModal(h('div', { class: 'box' },
      h('h3', {}, msg),
      typed ? h('p', { class: 'muted' }, L('Taip ', 'Type '), h('b', {}, typed), L(' untuk sahkan.', ' to confirm.')) : null,
      input,
      h('div', { class: 'actions' },
        h('button', { class: 'btn ghost', onclick: () => done(false) }, L('Batal', 'Cancel')), ok)));
    (input || ok).focus();
  });
}

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-GB') : '–');
const fmtTime = (d) => (d ? new Date(d).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : '–');
function ago(d) {
  if (!d) return L('Belum', 'Never');
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 3600) return L(`${Math.max(1, Math.round(s / 60))} min lalu`, `${Math.max(1, Math.round(s / 60))} min ago`);
  if (s < 86400) return L(`${Math.round(s / 3600)} jam lalu`, `${Math.round(s / 3600)} h ago`);
  return L(`${Math.round(s / 86400)} hari lalu`, `${Math.round(s / 86400)} d ago`);
}
const roleTag = (role, approved = true) => {
  const r = role === 'teacher' && !approved ? 'pending' : role;
  return h('span', { class: `tag ${r}` }, (ROLE_NAME[r] || (() => r))());
};
const yes = (b) => h('span', { class: b ? 'ok' : 'no' }, b ? '✓' : '✗');

function meter(pct) {
  const p = Math.round(pct || 0);
  return h('div', { class: 'row', style: 'gap:6px;flex-wrap:nowrap' },
    h('div', { class: `meter ${p < 50 ? 'low' : p < 75 ? 'mid' : ''}` }, h('i', { style: `width:${p}%` })),
    h('small', {}, `${p}%`));
}

// ------------------------------------------------------------------ progress maths (from the save)
const zoneOf = (zones, id) => (zones && zones[id]) || {};
const zonePct = (z) => (Number(z.total) > 0 ? (100 * Number(z.first_try || 0)) / Number(z.total) : null);
function masteryAvg(zones) {
  const p = Object.values(zones || {}).map(zonePct).filter((v) => v != null);
  return p.length ? p.reduce((a, b) => a + b, 0) / p.length : null;
}
const chapterDone = (s, no) => (s.chapters_done || []).some((c) => Number(c) === no);
function zoneDots(zones, no) {
  return h('div', { class: 'dots', title: `Bab ${no}` }, CHAPTERS[no].zones.map((id) => {
    const z = zoneOf(zones, id);
    const cls = z.done ? 'done' : Number(z.total) > 0 ? 'going' : '';
    return h('span', { class: `dot ${cls}`, title: `${id.replace('_', '.')} ${ZONES[id]}` });
  }), h('span', { class: 'cnt' }, `${zonesDone(zones, no)}/${CHAPTERS[no].zones.length}`));
}
function zonesDone(zones, no) { return CHAPTERS[no].zones.filter((id) => zoneOf(zones, id).done).length; }

function zoneTable(zones) {
  return h('div', { class: 'tbl-wrap' }, h('table', {},
    h('thead', {}, h('tr', {},
      h('th', {}, L('Zon', 'Zone')), h('th', {}, 'Status'),
      h('th', { class: 'num' }, L('Betul 1st', '1st try')), h('th', { class: 'num' }, L('Cuba lagi', 'Retries')),
      h('th', { class: 'num' }, 'Pau'), h('th', {}, L('Penguasaan', 'Mastery')))),
    h('tbody', {}, Object.entries(CHAPTERS).flatMap(([no, ch]) => [
      h('tr', {}, h('td', { colspan: 6, style: 'background:var(--cream);font-weight:700' }, `Bab ${no} · ${ch.title}`)),
      ...ch.zones.map((id) => {
        const z = zoneOf(zones, id);
        const pct = zonePct(z);
        return h('tr', {},
          h('td', {}, h('b', {}, id.replace('_', '.')), ' ', ZONES[id]),
          h('td', {}, z.done ? h('span', { class: 'tag green' }, '✓ ' + L('Siap', 'Done'))
            : Number(z.total) > 0 ? h('span', { class: 'tag warn' }, L('Sedang', 'In progress'))
              : h('span', { class: 'muted' }, '–')),
          h('td', { class: 'num' }, z.first_try ?? '–'),
          h('td', { class: 'num' }, z.retries ?? '–'),
          h('td', { class: 'num' }, z.hints ?? '–'),
          h('td', {}, pct == null ? '–' : meter(pct)));
      }),
    ]))));
}

function table(cols, rows, onRow) {
  return h('div', { class: 'tbl-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, cols.map((c) => h('th', { class: c.num ? 'num' : '' }, c.t)))),
    h('tbody', {}, rows.length ? rows.map((r) => h('tr', { class: onRow ? 'click' : '', onclick: onRow ? () => onRow(r) : null },
      cols.map((c) => h('td', { class: c.num ? 'num' : '' }, c.v(r)))))
      : h('tr', {}, h('td', { colspan: cols.length, class: 'muted center' }, L('Tiada data', 'No data'))))));
}

function downloadCsv(name, cols, rows) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const text = [cols.map((c) => esc(c.t)).join(','), ...rows.map((r) => cols.map((c) => esc(c.csv(r))).join(','))].join('\r\n');
  const a = h('a', { href: URL.createObjectURL(new Blob(['﻿' + text], { type: 'text/csv' })), download: name });
  document.body.append(a); a.click(); a.remove();
}

// ------------------------------------------------------------------ Supabase
let sb = null;
let me = null;

function errText(e) {
  const m = String((e && (e.message || e.error_description)) || e || '');
  const low = m.toLowerCase();
  if (e && e.code === 'PGRST202') return L('Jalankan supabase/patch_panel.sql dahulu.', 'Run supabase/patch_panel.sql first.');
  if (low.includes('admin only')) return L('Admin sahaja.', 'Admins only.');
  if (low.includes('not on yourself')) return L('Tak boleh pada akaun sendiri.', 'Not on your own account.');
  if (low.includes('invalid login')) return L('E-mel atau kata laluan salah.', 'Wrong e-mail or password.');
  if (low.includes('banned')) return L('Akaun disekat.', 'Account blocked.');
  if (low.includes('already registered')) return L('E-mel sudah didaftar.', 'E-mail already registered.');
  if (low.includes('database error saving new user')) return L('Nama pengguna sudah diambil.', 'Username taken.');
  if (low.includes('email not confirmed')) return L('Sahkan e-mel dahulu (semak Inbox/Spam).', 'Confirm your e-mail first (check Inbox/Spam).');
  if (low.includes('password should be')) return L('Kata laluan min. 6 aksara.', 'Password needs 6+ characters.');
  if (low.includes('rate limit')) return L('Terlalu banyak cubaan. Cuba sebentar lagi.', 'Too many tries. Wait a bit.');
  if (low.includes('fetch')) return L('Tiada sambungan internet.', 'No internet connection.');
  return m || L('Ralat.', 'Error.');
}

async function rpc(fn, args = {}) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) { toast(errText(error), 'bad'); throw error; }
  return data;
}

async function loadConfig() {
  let c = {};
  try {
    const r = await fetch('../config/backend.json', { cache: 'no-store' });
    if (r.ok) c = await r.json();
  } catch (e) { /* not served: use the saved one */ }
  if (!c.supabase_url) {
    try { c = JSON.parse(localStorage.getItem('panel_cfg') || '{}'); } catch (e) { c = {}; }
  }
  return c;
}

// ------------------------------------------------------------------ boot
async function boot() {
  $('#lang').textContent = lang === 'en' ? 'BM' : 'EN';
  $('#lang').onclick = () => {
    lang = lang === 'en' ? 'ms' : 'en';
    try { localStorage.setItem('panel_lang', lang); } catch (e) { /* ignore */ }
    location.reload();
  };
  $('#logout').onclick = async () => { await sb.auth.signOut(); location.hash = ''; location.reload(); };

  const cfg = await loadConfig();
  // ?setup reopens the connect form (wrong URL or key saved on this computer)
  if (new URLSearchParams(location.search).has('setup')) {
    try { localStorage.removeItem('panel_cfg'); } catch (e) { /* ignore */ }
    history.replaceState(null, '', location.pathname);
    return setupView();
  }
  if (!cfg.supabase_url || !cfg.supabase_anon_key) return setupView();
  // only https://xxxx.supabase.co: a pasted .../rest/v1/ breaks every request
  try { cfg.supabase_url = new URL(cfg.supabase_url.trim()).origin; } catch (e) { return setupView(); }
  sb = supabase.createClient(cfg.supabase_url, cfg.supabase_anon_key, { auth: { persistSession: true } });

  sb.auth.onAuthStateChange((ev) => { if (ev === 'PASSWORD_RECOVERY') newPasswordView(); });
  if (location.hash.includes('type=recovery')) return; // the event above shows the form

  const { data } = await sb.auth.getSession();
  if (!data.session) return authView();
  await enter();
}

async function enter() {
  try {
    me = await rpc('panel_me');
  } catch (e) {
    return message(L('Panel belum sedia', 'Panel not ready'), errText(e));
  }
  if (!me) return message(L('Profil tiada', 'No profile'), L('Akaun ini tiada profil.', 'This account has no profile.'));
  $('#who').textContent = `${me.display_name} · ${(ROLE_NAME[me.role] || (() => me.role))()}`;
  $('#logout').hidden = false;
  $('#logout').textContent = L('Log Keluar', 'Log Out');

  if (me.role === 'student') {
    return message(L('Ini Panel Guru & Ibu Bapa', 'This is the Teacher & Parent Panel'),
      L('Akaun pelajar main di dalam game. Guna kod kelas atau Kod Ibu Bapa di menu Profil.',
        'Student accounts play in the game. Use the class code or Parent Code in the Profile menu.'));
  }
  if (me.role === 'pending') {
    return message(L('⏳ Menunggu Kelulusan', '⏳ Waiting for Approval'),
      L('Akaun Guru anda akan disemak oleh admin. Cuba log masuk semula nanti.',
        'An admin will check your Teacher account. Log in again later.'));
  }
  route();
  window.addEventListener('hashchange', route);
}

function message(title, text) {
  $('#tabs').hidden = true;
  $('#app').replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'card center' },
    h('h2', {}, title), h('p', { class: 'muted' }, text))));
}

// ------------------------------------------------------------------ setup (local testing only)
function setupView() {
  const url = h('input', { placeholder: 'https://xxxx.supabase.co' });
  const key = h('input', { placeholder: 'anon key' });
  $('#app').replaceChildren(h('div', { class: 'auth' }, h('div', { class: 'card' },
    h('h2', {}, L('Sambung Supabase', 'Connect Supabase')),
    h('p', { class: 'muted' }, L('config/backend.json kosong. Untuk ujian di komputer ini sahaja.', 'config/backend.json is empty. For testing on this computer only.')),
    h('label', {}, 'Project URL'), url, h('label', {}, 'Anon key'), key,
    h('div', { class: 'actions', style: 'margin-top:16px' }, h('button', { class: 'btn', onclick: () => {
      try { localStorage.setItem('panel_cfg', JSON.stringify({ supabase_url: url.value.trim(), supabase_anon_key: key.value.trim() })); } catch (e) { /* ignore */ }
      location.reload();
    } }, L('Sambung', 'Connect'))))));
}

// ------------------------------------------------------------------ auth
function authView(mode = 'login') {
  $('#tabs').hidden = true;
  let role = 'teacher';
  const email = h('input', { type: 'email', autocomplete: 'email' });
  const pass = h('input', { type: 'password', autocomplete: mode === 'login' ? 'current-password' : 'new-password' });
  const user = h('input', { maxlength: 20, autocomplete: 'username' });
  const btn = h('button', { class: 'btn', style: 'width:100%;justify-content:center;margin-top:18px' },
    mode === 'login' ? L('Log Masuk', 'Log In') : L('Daftar', 'Sign Up'));
  const seg = h('div', { class: 'seg' });
  const drawSeg = () => seg.replaceChildren(
    ...[['teacher', 'sekolah', L('Guru', 'Teacher')], ['parent', 'kumpulan', L('Ibu Bapa', 'Parent')]].map(([r, ic, t]) =>
      h('button', { type: 'button', class: role === r ? 'on' : '', onclick: () => { role = r; drawSeg(); } }, icon(ic), t)));
  drawSeg();

  const submit = async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      if (mode === 'login') {
        const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
        if (error) throw error;
        await enter();
      } else {
        const name = user.value.trim();
        if (name.length < 3) throw new Error(L('Nama pengguna min. 3 aksara.', 'Username needs 3+ characters.'));
        const { data, error } = await sb.auth.signUp({
          email: email.value.trim(), password: pass.value,
          options: { data: { username: name, role, avatar: 'pelajar_1' }, emailRedirectTo: location.href.split('#')[0] },
        });
        if (error) throw error;
        if (data.session) return enter();
        message(L('📧 Semak E-mel', '📧 Check Your E-mail'),
          L('Klik pautan pengesahan, kemudian log masuk.', 'Click the confirmation link, then log in.'));
      }
    } catch (err) {
      toast(errText(err), 'bad');
    } finally { btn.disabled = false; }
  };

  const forgot = async () => {
    if (!email.value.trim()) return toast(L('Isi e-mel dahulu.', 'Enter your e-mail first.'), 'bad');
    const { error } = await sb.auth.resetPasswordForEmail(email.value.trim(), { redirectTo: location.href.split('#')[0] });
    toast(error ? errText(error) : L('Pautan dihantar ke e-mel.', 'Link sent to your e-mail.'), error ? 'bad' : 'good');
  };

  $('#app').replaceChildren(h('div', { class: 'auth' }, h('form', { class: 'card', onsubmit: submit },
    h('h1', { class: 'center' }, mode === 'login' ? L('LOG MASUK', 'LOG IN') : L('DAFTAR', 'SIGN UP')),
    h('p', { class: 'muted center' }, L('Guru · Ibu Bapa · Admin', 'Teacher · Parent · Admin')),
    mode === 'signup' ? [h('label', {}, L('Saya', 'I am a')), seg, h('label', {}, L('Nama Pengguna', 'Username')), user] : null,
    h('label', {}, L('E-mel', 'E-mail')), email,
    h('label', {}, L('Kata Laluan', 'Password')), pass,
    btn,
    mode === 'login' ? h('div', { class: 'switch' }, h('button', { type: 'button', onclick: forgot }, L('Lupa Kata Laluan?', 'Forgot Password?'))) : null,
    h('div', { class: 'switch' }, mode === 'login' ? L('Belum ada akaun? ', 'No account? ') : L('Sudah ada akaun? ', 'Have an account? '),
      h('button', { type: 'button', onclick: () => authView(mode === 'login' ? 'signup' : 'login') },
        mode === 'login' ? L('Daftar', 'Sign Up') : L('Log Masuk', 'Log In'))))));
  email.focus();
}

function newPasswordView() {
  const pass = h('input', { type: 'password', autocomplete: 'new-password' });
  $('#app').replaceChildren(h('div', { class: 'auth' }, h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.updateUser({ password: pass.value });
    if (error) return toast(errText(error), 'bad');
    toast(L('Kata laluan ditukar.', 'Password changed.'), 'good');
    history.replaceState(null, '', location.pathname);
    enter();
  } }, h('h2', {}, L('Kata Laluan Baharu', 'New Password')), pass,
  h('button', { class: 'btn', style: 'margin-top:16px' }, L('Simpan', 'Save')))));
}

// ------------------------------------------------------------------ routing
function tabsFor(role) {
  if (role === 'admin') {
    return [
      ['ringkasan', 'bintang', L('Ringkasan', 'Overview')],
      ['akaun', 'orang', L('Akaun', 'Accounts')],
      ['guru', 'sekolah', L('Guru & Kelas', 'Teachers & Classes')],
      ['ibubapa', 'kumpulan', L('Ibu Bapa', 'Parents')],
      ['maklum', 'nota', L('Maklum Balas', 'Feedback')],
      ['log', 'kitab', L('Log Admin', 'Admin Log')],
      ['kelas', 'sekolah', L('Lihat: Guru', 'View: Teacher')],
      ['anak', 'kumpulan', L('Lihat: Ibu Bapa', 'View: Parent')],
    ];
  }
  if (role === 'teacher') return [['kelas', 'sekolah', L('Kelas Saya', 'My Classes')]];
  return [['anak', 'kumpulan', L('Anak Saya', 'My Children')]];
}

const VIEWS = {
  ringkasan: summaryView, akaun: accountsView, guru: teachersView, ibubapa: parentsAdminView,
  maklum: feedbackView, log: logView, kelas: teacherView, anak: parentView,
};

function route() {
  const tabs = tabsFor(me.role);
  let id = location.hash.replace('#', '');
  if (!tabs.some((t) => t[0] === id)) id = tabs[0][0];
  const nav = $('#tabs');
  nav.hidden = tabs.length < 2;
  nav.replaceChildren(...tabs.map(([t, ic, name]) =>
    h('button', { class: t === id ? 'on' : '', onclick: () => { location.hash = t; } }, icon(ic), name)));
  closeModal();
  $('#app').replaceChildren(h('p', { class: 'muted center pad' }, '…'));
  VIEWS[id]().catch((e) => {
    $('#app').replaceChildren(h('div', { class: 'card center' }, h('p', {}, errText(e))));
  });
}

const show = (...kids) => $('#app').replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

// ================================================================== ADMIN
async function summaryView() {
  const s = await rpc('admin_summary');
  const tile = (n, k, cls = '') => h('div', { class: `tile ${cls}` }, h('div', { class: 'n' }, n ?? 0), h('div', { class: 'k' }, k));
  const max = Math.max(1, ...s.signups.map((d) => d.n));
  const total30 = s.signups.reduce((a, d) => a + d.n, 0);
  const group = (title, ...tiles) => [h('div', { class: 'group-t' }, title), h('div', { class: 'tiles' }, ...tiles)];
  show(
    h('div', { class: 'head' }, h('h1', {}, L('RINGKASAN', 'OVERVIEW'))),
    group(L('Akaun', 'Accounts'),
      tile(s.total, L('Jumlah Akaun', 'Total Accounts')),
      tile(s.students, L('Pelajar', 'Students'), 'blue'),
      tile(s.teachers, L('Guru', 'Teachers'), 'green'),
      tile(s.parents, L('Ibu Bapa', 'Parents')),
      tile(s.pending, L('Guru Menunggu', 'Teachers Pending'), s.pending ? 'red' : ''),
      tile(s.banned, L('Disekat', 'Blocked'), s.banned ? 'red' : '')),
    group(L('Aktiviti', 'Activity'),
      tile(s.new_7d, L('Baharu (7 hari)', 'New (7 days)'), 'green'),
      tile(s.active_7d, L('Aktif (7 hari)', 'Active (7 days)'), 'blue'),
      tile(s.confirmed, L('E-mel Disahkan', 'E-mail Confirmed'))),
    group(L('Pembelajaran', 'Learning'),
      tile(s.avg_level, L('Purata Level', 'Average Level')),
      tile(s.bab1_done, L('Tamat Bab 1', 'Finished Bab 1'), 'green'),
      tile(s.bab2_done, L('Tamat Bab 2', 'Finished Bab 2'), 'green'),
      tile(s.classes, L('Kelas', 'Classes'))),
    h('div', { class: 'card' },
      h('div', { class: 'chart-head' }, h('h3', {}, L('Pendaftaran 30 Hari', 'Sign-ups, 30 Days')),
        h('span', { class: 'muted' }, L(`Jumlah ${total30} · tertinggi ${max} sehari`, `${total30} total · peak ${max} a day`))),
      h('div', { class: 'bars' }, s.signups.map((d) =>
        h('div', { style: `height:${(100 * d.n) / max}%`, title: `${fmtDate(d.day)}: ${d.n}` }))),
      h('div', { class: 'bars-x' }, h('span', {}, fmtDate(s.signups[0]?.day)), h('span', {}, L('Hari ini', 'Today')))),
    s.pending ? h('div', { class: 'card row' }, h('span', { class: 'grow' }, '⏳ ',
      L(`${s.pending} Guru menunggu kelulusan`, `${s.pending} teachers waiting for approval`)),
    h('button', { class: 'btn', onclick: () => { location.hash = 'guru'; } }, L('Semak', 'Review'))) : null);
}

// ------------------------------------------------------------------ accounts
const ACCOUNT_COLS = () => [
  { t: L('Nama', 'Name'), v: (r) => h('div', { class: 'namecell' }, h('div', {}, h('b', {}, r.display_name), h('small', {}, r.email))),
    csv: (r) => r.display_name },
  { t: 'Username', v: (r) => r.username, csv: (r) => r.username, hidden: true },
  { t: L('E-mel', 'E-mail'), v: (r) => r.email, csv: (r) => r.email, hidden: true },
  { t: L('Peranan', 'Role'), v: (r) => roleTag(r.role, r.approved), csv: (r) => (r.role === 'teacher' && !r.approved ? 'pending' : r.role) },
  { t: L('E-mel Sah', 'E-mail OK'), v: (r) => yes(r.confirmed), csv: (r) => (r.confirmed ? 'ya' : 'tidak') },
  { t: L('Daftar', 'Joined'), v: (r) => fmtDate(r.created_at), csv: (r) => fmtDate(r.created_at) },
  { t: L('Log Masuk', 'Last Login'), v: (r) => ago(r.last_sign_in_at), csv: (r) => fmtTime(r.last_sign_in_at) },
  { t: 'Lvl', num: true, v: (r) => r.level, csv: (r) => r.level },
  { t: 'EXP', num: true, v: (r) => r.exp, csv: (r) => r.exp },
  { t: L('Syiling', 'Coins'), num: true, v: (r) => r.coins, csv: (r) => r.coins, hidden: true },
  { t: 'Bab', num: true, v: (r) => r.chapters, csv: (r) => r.chapters },
  { t: L('Zon', 'Zones'), num: true, v: (r) => r.zones_done, csv: (r) => r.zones_done },
  { t: L('Main', 'Played'), v: (r) => ago(r.updated_at), csv: (r) => fmtTime(r.updated_at) },
  { t: '', v: (r) => (r.banned ? h('span', { class: 'tag red' }, '⛔ ' + L('Disekat', 'Blocked')) : ''), csv: (r) => (r.banned ? 'disekat' : '') },
];

async function accountsView() {
  const st = { q: '', role: '', page: 0 };
  const search = h('input', { placeholder: L('Cari nama, e-mel, ID pemain…', 'Search name, e-mail, player ID…'), class: 'grow', style: 'min-width:200px' });
  const role = h('select', {},
    h('option', { value: '' }, L('Semua Peranan', 'All Roles')),
    ['student', 'teacher', 'pending', 'parent', 'admin'].map((r) => h('option', { value: r }, ROLE_NAME[r]())));
  const body = h('div', {});
  const cols = ACCOUNT_COLS().filter((c) => !c.hidden);

  const load = async () => {
    const d = await rpc('admin_accounts', { p_search: st.q, p_role: st.role, p_limit: PAGE, p_offset: st.page * PAGE });
    const pages = Math.max(1, Math.ceil(d.total / PAGE));
    body.replaceChildren(
      table(cols, d.rows, (r) => studentDrawer(r.user_id, load)),
      h('div', { class: 'pager' },
        h('span', { class: 'muted' }, L(`${d.total} akaun`, `${d.total} accounts`)),
        h('div', { class: 'row' },
          h('button', { class: 'btn ghost small', disabled: st.page === 0, onclick: () => { st.page--; load(); } }, '◀'),
          h('span', {}, `${st.page + 1} / ${pages}`),
          h('button', { class: 'btn ghost small', disabled: st.page + 1 >= pages, onclick: () => { st.page++; load(); } }, '▶'))));
  };
  let timer = null;
  search.oninput = () => { clearTimeout(timer); timer = setTimeout(() => { st.q = search.value.trim(); st.page = 0; load(); }, 300); };
  role.onchange = () => { st.role = role.value; st.page = 0; load(); };

  const exportAll = async () => {
    const all = [];
    for (let off = 0; ; off += 500) {
      const d = await rpc('admin_accounts', { p_search: st.q, p_role: st.role, p_limit: 500, p_offset: off });
      all.push(...d.rows);
      if (all.length >= d.total || !d.rows.length) break;
    }
    downloadCsv(`explostory_akaun_${new Date().toISOString().slice(0, 10)}.csv`, ACCOUNT_COLS(), all);
  };

  show(h('div', { class: 'head' }, h('h1', {}, L('AKAUN', 'ACCOUNTS')),
    h('button', { class: 'btn ghost', onclick: exportAll }, '⬇ CSV')),
  h('div', { class: 'row', style: 'margin-bottom:12px' }, search, role), body);
  await load();
}

// ------------------------------------------------------------------ one account (admin)
async function studentDrawer(uid, refresh) {
  const d = await rpc('admin_student', { p_uid: uid });
  if (!d) return toast(L('Akaun tiada.', 'Account not found.'), 'bad');
  const p = d.profile || {};
  const s = d.save || {};
  const banned = d.banned_until && new Date(d.banned_until) > new Date();
  const self = uid === me.user_id;
  const after = async (msg) => { toast(msg, 'good'); closeModal(); if (refresh) await refresh(); };

  // ---- actions
  const roleSel = h('select', {}, ROLES.map((r) => h('option', { value: r, selected: r === p.role }, ROLE_NAME[r]())));
  const coins = h('input', { type: 'number', min: 0, value: d.progress?.coins ?? 0, style: 'width:110px' });
  const exp = h('input', { type: 'number', min: 0, value: d.progress?.exp ?? 0, style: 'width:110px' });
  const days = h('select', {}, [[1, L('1 hari', '1 day')], [7, L('7 hari', '7 days')], [30, L('30 hari', '30 days')],
    [36500, L('Kekal', 'Permanent')]].map(([v, t]) => h('option', { value: v }, t)));

  const actions = self ? h('p', { class: 'muted' }, L('Ini akaun anda.', 'This is your account.')) : h('div', {},
    h('div', { class: 'section-t' }, icon('tetapan'), L('TINDAKAN', 'ACTIONS')),
    h('div', { class: 'row' }, h('b', { style: 'width:120px' }, L('Peranan', 'Role')), roleSel,
      h('button', { class: 'btn small', onclick: async () => {
        if (!(await ask(L(`Tukar peranan ke ${ROLE_NAME[roleSel.value]()}?`, `Change role to ${ROLE_NAME[roleSel.value]()}?`), L('Tukar', 'Change')))) return;
        await rpc('admin_set_role', { p_uid: uid, p_role: roleSel.value });
        after(L('Peranan ditukar.', 'Role changed.'));
      } }, L('Simpan', 'Save'))),
    d.progress ? h('div', { class: 'row', style: 'margin-top:8px' }, h('b', { style: 'width:120px' }, L('Progres', 'Progress')),
      icon('syiling'), coins, 'EXP', exp,
      h('button', { class: 'btn small', onclick: async () => {
        if (!(await ask(L('Simpan syiling & EXP baharu?', 'Save new coins & EXP?'), L('Simpan', 'Save')))) return;
        await rpc('admin_edit_progress', { p_uid: uid, p_coins: Number(coins.value), p_exp: Number(exp.value) });
        after(L('Disimpan. Berkuat kuasa bila pelajar log masuk semula.', 'Saved. Applies when the student logs in again.'));
      } }, L('Simpan', 'Save')),
      h('button', { class: 'btn small red', onclick: async () => {
        if (!(await ask(L('Reset SEMUA progres pelajar ini?', 'Reset ALL of this student\'s progress?'), 'Reset', { danger: true, typed: 'RESET' }))) return;
        await rpc('admin_reset_progress', { p_uid: uid });
        after(L('Progres direset.', 'Progress reset.'));
      } }, '↺ Reset')) : null,
    h('div', { class: 'row', style: 'margin-top:8px' }, h('b', { style: 'width:120px' }, L('Akaun', 'Account')),
      banned
        ? h('button', { class: 'btn small green', onclick: async () => {
          await rpc('admin_ban', { p_uid: uid, p_days: 0 });
          after(L('Sekatan dibuka.', 'Unblocked.'));
        } }, '✓ ' + L('Buka Sekatan', 'Unblock'))
        : [days, h('button', { class: 'btn small red', onclick: async () => {
          if (!(await ask(L(`Sekat ${p.username}?`, `Block ${p.username}?`), L('Sekat', 'Block'), { danger: true }))) return;
          await rpc('admin_ban', { p_uid: uid, p_days: Number(days.value) });
          after(L('Akaun disekat.', 'Account blocked.'));
        } }, '⛔ ' + L('Sekat', 'Block'))],
      h('button', { class: 'btn small red', onclick: async () => {
        if (!(await ask(L('Padam akaun ini selama-lamanya?', 'Delete this account forever?'), L('Padam', 'Delete'), { danger: true, typed: p.username }))) return;
        await rpc('admin_delete', { p_uid: uid });
        after(L('Akaun dipadam.', 'Account deleted.'));
      } }, '🗑 ' + L('Padam', 'Delete'))));

  const list = (arr, f) => (arr && arr.length ? arr.map(f).join(', ') : '–');

  openModal(h('div', { class: 'box wide' },
    h('div', { class: 'head' }, face(p.skin), h('div', { class: 'grow' },
      h('h2', {}, p.display_name || p.username), h('div', { class: 'row' }, roleTag(p.role, p.approved),
        banned ? h('span', { class: 'tag red' }, '⛔ ' + L('Disekat hingga ', 'Blocked until ') + fmtDate(d.banned_until)) : null)),
    h('button', { class: 'x', onclick: closeModal, 'aria-label': 'close' }, '✕')),
    h('div', { class: 'grid2' },
      h('dl', { class: 'kv' },
        h('dt', {}, 'Username'), h('dd', {}, p.username),
        h('dt', {}, L('E-mel', 'E-mail')), h('dd', {}, d.email || '–', ' ', yes(d.confirmed)),
        h('dt', {}, L('ID Pemain', 'Player ID')), h('dd', {}, p.player_code || '–'),
        h('dt', {}, L('Negeri', 'State')), h('dd', {}, p.negeri || '–'),
        h('dt', {}, L('Daftar', 'Joined')), h('dd', {}, fmtTime(d.created_at)),
        h('dt', {}, L('Log Masuk', 'Last Login')), h('dd', {}, fmtTime(d.last_sign_in_at))),
      h('dl', { class: 'kv' },
        h('dt', {}, L('Kelas', 'Classes')), h('dd', {}, list(d.classes, (c) => `${c.name} (${c.teacher})`)),
        h('dt', {}, L('Ibu Bapa', 'Parents')), h('dd', {}, list(d.parents, (x) => x.username)),
        p.role === 'teacher' || p.role === 'admin' ? [h('dt', {}, L('Kelas Diajar', 'Teaches')), h('dd', {}, list(d.own_classes, (c) => `${c.name} #${c.code}`))] : null,
        p.role === 'parent' ? [h('dt', {}, L('Anak', 'Children')), h('dd', {}, list(d.children, (x) => x.username))] : null,
        h('dt', {}, L('Kempen', 'Campaign')), h('dd', {}, list(d.kempen, (k) => `${k.kind}${k.stars ? ' ★' + k.stars : ''}`)),
        h('dt', {}, L('Main Terakhir', 'Last Played')), h('dd', {}, ago(d.progress?.updated_at)))),
    actions,
    d.save ? [
      h('div', { class: 'section-t' }, icon('bintang'), L('PROGRES', 'PROGRESS')),
      h('div', { class: 'stat-row', style: 'grid-template-columns:repeat(auto-fill,minmax(110px,1fr))' },
        [['Level', d.progress.level], ['EXP', d.progress.exp], [L('Syiling', 'Coins'), d.progress.coins],
          [L('Artifak', 'Artifacts'), (s.artifacts || []).length], [L('Tokoh', 'Figures'), (s.figures || []).length],
          [L('Ujian Lulus', 'Tests Passed'), (s.ujian || []).map((u) => 'Bab ' + Number(u)).join(', ') || '–'],
          [L('Pertarungan', 'Battles'), `${s.battle?.wins ?? 0}/${s.battle?.played ?? 0}`]]
          .map(([k, v]) => h('div', {}, h('b', {}, v), h('span', {}, k)))),
      zoneTable(s.zones),
      d.mastery.length ? [h('div', { class: 'section-t' }, icon('kitab'), L('PENGUASAAN KSSM', 'KSSM MASTERY')),
        table([{ t: L('Topik', 'Topic'), v: (m) => m.name }, { t: '✓', num: true, v: (m) => m.correct },
          { t: '✗', num: true, v: (m) => m.wrong }, { t: '%', v: (m) => meter(m.pct) }], d.mastery)] : null,
      h('details', { style: 'margin-top:14px' }, h('summary', { class: 'muted' }, L('Data simpanan penuh (JSON)', 'Full save data (JSON)')),
        h('pre', { style: 'max-height:300px;overflow:auto;background:#fff;padding:10px;border-radius:8px;font-size:12px' }, JSON.stringify(s, null, 2))),
    ] : h('p', { class: 'muted' }, L('Belum ada progres dalam awan.', 'No cloud progress yet.'))));
}

// ------------------------------------------------------------------ teachers & classes (admin)
async function teachersView() {
  const [pending, classes] = await Promise.all([
    rpc('admin_accounts', { p_search: '', p_role: 'pending', p_limit: 200, p_offset: 0 }),
    rpc('teacher_classes', { p_all: true }),
  ]);
  const decide = async (r, ok) => {
    if (!(await ask(ok ? L(`Luluskan ${r.username} sebagai Guru?`, `Approve ${r.username} as a Teacher?`)
      : L(`Tolak ${r.username}? (jadi akaun Pelajar)`, `Reject ${r.username}? (becomes a Student)`), ok ? L('Lulus', 'Approve') : L('Tolak', 'Reject'), { danger: !ok }))) return;
    await rpc('admin_approve_teacher', { p_uid: r.user_id, p_ok: ok });
    toast(ok ? L('Guru diluluskan.', 'Teacher approved.') : L('Ditolak.', 'Rejected.'), 'good');
    teachersView();
  };
  show(
    h('div', { class: 'head' }, h('h1', {}, L('GURU & KELAS', 'TEACHERS & CLASSES'))),
    h('div', { class: 'card' },
      h('div', { class: 'head' }, h('h2', {}, '⏳ ', L('Menunggu Kelulusan', 'Waiting for Approval')), h('span', { class: 'tag pending' }, pending.total)),
      table([
        { t: L('Nama', 'Name'), v: (r) => h('b', {}, r.username) },
        { t: L('E-mel', 'E-mail'), v: (r) => r.email },
        { t: L('E-mel Sah', 'E-mail OK'), v: (r) => yes(r.confirmed) },
        { t: L('Daftar', 'Joined'), v: (r) => fmtDate(r.created_at) },
        { t: '', v: (r) => h('div', { class: 'row' },
          h('button', { class: 'btn small green', onclick: () => decide(r, true) }, '✓ ' + L('Lulus', 'Approve')),
          h('button', { class: 'btn small ghost', onclick: () => decide(r, false) }, '✗ ' + L('Tolak', 'Reject'))) },
      ], pending.rows)),
    h('div', { class: 'card' },
      h('div', { class: 'head' }, h('h2', {}, L('Semua Kelas', 'All Classes')), h('span', { class: 'tag' }, classes.length)),
      table([
        { t: L('Kelas', 'Class'), v: (c) => h('b', {}, c.name) },
        { t: L('Guru', 'Teacher'), v: (c) => c.teacher },
        { t: L('Kod', 'Code'), v: (c) => h('code', {}, c.code) },
        { t: L('Pelajar', 'Students'), num: true, v: (c) => c.members },
        { t: L('Dicipta', 'Created'), v: (c) => fmtDate(c.created_at) },
      ], classes, (c) => classModal(c))));
}

function classModal(c) {
  const body = h('div', {}, h('p', { class: 'muted' }, '…'));
  openModal(h('div', { class: 'box wide' },
    h('div', { class: 'head' }, h('h2', {}, c.name), h('span', { class: 'code-big', style: 'font-size:20px' }, c.code),
      h('button', { class: 'x', onclick: closeModal }, '✕')),
    h('p', { class: 'muted' }, L('Guru: ', 'Teacher: '), c.teacher), body));
  classTable(c, body, true);
}

// the class table: the same one the teacher sees
async function classTable(c, into, asAdmin = false) {
  const rows = await rpc('class_students', { p_class_id: c.class_id });
  const cols = [
    { t: L('Pelajar', 'Student'), v: (r) => h('div', { class: 'namecell' }, face(r.skin), h('div', {}, h('b', {}, r.display_name), h('small', {}, r.username))), csv: (r) => r.display_name },
    { t: 'Lvl', num: true, v: (r) => r.level, csv: (r) => r.level },
    { t: 'EXP', num: true, v: (r) => r.exp, csv: (r) => r.exp },
    { t: 'Bab 1', v: (r) => zoneDots(r.zones, 1), csv: (r) => `${zonesDone(r.zones, 1)}/4` },
    { t: 'Bab 2', v: (r) => zoneDots(r.zones, 2), csv: (r) => `${zonesDone(r.zones, 2)}/8` },
    { t: L('Penguasaan', 'Mastery'), v: (r) => { const m = masteryAvg(r.zones); return m == null ? '–' : meter(m); }, csv: (r) => { const m = masteryAvg(r.zones); return m == null ? '' : Math.round(m); } },
    { t: 'Ujian', v: (r) => (r.ujian || []).map((u) => 'Bab ' + Number(u)).join(', ') || '–', csv: (r) => (r.ujian || []).join(' ') },
    { t: L('Main', 'Played'), v: (r) => ago(r.updated_at), csv: (r) => fmtTime(r.updated_at) },
  ];
  const avg = rows.map((r) => masteryAvg(r.zones)).filter((m) => m != null);
  into.replaceChildren(
    h('div', { class: 'row', style: 'margin-bottom:10px' },
      h('span', { class: 'tag' }, icon('orang'), ` ${rows.length} ` + L('pelajar', 'students')),
      h('span', { class: 'tag green' }, L('Tamat Bab 1: ', 'Bab 1 done: '), rows.filter((r) => chapterDone(r, 1)).length),
      avg.length ? h('span', { class: 'tag' }, L('Purata penguasaan ', 'Average mastery '), Math.round(avg.reduce((a, b) => a + b, 0) / avg.length) + '%') : null,
      h('span', { class: 'grow' }),
      h('span', { class: 'muted', style: 'font-size:12px' }, h('span', { class: 'dot done', style: 'display:inline-block;vertical-align:-2px' }), ' ', L('Siap', 'Done'), '  ',
        h('span', { class: 'dot going', style: 'display:inline-block;vertical-align:-2px' }), ' ', L('Sedang', 'In progress')),
      h('button', { class: 'btn ghost small', onclick: () => downloadCsv(`kelas_${c.name}.csv`, cols, rows) }, '⬇ CSV')),
    table(cols, rows, (r) => (asAdmin ? studentDrawer(r.user_id) : briefModal(r, c))));
}

// ------------------------------------------------------------------ parents (admin)
async function parentsAdminView() {
  const links = await rpc('admin_parent_links');
  show(h('div', { class: 'head' }, h('h1', {}, L('IBU BAPA', 'PARENTS')), h('span', { class: 'tag' }, links.length)),
    h('p', { class: 'muted' }, L('Pautan Ibu Bapa ↔ Anak. Klik untuk lihat akaun.', 'Parent ↔ child links. Click to open the account.')),
    table([
      { t: L('Ibu Bapa', 'Parent'), v: (l) => h('a', { href: '#ibubapa', onclick: (e) => { e.preventDefault(); e.stopPropagation(); studentDrawer(l.parent_id); } }, l.parent) },
      { t: '', v: () => '↔' },
      { t: L('Anak', 'Child'), v: (l) => h('b', {}, l.student) },
      { t: L('Sejak', 'Since'), v: (l) => fmtDate(l.created_at) },
    ], links, (l) => studentDrawer(l.student_id)));
}

// ------------------------------------------------------------------ feedback (admin)
async function feedbackView() {
  const d = await rpc('admin_feedback', { p_limit: 300 });
  const r = d.ratings;
  const avg = r.length ? (r.reduce((a, x) => a + x.stars, 0) / r.length).toFixed(2) : '–';
  const count = [5, 4, 3, 2, 1].map((n) => [n, r.filter((x) => x.stars === n).length]);
  const max = Math.max(1, ...count.map((c) => c[1]));
  const stars = (n) => '★'.repeat(n) + '☆'.repeat(5 - n);
  show(
    h('div', { class: 'head' }, h('h1', {}, L('MAKLUM BALAS', 'FEEDBACK'))),
    h('div', { class: 'grid2' },
      h('div', { class: 'card' }, h('h3', {}, L('Penilaian Game', 'Game Ratings')),
        h('div', { class: 'row', style: 'margin:8px 0' }, h('span', { class: 'px', style: 'font-size:40px' }, avg), h('span', { class: 'muted' }, `/ 5 · ${r.length} ` + L('penilaian', 'ratings'))),
        count.map(([n, c]) => h('div', { class: 'row', style: 'flex-wrap:nowrap' }, h('span', { style: 'width:70px;color:var(--gold-tx)' }, stars(n)),
          h('div', { class: 'meter grow' }, h('i', { style: `width:${(100 * c) / max}%;background:var(--gold-dk)` })), h('small', { style: 'width:30px' }, c)))),
      h('div', { class: 'card' }, h('h3', {}, L('Kempen Syiling', 'Coin Campaign')),
        h('p', {}, h('b', {}, d.kempen.filter((k) => k.kind === 'feedback').length), L(' maklum balas · ', ' feedback · '),
          h('b', {}, d.kempen.filter((k) => k.kind === 'share').length), L(' kongsi', ' shares')))),
    h('div', { class: 'card' }, h('h3', { style: 'margin-bottom:10px' }, L('Komen Penilaian', 'Rating Comments')),
      table([
        { t: L('Tarikh', 'Date'), v: (x) => fmtTime(x.created_at) },
        { t: '★', v: (x) => h('span', { style: 'color:var(--gold-tx)' }, stars(x.stars)) },
        { t: L('Komen', 'Comment'), v: (x) => x.comment || h('span', { class: 'muted' }, '–') },
        { t: L('Tempat', 'Where'), v: (x) => x.context || '' },
        { t: 'Bab', v: (x) => x.bab ?? '' },
        { t: L('Peranti', 'Device'), v: (x) => x.device || '' },
      ], r)),
    h('div', { class: 'card' }, h('h3', { style: 'margin-bottom:10px' }, L('Maklum Balas Kempen', 'Campaign Feedback')),
      table([
        { t: L('Tarikh', 'Date'), v: (x) => fmtTime(x.at) },
        { t: L('Nama', 'Name'), v: (x) => x.username || '–' },
        { t: L('E-mel', 'E-mail'), v: (x) => x.email },
        { t: L('Jenis', 'Kind'), v: (x) => h('span', { class: 'tag' }, x.kind) },
        { t: '★', v: (x) => (x.stars ? stars(x.stars) : '') },
        { t: L('Komen', 'Comment'), v: (x) => x.comment || '' },
      ], d.kempen)));
}

// ------------------------------------------------------------------ admin log
async function logView() {
  const rows = await rpc('admin_log_list', { p_limit: 300 });
  const NAMES = {
    set_role: L('Tukar peranan', 'Change role'), approve_teacher: L('Lulus guru', 'Approve teacher'),
    reject_teacher: L('Tolak guru', 'Reject teacher'), reset_progress: L('Reset progres', 'Reset progress'),
    edit_progress: L('Edit progres', 'Edit progress'), ban: L('Sekat', 'Block'), unban: L('Buka sekatan', 'Unblock'),
    delete: L('Padam akaun', 'Delete account'), delete_class: L('Padam kelas', 'Delete class'),
  };
  show(h('div', { class: 'head' }, h('h1', {}, L('LOG ADMIN', 'ADMIN LOG'))),
    table([
      { t: L('Masa', 'Time'), v: (r) => fmtTime(r.at) },
      { t: 'Admin', v: (r) => r.admin || '–' },
      { t: L('Tindakan', 'Action'), v: (r) => h('span', { class: `tag ${['delete', 'ban', 'reset_progress'].includes(r.action) ? 'red' : ''}` }, NAMES[r.action] || r.action) },
      { t: L('Sasaran', 'Target'), v: (r) => r.target || '–' },
      { t: L('Butiran', 'Detail'), v: (r) => (r.detail ? h('code', { style: 'font-size:12px' }, JSON.stringify(r.detail)) : '') },
    ], rows));
}

// ================================================================== TEACHER
async function teacherView() {
  const classes = await rpc('teacher_classes', { p_all: false });
  const name = h('input', { placeholder: L('cth. 4 Bestari', 'e.g. 4 Bestari'), maxlength: 40, class: 'grow' });
  const body = h('div', {});
  let current = classes[0] || null;

  const create = async (e) => {
    e.preventDefault();
    const r = await rpc('create_class', { p_name: name.value });
    if (r.status !== 'ok') return toast(r.status === 'short' ? L('Isi nama kelas.', 'Enter a class name.') : L('Guru sahaja.', 'Teachers only.'), 'bad');
    toast(L(`Kelas dicipta: kod ${r.code}`, `Class created: code ${r.code}`), 'good');
    teacherView();
  };

  const chips = classes.length > 1 ? h('div', { class: 'row', style: 'margin-bottom:12px' }) : null;
  const drawChips = () => chips && chips.replaceChildren(...classes.map((c) =>
    h('button', { class: 'chip', style: 'color:var(--wood);border-color:var(--wood)' + (c === current ? ';background:var(--gold)' : ''),
      onclick: () => { current = c; drawChips(); draw(); } }, `${c.name} · ${c.members}`)));

  const draw = () => {
    body.replaceChildren();
    if (!current) {
      body.append(h('div', { class: 'card center pad' }, h('h3', {}, L('Belum ada kelas', 'No classes yet')),
        h('p', { class: 'muted' }, L('Cipta kelas, beri kod kepada pelajar.', 'Create a class and give students the code.'))));
      return;
    }
    const tbl = h('div', {}, h('p', { class: 'muted' }, '…'));
    const cls = current;
    body.append(h('div', { class: 'card' },
      h('div', { class: 'head' },
        h('h2', {}, cls.name),
        h('div', { class: 'center' }, h('div', { class: 'code-big' }, cls.code),
          h('div', { class: 'muted', style: 'font-size:12px' }, L('Game › Profil › Sertai Kelas', 'Game › Profile › Join Class'))),
        h('button', { class: 'btn ghost small', onclick: async () => {
          if (!(await ask(L(`Padam kelas ${cls.name}?`, `Delete class ${cls.name}?`), L('Padam', 'Delete'), { danger: true }))) return;
          await rpc('delete_class', { p_class_id: cls.class_id });
          teacherView();
        } }, '🗑 ' + L('Padam Kelas', 'Delete Class'))),
      tbl));
    classTable(cls, tbl);
  };

  show(
    h('div', { class: 'head' }, h('h1', {}, L('KELAS SAYA', 'MY CLASSES'))),
    h('form', { class: 'card row', onsubmit: create, style: 'margin-bottom:16px' }, icon('sekolah'), name,
      h('button', { class: 'btn' }, '+ ' + L('Cipta Kelas', 'Create Class'))),
    chips, body);
  drawChips();
  draw();
}

// one student, read-only (teacher and parent)
function briefModal(r, cls) {
  openModal(h('div', { class: 'box wide' },
    h('div', { class: 'head' }, face(r.skin), h('div', { class: 'grow' }, h('h2', {}, r.display_name), h('span', { class: 'muted' }, r.username, r.negeri ? ' · ' + r.negeri : '')),
      h('button', { class: 'x', onclick: closeModal }, '✕')),
    h('div', { class: 'stat-row', style: 'grid-template-columns:repeat(auto-fill,minmax(110px,1fr))' },
      [['Level', r.level], ['EXP', r.exp], [L('Syiling', 'Coins'), r.coins], [L('Artifak', 'Artifacts'), r.artifacts],
        [L('Ujian Lulus', 'Tests Passed'), (r.ujian || []).map((u) => 'Bab ' + Number(u)).join(', ') || '–'],
        [L('Pertarungan', 'Battles'), `${r.battle?.wins ?? 0}/${r.battle?.played ?? 0}`], [L('Main', 'Played'), ago(r.updated_at)]]
        .map(([k, v]) => h('div', {}, h('b', {}, v), h('span', {}, k)))),
    zoneTable(r.zones),
    cls ? h('div', { class: 'actions' }, h('button', { class: 'btn ghost small', onclick: async () => {
      if (!(await ask(L(`Keluarkan ${r.display_name} dari kelas?`, `Remove ${r.display_name} from the class?`), L('Keluarkan', 'Remove'), { danger: true }))) return;
      await rpc('remove_student', { p_class_id: cls.class_id, p_student: r.user_id });
      route();
    } }, L('Keluarkan dari Kelas', 'Remove from Class'))) : null));
}

// ================================================================== PARENT
async function parentView() {
  const kids = await rpc('my_children');
  const code = h('input', { placeholder: '000000', maxlength: 6, inputmode: 'numeric', style: 'width:140px;font-size:20px;letter-spacing:4px' });
  const link = async (e) => {
    e.preventDefault();
    const r = await rpc('link_child', { p_code: code.value.trim() });
    const msg = {
      ok: [L(`${r.name} ditambah!`, `${r.name} added!`), 'good'],
      already: [L(`${r.name} sudah ada.`, `${r.name} is already linked.`), ''],
      invalid: [L('Kod salah atau tamat tempoh.', 'Wrong or expired code.'), 'bad'],
      notparent: [L('Akaun Ibu Bapa sahaja.', 'Parent accounts only.'), 'bad'],
    }[r.status] || [r.status, 'bad'];
    toast(msg[0], msg[1]);
    if (r.status === 'ok') parentView();
  };

  const card = (k) => h('div', { class: 'card kid' },
    h('div', { class: 'row' }, face(k.skin), h('div', { class: 'grow' }, h('h3', {}, k.display_name), h('span', { class: 'muted' }, L('Main ', 'Played '), ago(k.updated_at)))),
    h('div', { class: 'stat-row' }, [['Level', k.level], ['EXP', k.exp], [L('Syiling', 'Coins'), k.coins]].map(([a, b]) => h('div', {}, h('b', {}, b), h('span', {}, a)))),
    Object.keys(CHAPTERS).map((no) => {
      const n = Number(no);
      return h('div', { style: 'margin:8px 0' },
        h('div', { class: 'row', style: 'justify-content:space-between' }, h('b', {}, `Bab ${n}`),
          chapterDone(k, n) ? h('span', { class: 'tag green' }, '✓ ' + L('Tamat', 'Finished')) : null),
        zoneDots(k.zones, n));
    }),
    h('div', { class: 'row', style: 'margin-top:12px' },
      h('span', { class: 'grow' }, (() => { const m = masteryAvg(k.zones); return m == null ? '' : [L('Penguasaan ', 'Mastery '), meter(m)]; })()),
      h('button', { class: 'btn small', onclick: () => briefModal(k) }, L('Butiran', 'Details')),
      h('button', { class: 'btn small ghost', onclick: async () => {
        if (!(await ask(L(`Buang ${k.display_name} dari senarai?`, `Remove ${k.display_name} from your list?`), L('Buang', 'Remove'), { danger: true }))) return;
        await rpc('unlink_child', { p_student: k.user_id });
        parentView();
      } }, '✕')));

  show(
    h('div', { class: 'head' }, h('h1', {}, L('ANAK SAYA', 'MY CHILDREN'))),
    h('form', { class: 'card', onsubmit: link, style: 'margin-bottom:16px' },
      h('div', { class: 'row' }, icon('kunci'), h('b', {}, L('Tambah Anak', 'Add Child')), code,
        h('button', { class: 'btn' }, '+ ' + L('Tambah', 'Add'))),
      h('p', { class: 'muted', style: 'margin:8px 0 0;font-size:13px' },
        L('Anak buka game › Profil › Kod Ibu Bapa. Kod sah 24 jam.', 'Your child opens the game › Profile › Parent Code. Valid for 24 hours.'))),
    kids.length ? h('div', { class: 'kids' }, kids.map(card))
      : h('div', { class: 'card center pad' }, h('h3', {}, L('Belum ada anak dipautkan', 'No children linked yet'))));
}

boot();
