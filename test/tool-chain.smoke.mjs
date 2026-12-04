import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeEnvironment, createSources } from '../src/core/sources.ts';
import { startPlugin } from '../src/server.ts';

const model = 'claude-sonnet-5-5';
const key = 'sk-ant-api03-synthetic-fixture-only';
const inline = { role:'system', content:[{ type:'text', text:'fixture-inline-system' }] };
const tools = [{
  name:'FixtureRead', description:'Read a synthetic value',
  input_schema:{ type:'object', properties:{ path:{ type:'string' } }, required:['path'] },
}];

test('keeps tool definitions and typed history across two results', { timeout:50000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dc-claude-test-'));
  const requests = [];
  const upstream = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.headers['x-api-key'] !== key) {
      res.writeHead(403).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const count = requests.length;
    const tool = count < 3;
    const content = tool
      ? { type:'tool_use', id:'toolu_fixture_' + count, name:'mcp__bridge__FixtureRead', input:{} }
      : { type:'text', text:'' };
    const event = (type, fields = {}) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    res.writeHead(200, { 'content-type':'text/event-stream' });
    event('message_start', { message:{ type:'message', id:'msg_fixture_' + count, role:'assistant', model, content:[],
      stop_reason:null, stop_sequence:null, usage:{ input_tokens:7, output_tokens:0 } } });
    event('content_block_start', { index:0, content_block:content });
    if (tool) {
      event('content_block_delta',{ index:0, delta:{ type:'input_json_delta',partial_json:JSON.stringify({path:'file-' + count}) } });
    } else {
      for (const text of ['both ', 'results']) event('content_block_delta',{ index:0, delta:{ type:'text_delta', text } });
    }
    event('content_block_stop',{ index:0 });
    event('message_delta',{ delta:{ stop_reason:tool?'tool_use':'end_turn',stop_sequence:null }, usage:{output_tokens:5} });
    event('message_stop');
    res.end();
  });
  // An upstream route other than our loopback fixture cannot authenticate.
  const denied = createServer((_req,res) => res.writeHead(403).end());
  denied.on('connect', (_req,socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  upstream.listen(0,'127.0.0.1');
  denied.listen(0,'127.0.0.1');
  await Promise.all([once(upstream,'listening'),once(denied,'listening')]);
  const upstreamUrl = 'http://127.0.0.1:' + upstream.address().port;
  const proxy = 'http://127.0.0.1:' + denied.address().port;
  const plugin = await startPlugin({
    sources:createSources(root,join(root,'selection.json')),
    environment:source => ({
      ...claudeEnvironment(source), HOME:root,USERPROFILE:root,CFFIXED_USER_HOME:root,
      APPDATA:root,LOCALAPPDATA:root,ANTHROPIC_API_KEY:key,ANTHROPIC_BASE_URL:upstreamUrl,
      HTTP_PROXY:proxy,HTTPS_PROXY:proxy,NO_PROXY:'127.0.0.1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
    }),
    auth:async () => ({ available:true,loggedIn:true }),
    models:async () => [{ id:model,name:model,adaptiveThinking:true,supportedEfforts:['high'] }],
  });
  try {
    const { connection } = await plugin.provider.document();
    const messages = [{role:'user',content:'fixture'}, inline];
    for (let index = 1; index <= 3; index++) {
      const response = await fetch(connection.baseUrl + '/v1/messages',{
        method:'POST',headers:{ authorization:'Bearer ' + connection.auth.token,'content-type':'application/json' },
        body:JSON.stringify({ model, stream:true, max_tokens:80, tools, messages, thinking:{type:'enabled',budget_tokens:16384} }),
      });
      const text = await response.text();
      assert.equal(response.status,200,text);
      const events = [...text.matchAll(/^data: (.+)$/gm)].map(match=>JSON.parse(match[1]));
      if (index === 3) {
        assert.deepEqual(events.filter(event=>event.delta?.type==='text_delta').map(event=>event.delta.text),['both ','results']);
      } else {
        const call = events.find(event=>event.content_block?.type==='tool_use')?.content_block;
        assert.equal(call?.name,'FixtureRead');
        assert.equal(call.id,'toolu_fixture_' + index);
        messages.push(
          { role:'assistant',content:[{ ...call,input:{ path:'file-' + index } }] },
          { role:'user',content:[{ type:'tool_result',tool_use_id:call.id,content:'real result ' + index }] },
        );
      }
    }
    assert.equal(requests.length,3);
    for (const request of requests) {
      assert.deepEqual(request.messages[1], inline);
      assert.equal(request.thinking.type,'adaptive');
      assert.equal(request.output_config.effort,'high');
      assert.ok(request.tools.some(tool=>tool.name==='mcp__bridge__FixtureRead'));
    }
    const results = requests.at(-1).messages.flatMap(row=>row.content).filter(block=>block.type==='tool_result');
    assert.deepEqual(results.map(block=>block.content),['real result 1','real result 2']);
  } finally {
    plugin.stop();
    upstream.closeAllConnections();
    upstream.close();
    denied.closeAllConnections();
    denied.close();
    await rm(root,{recursive:true,force:true,maxRetries:3});
  }
});

test('login hint binds the selected cac directory and CLI expiry maps to connection state', async () => {
  const { loginCommand } = await import('../src/core/sources.ts');
  const { parseAuthStatus } = await import('../src/core/cli.ts');
  const root = await mkdtemp(join(tmpdir(),'dc-claude-status-'));
  const configDir=join(root,"Selected O'Reilly");
  const source={ id:'cac:fixture',label:'Fixture cac',configDir,defaultDirectory:false };
  const fixture={
    available:true,loggedIn:true,plan:'Synthetic',
    expiresAt:new Date(Date.now() + 120000).toISOString(),
  };
  assert.deepEqual(parseAuthStatus(JSON.stringify({
    loggedIn:true,apiProvider:'firstParty',authMethod:'claude.ai',subscriptionType:'Synthetic',
    loginExpiresAt:fixture.expiresAt,
  })),fixture);
  const portablePath="C:\\Program Files\\Synthetic CLI\\claude.exe";
  assert.match(loginCommand(source,portablePath,'win32'),/CLAUDE_CONFIG_DIR='[^']*Selected O''Reilly'/);
  assert.match(loginCommand(source,portablePath,'win32'),/finally.*CLAUDE_CONFIG_DIR=\$old/);
  assert.match(loginCommand(source,'/tmp/Original CLI/claude','darwin'),/Selected O'"'"'Reilly/);
  assert.match(loginCommand({...source,defaultDirectory:true},'/tmp/claude','darwin'),/env -u CLAUDE_CONFIG_DIR/);
  const { createProvider } = await import('../src/core/provider.ts');
  let auth=fixture;
  const connection={baseUrl:'http://127.0.0.1:1',auth:{type:'bearer',token:'synthetic'}};
  const provider=createProvider(connection,{
    sources:{ selected:async ()=>({ choice:source.id,source,all:[source],autoSource:source }),select:async()=>{} },
    auth:async()=>auth, models:async()=>[{id:model,name:model}],
  });
  try {
    const expiring=await provider.document();
    assert.equal(expiring.state,'expiring');
    assert.ok(expiring.detail.includes(fixture.expiresAt));
    auth={available:true,loggedIn:false};
    const expired=await provider.document();
    assert.equal(expired.state,'needs-login');
    assert.match(expired.actions.find(action=>action.id==='login-cli').command,/Selected O/);
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test('a logged-out backup source can be selected for its login command without allowing model requests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dc-claude-source-'));
  t.after(() => rm(root, { recursive:true, force:true, maxRetries:3 }));
  const configDir = join(root, '.cac', 'envs', 'backup', '.claude');
  const settings = join(root, 'selection.json');
  await mkdir(configDir, { recursive:true });
  await mkdir(join(root, '.cac', 'envs', 'unavailable', '.claude'), { recursive:true });
  const plugin = await startPlugin({
    sources:createSources(root, settings),
    environment:() => ({}),
    auth:async source => ({ available:source.id !== 'cac:unavailable', loggedIn:source.id === 'default' }),
    models:async source => {
      assert.equal(source.id, 'default');
      return [{ id:model, name:model }];
    },
  });
  t.after(() => plugin.stop());

  const initial = await plugin.provider.document();
  assert.equal(initial.state, 'ready');
  assert.equal(initial.sources.selected, 'auto');
  assert.equal(initial.sources.options.find(option => option.id === 'cac:backup')?.available, true);
  assert.equal(initial.sources.options.find(option => option.id === 'cac:unavailable')?.available, false);
  assert.ok(!initial.actions.some(action => action.kind === 'command-hint'));
  await assert.rejects(readFile(settings), { code:'ENOENT' });
  const { baseUrl, auth } = initial.connection;
  const headers = { authorization:'Bearer ' + auth.token, 'content-type':'application/json' };
  const readyCatalog = await fetch(baseUrl + '/v1/models', { headers });
  assert.equal(readyCatalog.status, 200);
  assert.equal((await readyCatalog.json()).data[0].id, model);

  const selected = await plugin.provider.action({ id:'select-source', value:'cac:backup' });
  assert.equal(selected.sources.selected, 'cac:backup');
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { selected:'cac:backup' });
  assert.equal(selected.state, 'needs-login');
  const hint = selected.actions.find(action => action.id === 'login-cli');
  assert.equal(hint?.kind, 'command-hint');
  assert.ok(hint.command.includes(configDir));
  assert.match(hint.command, / auth login\b/);
  assert.equal(selected.connection, undefined);
  assert.equal(selected.models, undefined);

  const catalog = await fetch(baseUrl + '/v1/models', { headers });
  assert.equal(catalog.status, 401);
  await catalog.json();
  const request = await fetch(baseUrl + '/v1/messages', {
    method:'POST', headers,
    body:JSON.stringify({ model, max_tokens:1, messages:[{ role:'user', content:'fixture' }] }),
  });
  assert.equal(request.status, 401);
  await request.json();
});
