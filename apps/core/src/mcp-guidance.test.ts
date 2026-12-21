import { expect, test } from "bun:test";
import { INSTRUCTIONS } from "./mcp-sessions";

test("MCP session instructions identify scope without prescribing a workflow", () => {
  expect(INSTRUCTIONS).toBe(
    "Project-scoped tools use the selected project unless `project` is supplied.",
  );
  expect(INSTRUCTIONS).not.toMatch(
    /first|then|next|prefer|retry|repeat|workflow|required|must|should|stop/i,
  );
});

 test("agent sessions hide app tools by default and questions when headless",async()=>{
 const {McpSessionManager}=await import("./mcp-sessions");
 const {createRegistry}=await import("@fabdesk/tools");
 const {contextFactory,mockServices}=await import("../../../packages/tools/test/mock-services");
 const oldApp=process.env["FABDESK_MCP_ALLOW_APP_TOOLS"],oldHeadless=process.env["FABDESK_NONINTERACTIVE"];
 try { for(const headless of [false,true]) {
  if(headless) {process.env["FABDESK_MCP_ALLOW_APP_TOOLS"]="1";process.env["FABDESK_NONINTERACTIVE"]="1";}
  else {delete process.env["FABDESK_MCP_ALLOW_APP_TOOLS"];delete process.env["FABDESK_NONINTERACTIVE"];}
  const manager=new McpSessionManager({version:"test",registry:createRegistry(),ctxFactory:contextFactory(mockServices([])),userInput:{enabledFor:()=>true,handle:async()=>({status:"answered",answer:"yes"})}});
  let sid:string|null=null,id=0;
  const send=async(method:string,params:unknown)=>{
   const response=await manager.handle(new Request("http://localhost/mcp?toolsets=all",{method:"POST",headers:{"content-type":"application/json",accept:"application/json, text/event-stream",...(sid?{"mcp-session-id":sid}:{})},body:JSON.stringify({jsonrpc:"2.0",id:++id,method,params})}));
   sid??=response.headers.get("mcp-session-id");return response.text();
  };
  try {
   const init=await send("initialize",{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"0"}});
   const list=await send("tools/list",{});
   expect(list.includes('"name":"app_state"')).toBe(headless);
   expect(list.includes('"name":"request_user_input"')).toBe(!headless);
   if(headless) {expect(init).not.toContain("Ask one question");expect(await send("tools/call",{name:"request_user_input",arguments:{question:"test"}})).toContain("error");}
  } finally {await manager.closeAll();}
 }} finally {if(oldApp===undefined)delete process.env["FABDESK_MCP_ALLOW_APP_TOOLS"];else process.env["FABDESK_MCP_ALLOW_APP_TOOLS"]=oldApp;if(oldHeadless===undefined)delete process.env["FABDESK_NONINTERACTIVE"];else process.env["FABDESK_NONINTERACTIVE"]=oldHeadless;}
});
