import { isIdentifier } from "../ipc-bounded-values";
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
  if (type !== "set-reply-mode") return null;
  if (!isIdentifier(channelId) || !isIdentifier(operationId)) throw new Error("Invalid channel reply mode command.");
  return { type, operationId, channelId, mode: mode(value.mode) };
}

function channel(base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  if (!isDynamicRecord(base) || !isDynamicRecord(source) || source.replyMode === undefined) return base;
  return { ...base, replyMode: mode(source.replyMode) };
}

export function withChannelReplyMode(path: string, base: TeamProtocolV2Json, source: unknown): TeamProtocolV2Json {
  const route = teamRoutePathname(path);
  if (route === CHANNEL_ROUTES.command) return channel(base, source);
  if (route === CHANNEL_ROUTES.list && Array.isArray(base) && Array.isArray(source))
    return base.map((item, index) => channel(item, source[index]));
  if (route !== CHANNEL_ROUTES.read || !isDynamicRecord(base) || !isDynamicRecord(source)) return base;
  return { ...base, channel: channel(base.channel ?? null, source.channel) };
}
