import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

type Handler = (context: any) => Promise<any>;

export function routeApp() {
  const routes = new Map<string, Handler>();
  return {
    routes,
    get(path: string, handler: Handler) { routes.set(`GET ${path}`, handler); },
    post(path: string, handler: Handler) { routes.set(`POST ${path}`, handler); },
  };
}

/** Route context where `scope` defaults to "team"; responses are `{ body, status }`. */
export function routeContext(query: Record<string, string>, identity: Record<string, unknown> = { user: { id: "user-a" } }, managesAgent?: boolean) {
  return {
    get: (key: string) => key === "multiUserAuthContext" ? identity : key === "mcpCanManageAgent" ? managesAgent : undefined,
    req: { query: (name: string) => name === "scope" ? (query[name] ?? "team") : query[name] },
    json: (body: unknown) => body,
    text: (body: string, status?: number) => ({ body, status }),
    html: (body: string, status?: number) => ({ body, status }),
    redirect: (url: string) => ({ redirect: url }),
  };
}

/** Route context with a JSON body. `json` answers the bare body, or `{ body, status }` for a status other than 200. */
export function bodyContext(query: Record<string, string>, body?: unknown, options: { identity?: Record<string, unknown>; managesAgent?: boolean } = {}) {
  const identity = options.identity ?? { user: { id: "user-a", role: "user" } };
  return {
    get: (key: string) => key === "multiUserAuthContext" ? identity : key === "mcpCanManageAgent" ? options.managesAgent : undefined,
    req: { query: (name: string) => name === "scope" ? (query[name] ?? "team") : query[name], json: async () => body },
    json: (value: unknown, status?: number) => status === undefined || status === 200 ? value : { body: value, status },
    text: (value: string, status?: number) => ({ body: value, status }),
    html: (value: string, status?: number) => ({ body: value, status }),
    redirect: (url: string) => ({ redirect: url }),
  };
}

export function tempDirs() {
  const dirs: string[] = [];
  return {
    async make(prefix: string) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    async cleanup() { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); },
  };
}
