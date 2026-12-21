# Telegram group folder

## Intent

The team wants to follow every topic of the forum supergroup in OpenBot, not only one topic. This
is also the "silent listener" of the AI juniors plan: agents read all work chats, and they post in
Telegram only where an admin turns posts on.

## Decisions (developer, 2026-12-21)

- Bot only (variant B). No user account. MTProto runs with the bot token in the existing sidecar.
- A sidebar folder holds one channel for each topic.
- First load reads only recent messages of the group. A topic with no recent message gets its
  channel when a new message arrives in it.
- New topic: new channel in the folder. Renamed topic: renamed channel. Deleted topic: the channel
  is archived, not deleted.
- "Load last 100" stays on each channel. The folder also loads the last 100 in all its channels.
- Agent posts to Telegram are off in each new channel. An admin turns them on for each channel.
- An agent decides itself not to post: a channel routine run that ends with `routine_no_update`
  makes a commentary item, and commentary items do not go to Telegram. This exists already.

## Approaches

1. Folder from a linked channel (chosen). The admin links one channel to a topic, as today, then
   turns on "Sync the whole group". That channel is the template: new channels copy its members,
   lead, instructions, reply mode and folder. It reuses the channel command routes, the Team API
   gate and the ChannelEditor, so the desktop and the web client get it at once.
2. A new folder entity with its own dialog and agent picker. More UI and a new Team API route for
   the same result.
3. A user account for MTProto. Rejected by the developer.

## Design

- `ChannelTelegramSync.folder?: true` marks the channels of a group folder.
- Commands: `set-telegram-folder { channelId, enabled }` and
  `import-telegram-folder-history { channelId }`. Capability `channel-telegram-folder-v1`.
- On: the channel gets `folder: true`. If the channel is not in a sidebar folder, the host makes
  one with the group title and moves the channel into it. Then the host asks Signal for the recent
  topics (`getForumTopics` without ids), makes a channel for each topic that has none, and imports
  the last 100 messages into each new channel, one channel at a time.
- Off: all channels of that group lose `folder`. Each keeps its own topic sync.
- Template: the oldest channel of the group that has `folder` and is not archived. Its sidebar
  folder receives new channels.
- Webhook: a message in a topic with no channel makes the channel first. The title comes from
  `forum_topic_created`, from the `reply_to_message` that holds it, or from the sidecar.
  `forum_topic_edited` with a name renames the channel.
- Deleted topic: a delete update that holds the topic id archives its channel. Each hour the host
  also asks the sidecar which topic creation messages still exist, and archives the rest.
- Sidecar `POST /topics`: with `topic_ids`, it reads those messages and returns the topics that
  exist, with titles. Without ids, it scans the last 5,000 message ids and returns the topics it
  saw. General (id 1) is always present.

## Left to the builder

- Fallback channel name when no title is known.
- The scan size and the check interval.
