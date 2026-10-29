/**
 * Typed event names for the Socket.IO gateway. Centralised so renames/refactors
 * surface as TypeScript errors instead of silent string-mismatch bugs.
 *
 * The WebRTC call events (call:ring / call:answer / webrtc:offer / webrtc:ice /
 * call:log / relay) were removed along with the voice + video feature. Chat and
 * presence are server-relayed, so they work across any network without TURN.
 */
export enum CommEvent {
  // Inbound (client → server)
  SendMessage = 'sendMessage',

  // Outbound (server → client)
  AuthError = 'auth:error',
  Presence = 'presence',
  MessageNew = 'message:new',
  MessageEcho = 'message:echo',
  RelayedEvent = 'relayed_event',
  Error = 'error',
}
