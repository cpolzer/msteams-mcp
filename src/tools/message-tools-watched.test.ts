import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getWatchedUpdates } from '../api/chatsvc-watched.js';
import { ok, err } from '../types/result.js';
import { ErrorCode, createError } from '../types/errors.js';
import { getWatchedUpdatesTool, GetWatchedUpdatesInputSchema, messageTools } from './message-tools.js';

vi.mock('../api/chatsvc-watched.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../api/chatsvc-watched.js')>()),
  getWatchedUpdates: vi.fn(),
}));

function run(input: Record<string, unknown> = {}) {
  return getWatchedUpdatesTool.handler(GetWatchedUpdatesInputSchema.parse(input));
}

const ORIGINAL_ENV = process.env.TEAMS_WATCH;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  if (ORIGINAL_ENV === undefined) delete process.env.TEAMS_WATCH;
  else process.env.TEAMS_WATCH = ORIGINAL_ENV;
});

describe('teams_get_watched_updates', () => {
  it('rejects when TEAMS_WATCH is unset', async () => {
    delete process.env.TEAMS_WATCH;
    const result = await run();
    expect(result).toMatchObject({ success: false, error: { code: ErrorCode.INVALID_INPUT } });
    expect(result.success === false && result.error.suggestions?.some(s => s.includes('TEAMS_WATCH'))).toBe(true);
    expect(getWatchedUpdates).not.toHaveBeenCalled();
  });

  it('rejects when TEAMS_WATCH has no valid entry', async () => {
    process.env.TEAMS_WATCH = 'not-an-id';
    const result = await run();
    expect(result).toMatchObject({ success: false, error: { code: ErrorCode.INVALID_INPUT } });
    expect(result.success === false && result.error.message).toContain('not-an-id');
    expect(getWatchedUpdates).not.toHaveBeenCalled();
  });

  it('calls getWatchedUpdates with the parsed watch list and reports config errors and watching', async () => {
    process.env.TEAMS_WATCH = '19:abc@thread.tacv2,bad';
    vi.mocked(getWatchedUpdates).mockResolvedValue(
      ok({ items: [], nextAfter: 'cursor1', truncated: false, gaps: [], errors: [] })
    );

    const result = await run({ includeMentions: true });

    expect(getWatchedUpdates).toHaveBeenCalledWith(
      expect.objectContaining({
        conversations: [{ conversationId: '19:abc@thread.tacv2' }],
        includeMentions: true,
        includeOwn: false,
        limitPerConversation: 50,
      })
    );
    expect(result).toMatchObject({
      success: true,
      data: {
        items: [],
        nextAfter: 'cursor1',
        truncated: false,
        gaps: [],
        errors: [],
        configErrors: [{ entry: 'bad', reason: expect.any(String) }],
        watching: [{ conversationId: '19:abc@thread.tacv2' }],
      },
    });
  });

  it('returns the error from getWatchedUpdates', async () => {
    process.env.TEAMS_WATCH = '19:abc@thread.tacv2';
    vi.mocked(getWatchedUpdates).mockResolvedValue(err(createError(ErrorCode.AUTH_EXPIRED, 'expired')));

    const result = await run();
    expect(result).toMatchObject({ success: false, error: { code: ErrorCode.AUTH_EXPIRED } });
  });

  it('is registered in messageTools', () => {
    expect(messageTools.map(t => t.definition.name)).toContain('teams_get_watched_updates');
  });
});
