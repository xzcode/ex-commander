import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectProfile, listProfiles, changesFor, validateManifest } from '../../apps/web/public/agent/agentctl.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'ex-commander-ctl-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const folder=path.join(base,'fixture');
  fs.mkdirSync(folder,{mode:0o700});
  const token=path.join(folder,'agent-token');
  const env={RCM_HOST_ID:'fixture',RCM_CONTROLLER_URL:'https://mcp.example.com',RCM_AGENT_TOKEN_FILE:token,RCM_ALLOWED_ROOT:base};
  fs.writeFileSync(token,'fixture-not-a-real-token',{mode:0o600});
  fs.writeFileSync(path.join(folder,'start-agent.mjs'),'const env={...process.env,...'+JSON.stringify(env)+'};\n',{mode:0o600});
  fs.writeFileSync(path.join(folder,'remote-commander-native.mjs'),'// fixture native\n',{mode:0o600});
  return {base,folder,token};
}
test('local profile inspection does not read or expose credentials',t=>{
  const f=fixture(t);
  const p=inspectProfile('fixture',f.base);
  assert.equal(p.origin,'https://mcp.example.com');
  assert.deepEqual(listProfiles(f.base),[{id:'fixture',controller:'https://mcp.example.com',state:'configured'}]);
  assert.equal(JSON.stringify(p).includes('fixture-not-a-real-token'),false);
  assert.throws(()=>inspectProfile('../fixture',f.base),/Invalid Agent ID/);
  if(process.platform!=='win32'){
    fs.chmodSync(f.token,0o644);
    assert.throws(()=>inspectProfile('fixture',f.base),/private/);
  }
});
test('manifest validation and component comparison',t=>{
  const f=fixture(t), p=inspectProfile('fixture',f.base);
  const manifest={schema:1,protocol:'rcm-native-v1',version:'0.1.0',files:{
    'remote-commander-native.mjs':{bytes:18,sha256:hash('// fixture native\n')},
    'native-pty.py':{bytes:1,sha256:hash('x')}
  }};
  assert.equal(validateManifest(manifest),manifest);
  assert.deepEqual(changesFor(p,manifest,false).map(x=>x.differs),[false,true]);
  assert.equal(changesFor(p,manifest,true).length,1);
  assert.throws(()=>validateManifest({...manifest,protocol:'unknown'}),/Unsupported/);
  assert.throws(()=>validateManifest({...manifest,files:{...manifest.files,'native-pty.py':{bytes:2000000,sha256:hash('x')}}}),/Invalid manifest entry/);
});
test('invalid local launcher is not executed',t=>{
  const f=fixture(t);
  fs.writeFileSync(path.join(f.folder,'start-agent.mjs'),'throw Error("must not execute");\n',{mode:0o600});
  assert.throws(()=>inspectProfile('fixture',f.base),/Unsupported Agent launcher/);
  assert.deepEqual(listProfiles(f.base),[{id:'fixture',state:'invalid-or-incomplete'}]);
});
