import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, statSync } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";

export interface DownloadableModel {
  file: string;
  url: string;
  mirror?: string;
  sha256: string;
  bytes: number;
}

export function hasCachedEmbeddingModel(model: DownloadableModel, directory: string): boolean {
  if (!/^[a-z0-9_-]+\.gguf$/i.test(model.file) || !/^[a-f0-9]{64}$/.test(model.sha256)) return false;
  const info = statSync(join(directory, `${model.sha256}-${model.file}`), { throwIfNoEntry: false });
  return !!info?.isFile() && info.size === model.bytes;
}

export async function cachedEmbeddingModel(
  model: DownloadableModel, directory: string, existing: string | undefined, shutdown: AbortSignal,
): Promise<string> {
  const urls = [model.url, model.mirror].filter((value): value is string => !!value).map(value => new URL(value));
  if (!urls.length || urls.some(url => url.protocol !== "https:" || url.username || url.password) || !/^[a-z0-9_-]+\.gguf$/i.test(model.file)
    || basename(model.file) !== model.file || !/^[a-f0-9]{64}$/.test(model.sha256)
    || !Number.isSafeInteger(model.bytes) || model.bytes <= 0 || model.bytes > 2_000_000_000) {
    throw new Error("Invalid embedding model manifest");
  }
  const path = join(directory, `${model.sha256}-${model.file}`);
  const verify = async (candidate: string) => {
    const info = await stat(candidate).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!info?.isFile() || info.size !== model.bytes) return false;
    const digest = createHash("sha256");
    for await (const bytes of createReadStream(candidate, { signal: shutdown })) digest.update(bytes);
    return digest.digest("hex") === model.sha256;
  };
  if (existing) {
    if (await verify(existing)) return existing;
    throw new Error("Configured embedding model does not match the package checksum");
  }
  if (await verify(path)) return path;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(15 * 60_000)]);
  for (const url of urls) {
    try {
      await download(url, model, path, signal);
      return path;
    } catch (error) {
      if (signal.aborted || url === urls.at(-1)) throw error;
    }
  }
  throw new Error("No embedding model source is available");
}

async function download(url: URL, model: DownloadableModel, path: string, signal: AbortSignal): Promise<void> {
  const partial = path + "." + randomUUID() + ".partial";
  try {
    const connection = new AbortController();
    const timeout = setTimeout(() => connection.abort(), 20_000);
    const response = await fetch(url, { signal: AbortSignal.any([signal, connection.signal]) })
      .finally(() => clearTimeout(timeout));
    if (!response.ok || !response.body || new URL(response.url).protocol !== "https:") {
      await response.body?.cancel();
      throw new Error(`Embedding model download unavailable (HTTP ${response.status})`);
    }
    let bytes = 0;
    const digest = createHash("sha256");
    const verifyStream = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > model.bytes) return callback(new Error("Embedding model download exceeded its expected size"));
        digest.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), verifyStream,
      createWriteStream(partial, { mode: 0o600, flags: "wx" }), { signal });
    if (bytes !== model.bytes || digest.digest("hex") !== model.sha256) {
      throw new Error("Embedding model download checksum or size did not match");
    }
    await rename(partial, path);
  } finally {
    await unlink(partial).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}
