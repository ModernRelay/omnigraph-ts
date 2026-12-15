import { validMutationReceipt } from './receipts';
import { ndjsonIterator } from './stream';
import { Transport } from './transport';
import type { FetchLike } from './transport';
import { ClusterResource } from './resources/cluster';
import { BranchesResource } from './resources/branches';
import type { CallOptions, ConditionalCallOptions } from './internals';
import { BlobsResource } from './resources/blobs';
import { ChangesResource } from './resources/changes';
import { CommitsResource } from './resources/commits';
import { GraphsResource } from './resources/graphs';
import { OperationsResource } from './resources/operations';
import { QueriesResource } from './resources/queries';
import { SchemaResource } from './resources/schema';
import type { ChangeFilterInput } from './resources/changes';
import { LoadMode, LoadStatus } from './types';
import type {
  Access,
  Diff,
  Change,
  ExportInput,
  GraphBatchLoad,
  Health,
  IndexStatusInput,
  IndexStatusReport,
  Readiness,
  Ingest,
  IngestInput,
  LoadNdjsonInput,
  LoadReport,
  MutationInput,
  QueryInput,
  Read,
  Snapshot,
} from './types';

// GQ params are caller-controlled (matched by name to `$varName` in query
// source). Their wire-format keys must survive the camel<->snake boundary
// unchanged. Same for ReadOutput.rows / .columns: shapes are user-schema-driven.
const OPAQUE_PARAMS = new Set(['params']);
const OPAQUE_READ_RESPONSE = new Set(['rows', 'columns']);
// Export NDJSON rows are `{ type, data }` (or `{ edge, from, to, data }`).
// `data` contains the user-schema-driven properties whose keys must round-trip
// through load unchanged — keep verbatim. The envelope keys (`type`, `edge`,
// `from`, `to`) are SDK/wire-defined and already match in both cases.
const OPAQUE_EXPORT_ROW = new Set(['data']);
const LOAD_MODES = Object.values(LoadMode);

export interface OmnigraphOptions {
  /** Base URL of the omnigraph-server. e.g. `http://127.0.0.1:8080`. */
  baseUrl: string;
  /** Bearer token. Optional for unauthenticated servers. */
  token?: string;
  /** Inject a custom fetch (testing, tracing, polyfills). */
  fetch?: FetchLike;
  /** Target a cluster graph. Keep baseUrl at the server root (including any proxy prefix). */
  graphId?: string;
}

export interface SnapshotInput {
  branch?: string;
}

export interface AccessInput {
  branch?: string;
  targetBranch?: string;
}

export interface DiffInput extends ChangeFilterInput {
  from: string;
  to: string;
}

export default class Omnigraph {
  readonly cluster: ClusterResource;
  readonly blobs: BlobsResource;
  readonly changes: ChangesResource;
  readonly branches: BranchesResource;
  readonly commits: CommitsResource;
  readonly graphs: GraphsResource;
  readonly operations: OperationsResource;
  readonly queries: QueriesResource;
  readonly schema: SchemaResource;

  private readonly t: Transport;
  private readonly opts: OmnigraphOptions;

  constructor(opts: OmnigraphOptions) {
    this.opts = opts;
    this.t = new Transport(opts);
    this.cluster = new ClusterResource(this.t);
    this.blobs = new BlobsResource(this.t);
    this.changes = new ChangesResource(this.t);
    this.branches = new BranchesResource(this.t);
    this.commits = new CommitsResource(this.t);
    this.graphs = new GraphsResource(this.t);
    this.operations = new OperationsResource(this.t);
    this.queries = new QueriesResource(this.t);
    this.schema = new SchemaResource(this.t);
  }

  /**
   * Return a new client scoped to `graphId`, sharing this client's
   * `baseUrl`, `token`, and `fetch`. The original client is untouched —
   * use this to fan out across graphs in a multi-graph cluster:
   *
   *     await og.graph('alpha').snapshot();
   *     await og.graph('beta').query({ query: '...' });
   */
  graph(graphId: string): Omnigraph {
    return new Omnigraph({ ...this.opts, graphId });
  }

  /** Inspect this credential's allowed actions, without exposing policy rules. */
  access(input: AccessInput = {}, opts: CallOptions = {}): Promise<Access> {
    return this.t.request('GET', '/access', {
      query: { branch: input.branch, target_branch: input.targetBranch },
      signal: opts.signal,
      ifActor: opts.ifActor,
    });
  }

  /** Read one bounded page of changes between two resolved commits. */
  diff(input: DiffInput, opts: CallOptions = {}): Promise<Diff> {
    return this.t.request('GET', '/diff', {
      query: {
        from: input.from,
        to: input.to,
        page_token: input.pageToken,
        limit: input.limit?.toString(),
        kind: input.kind,
        type: input.type,
        op: input.op,
      },
      signal: opts.signal,
      ifActor: opts.ifActor,
      opaqueResponseKeys: new Set(['properties']),
    });
  }

  /**
   * Liveness probe. Unauthenticated; safe to call from any caller.
   */
  health(opts: CallOptions = {}): Promise<Health> {
    return this.t.request<Health>('GET', '/healthz', { signal: opts.signal });
  }

  /** Public OAuth resource metadata; 404 means it is not configured. */
  oauthMetadata(opts: CallOptions = {}): Promise<Record<string, unknown>> {
    return this.t.request('GET', '/.well-known/oauth-protected-resource', {
      signal: opts.signal,
      ifActor: opts.ifActor,
      opaqueResponse: true,
    });
  }

  /** Public OAuth metadata for a path such as mcp; credentials are never sent. */
  oauthMetadataAtResourcePath(
    resourcePath: string,
    opts: CallOptions = {},
  ): Promise<Record<string, unknown>> {
    const path = resourcePath.split('/').map(encodeURIComponent).join('/');
    return this.t.request(
      'GET',
      `/.well-known/oauth-protected-resource/${path}`,
      {
        signal: opts.signal,
        opaqueResponse: true,
      },
    );
  }

  /**
   * Readiness probe. Both 200 and 503 return graph availability counts;
   * check ready/status. Loading, blocked and draining states are not ready.
   */
  readiness(opts: CallOptions = {}): Promise<Readiness> {
    return this.t.request<Readiness>('GET', '/readyz', {
      signal: opts.signal,
      ifActor: opts.ifActor,
      acceptedStatuses: [503],
    });
  }

  /**
   * Run a GQ read query (`POST /query`). Read-only. Field names are
   * `query` / `name`; `params` is a free-form map matched to `$var`
   * placeholders in the query source. Pass a `bigint` for an integer beyond
   * `Number.MAX_SAFE_INTEGER` (such as a `U64` above `i64::MAX`); it is sent as
   * its decimal string, which the server binds exactly.
   */
  query(input: QueryInput, opts: CallOptions = {}): Promise<Read> {
    return this.t.request<Read>('POST', '/query', {
      body: input,
      signal: opts.signal,
      ifActor: opts.ifActor,
      opaqueBodyKeys: OPAQUE_PARAMS,
      opaqueResponseKeys: OPAQUE_READ_RESPONSE,
    });
  }

  /**
   * Run a GQ mutation (`POST /mutate`). **Destructive** — branch is updated
   * atomically.
   *
   * Pass `opts.ifGraphCommit` from a preceding read to reject stale decisions
   * with HTTP 412. Uses the dedicated capability route; never falls back to
   * an unconditional write on an older server. No requests are auto-retried.
   * For a data mutation, `commit` identifies this publication; `null` means a
   * successful no-op.
   *
   * A branch statement (`branch create|delete|merge …`) names
   * its branches itself: send it without `branch`, `name`, `params` or
   * `ifGraphCommit` (the server refuses them with HTTP 400). Its effect is in
   * `outcome`; create and delete return `commit: null` although they changed
   * state. A merge returns its own exact publication receipt; an already
   * up-to-date merge returns `commit: null`.
   */
  async mutate(
    input: MutationInput,
    opts: ConditionalCallOptions = {},
  ): Promise<Change> {
    this.t.checkPostInput('/mutate', input, {
      query: true, name: true, params: true, branch: true, settings: true,
    }, opts, true);
    if (opts.ifGraphCommit !== undefined) {
      return this.t.request<Change>('POST', '/mutate/if-graph-commit', {
        body: input,
        headers: { 'Omnigraph-If-Graph-Commit': opts.ifGraphCommit },
        signal: opts.signal,
        ifActor: opts.ifActor,
        opaqueBodyKeys: OPAQUE_PARAMS,
      });
    }
    const result = await this.t.request<Change>('POST', '/mutate', {
      body: input,
      signal: opts.signal,
      ifActor: opts.ifActor,
      opaqueBodyKeys: OPAQUE_PARAMS,
    });
    if (!validMutationReceipt(result))
      throw this.t.invalidResponse(
        'POST',
        '/mutate',
        'Invalid branch merge receipt',
      );
    return result;
  }

  /** Read every declared index on a branch without building any index. */
  indexStatus(
    input: IndexStatusInput = {},
    opts: CallOptions = {},
  ): Promise<IndexStatusReport> {
    return this.t.request('GET', '/index-status', {
      query: { branch: input.branch },
      signal: opts.signal,
      ifActor: opts.ifActor,
    });
  }

  // Read the mode once. A getter must not change a validated mode on the wire.
  private loadMode(path: string, input: { mode: unknown }, opts: CallOptions): LoadMode {
    const requested = input?.mode;
    const mode = LOAD_MODES.find((candidate) => candidate === requested);
    if (!mode)
      throw this.t.invalidRequest(
        'POST',
        path,
        requested === 'merge'
          ? "Load mode 'merge' was removed. Choose 'replace' for whole rows or 'upsert' to preserve omitted fields."
          : `A load requires an explicit mode from ${LOAD_MODES.join(', ')}.`,
      );
    if ('check' in input || 'check' in opts)
      throw this.t.invalidRequest(
        'POST',
        path,
        'Use checkLoad or checkLoadNdjson for validation. The SDK refuses the check flag.',
      );
    return mode;
  }

  private loadBody(path: string, input: IngestInput, opts: CallOptions) {
    const mode = this.loadMode(path, input, opts);
    this.t.checkPostInput(path, input, {
      data: true, branch: true, from: true, mode: true, check: false,
    }, opts);
    return {
      body: { branch: input.branch, from: input.from, mode, data: input.data },
      signal: opts.signal,
      ifActor: opts.ifActor,
    };
  }

  private ndjsonBody(path: string, input: LoadNdjsonInput, opts: CallOptions) {
    const mode = this.loadMode(path, input, opts);
    this.t.checkPostInput(path, input, {
      ndjson: true, branch: true, from: true, mode: true, check: false,
      onError: true, maxRejected: true,
    }, opts);
    return {
      mode,
      rawBody: { content: input.ndjson, contentType: 'application/x-ndjson' },
      signal: opts.signal,
      ifActor: opts.ifActor,
    };
  }

  private checkedLoad(path: string, mode: LoadMode, report: LoadReport): LoadReport {
    if (report?.status !== LoadStatus.CHECKED || report.mode !== mode ||
        report.commit !== null || report.branchCreated !== false)
      throw this.t.invalidResponse('POST', path, 'Invalid load check receipt');
    return report;
  }

  /**
   * Bulk-load NDJSON into a branch. Use `upsert` to preserve omitted fields
   * on a match or `replace` to write complete rows. Reconcile an ambiguous
   * response before retrying. For validation only, use {@link checkLoad}.
   *
   * **Branch creation is opt-in.** Without `from`, the target `branch` must
   * already exist — a missing branch is a {@link NotFoundError} (404), never an
   * implicit fork. Pass `from` to fork-if-missing.
   */
  async load(input: IngestInput, opts: CallOptions = {}): Promise<Ingest> {
    return this.t.request<Ingest>('POST', '/load', this.loadBody('/load', input, opts));
  }

  /** Validate a JSON load without creating a branch or publishing a commit. */
  async checkLoad(input: IngestInput, opts: CallOptions = {}): Promise<LoadReport> {
    const request = this.loadBody('/load/check', input, opts);
    const report = await this.t.request<LoadReport>('POST', '/load/check', request);
    return this.checkedLoad('/load/check', request.body.mode, report);
  }

  /**
   * Load one strict, bounded graph-level NDJSON batch (`POST /load/ndjson`,
   * `Content-Type: application/x-ndjson`). Use {@link checkLoadNdjson} for validation only.
   * With `onError: 'skip'`, accepted records publish together. Inspect
   * `status`, `rejectedCount` and `rejected` before using the result.
   *
   * Each nonblank line is exactly one node envelope
   * `{"type":"<Node>","data":{...}}` or edge envelope
   * `{"edge":"<Edge>","from":"<src-id>","to":"<dst-id>","data":{...}}`.
   * An oversized batch is refused with a 413. Split an incremental load
   * only if each batch can commit independently. Keep every row of a type
   * in one request for `overwrite`, which replaces that type in full.
   *
   * Choose an explicit `mode` as for {@link load}.
   * Reconcile an ambiguous response before retrying. **Branch creation is
   * opt-in**: without `from`, the target `branch` must already exist.
   */
  async loadNdjson(
    input: LoadNdjsonInput,
    opts: CallOptions = {},
  ): Promise<GraphBatchLoad> {
    const { mode, ...request } = this.ndjsonBody('/load/ndjson', input, opts);
    return this.t.request<GraphBatchLoad>('POST', '/load/ndjson', {
      ...request,
      query: {
        branch: input.branch,
        from: input.from,
        mode,
        on_error: input.onError,
        max_rejected: input.maxRejected?.toString(),
      },
    });
  }

  /** Validate a raw batch without publishing, including any skip limits. */
  async checkLoadNdjson(input: LoadNdjsonInput, opts: CallOptions = {}): Promise<LoadReport> {
    const { mode, ...request } = this.ndjsonBody('/load/ndjson/check', input, opts);
    const report = await this.t.request<LoadReport>('POST', '/load/ndjson/check', {
      ...request,
      query: {
        branch: input.branch,
        from: input.from,
        mode,
        on_error: input.onError,
        max_rejected: input.maxRejected?.toString(),
      },
    });
    return this.checkedLoad('/load/ndjson/check', mode, report);
  }

  /**
   * Get a snapshot of the latest commit on a branch. Read-only.
   */
  snapshot(
    input: SnapshotInput = {},
    opts: CallOptions = {},
  ): Promise<Snapshot> {
    return this.t.request<Snapshot>('GET', '/snapshot', {
      query: { branch: input.branch },
      signal: opts.signal,
      ifActor: opts.ifActor,
    });
  }

  /**
   * Stream the contents of a branch as NDJSON. Returns an async iterator —
   * iterate with `for await (const row of og.export(...))` to avoid buffering.
   *
   * **Iterate at most once.** The iterable lazily issues `POST /export` from
   * its `[Symbol.asyncIterator]()`, so a second iteration would re-hit the
   * server. Bind the iterator to a variable if you need to peek.
   *
   * **Cancellation.** Aborting `opts.signal` mid-iteration terminates the
   * fetch and lets the `for await` reject; the upstream connection is
   * cancelled in `ndjsonIterator`'s `finally`.
   *
   * The default row type is `Record<string, unknown>` (rows are
   * user-schema-driven). Pass an explicit `T` if your caller already
   * knows the row shape: `og.export<MyRow>({ branch: 'main' })`.
   */
  export<T = Record<string, unknown>>(
    input: ExportInput = {},
    opts: CallOptions = {},
  ): AsyncIterable<T> {
    const t = this.t;
    return {
      async *[Symbol.asyncIterator]() {
        const response = await t.stream('POST', '/export', {
          body: input,
          signal: opts.signal,
          ifActor: opts.ifActor,
        });
        yield* ndjsonIterator<T>(response, { opaqueKeys: OPAQUE_EXPORT_ROW });
      },
    };
  }
}
