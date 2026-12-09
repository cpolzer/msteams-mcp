/**
 * Unit tests for getWatchedUpdates: collecting new posts, replies, chat
 * messages and (optionally) mentions across the configured watch list.
 */

import { describe, it, expect, vi } from 'vitest';
import { ok, err } from '../types/result.js';
import { ErrorCode, createError } from '../types/errors.js';
import type { WatchedConversation } from '../utils/watch-config.js';
import type { ThreadMessage, GetThreadResult } from './chatsvc-messaging.js';
import type { ActivityItem } from './chatsvc-activity.js';
import {
  encodeWatchedCursor,
  decodeWatchedCursor,
  getWatchedUpdates,
  type WatchedCursor,
  type WatchedUpdatesDeps,
} from './chatsvc-watched.js';

const CHANNEL = '19:abc@thread.tacv2';
const CHAT = '19:chat@thread.v2';

const message = (overrides: Partial<ThreadMessage> = {}): ThreadMessage => ({
  id: overrides.id ?? '1',
  content: 'hello',
  contentType: 'Text',
  sender: { mri: '8:orgid:other', displayName: 'Other Person' },
  timestamp: '2026-01-01T00:00:01.000Z',
  conversationId: CHANNEL,
  isFromMe: false,
  ...overrides,
});

const threadResult = (messages: ThreadMessage[], olderCursor?: string): GetThreadResult => ({
  conversationId: CHANNEL,
  messages,
  olderCursor,
});

function makeDeps(
  getThreadMessagesImpl: WatchedUpdatesDeps['getThreadMessages'],
  getActivityFeedImpl?: WatchedUpdatesDeps['getActivityFeed']
): WatchedUpdatesDeps {
  return {
    getThreadMessages: vi.fn(getThreadMessagesImpl),
    getActivityFeed: vi.fn(getActivityFeedImpl ?? (async () => ok({ activities: [], syncState: undefined }))),
  };
}

describe('watched cursor codec', () => {
  it('round-trips a cursor', () => {
    const cursor: WatchedCursor = { v: 1, c: { [CHANNEL]: 1700000000000 }, m: 1700000000000 };
    expect(decodeWatchedCursor(encodeWatchedCursor(cursor))).toEqual(cursor);
  });

  it('returns null for garbage and for an unsupported version', () => {
    expect(decodeWatchedCursor('garbage')).toBeNull();
    const bad = Buffer.from(JSON.stringify({ v: 2, c: {} }), 'utf8').toString('base64url');
    expect(decodeWatchedCursor(bad)).toBeNull();
  });

  it('returns null when a conversation watermark is not a finite number', () => {
    const nonNumeric = Buffer.from(JSON.stringify({ v: 1, c: { [CHANNEL]: 'not-a-number' } }), 'utf8').toString(
      'base64url'
    );
    expect(decodeWatchedCursor(nonNumeric)).toBeNull();

    const notFinite = Buffer.from(JSON.stringify({ v: 1, c: { [CHANNEL]: Number.POSITIVE_INFINITY } }), 'utf8').toString(
      'base64url'
    );
    expect(decodeWatchedCursor(notFinite)).toBeNull();
  });

  it('returns null when the mention watermark is not a finite number', () => {
    const bad = Buffer.from(JSON.stringify({ v: 1, c: {}, m: 'not-a-number' }), 'utf8').toString('base64url');
    expect(decodeWatchedCursor(bad)).toBeNull();
  });
});

describe('getWatchedUpdates', () => {
  const conversations: WatchedConversation[] = [{ conversationId: CHANNEL, name: 'My Channel' }];

  it('bootstraps on the first call: no items, cursor set to the newest message', async () => {
    const now = new Date('2026-01-02T00:00:00.000Z').getTime();
    const deps = makeDeps(async (id, options) => {
      expect(id).toBe(CHANNEL);
      expect(options).toEqual({ limit: 50 });
      return ok(threadResult([message({ timestamp: '2026-01-01T00:00:05.000Z' })]));
    });

    const result = await getWatchedUpdates({ conversations, now }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toEqual([]);
    const cursor = decodeWatchedCursor(result.value.nextAfter);
    expect(cursor?.c[CHANNEL]).toBe(new Date('2026-01-01T00:00:05.000Z').getTime());
  });

  it('bootstraps from the newest of a full page, so an old root returned alongside it cannot seed too early', async () => {
    const deps = makeDeps(async (_id, _options) =>
      ok(
        threadResult([
          message({ id: 'old-root', timestamp: '2025-06-01T00:00:00.000Z' }),
          message({ id: 'new', timestamp: '2026-01-01T00:00:05.000Z' }),
        ])
      )
    );

    const result = await getWatchedUpdates({ conversations, limitPerConversation: 20 }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deps.getThreadMessages).toHaveBeenCalledWith(CHANNEL, { limit: 20 });
    const cursor = decodeWatchedCursor(result.value.nextAfter);
    expect(cursor?.c[CHANNEL]).toBe(new Date('2026-01-01T00:00:05.000Z').getTime());
  });

  it('bootstraps an empty conversation to now', async () => {
    const now = new Date('2026-01-02T00:00:00.000Z').getTime();
    const deps = makeDeps(async () => ok(threadResult([])));

    const result = await getWatchedUpdates({ conversations, now }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const cursor = decodeWatchedCursor(result.value.nextAfter);
    expect(cursor?.c[CHANNEL]).toBe(now);
  });

  it('returns new posts and replies oldest first, with a reply flagged and linked to its root', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });

    const deps = makeDeps(async (id, options) => {
      expect(options).toEqual({ startTime: wm, limit: 50 });
      return ok(
        threadResult([
          message({ id: '2', timestamp: '2026-01-01T00:00:02.000Z', isThreadReply: true, threadRootId: 'root' }),
          message({ id: '1', timestamp: '2026-01-01T00:00:01.000Z' }),
        ])
      );
    });

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toEqual([
      {
        kind: 'post',
        conversationId: CHANNEL,
        conversationName: 'My Channel',
        messageId: '1',
        threadRootId: undefined,
        senderName: 'Other Person',
        sentAt: '2026-01-01T00:00:01.000Z',
        snippet: 'hello',
        messageLink: undefined,
      },
      {
        kind: 'reply',
        conversationId: CHANNEL,
        conversationName: 'My Channel',
        messageId: '2',
        threadRootId: 'root',
        senderName: 'Other Person',
        sentAt: '2026-01-01T00:00:02.000Z',
        snippet: 'hello',
        messageLink: undefined,
      },
    ]);
    const cursor = decodeWatchedCursor(result.value.nextAfter);
    expect(cursor?.c[CHANNEL]).toBe(new Date('2026-01-01T00:00:02.000Z').getTime());
  });

  it('returns a chat message with kind "message"', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHAT]: wm } });
    const chatConversations: WatchedConversation[] = [{ conversationId: CHAT }];
    const deps = makeDeps(async () =>
      ok({
        conversationId: CHAT,
        messages: [message({ id: '1', conversationId: CHAT, timestamp: '2026-01-01T00:00:01.000Z' })],
      })
    );

    const result = await getWatchedUpdates({ conversations: chatConversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items[0].kind).toBe('message');
  });

  it('excludes the user\'s own messages by default, includes them with includeOwn, and still advances the watermark', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const deps = makeDeps(async () =>
      ok(threadResult([message({ id: '1', timestamp: '2026-01-01T00:00:01.000Z', isFromMe: true })]))
    );

    const excluded = await getWatchedUpdates({ conversations, after }, deps);
    expect(excluded.ok).toBe(true);
    if (!excluded.ok) return;
    expect(excluded.value.items).toEqual([]);
    expect(decodeWatchedCursor(excluded.value.nextAfter)?.c[CHANNEL]).toBe(
      new Date('2026-01-01T00:00:01.000Z').getTime()
    );

    const included = await getWatchedUpdates({ conversations, after, includeOwn: true }, deps);
    expect(included.ok).toBe(true);
    if (!included.ok) return;
    expect(included.value.items).toHaveLength(1);
  });

  it('walks older pages during a burst and stops once it reaches the watermark', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const calls: unknown[] = [];
    const deps = makeDeps(async (_id, options = {}) => {
      calls.push(options);
      if (!options.cursor) {
        return ok(
          threadResult(
            [message({ id: '2', timestamp: '2026-01-01T00:00:02.000Z' })],
            'p2'
          )
        );
      }
      expect(options).toEqual({ cursor: 'p2', limit: 50 });
      return ok(threadResult([message({ id: '1', timestamp: wm === 0 ? '1970-01-01T00:00:00.000Z' : new Date(wm).toISOString() })]));
    });

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toHaveLength(2);
    expect(result.value.items.map(i => i.messageId)).toEqual(['2']);
    expect(result.value.gaps).toEqual([]);
    expect(result.value.truncated).toBe(false);
  });

  it('stops the page walk when a page holds an old root alongside new replies, without fetching further', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const deps = makeDeps(async () =>
      ok(
        threadResult(
          [
            message({ id: '2', timestamp: '2026-01-01T00:00:02.000Z', isThreadReply: true, threadRootId: 'root' }),
            message({ id: 'root', timestamp: '2025-06-01T00:00:00.000Z' }),
          ],
          'p2'
        )
      )
    );

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deps.getThreadMessages).toHaveBeenCalledTimes(1);
    expect(result.value.items.map(i => i.messageId)).toEqual(['2']);
    expect(result.value.gaps).toEqual([{ conversationId: CHANNEL, conversationName: 'My Channel' }]);
    expect(result.value.truncated).toBe(true);
  });

  it('does not report a gap when the page that reaches the watermark has no older link', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const deps = makeDeps(async () =>
      ok(threadResult([message({ id: '1', timestamp: '2026-01-01T00:00:01.000Z' })]))
    );

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.gaps).toEqual([]);
    expect(result.value.truncated).toBe(false);
  });

  it('reports a gap and stops after the page cap when every page is newer than the watermark', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    let call = 0;
    const deps = makeDeps(async () => {
      call++;
      return ok(
        threadResult(
          [message({ id: String(call), timestamp: new Date(wm + call * 1000).toISOString() })],
          `p${call + 1}`
        )
      );
    });

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deps.getThreadMessages).toHaveBeenCalledTimes(5);
    expect(result.value.gaps).toEqual([{ conversationId: CHANNEL, conversationName: 'My Channel' }]);
    expect(result.value.truncated).toBe(true);
    expect(decodeWatchedCursor(result.value.nextAfter)?.c[CHANNEL]).toBe(wm + 5000);
  });

  it('drops a removed conversation from the cursor and bootstraps a newly added one', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { '19:old@thread.tacv2': wm } });
    const newConversations: WatchedConversation[] = [{ conversationId: '19:new@thread.tacv2' }];
    const deps = makeDeps(async (id, options) => {
      expect(id).toBe('19:new@thread.tacv2');
      expect(options).toEqual({ limit: 50 });
      return ok({ conversationId: id, messages: [] });
    });

    const result = await getWatchedUpdates({ conversations: newConversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const cursor = decodeWatchedCursor(result.value.nextAfter);
    expect(cursor?.c).toEqual({ '19:new@thread.tacv2': expect.any(Number) });
  });

  it('reports a non-auth error per conversation and keeps its watermark, while other conversations still return', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const twoConversations: WatchedConversation[] = [
      { conversationId: CHANNEL },
      { conversationId: CHAT },
    ];
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm, [CHAT]: wm } });
    const deps = makeDeps(async id => {
      if (id === CHANNEL) return err(createError(ErrorCode.API_ERROR, 'boom'));
      return ok({ conversationId: CHAT, messages: [message({ id: '1', conversationId: CHAT, timestamp: '2026-01-01T00:00:01.000Z' })] });
    });

    const result = await getWatchedUpdates({ conversations: twoConversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.errors).toEqual([{ conversationId: CHANNEL, conversationName: undefined, code: ErrorCode.API_ERROR, message: 'boom' }]);
    expect(decodeWatchedCursor(result.value.nextAfter)?.c[CHANNEL]).toBe(wm);
    expect(result.value.items.map(i => i.conversationId)).toEqual([CHAT]);
  });

  it('fails the whole call when any conversation returns an auth error', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const deps = makeDeps(async () => err(createError(ErrorCode.AUTH_EXPIRED, 'expired')));

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(ErrorCode.AUTH_EXPIRED);
  });

  it('bootstraps the mention watermark on first use without returning mentions', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm } });
    const activity: ActivityItem = {
      id: 'a1',
      type: 'mention',
      content: 'you were mentioned',
      contentType: 'Text',
      sender: { mri: '8:orgid:other' },
      timestamp: '2026-01-01T00:00:03.000Z',
      conversationId: 'nr:system:clump:Mentions',
    };
    const deps = makeDeps(
      async () => ok(threadResult([])),
      async () => ok({ activities: [activity], syncState: 'sync1' })
    );

    const result = await getWatchedUpdates({ conversations, after, includeMentions: true }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.items).toEqual([]);
    expect(decodeWatchedCursor(result.value.nextAfter)?.m).toBe(new Date('2026-01-01T00:00:03.000Z').getTime());
  });

  it('returns only new mentions once the mention watermark is set, deduping against watched items', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const mWatermark = new Date('2026-01-01T00:00:01.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm }, m: mWatermark });
    const mention: ActivityItem = {
      id: 'a2',
      type: 'mention',
      content: 'ping',
      contentType: 'Text',
      sender: { mri: '8:orgid:other', displayName: 'Other Person' },
      timestamp: '2026-01-01T00:00:02.000Z',
      conversationId: 'nr:system:clump:Mentions',
      activityLink: 'https://teams.microsoft.com/l/message/x',
    };
    const oldMention: ActivityItem = { ...mention, id: 'a0', timestamp: '2026-01-01T00:00:00.500Z' };
    const alreadySeen: ActivityItem = { ...mention, id: '1', type: 'mention' };
    const reaction: ActivityItem = { ...mention, id: 'a3', type: 'reaction' };

    const deps = makeDeps(
      async () => ok(threadResult([message({ id: '1', timestamp: '2026-01-01T00:00:02.500Z' })])),
      async () => ok({ activities: [mention, oldMention, alreadySeen, reaction], syncState: 'sync2' })
    );

    const result = await getWatchedUpdates({ conversations, after, includeMentions: true }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const mentions = result.value.items.filter(i => i.kind === 'mention');
    expect(mentions).toEqual([
      {
        kind: 'mention',
        conversationId: 'nr:system:clump:Mentions',
        conversationName: undefined,
        messageId: 'a2',
        threadRootId: undefined,
        senderName: 'Other Person',
        sentAt: '2026-01-01T00:00:02.000Z',
        snippet: 'ping',
        messageLink: 'https://teams.microsoft.com/l/message/x',
      },
    ]);
  });

  it('never calls getActivityFeed and keeps the incoming mention watermark when includeMentions is false', async () => {
    const wm = new Date('2026-01-01T00:00:00.000Z').getTime();
    const mWatermark = new Date('2026-01-01T00:00:01.000Z').getTime();
    const after = encodeWatchedCursor({ v: 1, c: { [CHANNEL]: wm }, m: mWatermark });
    const deps = makeDeps(async () => ok(threadResult([])));

    const result = await getWatchedUpdates({ conversations, after }, deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(deps.getActivityFeed).not.toHaveBeenCalled();
    expect(decodeWatchedCursor(result.value.nextAfter)?.m).toBe(mWatermark);
  });

  it('rejects an invalid after cursor', async () => {
    const deps = makeDeps(async () => ok(threadResult([])));
    const result = await getWatchedUpdates({ conversations, after: 'not-a-cursor' }, deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(ErrorCode.INVALID_INPUT);
    expect(result.error.suggestions?.some(s => /after/i.test(s))).toBe(true);
  });
});
