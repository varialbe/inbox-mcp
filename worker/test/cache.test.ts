import { expect, test } from "vitest";
import { parseIs24Conversation, parseIs24Conversations } from "../src/accountSites";
import { mapDetail, mapHead } from "../src/cache/map";
import { CacheStore } from "../src/cache/store";
import { backoffDelay, CacheSync, nextSyncDelay, quietHours } from "../src/cache/sync";
import inbox from "./fixtures/immoscout_inbox.json";
import thread from "./fixtures/immoscout_thread.json";
import { fakeD1 } from "./helpers/d1";

test("maps ImmoScout fixture conversations and threads to the shared cache model", () => {
  const head=parseIs24Conversations(inbox).conversations[0];
  const detail=parseIs24Conversation(thread,"abc-123");
  expect(mapHead(head)).toMatchObject({platform:"immoscout",id:"abc-123",listingRef:"170000001",unread:true});
  expect(mapDetail(detail)).toMatchObject({platform:"immoscout",id:"abc-123",title:"Helle 2-Zimmer-Wohnung mit Balkon",messages:[{sender:"me"},{sender:"them"}]});
});

test("maps small Kleinanzeigen and WG-Gesucht heads without platform-specific fields", () => {
  expect(mapHead({site:"kleinanzeigen",id:"ka-1",ad_id:null,ad_url:null,title:"Zimmer",counterpart:"Alex",last_message:"Hallo",last_message_at:null,unread:null,unread_count:2})).toMatchObject({platform:"kleinanzeigen",unread:true});
  expect(mapHead({site:"wggesucht",id:"42",ad_id:null,ad_url:"https://www.wg-gesucht.de/123456.html",title:"WG",counterpart:"Sam",last_message:"Grüße",last_message_at:null,unread:false,unread_count:null})).toMatchObject({platform:"wggesucht",listingUrl:"https://www.wg-gesucht.de/123456.html",unread:false});
});

test("extracts generic thread attachment metadata from known fields",()=>{
  const mapped=mapDetail({site:"kleinanzeigen",id:"ka-2",ad_id:null,ad_url:null,title:"T",counterpart:"C",messages:[{id:"m-2",from_me:false,sender:"C",text:"Datei",sent_at:null,kind:"message",attachments:[{id:"f-1",url:"https://gateway.kleinanzeigen.de/messagebox/api/files/f-1",name:"plan.pdf",mimeType:"application/pdf",size:42}]}]});
  expect(mapped.attachments).toEqual([{messageId:"m-2",remoteRef:"f-1",filename:"plan.pdf",mime:"application/pdf",size:42,sourceUrl:"https://gateway.kleinanzeigen.de/messagebox/api/files/f-1"}]);
});

test("stores messages in FTS and safely searches punctuation and German umlauts", async () => {
  const {db,raw}=fakeD1(); const cache=new CacheStore(db);
  const detail=parseIs24Conversation({
    conversation:{conversationId:"a-1",participantName:"Jörg",read:true,referenceId:"123456"},
    referenceData:{title:"Schöne 2-Zimmer-Wohnung"},
    messages:[{id:"m-1",message:"Grüße aus Köln! Preis: 750 €; (Besichtigung?)",creationDateTime:"2026-12-01T10:00:00Z",userType:"REALTOR"}],
  },"a-1");
  await cache.upsertDetail(detail);
  expect(await cache.search("Grüße (Köln)! €;",undefined,10)).toHaveLength(1);
  for (const query of ['"', "*", "(", "NEAR", "-", ":", "Küche", '" OR * :']) {
    await expect(cache.search(query, undefined, 10)).resolves.toBeDefined();
  }
  expect(await cache.search("kein Treffer",undefined,10)).toEqual([]);
  expect((await cache.search("schöne wohnung",undefined,10))[0]).toMatchObject({conversationId:"a-1",counterpart:"Jörg"});
  raw.close();
});

test("sync planning keeps jitter, backoff and Berlin quiet hours bounded", () => {
  expect(nextSyncDelay(()=>0)).toBe(20*60_000);
  expect(nextSyncDelay(()=>0.999999)).toBeLessThanOrEqual(40*60_000);
  expect(nextSyncDelay(()=>0.999999)).toBeGreaterThanOrEqual(20*60_000);
  expect(backoffDelay(null)).toBe(15*60_000);
  expect(backoffDelay(15*60_000)).toBe(30*60_000);
  expect(backoffDelay(30*60_000)).toBe(60*60_000);
  expect(backoffDelay(3*60*60_000)).toBe(6*60*60_000);
  expect(backoffDelay(5*60*60_000)).toBe(6*60*60_000);
  expect(quietHours(Date.parse("2026-01-15T00:59:00+01:00"))).toBe(false);
  expect(quietHours(Date.parse("2026-01-15T01:00:00+01:00"))).toBe(true);
  expect(quietHours(Date.parse("2026-01-15T06:59:00+01:00"))).toBe(true);
  expect(quietHours(Date.parse("2026-01-15T07:00:00+01:00"))).toBe(false);
  expect(quietHours(Date.parse("2026-07-15T00:59:00+02:00"))).toBe(false);
  expect(quietHours(Date.parse("2026-07-15T01:00:00+02:00"))).toBe(true);
  expect(quietHours(Date.parse("2026-07-15T06:59:00+02:00"))).toBe(true);
  expect(quietHours(Date.parse("2026-07-15T07:00:00+02:00"))).toBe(false);
  expect(quietHours(Date.parse("2026-01-15T01:30:00+01:00"))).toBe(true);
  expect(quietHours(Date.parse("2026-01-15T07:00:00+01:00"))).toBe(false);
});

test("read_only sync skips unread threads, fetches changed read threads, and enforces manual cooldown", async () => {
  const {db,raw}=fakeD1();let now=Date.parse("2026-01-15T12:00:00+01:00");const fetched:string[]=[];
  const heads=[
    {site:"wggesucht" as const,id:"unread-1",ad_id:null,ad_url:null,title:"Unread",counterpart:"A",last_message:"new",last_message_at:"2026-01-15T10:00:00Z",unread:true,unread_count:1},
    {site:"wggesucht" as const,id:"read-1",ad_id:null,ad_url:null,title:"Read",counterpart:"B",last_message:"hello",last_message_at:"2026-01-15T09:00:00Z",unread:false,unread_count:0},
  ];
  const accounts={sessionStatus:async()=>({sites:{wggesucht:{valid:true}}}),listConversations:async()=>({conversations:heads,unread_total:1}),getConversation:async(_site:string,id:string)=>{fetched.push(id);return{site:"wggesucht" as const,id,ad_id:null,ad_url:null,title:id,counterpart:"B",messages:[{id:`m-${id}`,from_me:false,sender:"B",text:"hello",sent_at:"2026-01-15T09:00:00Z",kind:"text"}]};}} as any;
  const sync=new CacheSync(db,accounts,{now:()=>now,random:()=>0,sleep:async()=>undefined});
  expect(await sync.run("wggesucht")).toMatchObject({wggesucht:{synced:true,threads:1}});
  expect(fetched).toEqual(["read-1"]);
  expect(await sync.run("wggesucht",true)).toMatchObject({wggesucht:{synced:true}});
  expect(fetched).toEqual(["read-1"]);
  const throttled=await sync.run("wggesucht",true);
  expect(throttled).toMatchObject({wggesucht:{skipped:true,reason:"rate_limited",wait_seconds:300}});
  now+=5*60_000;
  expect(await sync.run("wggesucht",true)).toMatchObject({wggesucht:{synced:true}});
  raw.close();
});

test("sync applies thread mode none and records transport backoff", async () => {
  const {db,raw}=fakeD1();const now=Date.parse("2026-01-15T12:00:00+01:00");let calls=0;
  const accounts={sessionStatus:async()=>({sites:{immoscout:{valid:true}}}),listConversations:async()=>({conversations:[],unread_total:0}),getConversation:async()=>{calls++;throw new Error("unexpected thread call");}} as any;
  const noThreads=new CacheSync(db,accounts,{now:()=>now,threadMode:"none"});
  expect(await noThreads.run("immoscout")).toMatchObject({immoscout:{synced:true,threads:0}});
  expect(calls).toBe(0);
  const failing={...accounts,listConversations:async()=>{throw new Error("TransportFailure: network failure");}};
  const withBackoff=new CacheSync(db,failing,{now:()=>now,threadMode:"none"});
  expect(await withBackoff.run("immoscout")).toMatchObject({immoscout:{synced:false,retry_in_seconds:900}});
  expect((await db.prepare("SELECT backoff_until,last_error FROM sync_state WHERE platform=?").bind("immoscout").first()) as any).toMatchObject({backoff_until:now+15*60_000});
  raw.close();
});

test("all thread mode fetches at most ten conversations and success clears backoff", async () => {
  const {db,raw}=fakeD1();const now=Date.parse("2026-01-15T12:00:00+01:00");const fetched:string[]=[];
  const heads=Array.from({length:12},(_,i)=>({site:"immoscout" as const,id:`thread-${i}`,ad_id:null,ad_url:null,title:"T",counterpart:"C",last_message:"hello",last_message_at:`2026-01-15T${String(11-i).padStart(2,"0")}:00:00Z`,unread:i%2===0,unread_count:i%2===0?1:0}));
  const accounts={sessionStatus:async()=>({sites:{immoscout:{valid:true}}}),listConversations:async()=>({conversations:heads,unread_total:6}),getConversation:async(_site:string,id:string)=>{fetched.push(id);return{site:"immoscout" as const,id,ad_id:null,ad_url:null,title:"T",counterpart:"C",messages:[]};}} as any;
  const all=new CacheSync(db,accounts,{now:()=>now,random:()=>0,sleep:async()=>undefined,threadMode:"all"});
  expect(await all.run("immoscout")).toMatchObject({immoscout:{synced:true,threads:10}});
  expect(fetched).toHaveLength(10);
  raw.prepare("UPDATE sync_state SET backoff_until=?,backoff_ms=?,last_error=? WHERE platform=?").run(now+900_000,900_000,"old failure","immoscout");
  const reset=new CacheSync(db,accounts,{now:()=>now+900_001,random:()=>0,sleep:async()=>undefined,threadMode:"none"});
  expect(await reset.run("immoscout")).toMatchObject({immoscout:{synced:true}});
  expect(raw.prepare("SELECT backoff_until,backoff_ms,last_error FROM sync_state WHERE platform=?").get("immoscout")).toMatchObject({backoff_until:null,backoff_ms:null,last_error:null});
  raw.close();
});

test("ImmoScout24 attachment mapping lists only accessible, virus-checked attachments with the API download path", async () => {
    const { mapDetail } = await import("../src/cache/map");
    const detail = {
      site: "immoscout", id: "conv-abc-1", title: "Wohnung", counterpart: "Anbieter", ad_id: "1", ad_url: null,
      messages: [
        { id: "m1", from_me: false, sent_at: "2026-12-01T10:00:00Z", text: "Unterlagen anbei",
          attachments: [
            { id: "11111111-aaaa-4bbb-8ccc-222222222222", originalFileName: "Expose.pdf", mimeType: "application/pdf", status: "ACCESSIBLE", virusVerdict: "PASS" },
            { id: "33333333-aaaa-4bbb-8ccc-444444444444", originalFileName: "virus.exe", mimeType: "application/octet-stream", status: "ACCESSIBLE", virusVerdict: "INFECTED" },
            { id: "55555555-aaaa-4bbb-8ccc-666666666666", originalFileName: "pending.pdf", mimeType: "application/pdf", status: "PENDING", virusVerdict: "PASS" },
          ] },
      ],
    } as any;
    const mapped = mapDetail(detail);
    expect(mapped.attachments).toHaveLength(1);
    expect(mapped.attachments![0]).toMatchObject({
      filename: "Expose.pdf", mime: "application/pdf", remoteRef: "11111111-aaaa-4bbb-8ccc-222222222222",
      sourceUrl: "https://www.immobilienscout24.de/nachrichten-manager/api/conversations/conv-abc-1/attachments/11111111-aaaa-4bbb-8ccc-222222222222",
    });
});

test("WG-Gesucht attachment blocks are parsed into downloadable attachments", async () => {
  const { wgAttachmentsIn } = await import("../src/accountSites");
  const { mapDetail } = await import("../src/cache/map");
  const segment = `<div class="message_content">Hier meine Unterlagen</div>
    <div class="download_attachment_conversation cursor-pointer message_content " title="Herunterladen" data-file_id="1234567" data-conversation_id="7654321" data-message_id="111">
      <span class="mdi mdi-paperclip"></span><a href="/conversation-attachments.html?conversation_id=7654321&amp;file_id=1234567" target="_blank">Selbstauskunft &amp; Schufa.pdf</a>
      <span id="attachment_111_1234567"></span></div>
    <div class="download_attachment_conversation" data-file_id="not-a-number" data-conversation_id="7654321"><a href="#">bad</a></div>`;
  const found = wgAttachmentsIn(segment, "7654321");
  expect(found).toEqual([{ id: "1234567", fileName: "Selbstauskunft & Schufa.pdf", mimeType: "application/pdf",
    url: "https://www.wg-gesucht.de/conversation-attachments.html?conversation_id=7654321&file_id=1234567" }]);
  const mapped = mapDetail({ site: "wggesucht", id: "7654321", title: "Zimmer", counterpart: "X", ad_id: null, ad_url: null,
    messages: [{ id: "111", from_me: false, sender: "X", text: "Hier", sent_at: null, kind: "text", attachments: found }] } as any);
  expect(mapped.attachments).toEqual([expect.objectContaining({ remoteRef: "1234567", filename: "Selbstauskunft & Schufa.pdf",
    mime: "application/pdf", sourceUrl: "https://www.wg-gesucht.de/conversation-attachments.html?conversation_id=7654321&file_id=1234567" })]);
});
