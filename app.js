import { VERSION, createKernel, approve, interpret, briefing, hashPasscode, log, dayKey, importPrototype } from './core.js';
import { store } from './storage.js';
import { createVoice, recognitionAvailable } from './voice.js';
import { enrolFaceId, verifyFaceId, requirePasscode, destroyAll } from './security.js';

const $ = (s) => document.querySelector(s);
// Text is always set as text, never as HTML.
function h(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) k.startsWith('on') ? e.addEventListener(k.slice(2), v) : k in e ? (e[k] = v) : e.setAttribute(k, v);
  e.append(...kids.filter(k => k != null && k !== false));
  return e;
}
let mic = { active: false, level: 0, mode: '' }, talking = false, raf = 0;
let kernel, voice, tab = 'home', chat = [], micNote = 'Microphone off', editing = null;

// ---- dialog ----
function ask(title, body, fields = [], okText = 'CONFIRM') {
  const d = $('#dlg');
  if (d.open) return Promise.resolve(null);
  return new Promise(res => {
    const inputs = fields.map(f => h('input', { type: f.type || 'text', placeholder: f.label, autocomplete: 'off' }));
    const finish = (v) => { d.close(); res(v); };
    d.replaceChildren(h('h2', {}, title), h('pre', {}, body), ...inputs,
      h('div', { className: 'row' },
        h('button', { onclick: () => finish(null) }, 'CANCEL'),
        h('button', { onclick: (e) => e.isTrusted && finish(inputs.map(i => i.value)) }, okText)));
    d.oncancel = () => res(null);
    d.showModal();
  });
}
const tell = (title, body) => ask(title, body, [], 'OK');
async function guard(fn) {
  try { if (await fn() === false) return; } catch (e) {
    await kernel?.change(d => log(d, 'error', String(e.message || e))).catch(() => {});
    await tell('ERROR', String(e.message || e));
  }
  render();
}

// Runs an action; AMBER ones are approved by the owner for that exact payload.
async function act(type, payload, { actor = 'owner', confirmText } = {}) {
  let approvalId;
  if (confirmText) {
    if (!await ask('AMBER: APPROVAL REQUIRED', confirmText, [], 'APPROVE')) return false;
    approvalId = await kernel.change(d => approve(d, 'owner', type, payload));
  }
  const r = await kernel.submit({ type, payload, actor, approvalId });
  if (r !== 'done') throw new Error(`Not completed (${r}). See the audit log under ADMIN.`);
  return true;
}
const needsConfirm = {
  'memory.add': (p) => `Save to memory on this iPhone?\n\n"${p.text}"`,
};

async function command(text) {
  if (!text.trim() || kernel.state.halted) return;
  const r = interpret(kernel.state, text);
  let reply = r.reply;
  if (r.action) {
    const c = needsConfirm[r.action.type]?.(r.action.payload);
    if (c) voice.say('That needs your approval.', kernel.state.settings.voice);
    if (!await act(r.action.type, r.action.payload, { actor: 'assistant', confirmText: c })) reply = 'Not saved. You did not approve it.';
  }
  answer(text, reply);
}
function answer(asked, reply) {
  chat = chat.concat({ me: true, text: asked }, { me: false, text: reply }).slice(-30);
  if (kernel.state.settings.speak) voice.say(reply, kernel.state.settings.voice);
}

async function startVoice() {
  let transcribe = false;
  if (recognitionAvailable) {
    const granted = kernel.state.permissions.find(p => p.id === 'apple-speech' && !p.revoked);
    if (granted) transcribe = true;
    else {
      const a = await ask('CONNECTION REQUEST',
`1. Data leaving: your voice audio while the conversation is on.
2. Recipient: Apple (Safari speech recognition).
3. Why: this web app cannot turn speech into text itself.
4. Use: transcribing your commands.
5. Risk: audio may be processed on Apple servers, outside your control.
6. Local alternative: type, or use keyboard dictation (check your iOS dictation privacy settings).
7. Duration: recurring, until you revoke it under ADMIN.

CANCEL runs a local microphone level test instead.`, [], 'APPROVE');
      transcribe = !!a;
      await kernel.change(d => {
        if (a) d.permissions = d.permissions.filter(p => p.id !== 'apple-speech').concat({ id: 'apple-speech', label: 'Voice audio to Apple', granted: new Date().toISOString(), revoked: false });
        log(d, a ? 'connection.approved' : 'connection.refused', 'Apple speech recognition');
      });
    }
  }
  if (transcribe) await kernel.change(d => log(d, 'connection.start', 'Apple speech recognition session'));
  await voice.start(transcribe);
}

// ---- screens ----
const card = (title, badge, ...body) => h('article', { className: 'panel' }, h('h2', {}, title, badge && h('span', { className: 'count' }, badge)), ...body);
const summary = (lines, none) => lines.length ? lines.slice(-3).map(t => h('div', { className: 'item' }, t)) : [h('div', { className: 'item' }, none)];
const go = (name) => { taskMode = false; if (voice.active) voice.stop(); tab = name; editing = null; render(); scrollTo(0, 0); };
const money = () => '£' + (kernel.state.spend || []).reduce((n, x) => n + x.amount, 0).toFixed(2);
const when = (d) => d ? new Date(d).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '';

async function addEntry(list, title, dated) {
  const v = await ask(title, '', [{ label: 'Description' }, ...(dated ? [{ label: 'Date and time', type: 'datetime-local' }] : [])], 'SAVE');
  if (!v || !v[0].trim()) return false;
  await act('item.add', { list, text: v[0], date: v[1] || null });
}
async function addSpend() {
  const v = await ask('LOG MANUAL EXPENSE', 'Amount in pounds. No bank access.', [{ label: '0.00', type: 'number' }], 'SAVE');
  if (!v) return false;
  await act('spend.add', { amount: v[0] });
}
const entries = (list) => (kernel.state[list] || []).map(x => h('div', { className: 'item' },
  h('span', {}, x.text + (x.date ? ' · ' + when(x.date) : '')),
  h('button', { onclick: () => guard(() => act('item.delete', { list, id: x.id }, { confirmText: `Delete "${x.text}"?` })) }, 'DELETE')));

// Fixed artwork only: nothing typed by anyone is ever put through innerHTML.
const art = (markup, cls) => { const e = h('span', { className: cls, 'aria-hidden': 'true' }); e.innerHTML = markup; return e; };
const svg = (body, box = '0 0 24 24') => `<svg viewBox="${box}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">${body}</svg>`;
const ICON = {
  home: svg('<path d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"/>'),
  intel: svg('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/><path d="M12 1v4M12 19v4M1 12h4M19 12h4"/>'),
  memory: svg('<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 4 16 4 16 0V5M4 12c0 4 16 4 16 0"/>'),
  ops: svg('<path d="M9 4H5v17h14V4h-4M9 2h6v4H9zM8 11l1 1 2-2M13 11h3M8 16l1 1 2-2M13 16h3"/>'),
  system: svg('<circle cx="12" cy="12" r="3.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/><circle cx="12" cy="12" r="7"/>'),
  crown: svg('<path d="M8 30L4 10l12 9 8-14 8 14 12-9-4 20zM8 35h32"/>', '0 0 48 40'),
};
const panel = (title, cls, ...body) => h('section', { className: 'panel ' + cls }, h('h2', {}, ...[title].flat()), ...body);
const EVENTS = { 'event.done': 'Action completed', 'event.denied': 'Action refused', 'event.failed': 'Action failed', 'approval.granted': 'Approval given',
  'settings.saved': 'Settings saved', 'security.passcode.set': 'Passcode set', 'security.faceid.enrolled': 'Face ID enrolled', 'security.restart': 'System restarted', 'error': 'Error logged' };
ICON.brain = svg('<path d="M12 4c-4-3-9 1-7 5-3 2-2 7 1 8 1 4 5 4 6 2 1 2 5 2 6-2 3-1 4-6 1-8 2-4-3-8-7-5zM12 4v15"/>');
ICON.shield = svg('<path d="M12 2l8 3v6c0 6-4 9-8 11-4-2-8-5-8-11V5zM8 12l3 3 5-6"/>');
ICON.lock = svg('<path d="M6 11h12v10H6zM8 11V7a4 4 0 018 0v4"/>');
ICON.folder = svg('<path d="M3 6h7l2 3h9v10H3z"/>');
ICON.globe = svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c6 6 6 12 0 18M12 3c-6 6-6 12 0 18"/>');
ICON.chart = svg('<path d="M5 20v-7M12 20V4M19 20V9"/>');

const DONE = { 'task.add': 'Task added', 'task.edit': 'Task edited', 'task.complete': 'Task completed', 'task.reopen': 'Task reopened', 'task.delete': 'Task deleted',
  'memory.add': 'Memory saved', 'memory.edit': 'Memory corrected', 'memory.delete': 'Memory deleted', 'item.add': 'Entry added', 'item.delete': 'Entry deleted', 'spend.add': 'Expense logged' };
// Task mode: whatever is typed in the box becomes a task.
let taskMode = false;
const asTask = () => taskMode || tab === 'ops';
const paintBox = () => { $('#cmd').placeholder = asTask() ? 'Type a new task…' : 'Enter your instruction…'; };
// focus() must run inside the tap itself, or iOS will not open the keyboard.
const newTask = () => { taskMode = true; paintBox(); $('#cmd').focus(); };
async function addTyped(text) {
  if (kernel.state.halted) return;
  await act('task.add', interpret(kernel.state, 'add task ' + text).action.payload);
  taskMode = false;
}
const BARS = 31;
function orbText() {
  const faults = kernel.state.events.some(e => e.status === 'quarantined');
  if (talking) return ['SPEAKING', mic.active ? 'TAP TO END' : 'TAP FOR VOICE'];
  if (mic.active) return [mic.mode === 'listen' ? 'LISTENING' : mic.mode === 'test' ? 'MIC TEST' : 'STARTING', 'TAP TO END'];
  return [faults ? 'ATTENTION' : 'OPERATIONAL', 'TAP FOR VOICE'];
}
// Bars follow the real microphone level in the mic test. Apple recognition and spoken replies expose no audio, so those are animated.
function drawWave(t = 0) {
  const bars = document.querySelectorAll('#wave i');
  const live = talking || mic.active;
  bars.forEach((b, i) => {
    const env = Math.sin(Math.PI * (i + .5) / BARS) ** 1.4;
    const move = .25 + .75 * Math.abs(Math.sin(t / 130 + i * 1.9) * Math.cos(t / 310 + i * .53));
    const power = !live ? 0 : talking || mic.mode === 'listen' ? move : mic.level * (.5 + .5 * move);
    b.style.height = Math.max(2, 34 * env * power) + 'px';
  });
  cancelAnimationFrame(raf);
  if (live) raf = requestAnimationFrame(drawWave);
}
function paintOrb() {
  const orb = $('#orb');
  if (!orb) return;
  const [state, hint] = orbText();
  orb.classList.toggle('on', mic.active);
  $('#orbstate').textContent = state;
  $('#orbhint').textContent = hint;
}

const deadman = () => {
  const button = (id, label, fn) => h('div', { className: 'hazard' }, h('div', { className: 'well' }, h('button', { id, onclick: (e) => e.isTrusted && guard(fn) }, label)));
  return h('section', { className: 'panel deadman', 'aria-label': 'Project Deadman' },
    button('red', 'MASTER WARNING', red), h('div', { className: 'dt' }, 'PROJECT', h('br'), 'DEADMAN'), button('black', 'MASTER CAUTION', black));
};

function home() {
  const s = kernel.state, today = dayKey(Date.now());
  const armed = !!(s.admin && s.faceId), apple = s.permissions.some(p => p.id === 'apple-speech' && !p.revoked);
  const tasks = [...s.tasks.filter(t => !t.done).sort((a, b) => b.priority - a.priority), ...s.tasks.filter(t => t.done && dayKey(t.done) === today)].slice(0, 5);
  const feed = s.audit.filter(a => EVENTS[a.what]).slice(-4).reverse();
  const status = (icon, label, value, warn) => h('div', { className: 'st' }, art(ICON[icon], 'ico'), h('span', {}, label), h('b', { className: warn ? 'warn' : '' }, value));
  const quick = (icon, label, fn) => h('button', { className: 'q', disabled: !fn, onclick: fn || (() => {}) }, art(ICON[icon], 'ico'), label, !fn && h('small', {}, 'SOON'));
  const [state, hint] = orbText();
  return [
    h('div', { className: 'mid' },
      panel('System status', 'side', status('brain', 'AI ENGINE', 'NONE', true), status('shield', 'SECURITY', armed ? 'ARMED' : 'NOT SET', !armed), status('lock', 'NETWORK', apple ? 'APPLE' : 'LOCAL', apple), status('memory', 'STORAGE', 'LOCAL')),
      h('button', { id: 'orb', className: 'orb' + (mic.active ? ' on' : ''), 'aria-label': 'Start or end voice', onclick: () => guard(toggleVoice) },
        h('strong', {}, 'D.A.M.I.E.N.'), h('span', { id: 'wave', 'aria-hidden': 'true' }, ...Array.from({ length: BARS }, () => h('i'))),
        h('em', { id: 'orbstate' }, state), h('small', { id: 'orbhint' }, hint)),
      panel('Operating mode', 'side', ...['STANDARD', 'EXECUTIVE', 'INTELLIGENCE', 'TACTICAL', 'FOCUS'].map((m, i) =>
        h('div', { className: 'md ' + (i ? 'off' : 'on'), title: i ? 'Not available yet' : 'Active' }, h('i'), m)))),
    h('div', { className: 'row2' },
      panel([h('span', {}, 'Mission / tasks'), h('button', { id: 'newtask', className: 'all add', onclick: newTask }, '＋ TASK')], 'tasks', ...(tasks.length ? tasks.map(t => h('div', { className: 'tk' },
        h('button', { className: 'tick' + (t.done ? ' done' : ''), 'aria-label': (t.done ? 'Reopen ' : 'Complete ') + t.title, onclick: () => guard(() => act(t.done ? 'task.reopen' : 'task.complete', { id: t.id })) }),
        h('span', {}, t.title), h('b', { className: t.done ? 'ok' : t.priority ? 'warn' : '' }, t.done ? 'DONE' : t.priority ? 'PRIORITY' : 'PENDING')))
        : [h('button', { className: 'empty', onclick: newTask }, 'No tasks. Tap to add one.')])),
      panel('Quick access', 'quick', h('div', { className: 'qg' }, quick('folder', 'FILES'), quick('globe', 'RESEARCH'), quick('chart', 'ANALYTICS'), quick('system', 'SETTINGS', () => go('system'))))),
    panel([h('span', {}, 'Activity feed'), h('button', { className: 'all', onclick: () => go('system') }, 'VIEW ALL →')], 'activity',
      ...(feed.length ? feed.map(a => h('div', { className: 'fd' }, h('small', {}, new Date(a.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })), h('i'), h('span', {}, a.what === 'event.done' ? DONE[a.detail.split(' ')[0]] || EVENTS[a.what] : EVENTS[a.what]))) : [h('div', { className: 'none' }, 'Nothing yet.')])),
  ];
}

const intel = () => [panel('Intelligence centre', '', h('p', {}, 'IN DEVELOPMENT.'), h('p', { className: 'muted' }, 'No research, monitoring or outside information is connected.'))];

function chatScreen() {
  return [card('Assistant communications', 'NO AI MODEL',
    h('div', { id: 'chatlog' }, h('div', { className: 'bubble' }, 'Ready. I am not an AI model. Ask "help" to see what I understand.'),
      ...chat.map(m => h('div', { className: 'bubble' + (m.me ? ' user' : '') }, h('pre', {}, m.text)))),
    h('button', { onclick: () => { if (kernel.state.settings.speak) voice.prime(); answer('Brief me', briefing(kernel.state)); render(); } }, 'BRIEF ME'))];
}

function diary() {
  return [
    card('Diary', 'MANUAL', ...entries('appointments'), h('button', { onclick: () => guard(() => addEntry('appointments', 'ADD APPOINTMENT', true)) }, '＋ Appointment')),
    card('Projects', null, ...entries('projects')), card('Household', null, ...entries('household')),
    card('Expenses', money(), ...(kernel.state.spend || []).slice(-20).map(x => h('div', { className: 'item' }, `£${x.amount.toFixed(2)} · ${x.at.slice(0, 10)}`))),
  ];
}

function tasks() {
  const t0 = kernel.state.tasks.find(t => t.id === editing);
  const title = h('input', { id: 'ttitle', placeholder: 'Task', value: t0?.title || '' });
  const due = h('input', { type: 'date', value: t0?.due || '' });
  const pri = h('input', { type: 'checkbox', checked: !!t0?.priority });
  const save = (e) => { e.preventDefault(); guard(async () => {
    const p = { title: title.value, due: due.value || null, priority: pri.checked };
    if (t0) p.id = t0.id;
    await act(t0 ? 'task.edit' : 'task.add', p); editing = null;
  }); };
  const list = [...kernel.state.tasks].sort((a, b) => !!a.done - !!b.done || b.priority - a.priority);
  return [
    h('form', { className: 'panel', onsubmit: save }, h('h2', {}, t0 ? 'EDIT TASK' : 'NEW TASK'), title, due, h('label', {}, pri, 'Priority'), h('p', {}, h('button', {}, 'SAVE'))),
    h('div', { className: 'panel' }, h('h2', {}, 'TASKS'), !list.length && 'No tasks.',
      ...list.map(t => h('div', { className: 'item' + (t.done ? ' done' : '') },
        h('div', { className: 't' }, (t.priority ? '▲ ' : '') + t.title), t.due && h('small', {}, 'Due ' + t.due),
        h('div', { className: 'row' },
          h('button', { onclick: () => guard(() => act(t.done ? 'task.reopen' : 'task.complete', { id: t.id })) }, t.done ? 'REOPEN' : 'DONE'),
          h('button', { onclick: () => { editing = t.id; render(); scrollTo(0, 0); } }, 'EDIT'),
          h('button', { onclick: () => guard(() => act('task.delete', { id: t.id }, { confirmText: `Delete task "${t.title}"?` })) }, 'DELETE'))))),
  ];
}

function memory() {
  const m0 = kernel.state.memory.find(m => m.id === editing);
  const text = h('input', { id: 'mtext', placeholder: 'Fact to remember', value: m0?.text || '' });
  const kind = h('select', {}, h('option', { value: 'confirmed' }, 'Confirmed fact'), h('option', { value: 'assumption' }, 'Assumption'));
  kind.value = m0?.kind || 'confirmed';
  const save = (e) => { e.preventDefault(); guard(async () => {
    const p = { text: text.value, kind: kind.value };
    if (m0) p.id = m0.id;
    if (!await act(m0 ? 'memory.edit' : 'memory.add', p, { confirmText: `Save to memory on this iPhone?\n\n"${p.text}"` })) return false;
    editing = null;
  }); };
  return [
    h('form', { className: 'panel', onsubmit: save }, h('h2', {}, m0 ? 'CORRECT MEMORY' : 'NEW MEMORY'), text, kind, h('button', {}, 'SAVE')),
    h('div', { className: 'panel' }, h('h2', {}, 'STORED ON THIS DEVICE'), !kernel.state.memory.length && 'Nothing saved.',
      ...kernel.state.memory.map(m => h('div', { className: 'item' }, h('div', {}, m.text),
        h('small', {}, `${m.kind} · ${m.created.slice(0, 10)} · ${m.source}${m.history.length ? ` · ${m.history.length} earlier version(s)` : ''}`),
        ...m.history.map(v => h('div', {}, h('small', {}, `was: ${v.text}`))),
        h('div', { className: 'row' },
          h('button', { onclick: () => { editing = m.id; render(); scrollTo(0, 0); } }, 'CORRECT'),
          h('button', { onclick: () => guard(() => act('memory.delete', { id: m.id }, { confirmText: `Permanently delete:\n"${m.text}"?` })) }, 'DELETE'))))),
  ];
}

function admin() {
  const s = kernel.state;
  const speak = h('input', { type: 'checkbox', checked: s.settings.speak });
  const found = voice.voices();
  const pick = h('select', { id: 'voicepick', 'aria-label': 'Voice' }, ...found.map(v => h('option', { value: v.voiceURI }, v.name)));
  if (found.some(v => v.voiceURI === s.settings.voice)) pick.value = s.settings.voice;
  return [
    h('div', { className: 'panel' }, h('h2', {}, 'SETTINGS'), h('label', {}, speak, 'Speak replies (on-device voices only)'),
      h('p', {}, found.length ? 'Voice' : 'No British voices reported yet. Leave this screen and come back.'), found.length > 0 && pick,
      h('div', { className: 'row' },
        found.length > 0 && h('button', { onclick: () => { voice.prime(); voice.say(`Good evening, ${s.settings.name}. All systems are in order.`, pick.value); } }, 'TEST VOICE'),
        h('button', { onclick: () => guard(() => kernel.change(d => { d.settings.speak = speak.checked; if (pick.value) d.settings.voice = pick.value; log(d, 'settings.saved'); })) }, 'SAVE'))),
    h('div', { className: 'panel' }, h('h2', {}, 'ADMINISTRATOR'),
      h('p', {}, `Passcode: ${s.admin ? 'set' : 'NOT SET'} · Face ID: ${s.faceId ? 'enrolled' : 'NOT ENROLLED'}`),
      h('div', { className: 'row' },
        h('button', { onclick: () => guard(setPasscode) }, s.admin ? 'CHANGE PASSCODE' : 'SET PASSCODE'),
        h('button', { disabled: !s.admin || !!s.faceId, onclick: () => guard(enrol) }, 'ENROL FACE ID'))),
    h('div', { className: 'panel' }, h('h2', {}, 'PERMISSIONS'), !s.permissions.length && 'No external access granted.',
      ...s.permissions.map(p => h('div', { className: 'item' }, `${p.label}: ${p.revoked ? 'REVOKED' : 'granted ' + p.granted.slice(0, 10)}`,
        !p.revoked && h('button', { onclick: () => guard(() => { voice.stop(); return kernel.change(d => { d.permissions.find(x => x.id === p.id).revoked = true; log(d, 'permission.revoked', p.label); }); }) }, 'REVOKE')))),
    h('div', { className: 'panel' }, h('h2', {}, 'NOT YET AVAILABLE'), h('pre', {}, 'AI model · Notifications · Calendar · Intelligence Centre · Service integration · Level 4 autonomy · Encryption at rest · Backup/export')),
    h('div', { className: 'panel' }, h('h2', {}, `AUDIT LOG · v${VERSION}`),
      ...s.audit.slice(-60).reverse().map(a => h('div', { className: 'item' }, h('small', {}, `${new Date(a.at).toLocaleString('en-GB')}  ${a.what} ${a.detail}`)))),
  ];
}

async function setPasscode() {
  if (kernel.state.admin) {
    const c = await ask('CURRENT PASSCODE', '', [{ label: 'Current passcode', type: 'password' }]);
    if (!c) return;
    await requirePasscode(kernel, c[0]);
  }
  const v = await ask('ADMINISTRATOR PASSCODE', 'At least 6 characters. Different from your iPhone passcode. There is no recovery.', [{ label: 'New passcode', type: 'password' }, { label: 'Repeat', type: 'password' }]);
  if (!v) return;
  if (v[0].length < 6 || v[0] !== v[1]) throw new Error('Passcodes must match and be at least 6 characters');
  const hash = await hashPasscode(v[0]);
  await kernel.change(d => { d.admin = hash; log(d, 'security.passcode.set'); });
}
async function enrol() {
  if (!await ask('FACE ID', 'iOS will create a passkey for DAMIEN. Passkeys may sync through iCloud Keychain to Apple devices. It contains none of your tasks or memory.', [], 'CONTINUE')) return;
  const faceId = await enrolFaceId();
  await kernel.change(d => { d.faceId = faceId; log(d, 'security.faceid.enrolled'); });
}

async function red() {
  if (!kernel.state.admin) return tell('NOT ARMED', 'Set an administrator passcode under ADMIN first. To stop the microphone, tap END CONVERSATION.');
  const v = await ask('MASTER WARNING', 'Emergency shutdown. Stops voice and blocks all actions. Data is kept.', [{ label: 'Administrator passcode', type: 'password' }], 'SHUT DOWN');
  if (!v) return;
  await requirePasscode(kernel, v[0]);
  voice.stop();
  await kernel.change(d => { d.halted = true; log(d, 'security.RED.shutdown'); });
}

async function black() {
  const s = kernel.state;
  if (!s.admin || !s.faceId) return tell('NOT ARMED', 'Set a passcode and enrol Face ID under ADMIN first.');
  if (!await ask('MASTER CAUTION', 'Step 1 of 3: Face ID.', [], 'AUTHENTICATE')) return;
  await verifyFaceId(s.faceId);
  const p = await ask('STEP 2 OF 3', 'Administrator passcode.', [{ label: 'Passcode', type: 'password' }], 'CONTINUE');
  if (!p) return;
  await requirePasscode(kernel, p[0]);
  const c = await ask('STEP 3 OF 3: IRREVERSIBLE', 'Erases all DAMIEN data on this device. Cannot be undone.\nNot erased: device backups, the passkey (delete it in the Passwords app), the home screen icon, records held by others.\n\nType DESTROY.', [{ label: 'Type DESTROY' }], 'ERASE EVERYTHING');
  if (!c) return;
  if (c[0] !== 'DESTROY') throw new Error('Cancelled: confirmation word did not match');
  voice.stop();
  await destroyAll(store);
  kernel = null;
  document.body.replaceChildren(h('main', {}, h('h1', {}, 'DATA ERASED'), h('p', {}, 'Delete the DAMIEN icon, then delete the DAMIEN passkey in the Passwords app.')));
}

function halted() {
  return [h('div', { className: 'panel' }, h('h2', {}, 'SYSTEM HALTED'), h('p', {}, 'Emergency shutdown is in effect.'),
    h('button', { onclick: () => guard(async () => {
      const v = await ask('RESTART', '', [{ label: 'Administrator passcode', type: 'password' }], 'RESTART');
      if (!v) return;
      await requirePasscode(kernel, v[0]);
      await kernel.change(d => { d.halted = false; log(d, 'security.restart'); });
      await kernel.recover();
    }) }, 'RESTART'))];
}

function render() {
  if (!kernel) return;
  const screen = kernel.state.halted ? halted : { home, chat: chatScreen, intel, memory, ops: () => [...tasks(), ...diary()], system: admin }[tab];
  const atHome = tab === 'home' && !kernel.state.halted;
  $('#top').replaceChildren(...(atHome ? [deadman()] : []));
  document.body.classList.toggle('home', tab === 'home' && !kernel.state.halted);
  $('#view').replaceChildren(...screen().filter(Boolean));
  $('#nav').hidden = $('#chat').hidden = kernel.state.halted;
  for (const b of $('#nav').children) b.classList.toggle('on', b.dataset.tab === tab);
  drawWave();
  paintBox();
}

function micState({ active, level, note, mode = '' }) {
  const changed = active !== mic.active || mode !== mic.mode;
  mic = { active, level, mode };
  micNote = note;
  $('#mic').textContent = active ? '● MIC ACTIVE' : 'MIC OFF';
  $('#mic').classList.toggle('on', active);
  $('#micnote').textContent = note;
  $('#micnote').hidden = note === 'Microphone off';
  paintOrb();
  if (changed) drawWave();
}

voice = createVoice({ onSpeak: (v) => { talking = v; paintOrb(); drawWave(); }, onState: micState, onHeard: (t) => guard(() => command(t)) });
// Apple speech recognition does nothing in a Home Screen app, so do not pretend to listen there.
const installed = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
function useKeyboardMic() {
  if (voice.active) voice.stop();
  if (tab !== 'chat' || taskMode) go('chat');
  $('#micnote').textContent = 'I cannot listen here. Tap the microphone on your keyboard, speak, then tap ➤.';
  $('#micnote').hidden = false;
  $('#cmd').focus();   // must happen inside the tap or iOS will not show the keyboard
}
const toggleVoice = async () => { if (installed()) useKeyboardMic(); else if (voice.active) voice.stop(); else await startVoice(); };
for (const b of $('#nav').children) b.prepend(art(ICON[b.dataset.tab], 'ico'));
for (const b of $('#nav').children) b.onclick = () => go(b.dataset.tab);
$('#chatbtn').onclick = () => installed() ? useKeyboardMic() : go('chat');
$('#chatForm').onsubmit = (e) => { e.preventDefault(); if (kernel.state.settings.speak) voice.prime(); const text = $('#cmd').value; $('#cmd').value = ''; if (!text.trim()) return; if (asTask()) return guard(() => addTyped(text)); if (tab !== 'chat') go('chat'); guard(() => command(text)); };
// Leaving the app ends the conversation.
document.addEventListener('visibilitychange', () => { if (document.hidden && voice.active) voice.stop('Stopped: app left the foreground'); });
addEventListener('pagehide', () => voice.stop());

try {
  kernel = await createKernel(store);
  const old = localStorage.getItem('damien-prototype-v1');
  if (old && !kernel.state.imported) {
    await kernel.change(d => importPrototype(d, JSON.parse(old)));
    localStorage.removeItem('damien-prototype-v1');
  }
  await kernel.recover();
  render();
  navigator.storage?.persist?.();
  navigator.serviceWorker?.register('sw.js').catch(() => {});
} catch (e) {
  $('#view').textContent = `Could not start: ${e.message}. Your data has not been changed.`;
}
