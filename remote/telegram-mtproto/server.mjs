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
const SCAN_WINDOWS = 40;
const PROBE_WINDOWS = 100;
const TOPIC_WINDOWS = 25;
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
  });
  client.setLogLevel("warn");
  await client.start({ botAuthToken: token });
  mkdirSync(config.sessionDirectory, { recursive: true });
  writeFileSync(sessionPath(botId), client.session.save(), { mode: 0o600 });
  const bot = { botId, client, channels: new Map() };
  client.addEventHandler((update) => onUpdate(bot, update), new Raw({}));
  await client.invoke(new Api.updates.GetState());
  bots.set(botId, bot);
  console.log(`MTProto is on for Telegram bot ${botId}.`);
}

function onUpdate(bot, update) {
  if (update instanceof Api.UpdateNewChannelMessage || update instanceof Api.UpdateEditChannelMessage) {
    const message = update.message;
    const channelId = message.peerId?.channelId?.toString();
    if (channelId) rememberLatest(bot.botId, channelId, message.id);
    return;
  }
  if (update instanceof Api.UpdateDeleteChannelMessages) {
    const channelId = update.channelId.toString();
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

async function window(bot, channel, highest) {
  const lowest = Math.max(1, highest - WINDOW + 1);
  const id = [];
  for (let value = highest; value >= lowest; value -= 1) id.push(new Api.InputMessageID({ id: value }));
  const answer = await bot.client.invoke(new Api.channels.GetMessages({ channel, id }));
  const users = new Map(answer.users.map((user) => [user.id.toString(), user]));
  const chats = new Map(answer.chats.map((chat) => [chat.id.toString(), chat]));
  return {
    lowest,
    messages: answer.messages.filter((message) => message instanceof Api.Message),
    service: answer.messages.filter((message) => message instanceof Api.MessageService),
    users,
    chats,
  };
}

async function latestId(bot, channel, channelId, topicId, hint) {
  let top = Math.max(latest.get(`${bot.botId}:${channelId}`) ?? 0, hint ?? 0, topicId);
  let step = WINDOW;
  for (let probe = 0; probe < PROBE_WINDOWS; probe += 1) {
    const ahead = await window(bot, channel, top + step);
    const found = [...ahead.messages, ...ahead.service].map((message) => message.id);
    if (found.length) {
      top = Math.max(top, ...found);
      step *= 2;
      continue;
    }
    if (step === WINDOW) break;
    step = WINDOW;
  }
  rememberLatest(bot.botId, channelId, top);
  return top;
}

function topicOf(message, topicId) {
  const reply = message.replyTo;
  if (reply?.forumTopic) return reply.replyToTopId ?? reply.replyToMsgId;
  return message.id === topicId ? topicId : 1;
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
  const channel = await inputChannel(bot, channelId);
  const before = Number(request.before_message_id ?? 0);
  let cursor = before > 0 ? before - 1 : await latestId(bot, channel, channelId, topicId, 0);
  const found = [];
  let bytes = 0;
  for (let scanned = 0; scanned < SCAN_WINDOWS && cursor >= topicId && found.length < limit; scanned += 1) {
    const page = await window(bot, channel, cursor);
    const inTopic = page.messages
      .filter((message) => topicOf(message, topicId) === topicId)
      .sort((left, right) => right.id - left.id);
    for (const message of inTopic) {
      const entry = historyMessage(message, topicId, page.users, page.chats);
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (found.length >= limit || bytes + size > PAGE_TEXT_BYTES) {
        return { history: found, historyBefore: found.at(-1)?.messageId ?? message.id + 1 };
      }
      found.push(entry);
      bytes += size;
    }
    cursor = page.lowest - 1;
  }
  return { history: found, ...(cursor >= topicId ? { historyBefore: cursor + 1 } : {}) };
}

async function messagesById(bot, channel, ids) {
  const answer = await bot.client.invoke(
    new Api.channels.GetMessages({ channel, id: ids.map((id) => new Api.InputMessageID({ id })) }),
  );
  return answer.messages.filter((message) => !(message instanceof Api.MessageEmpty));
}

function topicTitle(message) {
  const action = message?.action;
  if (action instanceof Api.MessageActionTopicCreate || action instanceof Api.MessageActionTopicEdit)
    return typeof action.title === "string" ? action.title.slice(0, TOPIC_TITLE_LIMIT) : null;
  return null;
}

async function titlesOf(bot, channel, ids) {
  const titles = new Map();
  for (let start = 0; start < ids.length; start += WINDOW) {
    for (const message of await messagesById(bot, channel, ids.slice(start, start + WINDOW))) {
      const title = topicTitle(message);
      titles.set(message.id, title ?? "");
    }
  }
  return titles;
}

async function topics(request) {
  const bot = bots.get(String(request.botId));
  if (!bot) throw failure(403, "Forbidden: unknown bot");
  const channelId = channelIdOf(request.chat_id);
  if (!channelId) throw failure(400, "Bad Request: a forum supergroup is required");
  const channel = await inputChannel(bot, channelId);
  if (Array.isArray(request.topic_ids)) {
    const asked = request.topic_ids.filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, TOPICS_LIMIT);
    const existing = await titlesOf(
      bot,
      channel,
      asked.filter((id) => id !== GENERAL_TOPIC_ID),
    );
    return {
      topics: asked
        .filter((id) => id === GENERAL_TOPIC_ID || existing.has(id))
        .map((id) => ({ topicId: id, title: existing.get(id) ?? "" })),
    };
  }
  const seen = new Map([[GENERAL_TOPIC_ID, ""]]);
  let cursor = await latestId(bot, channel, channelId, GENERAL_TOPIC_ID, 0);
  for (let scanned = 0; scanned < TOPIC_WINDOWS && cursor >= 1; scanned += 1) {
    const page = await window(bot, channel, cursor);
    for (const message of [...page.messages, ...page.service].sort((left, right) => right.id - left.id)) {
      const topicId = message.action instanceof Api.MessageActionTopicCreate ? message.id : topicOf(message, 0);
      if (!seen.has(topicId)) {
        if (seen.size >= TOPICS_LIMIT) continue;
        seen.set(topicId, "");
      }
      const title = topicTitle(message);
      if (title && !seen.get(topicId)) seen.set(topicId, title);
    }
    cursor = page.lowest - 1;
  }
  const untitled = [...seen].filter(([id, title]) => id !== GENERAL_TOPIC_ID && !title).map(([id]) => id);
  for (const [id, title] of await titlesOf(bot, channel, untitled)) if (title) seen.set(id, title);
  return { topics: [...seen].map(([topicId, title]) => ({ topicId, title })) };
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
