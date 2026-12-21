import type { CacheDatabase } from "./cache/store";

/** Pipeline stages of a rental contact, in order. */
export const PROSPECT_STAGES = [
  "neu", "in_kontakt", "besichtigung_geplant", "besichtigt", "unterlagen_angefragt", "unterlagen_erhalten",
  "zusage", "vertrag", "absage_von_mir", "absage_vom_kontakt", "archiviert",
] as const;
export type ProspectStage = typeof PROSPECT_STAGES[number];
export const PROSPECT_ROLES = ["interessent", "vermieter", "unknown"] as const;
export type ProspectRole = typeof PROSPECT_ROLES[number];
export type ProspectActor = "system" | "ai" | "owner";

export const PROSPECT_FIELDS = ["email", "phone", "move_in", "household", "occupation_income", "documents", "viewing_at", "rating", "role", "name"] as const;
export type ProspectField = typeof PROSPECT_FIELDS[number];

export interface ProspectRow {
  id: number;
  platform: string;
  conversation_id: string;
  name: string;
  listing_ref: string | null;
  listing_title: string;
  listing_url: string | null;
  role: ProspectRole;
  stage: ProspectStage;
  rating: number | null;
  email: string | null;
  phone: string | null;
  move_in: string | null;
  household: string | null;
  occupation_income: string | null;
  documents: string | null;
  viewing_at: string | null;
  notes: string;
  first_message_at: string | null;
  last_message_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  unread: number;
  created_at: number;
  updated_at: number;
  stage_changed_at: number;
}

export interface ProspectQuery {
  stage?: ProspectStage[];
  role?: ProspectRole;
  platform?: string;
  listing_ref?: string;
  query?: string;
  limit?: number;
}

export interface ProspectUpdate {
  stage?: ProspectStage;
  fields?: Partial<Record<ProspectField, string | number | null>>;
  note?: string;
  reason?: string;
  actor?: ProspectActor;
}

const MAX_NOTES = 20_000;
const clip = (value: unknown, limit = 500): string | null =>
  value === null || value === undefined ? null : String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, limit);

export class ProspectStore {
  constructor(private readonly db: CacheDatabase, private readonly now: () => number = Date.now) {}

  /**
   * Creates a prospect for every cached conversation that has none, and refreshes the denormalised
   * conversation facts (name, listing, message times) of existing ones. Stage and owner-entered
   * fields are never overwritten here, except that a "neu" contact the owner has answered moves to "in_kontakt".
   */
  async refreshFromConversations(): Promise<{ created: number; advanced: number }> {
    const now = this.now();
    const facts = `
      SELECT c.platform, c.remote_id, c.counterpart, c.listing_ref, c.title, c.listing_url, c.last_message_at, c.unread,
        (SELECT MIN(sent_at) FROM messages m WHERE m.platform=c.platform AND m.conversation_id=c.remote_id) AS first_at,
        (SELECT MAX(sent_at) FROM messages m WHERE m.platform=c.platform AND m.conversation_id=c.remote_id AND m.sender='them') AS in_at,
        (SELECT MAX(sent_at) FROM messages m WHERE m.platform=c.platform AND m.conversation_id=c.remote_id AND m.sender='me') AS out_at,
        (SELECT sender FROM messages m WHERE m.platform=c.platform AND m.conversation_id=c.remote_id ORDER BY COALESCE(sent_at,'') ASC, rowid ASC LIMIT 1) AS first_sender,
        (json_extract(c.raw_json,'$.own_listing') = 1
          OR EXISTS (SELECT 1 FROM own_listings o WHERE o.platform=c.platform AND o.listing_ref=c.listing_ref)) AS own
      FROM conversations c`;
    const before = await this.db.prepare("SELECT COUNT(*) AS n FROM prospects").first() as { n: number } | null;
    await this.db.prepare(`INSERT INTO prospects(platform,conversation_id,name,listing_ref,listing_title,listing_url,role,first_message_at,last_message_at,
        last_inbound_at,last_outbound_at,unread,created_at,updated_at,stage_changed_at)
      SELECT platform, remote_id, counterpart, listing_ref, title, listing_url,
        CASE WHEN own THEN 'interessent' WHEN first_sender='them' THEN 'interessent' WHEN first_sender='me' THEN 'vermieter' ELSE 'unknown' END,
        first_at, last_message_at, in_at, out_at, unread, ?, ?, ?
      FROM (${facts}) f WHERE true
      ON CONFLICT(platform,conversation_id) DO UPDATE SET
        name=CASE WHEN excluded.name<>'' THEN excluded.name ELSE prospects.name END,
        listing_ref=COALESCE(excluded.listing_ref,prospects.listing_ref),
        listing_title=CASE WHEN excluded.listing_title<>'' THEN excluded.listing_title ELSE prospects.listing_title END,
        listing_url=COALESCE(excluded.listing_url,prospects.listing_url),
        role=CASE WHEN prospects.role='unknown' THEN excluded.role ELSE prospects.role END,
        first_message_at=COALESCE(excluded.first_message_at,prospects.first_message_at),
        last_message_at=COALESCE(excluded.last_message_at,prospects.last_message_at),
        last_inbound_at=COALESCE(excluded.last_inbound_at,prospects.last_inbound_at),
        last_outbound_at=COALESCE(excluded.last_outbound_at,prospects.last_outbound_at),
        unread=excluded.unread`)
      .bind(now, now, now).run();
    // About one of the owner's own listings means: a prospective tenant, whatever the first message suggested
    // (WG-Gesucht shows relative dates, so message order is unreliable). A role set by the owner or the AI stays.
    await this.db.prepare(`UPDATE prospects SET role='interessent', updated_at=? WHERE role<>'interessent'
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.platform=prospects.platform AND c.remote_id=prospects.conversation_id
        AND (json_extract(c.raw_json,'$.own_listing') = 1
          OR EXISTS (SELECT 1 FROM own_listings o WHERE o.platform=c.platform AND o.listing_ref=c.listing_ref)))
      AND NOT EXISTS (SELECT 1 FROM prospect_events e WHERE e.prospect_id=prospects.id AND e.kind='update' AND e.actor<>'system' AND e.detail LIKE 'Geändert:%role%')`)
      .bind(now).run();
    const after = await this.db.prepare("SELECT COUNT(*) AS n FROM prospects").first() as { n: number } | null;
    await this.db.prepare(`INSERT INTO prospect_events(prospect_id,at,kind,to_stage,detail,actor)
      SELECT id, ?, 'created', stage, 'Automatisch aus dem Postfach angelegt', 'system' FROM prospects p
      WHERE NOT EXISTS (SELECT 1 FROM prospect_events e WHERE e.prospect_id=p.id)`).bind(now).run();
    const answered = await this.db.prepare(`SELECT id FROM prospects WHERE stage='neu' AND last_outbound_at IS NOT NULL
      AND (last_inbound_at IS NULL OR last_outbound_at >= last_inbound_at OR role='vermieter')`).all() as { results?: { id: number }[] };
    for (const { id } of answered.results ?? []) {
      await this.update(id, { stage: "in_kontakt", reason: "Nachricht gesendet", actor: "system" });
    }
    return { created: Math.max(0, (after?.n ?? 0) - (before?.n ?? 0)), advanced: answered.results?.length ?? 0 };
  }

  /** Remembers the owner's own listings, so conversations about them count as prospective tenants. */
  async rememberOwnListings(platform: string, ads: { ad_id?: unknown; title?: unknown }[]): Promise<void> {
    for (const ad of ads) {
      const ref = typeof ad.ad_id === "string" || typeof ad.ad_id === "number" ? String(ad.ad_id) : "";
      if (!/^\d{5,14}$/.test(ref)) continue;
      await this.db.prepare(`INSERT INTO own_listings(platform,listing_ref,title,seen_at) VALUES(?,?,?,?)
        ON CONFLICT(platform,listing_ref) DO UPDATE SET title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE own_listings.title END, seen_at=excluded.seen_at`)
        .bind(platform, ref, typeof ad.title === "string" ? ad.title.slice(0, 300) : "", this.now()).run();
    }
  }

  async list(query: ProspectQuery = {}): Promise<{ prospects: ProspectRow[]; counts: Record<string, number>; total: number }> {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (query.stage?.length) { where.push(`stage IN (${query.stage.map(() => "?").join(",")})`); binds.push(...query.stage); }
    if (query.role) { where.push("role=?"); binds.push(query.role); }
    if (query.platform) { where.push("platform=?"); binds.push(query.platform); }
    if (query.listing_ref) { where.push("listing_ref=?"); binds.push(query.listing_ref); }
    if (query.query) {
      where.push("(name LIKE ? ESCAPE '\\' OR listing_title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\')");
      const like = `%${query.query.replace(/[\\%_]/g, "\\$&")}%`;
      binds.push(like, like, like);
    }
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await this.db.prepare(`SELECT * FROM prospects ${clause} ORDER BY COALESCE(last_message_at,'') DESC, id DESC LIMIT ?`)
      .bind(...binds, Math.min(Math.max(query.limit ?? 50, 1), 500)).all() as { results?: ProspectRow[] };
    const counted = await this.db.prepare(`SELECT stage, COUNT(*) AS n FROM prospects ${clause} GROUP BY stage`)
      .bind(...binds).all() as { results?: { stage: string; n: number }[] };
    const counts = Object.fromEntries((counted.results ?? []).map((row) => [row.stage, row.n]));
    return { prospects: rows.results ?? [], counts, total: Object.values(counts).reduce((a, b) => a + b, 0) };
  }

  async get(id: number): Promise<ProspectRow | null> {
    return await this.db.prepare("SELECT * FROM prospects WHERE id=?").bind(id).first() as ProspectRow | null;
  }

  async find(platform: string, conversationId: string): Promise<ProspectRow | null> {
    return await this.db.prepare("SELECT * FROM prospects WHERE platform=? AND conversation_id=?").bind(platform, conversationId).first() as ProspectRow | null;
  }

  async events(id: number, limit = 100): Promise<Record<string, unknown>[]> {
    const rows = await this.db.prepare("SELECT at,kind,from_stage,to_stage,detail,actor FROM prospect_events WHERE prospect_id=? ORDER BY at DESC, id DESC LIMIT ?")
      .bind(id, limit).all() as { results?: { at: number }[] };
    return (rows.results ?? []).map((row) => ({ ...row, at: new Date(row.at).toISOString() }));
  }

  async update(id: number, change: ProspectUpdate): Promise<ProspectRow> {
    const current = await this.get(id);
    if (!current) throw new Error(`No prospect with id ${id}.`);
    const now = this.now();
    const actor = change.actor ?? "ai";
    const sets: string[] = [];
    const binds: unknown[] = [];
    const changed: string[] = [];
    for (const [key, raw] of Object.entries(change.fields ?? {})) {
      if (!(PROSPECT_FIELDS as readonly string[]).includes(key) || raw === undefined) continue;
      let value: unknown = raw === "" ? null : raw;
      if (key === "rating" && value !== null) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error("rating must be 1 to 5.");
        value = n;
      } else if (key === "role") {
        if (!(PROSPECT_ROLES as readonly string[]).includes(String(value))) throw new Error(`role must be one of ${PROSPECT_ROLES.join(", ")}.`);
      } else if (key === "name") {
        value = clip(value, 200) ?? "";
      } else {
        value = clip(value, 1000);
      }
      if ((current as unknown as Record<string, unknown>)[key] === value) continue;
      sets.push(`${key}=?`);
      binds.push(value);
      changed.push(key);
    }
    if (change.note?.trim()) {
      const stamp = new Date(now).toISOString().slice(0, 16).replace("T", " ");
      const notes = `${current.notes ? `${current.notes}\n` : ""}[${stamp}] ${change.note.trim()}`.slice(-MAX_NOTES);
      sets.push("notes=?");
      binds.push(notes);
    }
    const stageChanged = change.stage !== undefined && change.stage !== current.stage;
    if (change.stage !== undefined && !(PROSPECT_STAGES as readonly string[]).includes(change.stage)) {
      throw new Error(`stage must be one of ${PROSPECT_STAGES.join(", ")}.`);
    }
    if (stageChanged) { sets.push("stage=?", "stage_changed_at=?"); binds.push(change.stage, now); }
    if (!sets.length) return current;
    sets.push("updated_at=?");
    binds.push(now);
    await this.db.prepare(`UPDATE prospects SET ${sets.join(",")} WHERE id=?`).bind(...binds, id).run();
    const reason = clip(change.reason, 500) ?? "";
    if (stageChanged) {
      await this.db.prepare("INSERT INTO prospect_events(prospect_id,at,kind,from_stage,to_stage,detail,actor) VALUES(?,?,?,?,?,?,?)")
        .bind(id, now, "stage", current.stage, change.stage, reason, actor).run();
    }
    if (changed.length) {
      await this.db.prepare("INSERT INTO prospect_events(prospect_id,at,kind,detail,actor) VALUES(?,?,?,?,?)")
        .bind(id, now, "update", `Geändert: ${changed.join(", ")}${reason && !stageChanged ? ` – ${reason}` : ""}`, actor).run();
    }
    if (change.note?.trim()) {
      await this.db.prepare("INSERT INTO prospect_events(prospect_id,at,kind,detail,actor) VALUES(?,?,?,?,?)")
        .bind(id, now, "note", clip(change.note.trim(), 500) ?? "", actor).run();
    }
    return (await this.get(id))!;
  }
}
