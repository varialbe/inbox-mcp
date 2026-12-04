import type { ConversationDetail, ConversationHead } from "../accountSites";
import { mapDetail, mapHead, type MappedConversation, type Platform } from "./map";

export interface CacheDatabase {
  prepare(sql: string): any;
}

export interface CachedConversation extends MappedConversation {
  fetchedAt: number;
  threadFetchedAt: number | null;
  threadLastMessageAt: string | null;
}

export class CacheStore {
  constructor(private readonly db: CacheDatabase, private readonly now: () => number = Date.now) {}

  async upsertList(platform: Platform, heads: ConversationHead[]): Promise<void> {
    for (const head of heads) {
      const item = mapHead(head);
      if (item.platform !== platform || !item.id) continue;
      await this.db.prepare(`INSERT INTO conversations(platform,remote_id,title,listing_ref,listing_url,counterpart,last_message_at,last_snippet,unread,url,fetched_at,raw_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(platform,remote_id) DO UPDATE SET title=excluded.title,listing_ref=excluded.listing_ref,
        listing_url=excluded.listing_url,counterpart=excluded.counterpart,last_message_at=excluded.last_message_at,last_snippet=excluded.last_snippet,
        unread=excluded.unread,url=excluded.url,fetched_at=excluded.fetched_at,raw_json=excluded.raw_json`)
        .bind(
          platform,
          item.id,
          item.title,
          item.listingRef,
          item.listingUrl,
          item.counterpart,
          item.lastMessageAt,
          item.snippet,
          item.unread ? 1 : 0,
          item.url,
          this.now(),
          JSON.stringify(head),
        )
        .run();
    }
  }

  async upsertDetail(detail: ConversationDetail): Promise<void> {
    const item = mapDetail(detail);
    const fetchedAt = this.now();
    await this.db.prepare(`INSERT INTO conversations(platform,remote_id,title,listing_ref,listing_url,counterpart,last_message_at,last_snippet,unread,url,fetched_at,thread_fetched_at,raw_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(platform,remote_id) DO UPDATE SET title=excluded.title,listing_ref=excluded.listing_ref,listing_url=excluded.listing_url,
      counterpart=excluded.counterpart,last_message_at=COALESCE(excluded.last_message_at,conversations.last_message_at),last_snippet=excluded.last_snippet,
      url=excluded.url,fetched_at=excluded.fetched_at,thread_fetched_at=excluded.thread_fetched_at,thread_last_message_at=excluded.last_message_at,raw_json=excluded.raw_json`)
      .bind(
        item.platform,
        item.id,
        item.title,
        item.listingRef,
        item.listingUrl,
        item.counterpart,
        item.lastMessageAt,
        item.snippet,
        0,
        item.url,
        fetchedAt,
        fetchedAt,
        JSON.stringify(detail),
      )
      .run();

    for (const message of item.messages ?? []) {
      await this.db.prepare(`INSERT INTO messages(platform,conversation_id,remote_id,sender,sent_at,text) VALUES(?,?,?,?,?,?)
        ON CONFLICT(platform,conversation_id,remote_id) DO UPDATE SET sender=excluded.sender,sent_at=excluded.sent_at,text=excluded.text`)
        .bind(item.platform, item.id, message.id, message.sender, message.sentAt, message.text)
        .run();
    }
    for (const attachment of item.attachments ?? []) {
      await this.db.prepare(`INSERT INTO attachments(platform,conversation_id,message_id,remote_ref,filename,mime,size,source_url) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(platform,conversation_id,message_id,remote_ref) DO UPDATE SET filename=excluded.filename,mime=excluded.mime,size=excluded.size,source_url=excluded.source_url`)
        .bind(
          item.platform,
          item.id,
          attachment.messageId,
          attachment.remoteRef,
          attachment.filename,
          attachment.mime,
          attachment.size,
          attachment.sourceUrl,
        )
        .run();
    }
  }

  async list(options: {
    platform?: Platform;
    unreadOnly?: boolean;
    since?: string;
    limit?: number;
  } = {}): Promise<{ conversations: CachedConversation[]; staleSeconds: Record<string, number | null> }> {
    const limit = Math.max(1, Math.min(50, options.limit ?? 25));
    const where: string[] = [];
    const args: unknown[] = [];
    if (options.platform) {
      where.push("platform=?");
      args.push(options.platform);
    }
    if (options.unreadOnly) where.push("unread=1");
    if (options.since) {
      where.push("(last_message_at IS NULL OR last_message_at>=?)");
      args.push(options.since);
    }
    const rows = await this.db.prepare(`SELECT * FROM conversations ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY COALESCE(last_message_at,'') DESC LIMIT ?`)
      .bind(...args, limit)
      .all();
    const freshness = await this.db.prepare("SELECT platform,MAX(fetched_at) AS fetched_at FROM conversations GROUP BY platform")
      .all();
    const staleSeconds: Record<string, number | null> = {
      kleinanzeigen: null,
      wggesucht: null,
      immoscout: null,
    };
    for (const row of freshness.results ?? []) {
      staleSeconds[row.platform] = Math.max(0, Math.floor((this.now() - row.fetched_at) / 1000));
    }
    return {
      conversations: (rows.results ?? []).map((row: any) => ({
        platform: row.platform,
        id: row.remote_id,
        title: row.title,
        listingRef: row.listing_ref,
        listingUrl: row.listing_url,
        counterpart: row.counterpart,
        lastMessageAt: row.last_message_at,
        snippet: row.last_snippet,
        unread: Boolean(row.unread),
        url: row.url,
        fetchedAt: row.fetched_at,
        threadFetchedAt: row.thread_fetched_at,
        threadLastMessageAt: row.thread_last_message_at,
      })),
      staleSeconds,
    };
  }

  async get(platform: Platform, id: string): Promise<{ conversation: CachedConversation | null; messages: unknown[] }> {
    const row = await this.db.prepare("SELECT * FROM conversations WHERE platform=? AND remote_id=?")
      .bind(platform, id)
      .first();
    if (!row) return { conversation: null, messages: [] };
    const messages = await this.db.prepare("SELECT remote_id AS id,sender,sent_at AS sentAt,text FROM messages WHERE platform=? AND conversation_id=? ORDER BY COALESCE(sent_at,'')")
      .bind(platform, id)
      .all();
    const conversation = row as any;
    return {
      conversation: {
        platform: conversation.platform,
        id: conversation.remote_id,
        title: conversation.title,
        listingRef: conversation.listing_ref,
        listingUrl: conversation.listing_url,
        counterpart: conversation.counterpart,
        lastMessageAt: conversation.last_message_at,
        snippet: conversation.last_snippet,
        unread: Boolean(conversation.unread),
        url: conversation.url,
        fetchedAt: conversation.fetched_at,
        threadFetchedAt: conversation.thread_fetched_at,
        threadLastMessageAt: conversation.thread_last_message_at,
      },
      messages: messages.results ?? [],
    };
  }

  async search(query: string, platform?: Platform, limit = 25): Promise<unknown[]> {
    const terms = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
    if (!terms.length) return [];
    const expression = terms.slice(0, 12).map((term) => `"${term.replace(/"/g, '""')}"*`).join(" AND ");
    const filter = platform ? "AND f.platform=?" : "";
    const binds = platform
      ? [expression, platform, Math.max(1, Math.min(50, limit))]
      : [expression, Math.max(1, Math.min(50, limit))];
    const rows = await this.db.prepare(`SELECT f.platform,f.conversation_id AS conversationId,f.remote_id AS messageId,m.sent_at AS sentAt,
      snippet(messages_fts,0,'[',']','…',12) AS snippet,c.title,c.counterpart FROM messages_fts f JOIN messages m ON m.rowid=f.rowid
      JOIN conversations c ON c.platform=f.platform AND c.remote_id=f.conversation_id WHERE messages_fts MATCH ? ${filter}
      ORDER BY COALESCE(m.sent_at,'') DESC LIMIT ?`)
      .bind(...binds)
      .all();
    return rows.results ?? [];
  }

  async attachments(platform?: Platform, conversationId?: string): Promise<unknown[]> {
    const where: string[] = [];
    const args: unknown[] = [];
    if (platform) {
      where.push("platform=?");
      args.push(platform);
    }
    if (conversationId) {
      where.push("conversation_id=?");
      args.push(conversationId);
    }
    const rows = await this.db.prepare(`SELECT id,platform,conversation_id AS conversationId,message_id AS messageId,filename,mime,size FROM attachments ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 100`)
      .bind(...args)
      .all();
    return rows.results ?? [];
  }

  async attachment(id: number): Promise<any | null> {
    return this.db.prepare("SELECT * FROM attachments WHERE id=?").bind(id).first();
  }
}
