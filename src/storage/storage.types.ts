/**
 * Pluggable object-storage interface — same contract whether the backend is
 * the one streaming bytes to disk or the browser uploads directly to S3.
 *
 * Why pluggable: dev + single-node deployments use `LocalStorageProvider`
 * (no external dependency, files live under `./uploads/`); production with
 * multiple backend instances or cloud-native infra uses `S3StorageProvider`.
 * The active implementation is picked at boot from `STORAGE_PROVIDER` env.
 *
 * Why an interface, not just "always S3": forcing every dev environment to
 * provision an S3 bucket is friction. Local fallback keeps `npm run start:dev`
 * working out of the box. The interface ensures consumer code is identical
 * across both modes — flip a single env var to migrate.
 *
 * What the DB stores: STORAGE KEYS, not URLs. Read URLs are signed and short-
 * lived (presigned in S3 mode, JWT-signed-query-string in local mode). That
 * way URLs can't leak indefinitely and we can migrate storage backends by
 * copying objects + flipping env, without DB rewrites.
 */
export interface StorageProvider {
    /** Provider identity — useful for logs and feature flags. */
    readonly name: 'local' | 's3';

    /**
     * Write a buffer to the underlying store. Returns the canonical key
     * (caller-supplied or provider-derived if `key` was empty).
     * Multer-buffered uploads go through this path.
     */
    putObject(key: string, buffer: Buffer, contentType: string): Promise<{ key: string }>;

    /**
     * Generate a time-limited read URL for the object. In S3, this is a
     * presigned GET URL. In local, this is `/api/storage/serve/<key>?sig=...`
     * where the sig is a short-lived JWT signature.
     *
     * Default expiry: 5 minutes. Callers showing an image gallery should
     * either refresh periodically or generate URLs on-demand per render.
     */
    getReadUrl(key: string, expiresSec?: number): Promise<string>;

    /**
     * Best-effort delete. Doesn't throw if the object no longer exists —
     * deleting a missing object is the same as the desired end state.
     */
    deleteObject(key: string): Promise<void>;

    /**
     * Open a stored object for streaming back to a client. Null when there is
     * no such object (a DB row can outlive its file) — callers answer 404.
     */
    readObject(key: string): Promise<{ stream: NodeJS.ReadableStream; contentType?: string; size?: number } | null>;

    /** Does the object exist? Used by the one-time move of old files into S3. */
    exists(key: string): Promise<boolean>;

    /**
     * Build a unique storage key under the given logical prefix.
     * Format: `<prefix>/<random-uuid>.<extension>`.
     * Prefix is provider-agnostic: in S3 it's the object key prefix, in
     * local mode it becomes a sub-folder of `./uploads/`.
     */
    generateKey(prefix: string, extension: string): string;
}

/**
 * Local-storage signed-URL claim. Embedded inside the JWT used to gate
 * `GET /api/storage/serve/<key>` reads.
 */
export interface LocalStorageSignedClaim {
    /** Storage key being granted. */
    k: string;
    /** Expiry in epoch seconds. */
    exp: number;
}
