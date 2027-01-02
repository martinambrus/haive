export const CLAIMS_MCP_SERVER_PATH = '/haive/haive-claims-mcp.mjs';
export const CLAIMS_MCP_TOOLS_PATH = '/haive/haive-claims.tools.json';
export const CLAIMS_MCP_TOKEN_DIR = '/haive/claims';
export const CLAIMS_MCP_TOKEN_PATH = CLAIMS_MCP_TOKEN_DIR + '/token';

// A shared CLI configuration may outlive this invocation. Only the private files enable the tool.
export const CLAIMS_MCP_SERVER_JS = String.raw`#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
const api=process.env.CLAIMS_MCP_API_URL;
let token, tool;
try {
  token=readFileSync('${CLAIMS_MCP_TOKEN_PATH}','utf8').trim();
  tool=JSON.parse(readFileSync(new URL('haive-claims.tools.json',import.meta.url),'utf8'));
} catch {}
const tools=api && token && tool?.name==='announce' && tool.inputSchema ? [tool] : [];

async function call(params){
  let text='Announcement refused.';
  if(tools.length && params?.name==='announce'){
    try{
      const response=await fetch(api.replace(/\/$/,'')+'/claims-mcp/call',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({tool:'announce',arguments:params.arguments})
      });
      if(response.status===200) return {content:[{type:'text',text:'Accepted.'}]};
      if(response.status===429) text='Announcement limit reached.';
    }catch{}
  }
  return {isError:true,content:[{type:'text',text}]};
}

for await (const line of createInterface({input:process.stdin})){
  let msg;
  try { msg=JSON.parse(line); }catch{continue;}
  if(msg?.id===undefined)continue;
  const reply={jsonrpc:'2.0',id:msg.id};
  switch(msg.method){
    case 'initialize': reply.result={protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'haive-claims',version:'1.0.0'}};break;
    case 'ping':reply.result={};break;
    case 'tools/list':reply.result={tools};break;
    case 'tools/call':reply.result=await call(msg.params);break;
    default:reply.error={code:-32601,message:'Method not found'};
  }
  process.stdout.write(JSON.stringify(reply)+'\n');
}
`;
