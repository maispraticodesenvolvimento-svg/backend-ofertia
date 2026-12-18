import type { Database } from "firebase-admin/database";

type Tree = Record<string, any>;
const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));
const parts = (path: string) => path.split("/").filter(Boolean);

/** Remove nulos e objetos vazios, como o Realtime Database. */
function clean(value: any): any {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.length ? value.map(clean) : null;
  if (typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, item]) => [key, clean(item)]).filter(([, item]) => item !== null);
  return entries.length ? Object.fromEntries(entries) : null;
}

/** Banco em memória com o comportamento do SDK usado pelo backend. */
export function fakeDatabase(initial: Tree = {}) {
  let root: Tree = clean(clone(initial)) ?? {};
  let next = 0;

  const read = (path: string) => {
    let node: any = root;
    for (const key of parts(path)) node = node?.[key];
    return clone(node ?? null);
  };
  const write = (path: string, value: any) => {
    const keys = parts(path);
    const last = keys.pop();
    if (!last) { root = clean(clone(value)) ?? {}; return; }
    let node = root;
    for (const key of keys) node = node[key] ??= {};
    node[last] = clone(value);
    root = clean(root) ?? {};
  };
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
  const snapshot = (value: any) => ({ val: () => clone(value), exists: () => value !== null });

  const ref = (path = ""): any => ({
    key: parts(path).at(-1) ?? null,
    get: async () => { await tick(); return snapshot(read(path)); },
    set: async (value: any) => { await tick(); write(path, value); },
    remove: async () => { await tick(); write(path, null); },
    update: async (values: Tree) => {
      await tick();
      for (const [key, value] of Object.entries(values)) {
        if (value === undefined) throw new Error(`undefined em ${path}/${key}`);
        write(`${path}/${key}`, value);
      }
    },
    push: () => ref(`${path}/id${++next}`),
    transaction: async (updater: (current: any) => any) => {
      // O SDK chama primeiro com o cache vazio; devolver undefined encerra ali.
      if (updater(null) === undefined) return { committed: false, snapshot: snapshot(null) };
      await tick();
      const result = updater(read(path));
      if (result === undefined) return { committed: false, snapshot: snapshot(read(path)) };
      write(path, result);
      return { committed: true, snapshot: snapshot(read(path)) };
    },
  });

  return { db: { ref } as unknown as Database, read, write };
}
