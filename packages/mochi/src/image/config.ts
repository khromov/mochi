import { createHash } from 'node:crypto';
import { getMochiConfig } from '../mochiConfig';
import { ImageCache } from './imageCache';
import { SqlStorage } from '../cache/cache-storage';
import type { Storage } from '../cache/cache';
import type { ImageFormat, ImageSize, MochiImageOptions, ResolvedImageOptions, ResolvedImageSize } from './types';

const ALL_FORMATS: ImageFormat[] = ['webp', 'jpeg', 'png', 'avif'];
const DEFAULT_INPUT_FORMATS = ['jpeg', 'png', 'webp', 'avif', 'gif'];

function checkDimension(field: string, sizeName: string, value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`Image size "${sizeName}": ${field} must be a positive number, got ${value}`);
  }
  return Math.round(value);
}

// JSON.stringify with object keys sorted at every depth, so the config hash is
// insensitive to key order (e.g. a reordered `modulate` object hashes the same).
function canonicalStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return v;
  });
}

// The stamped hash covers every byte-affecting field, so redefining a size changes the cache key and ETag and
// re-renders its already-minted URLs.
function resolveSize(
  name: string,
  p: ImageSize,
  defaults: { format: ImageFormat; quality: number; autoOrient: boolean; maxPixels: number; outputFormats: ImageFormat[] },
): ResolvedImageSize {
  const format = p.format ?? defaults.format;
  if (!defaults.outputFormats.includes(format)) {
    throw new Error(`Image size "${name}": format "${format}" is not in outputFormats`);
  }
  const rawQuality = p.quality ?? defaults.quality;
  if (!Number.isFinite(rawQuality)) {
    throw new Error(`Image size "${name}": quality must be a finite number, got ${rawQuality}`);
  }
  const quality = Math.min(100, Math.max(1, Math.round(rawQuality)));
  if (p.rotate !== undefined && !Number.isFinite(p.rotate)) {
    throw new Error(`Image size "${name}": rotate must be a finite number, got ${p.rotate}`);
  }
  const resolved: ResolvedImageSize = {
    name,
    width: checkDimension('width', name, p.width),
    height: checkDimension('height', name, p.height),
    fit: p.fit ?? 'inside',
    withoutEnlargement: p.withoutEnlargement ?? false,
    rotate: p.rotate,
    flip: p.flip ?? false,
    flop: p.flop ?? false,
    modulate: p.modulate,
    format,
    quality,
    autoOrient: p.autoOrient ?? defaults.autoOrient,
    maxPixels: p.maxPixels ?? defaults.maxPixels,
    configHash: '',
  };
  // Hash the byte-affecting fields (everything but name + the placeholder hash),
  // with keys canonicalized so identical configs always share a hash.
  const { name: _n, configHash: _h, ...bytesAffecting } = resolved;
  resolved.configHash = createHash('sha256').update(canonicalStringify(bytesAffecting)).digest('base64url').slice(0, 16);
  return resolved;
}

// Zero or a fraction would leave every remote fetch waiting out `fetchTimeoutMs`, so it fails at boot instead.
function checkFetchConcurrency(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`image.maxConcurrentFetches must be a positive integer, got ${value}`);
  }
  return value;
}

export function resolveImageOptions(opts: MochiImageOptions | undefined): ResolvedImageOptions {
  const o = opts ?? {};
  const defaultFormat = o.defaultFormat ?? 'webp';
  const defaultQuality = o.defaultQuality ?? 80;
  const outputFormats = o.outputFormats ?? ALL_FORMATS;
  const maxPixels = o.maxPixels ?? 50_000_000;
  const autoOrient = o.autoOrient ?? true;

  // Null-prototype map: size names are arbitrary user strings, so a plain object
  // would resolve names like "toString" or "__proto__" through the prototype chain.
  const sizes: Record<string, ResolvedImageSize> = Object.create(null);
  for (const [name, p] of Object.entries(o.sizes ?? {})) {
    sizes[name] = resolveSize(name, p, { format: defaultFormat, quality: defaultQuality, autoOrient, maxPixels, outputFormats });
  }

  return {
    enabled: o.enabled ?? true,
    sizes,
    cacheDir: o.cacheDir ?? './.mochi/image-cache',
    storage: o.storage,
    defaultFormat,
    defaultQuality,
    outputFormats,
    inputFormats: o.inputFormats ?? DEFAULT_INPUT_FORMATS,
    maxPixels,
    autoOrient,
    allowedHosts: o.allowedHosts,
    blockPrivateNetworks: o.blockPrivateNetworks ?? true,
    fetchTimeoutMs: o.fetchTimeoutMs ?? 10_000,
    maxResponseBytes: o.maxResponseBytes ?? 20 * 1024 * 1024,
    maxConcurrentFetches: checkFetchConcurrency(o.maxConcurrentFetches ?? 8),
    timeToStale: o.timeToStale ?? 14_400_000,
    timeToEvict: o.timeToEvict ?? 86_400_000,
    compressPayload: o.compressPayload ?? true,
    sweepIntervalMs: o.sweepIntervalMs ?? 3_600_000,
  };
}

interface ImageRuntime {
  options: ResolvedImageOptions;
  cache: ImageCache;
  /** The storage this runtime made on the app's database, which it therefore has to close. */
  appStorage?: SqlStorage;
}

/** Keeps image entries apart from the app's own caches in the same table. */
const IMAGE_CACHE_NAMESPACE = 'mochi-image';

// Pinned on globalThis like `__mochi_config__`: compiled Svelte components each get their own bundled copy of this
// module yet must share one cache instance and the endpoint handler's resolved config.
const GLOBAL_KEY = '__mochi_image_runtime__';

export function getImageRuntime(): ImageRuntime {
  const g = globalThis as unknown as Record<string, unknown>;
  let runtime = g[GLOBAL_KEY] as ImageRuntime | undefined;
  if (!runtime) {
    const { options } = getMochiConfig();
    const resolved = resolveImageOptions(options.image as MochiImageOptions | undefined);
    // With an app database the cache lives there, shared by every instance on it; the image sweeper drives its sweep.
    const appStorage =
      !resolved.storage && options.storage
        ? new SqlStorage({ storage: options.storage, namespace: IMAGE_CACHE_NAMESPACE, maxAge: Math.max(resolved.timeToEvict, 1), purgeInterval: 0 })
        : undefined;
    runtime = {
      options: resolved,
      cache: new ImageCache({
        cacheDir: resolved.cacheDir,
        minTimeToStale: resolved.timeToStale,
        maxTimeToLive: resolved.timeToEvict,
        sizes: resolved.sizes,
        storage: resolved.storage ?? appStorage,
      }),
      appStorage,
    };
    g[GLOBAL_KEY] = runtime;
  }
  return runtime;
}

/** Release the database client an app-database image cache holds, on shutdown; the next use builds a new runtime. */
export async function closeImageRuntime(): Promise<void> {
  const g = globalThis as unknown as Record<string, unknown>;
  const runtime = g[GLOBAL_KEY] as ImageRuntime | undefined;
  if (!runtime?.appStorage) {
    return;
  }
  delete g[GLOBAL_KEY];
  runtime.cache.dispose();
  await runtime.appStorage.dispose();
}

// Each is baked into the cache instance, its sweeper, or the endpoint route at boot, so a dev entry reload can't apply it.
const BOOT_ONLY_FIELDS = ['enabled', 'cacheDir', 'storage', 'timeToStale', 'timeToEvict', 'sweepIntervalMs'] as const;

// The entry builds a new storage instance on every reload, so only a different backend class counts as a change.
function storageClass(storage: Storage | undefined): string | undefined {
  return storage?.constructor?.name;
}

// Changed boot-only fields keep their boot values, so minted URLs stay consistent with the running cache and endpoint.
export function reloadImageOptions(opts: MochiImageOptions | undefined): string[] {
  const runtime = getImageRuntime();
  const next = resolveImageOptions(opts);
  const prev = runtime.options;
  const changed = BOOT_ONLY_FIELDS.filter((field) => (field === 'storage' ? storageClass(prev.storage) !== storageClass(next.storage) : prev[field] !== next[field]));
  for (const field of BOOT_ONLY_FIELDS) {
    Object.assign(next, { [field]: prev[field] });
  }
  runtime.options = next;
  runtime.cache.setSizes(next.sizes);
  return changed;
}

/** Look up a resolved named size, or `undefined` if the name is unknown/absent. */
export function getSize(name: string | undefined, options: ResolvedImageOptions): ResolvedImageSize | undefined {
  // Object.hasOwn guards a `sizes` that arrived as a plain object literal (tests,
  // user-constructed options) against prototype-chain hits like "constructor".
  return name !== undefined && Object.hasOwn(options.sizes, name) ? options.sizes[name] : undefined;
}

export function getImageAssetPrefix(): string {
  const { options } = getMochiConfig();
  return (options.assetPrefix as string | undefined) ?? '/_mochi';
}
