/**
 * Parses the `TEAMS_WATCH` environment variable into the conversations
 * `teams_get_watched_updates` watches.
 *
 * Entries are comma- or newline-separated and accept a raw conversation ID
 * (`19:...`, or `48:notes`) or a Teams channel, chat or message link.
 */

import { parseTeamsConversationUrl } from './parsers-identifiers.js';
import { WATCH_ENV, MAX_WATCHED_CONVERSATIONS } from '../constants.js';

/** A conversation to watch, with an optional display label. */
export interface WatchedConversation {
  conversationId: string;
  name?: string;
}

/** An entry from `TEAMS_WATCH` that could not be used. */
export interface WatchConfigError {
  entry: string;
  reason: string;
}

/** Parsed `TEAMS_WATCH` configuration. */
export interface WatchConfig {
  conversations: WatchedConversation[];
  errors: WatchConfigError[];
}

const RAW_CONVERSATION_ID_PATTERN = /^19:\S+$/;

/** Parses a raw `TEAMS_WATCH` string into watched conversations and errors. */
export function parseWatchList(value: string | undefined): WatchConfig {
  const conversations: WatchedConversation[] = [];
  const errors: WatchConfigError[] = [];
  const seen = new Set<string>();

  const entries = (value ?? '')
    .split(/[,\n]/)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0);

  for (const entry of entries) {
    let conversationId: string | undefined;
    let name: string | undefined;

    if (entry === '48:notes' || RAW_CONVERSATION_ID_PATTERN.test(entry)) {
      conversationId = entry;
    } else {
      const parsed = parseTeamsConversationUrl(entry);
      if (parsed) {
        conversationId = parsed.conversationId;
        name = parsed.label;
      }
    }

    if (!conversationId) {
      errors.push({
        entry,
        reason: 'Not a Teams conversation ID (19:…) or a channel, chat or message link',
      });
      continue;
    }

    if (seen.has(conversationId)) continue;

    if (conversations.length >= MAX_WATCHED_CONVERSATIONS) {
      errors.push({
        entry,
        reason: `More than ${MAX_WATCHED_CONVERSATIONS} conversations; entry ignored`,
      });
      continue;
    }

    seen.add(conversationId);
    conversations.push(name ? { conversationId, name } : { conversationId });
  }

  return { conversations, errors };
}

/** Resolves `TEAMS_WATCH` from the process environment (or a given one). */
export function resolveWatchConfig(env: NodeJS.ProcessEnv = process.env): WatchConfig {
  return parseWatchList(env[WATCH_ENV]);
}
