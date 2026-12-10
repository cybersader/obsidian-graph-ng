import { fail, isInt } from './core/declaration';
import { CACHE_FORMAT, MAX_CHUNK_BYTES, hashBytes, type BinaryAdapter, type BinaryGeneration, type GenerationMeta, type StoreOptions } from './core/binary-layout';
interface Part { name: string; bytes: number; chunks: { bytes: number; hash: string }[] }
interface Manifest { meta: GenerationMeta; parts: Part[] }
interface Entry { declarationHash: string; key: string }
const id = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export class BinaryLayoutStore {
  readonly trace: { action: string; declarationHash: string; key: string }[] = [];
  /** Key of the generation this store last committed or loaded; a held layout with another key still needs a write. */
  committed?: string;
  #missed?: string; // Last incompatible manifest, never a positive hit.
  auditMiss?: () => Promise<void>;
  #resetMiss() { this.auditMiss = undefined; this.#missed = undefined; }
  #adapter: BinaryAdapter; #yieldNow: () => Promise<void>;
  constructor(adapter: BinaryAdapter, readonly options: StoreOptions, yieldNow: () => Promise<void> = async () => {}) {
    this.#adapter = adapter; this.#yieldNow = yieldNow;
    if (!isInt(options.chunkBytes) || options.chunkBytes < 4 || options.chunkBytes > MAX_CHUNK_BYTES || !isInt(options.maxGenerationBytes) || options.maxGenerationBytes < options.chunkBytes) fail('Invalid binary store budget');
  }
  #path(e: Entry) { if (!id(e.declarationHash) || !id(e.key)) fail('Invalid generation identifier'); return `${this.options.directory}/${e.declarationHash}/${e.key}`; }
  async #mkdir(path: string) { const parts = path.split('/'); for (let i = 1; i <= parts.length; i++) { const p = parts.slice(0, i).join('/'); if (!await this.#adapter.exists(p)) await this.#adapter.mkdir(p); } }
  async #entries(): Promise<Entry[]> {
    const path = `${this.options.directory}/index.json`;
    if (!await this.#adapter.exists(path)) return [];
    try { if ((await this.#adapter.stat(path))!.size > MAX_CHUNK_BYTES) fail('Oversized cache index'); const entries = JSON.parse(await this.#adapter.read(path));
      if (!Array.isArray(entries) || entries.length > 10000 || entries.some(e => !id(e?.key) || !id(e?.declarationHash))) fail('Invalid cache index'); return entries;
    } catch { await this.#adapter.rename(path, `${path}.corrupt-${Date.now()}`); return []; }
  }
  async write(g: BinaryGeneration) {
    this.#resetMiss();
    try { await this.#writeGeneration(g); this.committed = g.meta.key; } finally { await this.pruneArtifacts(); }
  }
  async #writeGeneration(g: BinaryGeneration) {
    const directory = this.#path(g.meta); await this.#mkdir(directory);
    if (Object.values(g.files).reduce((n, f) => n + f.byteLength, 0) > this.options.maxGenerationBytes) fail('Generation byte budget exceeded');
    const parts: Part[] = [];
    for (const [name, file] of Object.entries(g.files)) {
      if (!/^[a-z]+$/.test(name)) fail('Invalid part name');
      const part: Part = { name, bytes: file.byteLength, chunks: [] };
      for (let offset = 0, i = 0; offset < file.byteLength; offset += this.options.chunkBytes, i++) {
        const chunk = file.slice(offset, offset + this.options.chunkBytes);
        const chunkPath = `${directory}/${name}.${i}.bin`, checksum = await hashBytes(chunk);
        const reusable = (await this.#adapter.stat(chunkPath))?.size === chunk.byteLength && await hashBytes(new Uint8Array(await this.#adapter.readBinary(chunkPath))) === checksum;
        if (!reusable) await this.#adapter.writeBinary(chunkPath, chunk.buffer);
        part.chunks.push({ bytes: chunk.byteLength, hash: checksum }); await this.#yieldNow();
      }
      parts.push(part);
    }
    // Commit point is the small manifest, then the LRU pointer. Incomplete writes are never loaded.
    const manifest = JSON.stringify({ meta: g.meta, parts });
    if (new TextEncoder().encode(manifest).length > MAX_CHUNK_BYTES) fail('Manifest byte budget exceeded');
    await this.#adapter.write(`${directory}/manifest.json`, manifest);
    const all = (await this.#entries()).filter(e => !(e.declarationHash === g.meta.declarationHash && e.key === g.meta.key));
    all.push({ declarationHash: g.meta.declarationHash, key: g.meta.key });
    // One current generation per declaration, with an overall configurable declaration LRU.
    const keep = all.filter((e, i) => !all.slice(i + 1).some(n => n.declarationHash === e.declarationHash)).slice(-this.options.cachedDeclarations);
    const index = JSON.stringify(keep); if (new TextEncoder().encode(index).length > MAX_CHUNK_BYTES) fail('Cache index byte budget exceeded');
    await this.#adapter.write(`${this.options.directory}/index.json`, index);
    for (const e of all) {
      const kept = keep.some(k => k.key === e.key && k.declarationHash === e.declarationHash);
      this.#record(kept ? 'kept' : 'removed', e); if (!kept && await this.#adapter.exists(this.#path(e))) await this.#adapter.rmdir(this.#path(e), true);
    }
  }
  #record(action: string, e: Entry) { this.trace.push({ action, ...e }); if (this.trace.length > 100) this.trace.shift(); }
  async discard() { this.#resetMiss(); if (await this.#adapter.exists(this.options.directory)) await this.#adapter.rmdir(this.options.directory, true); }
  async #indexed(declarationHash: string) {
    return (await this.#entries()).reverse().find(e => e.declarationHash === declarationHash);
  }
  async #manifest(path: string) {
    const file = `${path}/manifest.json`;
    if ((await this.#adapter.stat(file))!.size > MAX_CHUNK_BYTES) fail('Oversized manifest');
    return this.#adapter.read(file);
  }
  async latest(declarationHash: string, expected?: { source: string; layoutHash: string; producer: string }): Promise<BinaryGeneration | undefined> {
    await this.pruneArtifacts();
    const e = await this.#indexed(declarationHash);
    if (!e) return;
    try {
      const path = this.#path(e), manifest = await this.#manifest(path);
      const m: Manifest = JSON.parse(manifest);
      if (!m.meta || m.meta.format !== CACHE_FORMAT || m.meta.key !== e.key || m.meta.declarationHash !== e.declarationHash || !Array.isArray(m.parts) || m.parts.length !== 5 || new Set(m.parts.map(p => p.name)).size !== 5) fail('Invalid manifest');
      if (expected && m.meta.source !== expected.source) fail('Source/view mismatch');
      // Changed layout settings are not damage: refuse without leaving a retained quarantine artifact.
      if (expected && m.meta.layoutHash !== expected.layoutHash) return;
      if (typeof m.meta.producer !== 'string' || !m.meta.producer) fail('Invalid layout producer');
      if (expected && m.meta.producer !== expected.producer) {
        if (this.committed === e.key) this.committed = undefined;
        if (this.#missed !== manifest) {
          this.#missed = manifest;
          this.auditMiss = async () => {
            this.auditMiss = undefined;
            try { await this.#parts(path, m, false); }
            catch {
              // A replacement can reuse the key. Check both the pointer and the exact bounded header.
              if (this.#missed !== manifest) return;
              this.#missed = undefined; // Retry if maintenance cannot confirm the damaged generation.
              if ((await this.#indexed(declarationHash))?.key === e.key && await this.#manifest(path) === manifest) await this.quarantine(e);
            }
          };
        }
        return;
      }
      const files = await this.#parts(path, m, true);
      this.#record('loaded', e); this.committed = e.key; return { meta: m.meta, files };
    } catch { await this.quarantine(e); return; }
  }
  async #parts(path: string, m: Manifest, collect: boolean) {
    let total = 0; const files: Record<string, Uint8Array> = Object.create(null);
    for (const part of m.parts) {
      if (!['positions', 'identities', 'offsets', 'edgekeys', 'groups'].includes(part.name) || !isInt(part.bytes) || part.bytes < 0 || !Array.isArray(part.chunks)) fail('Invalid manifest part');
      total += part.bytes; if (total > this.options.maxGenerationBytes || part.chunks.length > Math.ceil(this.options.maxGenerationBytes / 4)) fail('Generation byte budget exceeded');
      let out: Uint8Array | undefined = collect && part.chunks.length !== 1 ? new Uint8Array(part.bytes) : undefined, offset = 0;
      for (let i = 0; i < part.chunks.length; i++) {
        const chunk = part.chunks[i]!, filePath = `${path}/${part.name}.${i}.bin`;
        if (!isInt(chunk.bytes) || chunk.bytes < 1 || chunk.bytes > MAX_CHUNK_BYTES || offset + chunk.bytes > part.bytes || !id(chunk.hash) || (await this.#adapter.stat(filePath))?.size !== chunk.bytes) fail('Invalid or oversized chunk');
        const buffer = new Uint8Array(await this.#adapter.readBinary(filePath));
        if (buffer.byteLength !== chunk.bytes || await hashBytes(buffer) !== chunk.hash) fail('Truncated or corrupt chunk');
        if (collect) { if (part.chunks.length === 1) out = buffer; else out!.set(buffer, offset); }
        offset += buffer.byteLength; await this.#yieldNow();
      }
      if (offset !== part.bytes) fail('Truncated generation'); if (out) files[part.name] = out;
    }
    return files;
  }
  async quarantine(e: Entry) {
    this.#resetMiss();
    // A quarantined generation is no longer on disk: the next build of the same key must write it again.
    if (this.committed === e.key) this.committed = undefined;
    const path = this.#path(e);
    if (await this.#adapter.exists(path)) await this.#adapter.rename(path, `${path}.corrupt-${Date.now()}`);
    const entries = (await this.#entries()).filter(k => k.key !== e.key || k.declarationHash !== e.declarationHash);
    await this.#adapter.write(`${this.options.directory}/index.json`, JSON.stringify(entries)); this.#record('quarantined', e);
    await this.pruneArtifacts();
  }
  /** Only disposable cache artifacts in this exact namespace are eligible. Source/settings
   * quarantines are deliberately excluded. DataAdapter has no portable directory trash API. */
  async pruneArtifacts() {
    if (!this.#adapter.list || !this.#adapter.remove || !await this.#adapter.exists(this.options.directory)) return;
    const root = this.options.directory, committed = new Set((await this.#entries()).map(e => this.#path(e)));
    const candidates: { path: string; directory: boolean; bytes: number; age: number }[] = [];
    const direct = (parent: string, path: string) => path.startsWith(parent + '/') && !path.slice(parent.length + 1).includes('/');
    const listing = await this.#adapter.list(root);
    for (const path of listing.files) if (direct(root, path) && /^index\.json\.corrupt-\d+$/.test(path.slice(root.length + 1))) {
      const stat = await this.#adapter.stat(path); candidates.push({ path, directory: false, bytes: stat?.size ?? 0, age: stat?.mtime ?? Number(path.split('-').at(-1)) });
    }
    for (const declaration of listing.folders) {
      if (!direct(root, declaration) || !id(declaration.slice(root.length + 1))) continue;
      for (const path of (await this.#adapter.list(declaration)).folders) {
        if (!direct(declaration, path) || !/^[a-f0-9]{64}(?:\.corrupt-\d+)?$/.test(path.slice(declaration.length + 1)) || committed.has(path)) continue;
        const contents = await this.#adapter.list(path);
        if (contents.folders.length) continue; // Never recursively chase an unexpected cache tree.
        let bytes = 0, age = (await this.#adapter.stat(path))?.mtime ?? 0;
        for (const file of contents.files) if (direct(path, file)) { const stat = await this.#adapter.stat(file); bytes += stat?.size ?? 0; age = Math.max(age, stat?.mtime ?? 0); }
        candidates.push({ path, directory: true, bytes, age }); await this.#yieldNow();
      }
    }
    candidates.sort((a, b) => b.age - a.age || b.path.localeCompare(a.path));
    let count = 0, bytes = 0;
    for (const item of candidates) {
      if (count < (this.options.retainedArtifacts ?? 8) && bytes + item.bytes <= (this.options.maxRetainedBytes ?? this.options.maxGenerationBytes)) { count++; bytes += item.bytes; continue; }
      if (item.directory) await this.#adapter.rmdir(item.path, true); else await this.#adapter.remove(item.path);
      await this.#yieldNow();
    }
  }
}
