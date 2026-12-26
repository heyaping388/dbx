import { usesAgentCursorForQuery } from "@/lib/database/databaseDriverManifest";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { useTunnelProfileStore } from "@/stores/tunnelProfileStore";
import type { ConnectionConfig } from "@/types/database";

/**
 * Client session of statements that only read table data (`TABLE_DATA_SESSION`
 * in dbx-core). The backend runs each on one of a few connections that table
 * tabs take turns on, so opening a table does not wait for a new connection.
 */
export const TABLE_DATA_SESSION = "table-data";

/**
 * The same for row counts in the background (`TABLE_COUNT_SESSION`). They can
 * take long, so the backend keeps a connection free for the next page or table.
 */
export const TABLE_COUNT_SESSION = "table-count";

export function usesNativeMysqlDriver(config: ConnectionConfig | undefined, catalog?: string): config is ConnectionConfig {
  return !catalog && config?.db_type === "mysql" && effectiveDatabaseTypeForConnection(config) === "mysql" && !usesAgentCursorForQuery(config.db_type, config.driver_profile);
}

/** Navicat's and SQLyog's PHP tunnels open a MySQL session for every request. */
export function usesStatelessMysqlTransport(config: ConnectionConfig): boolean {
  return (
    config.transport_layers?.some((layer) => {
      if (layer.type !== "http_tunnel") return false;
      if (layer.protocol === "navicat_mysql" || layer.protocol === "sqlyog_mysql") return true;
      const profile = useTunnelProfileStore().profileById(layer.profile_id);
      return profile?.type === "http_tunnel" && (profile.protocol === "navicat_mysql" || profile.protocol === "sqlyog_mysql");
    }) ?? false
  );
}

/** Whether table tabs of this connection read over shared connections. The others keep one each. */
export function sharesTableDataSession(config: ConnectionConfig | undefined, catalog?: string): boolean {
  return usesNativeMysqlDriver(config, catalog) && !usesStatelessMysqlTransport(config);
}

/**
 * Extra arguments of `ensureConnected` in front of a table read. The backend
 * checks a MySQL connection when a statement takes it and replaces a dead one,
 * so probing first only adds a round trip.
 */
export function connectOptionsForTableRead(config: ConnectionConfig | undefined): [{ verifyHealth: false }] | [] {
  return config?.db_type === "mysql" ? [{ verifyHealth: false }] : [];
}

const LONG_READ_MS = 1_000;

/**
 * Calls `warm` when `statement` still occupies a shared connection by the time
 * the user may open the next table. Quick reads give theirs back in time.
 */
export function warmDuringLongRead(statement: Promise<unknown>, warm: () => void) {
  const timer = setTimeout(warm, LONG_READ_MS);
  const settled = () => clearTimeout(timer);
  void statement.then(settled, settled);
}

/** Session option for a statement that DBX generated to read a table outside the tab's own page. */
export function tableDataSessionOption(config: ConnectionConfig | undefined, catalog?: string): { clientSessionId?: string } {
  return sharesTableDataSession(config, catalog) ? { clientSessionId: TABLE_DATA_SESSION } : {};
}
