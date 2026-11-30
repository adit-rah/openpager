import { HttpError, json } from "./util";

export type Handler<E> = (req: Request, env: E, params: Record<string, string>) => Response | Promise<Response>;
type Guard<E> = (req: Request, env: E) => void | Promise<void>;

interface Route<E> {
  method: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler<E>;
  guards: Guard<E>[];
}

/** Tiny dependency-free router with `:param` segments and route-group guards. */
export class Router<E> {
  private routes: Route<E>[] = [];

  constructor(private guards: Guard<E>[] = [], private shared?: Route<E>[]) {
    if (shared) this.routes = shared;
  }

  on(method: string, path: string, handler: Handler<E>): this {
    const keys: string[] = [];
    const pattern = new RegExp(
      "^" +
        path.replace(/\/:([a-zA-Z_]+)/g, (_, k: string) => {
          keys.push(k);
          return "/([^/]+)";
        }) +
        "/?$",
    );
    this.routes.push({ method, pattern, keys, handler, guards: this.guards });
    return this;
  }

  get(path: string, h: Handler<E>) {
    return this.on("GET", path, h);
  }
  post(path: string, h: Handler<E>) {
    return this.on("POST", path, h);
  }
  put(path: string, h: Handler<E>) {
    return this.on("PUT", path, h);
  }
  patch(path: string, h: Handler<E>) {
    return this.on("PATCH", path, h);
  }
  delete(path: string, h: Handler<E>) {
    return this.on("DELETE", path, h);
  }

  /** A sub-router that shares this router's route table but runs `guard` before each handler. */
  group(guard: Guard<E>): Router<E> {
    return new Router<E>([...this.guards, guard], this.routes);
  }

  async handle(req: Request, env: E): Promise<Response> {
    const { pathname } = new URL(req.url);
    let pathMatched = false;
    for (const r of this.routes) {
      const m = r.pattern.exec(pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== req.method) continue;
      for (const g of r.guards) await g(req, env);
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      return r.handler(req, env, params);
    }
    if (pathMatched) throw new HttpError(405, "Method not allowed");
    return json({ error: "Not found" }, 404);
  }
}
