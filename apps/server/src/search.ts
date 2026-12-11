import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { type Host, type Principal, fail, ownerKey } from './domain.js';
import { type Files } from './files.js';
import { sftpCall } from './ssh.js';

type SearchResult = { path: string; line?: number; text?: string };
type Search = { id: string; owner: string; hostId: string; results: SearchResult[]; status: string; scanned: number; truncated: boolean; createdAt: number; cancelled: boolean; error?: string };
export type SearchArgs = { path: string; pattern: string; searchType: 'files' | 'content'; literalSearch: boolean; ignoreCase: boolean; includeHidden: boolean; maxResults: number };
async function matchingLines(text: string, pattern: string, literal: boolean, ignoreCase: boolean): Promise<{ line: number; text: string }[]> {
  if (literal) {
    const needle = ignoreCase ? pattern.toLowerCase() : pattern;
    return text.split('\n').flatMap((line, index) => (ignoreCase ? line.toLowerCase() : line).includes(needle) ? [{ line: index + 1, text: line.slice(0, 500) }] : []).slice(0, 200);
  }
  // Untrusted regular expressions run in a disposable worker with a hard time budget.
  return new Promise((resolve, reject) => {
    const worker = new Worker(`const {parentPort,workerData:d}=require('node:worker_threads');try{const r=new RegExp(d.pattern,d.ignoreCase?'i':'');const out=[];const lines=d.text.split('\\n');for(let i=0;i<lines.length&&out.length<200;i++)if(r.test(lines[i]))out.push({line:i+1,text:lines[i].slice(0,500)});parentPort.postMessage({out});}catch{parentPort.postMessage({error:true});}`, { eval: true, workerData: { text, pattern, ignoreCase } });
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('REGEX_TIMEOUT')); }, 500);
    worker.once('error', () => { clearTimeout(timer); reject(new Error('REGEX_FAILED')); });
    worker.once('message', message => { clearTimeout(timer); void worker.terminate(); message.error ? reject(new Error('INVALID_REGEX')) : resolve(message.out); });
  });
}
export class Searches {
  private searches = new Map<string, Search>();
  constructor(readonly files: Files) {}
  start(p: Principal, host: Host, args: SearchArgs) {
    for (const [id, s] of this.searches) if (Date.now() - s.createdAt > 600000) { s.cancelled = true; this.searches.delete(id); }
    if (this.searches.size >= 40 || [...this.searches.values()].filter(s => s.owner === ownerKey(p) && s.status === 'running').length >= 2) fail('SEARCH_LIMIT', 'Search limit reached', 429);
    const s: Search = { id: randomUUID(), owner: ownerKey(p), hostId: host._id, results: [], status: 'running', scanned: 0, truncated: false, createdAt: Date.now(), cancelled: false };
    this.searches.set(s.id, s);
    void this.run(s, host, args).catch(error => { s.status = 'failed'; s.error = ['REGEX_TIMEOUT', 'INVALID_REGEX'].includes(error.message) ? error.message : 'SEARCH_FAILED'; });
    return { session_id: s.id, status: s.status };
  }
  private async run(s: Search, host: Host, args: SearchArgs) {
    if (host.transport === 'native') {
      const response = await this.files.ssh.agents!.rpc(host._id, 'start_search', { ...args, roots: host.roots });
      if (!s.cancelled) {
        s.results = response.results ?? []; s.scanned = response.scanned ?? 0;
        s.truncated = Boolean(response.truncated); s.status = 'completed';
      } else s.status = 'cancelled';
      return;
    }
    await this.files.ssh.withSftp(host, async ftp => {
      const root = await this.files.boundPath(ftp, host, args.path), queue = [root]; let bytes = 0;
      while (queue.length && !s.cancelled) {
        if (s.scanned >= 5000 || Date.now() - s.createdAt > 30000 || bytes > 8 * 1024 * 1024 || s.results.length >= args.maxResults) { s.truncated = true; break; }
        const directory = queue.shift()!;
        let entries: any[];
        try { entries = await sftpCall<any[]>(ftp, 'readdir', directory); } catch { continue; }
        for (const e of entries) {
          if (s.cancelled || s.results.length >= args.maxResults || s.scanned >= 5000 || Date.now() - s.createdAt > 30000) { s.truncated = true; break; }
          s.scanned++;
          if (['.', '..', 'node_modules', '.git'].includes(e.filename) || (!args.includeHidden && e.filename.startsWith('.')) || e.attrs.isSymbolicLink()) continue;
          const candidate = path.posix.join(directory, e.filename);
          if (e.attrs.isDirectory()) { if (queue.length < 1000) queue.push(candidate); else s.truncated = true; }
          if (args.searchType === 'files') {
            if ((await matchingLines(e.filename, args.pattern, args.literalSearch, args.ignoreCase)).length) s.results.push({ path: candidate });
          } else if (e.attrs.isFile() && e.attrs.size <= 512 * 1024) {
            let data: Buffer;
            try { data = await this.files.bytes(ftp, await this.files.boundPath(ftp, host, candidate), 512 * 1024); } catch { continue; }
            bytes += data.length; if (data.includes(0)) continue;
            const matches = await matchingLines(data.toString('utf8'), args.pattern, args.literalSearch, args.ignoreCase);
            for (const match of matches) { if (s.results.length >= args.maxResults) break; s.results.push({ path: candidate, ...match }); }
          }
        }
      }
    });
    s.status = s.cancelled ? 'cancelled' : 'completed';
  }
  get(p: Principal, id: string) {
    const s = this.searches.get(id); if (!s || s.owner !== ownerKey(p)) fail('SEARCH_NOT_FOUND', 'Search not found', 404); return s;
  }
  results(p: Principal, id: string, offset: number, length: number) {
    const s = this.get(p, id); return { session_id: id, hostId: s.hostId, status: s.status, results: s.results.slice(offset, offset + length),
      nextOffset: offset + Math.min(length, Math.max(0, s.results.length - offset)), totalAvailable: s.results.length, scanned: s.scanned, truncated: s.truncated, error: s.error };
  }
  stop(p: Principal, id: string) { this.get(p, id).cancelled = true; return { stopping: true }; }
  closeAll() { for (const s of this.searches.values()) s.cancelled = true; }
}
