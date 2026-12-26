// IndexedDB on this device only. One record, one transaction: all-or-nothing.
const DB = 'damien', STORE = 'state';
const open = () => new Promise((res, rej) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore(STORE);
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});

export const store = {
  async load() {
    const db = await open();
    return new Promise((res, rej) => {
      const r = db.transaction(STORE).objectStore(STORE).get('main');
      r.onsuccess = () => { db.close(); res(r.result); };
      r.onerror = () => { db.close(); rej(r.error); };
    });
  },
  async save(state) {
    const db = await open();
    return new Promise((res, rej) => {
      const tx = db.transaction(STORE, 'readwrite'), os = tx.objectStore(STORE);
      const r = os.get('main');
      r.onsuccess = () => {
        if (r.result && r.result.rev !== state.rev - 1) { tx.abort(); return; }
        os.put(state, 'main');
      };
      tx.oncomplete = () => { db.close(); res(); };
      tx.onabort = tx.onerror = () => { db.close(); rej(new Error('Save failed. Close other copies of the app and reopen.')); };
    });
  },
  destroy: () => new Promise((res, rej) => {
    const r = indexedDB.deleteDatabase(DB);
    r.onsuccess = () => res();
    r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('Another copy of the app is open. Close it and try again.'));
  }),
};
