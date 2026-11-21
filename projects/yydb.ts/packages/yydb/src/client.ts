/**
 * Formal remote constructor for YYDB.
 *
 * `YydbClient` owns a connection to an existing `yydb serve` endpoint and
 * projects the same VOS data-author surface as {@link Yydb}. It never starts,
 * repairs or manages a server, and the client path initialises no local
 * engine.
 *
 * Two transports share the configured address:
 *
 * - KV, schema and micro frames run on the maintained YY wire primitives in
 *   `@yydb/yydb-client` (Hello → Authenticate → frames).
 * - The VOS data plane (`table` / `prepare` / `transaction`) runs on the
 *   N-API `Client`, which delegates every frame to Boost `database.client`
 *   (`Prepare` / `ExecutePrepared` / `Txn*`). This module only builds the
 *   canonical VOS sources and decodes rows — it never parses or executes VOS
 *   itself.
 */

import { emitSource, type EmittableItem, type TableDescriptor } from '@voml/vos';
import { connect as connectWire, type Client as WireClient } from '@yydb/yydb-client/node';
import { decodeRows, encodeParams } from './api/database.js';
import { loadNative, type NativeClient } from './native/binding.js';
import { DatabaseError } from './shared/envelope.js';
import { TableQuery, type PreparedQuery, type QueryExecutor } from './yydb.js';

/** Lifecycle state of a {@link YydbClient}. Terminal states never revive. */
export type YydbClientState = 'new' | 'connecting' | 'ready' | 'closing' | 'closed' | 'failed';

/** Catalog revision used for the first `ensureSchema` publish; migrations publish higher revisions. */
const INITIAL_SCHEMA_VERSION = 1;

/** Structured TCP address. */
export interface TcpEndpoint {
    host: string;
    port: number;
}

/** URL and structured endpoint are mutually exclusive; exactly one selects the transport. */
export type YydbClientAddress =
    | { url: string; endpoint?: never }
    | { url?: never; endpoint: TcpEndpoint };

/** Bearer-token authentication sent in the `Authenticate` frame after Hello. */
export interface YydbAuth {
    token: string;
}

/** TLS material. The YY wire has no TLS primitive yet; supplying it is a configuration error. */
export interface YydbTlsOptions {
    ca?: readonly Uint8Array[];
    serverName?: string;
    identity?: { certificate: Uint8Array; privateKey: Uint8Array };
}

/** Connection-pool sizing. The wire session is a single connection; supplying a pool is a configuration error. */
export interface YydbPoolOptions {
    min?: number;
    max?: number;
    maxPending?: number;
    acquireTimeoutMs?: number;
    idleTimeoutMs?: number;
}

/** Options accepted by `new YydbClient(options)`. */
export type YydbClientOptions = YydbClientAddress & {
    auth?: YydbAuth;
    tls?: YydbTlsOptions;
    pool?: YydbPoolOptions;
    connectTimeoutMs?: number;
};

/** Stable capability structure for {@link YydbClient.capabilities}. */
export interface YydbClientCapabilities {
    readonly product: 'yydb';
    readonly deployment: 'remote';
    readonly wireVersion: '0000';
    readonly serverVersion: string | null;
    readonly kv: { readonly get: boolean; readonly put: boolean };
    readonly schema: { readonly ensure: boolean; readonly get: boolean; readonly migrate: boolean };
    readonly micro: { readonly register: boolean; readonly scalarCall: boolean };
    readonly query: boolean;
    readonly prepared: boolean;
    readonly transactions: boolean;
    readonly tls: false;
    readonly pool: false;
    readonly maxFrameBodyBytes: number;
}

/**
 * Reusable remote plan handle.
 *
 * Only the server-assigned `statementId` crosses back from `Prepare`; the
 * lowered plan stays on the remote connection. Executing it on a different
 * `YydbClient` (or after the session closed) fails on the server instead of
 * rebinding silently.
 */
export class RemoteStatement implements PreparedQuery {
    private closed = false;

    /** @internal Created by {@link YydbClient.prepare}. */
    constructor(
        private readonly handle: NativeClient,
        readonly statementId: string,
    ) {}

    /** Whether this JS-side handle has been closed. */
    get isClosed(): boolean {
        return this.closed;
    }

    /** Execute the remote plan with optional named parameter bindings. */
    async execute<T = Record<string, unknown>>(params?: Record<string, unknown>): Promise<T[]> {
        if (this.closed) {
            throw new DatabaseError('yydb.statement.closed', 'statement has been closed', {
                phase: 'execute',
                execution: 'not-sent',
            });
        }
        return guardWire(async () => decodeRows<T>(this.handle.executePrepared(this.statementId, encodeParams(params))));
    }

    /** Release this JS-side handle. The plan itself is released when the session closes. */
    close(): void {
        this.closed = true;
    }
}

/**
 * Transaction-scoped VOS surface passed to {@link YydbClient.transaction}.
 *
 * `YydbClient.transaction` returns a handle with the same VOS data-author methods
 * as a connected client. KV frames stay on the wire session, so they are not
 * part of this remote transaction.
 */
export class RemoteTransaction implements QueryExecutor {
    /** @internal Created by {@link YydbClient.transaction}. */
    constructor(private readonly client: YydbClient) {}

    /** Execute a VOS read pipeline inside the transaction. */
    async query<T = Record<string, unknown>>(source: string): Promise<T[]> {
        return this.client.query<T>(source);
    }

    /** Prepare a VOS read pipeline inside the transaction. */
    async prepare(source: string): Promise<RemoteStatement> {
        return this.client.prepare(source);
    }

    /** Execute a VOS write program inside the transaction. */
    async execute(source: string, params?: Record<string, unknown>): Promise<void> {
        const statement = await this.client.prepare(source);
        try {
            await statement.execute(params);
        } finally {
            statement.close();
        }
    }

    /** Query builder bound to the transaction. */
    table<T extends TableDescriptor>(descriptor: T): TableQuery<T> {
        return this.client.table(descriptor);
    }
}

/**
 * Remote YYDB connection owner.
 *
 * ```ts
 * const client = new YydbClient({ endpoint: { host: '127.0.0.1', port: 7700 }, auth: { token } });
 * await client.connect();
 * await client.put('a', '1');
 * const value = await client.get('a');
 * await client.close();
 * ```
 */
export class YydbClient implements QueryExecutor {
    private state: YydbClientState = 'new';
    private connecting: Promise<void> | null = null;
    private wire: WireClient | null = null;
    private vos: NativeClient | null = null;
    private cachedVersion: string | null = null;
    private readonly target: string;
    private readonly token: string | undefined;

    /**
     * Save and validate configuration only. `url` and `endpoint` are mutually
     * exclusive; TLS, pool and connect-timeout have no wire primitive and are
     * refused here rather than silently dropped.
     */
    constructor(options: YydbClientOptions) {
        if (options === null || typeof options !== 'object') {
            throw new DatabaseError('yydb.configuration.invalid', 'YydbClient options must be an object', {
                phase: 'configuration',
                execution: 'not-sent',
            });
        }
        const hasUrl = options.url !== undefined;
        const hasEndpoint = options.endpoint !== undefined;
        if (hasUrl && hasEndpoint) {
            throw new DatabaseError('yydb.client.invalid_endpoint', 'options.url and options.endpoint are mutually exclusive', {
                phase: 'configuration',
                execution: 'not-sent',
            });
        }
        if (hasUrl) {
            if (typeof options.url !== 'string' || !(options.url.startsWith('ws://') || options.url.startsWith('wss://'))) {
                throw new DatabaseError(
                    'yydb.client.invalid_endpoint',
                    'options.url must be a ws:// or wss:// serve endpoint; use options.endpoint for TCP',
                    { phase: 'configuration', execution: 'not-sent' },
                );
            }
            this.target = options.url;
        } else if (hasEndpoint) {
            const { host, port } = options.endpoint;
            if (typeof host !== 'string' || !host || !Number.isInteger(port) || port < 1 || port > 65_535) {
                throw new DatabaseError('yydb.client.invalid_endpoint', 'options.endpoint requires a non-empty host and a valid port', {
                    phase: 'configuration',
                    execution: 'not-sent',
                });
            }
            this.target = `${host}:${port}`;
        } else {
            this.target = '';
        }
        if (options.auth !== undefined) {
            if (typeof options.auth.token !== 'string' || !options.auth.token) {
                throw new DatabaseError('yydb.configuration.invalid', 'options.auth.token must be a non-empty string', {
                    phase: 'configuration',
                    execution: 'not-sent',
                });
            }
            this.token = options.auth.token;
        }
        for (const [label, value] of [['tls', options.tls], ['pool', options.pool], ['connectTimeoutMs', options.connectTimeoutMs]] as const) {
            if (value !== undefined) {
                throw new DatabaseError(
                    'yydb.unsupported',
                    `options.${label} has no YY wire primitive; accepting it would silently drop the requested guarantee`,
                    { phase: 'configuration', execution: 'not-sent' },
                );
            }
        }
    }

    /** Current lifecycle state. */
    get lifecycle(): YydbClientState {
        return this.state;
    }

    /**
     * Open the wire session: transport, Hello and — when `auth` was supplied —
     * Authenticate. Concurrent calls merge into one operation.
     */
    async connect(): Promise<this> {
        if (this.state === 'ready') {
            return this;
        }
        if (this.connecting) {
            return this.connecting.then(() => this);
        }
        if (this.state !== 'new') {
            throw new DatabaseError('yydb.state.invalid', `cannot connect a ${this.state} YydbClient — construct a new instance`, {
                phase: 'connect',
                execution: 'not-sent',
            });
        }
        if (!this.target) {
            throw new DatabaseError(
                'yydb.client.invalid_endpoint',
                'no serve address configured — pass options.url (ws://…) or options.endpoint ({ host, port })',
                { phase: 'connect', execution: 'not-sent' },
            );
        }
        this.state = 'connecting';
        this.connecting = (async () => {
            try {
                this.wire = await connectWire({ endpoint: this.target, token: this.token });
                this.cachedVersion = await this.wire.serverVersion();
                this.state = 'ready';
            } catch (cause) {
                this.state = 'failed';
                const transportFailure = isCode(cause, 'yydb.client.transport_failure') || isCode(cause, 'yydb.client.invalid_endpoint');
                throw DatabaseError.from(cause, {
                    phase: 'connect',
                    execution: transportFailure ? 'not-sent' : 'replied',
                });
            } finally {
                this.connecting = null;
            }
        })();
        return this.connecting.then(() => this);
    }

    /** Server version string (re-issues Hello on the wire). */
    async serverVersion(): Promise<string> {
        const wire = this.requireReady('serverVersion');
        return guardWire(() => wire.serverVersion());
    }

    /** Remote info text (`path=…`). */
    async info(): Promise<string> {
        const wire = this.requireReady('info');
        return guardWire(() => wire.info());
    }

    /** Published schema metadata on the remote engine, or `null` before the first schema. */
    async getSchema(): Promise<{ version: number; document: string } | null> {
        const wire = this.requireReady('getSchema');
        return guardWire(() => wire.getSchema());
    }

    /**
     * Validate and publish a VOS schema document on the remote engine — never an implicit migration.
     *
     * Accepts either descriptor items (`v.table(...)`) or raw VOS source. Raw
     * source is required for declarations the descriptor builder does not
     * model, such as `structure` and `unite`.
     */
    async ensureSchema(tables: readonly EmittableItem[] | string): Promise<void> {
        const wire = this.requireReady('ensureSchema');
        let document: string;
        if (typeof tables === 'string') {
            if (tables.trim().length === 0) {
                throw new DatabaseError('yydb.configuration.invalid', 'ensureSchema requires non-empty VOS source', {
                    phase: 'configuration',
                    execution: 'not-sent',
                });
            }
            document = tables;
        } else {
            if (!Array.isArray(tables) || tables.length === 0) {
                throw new DatabaseError('yydb.configuration.invalid', 'ensureSchema requires at least one descriptor', {
                    phase: 'configuration',
                    execution: 'not-sent',
                });
            }
            document = emitSource([...tables]);
        }
        await guardWire(() => wire.ensureSchema(INITIAL_SCHEMA_VERSION, document));
    }

    /**
     * Publish a remote schema migration under an explicit DDL policy.
     *
     * The policy belongs to this change statement, not to a column
     * declaration. `deferred` keeps old rows readable until
     * {@link compactSchemas}; `metadataOnly` rejects layout changes.
     */
    async migrateSchema(
        tables: readonly EmittableItem[] | string,
        options: {
            renames?: readonly Record<string, string>[];
            mode?: 'rewrite' | 'metadataOnly' | 'deferred' | 'rebuildOnly';
        } = {},
    ): Promise<void> {
        const wire = this.requireReady('migrateSchema');
        const current = await guardWire(() => wire.getSchema());
        const version = (current?.version ?? 0) + 1;
        const document = typeof tables === 'string' ? tables : emitSource([...tables]);
        await guardWire(() =>
            wire.migrateSchema(version, document, options.renames ?? [], options.mode ?? 'rewrite'),
        );
    }

    /** Upgrade up to `budget` rows left behind by a deferred migration. */
    async compactSchemas(budget = 1024): Promise<number> {
        const wire = this.requireReady('compactSchemas');
        return guardWire(() => wire.compactSchemas(budget));
    }

    /** Read one remote record, or `null` when the key is absent. */
    async get(key: string): Promise<Uint8Array | null> {
        const wire = this.requireReady('get');
        return guardWire(() => wire.get(key));
    }

    /** Write one remote record. */
    async put(key: string, value: Uint8Array | string): Promise<void> {
        const wire = this.requireReady('put');
        return guardWire(() => wire.put(key, value));
    }

    /**
     * Query builder over a VOS descriptor.
     *
     * The builder only spells the canonical pipeline; parsing, lowering and
     * execution stay on the serve endpoint through `Prepare` /
     * `ExecutePrepared`.
     */
    table<T extends TableDescriptor>(descriptor: T): TableQuery<T> {
        this.requireReady('table');
        if (descriptor === null || typeof descriptor !== 'object' || descriptor.kind !== 'table' || typeof descriptor.name !== 'string') {
            throw new DatabaseError('yydb.configuration.invalid', 'table() requires a `v.table()` descriptor', {
                phase: 'configuration',
                execution: 'not-sent',
            });
        }
        return TableQuery.create(descriptor, this);
    }

    /** Prepare a VOS read pipeline remotely; the plan stays on the serve endpoint. */
    async prepare(source: string): Promise<RemoteStatement> {
        if (typeof source !== 'string' || !source.trim()) {
            throw new DatabaseError('yydb.configuration.invalid', 'prepare() requires VOS source text', {
                phase: 'configuration',
                execution: 'not-sent',
            });
        }
        const handle = this.vosHandle('prepare');
        return guardWire(async () => new RemoteStatement(handle, handle.prepare(source)));
    }

    /** Execute a VOS read pipeline through one remote prepare + execute round trip. */
    async query<T = Record<string, unknown>>(source: string, params?: Record<string, unknown>): Promise<T[]> {
        const statement = await this.prepare(source);
        try {
            return await statement.execute<T>(params);
        } finally {
            statement.close();
        }
    }

    /** Execute a VOS write program remotely (prepare + executePrepared on the server). */
    async execute(source: string, params?: Record<string, unknown>): Promise<void> {
        const statement = await this.prepare(source);
        try {
            await statement.execute(params);
        } finally {
            statement.close();
        }
    }

    /**
     * Run `fn` inside one remote transaction. The boundary frames are
     * `TxnBegin` / `TxnCommit` / `TxnRollback` on the same VOS connection the
     * callback's handle uses. A commit whose reply was lost reports
     * `execution: 'unknown'`.
     */
    async transaction<T>(fn: (tx: RemoteTransaction) => Promise<T>): Promise<T> {
        if (typeof fn !== 'function') {
            throw new DatabaseError('yydb.configuration.invalid', 'transaction() requires a callback', {
                phase: 'configuration',
                execution: 'not-sent',
            });
        }
        const handle = this.vosHandle('transaction');
        try {
            handle.begin();
        } catch (cause) {
            throw DatabaseError.from(cause, { phase: 'execute', execution: 'replied' });
        }
        try {
            const result = await fn(new RemoteTransaction(this));
            try {
                handle.commit();
            } catch (cause) {
                throw DatabaseError.from(cause, { phase: 'commit', execution: 'unknown' });
            }
            return result;
        } catch (cause) {
            try {
                handle.rollback();
            } catch {
                // a failed rollback must not mask the caller's original error
            }
            throw cause;
        }
    }

    /** Stable capability structure for this remote deployment. */
    capabilities(): YydbClientCapabilities {
        return {
            product: 'yydb',
            deployment: 'remote',
            wireVersion: '0000',
            serverVersion: this.state === 'ready' ? this.cachedVersion : null,
            kv: { get: true, put: true },
            schema: { ensure: true, get: true, migrate: false },
            micro: { register: true, scalarCall: true },
            query: true,
            prepared: true,
            transactions: true,
            tls: false,
            pool: false,
            maxFrameBodyBytes: 16 * 1024 * 1024,
        };
    }

    /**
     * Close the connection pool and everything derived from it. The remote
     * database keeps running; repeated closes succeed.
     */
    async close(): Promise<void> {
        if (this.state === 'closed') {
            return;
        }
        if (this.state === 'new') {
            this.state = 'closed';
            return;
        }
        this.state = 'closing';
        try {
            if (this.connecting) {
                try {
                    await this.connecting;
                } catch {
                    // connect already failed; the cascade below just settles state
                }
            }
            this.wire?.close();
            this.wire = null;
            this.vos?.close();
            this.vos = null;
            this.state = 'closed';
        } catch (cause) {
            this.state = 'failed';
            throw DatabaseError.from(cause, { phase: 'close', execution: 'unknown' });
        }
    }

    /** `await using` support. */
    [Symbol.asyncDispose](): Promise<void> {
        return this.close();
    }

    private requireReady(operation: string): WireClient {
        if (this.state !== 'ready' || !this.wire) {
            throw new DatabaseError(
                this.state === 'closed' || this.state === 'failed' ? 'yydb.state.closed' : 'yydb.state.invalid',
                `\`${operation}\` requires a connected YydbClient (state: ${this.state})`,
                { phase: 'execute', execution: 'not-sent' },
            );
        }
        return this.wire;
    }

    /**
     * Lazily open the native VOS session on the same address.
     *
     * Only `table` / `prepare` / `transaction` need it; clients that stay on
     * KV/schema never pay for a second connection. The native side is Boost
     * `database.client`, so auth is replayed with the configured bearer token.
     */
    private vosHandle(operation: string): NativeClient {
        this.requireReady(operation);
        if (this.vos) {
            return this.vos;
        }
        let handle: NativeClient;
        try {
            handle = loadNative().Client.connect(this.target);
            if (this.token) {
                handle.authenticate(this.token);
            }
        } catch (cause) {
            throw DatabaseError.from(cause, { phase: 'connect', execution: 'not-sent' });
        }
        this.vos = handle;
        return handle;
    }
}

async function guardWire<T>(op: () => Promise<T>): Promise<T> {
    try {
        return await op();
    } catch (cause) {
        throw DatabaseError.from(cause, { phase: 'execute', execution: 'replied' });
    }
}

function isCode(value: unknown, code: string): boolean {
    return typeof value === 'object' && value !== null && (value as { code?: unknown }).code === code;
}
