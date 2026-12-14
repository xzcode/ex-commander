import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join, resolve, dirname } from 'node:path';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root,'apps/web/public/agent');
const version = JSON.parse(readFileSync(join(root,'package.json'),'utf8')).version;
const names = ['agentctl.mjs','autostart.ps1','autostart.sh','autostart-root.sh','bootstrap.ps1','bootstrap.sh','native-pty.py','quick-pair.mjs','remote-commander-agent.mjs','remote-commander-native.mjs','root-file-roots.sh','upgrade.sh'];
const files = Object.fromEntries(names.sort().map(name=>{
  const b = readFileSync(join(dir,name));
  return [name,{bytes:b.length,sha256:createHash('sha256').update(b).digest('hex')}];
}));
const result = JSON.stringify({schema:1,version,protocol:'rcm-native-v1',minimumNode:'22.12.0',bundledNode:'24.22.3',files},null,2)+'\n';
const target = join(dir,'manifest.json');
if(process.argv.includes('--check')) {
  if(readFileSync(target,'utf8')!==result) throw Error('Agent manifest is stale; run node scripts/agent-manifest.mjs');
  console.log('Agent distribution manifest verified');
} else {writeFileSync(target,result);console.log('Agent distribution manifest generated');}
