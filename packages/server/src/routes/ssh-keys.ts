/**
 * REST for Settings → SSH keys.
 *
 *   GET    /api/ssh-keys                     → SshKeysListing (+ chat titles, + plugins that may hold a key)
 *   POST   /api/ssh-keys                     → SshKeyCreate → { key }       (generate or import)
 *   PATCH  /api/ssh-keys/:id                 → { name } → { key }
 *   DELETE /api/ssh-keys/:id                 → { deleted }                  (takes its grants with it)
 *   POST   /api/ssh-keys/:id/grants          → { projectId } | { pluginId } → { grant }   (by hand)
 *   DELETE /api/ssh-keys/grants/:grantId     → { revoked }                  (any kind)
 *
 * NO ROUTE RETURNS A PRIVATE KEY. Import is one-way, like a secret's value: a
 * hijacked browser session can add or delete keys but never walk off with one.
 * The public half and fingerprint are public by nature and are returned.
 *
 * OWNER ONLY for every change. A key is a credential to other machines, wider
 * than any one project's config, so a member — who can drive chats — still
 * can't mint, import or hand one out. Viewers can't even list them
 * (viewer-policy.ts).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SshKeyCreateSchema, SshKeyGrantCreateSchema, SshKeyRenameSchema, type SshKeyPluginOption } from "@dispatch/shared";
import { SshKeyError } from "../services/ssh-keys/store.js";
import { refuseBelowRole } from "./role-gate.js";

const OWNER_ONLY = {
  token: "SSH keys are managed in Dispatch by its owner, not through a token.",
  insufficient: "Only the owner can add, change or grant SSH keys.",
};

function fail(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof SshKeyError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

export function registerSshKeyRoutes(app: FastifyInstance): void {
  const { sshKeys, store, plugins } = app.services;
  const owner = (req: FastifyRequest, reply: FastifyReply) => refuseBelowRole(req, reply, "owner", OWNER_ONLY);

  app.get("/api/ssh-keys", async () => {
    const listing = await sshKeys.store.list();
    // Chat grants name a chat id; Settings shows its title. Only this
    // instance's chats resolve — the other instance's chat grants share the
    // file but not the chats, and are listed untitled.
    const chatTitles: Record<string, string> = {};
    for (const g of listing.grants) {
      if (!g.chatId || g.chatId in chatTitles) continue;
      const chat = await store.getChat(g.chatId).catch(() => null);
      if (chat) chatTitles[g.chatId] = chat.title || "Untitled chat";
    }
    // Every installed plugin GRANTED the `ssh` capability (declared, or
    // optional and known here) — the ones a key can be handed to — plus any
    // that holds a grant without it, so its row still names it.
    const holders = new Set((listing.pluginGrants ?? []).map((g) => g.pluginId));
    const sshPlugins: SshKeyPluginOption[] = plugins
      .list()
      .filter((p) => p.capabilities.includes("ssh") || holders.has(p.id))
      .map((p) => ({ id: p.id, name: p.name, canUse: p.capabilities.includes("ssh"), active: p.status === "active" }));
    return { ...listing, chatTitles, plugins: sshPlugins };
  });

  app.post("/api/ssh-keys", async (req, reply) => {
    if (owner(req, reply)) return reply;
    const parsed = SshKeyCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid" });
    try {
      return { key: await sshKeys.store.create(parsed.data) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/api/ssh-keys/:id", async (req, reply) => {
    if (owner(req, reply)) return reply;
    const parsed = SshKeyRenameSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? "invalid" });
    try {
      return { key: await sshKeys.store.rename(req.params.id, parsed.data.name) };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/api/ssh-keys/:id", async (req, reply) => {
    if (owner(req, reply)) return reply;
    return { deleted: await sshKeys.store.delete(req.params.id) };
  });

  app.post<{ Params: { id: string } }>("/api/ssh-keys/:id/grants", async (req, reply) => {
    if (owner(req, reply)) return reply;
    const parsed = SshKeyGrantCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: "Name a projectId or a pluginId." });
    const body = parsed.data;
    if ("pluginId" in body) {
      const plugin = plugins.list().find((p) => p.id === body.pluginId);
      if (!plugin) return reply.code(404).send({ error: "No such plugin is installed." });
      // Refused rather than stored dormant: the owner should not be able to
      // hand a credential to code that never asked for one on its consent card.
      if (!plugin.capabilities.includes("ssh")) {
        return reply.code(400).send({ error: `${plugin.name} doesn't declare the ssh capability, so it can't use SSH keys.` });
      }
      try {
        return { grant: await sshKeys.store.grantPlugin(req.params.id, plugin.id) };
      } catch (err) {
        return fail(reply, err);
      }
    }
    const project = await store.getProject(body.projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: "No such project." });
    try {
      const grant = await sshKeys.store.grant({
        keyId: req.params.id,
        scope: "project",
        projectId: project.id,
        via: "settings",
      });
      return { grant };
    } catch (err) {
      return fail(reply, err);
    }
  });

  app.delete<{ Params: { grantId: string } }>("/api/ssh-keys/grants/:grantId", async (req, reply) => {
    if (owner(req, reply)) return reply;
    return { revoked: await sshKeys.store.revoke(req.params.grantId) };
  });
}
