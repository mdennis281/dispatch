/**
 * The chat or project a request names, or the 404 that says it is not there.
 *
 * On `getChat`/`getProject`, the strict getters: they are null only for "not
 * there" and throw when the record cannot be READ, which the central handler
 * answers as a 500. The lenient `chatOrNull` made a locked file a 404 here, and
 * the artifact viewer drops its cached copy on a 404.
 */
import { HttpError, type Chat, type Project } from "@dispatch/shared";
import type { Store } from "../store/index.js";

export async function chatOr404(store: Pick<Store, "getChat">, id: string): Promise<Chat> {
  const chat = await store.getChat(id);
  if (!chat) throw new HttpError(404, "chat not found");
  return chat;
}

export async function projectOr404(store: Pick<Store, "getProject">, id: string): Promise<Project> {
  const project = await store.getProject(id);
  if (!project) throw new HttpError(404, "project not found");
  return project;
}
