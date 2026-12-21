import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  CHANNEL_TELEGRAM_PERSON_PREFIX,
  type Channel,
  type ChannelMessage,
  type ChannelTask,
  type ChannelTelegramSync,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isDynamicRecord, isNumber, isString } from "@openbot/contracts/runtime-values";
import {
  TELEGRAM_DELETED_MESSAGES_FIELD,
  TELEGRAM_HISTORY_PAGE_LIMIT,
  TELEGRAM_TEXT_LIMIT,
  TELEGRAM_TOPICS_LIMIT,
  type TelegramCallMethod,
  type TelegramCallParams,
  type TelegramCallResult,
  type TelegramHistoryMessage,
} from "@openbot/contracts/signal-protocol/telegram-route";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger } from "@openbot/logging";
import { Effect, Fiber, Schedule, Schema, Semaphore } from "effect";
import { writeJsonFileAtomically } from "../../atomic-json-file";
import { type ChannelOperationError, channelFailure } from "../../channel-effects";
import type { ChannelExternalMessage } from "../../channel-service";
import { type MessagingAdapterError, TelegramCallError, type TelegramGateway } from "../messaging-types";
import { escapeHtml, telegramChunks, telegramHtml, telegramPlainText } from "./telegram-render";

const logger = createOpenBotLogger("telegram-channel-sync");

const HISTORY_IMPORT_LIMIT = 100;
const RECENT_MESSAGES = 60;
const INBOUND_ENTRIES = 5_000;
const OUTBOUND_ENTRIES = 1_000;
const RATE_LIMIT_RETRIES = 3;
const MTPROTO_RETRIES = 12;
const HISTORY_PAGES = 40;
const TOPIC_PAGES = 20;
const RATE_LIMIT_WAIT_LIMIT_S = 60;
const GENERAL_TOPIC_ID = 1;
const GENERAL_TOPIC_NAME = "General";
const TOPIC_NAME_LIMIT = 80;
const TOPIC_CHECK_INTERVAL = "1 hour";

const Outbound = Schema.Struct({ ids: Schema.Array(Schema.Number), hash: Schema.String });
type Outbound = typeof Outbound.Type;

const SyncedChannel = Schema.Struct({
  inbound: Schema.Record(Schema.String, Schema.String),
  outbound: Schema.Record(Schema.String, Outbound),
});

const SyncFile = Schema.Struct({
  version: Schema.Literal(1),
  channels: Schema.Record(Schema.String, SyncedChannel),
});
const decodeSyncFile = Schema.decodeUnknownSync(SyncFile);

interface ChannelMap {
  inbound: Map<number, string>;
  outbound: Map<string, Outbound>;
}

export interface TelegramChannelSyncChannels {
  list(): Channel[];
  get(channelId: string): Channel | null;
  recent(channelId: string, limit: number): { messages: ChannelMessage[]; tasks: ChannelTask[] };
  messages(channelId: string, messageIds: readonly string[]): ChannelMessage[];
  receive(input: ChannelExternalMessage): Effect.Effect<unknown, ChannelOperationError>;
  edit(
    channelId: string,
    messageId: string,
    authorId: string,
    text: string,
  ): Effect.Effect<void, ChannelOperationError>;
  remove(channelId: string, messageId: string): Effect.Effect<void, unknown>;
  createTopic(input: {
    channelId: string;
    template: Channel;
    name: string;
    sync: ChannelTelegramSync;
  }): Effect.Effect<Channel, ChannelOperationError>;
  rename(channelId: string, name: string): Effect.Effect<unknown, ChannelOperationError>;
  archive(channelId: string): Effect.Effect<unknown, ChannelOperationError>;
}

export interface TelegramChannelSyncFolders {
  sectionOf(channelId: string): string | null;
  createSection(channelId: string, name: string): Effect.Effect<string | null, unknown>;
  assign(channelId: string, sectionId: string): Effect.Effect<unknown, unknown>;
}

export interface TelegramChannelSyncOptions {
  channels: TelegramChannelSyncChannels;
  telegram(): TelegramGateway | null;
  chat(chatId: string): { botId: string; botUsername: string; title: string } | null;
  folders?: TelegramChannelSyncFolders;
  path: string | null;
}

interface InboundMessage {
  messageId: number;
  topicId: number;
  authorId: string;
  authorName: string;
  text: string;
  replyToMessageId: number | null;
  date: number;
  edited: boolean;
  addressesBot: boolean;
  topicTitle: string | null;
}

interface TopicEvent {
  topicId: number;
  title: string;
  created: boolean;
}

export class TelegramChannelSync {
  readonly #options: TelegramChannelSyncOptions;
  readonly #maps = new Map<string, ChannelMap>();
  readonly #lock = Semaphore.makeUnsafe(1);
  readonly #writes = Semaphore.makeUnsafe(1);
  readonly #pending = new Set<string>();
  #checker: Fiber.Fiber<unknown, unknown> | null = null;

  constructor(options: TelegramChannelSyncOptions) {
    this.#options = options;
    this.#load();
  }

  chatFor(chatId: string, topicId: number, channelId: string): { title: string } | "taken" | null {
    const taken = this.#options.channels
      .list()
      .some(
        (channel) =>
          channel.id !== channelId &&
          !channel.archived &&
          channel.telegramSync?.chatId === chatId &&
          channel.telegramSync.topicId === topicId,
      );
    if (taken) return "taken";
    const chat = this.#options.chat(chatId);
    return chat ? { title: chat.title } : null;
  }

  readonly deliver = Effect.fn("TelegramChannelSync.deliver")(function* (
    this: TelegramChannelSync,
    botId: string,
    chatId: string,
    update: DynamicRecord,
  ) {
    const deleted = deletedMessageIds(update, chatId);
    if (deleted) {
      yield* this.#lock.withPermit(this.#removeDeleted(chatId, deleted));
      yield* this.#archiveTopics(chatId, new Set(deleted));
      return true;
    }
    const topic = topicEvent(update, chatId);
    if (topic && this.#template(chatId)) {
      yield* this.#lock
        .withPermit(this.#topicChanged(chatId, topic))
        .pipe(Effect.catch((error) => Effect.sync(() => logger.warn("A Telegram topic change failed.", { error }))));
      return true;
    }
    const inbound = inboundMessage(update, chatId, botId, this.#options.chat(chatId)?.botUsername ?? "");
    if (!inbound) return false;
    if (!this.#syncedChannel(chatId, inbound.topicId) && this.#template(chatId)) {
      const title = inbound.topicTitle ?? (yield* this.#topicTitle(chatId, inbound.topicId));
      yield* this.#lock
        .withPermit(this.#ensureTopicChannel(chatId, inbound.topicId, title))
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => logger.warn("A channel for a Telegram topic could not be made.", { error })),
          ),
        );
    }
    const channel = this.#syncedChannel(chatId, inbound.topicId);
    if (!channel) return false;
    yield* this.#lock.withPermit(
      this.#receive(channel, chatId, inbound).pipe(
        Effect.catch((error) =>
          Effect.sync(() => logger.warn("A Telegram message could not reach its channel.", { error })),
        ),
      ),
    );
    return true;
  });

  channelChanged(channelId: string): void {
    const channel = this.#options.channels.get(channelId);
    if (!channel?.telegramSync || this.#pending.has(channelId)) return;
    this.#pending.add(channelId);
    Effect.runFork(
      this.#lock
        .withPermit(
          Effect.suspend(() => {
            this.#pending.delete(channelId);
            return this.#reconcile(channelId);
          }),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => logger.warn("Agent answers could not be sent to Telegram.", { error })),
          ),
        ),
    );
  }

  readonly importHistory = Effect.fn("TelegramChannelSync.importHistory")(function* (
    this: TelegramChannelSync,
    channelId: string,
  ): Effect.fn.Return<void, ChannelOperationError> {
    const sync = this.#options.channels.get(channelId)?.telegramSync;
    const chat = sync ? this.#options.chat(sync.chatId) : null;
    const telegram = this.#options.telegram();
    if (!sync || !chat || !telegram?.available())
      return yield* channelFailure(new Error(sourceText("error.backend.channelTelegramChatNotConnected")));
    const found: TelegramHistoryMessage[] = [];
    const latest = this.#latestKnown(sync.chatId);
    let before: number | undefined;
    for (let pages = 0; pages < HISTORY_PAGES && found.length < HISTORY_IMPORT_LIMIT; pages += 1) {
      const page = yield* call(
        telegram,
        chat.botId,
        "getTopicHistory",
        {
          chat_id: Number(sync.chatId),
          message_thread_id: sync.topicId,
          ...(before === undefined ? {} : { before_message_id: before }),
          ...(latest === null ? {} : { latest_message_id: latest }),
          limit: Math.min(TELEGRAM_HISTORY_PAGE_LIMIT, HISTORY_IMPORT_LIMIT - found.length),
        },
        MTPROTO_RETRIES,
      ).pipe(
        Effect.mapError(() => channelFailure(new Error(sourceText("error.backend.channelTelegramHistoryUnavailable")))),
      );
      found.push(...(page.history ?? []));
      if (page.historyBefore === undefined) break;
      before = page.historyBefore;
    }
    const ordered = found
      .filter((message) => message.authorId !== chat.botId && (message.text.trim() || message.files?.length))
      .sort((left, right) => left.messageId - right.messageId);
    yield* this.#lock.withPermit(
      Effect.forEach(
        ordered,
        (message) =>
          this.#receive(this.#options.channels.get(channelId), sync.chatId, {
            messageId: message.messageId,
            topicId: sync.topicId,
            authorId: message.authorId || "channel",
            authorName: message.authorName,
            text: withFiles(message.text, message.files ?? []),
            replyToMessageId: message.replyToMessageId ?? null,
            date: message.date,
            edited: false,
            addressesBot: false,
            topicTitle: null,
            quiet: true,
          }),
        { discard: true },
      ),
    );
  });

  folderChanged(channelId: string): void {
    const chatId = this.#options.channels.get(channelId)?.telegramSync?.chatId;
    if (chatId) this.#background(this.#discover(chatId), "The Telegram topics could not be loaded.");
  }

  importInBackground(channelId: string): void {
    this.#background(this.importHistory(channelId), "A Telegram topic history could not be loaded.");
  }

  importFolderHistory(channelId: string): void {
    const chatId = this.#options.channels.get(channelId)?.telegramSync?.chatId;
    if (!chatId) return;
    this.#background(
      Effect.forEach(
        this.#folderChannels(chatId),
        (channel) =>
          this.importHistory(channel.id).pipe(
            Effect.catch((error) =>
              Effect.sync(() => logger.warn("A Telegram topic history could not be loaded.", { error })),
            ),
          ),
        { discard: true },
      ),
      "The Telegram folder history could not be loaded.",
    );
  }

  start(): void {
    if (this.#checker) return;
    this.#checker = Effect.runFork(
      this.#checkTopics().pipe(
        Effect.catch((error) => Effect.sync(() => logger.warn("The Telegram topics could not be checked.", { error }))),
        Effect.repeat(Schedule.spaced(TOPIC_CHECK_INTERVAL)),
      ),
    );
  }

  stop(): Effect.Effect<void> {
    const checker = this.#checker;
    this.#checker = null;
    return checker ? Fiber.interrupt(checker).pipe(Effect.asVoid) : Effect.void;
  }

  #background(effect: Effect.Effect<unknown, unknown>, message: string): void {
    Effect.runFork(effect.pipe(Effect.catch((error) => Effect.sync(() => logger.warn(message, { error })))));
  }

  #folderChannels(chatId: string): Channel[] {
    return this.#options.channels
      .list()
      .filter((channel) => !channel.archived && channel.telegramSync?.chatId === chatId && channel.telegramSync.folder);
  }

  #template(chatId: string): Channel | null {
    return this.#folderChannels(chatId).sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0] ?? null;
  }

  readonly #discover = Effect.fn("TelegramChannelSync.discover")(function* (this: TelegramChannelSync, chatId: string) {
    const template = this.#template(chatId);
    const chat = this.#options.chat(chatId);
    const telegram = this.#options.telegram();
    const folders = this.#options.folders;
    if (!template || !chat || !telegram?.available()) return;
    if (folders && !folders.sectionOf(template.id))
      yield* folders
        .createSection(template.id, template.telegramSync?.chatTitle || chat.title)
        .pipe(Effect.catch(() => Effect.succeed(null)));
    const latest = this.#latestKnown(chatId);
    const titles = new Map<number, string>();
    let before: number | undefined;
    for (let pages = 0; pages < TOPIC_PAGES; pages += 1) {
      const page = yield* call(
        telegram,
        chat.botId,
        "getForumTopics",
        {
          chat_id: Number(chatId),
          ...(before === undefined ? {} : { before_message_id: before }),
          ...(latest === null ? {} : { latest_message_id: latest }),
        },
        MTPROTO_RETRIES,
      );
      for (const topic of page.topics ?? []) if (!titles.get(topic.topicId)) titles.set(topic.topicId, topic.title);
      if (page.topicsBefore === undefined) break;
      before = page.topicsBefore;
    }
    const untitled = [...titles].filter(([topicId, title]) => topicId !== GENERAL_TOPIC_ID && !title);
    for (let start = 0; start < untitled.length; start += TELEGRAM_TOPICS_LIMIT) {
      const page = yield* call(
        telegram,
        chat.botId,
        "getForumTopics",
        {
          chat_id: Number(chatId),
          topic_ids: untitled.slice(start, start + TELEGRAM_TOPICS_LIMIT).map(([topicId]) => topicId),
        },
        MTPROTO_RETRIES,
      ).pipe(Effect.catch(() => Effect.succeed(null)));
      for (const topic of page?.topics ?? []) if (topic.title) titles.set(topic.topicId, topic.title);
    }
    const created: string[] = [];
    for (const [topicId, title] of titles) {
      const channel = yield* this.#lock.withPermit(this.#ensureTopicChannel(chatId, topicId, title));
      if (channel) created.push(channel.id);
    }
    for (const channelId of created)
      yield* this.importHistory(channelId).pipe(
        Effect.catch((error) =>
          Effect.sync(() => logger.warn("A Telegram topic history could not be loaded.", { error })),
        ),
      );
  });

  readonly #ensureTopicChannel = Effect.fn("TelegramChannelSync.ensureTopicChannel")(function* (
    this: TelegramChannelSync,
    chatId: string,
    topicId: number,
    title: string,
  ) {
    if (this.#syncedChannel(chatId, topicId)) return null;
    const template = this.#template(chatId);
    const sync = template?.telegramSync;
    if (!template || !sync) return null;
    const channel = yield* this.#options.channels.createTopic({
      channelId: randomUUID(),
      template,
      name: topicName(title, topicId),
      sync: { chatId, topicId, chatTitle: sync.chatTitle, sinceSequence: 0, agentPostsOff: true, folder: true },
    });
    const sectionId = this.#options.folders?.sectionOf(template.id) ?? null;
    if (sectionId && this.#options.folders)
      yield* this.#options.folders.assign(channel.id, sectionId).pipe(Effect.catch(() => Effect.void));
    return channel;
  });

  readonly #topicChanged = Effect.fn("TelegramChannelSync.topicChanged")(function* (
    this: TelegramChannelSync,
    chatId: string,
    topic: TopicEvent,
  ) {
    if (topic.created) {
      yield* this.#ensureTopicChannel(chatId, topic.topicId, topic.title);
      return;
    }
    const channel = this.#syncedChannel(chatId, topic.topicId);
    if (channel?.telegramSync?.folder)
      yield* this.#options.channels.rename(channel.id, topicName(topic.title, topic.topicId));
  });

  readonly #topicTitle = Effect.fn("TelegramChannelSync.topicTitle")(function* (
    this: TelegramChannelSync,
    chatId: string,
    topicId: number,
  ) {
    const chat = this.#options.chat(chatId);
    const telegram = this.#options.telegram();
    if (topicId === GENERAL_TOPIC_ID || !chat || !telegram?.available()) return "";
    const answer = yield* call(
      telegram,
      chat.botId,
      "getForumTopics",
      { chat_id: Number(chatId), topic_ids: [topicId] },
      RATE_LIMIT_RETRIES,
    ).pipe(Effect.catch(() => Effect.succeed(null)));
    return answer?.topics?.find((topic) => topic.topicId === topicId)?.title ?? "";
  });

  readonly #archiveTopics = Effect.fn("TelegramChannelSync.archiveTopics")(function* (
    this: TelegramChannelSync,
    chatId: string,
    removed: ReadonlySet<number>,
  ) {
    for (const channel of this.#folderChannels(chatId)) {
      const topicId = channel.telegramSync?.topicId ?? GENERAL_TOPIC_ID;
      if (topicId === GENERAL_TOPIC_ID || !removed.has(topicId)) continue;
      yield* this.#options.channels
        .archive(channel.id)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => logger.warn("The channel of a deleted Telegram topic was not archived.", { error })),
          ),
        );
    }
  });

  readonly #checkTopics = Effect.fn("TelegramChannelSync.checkTopics")(function* (this: TelegramChannelSync) {
    const telegram = this.#options.telegram();
    if (!telegram?.available()) return;
    const chatIds = new Set(
      this.#options.channels
        .list()
        .flatMap((channel) => (!channel.archived && channel.telegramSync?.folder ? [channel.telegramSync.chatId] : [])),
    );
    for (const chatId of chatIds) {
      const chat = this.#options.chat(chatId);
      if (!chat) continue;
      const topicIds = [
        ...new Set(
          this.#folderChannels(chatId)
            .map((channel) => channel.telegramSync?.topicId ?? GENERAL_TOPIC_ID)
            .filter((topicId) => topicId !== GENERAL_TOPIC_ID),
        ),
      ];
      const missing = new Set<number>();
      for (let start = 0; start < topicIds.length; start += TELEGRAM_TOPICS_LIMIT) {
        const asked = topicIds.slice(start, start + TELEGRAM_TOPICS_LIMIT);
        const answer = yield* call(
          telegram,
          chat.botId,
          "getForumTopics",
          { chat_id: Number(chatId), topic_ids: asked },
          MTPROTO_RETRIES,
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (!answer?.topics) continue;
        const found = new Set(answer.topics.map((topic) => topic.topicId));
        for (const topicId of asked) if (!found.has(topicId)) missing.add(topicId);
      }
      if (missing.size) yield* this.#archiveTopics(chatId, missing);
    }
  });

  #latestKnown(chatId: string): number | null {
    let latest = 0;
    for (const channel of this.#options.channels.list()) {
      if (channel.telegramSync?.chatId !== chatId) continue;
      const map = this.#maps.get(channel.id);
      if (!map) continue;
      for (const id of map.inbound.keys()) latest = Math.max(latest, id);
      for (const entry of map.outbound.values()) latest = Math.max(latest, ...entry.ids);
    }
    return latest > 0 ? latest : null;
  }

  #syncedChannel(chatId: string, topicId: number): Channel | null {
    return (
      this.#options.channels
        .list()
        .find(
          (channel) =>
            !channel.archived && channel.telegramSync?.chatId === chatId && channel.telegramSync.topicId === topicId,
        ) ?? null
    );
  }

  readonly #receive = Effect.fn("TelegramChannelSync.receive")(function* (
    this: TelegramChannelSync,
    channel: Channel | null,
    chatId: string,
    inbound: InboundMessage & { quiet?: boolean },
  ) {
    if (!channel) return;
    const map = this.#map(channel.id);
    const known = map.inbound.get(inbound.messageId);
    const authorId = `${CHANNEL_TELEGRAM_PERSON_PREFIX}${inbound.authorId}`;
    if (known) {
      if (inbound.edited) yield* this.#options.channels.edit(channel.id, known, authorId, inbound.text);
      return;
    }
    if (inbound.edited) return;
    const messageId = randomUUID();
    const replyTo = inbound.replyToMessageId === null ? null : this.#channelMessageFor(map, inbound.replyToMessageId);
    yield* this.#options.channels.receive({
      channelId: channel.id,
      messageId,
      operationId: `telegram-${chatId}-${inbound.messageId}`,
      actor: { id: authorId, name: inbound.authorName || inbound.authorId },
      text: inbound.text,
      replyToMessageId: replyTo && this.#options.channels.messages(channel.id, [replyTo]).length ? replyTo : null,
      quiet: inbound.quiet === true,
      route: inbound.addressesBot,
      createdAt: new Date(inbound.date * 1_000).toISOString(),
    });
    map.inbound.set(inbound.messageId, messageId);
    trim(map.inbound, INBOUND_ENTRIES);
    yield* this.#save();
  });

  #channelMessageFor(map: ChannelMap, telegramMessageId: number): string | null {
    const inbound = map.inbound.get(telegramMessageId);
    if (inbound) return inbound;
    for (const [channelMessageId, entry] of map.outbound)
      if (entry.ids.includes(telegramMessageId)) return channelMessageId;
    return null;
  }

  readonly #removeDeleted = Effect.fn("TelegramChannelSync.removeDeleted")(function* (
    this: TelegramChannelSync,
    chatId: string,
    messageIds: readonly number[],
  ) {
    for (const channel of this.#options.channels.list()) {
      if (channel.telegramSync?.chatId !== chatId) continue;
      const map = this.#map(channel.id);
      for (const telegramMessageId of messageIds) {
        const inbound = map.inbound.get(telegramMessageId);
        if (inbound) {
          yield* this.#options.channels.remove(channel.id, inbound).pipe(Effect.catch(() => Effect.void));
          map.inbound.delete(telegramMessageId);
          continue;
        }
        for (const [channelMessageId, entry] of map.outbound)
          if (entry.ids.includes(telegramMessageId))
            map.outbound.set(channelMessageId, {
              ids: entry.ids.filter((id) => id !== telegramMessageId),
              hash: entry.hash,
            });
      }
    }
    yield* this.#save();
  });

  readonly #reconcile = Effect.fn("TelegramChannelSync.reconcile")(function* (
    this: TelegramChannelSync,
    channelId: string,
  ) {
    const channel = this.#options.channels.get(channelId);
    const sync = channel?.telegramSync;
    const chat = sync ? this.#options.chat(sync.chatId) : null;
    const telegram = this.#options.telegram();
    if (!channel || !sync || !chat || !telegram?.available() || channel.archived) return;
    const map = this.#map(channelId);
    const { messages, tasks } = this.#options.channels.recent(channelId, RECENT_MESSAGES);
    const taskStates = new Map(tasks.map((task) => [task.id, task.state]));
    const seen = new Set<string>();
    let changed = false;
    for (const message of messages) {
      seen.add(message.id);
      if (message.sequence <= sync.sinceSequence) continue;
      const text = outboundText(message, taskStates);
      const entry = map.outbound.get(message.id);
      if (sync.agentPostsOff && !entry) continue;
      if (text === null) {
        if (entry?.ids.length) {
          yield* this.#deleteAll(telegram, chat.botId, sync.chatId, entry.ids);
          map.outbound.set(message.id, { ids: [], hash: "" });
          changed = true;
        }
        continue;
      }
      const hash = textHash(text);
      if (entry && (entry.hash === hash || (entry.ids.length === 0 && entry.hash !== ""))) continue;
      if (entry?.ids.length) yield* this.#deleteAll(telegram, chat.botId, sync.chatId, entry.ids);
      const replyTo = message.message.replyToMessageId
        ? this.#telegramMessageFor(map, message.message.replyToMessageId)
        : null;
      const ids = yield* this.#post(
        telegram,
        chat.botId,
        sync.chatId,
        sync.topicId,
        message.author.name,
        text,
        replyTo,
      );
      if (ids.length) map.outbound.set(message.id, { ids, hash });
      else map.outbound.delete(message.id);
      changed = true;
    }
    const missing = [...map.outbound.keys()].filter((id) => !seen.has(id));
    if (missing.length) {
      const present = new Set(
        this.#options.channels
          .messages(channelId, missing)
          .filter((message) => !message.superseded)
          .map((message) => message.id),
      );
      for (const id of missing) {
        if (present.has(id)) continue;
        const entry = map.outbound.get(id);
        if (entry?.ids.length) yield* this.#deleteAll(telegram, chat.botId, sync.chatId, entry.ids);
        map.outbound.delete(id);
        changed = true;
      }
    }
    if (trim(map.outbound, OUTBOUND_ENTRIES)) changed = true;
    if (changed) yield* this.#save();
  });

  #telegramMessageFor(map: ChannelMap, channelMessageId: string): number | null {
    for (const [telegramMessageId, id] of map.inbound) if (id === channelMessageId) return telegramMessageId;
    return map.outbound.get(channelMessageId)?.ids[0] ?? null;
  }

  readonly #post = Effect.fn("TelegramChannelSync.post")(function* (
    this: TelegramChannelSync,
    telegram: TelegramGateway,
    botId: string,
    chatId: string,
    topicId: number,
    agentName: string,
    text: string,
    replyTo: number | null,
  ) {
    const ids: number[] = [];
    const chunks = telegramChunks(text);
    for (const [index, chunk] of chunks.entries()) {
      const heading = index === 0 ? agentName : null;
      const html = `${heading ? `<b>${escapeHtml(heading)}</b>\n` : ""}${telegramHtml(chunk)}`;
      const plain = `${heading ? `${heading}:\n` : ""}${telegramPlainText(chunk)}`;
      const placement = {
        chat_id: Number(chatId),
        ...(topicId === GENERAL_TOPIC_ID ? {} : { message_thread_id: topicId }),
        ...(index === 0 && replyTo !== null
          ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } }
          : {}),
        link_preview_options: { is_disabled: true as const },
      };
      const send = (body: { text: string; parse_mode?: "HTML" }) =>
        call(telegram, botId, "sendMessage", { ...placement, ...body });
      const result = yield* (
        new TextEncoder().encode(html).byteLength > TELEGRAM_TEXT_LIMIT
          ? send({ text: plain })
          : send({ text: html, parse_mode: "HTML" }).pipe(
              Effect.catch((failure) => (unparsable(failure) ? send({ text: plain }) : Effect.fail(failure))),
            )
      ).pipe(
        Effect.catch((failure) =>
          Effect.sync(() => {
            logger.warn("An agent answer could not be sent to Telegram.", { error: failure.cause });
            return null;
          }),
        ),
      );
      if (result?.messageId) ids.push(result.messageId);
    }
    return ids;
  });

  readonly #deleteAll = Effect.fn("TelegramChannelSync.deleteAll")(function* (
    this: TelegramChannelSync,
    telegram: TelegramGateway,
    botId: string,
    chatId: string,
    ids: readonly number[],
  ) {
    for (const id of ids)
      yield* call(telegram, botId, "deleteMessage", { chat_id: Number(chatId), message_id: id }).pipe(
        Effect.catch(() => Effect.void),
      );
  });

  #map(channelId: string): ChannelMap {
    let map = this.#maps.get(channelId);
    if (!map) {
      map = { inbound: new Map(), outbound: new Map() };
      this.#maps.set(channelId, map);
    }
    return map;
  }

  #load(): void {
    const path = this.#options.path;
    if (!path) return;
    try {
      const file = decodeSyncFile(JSON.parse(readFileSync(path, "utf8")));
      for (const [channelId, entry] of Object.entries(file.channels))
        this.#maps.set(channelId, {
          inbound: new Map(Object.entries(entry.inbound).map(([id, messageId]) => [Number(id), messageId])),
          outbound: new Map(Object.entries(entry.outbound)),
        });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
        logger.warn("The Telegram channel sync state could not be read.");
    }
  }

  readonly #save = Effect.fn("TelegramChannelSync.save")(function* (this: TelegramChannelSync) {
    const path = this.#options.path;
    if (!path) return;
    const channels = Object.fromEntries(
      [...this.#maps].map(([channelId, map]) => [
        channelId,
        {
          inbound: Object.fromEntries([...map.inbound].map(([id, messageId]) => [String(id), messageId])),
          outbound: Object.fromEntries(map.outbound),
        },
      ]),
    );
    yield* this.#writes.withPermit(
      Effect.suspend(() => writeJsonFileAtomically(path, { version: 1, channels }, { createDirectory: true })).pipe(
        Effect.catch(() => Effect.sync(() => logger.warn("The Telegram channel sync state could not be saved."))),
      ),
    );
  });
}

function call<M extends TelegramCallMethod>(
  telegram: TelegramGateway,
  botId: string,
  method: M,
  params: TelegramCallParams[M],
  retries = RATE_LIMIT_RETRIES,
  attempt = 0,
): Effect.Effect<TelegramCallResult, MessagingAdapterError> {
  return telegram.call(botId, method, params).pipe(
    Effect.catch((failure) => {
      const error = failure.cause;
      if (!(error instanceof TelegramCallError) || error.errorCode !== 429 || attempt >= retries)
        return Effect.fail(failure);
      const waitS = Math.min(Math.max(error.retryAfter ?? retryAfter(error.message), 1), RATE_LIMIT_WAIT_LIMIT_S);
      return Effect.sleep(waitS * 1_000).pipe(
        Effect.andThen(call(telegram, botId, method, params, retries, attempt + 1)),
      );
    }),
  );
}

function retryAfter(description: string): number {
  return Number(/retry after (\d+)/iu.exec(description)?.[1] ?? 1);
}

function unparsable(failure: MessagingAdapterError): boolean {
  const error = failure.cause;
  return error instanceof TelegramCallError && error.errorCode === 400 && /parse entities/iu.test(error.message);
}

function outboundText(message: ChannelMessage, taskStates: ReadonlyMap<string, ChannelTask["state"]>): string | null {
  if (message.author.kind !== "agent" || message.superseded) return null;
  const body = message.message;
  if (body.status !== "completed" || body.author !== "assistant") return null;
  if (body.itemType && body.itemType !== "agentMessage" && body.itemType !== "final_answer") return null;
  const state = message.taskId ? taskStates.get(message.taskId) : undefined;
  if (state === "queued" || state === "running") return null;
  const text = body.text.trim();
  return text ? text : null;
}

function textHash(text: string): string {
  return createHash("sha256").update(text).digest("base64url").slice(0, 22);
}

function trim<K, V>(map: Map<K, V>, limit: number): boolean {
  if (map.size <= limit) return false;
  for (const key of [...map.keys()].slice(0, map.size - limit)) map.delete(key);
  return true;
}

function withFiles(text: string, files: readonly string[]): string {
  const names = files.map((name) => `📎 ${name}`).join("\n");
  return [text.trim(), names].filter(Boolean).join("\n");
}

function deletedMessageIds(update: DynamicRecord, chatId: string): number[] | null {
  const deleted = update[TELEGRAM_DELETED_MESSAGES_FIELD];
  if (!isDynamicRecord(deleted) || !isDynamicRecord(deleted.chat) || String(deleted.chat.id) !== chatId) return null;
  return Array.isArray(deleted.message_ids) ? deleted.message_ids.filter(isNumber) : null;
}

function inboundMessage(
  update: DynamicRecord,
  chatId: string,
  botId: string,
  botUsername: string,
): InboundMessage | null {
  const edited = isDynamicRecord(update.edited_message);
  const message = edited ? update.edited_message : update.message;
  if (!isDynamicRecord(message) || !isDynamicRecord(message.chat) || String(message.chat.id) !== chatId) return null;
  if (!isNumber(message.message_id) || !isNumber(message.date)) return null;
  const from = isDynamicRecord(message.from) ? message.from : null;
  if (from && String(from.id) === botId) return null;
  const topicId =
    message.is_topic_message === true && isNumber(message.message_thread_id)
      ? message.message_thread_id
      : GENERAL_TOPIC_ID;
  const text = isString(message.text) ? message.text : isString(message.caption) ? message.caption : "";
  const files = fileNames(message);
  if (!text.trim() && !files.length) return null;
  const reply = isDynamicRecord(message.reply_to_message) ? message.reply_to_message : null;
  const replyId =
    reply && isNumber(reply.message_id) && reply.message_id !== topicId && reply.forum_topic_created === undefined
      ? reply.message_id
      : null;
  const senderChat = isDynamicRecord(message.sender_chat) ? message.sender_chat : null;
  const repliesToBot = reply !== null && isDynamicRecord(reply.from) && String(reply.from.id) === botId;
  return {
    messageId: message.message_id,
    topicId,
    authorId: from ? String(from.id) : senderChat ? String(senderChat.id) : "unknown",
    authorName: from ? personName(from) : senderChat && isString(senderChat.title) ? senderChat.title : "",
    text: withFiles(text, files),
    replyToMessageId: replyId,
    date: isNumber(message.edit_date) ? message.edit_date : message.date,
    edited,
    addressesBot: repliesToBot || mentionsBot(text, botUsername),
    topicTitle:
      reply && isDynamicRecord(reply.forum_topic_created) && isString(reply.forum_topic_created.name)
        ? reply.forum_topic_created.name
        : null,
  };
}

function topicEvent(update: DynamicRecord, chatId: string): TopicEvent | null {
  const message = update.message;
  if (!isDynamicRecord(message) || !isDynamicRecord(message.chat) || String(message.chat.id) !== chatId) return null;
  const topicId = isNumber(message.message_thread_id) ? message.message_thread_id : message.message_id;
  if (!isNumber(topicId)) return null;
  const created = message.forum_topic_created;
  if (isDynamicRecord(created) && isString(created.name)) return { topicId, title: created.name, created: true };
  const edited = message.forum_topic_edited;
  if (isDynamicRecord(edited) && isString(edited.name)) return { topicId, title: edited.name, created: false };
  return null;
}

function topicName(title: string, topicId: number): string {
  const name = title.trim().slice(0, TOPIC_NAME_LIMIT).trim();
  if (name) return name;
  return topicId === GENERAL_TOPIC_ID ? GENERAL_TOPIC_NAME : `#${topicId}`;
}

function mentionsBot(text: string, botUsername: string): boolean {
  if (!/^[A-Za-z0-9_]+$/u.test(botUsername)) return false;
  return new RegExp(`@${botUsername}(?![A-Za-z0-9_])`, "iu").test(text);
}

function fileNames(message: DynamicRecord): string[] {
  const names: string[] = [];
  const named = (value: unknown, fallback: string) => {
    if (!isDynamicRecord(value)) return;
    names.push(isString(value.file_name) && value.file_name ? value.file_name : fallback);
  };
  if (Array.isArray(message.photo) && message.photo.length) names.push("photo.jpg");
  named(message.document, "document");
  named(message.video, "video.mp4");
  named(message.audio, "audio.mp3");
  named(message.voice, "voice.ogg");
  named(message.animation, "animation.mp4");
  named(message.video_note, "video-note.mp4");
  if (isDynamicRecord(message.sticker)) names.push(isString(message.sticker.emoji) ? message.sticker.emoji : "sticker");
  return names;
}

function personName(value: DynamicRecord): string {
  const name = [value.first_name, value.last_name].filter(isString).join(" ").trim();
  if (name) return name;
  return isString(value.username) ? value.username : "";
}
