/** A value that can be bound to a SQL `?` placeholder. */
export type SqlParam = string | number | boolean | null | Date | Buffer;

/** Default row shape — a map of column name to value. */
export type QueryRow = Record<string, SqlParam>;

/** Coarse classification of a SQL statement. */
export type StatementKind = "select" | "dml" | "ddl" | "unknown";

/** Which HANA user from a service binding to authenticate as. */
export type DbUserRole = "runtime" | "hdi";

/** Where resolved credentials came from. */
export type CredentialSource = "live";

/** Whether the app selector was pinned by the caller or inherited from `cf target`. */
export type SelectorSource = "explicit" | "ambient";

/** Output rendering for CLI results. */
export type OutputFormat = "table" | "json" | "json-compact" | "csv";

export interface QueryResultColumn {
  readonly name: string;
  readonly typeName: string;
  /**
   * The name HANA reported for this column. Present only when several result
   * columns share that name: `name` then becomes NAME_2, NAME_3, and so on, so
   * every value keeps its own key in the rows.
   */
  readonly sourceName?: string;
}

export interface QueryResult<TRow = QueryRow> {
  readonly rows: readonly TRow[];
  readonly columns: readonly QueryResultColumn[];
  /** Rows returned for a SELECT, or rows affected for a DML statement. */
  readonly rowCount: number;
  readonly statement: StatementKind;
  /** True when an auto-applied row limit clipped the result set. */
  readonly truncated: boolean;
  readonly elapsedMs: number;
}

export interface PoolOptions {
  /** Most connections open at once: a positive whole number. Defaults to 4. */
  readonly max?: number;
  /** Milliseconds an idle connection stays reusable; 0 keeps it until `close()`. Defaults to 60000. */
  readonly idleTimeoutMs?: number;
  /**
   * Milliseconds a call waits for a free connection while all `max` are in use, from 1 to
   * 2147483647, before it fails with a TIMEOUT. Defaults to that call's statement timeout
   * (its `timeoutMs`, else `queryTimeoutMs`).
   */
  readonly acquireTimeoutMs?: number;
}

export interface ConnectOptions {
  /** HANA user to connect as. Defaults to `"runtime"`. */
  readonly role?: DbUserRole;
  /** Pick a specific HANA binding by service-instance name. */
  readonly bindingName?: string;
  /** Pick a specific HANA binding by index. */
  readonly bindingIndex?: number;
  /** Block all DML/DDL statements when true. Defaults to false. */
  readonly readOnly?: boolean;
  /** Allow destructive statements (DROP/TRUNCATE/ALTER, unscoped UPDATE/DELETE). */
  readonly allowDestructive?: boolean;
  /** Row cap auto-applied to bare SELECT statements. `false` disables it. */
  readonly autoLimit?: number | false;
  /** Per-statement timeout in milliseconds, from 1 to 2147483647. Defaults to 60000. */
  readonly queryTimeoutMs?: number;
  /** HANA login timeout in milliseconds, from 1 to 2147483647. Defaults to 60000. */
  readonly connectTimeoutMs?: number;
  /** Deprecated compatibility flag. Binding discovery is already live. */
  readonly refresh?: boolean;
  /** SAP BTP email for the live credential fetch (else `SAP_EMAIL`). */
  readonly email?: string;
  /** SAP BTP password for the live credential fetch (else `SAP_PASSWORD`). */
  readonly password?: string;
  /** Connection pool tuning, or `false` for a single dedicated connection. */
  readonly pool?: PoolOptions | false;
  /** Skip the direct connection attempt and connect via an SSH tunnel immediately. */
  readonly tunnel?: boolean;
  /** Bypass a cached/live tunnel and force a fresh establishment attempt. */
  readonly refreshTunnel?: boolean;
  /** CLI-only stderr visibility hook for tunnel-fallback progress; unset stays silent. */
  readonly onTunnelStatus?: (message: string) => void;
}

export interface QueryOptions {
  /**
   * This statement's timeout in milliseconds, from 1 to 2147483647, instead of `queryTimeoutMs`.
   * Unless `pool.acquireTimeoutMs` is set, a call that finds every pooled connection in use
   * also waits at most this long for one.
   */
  readonly timeoutMs?: number;
  readonly autoLimit?: number | false;
  readonly allowDestructive?: boolean;
}

export interface SelectSpec {
  readonly schema: string;
  readonly table: string;
  /** Columns to project. Defaults to all columns. */
  readonly columns?: readonly string[];
  /** Equality filters, combined with `AND` and bound as parameters. */
  readonly where?: Readonly<Record<string, SqlParam>>;
  readonly orderBy?: readonly string[];
  readonly limit?: number;
  readonly offset?: number;
}

export interface BuiltStatement {
  readonly sql: string;
  readonly params: readonly SqlParam[];
}

export interface TableInfo {
  readonly schema: string;
  readonly name: string;
  readonly type: string;
  readonly rowCount: number | undefined;
}

export interface ColumnInfo {
  readonly name: string;
  readonly dataType: string;
  readonly length: number | undefined;
  readonly scale: number | undefined;
  readonly nullable: boolean;
  readonly position: number;
}

export interface HanaClientInfo {
  readonly selector: string;
  readonly appName: string;
  readonly host: string;
  readonly schema: string;
  readonly role: DbUserRole;
  readonly driver: string;
  readonly credentialSource: CredentialSource;
  readonly selectorSource?: SelectorSource;
  readonly regionConfirmed?: boolean;
  readonly selectorCanBePinned?: boolean;
  readonly bindingName?: string;
  readonly bindingIndex?: number;
  readonly availableBindingNames?: readonly string[];
  /** Every HANA binding of the app, in `--binding-index` order. */
  readonly availableBindings?: readonly HanaBindingSummary[];
}

/** One HANA binding of an app: where it sits, its name if it has one, and its schema. */
export interface HanaBindingSummary {
  readonly index: number;
  readonly name?: string;
  /** Empty when the binding's credentials name no schema. */
  readonly schema: string;
}

/** HANA binding credentials (from VCAP). */
export interface HanaBindingCredentials {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
  readonly schema: string;
  readonly hdiUser: string;
  readonly hdiPassword: string;
  readonly url?: string;
  readonly databaseId?: string;
  readonly certificate: string;
}

export interface HanaBinding {
  readonly name?: string;
  readonly credentials: HanaBindingCredentials;
}
