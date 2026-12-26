import * as api from "@/lib/backend/api";
import { TABLE_DATA_SESSION } from "@/lib/database/tableDataSession";

const CONNECTION_PREWARM_TTL_MS = 30_000;
interface Warmup {
  database?: string;
  completedAt?: number;
}

// A pending entry belongs to one pool lifetime. Removing the bucket detaches
// every in-flight warm-up without scanning targets on unrelated connections.
export function createPoolWarmup(isConnected: (id: string) => boolean) {
  const byConnection = new Map<string, Map<string, Warmup>>();

  function clearPoolWarmup(connectionId: string, database?: string) {
    if (database === undefined) {
      byConnection.delete(connectionId);
      return;
    }
    const entries = byConnection.get(connectionId);
    if (!entries) return;
    for (const [key, entry] of entries) if (entry.database === database) entries.delete(key);
    if (!entries.size) byConnection.delete(connectionId);
  }

  function warmConnection(connectionId: string, target: { database?: string; catalog?: string; clientSessionId?: string } = {}) {
    if (!connectionId || !isConnected(connectionId)) return;
    if (target.clientSessionId === TABLE_DATA_SESSION) {
      // Whether the next table needs another connection depends on which ones
      // are in use right now. Only the backend knows, and it asks for nothing
      // over the network while one is free. Connecting calls this too and must
      // not fail because of it.
      void Promise.resolve()
        .then(() => api.prewarmConnection(connectionId, target.database, target.catalog, target.clientSessionId))
        .catch(() => undefined);
      return;
    }
    const key = JSON.stringify([target.database ?? "", target.catalog ?? "", target.clientSessionId ?? ""]);
    const entries = byConnection.get(connectionId) ?? new Map<string, Warmup>();
    const current = entries.get(key);
    if (current && (current.completedAt === undefined || Date.now() - current.completedAt < CONNECTION_PREWARM_TTL_MS)) return;

    const entry: Warmup = { database: target.database };
    const request = api.prewarmConnection(connectionId, target.database, target.catalog, target.clientSessionId);
    entries.set(key, entry);
    byConnection.set(connectionId, entries);
    void request.then(
      () => {
        entry.completedAt = Date.now();
      },
      () => {
        // The real request reports any driver error. Allow a retry only for
        // this target, leaving a newer warm-up for the same key intact.
        if (entries.get(key) === entry) entries.delete(key);
        if (!entries.size && byConnection.get(connectionId) === entries) byConnection.delete(connectionId);
      },
    );
  }

  return { warmConnection, clearPoolWarmup };
}
