declare module "hdb" {
  export interface HdbColumnMetadata {
    readonly columnName?: string;
    readonly columnDisplayName?: string;
    readonly tableName?: string;
    readonly schemaName?: string;
    readonly dataType: number;
    readonly length: number;
    readonly fraction: number;
  }

  export interface HdbParameterMetadata {
    readonly dataType: number;
    /** 1 input, 2 input/output, 4 output. */
    readonly ioType: number;
  }

  export interface HdbExecOptions {
    /** Return each row as an array in result-set column order instead of an object. */
    readonly rowsAsArray?: boolean;
  }

  export interface HdbStatement {
    readonly functionCode: number;
    readonly resultSetMetadata?: readonly HdbColumnMetadata[];
    readonly parameterMetadata?: readonly HdbParameterMetadata[];
    exec(
      values: readonly unknown[],
      options: HdbExecOptions,
      callback: (error: Error | null, result: unknown) => void,
    ): void;
    drop(callback?: (error?: Error | null) => void): void;
  }

  export interface HdbClient {
    readonly readyState: string;
    connect(callback: (error: Error | null) => void): HdbClient;
    prepare(
      sql: string,
      callback: (error: Error | null, statement: HdbStatement) => void,
    ): HdbClient;
    exec(sql: string, callback: (error: Error | null, result: unknown) => void): HdbClient;
    setAutoCommit(autoCommit: boolean): void;
    commit(callback: (error: Error | null) => void): void;
    rollback(callback: (error: Error | null) => void): void;
    disconnect(callback: (error: Error | null) => void): HdbClient;
    close(): void;
    /** Destroy the socket at once, without waiting for queued or running requests. */
    destroy(error?: Error): void;
    on(event: "close", listener: (hadError: boolean) => void): HdbClient;
    on(event: "error", listener: (error: Error) => void): HdbClient;
  }

  export interface HdbClientOptions {
    readonly host: string;
    readonly port: number;
    readonly user: string;
    readonly password: string;
    readonly ca?: string | readonly string[];
    readonly useTLS?: boolean;
    /** Overrides the TLS SNI/certificate-hostname target independently of `host`. */
    readonly servername?: string;
    /** Disables HANA Cloud's reactive `dbConnectInfo`-based redirect during auth. */
    readonly disableCloudRedirect?: boolean;
    /**
     * How long hdb waits for the reply to its first request, which it sends
     * once the TLS handshake is done (lib/protocol/Connection.js); 5000 ms when unset.
     */
    readonly initializationTimeout?: number;
  }

  export function createClient(options: HdbClientOptions): HdbClient;
}

/**
 * hdb's socket factory, which every hdb client connection goes through. With
 * `ca` set it appends hdb's bundled HANA Cloud root CAs and defaults
 * `servername` to `host`. It mutates the options object it receives.
 */
declare module "hdb/lib/protocol/tcp.js" {
  import type { TLSSocket } from "node:tls";

  export interface HdbTcpConnectOptions {
    host: string;
    port: number;
    ca?: string | readonly string[];
    useTLS?: boolean;
    servername?: string;
  }

  const tcp: {
    connect(options: HdbTcpConnectOptions, onSecureConnect: () => void): TLSSocket;
  };
  export default tcp;
}
