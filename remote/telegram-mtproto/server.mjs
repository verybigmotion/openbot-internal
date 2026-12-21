import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Api, TelegramClient } from "telegram";
import { Raw } from "telegram/events/index.js";
import { StringSession } from "telegram/sessions/index.js";

const PAGE_LIMIT = 50;
const PAGE_TEXT_BYTES = 40_000;
const TEXT_LIMIT = 4_096;
const WINDOW = 200;
const CALL_IDS = 100;
const PROBE_CALLS = 40;
const BUDGET_MS = 45_000;
const HISTORY_DEPTH = 20_000;
const TOPIC_DEPTH = 5_000;
const CACHE_LIMIT = 60_000;
const LATEST_FRESH_MS = 10 * 60_000;
const TOPICS_LIMIT = 100;
const TOPIC_TITLE_LIMIT = 128;
const GENERAL_TOPIC_ID = 1;
const BODY_BYTES = 4_096;

const config = readConfig(process.env);
const bots = new Map();
const latest = new Map();
let deliveries = Date.now();

function readConfig(environment) {
  const tokens = (environment.TELEGRAM_BOT_TOKENS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const apiId = Number(environment.TELEGRAM_API_ID);
  const apiHash = environment.TELEGRAM_API_HASH?.trim() ?? "";
  const webhookSecret = environment.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  const updatesUrl = environment.SIGNAL_TELEGRAM_UPDATES_URL?.trim().replace(/\/+$/u, "") ?? "";
  if (!tokens.length || !Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || webhookSecret.length < 32) {
    console.error(
      "Set TELEGRAM_BOT_TOKENS, TELEGRAM_API_ID, TELEGRAM_API_HASH and TELEGRAM_WEBHOOK_SECRET. MTProto is off.",
    );
    process.exit(1);
  }
  return {
    tokens,
    apiId,
    apiHash,
    webhookSecret,
    updatesUrl,
    port: Number(environment.PORT ?? 8080),
    sessionDirectory: environment.SESSION_DIRECTORY ?? "/data",
  };
}

function secret(purpose, botId) {
  return createHmac("sha256", config.webhookSecret).update(`${purpose}:${botId}`).digest("base64url");
}

function sameSecret(actual, expected) {
  const left = Buffer.from(actual ?? "");
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function chatIdOf(channelId) {
  return Number(`-100${channelId}`);
}

function channelIdOf(chatId) {
  const text = String(chatId);
  return text.startsWith("-100") ? text.slice(4) : null;
}

function sessionPath(botId) {
  return join(config.sessionDirectory, `${botId}.session`);
}

function readSession(botId) {
  try {
    return readFileSync(sessionPath(botId), "utf8").trim();
  } catch {
    return "";
  }
}

async function startBot(token) {
  const botId = token.slice(0, token.indexOf(":"));
  const client = new TelegramClient(new StringSession(readSession(botId)), config.apiId, config.apiHash, {
    connectionRetries: 10,
    autoReconnect: true,
    floodSleepThreshold: 0,
  });
  client.setLogLevel("warn");
  await client.start({ botAuthToken: token });
  mkdirSync(config.sessionDirectory, { recursive: true });
  writeFileSync(sessionPath(botId), client.session.save(), { mode: 0o600 });
  const bot = { botId, client, channels: new Map(), cache: new Map(), checked: new Map(), floodUntil: 0 };
  client.addEventHandler((update) => onUpdate(bot, update), new Raw({}));
  await client.invoke(new Api.updates.GetState());
  bots.set(botId, bot);
  console.log(`MTProto is on for Telegram bot ${botId}.`);
}

function onUpdate(bot, update) {
  if (update instanceof Api.UpdateNewChannelMessage || update instanceof Api.UpdateEditChannelMessage) {
    const message = update.message;
    const channelId = message.peerId?.channelId?.toString();
    if (channelId) {
      rememberLatest(bot.botId, channelId, message.id);
      cacheOf(bot, channelId).delete(message.id);
    }
    return;
  }
  if (update instanceof Api.UpdateDeleteChannelMessages) {
    const channelId = update.channelId.toString();
    const cache = cacheOf(bot, channelId);
    for (const id of update.messages) cache.set(id, null);
    for (let start = 0; start < update.messages.length; start += 100)
      void deliverDeleted(bot.botId, channelId, update.messages.slice(start, start + 100));
  }
}

function rememberLatest(botId, channelId, messageId) {
  const key = `${botId}:${channelId}`;
  if ((latest.get(key) ?? 0) < messageId) latest.set(key, messageId);
}

async function deliverDeleted(botId, channelId, messageIds) {
  if (!config.updatesUrl || !messageIds.length) return;
  deliveries += 1;
  const body = JSON.stringify({
    update_id: deliveries,
    openbot_deleted_messages: { chat: { id: chatIdOf(channelId), type: "supergroup" }, message_ids: messageIds },
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await postDeleted(botId, body)) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
  }
  console.error(`MTProto could not deliver ${messageIds.length} deleted messages of chat ${channelId}.`);
}

async function postDeleted(botId, body) {
  try {
    const response = await fetch(`${config.updatesUrl}/${botId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret("telegram-webhook", botId),
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function inputChannel(bot, channelId) {
  const known = bot.channels.get(channelId);
  if (known) return known;
  const answer = await bot.client.invoke(
    new Api.channels.GetChannels({
      id: [new Api.InputChannel({ channelId: BigInt(channelId), accessHash: BigInt(0) })],
    }),
  );
  const chat = answer.chats.find((item) => item.id.toString() === channelId);
  if (!chat?.accessHash) throw failure(400, "Bad Request: chat not found");
  const channel = new Api.InputChannel({ channelId: chat.id, accessHash: chat.accessHash });
  bot.channels.set(channelId, channel);
  return channel;
}

function cacheOf(bot, channelId) {
  let cache = bot.cache.get(channelId);
  if (!cache) {
    cache = new Map();
    bot.cache.set(channelId, cache);
  }
  return cache;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function floodSeconds(error) {
  if (typeof error?.seconds === "number") return error.seconds;
  const match = /FLOOD_WAIT_(\d+)/u.exec(String(error?.errorMessage ?? error?.message ?? ""));
  return match ? Number(match[1]) : null;
}

function topicOf(message) {
  const reply = message.replyTo;
  return reply?.forumTopic ? (reply.replyToTopId ?? reply.replyToMsgId) : GENERAL_TOPIC_ID;
}

function topicTitle(message) {
  const action = message?.action;
  if (action instanceof Api.MessageActionTopicCreate || action instanceof Api.MessageActionTopicEdit)
    return typeof action.title === "string" ? action.title.slice(0, TOPIC_TITLE_LIMIT) : null;
  return null;
}

function cachedEntry(message, users, chats) {
  if (message instanceof Api.MessageService) {
    const created = message.action instanceof Api.MessageActionTopicCreate;
    return {
      id: message.id,
      topicId: created ? message.id : topicOf(message),
      title: topicTitle(message),
      entry: null,
    };
  }
  const topicId = topicOf(message);
  return { id: message.id, topicId, title: null, entry: historyMessage(message, topicId, users, chats) };
}

async function fetchIds(bot, channel, channelId, ids, deadline) {
  const cache = cacheOf(bot, channelId);
  const key = `${bot.botId}:${channelId}`;
  const missing = ids.filter((id) => !cache.has(id));
  for (let start = 0; start < missing.length; start += CALL_IDS) {
    const part = missing.slice(start, start + CALL_IDS);
    for (;;) {
      const wait = bot.floodUntil - Date.now();
      if (Date.now() + Math.max(wait, 0) > deadline) return false;
      if (wait > 0) await sleep(wait);
      try {
        const answer = await bot.client.invoke(
          new Api.channels.GetMessages({ channel, id: part.map((id) => new Api.InputMessageID({ id })) }),
        );
        const users = new Map(answer.users.map((user) => [user.id.toString(), user]));
        const chats = new Map(answer.chats.map((chat) => [chat.id.toString(), chat]));
        const found = new Set();
        for (const message of answer.messages) {
          if (!(message instanceof Api.Message || message instanceof Api.MessageService)) continue;
          found.add(message.id);
          cache.set(message.id, cachedEntry(message, users, chats));
          rememberLatest(bot.botId, channelId, message.id);
        }
        const top = latest.get(key) ?? 0;
        for (const id of part) if (!found.has(id) && id <= top) cache.set(id, null);
        break;
      } catch (error) {
        const seconds = floodSeconds(error);
        if (seconds === null) throw error;
        bot.floodUntil = Date.now() + seconds * 1_000 + 500;
      }
    }
  }
  for (const id of [...cache.keys()].slice(0, Math.max(0, cache.size - CACHE_LIMIT))) cache.delete(id);
  return true;
}

async function window(bot, channel, channelId, highest, deadline, size = WINDOW) {
  const lowest = Math.max(1, highest - size + 1);
  const ids = [];
  for (let value = highest; value >= lowest; value -= 1) ids.push(value);
  if (!(await fetchIds(bot, channel, channelId, ids, deadline))) return null;
  const cache = cacheOf(bot, channelId);
  return { lowest, entries: ids.map((id) => cache.get(id)).filter(Boolean) };
}

async function latestId(bot, channel, channelId, deadline, hint) {
  const key = `${bot.botId}:${channelId}`;
  const known = Number(hint);
  if (Number.isSafeInteger(known) && known > 0) rememberLatest(bot.botId, channelId, known);
  let top = latest.get(key) ?? 1;
  if (Date.now() - (bot.checked.get(key) ?? 0) < LATEST_FRESH_MS) return top;
  let step = CALL_IDS;
  for (let probe = 0; probe < PROBE_CALLS; probe += 1) {
    const ahead = await window(bot, channel, channelId, top + step, deadline, CALL_IDS);
    if (!ahead) throw failure(429, "Too Many Requests: retry after 5");
    if (ahead.entries.length) {
      top = Math.max(top, ...ahead.entries.map((entry) => entry.id));
      step *= 2;
      continue;
    }
    if (step === CALL_IDS) break;
    step = Math.max(CALL_IDS, Math.floor(step / 2));
  }
  rememberLatest(bot.botId, channelId, top);
  bot.checked.set(key, Date.now());
  return top;
}

function authorOf(message, users, chats) {
  const peer = message.fromId;
  if (peer instanceof Api.PeerUser) {
    const user = users.get(peer.userId.toString());
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || user?.username || "";
    return { authorId: peer.userId.toString(), authorName: name, isBot: user?.bot === true };
  }
  const chatId = peer instanceof Api.PeerChannel ? peer.channelId.toString() : message.peerId?.channelId?.toString();
  const chat = chatId ? chats.get(chatId) : undefined;
  return { authorId: "", authorName: message.postAuthor ?? chat?.title ?? "", isBot: false };
}

function filesOf(message) {
  const media = message.media;
  if (!media) return [];
  if (media instanceof Api.MessageMediaPhoto) return ["photo.jpg"];
  if (media instanceof Api.MessageMediaDocument) {
    const named = media.document?.attributes?.find((attribute) => attribute instanceof Api.DocumentAttributeFilename);
    return [named?.fileName?.slice(0, 255) || "document"];
  }
  return [];
}

function historyMessage(message, topicId, users, chats) {
  const reply = message.replyTo;
  const replyTo = reply?.replyToMsgId && reply.replyToMsgId !== topicId ? reply.replyToMsgId : undefined;
  const files = filesOf(message);
  return {
    messageId: message.id,
    date: message.date,
    ...(message.editDate ? { editDate: message.editDate } : {}),
    ...authorOf(message, users, chats),
    text: (message.message ?? "").slice(0, TEXT_LIMIT),
    ...(replyTo ? { replyToMessageId: replyTo } : {}),
    ...(files.length ? { files } : {}),
  };
}

async function history(request) {
  const bot = bots.get(String(request.botId));
  if (!bot) throw failure(403, "Forbidden: unknown bot");
  const channelId = channelIdOf(request.chat_id);
  const topicId = Number(request.message_thread_id);
  const limit = Math.min(PAGE_LIMIT, Math.max(1, Number(request.limit) || PAGE_LIMIT));
  if (!channelId || !Number.isSafeInteger(topicId) || topicId <= 0)
    throw failure(400, "Bad Request: a forum supergroup topic is required");
  const deadline = Date.now() + BUDGET_MS;
  const channel = await inputChannel(bot, channelId);
  const top = await latestId(bot, channel, channelId, deadline, request.latest_message_id);
  const floor = Math.max(topicId, top - HISTORY_DEPTH);
  const before = Number(request.before_message_id ?? 0);
  let cursor = before > 0 ? before - 1 : top;
  const found = [];
  let bytes = 0;
  while (cursor >= floor) {
    const page = await window(bot, channel, channelId, cursor, deadline);
    if (!page) return { history: found, historyBefore: cursor + 1 };
    for (const item of page.entries) {
      if (!item.entry || item.topicId !== topicId) continue;
      const size = Buffer.byteLength(JSON.stringify(item.entry));
      if (bytes + size > PAGE_TEXT_BYTES) return { history: found, historyBefore: item.id + 1 };
      found.push(item.entry);
      bytes += size;
      if (found.length >= limit) return { history: found, historyBefore: item.id };
    }
    cursor = page.lowest - 1;
  }
  return { history: found };
}

async function topics(request) {
  const bot = bots.get(String(request.botId));
  if (!bot) throw failure(403, "Forbidden: unknown bot");
  const channelId = channelIdOf(request.chat_id);
  if (!channelId) throw failure(400, "Bad Request: a forum supergroup is required");
  const deadline = Date.now() + BUDGET_MS;
  const channel = await inputChannel(bot, channelId);
  const cache = cacheOf(bot, channelId);
  if (Array.isArray(request.topic_ids)) {
    const asked = request.topic_ids.filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, TOPICS_LIMIT);
    const read = asked.filter((id) => id !== GENERAL_TOPIC_ID);
    for (const id of read) cache.delete(id);
    if (!(await fetchIds(bot, channel, channelId, read, deadline)))
      throw failure(429, "Too Many Requests: retry after 30");
    return {
      topics: asked
        .filter((id) => id === GENERAL_TOPIC_ID || cache.get(id))
        .map((id) => ({ topicId: id, title: cache.get(id)?.title ?? "" })),
    };
  }
  const top = await latestId(bot, channel, channelId, deadline, request.latest_message_id);
  const floor = Math.max(1, top - TOPIC_DEPTH);
  const before = Number(request.before_message_id ?? 0);
  let cursor = before > 0 ? before - 1 : top;
  const seen = new Map(before > 0 ? [] : [[GENERAL_TOPIC_ID, ""]]);
  while (cursor >= floor && seen.size < TOPICS_LIMIT) {
    const page = await window(bot, channel, channelId, cursor, deadline);
    if (!page) break;
    for (const item of page.entries) {
      if (!seen.has(item.topicId)) seen.set(item.topicId, "");
      if (item.title && !seen.get(item.topicId)) seen.set(item.topicId, item.title);
    }
    cursor = page.lowest - 1;
  }
  return {
    topics: [...seen].slice(0, TOPICS_LIMIT).map(([topicId, title]) => ({ topicId, title })),
    ...(cursor >= floor ? { topicsBefore: cursor + 1 } : {}),
  };
}

function failure(code, description) {
  return Object.assign(new Error(description), { code, description });
}

function failureAnswer(error) {
  const flood = error?.seconds ?? /FLOOD_WAIT_(\d+)/u.exec(String(error?.message ?? ""))?.[1] ?? null;
  if (flood !== null) return { ok: false, error_code: 429, description: `Too Many Requests: retry after ${flood}` };
  if (typeof error?.code === "number" && typeof error?.description === "string")
    return { ok: false, error_code: error.code, description: error.description };
  return { ok: false, error_code: 502, description: "Bad Gateway: MTProto request failed" };
}

async function readBody(request) {
  const parts = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > BODY_BYTES) throw failure(413, "Request Entity Too Large");
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}

function reply(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") return reply(response, 200, { ok: bots.size > 0 });
  if (request.method !== "POST" || (request.url !== "/history" && request.url !== "/topics"))
    return reply(response, 404, { ok: false });
  try {
    const body = await readBody(request);
    if (!sameSecret(request.headers["x-openbot-mtproto-secret"], secret("telegram-mtproto", String(body.botId))))
      return reply(response, 401, { ok: false, error_code: 401, description: "Unauthorized" });
    reply(response, 200, { ok: true, ...(await (request.url === "/topics" ? topics(body) : history(body))) });
  } catch (error) {
    reply(response, 200, failureAnswer(error));
  }
});

for (const token of config.tokens) await startBot(token);
server.listen(config.port, () => console.log(`MTProto history listens on port ${config.port}.`));
