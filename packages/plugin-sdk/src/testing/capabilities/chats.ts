/** `ctx.chats` and `ctx.attention`: the test's chats, and a record of what the plugin sent them. */
import type { AttentionItem, PluginAskResult, PluginCapability, PluginSendResult, QuestionAnswer } from "@dispatch/shared";
import type { PluginContext } from "../../index.js";
import type { TestContext } from "../context.js";
import type { TestContextOptions } from "../options.js";

export function fakeChats(opts: TestContextOptions, has: (c: PluginCapability) => boolean) {
  const chats = opts.chats ?? [];
  const attention: AttentionItem[] = [];
  const sent: TestContext["sent"] = [];
  const asked: TestContext["asked"] = [];
  const replied: TestContext["replied"] = [];
  const answered: TestContext["answered"] = [];

  const api: NonNullable<PluginContext["chats"]> = {};
  const attentionApi: NonNullable<PluginContext["attention"]> = {};
  if (has("chats:read")) {
    api.list = async (q = {}) =>
      chats
        .filter((c) => (q.projectId ? c.projectId === q.projectId : true))
        .filter((c) => (q.archived ? true : !c.archived))
        .filter((c) => (q.status ? c.status === q.status : true))
        .filter((c) => (q.since ? c.updatedAt >= q.since : true))
        .slice(0, q.limit ?? 50);
    api.find = async (q) =>
      chats.filter((c) => (q.query ? c.title.toLowerCase().includes(q.query.toLowerCase()) : true));
    api.read = async (chatId, view = "digest") =>
      opts.readChat ? opts.readChat(chatId, view) : `[${view} of ${chatId}]`;
    api.state = async (chatId) => {
      if (opts.stateOf) return opts.stateOf(chatId);
      const chat = chats.find((c) => c.id === chatId);
      if (!chat) return null;
      return {
        chatId,
        title: chat.title,
        projectId: chat.projectId,
        status: "idle",
        dormant: false,
        blockedOnHuman: false,
        updatedAt: chat.updatedAt,
        prs: chat.prs ?? [],
        heldMessages: 0,
      };
    };
    attentionApi.list = async () => [...attention];
  }
  if (has("chats:write")) {
    api.send = async (chatId, text, o = {}): Promise<PluginSendResult> => {
      sent.push({ chatId, text, ...(o.delivery ? { delivery: o.delivery } : {}), ...(o.sender ? { sender: o.sender } : {}) });
      return { ok: true };
    };
    api.ask = async (chatId, question, o = {}): Promise<PluginAskResult> => {
      asked.push({
        chatId,
        question,
        ...(o.timeoutSeconds !== undefined ? { timeoutSeconds: o.timeoutSeconds } : {}),
        ...(o.sender ? { sender: o.sender } : {}),
      });
      const answer = opts.answerAsk?.(chatId, question);
      const askId = `ask-${asked.length}`;
      return answer === undefined
        ? { ok: true, askId, answered: false, reason: "timeout" }
        : { ok: true, askId, answered: true, answer };
    };
    api.reply = async (askId, answer) => {
      replied.push({ askId, answer });
      return { ok: true };
    };
    attentionApi.answer = async (itemId, answer: { optionId?: string; answer?: string; notes?: string; answers?: QuestionAnswer[] } | { decline: true }) => {
      const item = attention.find((a) => a.id === itemId);
      if (!item) return { ok: false, message: `no attention item "${itemId}"` };
      if (item.kind !== "question") return { ok: false, message: `attention item "${itemId}" is a ${item.kind}, not a question` };
      answered.push({ itemId, answer });
      return { ok: true };
    };
  }

  return { api, attentionApi, attention, sent, asked, replied, answered };
}
