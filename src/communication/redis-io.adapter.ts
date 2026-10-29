import { INestApplicationContext, Logger } from '@nestjs/common';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';

/**
 * Socket.IO adapter backed by Redis pub/sub.
 *
 * Without this, every Socket.IO server keeps its rooms in process memory, so
 * with more than one backend replica a `server.to(room).emit(...)` only ever
 * reaches the clients attached to THAT replica — chat messages, call signalling
 * and notifications silently vanish between users on different replicas.
 *
 * Enabled only when REDIS_URL is set. Single-replica deployments (the default)
 * keep the stock in-memory adapter and behave exactly as before, so this adds
 * no dependency and no latency unless you actually scale out.
 */
export class RedisIoAdapter extends IoAdapter {
  private static readonly logger = new Logger(RedisIoAdapter.name);
  private adapterConstructor?: ReturnType<typeof createAdapter>;

  constructor(app: INestApplicationContext) {
    super(app);
  }

  /**
   * Connect the pub/sub client pair. Returns false if Redis is unreachable so
   * the caller can fall back to the in-memory adapter rather than refusing to
   * boot — a broken cache must never take the whole API down.
   */
  async connect(url: string): Promise<boolean> {
    try {
      const pubClient = createClient({ url });
      const subClient = pubClient.duplicate();
      // Log and swallow post-connect errors; the clients auto-reconnect.
      pubClient.on('error', (e) => RedisIoAdapter.logger.error(`Redis pub error: ${e?.message || e}`));
      subClient.on('error', (e) => RedisIoAdapter.logger.error(`Redis sub error: ${e?.message || e}`));
      await Promise.all([pubClient.connect(), subClient.connect()]);
      this.adapterConstructor = createAdapter(pubClient, subClient);
      RedisIoAdapter.logger.log('Socket.IO Redis adapter connected — multi-replica messaging enabled.');
      return true;
    } catch (e: any) {
      RedisIoAdapter.logger.error(
        `Could not connect the Socket.IO Redis adapter (${e?.message || e}). ` +
        'Falling back to the in-memory adapter — safe on a single replica, but ' +
        'messages will NOT cross replicas if more than one is running.',
      );
      return false;
    }
  }

  createIOServer(port: number, options?: ServerOptions): any {
    const server = super.createIOServer(port, options);
    if (this.adapterConstructor) server.adapter(this.adapterConstructor);
    return server;
  }
}
