import type { BatchResponse, MulticastMessage } from 'firebase-admin/messaging';

/** Payload PushService.sendToUsers fans out to browsers and phones alike. */
export interface PushPayload {
  title: string;
  body?: string;
  tag?: string;
  url?: string;
  /** Extra string-only fields for the phone app (FCM `data` must be strings). */
  data?: Record<string, string>;
}

/** FCM caps a multicast at 500 tokens. */
export const FCM_MULTICAST_LIMIT = 500;

/**
 * Error codes that mean the token will never work again (app uninstalled,
 * token rotated, or garbage). Anything else — quota, unavailable, internal —
 * is transient and the token is kept.
 */
export const FCM_DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Build the multicast message for one chunk of tokens. */
export function buildFcmMessage(tokens: string[], payload: PushPayload): MulticastMessage {
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload.data ?? {})) {
    if (v !== undefined && v !== null) data[k] = String(v);
  }
  if (payload.url) data.url = payload.url;
  if (payload.tag) data.tag = payload.tag;

  return {
    tokens,
    notification: { title: payload.title, ...(payload.body ? { body: payload.body } : {}) },
    data,
    android: {
      priority: 'high',
      notification: { channelId: 'lms_default', ...(payload.tag ? { tag: payload.tag } : {}) },
    },
    apns: {
      payload: { aps: { sound: 'default', ...(payload.tag ? { threadId: payload.tag } : {}) } },
    },
  };
}

/**
 * Tokens FCM reported as permanently dead. `responses` is index-aligned with
 * the tokens sent, per the sendEachForMulticast contract.
 */
export function deadTokensFromResponse(tokens: string[], res: Pick<BatchResponse, 'responses'>): string[] {
  const dead: string[] = [];
  res.responses.forEach((r, i) => {
    if (!r.success && r.error && FCM_DEAD_TOKEN_CODES.has(r.error.code) && tokens[i]) dead.push(tokens[i]);
  });
  return dead;
}
