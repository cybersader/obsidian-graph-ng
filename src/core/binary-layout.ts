import { fail, sha256 } from "./declaration";
import { encodeStrings, decodeStrings } from './columns';
import { usesVisualStop, type LayoutOptions } from './layout-options';
// Keyed group summaries are not dictionary-compatible with slice-2 cached paint.
export const CACHE_FORMAT = 3;
export const MAX_CHUNK_BYTES = 1024 * 1024;
export interface GenerationMeta {
  looksDone?: boolean;
  format: number; declarationHash: string; key: string; layoutHash: string; layout: LayoutOptions;
  producer: string; source: string; groupLevel: number; streamEveryIterations: number;
}
export interface BinaryGeneration { meta: GenerationMeta; files: Record<string, Uint8Array> }
export interface BinaryLayout { meta: GenerationMeta; identities: string[]; positions: Float32Array; edgeKeys: Uint32Array; groups?: unknown }
const bytes = (v: ArrayBufferView) => new Uint8Array(v.buffer as ArrayBuffer, v.byteOffset, v.byteLength).slice();
export function encodeLayout(g: BinaryLayout): BinaryGeneration {
  validateLayout(g);
  const ids = encodeStrings(g.identities);
  return { meta: g.meta, files: { positions: bytes(g.positions), identities: ids.bytes, offsets: bytes(ids.offsets), edgekeys: bytes(g.edgeKeys), groups: new TextEncoder().encode(JSON.stringify(g.groups ?? null)) } };
}
export function decodeLayout(g: BinaryGeneration): BinaryLayout {
  const f = g.files;
  if (!f.positions || !f.identities || !f.offsets || !f.edgekeys || f.positions.byteLength % 4 || f.offsets.byteLength % 4 || f.edgekeys.byteLength % 8) fail('Truncated binary generation');
  const layout = { meta: g.meta, identities: decodeStrings({ bytes: f.identities, offsets: new Uint32Array(f.offsets.buffer, f.offsets.byteOffset, f.offsets.byteLength / 4) }),
    positions: new Float32Array(f.positions.buffer, f.positions.byteOffset, f.positions.byteLength / 4),
    edgeKeys: new Uint32Array(f.edgekeys.buffer, f.edgekeys.byteOffset, f.edgekeys.byteLength / 4),
    groups: f.groups ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(f.groups)) : undefined };
  validateLayout(layout); return layout;
}
export function validateLayout(g: BinaryLayout) {
  if (g.meta.looksDone !== undefined && (typeof g.meta.looksDone !== 'boolean' || g.meta.looksDone && !usesVisualStop(g.meta.layout))) fail('Invalid visual completion');
  if (g.meta.format !== CACHE_FORMAT || g.positions.length !== g.identities.length * 2 || !g.positions.every(Number.isFinite) || new Set(g.identities).size !== g.identities.length || g.edgeKeys.length % 2) fail('Invalid binary layout');
}
export interface BinaryAdapter {
  exists(path: string): Promise<boolean>; mkdir(path: string): Promise<void>;
  read(path: string): Promise<string>; write(path: string, content: string): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>; writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  rename(from: string, to: string): Promise<void>; rmdir(path: string, recursive: boolean): Promise<void>;
  stat(path: string): Promise<{ size: number; mtime?: number } | null>;
  list?(path: string): Promise<{ files: string[]; folders: string[] }>;
  remove?(path: string): Promise<void>;
}
export interface StoreOptions { directory: string; chunkBytes: number; maxGenerationBytes: number; cachedDeclarations: number; retainedArtifacts?: number; maxRetainedBytes?: number }
export const hashBytes = sha256;
export { BinaryLayoutStore } from '../binary-layout-store';
