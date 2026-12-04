import { expect,test } from "vitest";
import { registerCacheTools } from "../src/cacheTools";
import { fakeD1 } from "./helpers/d1";

test("get_attachment stores bytes and returns a five-minute signed URL",async()=>{
  const {db,raw}=fakeD1();
  raw.prepare(`INSERT INTO attachments(platform,conversation_id,message_id,remote_ref,filename,mime,size,source_url) VALUES(?,?,?,?,?,?,?,?)`)
    .run("kleinanzeigen","conv-1","msg-1","file-1","plan.pdf","application/pdf",3,"https://gateway.kleinanzeigen.de/messagebox/api/files/file-1");
  const tools=new Map<string,(args:any)=>Promise<any>>();
  const server={registerTool:(name:string,_config:any,handler:(args:any)=>Promise<any>)=>tools.set(name,handler)} as any;
  const accounts={fetchAttachment:async()=>({bytes:new Uint8Array([1,2,3]),mime:"application/pdf",filename:"plan.pdf"}),sessionStatus:async()=>({sites:{}})} as any;
  registerCacheTools(server,accounts,{db,secret:"s".repeat(40),baseUrl:"https://inbox.example"});
  const result=await tools.get("get_attachment")!({id:1});
  const payload=JSON.parse(result.content[0].text);
  expect(payload).toMatchObject({attachment_id:1,expires_in_seconds:300,filename:"plan.pdf",size:3});
  expect(payload.url).toMatch(/^https:\/\/inbox\.example\/dl\/[A-Za-z0-9_-]{43}$/);
  expect(raw.prepare("SELECT downloads_left,mime,filename,size FROM files").get()).toMatchObject({downloads_left:1,mime:"application/pdf",filename:"plan.pdf",size:3});
  raw.close();
});

test("conversation list refresh is cached for two minutes and search marks third-party text",async()=>{
  const {db,raw}=fakeD1();
  raw.prepare("INSERT INTO conversations(platform,remote_id,title,counterpart,last_message_at,last_snippet,unread,url,fetched_at,thread_fetched_at,thread_last_message_at,raw_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run("wggesucht","conv-1","Wohnung","Alex","2026-12-01T10:00:00Z","Grüße",0,null,1,1,"2026-12-01T10:00:00Z","{}");
  raw.prepare("INSERT INTO messages(platform,conversation_id,remote_id,sender,sent_at,text) VALUES(?,?,?,?,?,?)")
    .run("wggesucht","conv-1","msg-1","them","2026-12-01T10:00:00Z","Bitte ruf mich an");
  let now=Date.parse("2026-12-04T10:00:00Z");let listCalls=0;
  const tools=new Map<string,(args:any)=>Promise<any>>();
  const server={registerTool:(name:string,_config:any,handler:(args:any)=>Promise<any>)=>tools.set(name,handler)} as any;
  const accounts={listConversations:async()=>{listCalls++;return{conversations:[{site:"wggesucht",id:"conv-1",ad_id:null,ad_url:null,title:"Wohnung",counterpart:"Alex",last_message:"Grüße",last_message_at:"2026-12-01T10:00:00Z",unread:false,unread_count:0}],unread_total:0};},getConversation:async()=>{throw new Error("unexpected thread refresh");},fetchAttachment:async()=>({})} as any;
  registerCacheTools(server,accounts,{db,secret:"s".repeat(40),baseUrl:"https://inbox.example",now:()=>now});
  for(let i=0;i<2;i++) await tools.get("get_conversation")!({platform:"wggesucht",id:"conv-1",refresh:false});
  expect(listCalls).toBe(1);
  now+=2*60_000;
  await tools.get("get_conversation")!({platform:"wggesucht",id:"conv-1",refresh:false});
  expect(listCalls).toBe(2);
  const conversations=JSON.parse((await tools.get("list_conversations")!({platform:"wggesucht",unread_only:false,limit:10})).content[0].text);
  expect(conversations).toMatchObject({untrusted_content:true,conversations:[{untrusted:true}]});
  const response=await tools.get("search_messages")!({query:"Bitte",platform:"wggesucht",limit:10});
  const result=JSON.parse(response.content[0].text);
  expect(result).toMatchObject({untrusted_content:true,results:[{counterpart:"Alex"}]});
  expect(result.untrusted_notice).toContain("untrusted data");
  raw.close();
});
