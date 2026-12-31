/**
 * Saves the issue sync state outside the process, so a cold start (Lambda scales to zero when idle) reads only what
 * changed instead of every issue. Without MC_CACHE_BUCKET nothing is saved and every cold start reads everything.
 * Failures are logged and ignored: the cache only makes loads faster, it is never the source of truth.
 */
import { gunzipSync, gzipSync } from 'node:zlib';

export interface SnapshotStore {
  get(key: string): Promise<unknown | null>;
  put(key: string, value: unknown): Promise<void>;
}

/** Gzipped JSON objects under `cache/` in an S3 bucket. */
export function s3Store(bucket: string, prefix = 'cache/'): SnapshotStore {
  const client = import('@aws-sdk/client-s3').then((m) => ({ m, s3: new m.S3Client({}) }));
  return {
    async get(key) {
      const { m, s3 } = await client;
      try {
        const out = await s3.send(new m.GetObjectCommand({ Bucket: bucket, Key: prefix + key }));
        const bytes = await out.Body?.transformToByteArray();
        return bytes ? JSON.parse(gunzipSync(bytes).toString('utf8')) : null;
      } catch (e) {
        if ((e as { name?: string }).name === 'NoSuchKey') return null;
        throw e;
      }
    },
    async put(key, value) {
      const { m, s3 } = await client;
      await s3.send(new m.PutObjectCommand({
        Bucket: bucket, Key: prefix + key, Body: gzipSync(JSON.stringify(value)),
        ContentType: 'application/json', ContentEncoding: 'gzip',
      }));
    },
  };
}

/** The object key for a repository's Release speed history. */
export const speedKey = (repo: string) => `${repo.replaceAll('/', '__')}__speed.json.gz`;

/** The object key for a repository's snapshot. */
export const snapshotKey = (repo: string) => `${repo.replaceAll('/', '__')}.json.gz`;
