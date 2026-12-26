// DEADMAN controls. Not imported by the command reader or the kernel handlers.
import { checkPasscode, log } from './core.js';

const rand = () => crypto.getRandomValues(new Uint8Array(32));
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export async function enrolFaceId() {
  const cred = await navigator.credentials.create({ publicKey: {
    challenge: rand(), rp: { name: 'DAMIEN' },
    user: { id: rand(), name: 'administrator', displayName: 'DAMIEN Administrator' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required' },
    timeout: 60000,
  }});
  return { credentialId: b64(cred.rawId) };
}

// A local gate: iOS verifies the user (Face ID, or the device passcode as its fallback).
export async function verifyFaceId(faceId) {
  const a = await navigator.credentials.get({ publicKey: {
    challenge: rand(), userVerification: 'required', timeout: 60000,
    allowCredentials: [{ type: 'public-key', id: unb64(faceId.credentialId) }],
  }});
  const flags = new Uint8Array(a.response.authenticatorData)[32];
  if (!(flags & 0x04)) throw new Error('User was not verified');
}

export async function requirePasscode(kernel, passcode) {
  const s = kernel.state, now = Date.now();
  if (s.lockedUntil > now) throw new Error('Too many wrong attempts. Wait one minute.');
  const ok = await checkPasscode(s.admin, passcode);
  await kernel.change(d => {
    d.fails = ok ? 0 : (d.fails || 0) + 1;
    if (d.fails >= 5) { d.lockedUntil = now + 60000; d.fails = 0; }
    if (!ok) log(d, 'security.passcode.failed');
  });
  if (!ok) throw new Error('Incorrect administrator passcode');
}

export async function destroyAll(store) {
  await store.destroy();
  localStorage.clear(); sessionStorage.clear();
  for (const k of await (globalThis.caches?.keys() ?? [])) await caches.delete(k);
  for (const r of await (navigator.serviceWorker?.getRegistrations() ?? [])) await r.unregister();
}
