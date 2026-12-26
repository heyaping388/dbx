// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ColumnInfo, ConnectionConfig, QueryTab } from "@/types/database";
import { useNavigationTargets } from "@/composables/useNavigationTargets";
import { useSidebarDataOpenRuntime } from "@/composables/useSidebarDataOpenRuntime";
import { sharesTableDataSession, TABLE_DATA_SESSION, warmDuringLongRead } from "@/lib/database/tableDataSession";
import { clearTableMetadataCache } from "@/lib/metadata/tableMetadataCache";

const mocks = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  tabs: [] as QueryTab[],
  getColumns: vi.fn(),
  listIndexes: vi.fn(),
  execute: vi.fn(),
  ensureConnected: vi.fn(async () => {}),
  warmConnection: vi.fn(),
}));

vi.mock("@/lib/backend/api", () => ({ getColumns: mocks.getColumns, listIndexes: mocks.listIndexes, buildTableSelectSql: vi.fn(async () => "SELECT ...") }));
vi.mock("@/lib/backend/debugLog", () => ({ isDebugLoggingEnabled: () => false, appendDebugLog: vi.fn() }));
vi.mock("@/stores/settingsStore", () => ({ useSettingsStore: () => ({ editorSettings: { dataTabReuseMode: "always-new", tableOpenSortMode: "none", tableOpenPageSize: 100 } }) }));
vi.mock("@/stores/tunnelProfileStore", () => ({ useTunnelProfileStore: () => ({ profileById: (id: string) => (id === "php" ? { type: "http_tunnel", protocol: "navicat_mysql" } : undefined) }) }));
vi.mock("@/stores/connectionStore", () => ({
  useConnectionStore: () => ({ getConfig: () => mocks.config, metadataGenerationFor: () => 1, ensureConnected: mocks.ensureConnected, warmConnection: mocks.warmConnection }),
}));
vi.mock("@/stores/queryStore", () => ({
  useQueryStore: () => ({
    tabs: mocks.tabs,
    activeTabId: "t",
    createTab(connectionId: string, database: string, title: string, mode: string, schema: string) {
      mocks.tabs.push({ id: "t", connectionId, database, title, mode, schema, sql: "" } as QueryTab);
      return "t";
    },
    setTableMeta: (_id: string, meta: NonNullable<QueryTab["tableMeta"]>) => Object.assign(mocks.tabs[0]!, { tableMeta: meta }),
    setExecutingWithId: (_id: string, executionId: string) => Object.assign(mocks.tabs[0]!, { executionId, isExecuting: true }),
    updateSql: vi.fn(),
    executeTabSql: mocks.execute,
  }),
}));

const mysql = { id: "conn", db_type: "mysql", driver_profile: "mysql", username: "root" };
const config = (overrides: Record<string, unknown> = {}) => ({ ...mysql, ...overrides }) as unknown as ConnectionConfig;

describe("connections whose table tabs take turns", () => {
  it("covers native MySQL only", () => {
    expect(sharesTableDataSession(config())).toBe(true);
    expect(sharesTableDataSession(config({ driver_profile: "mariadb" }))).toBe(true);
    // An SSH tunnel carries ordinary connections.
    expect(sharesTableDataSession(config({ transport_layers: [{ type: "ssh" }] }))).toBe(true);

    expect(sharesTableDataSession(undefined)).toBe(false);
    expect(sharesTableDataSession(config({ db_type: "postgres", driver_profile: "postgres" }))).toBe(false);
    expect(sharesTableDataSession(config({ db_type: "jdbc", connection_string: "jdbc:mysql://host/db" }))).toBe(false);
  });

  it("leaves out engines with catalogs and tunnels that open a session per request", () => {
    for (const driver_profile of ["doris", "selectdb", "starrocks"]) expect(sharesTableDataSession(config({ driver_profile }))).toBe(false);
    expect(sharesTableDataSession(config(), "hive")).toBe(false);
    expect(sharesTableDataSession(config({ transport_layers: [{ type: "http_tunnel", protocol: "sqlyog_mysql" }] }))).toBe(false);
    expect(sharesTableDataSession(config({ transport_layers: [{ type: "http_tunnel", profile_id: "php" }] }))).toBe(false);
  });
});

describe("a long read", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("gets another connection ready only while it still runs", async () => {
    const warm = vi.fn();
    let finish!: () => void;
    warmDuringLongRead(new Promise<void>((resolve) => (finish = resolve)), warm);
    await vi.advanceTimersByTimeAsync(900);
    expect(warm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(warm).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(warm).toHaveBeenCalledTimes(1);

    for (const quick of [Promise.resolve(), Promise.reject(new Error("no such table"))]) warmDuringLongRead(quick, warm);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(warm).toHaveBeenCalledTimes(1);
  });
});

const target = { connectionId: "conn", database: "loans", tableName: "loan", tableType: "BASE TABLE" };
const id: ColumnInfo = { name: "id", is_primary_key: true, is_nullable: false, data_type: "int", column_default: null, extra: null };
const openers = {
  "the sidebar": () => useSidebarDataOpenRuntime().openData({ ...target, id: "node", type: "table", label: "loan" }),
  "another place": () => useNavigationTargets({ showDatabaseSearchDialog: { value: false }, showDiagramDialog: { value: false }, showFieldLineageDialog: { value: false } }).openTableTarget(target),
};

describe.each(Object.entries(openers))("opening a table from %s", (_, open) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.tabs.length = 0;
    clearTableMetadataCache();
    mocks.getColumns.mockResolvedValue([id]);
    mocks.listIndexes.mockResolvedValue([]);
    mocks.execute.mockImplementation(async () => {
      Object.assign(mocks.tabs[0]!, { isExecuting: false, executionId: undefined, result: { rows: [], columns: [] } });
      return true;
    });
  });

  it("asks once for a shared connection and does not probe MySQL first", async () => {
    mocks.config = config();
    await open();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.ensureConnected).toHaveBeenCalledWith("conn", { verifyHealth: false });
    expect(mocks.warmConnection.mock.calls).toEqual([["conn", expect.objectContaining({ database: "loans", clientSessionId: TABLE_DATA_SESSION })]]);
  });

  it("asks for the page as soon as the columns are known, not after the indexes", async () => {
    mocks.config = config();
    let finish!: (indexes: []) => void;
    mocks.listIndexes.mockReturnValue(new Promise<[]>((resolve) => (finish = resolve)));
    const opened = open();
    await vi.waitFor(() => expect(mocks.execute).toHaveBeenCalledTimes(1));
    expect(mocks.execute.mock.calls[0]![2].tablePreviewMetadata.primaryKeys).toEqual(["id"]);
    // Which rows can be edited is only decided once everything is loaded.
    expect(mocks.tabs[0]!.tableMeta?.columns).toEqual([]);
    finish([]);
    await opened;
    await vi.waitFor(() => expect(mocks.tabs[0]!.tableMeta?.columns).toEqual([id]));
  });

  it("changes nothing for other databases", async () => {
    mocks.config = config({ db_type: "postgres", driver_profile: "postgres" });
    await open();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.ensureConnected).toHaveBeenCalledWith("conn");
    expect(mocks.warmConnection.mock.calls.every(([, warmed]) => warmed.clientSessionId === "t")).toBe(true);
  });
});
