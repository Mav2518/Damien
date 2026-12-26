// Pure application logic: no DOM, no network. Testable in Node.
export const VERSION = '0.2.0';

export const freshState = () => ({
  rev: 0,
  settings: { name: 'Mav', speak: true },
  tasks: [], memory: [], appointments: [], projects: [], household: [], spend: [], events: [], approvals: [], permissions: [], audit: [],
  admin: null,          // {salt, hash}
  faceId: null,         // {credentialId}
  halted: false,
});

const uid = () => globalThis.crypto.randomUUID();
const iso = (t) => new Date(t).toISOString();
export const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; };

export function log(s, what, detail = '', now = Date.now()) {
  s.audit.push({ at: iso(now), what, detail });
  if (s.audit.length > 1000) s.audit.splice(0, s.audit.length - 1000);
}

// Action levels. Anything not listed is RED (default deny).
export const LEVELS = {
  'task.add': 'GREEN', 'task.edit': 'GREEN', 'task.complete': 'GREEN', 'task.reopen': 'GREEN',
  'task.delete': 'AMBER', 'memory.add': 'AMBER', 'memory.edit': 'AMBER', 'memory.delete': 'AMBER',
  'net.connect': 'AMBER',
  'item.add': 'GREEN', 'item.delete': 'AMBER', 'spend.add': 'GREEN',
};

const stable = (v) => Array.isArray(v) ? `[${v.map(stable)}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => JSON.stringify(k)+':'+stable(v[k]))}}`
  : JSON.stringify(v);
export const fingerprint = (type, payload) => type + ' ' + stable(payload);

// Only the owner (a UI confirmation) may approve.
export function approve(s, actor, type, payload, now = Date.now(), ttlMs = 60000) {
  if (actor !== 'owner') { log(s, 'approval.refused', `${actor} tried to approve ${type}`, now); throw new Error('Only the owner can approve'); }
  const a = { id: uid(), fp: fingerprint(type, payload), expires: now + ttlMs, used: false, revoked: false };
  s.approvals = s.approvals.filter(x => !x.used && x.expires > now).concat(a);
  log(s, 'approval.granted', type, now);
  return a.id;
}

function clean(text, what) {
  const t = String(text ?? '').trim();
  if (!t) throw new Error(`${what} cannot be empty`);
  return t.slice(0, 500);
}
const find = (list, id) => { const x = list.find(i => i.id === id); if (!x) throw new Error('Item not found'); return x; };

const ITEM_LISTS = ['appointments', 'projects', 'household'];
const listOf = (s, name) => { if (!ITEM_LISTS.includes(name)) throw new Error('Unknown list'); return (s[name] ||= []); };

const HANDLERS = {
  'item.add': (s, p, now) => listOf(s, p.list).push({ id: uid(), text: clean(p.text, 'Entry'), date: p.date || null, created: iso(now) }),
  'item.delete': (s, p) => { find(listOf(s, p.list), p.id); s[p.list] = s[p.list].filter(x => x.id !== p.id); },
  'spend.add': (s, p, now) => { const n = Number(p.amount); if (!(n > 0 && n < 1e9)) throw new Error('Enter an amount above zero'); (s.spend ||= []).push({ id: uid(), amount: Math.round(n * 100) / 100, at: iso(now) }); },
  'task.add': (s, p, now) => s.tasks.push({ id: uid(), title: clean(p.title,'Task'), due: p.due || null, priority: !!p.priority, done: null, created: iso(now) }),
  'task.edit': (s, p) => Object.assign(find(s.tasks, p.id), { title: clean(p.title,'Task'), due: p.due || null, priority: !!p.priority }),
  'task.complete': (s, p, now) => { find(s.tasks, p.id).done = iso(now); },
  'task.reopen': (s, p) => { find(s.tasks, p.id).done = null; },
  'task.delete': (s, p) => { find(s.tasks, p.id); s.tasks = s.tasks.filter(t => t.id !== p.id); },
  'memory.add': (s, p, now) => s.memory.push({ id: uid(), text: clean(p.text,'Memory'), kind: p.kind === 'assumption' ? 'assumption' : 'confirmed', source: p.source || 'typed by owner', created: iso(now), history: [] }),
  'memory.edit': (s, p, now) => { const m = find(s.memory, p.id); m.history.push({ text: m.text, until: iso(now) }); m.text = clean(p.text,'Memory'); m.kind = p.kind === 'assumption' ? 'assumption' : 'confirmed'; },
  'memory.delete': (s, p) => { find(s.memory, p.id); s.memory = s.memory.filter(m => m.id !== p.id); },
};

export const MAX_ATTEMPTS = 3;

// Kernel. store.load() / store.save(state) must be atomic; save rejects on a stale revision.
export async function createKernel(store, handlers = HANDLERS) {
  let state = (await store.load()) || freshState();
  let chain = Promise.resolve();

  // Serialised, all-or-nothing change: memory only updates if the save succeeded.
  const change = (fn) => {
    const run = chain.then(async () => {
      const draft = structuredClone(state);
      const out = await fn(draft);
      draft.rev = state.rev + 1;
      await store.save(draft);
      state = draft;
      return out;
    });
    chain = run.catch(() => {});
    return run;
  };

  async function process(id) {
    const ev = state.events.find(e => e.id === id);
    if (!ev || ev.status !== 'queued') return ev?.status;
    try {
      // Effect and "done" mark are committed together, so a restart cannot run it twice.
      await change(d => {
        const e = d.events.find(x => x.id === id);
        if (e.status !== 'queued') return;
        handlers[e.type](d, e.payload, Date.now());
        e.status = 'done'; e.payload = null;   // do not keep copies of personal text
        log(d, 'event.done', `${e.type} by ${e.actor}`);
      });
    } catch (err) {
      await change(d => {
        const e = d.events.find(x => x.id === id);
        e.attempts++;
        if (e.attempts >= MAX_ATTEMPTS) e.status = 'quarantined';
        e.error = String(err.message || err);
        log(d, e.status === 'quarantined' ? 'event.quarantined' : 'event.failed', `${e.type}: ${e.error}`);
      });
    }
    return state.events.find(e => e.id === id).status;
  }

  async function submit({ id = uid(), type, payload, actor = 'owner', priority = 'ROUTINE', approvalId }, now = Date.now()) {
    const accepted = await change(d => {
      if (d.halted) { log(d, 'event.blocked', `${type}: system halted`, now); return 'halted'; }
      if (d.events.some(e => e.id === id)) return 'duplicate';
      const level = LEVELS[type];
      if (!level || !handlers[type]) { log(d, 'event.denied', `${type}: prohibited`, now); return 'denied'; }
      if (level === 'AMBER') {
        const a = d.approvals.find(x => x.id === approvalId);
        if (!a || a.used || a.revoked || a.expires <= now || a.fp !== fingerprint(type, payload)) {
          log(d, 'event.denied', `${type}: no valid approval`, now); return 'denied';
        }
        a.used = true;
      }
      d.events.push({ id, type, payload, actor, priority, status: 'queued', attempts: 0, at: iso(now) });
      // keep the queue small but never drop unfinished work
      const done = d.events.filter(e => e.status === 'done');
      if (done.length > 200) { const drop = new Set(done.slice(0, done.length - 200).map(e => e.id)); d.events = d.events.filter(e => !drop.has(e.id)); }
      return 'queued';
    });
    return accepted === 'queued' ? process(id) : accepted;
  }

  const rank = { CRITICAL: 0, IMPORTANT: 1, ROUTINE: 2 };
  async function recover() {
    if (state.halted) return;
    const q = state.events.filter(e => e.status === 'queued').sort((a, b) => rank[a.priority] - rank[b.priority]);
    for (const e of q) await process(e.id);
  }

  return { get state() { return state; }, change, submit, process, recover };
}

export function briefing(s, now = Date.now()) {
  const today = dayKey(now), tomorrow = dayKey(new Date(now).setDate(new Date(now).getDate() + 1));
  const evening = new Date(now).getHours() >= 18;
  const open = s.tasks.filter(t => !t.done)
    .sort((a, b) => (b.priority - a.priority) || (a.due || '9999').localeCompare(b.due || '9999'));
  const names = (l) => l.length ? l.map(t => `• ${t.title}${t.due ? ` (due ${t.due})` : ''}`).join('\n') : '• None';
  const overdue = open.filter(t => t.due && t.due < today);
  const diary = (day) => { const l = (s.appointments || []).filter(a => a.date?.startsWith(day)).sort((a, b) => a.date.localeCompare(b.date));
    return l.length ? l.map(a => `• ${a.date.slice(11, 16)} ${a.text}`).join('\n') : '• None'; };
  if (evening) return [
    'Evening briefing.',
    'Completed today:\n' + names(s.tasks.filter(t => t.done && dayKey(t.done) === today)),
    'Carrying forward:\n' + names(open),
    'Due tomorrow:\n' + names(open.filter(t => t.due === tomorrow)),
    'Tomorrow\'s diary (manual entries):\n' + diary(tomorrow),
    'Changes to the diary are not tracked in this beta.',
  ].join('\n\n');
  return [
    'Morning briefing.',
    'Today\'s diary (manual entries):\n' + diary(today),
    'Due today:\n' + names(open.filter(t => t.due === today)),
    'Outstanding, in priority order:\n' + names(open),
    overdue.length ? `Attention: ${overdue.length} overdue. I recommend clearing or re-dating these first.` : 'No overdue tasks.',
    'Phone calendar and outside developments are not available in this beta.',
  ].join('\n\n');
}

// Rule-based command reader. This is NOT an AI model.
// It returns a proposal; it has no route to approvals, admin, or the DEADMAN controls.
export function interpret(s, input, now = Date.now()) {
  const text = String(input).trim().replace(/[.!?]+$/, '');
  let m;
  if ((m = text.match(/^(?:add|new) task:?\s+(.+)$/i)) || (m = text.match(/^remind me to\s+(.+)$/i))) {
    let title = m[1], due = null;
    const d = title.match(/\s+(today|tomorrow)$/i);
    if (d) { const x = new Date(now); if (/tomorrow/i.test(d[1])) x.setDate(x.getDate() + 1); due = dayKey(x); title = title.slice(0, d.index); }
    return { reply: `Task added: ${title}.${/^remind/i.test(text) ? ' I cannot send notifications yet, so check the Tasks screen.' : ''}`, action: { type: 'task.add', payload: { title, due, priority: false } } };
  }
  if ((m = text.match(/^(?:complete|finish|done)(?: task)?:?\s+(.+)$/i))) {
    const q = m[1].toLowerCase();
    const hits = s.tasks.filter(t => !t.done && t.title.toLowerCase().includes(q));
    if (hits.length !== 1) return { reply: hits.length ? `${hits.length} tasks match that. Be more specific.` : 'I cannot find an open task matching that.' };
    return { reply: `Marked complete: ${hits[0].title}.`, action: { type: 'task.complete', payload: { id: hits[0].id } } };
  }
  if ((m = text.match(/^remember(?: that)?\s+(.+)$/i)))
    return { reply: 'Saved to memory.', action: { type: 'memory.add', payload: { text: m[1], kind: 'confirmed', source: 'told to assistant' } } };
  if (/^(brief me|briefing|status report)$/i.test(text)) return { reply: briefing(s, now) };
  if (/^(list|show)( my)? tasks$/i.test(text)) {
    const o = s.tasks.filter(t => !t.done);
    return { reply: o.length ? o.map(t => `• ${t.title}`).join('\n') : 'Nothing outstanding.' };
  }
  if (/^what do you remember$/i.test(text))
    return { reply: s.memory.length ? s.memory.map(x => `• ${x.text} (${x.kind})`).join('\n') : 'Nothing has been saved.' };
  return { reply: 'I do not understand that yet. This beta has no AI model. Try: "add task …", "complete …", "remember …", "brief me", "list tasks".' };
}

const hex = (b) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
export async function hashPasscode(passcode, salt = hex(globalThis.crypto.getRandomValues(new Uint8Array(16)))) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(passcode), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', iterations: 310000, salt: new TextEncoder().encode(salt) }, key, 256);
  return { salt, hash: hex(bits) };
}
export const checkPasscode = async (admin, passcode) => !!admin && (await hashPasscode(passcode, admin.salt)).hash === admin.hash;

export function importPrototype(s, old, now = Date.now()) {
  if (!old || s.imported) return;
  const text = (x) => String(x?.text ?? '').slice(0, 500);
  for (const t of old.tasks || []) if (text(t)) s.tasks.push({ id: uid(), title: text(t), due: null, priority: false, done: t.done ? iso(now) : null, created: iso(now) });
  for (const list of ITEM_LISTS) for (const x of old[list] || []) if (text(x)) (s[list] ||= []).push({ id: uid(), text: text(x), date: x.date || null, created: iso(now) });
  if (Number(old.spend) > 0) (s.spend ||= []).push({ id: uid(), amount: Number(old.spend), at: iso(now) });
  s.imported = true;
  log(s, 'prototype.imported', '', now);
}
