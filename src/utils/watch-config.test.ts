/**
 * Unit tests for parsing the TEAMS_WATCH environment variable.
 */

import { describe, it, expect } from 'vitest';
import { parseWatchList, resolveWatchConfig } from './watch-config.js';
import { MAX_WATCHED_CONVERSATIONS } from '../constants.js';

describe('parseWatchList', () => {
  it('returns no conversations or errors for unset or blank input', () => {
    expect(parseWatchList(undefined)).toEqual({ conversations: [], errors: [] });
    expect(parseWatchList('  ')).toEqual({ conversations: [], errors: [] });
  });

  it('accepts a comma- and newline-separated mix of a raw id, a channel link and a notes id', () => {
    const channelLink =
      'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/My%20Channel?groupId=00000000-0000-0000-0000-000000000000&tenantId=00000000-0000-0000-0000-000000000000';
    const value = `19:chat@thread.v2,\n${channelLink}\n48:notes`;
    const result = parseWatchList(value);
    expect(result.errors).toEqual([]);
    expect(result.conversations).toEqual([
      { conversationId: '19:chat@thread.v2' },
      { conversationId: '19:abc@thread.tacv2', name: 'My Channel' },
      { conversationId: '48:notes' },
    ]);
  });

  it('keeps the first occurrence when the same conversation is listed twice', () => {
    const channelLink =
      'https://teams.microsoft.com/l/channel/19%3Aabc%40thread.tacv2/My%20Channel?groupId=00000000-0000-0000-0000-000000000000';
    const result = parseWatchList(`19:abc@thread.tacv2,${channelLink}`);
    expect(result.conversations).toEqual([{ conversationId: '19:abc@thread.tacv2' }]);
  });

  it('reports an entry that is not a conversation id or a Teams link', () => {
    const result = parseWatchList('not-an-id');
    expect(result.conversations).toEqual([]);
    expect(result.errors).toEqual([
      { entry: 'not-an-id', reason: expect.stringContaining('19:') },
    ]);
  });

  it('caps the list and reports entries beyond the cap', () => {
    const ids = Array.from({ length: MAX_WATCHED_CONVERSATIONS + 1 }, (_, i) => `19:id${i}@thread.v2`);
    const result = parseWatchList(ids.join(','));
    expect(result.conversations).toHaveLength(MAX_WATCHED_CONVERSATIONS);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].reason).toContain(String(MAX_WATCHED_CONVERSATIONS));
  });
});

describe('resolveWatchConfig', () => {
  it('reads TEAMS_WATCH from the given environment', () => {
    const result = resolveWatchConfig({ TEAMS_WATCH: '19:abc@thread.tacv2' } as NodeJS.ProcessEnv);
    expect(result.conversations).toEqual([{ conversationId: '19:abc@thread.tacv2' }]);
  });
});
