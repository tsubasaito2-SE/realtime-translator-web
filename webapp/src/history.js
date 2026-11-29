// 会話履歴（このブラウザの IndexedDB のみ）。保存できない環境（プライベートモード等）では例外を投げずに無効になる。
const DB = "ai-live-translator";
const STORE = "sessions";

function open() {
  return new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("IndexedDB が使えません"));
      return;
    }
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: "id" }).createIndex(
          "startedAt",
          "startedAt",
        );
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const s = t.objectStore(STORE);
    let result;
    Promise.resolve(fn(s)).then((r) => {
      result = r;
    });
    t.oncomplete = () => {
      db.close();
      resolve(result);
    };
    t.onerror = () => {
      db.close();
      reject(t.error);
    };
    t.onabort = () => {
      db.close();
      reject(t.error);
    };
  });
}

const req2p = (r) =>
  new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });

export const History = {
  async save(session) {
    return tx("readwrite", (s) => req2p(s.put(session)));
  },
  async list() {
    const all = await tx("readonly", (s) => req2p(s.getAll()));
    return (all || []).sort((a, b) =>
      (b.startedAt || "").localeCompare(a.startedAt || ""),
    );
  },
  async get(id) {
    return tx("readonly", (s) => req2p(s.get(id)));
  },
  async remove(id) {
    return tx("readwrite", (s) => req2p(s.delete(id)));
  },
  async clear() {
    return tx("readwrite", (s) => req2p(s.clear()));
  },
};
