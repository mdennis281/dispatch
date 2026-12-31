// The server half of hello-slot: two routes under /api/plugins/hello-slot/
// and a plugin-event on activate. Plain JavaScript, no build, like
// hello-server. The client half (src/index.tsx) is what calls these.
//
//   GET  /hello   → { greeting, at }        the settings section's button
//   POST /ping    → emits { pong, at }      the composer menu's round trip;
//                                           the client's onPlugin toasts it
//   GET  /todos?project=<id>                the page's list for one project
//   POST /todos   { project, add | toggle | remove }
//                 → emits { todos: { project, items } }, which every tab applies

/** @param {import("@dispatch/plugin-sdk").PluginContext} ctx */
export async function activate(ctx) {
  /** @param {string} project @returns {Promise<Array<{ id: string, text: string, done: boolean }>>} */
  const todos = async (project) => (await ctx.kv.get(`todos:${project}`)) ?? [];
  // One change at a time: each reads the list, alters it and writes it back, and two
  // tabs at once would otherwise lose one of the two.
  let last = Promise.resolve();

  ctx.routes((r) => {
    r.get("/hello", async () => ({ greeting: "hello from the server half", at: Date.now() }));
    r.post("/ping", async (req) => {
      const body = /** @type {{ chatId?: unknown } | undefined} */ (req.body);
      const chatId = typeof body?.chatId === "string" ? body.chatId : undefined;
      ctx.emit({ pong: true, at: Date.now() }, chatId);
      return { ok: true };
    });
    r.get("/todos", async (req, reply) => {
      const { project } = req.query;
      if (typeof project !== "string") return reply.code(400).send({ error: "project is required" });
      return { items: await todos(project) };
    });
    r.post("/todos", async (req, reply) => {
      const { project, add, toggle, remove } = /** @type {Record<string, unknown>} */ (req.body ?? {});
      if (typeof project !== "string") return reply.code(400).send({ error: "project is required" });
      const change = last.then(async () => {
        let items = await todos(project);
        if (typeof add === "string") items = [...items, { id: crypto.randomUUID(), text: add.slice(0, 500), done: false }];
        if (toggle) items = items.map((t) => (t.id === toggle ? { ...t, done: !t.done } : t));
        if (remove) items = items.filter((t) => t.id !== remove);
        await ctx.kv.set(`todos:${project}`, items);
        ctx.emit({ todos: { project, items } });
      });
      last = change.catch(() => {}); // A failed write is this request's, not the next one's.
      await change;
      return { ok: true };
    });
  });
  ctx.emit({ hello: true, version: ctx.version });
}
