import { Injectable } from '@nestjs/common';

/**
 * In-memory presence for the WebSocket gateway.
 *
 * Pure data service — no Socket.IO awareness. Handlers query this for "who is
 * online"; the gateway does the actual emitting based on that state.
 *
 * Call-room state used to live here too and went with the voice/video feature.
 *
 * Lives in-process, so a multi-instance deploy sees only the users attached to
 * its own replica. That is fine for the two things presence drives (the online
 * dot, and deciding whether to leave an offline notification) — worst case a
 * user connected elsewhere gets a notification for a message they also saw
 * live, which is the harmless direction to be wrong in.
 */
@Injectable()
export class PresenceService {

  // userId -> every socket that user currently has open. This MUST be a set,
  // not a single socket id: with a 1:1 map, opening a second tab replaced the
  // first, and closing that second tab then marked the user offline while the
  // original tab was still connected.
  private userSockets = new Map<string, Set<string>>();
  private socketUsers = new Map<string, string>();

  // ---- Presence ----

  registerUser(userId: string, socketId: string): void {
    const sockets = this.userSockets.get(userId) ?? new Set<string>();
    sockets.add(socketId);
    this.userSockets.set(userId, sockets);
    this.socketUsers.set(socketId, userId);
  }

  /**
   * Drop a socket. `wasActive` now means "that was this user's LAST socket, so
   * they are genuinely offline" — the caller uses it to broadcast `offline`,
   * flip isOnline, and tear down call rooms. While any other tab/device is
   * still connected it comes back false, so none of that cleanup runs.
   */
  unregisterSocket(socketId: string): { userId: string; wasActive: boolean } | null {
    const userId = this.socketUsers.get(socketId);
    if (!userId) return null;
    this.socketUsers.delete(socketId);
    const sockets = this.userSockets.get(userId);
    sockets?.delete(socketId);
    const wasActive = !sockets || sockets.size === 0;
    if (wasActive) {
      this.userSockets.delete(userId);
    }
    return { userId, wasActive };
  }

  /**
   * Socket.IO room that carries everything addressed to this user.
   *
   * Emitting to a ROOM rather than a socket id is what makes delivery work
   * across replicas: the Redis adapter routes a room emit to whichever replica
   * holds the member sockets. It also means every tab/device a user has open
   * receives the event, instead of only the most recent socket.
   *
   * Emitting to a room nobody has joined is a harmless no-op — the same
   * outcome as the old "no socket id, skip the emit" branch.
   */
  static userRoom(userId: string): string {
    return `u:${userId}`;
  }

  userRoom(userId: string): string {
    return PresenceService.userRoom(userId);
  }

  /** True while this user has at least one socket open on this replica. */
  isConnected(userId: string): boolean {
    return (this.userSockets.get(userId)?.size ?? 0) > 0;
  }

  getUserIdFor(socketId: string): string | undefined {
    return this.socketUsers.get(socketId);
  }

}
