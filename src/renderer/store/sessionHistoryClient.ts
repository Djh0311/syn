import { z } from 'zod';
import { ThreadRecord } from '../../shared/protocol';
import { getNodeApiClient } from './apiClient';
const record = z.object({ id: z.string(), source: z.enum(['syn','claude','codex','agy']), sessionId: z.string(), title: z.string(), body: z.string(), preview: z.string(), cwd: z.string(), model: z.string(), messages: z.number(), updatedAt: z.number(), matchedItemId: z.string().optional() });
export type HistoryHit = z.infer<typeof record>;
const status = z.object({ files: z.number(), seconds: z.number(), skipped: z.number(), scannedAt: z.number() });
const response = z.object({ items: z.array(record), strategy: z.string(), status });
export const sessionHistoryClient = (nodeId: string) => ({
  search: async (query: string, signal?: AbortSignal) => getNodeApiClient(nodeId).request('/api/session-history?q=' + encodeURIComponent(query), response, {signal}),
  scan: async () => getNodeApiClient(nodeId).request('/api/session-history/scan', status, {method:'POST'}),
  restore: async (id: string, mode: 'resume' | 'summary', projectId?: string, entryId?: string) => getNodeApiClient(nodeId).request(`/api/session-history/${encodeURIComponent(id)}/restore`, ThreadRecord, {method:'POST', body:JSON.stringify({mode,projectId,entryId})}),
});
