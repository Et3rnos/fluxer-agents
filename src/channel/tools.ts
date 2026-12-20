// Tool definitions exposed to each agent (as mcp__fluxer__<name>).
// `channel` arguments accept a channel id, a name ("design") or "#design";
// when omitted they mean the agent's own channel.

const channel = {
  type: "string",
  description: 'Channel id, name ("design") or "#design". Defaults to your own channel.',
};

export const TOOLS = [
  {
    name: "send_message",
    description:
      "Send a message to a channel in this server, as yourself. This is the only way the user sees anything you say. Markdown is supported; keep it chat-sized (split long content or upload a file).",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Message content (markdown)." },
        channel,
        reply_to: { type: "string", description: "Optional message id to reply to." },
        files: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional absolute paths of files to attach (images, documents, archives...). They must be inside the project folder or your own temp folder (where your scratchpad is).",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "read_messages",
    description:
      "Read recent messages from a channel of this server (newest last). Use it to catch up on your own channel or to read what was discussed in another channel, e.g. decisions made in #brainstorming.",
    inputSchema: {
      type: "object",
      properties: {
        channel,
        limit: { type: "number", description: "How many messages (1-100, default 30)." },
        before: { type: "string", description: "Only messages older than this message id (for paging back)." },
        after: { type: "string", description: "Only messages newer than this message id." },
      },
    },
  },
  {
    name: "search_messages",
    description: "Full-text search over messages in this server, optionally limited to one channel.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        channel: { type: "string", description: "Optional channel id or name to limit the search to." },
        limit: { type: "number", description: "Max results (1-25, default 15)." },
      },
      required: ["query"],
    },
  },
  {
    name: "fetch_attachment",
    description:
      "Download an attachment from a chat message (its URL from read_messages or search_messages) and return the local file path, which you can then open with Read. Attachments in messages sent to you are already downloaded.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
  },
  {
    name: "list_channels",
    description: "List the channels of this server with their topics and which are agents.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "add_reaction",
    description: "React to a message with a unicode emoji (e.g. to acknowledge a request).",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string" },
        emoji: { type: "string", description: "A unicode emoji such as 👍" },
        channel,
      },
      required: ["message_id", "emoji"],
    },
  },
];
