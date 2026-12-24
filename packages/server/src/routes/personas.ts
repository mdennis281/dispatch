import type { FastifyInstance } from "fastify";
import * as z from "zod";
import { AUTHORED_NAME_RE } from "@dispatch/shared";
import { chatOr404, projectOr404 } from "../http/lookups.js";
import { parseBody } from "../http/validate.js";
import { configPathsFor } from "../services/config-location.js";
import { listPersonas } from "../services/personas.js";
import { ensureSession } from "../services/chat-creation.js";

/** Null turns it off, so it has to be said: a body without the key is refused. */
const PERSONA_RULE = "personaId must be a persona name or null (off)";
const PersonaBody = z.object({
  personaId: z.string({ error: PERSONA_RULE }).regex(AUTHORED_NAME_RE, PERSONA_RULE).nullable(),
});

export function registerPersonaRoutes(app: FastifyInstance): void {
  const { store } = app.cm;

  app.get<{ Params: { id: string } }>("/api/projects/:id/personas", async (req) => {
    const project = await projectOr404(store, req.params.id);
    const paths = configPathsFor(project, store.projectConfigDir(project.id));
    return listPersonas(app.services.authored, paths?.configDir);
  });

  app.put<{ Params: { id: string } }>("/api/chats/:id/persona", async (req) => {
    const { personaId } = parseBody(req, PersonaBody);
    await chatOr404(store, req.params.id);
    await ensureSession(app.services, req.params.id);
    await app.services.broker.setPersona(req.params.id, personaId);
    return store.getChat(req.params.id);
  });
}
