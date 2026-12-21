import { isIdentifier } from "../ipc-bounded-values";
import { isChannelTelegramSync, isTelegramTopicLink } from "../ipc-chat-channels";
import { isDynamicRecord } from "../runtime-values";
import { CHANNEL_ROUTES } from "./channels-v1";
import { teamRoutePathname } from "./route-pathname";
import type { TeamProtocolV2Json } from "./webrtc-framing";

function mode(value: unknown) {
  if (value === "all" || value === "mentions") return value;
  throw new Error("Invalid channel reply mode.");
}

export function channelReplyModeRequest(path: string, value: unknown): TeamProtocolV2Json | null {
  if (teamRoutePathname(path) !== CHANNEL_ROUTES.command || !isDynamicRecord(value)) return null;
  const { type, operationId, channelId } = value;
  if (
    type !== "set-reply-mode" &&
    type !== "set-telegram-sync" &&
    type !== "import-telegram-history" &&
    type !== "set-telegram-agent-posts" &&
    type !== "set-telegram-folder" &&
    type !== "import-telegram-folder-history"
  )
    return null;
  if (!isIdentifier(channelId) || !isIdentifier(operationId)) throw new Error("Invalid channel command.");
  if (type === "import-telegram-history" || type === "import-telegram-folder-history")
    return { type, operationId, channelId };
  if (type === "set-telegram-sync") return { type, operationId, channelId, link: telegramLink(value.link) };
  if (type === "set-telegram-agent-posts" || type === "set-telegram-folder") {
    if (typeof value.enabled !== "boolean") throw new Error("Invalid channel command.");
    return { type, operationId, channelId, enabled: value.enabled };
  }
  return { type, operationId, channelId, mode: mode(value.mode) };
}

function telegramLink(value: unknown): string | null {
  if (value === null || isTelegramTopicLink(value)) return value;
  throw new Error("Invalid Telegram topic link.");
}

function telegramSync(value: unknown): TeamProtocolV2Json {
  if (!isChannelTelegramSync(value)) throw new Error("Invalid channel Telegram sync.");
  return {
    chatId: value.chatId,
    topicId: value.topicId,
    chatTitle: value.chatTitle,
    sinceSequence: value.sinceSequence,
    ...(value.agentPostsOff ? { agentPostsOff: true } : {}),
    ...(value.folder ? { folder: true } : {}),
  };
}

function channel(base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  if (!isDynamicRecord(base) || !isDynamicRecord(source)) return base;
  return {
    ...base,
    ...(source.replyMode === undefined ? {} : { replyMode: mode(source.replyMode) }),
    ...(source.telegramSync === undefined ? {} : { telegramSync: telegramSync(source.telegramSync) }),
  };
}

export function withChannelReplyMode(path: string, base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  const route = teamRoutePathname(path);
  if (route === CHANNEL_ROUTES.command) return channel(base, source);
  if (route === CHANNEL_ROUTES.list && Array.isArray(base) && Array.isArray(source))
    return base.map((item, index) => channel(item, source[index]));
  if (route !== CHANNEL_ROUTES.read || !isDynamicRecord(base) || !isDynamicRecord(source)) return base;
  return { ...base, channel: channel(base.channel ?? null, source.channel) };
}
