import type { ConversationDetail, ConversationHead, Message } from "../accountSites";

export type Platform = "kleinanzeigen" | "wggesucht" | "immoscout";

export interface MappedAttachment {
  messageId: string;
  remoteRef: string;
  filename: string;
  mime: string;
  size: number | null;
  sourceUrl: string;
}

export interface MappedMessage {
  id: string;
  sender: "me" | "them";
  sentAt: string | null;
  text: string;
}

export interface MappedConversation {
  platform: Platform;
  id: string;
  title: string;
  listingRef: string | null;
  listingUrl: string | null;
  counterpart: string;
  lastMessageAt: string | null;
  snippet: string;
  unread: boolean;
  url: string | null;
  messages?: MappedMessage[];
  attachments?: MappedAttachment[];
}

const clean = (value: unknown, limit = 20_000): string =>
  typeof value === "string" ? value.trim().slice(0, limit) : "";

const safeUrl = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
};

export function mapHead(head: ConversationHead): MappedConversation {
  return {
    platform: head.site,
    id: clean(head.id, 120),
    title: clean(head.title, 500),
    listingRef: head.ad_id,
    listingUrl: safeUrl(head.ad_url),
    counterpart: clean(head.counterpart, 300),
    lastMessageAt: head.last_message_at,
    snippet: clean(head.last_message, 1000),
    unread: head.unread === true || (head.unread_count ?? 0) > 0,
    url: null,
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function strings(item: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    if (typeof item[key] === "string" && (item[key] as string).trim()) {
      return (item[key] as string).trim();
    }
  }
  return null;
}

function attachmentsIn(value: unknown, messageId: string, out: MappedAttachment[], depth = 0): void {
  if (depth > 4) return;
  if (Array.isArray(value)) {
    for (const child of value.slice(0, 30)) {
      attachmentsIn(child, messageId, out, depth + 1);
    }
    return;
  }
  const item = object(value);
  if (!item) return;

  for (const key of ["attachments", "files", "documents", "uploads"]) {
    const list = item[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list.slice(0, 30)) {
      const file = object(entry);
      if (!file) continue;
      const sourceUrl = safeUrl(strings(file, ["url", "downloadUrl", "download_url", "href", "src"]));
      if (!sourceUrl) continue;
      out.push({
        messageId,
        remoteRef: strings(file, ["id", "attachmentId", "attachment_id", "url", "href"]) ?? sourceUrl,
        filename: clean(strings(file, ["filename", "fileName", "name", "title"]) ?? "attachment", 200),
        mime: clean(strings(file, ["mime", "mimeType", "contentType", "content_type"]) ?? "application/octet-stream", 150),
        size: typeof file.size === "number" && Number.isFinite(file.size) ? file.size : null,
        sourceUrl,
      });
    }
  }

  for (const [key, child] of Object.entries(item)) {
    if (!["messages", "message", "data", "conversation", "items"].includes(key)) continue;
    if (key === "messages" && Array.isArray(child)) {
      for (const message of child.slice(0, 100)) {
        const messageObject = object(message);
        const id = messageObject ? strings(messageObject, ["id", "messageId", "message_id"]) ?? messageId : messageId;
        attachmentsIn(message, id, out, depth + 1);
      }
    } else {
      attachmentsIn(child, messageId, out, depth + 1);
    }
  }
}

export function mapDetail(detail: ConversationDetail): MappedConversation {
  const messages: MappedMessage[] = detail.messages.map((message: Message, index) => ({
    id: clean(message.id, 120) || `message-${index + 1}`,
    sender: message.from_me === true ? "me" : "them",
    sentAt: message.sent_at,
    text: clean(message.text),
  }));
  const attachments: MappedAttachment[] = [];

  // Parsers may expose generic attachment fields as the platform captures become available.
  attachmentsIn(detail, "", attachments);
  const last = detail.messages.at(-1);
  return {
    platform: detail.site,
    id: clean(detail.id, 120),
    title: clean(detail.title, 500),
    listingRef: detail.ad_id,
    listingUrl: safeUrl(detail.ad_url),
    counterpart: clean(detail.counterpart, 300),
    lastMessageAt: last?.sent_at ?? null,
    snippet: clean(last?.text ?? "", 1000),
    unread: false,
    url: null,
    messages,
    attachments,
  };
}
