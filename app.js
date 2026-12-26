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
let kernel, voice, tab = 'ops', chat = [], micNote = 'Microphone off', editing = null;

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
    if (c) voice.say('That needs your approval.');
    if (!await act(r.action.type, r.action.payload, { actor: 'assistant', confirmText: c })) reply = 'Not saved. You did not approve it.';
  }
  answer(text, reply);
}
function answer(asked, reply) {
  chat = chat.concat({ me: true, text: asked }, { me: false, text: reply }).slice(-30);
  if (kernel.state.settings.speak) voice.say(reply);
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
const go = (name) => { if (voice.active) voice.stop(); tab = name; editing = null; render(); scrollTo(0, 0); };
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

function ops() {
  const s = kernel.state, open = s.tasks.filter(t => !t.done), faults = s.events.filter(e => e.status === 'quarantined').length;
  const wave = h('div', { className: 'wave', 'aria-hidden': 'true' }, ...Array.from({ length: 42 }, (_, i) => { const b = h('i'); b.style.height = (5 + Math.abs(Math.sin(i * .72) * 22)) + 'px'; return b; }));
  const upcoming = (s.appointments || []).filter(a => !a.date || a.date >= dayKey(Date.now())).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const stat = (n, label) => [h('div', { className: 'stat' }, String(n)), h('div', { className: 'muted' }, label)];
  const more = (label, fn) => h('button', { className: 'mini-btn', onclick: fn }, label);
  return [
    h('section', { className: 'hero' }, h('small', {}, 'COMMAND INTERFACE / 01'), h('h1', {}, faults ? 'ATTENTION REQUIRED' : 'SYSTEM STANDBY'),
      h('p', {}, 'Awaiting your instruction. All external actions require your authorisation.'),
      h('button', { id: 'orb', className: 'orb' + (voice.active ? ' on' : ''), onclick: () => guard(toggleVoice) }, voice.active ? 'END' : 'START VOICE'),
      wave, h('p', { id: 'micnote' }, micNote)),
    h('div', { className: 'eyebrow' }, 'Operational overview'),
    h('section', { className: 'grid' },
      card('Tasks', `${open.length} OPEN`, ...stat(open.length, 'Outstanding actions'), ...summary(open.map(t => t.title), 'No tasks yet.'), more('＋ Add task', () => go('tasks'))),
      card('Diary', 'MANUAL', ...stat(upcoming.length, 'Upcoming appointments'), ...summary(upcoming.slice(0, 2).map(a => `${a.text} ${when(a.date)}`), 'No appointments yet.'), more('＋ Appointment', () => guard(() => addEntry('appointments', 'ADD APPOINTMENT', true)))),
      card('Projects', null, ...stat((s.projects || []).length, 'Active projects'), ...summary((s.projects || []).map(x => x.text), 'No projects yet.'), more('＋ Add project', () => guard(() => addEntry('projects', 'ADD PROJECT')))),
      card('Household', null, ...stat((s.household || []).length, 'Items tracked'), ...summary((s.household || []).map(x => x.text), 'No items yet.'), more('＋ Add item', () => guard(() => addEntry('household', 'HOUSEHOLD ITEM'))))),
    card('Financial overview', 'NO BANK ACCESS', h('div', { className: 'row' }, h('div', {}, ...stat(money(), 'Manual spending entered')), more('＋ Log expense', () => guard(addSpend)))),
    card('System status', `${faults} FAULTS`, h('div', { className: 'item' }, 'AI model: NOT INSTALLED'), h('div', { className: 'item' }, 'Notifications and phone calendar: NOT AVAILABLE'), h('div', { className: 'item' }, 'Autonomy: execute with approval')),
    card('Project Deadman', null, h('div', { className: 'deadman' },
      h('div', {}, h('div', { className: 'hazard' }, h('div', { className: 'well' }, h('button', { id: 'red', onclick: (e) => e.isTrusted && guard(red) }, 'MASTER WARNING'))), 'EMERGENCY SHUTDOWN'),
      h('div', {}, h('div', { className: 'hazard' }, h('div', { className: 'well' }, h('button', { id: 'black', onclick: (e) => e.isTrusted && guard(black) }, 'MASTER CAUTION'))), 'TOTAL DESTRUCTION'))),
  ];
}

function chatScreen() {
  return [card('Assistant communications', 'NO AI MODEL',
    h('div', { id: 'chatlog' }, h('div', { className: 'bubble' }, 'Ready. I follow set commands only: add task, complete, remember, brief me, list tasks.'),
      ...chat.map(m => h('div', { className: 'bubble' + (m.me ? ' user' : '') }, h('pre', {}, m.text)))),
    h('button', { onclick: () => { answer('Brief me', briefing(kernel.state)); render(); } }, 'BRIEF ME'))];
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
  const name = h('input', { value: s.settings.name });
  const speak = h('input', { type: 'checkbox', checked: s.settings.speak });
  return [
    h('div', { className: 'panel' }, h('h2', {}, 'SETTINGS'), h('label', {}, 'Your name', name), h('label', {}, speak, 'Speak replies (on-device voices only)'),
      h('p', {}, h('button', { onclick: () => guard(() => kernel.change(d => { d.settings = { name: name.value.trim(), speak: speak.checked }; log(d, 'settings.saved'); })) }, 'SAVE'))),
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
  const screen = kernel.state.halted ? halted : { ops, chat: chatScreen, tasks, diary, memory, admin }[tab];
  $('#view').replaceChildren(...screen().filter(Boolean));
  $('#nav').hidden = $('#chat').hidden = kernel.state.halted;
  for (const b of $('#nav').children) b.classList.toggle('on', b.dataset.tab === tab);
}

function micState({ active, level, note }) {
  micNote = note;
  $('#mic').textContent = active ? '● MIC ACTIVE' : 'MIC OFF';
  $('#mic').classList.toggle('on', active);
  const orb = $('#orb');
  if (orb) {
    orb.classList.toggle('on', active);
    orb.style.setProperty('--level', level);
    orb.textContent = active ? 'END' : 'START VOICE';
    $('#micnote').textContent = note;
  }
}

voice = createVoice({ onState: micState, onHeard: (t) => guard(() => command(t)) });
const toggleVoice = async () => { if (voice.active) voice.stop(); else await startVoice(); };
for (const b of $('#nav').children) b.onclick = () => go(b.dataset.tab);
$('#micbtn').onclick = () => guard(toggleVoice);
$('#chatForm').onsubmit = (e) => { e.preventDefault(); const text = $('#cmd').value; $('#cmd').value = ''; if (text.trim()) { if (tab !== 'chat') go('chat'); guard(() => command(text)); } };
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
