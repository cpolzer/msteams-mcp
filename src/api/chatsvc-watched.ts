/**
 * Chat Service API - Watched conversations.
 *
 * Collects new top-level channel posts, channel thread replies and chat
 * messages across a user-configured list of conversations (see
 * `utils/watch-config.ts`), and optionally @mentions from the activity feed.
 * Returns a small opaque cursor so a client-side scheduler can poll
 * repeatedly without storing per-chat history.
 */

import { forEachWithConcurrency } from './chatsvc-common.js';
import { getThreadMessages, type ThreadMessage } from './chatsvc-messaging.js';
import { getActivityFeed, type ActivityItem } from './chatsvc-activity.js';
import { truncateSnippet } from './chatsvc-new-messages.js';
import { type Result, ok, err } from '../types/result.js';
import { ErrorCode, createError, type McpError } from '../types/errors.js';
import type { WatchedConversation } from '../utils/watch-config.js';
import { CHATSVC_FETCH_CONCURRENCY, DEFAULT_ACTIVITY_LIMIT, WATCH_MAX_PAGES_PER_CONVERSATION } from '../constants.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** What kind of conversation a watched item came from. */
export type WatchedItemKind = 'post' | 'reply' | 'message' | 'mention';

/** A new message or mention in a watched conversation. */
export interface WatchedItem {
  kind: WatchedItemKind;
  conversationId: string;
  conversationName?: string;
  messageId: string;
  threadRootId?: string;
  senderName: string;
  sentAt: string;
  snippet: string;
  messageLink?: string;
}

/** Opaque resume state for {@link getWatchedUpdates}. `c` is a high-water
 * timestamp (epoch ms) per watched conversation; `m` is the mention watermark. */
export interface WatchedCursor {
  v: 1;
  c: Record<string, number>;
  m?: number;
}

/** A watched conversation, for errors and gaps. */
export interface WatchedConversationRef {
  conversationId: string;
  conversationName?: string;
}

/** A conversation that failed to update this call. */
export interface WatchedError extends WatchedConversationRef {
  code: ErrorCode;
  message: string;
}

/** Result of collecting watched updates. */
export interface WatchedUpdatesResult {
  items: WatchedItem[];
  nextAfter: string;
  truncated: boolean;
  gaps: WatchedConversationRef[];
  errors: WatchedError[];
}

/** Options for {@link getWatchedUpdates}. */
export interface GetWatchedUpdatesOptions {
  conversations: WatchedConversation[];
  after?: string;
  includeMentions?: boolean;
  includeOwn?: boolean;
  limitPerConversation?: number;
  now?: number;
}

/** Injectable API calls, for tests. */
export interface WatchedUpdatesDeps {
  getThreadMessages: typeof getThreadMessages;
  getActivityFeed: typeof getActivityFeed;
}

const DEFAULT_DEPS: WatchedUpdatesDeps = { getThreadMessages, getActivityFeed };
const DEFAULT_LIMIT_PER_CONVERSATION = 50;

// ─────────────────────────────────────────────────────────────────────────────
// Cursor
// ─────────────────────────────────────────────────────────────────────────────

/** Encodes a cursor as opaque base64url. */
export function encodeWatchedCursor(cursor: WatchedCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

/** Decodes an opaque cursor, returning null when it is not a valid v1 cursor. */
export function decodeWatchedCursor(value: string): WatchedCursor | null {
  if (!value) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object') return null;
  const raw = parsed as Record<string, unknown>;
  if (raw.v !== 1 || typeof raw.c !== 'object' || raw.c === null) return null;
  if (raw.m !== undefined && (typeof raw.m !== 'number' || !Number.isFinite(raw.m))) return null;

  const conversationMarks = raw.c as Record<string, unknown>;
  for (const mark of Object.values(conversationMarks)) {
    if (typeof mark !== 'number' || !Number.isFinite(mark)) return null;
  }

  return { v: 1, c: conversationMarks as Record<string, number>, m: raw.m as number | undefined };
}

// ─────────────────────────────────────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────────────────────────────────────

function isAuthError(code: ErrorCode): boolean {
  return code === ErrorCode.AUTH_REQUIRED || code === ErrorCode.AUTH_EXPIRED;
}

function itemKind(conversationId: string, message: ThreadMessage): WatchedItemKind {
  if (message.isThreadReply) return 'reply';
  return conversationId.endsWith('@thread.tacv2') ? 'post' : 'message';
}

function toWatchedItem(watch: WatchedConversation, message: ThreadMessage): WatchedItem {
  return {
    kind: itemKind(watch.conversationId, message),
    conversationId: watch.conversationId,
    conversationName: watch.name,
    messageId: message.id,
    threadRootId: message.isThreadReply ? message.threadRootId : undefined,
    senderName: message.sender.displayName ?? '',
    sentAt: message.timestamp,
    snippet: truncateSnippet(message.content),
    messageLink: message.messageLink,
  };
}

/** Result of paging one known conversation forward from its watermark. */
interface WalkResult {
  messages: ThreadMessage[];
  newWatermark: number;
  gap: boolean;
  error?: McpError;
}

/**
 * Pages a known conversation forward from `watermark`, following older-page
 * links (chatsvc can return its newest page first even with `startTime`)
 * until a page reaches the watermark or the page cap is hit.
 */
async function walkConversation(
  conversationId: string,
  watermark: number,
  limit: number,
  deps: WatchedUpdatesDeps
): Promise<WalkResult> {
  const collected: ThreadMessage[] = [];
  let cursor: string | undefined;
  let pages = 0;
  let reachedWatermark = false;
  let gap = false;

  for (;;) {
    pages++;
    const response = cursor
      ? await deps.getThreadMessages(conversationId, { cursor, limit })
      : await deps.getThreadMessages(conversationId, { startTime: watermark, limit });

    if (!response.ok) {
      return { messages: [], newWatermark: watermark, gap: false, error: response.error };
    }

    for (const message of response.value.messages) {
      if (Date.parse(message.timestamp) <= watermark) {
        reachedWatermark = true;
      } else {
        collected.push(message);
      }
    }

    if (reachedWatermark) {
      // The page that reached the watermark still offered an older page: Teams
      // does not guarantee no new messages sit beyond it (an old thread root
      // can appear on the newest page), so this is reported as a possible gap
      // rather than silently trusting the stop.
      if (response.value.olderCursor) gap = true;
      break;
    }
    if (!response.value.olderCursor) break;
    if (pages === WATCH_MAX_PAGES_PER_CONVERSATION) {
      gap = true;
      break;
    }
    cursor = response.value.olderCursor;
  }

  const newWatermark = collected.length
    ? Math.max(watermark, ...collected.map(m => Date.parse(m.timestamp)))
    : watermark;

  return { messages: collected, newWatermark, gap };
}

// ─────────────────────────────────────────────────────────────────────────────
// Orchestration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns new posts, replies and chat messages in the configured watch list
 * since the previous call, and optionally new @mentions from anywhere.
 */
export async function getWatchedUpdates(
  options: GetWatchedUpdatesOptions,
  deps: WatchedUpdatesDeps = DEFAULT_DEPS
): Promise<Result<WatchedUpdatesResult>> {
  const now = options.now ?? Date.now();
  const limitPerConversation = options.limitPerConversation ?? DEFAULT_LIMIT_PER_CONVERSATION;
  const includeMentions = options.includeMentions ?? false;
  const includeOwn = options.includeOwn ?? false;

  let cursor: WatchedCursor;
  if (options.after) {
    const decoded = decodeWatchedCursor(options.after);
    if (!decoded) {
      return err(createError(ErrorCode.INVALID_INPUT, 'The after cursor is not a valid watch cursor.', {
        suggestions: ['Omit after to restart the watch from now.'],
      }));
    }
    cursor = decoded;
  } else {
    cursor = { v: 1, c: {} };
  }

  const items: WatchedItem[] = [];
  const gaps: WatchedConversationRef[] = [];
  const errors: WatchedError[] = [];
  const newConversationMarks: Record<string, number> = {};
  let authError: McpError | undefined;

  await forEachWithConcurrency(options.conversations, CHATSVC_FETCH_CONCURRENCY, async (watch) => {
    const existingWatermark = cursor.c[watch.conversationId];

    if (existingWatermark === undefined) {
      const response = await deps.getThreadMessages(watch.conversationId, { limit: limitPerConversation });
      if (!response.ok) {
        if (isAuthError(response.error.code)) {
          authError = response.error;
          return;
        }
        errors.push({
          conversationId: watch.conversationId,
          conversationName: watch.name,
          code: response.error.code,
          message: response.error.message,
        });
        return;
      }
      const timestamps = response.value.messages.map(m => Date.parse(m.timestamp));
      newConversationMarks[watch.conversationId] = timestamps.length ? Math.max(...timestamps) : now;
      return;
    }

    const walk = await walkConversation(watch.conversationId, existingWatermark, limitPerConversation, deps);
    if (walk.error) {
      if (isAuthError(walk.error.code)) {
        authError = walk.error;
        return;
      }
      errors.push({
        conversationId: watch.conversationId,
        conversationName: watch.name,
        code: walk.error.code,
        message: walk.error.message,
      });
      newConversationMarks[watch.conversationId] = existingWatermark;
      return;
    }

    newConversationMarks[watch.conversationId] = walk.newWatermark;
    if (walk.gap) gaps.push({ conversationId: watch.conversationId, conversationName: watch.name });

    for (const message of walk.messages) {
      if (!includeOwn && message.isFromMe) continue;
      items.push(toWatchedItem(watch, message));
    }
  });

  if (authError) return err(authError);

  let mentionWatermark = cursor.m;
  if (includeMentions) {
    const activityResult = await deps.getActivityFeed({ limit: DEFAULT_ACTIVITY_LIMIT });
    if (!activityResult.ok) {
      if (isAuthError(activityResult.error.code)) return err(activityResult.error);
      errors.push({ conversationId: 'activity-feed', code: activityResult.error.code, message: activityResult.error.message });
    } else {
      const activities = activityResult.value.activities;
      const timestamps = activities.map(a => Date.parse(a.timestamp));
      const newestActivity = timestamps.length ? Math.max(...timestamps) : undefined;

      if (cursor.m === undefined) {
        mentionWatermark = newestActivity ?? now;
      } else {
        const seenMessageIds = new Set(items.map(i => i.messageId));
        for (const activity of activities) {
          if (activity.type !== 'mention' || !activity.id || !activity.conversationId) continue;
          if (Date.parse(activity.timestamp) <= cursor.m) continue;
          if (seenMessageIds.has(activity.id)) continue;
          items.push(toMentionItem(activity));
        }
        mentionWatermark = Math.max(cursor.m, newestActivity ?? cursor.m);
      }
    }
  }

  items.sort((a, b) => Date.parse(a.sentAt) - Date.parse(b.sentAt));

  const nextConversationMarks: Record<string, number> = {};
  for (const watch of options.conversations) {
    if (watch.conversationId in newConversationMarks) {
      nextConversationMarks[watch.conversationId] = newConversationMarks[watch.conversationId];
    } else if (watch.conversationId in cursor.c) {
      nextConversationMarks[watch.conversationId] = cursor.c[watch.conversationId];
    }
  }

  const nextCursor: WatchedCursor = {
    v: 1,
    c: nextConversationMarks,
    ...(mentionWatermark !== undefined ? { m: mentionWatermark } : {}),
  };

  return ok({
    items,
    nextAfter: encodeWatchedCursor(nextCursor),
    truncated: gaps.length > 0,
    gaps,
    errors,
  });
}

/** Maps an activity feed mention to a watched item. */
function toMentionItem(activity: ActivityItem): WatchedItem {
  return {
    kind: 'mention',
    conversationId: activity.conversationId ?? '',
    conversationName: undefined,
    messageId: activity.id,
    threadRootId: undefined,
    senderName: activity.sender.displayName ?? '',
    sentAt: activity.timestamp,
    snippet: truncateSnippet(activity.content),
    messageLink: activity.activityLink,
  };
}

// isFromUser is re-exported for callers that need direct access to own-message detection.
