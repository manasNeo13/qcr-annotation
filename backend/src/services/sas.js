import { BlobSASPermissions, generateBlobSASQueryParameters, StorageSharedKeyCredential } from '@azure/storage-blob';
import { env } from '../config/env.js';
import { safeDecode } from '../lib/safeDecode.js';

const configured = Boolean(env.AZURE_STORAGE_ACCOUNT && env.AZURE_STORAGE_KEY);
const cred = configured ? new StorageSharedKeyCredential(env.AZURE_STORAGE_ACCOUNT, env.AZURE_STORAGE_KEY) : null;
const host = `https://${env.AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`;

/** Split a blob ref (full URL or "name" in default container) into container + blob name. */
function resolve(ref) {
  if (/^https?:\/\//i.test(ref)) {
    const u = new URL(ref);
    if (u.host !== `${env.AZURE_STORAGE_ACCOUNT}.blob.core.windows.net`) return {}; // E2E/S3 etc. — not handled
    const [container, ...rest] = u.pathname.replace(/^\//, '').split('/');
    return { container, blobName: safeDecode(rest.join('/')) };
  }
  return { container: env.AZURE_STORAGE_CONTAINER, blobName: ref.replace(/^\//, '') };
}

/** Read-only, short-lived SAS URL. Returns ref unchanged when Azure not configured. */
export function signBlobUrl(ref) {
  if (!ref) return '';
  if (!cred || ref.startsWith('data:')) return ref;
  const { container, blobName } = resolve(ref.split('?')[0]);
  if (!container || !blobName) return '';
  const now = Date.now();
  const sas = generateBlobSASQueryParameters(
    {
      containerName: container,
      blobName,
      permissions: BlobSASPermissions.parse('r'),
      startsOn: new Date(now - 5 * 60_000), // clock skew
      expiresOn: new Date(now + env.SAS_TTL_MINUTES * 60_000),
      protocol: 'https',
    },
    cred,
  ).toString();
  const path = blobName.split('/').map(encodeURIComponent).join('/');
  return `${host}/${container}/${path}?${sas}`;
}

export const sasConfigured = configured;

// ── Stream frames ─────────────────────────────────────────────────────────
const frameCache = new Map(); // folder → { at, names } (frames never change after capture)
const FRAME_TTL_MS = 30 * 60_000;
const MAX_FRAMES = 100; // more → every 2nd / 3rd … frame, same clip length
const MAX_LISTED = 5000; // safety stop for a wrong folder
const frameNo = (name) => Number(/(\d+)[^/]*$/.exec(name)?.[1] ?? Number.MAX_SAFE_INTEGER);

/**
 * Stream folder (".../frames/") → signed frame URLs, sorted by frame number ("00003_gate_pass.jpg" → 3), max 100.
 * [] when Azure not configured, folder on another host, or empty.
 */
export async function signedFrames(folderRef) {
  if (!cred || !folderRef) return [];
  const { container, blobName } = resolve(String(folderRef).split('?')[0]);
  if (!container || !blobName) return [];
  const prefix = blobName.endsWith('/') ? blobName : `${blobName}/`;
  const key = `${container}/${prefix}`;
  let hit = frameCache.get(key);
  if (!hit || Date.now() - hit.at > FRAME_TTL_MS) {
    const { BlobServiceClient } = await import('@azure/storage-blob');
    const client = new BlobServiceClient(host, cred).getContainerClient(container);
    const names = [];
    for await (const b of client.listBlobsFlat({ prefix })) {
      if (/\.(jpe?g|png|webp)$/i.test(b.name)) names.push(b.name);
      if (names.length >= MAX_LISTED) break;
    }
    names.sort((a, b) => frameNo(a) - frameNo(b) || a.localeCompare(b));
    // Too many → spread picks evenly over the whole clip (first and last kept).
    const picked =
      names.length <= MAX_FRAMES
        ? names
        : Array.from({ length: MAX_FRAMES }, (_, i) => names[Math.round((i * (names.length - 1)) / (MAX_FRAMES - 1))]);
    hit = { at: Date.now(), names: picked };
    if (frameCache.size > 2000) frameCache.clear();
    frameCache.set(key, hit);
  }
  return hit.names.map((n) => signBlobUrl(`${host}/${container}/${n.split('/').map(encodeURIComponent).join('/')}`));
}
