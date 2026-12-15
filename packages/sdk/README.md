# @modernrelay/omnigraph

TypeScript client for **Omnigraph 0.18.2** (HTTP contract 0.15), with typed errors, exact write receipts,
streaming exports, and cluster deployment APIs. Requires Node.js 22 or newer.

```sh
npm install @modernrelay/omnigraph
```

## Connect and query

```ts
import Omnigraph from '@modernrelay/omnigraph';

const og = new Omnigraph({
  baseUrl: 'http://127.0.0.1:8080', // server root
  graphId: 'alpha',
  token: process.env.OMNIGRAPH_TOKEN,
});

const result = await og.query({
  query: 'query find($name: String) { match { $p: Person { name: $name } } return { $p.name, $p.age } }',
  name: 'find',
  params: { name: 'Alice' },
  branch: 'main',
});
console.log(result.rows, result.graphCommitId);
```

Use the server root as `baseUrl`; select a graph with `graphId` or
`og.graph('beta')`. Graph-scoped methods refuse a missing graph before sending
requests. Server methods such as health, readiness, graph listing, and cluster
management do not require a graph ID.

The SDK checks discovery before authenticated data requests, sends the
`Omnigraph-Http-Api` contract its pinned spec requires (`HTTP_API_CONTRACT`), and
checks the response contract before exposing data. A server on another contract
is refused; upgrade the server and clients together. Proxies and
custom fetch implementations must preserve this response header. No redirects
or automatic request retries are performed.

Public fields use camelCase. User data stays unchanged: query parameters,
result row keys, entity properties, and captured deployment content retain
exact spelling.

Put branch and preview fields in the input, separate from call options.
For example, `await og.branches.merge({ source: 'topic', dryRun: true })`
previews a merge. Omitting `dryRun` requests a real merge. The SDK rejects
`dry_run`, a second argument containing `dryRun`, and other unknown top-level
keys before any network request. This check covers `branches.merge`,
`branches.create`, `load`, `loadNdjson`, `checkLoad`, `checkLoadNdjson`, `mutate` and `queries.invoke`.
The server checks the names inside stored query `params` against the registered
declaration. Older servers may ignore undeclared names.

## Write and verify

```ts
const changed = await og.mutate({
  query: 'query setAge($name: String, $age: I32) { update Person set { age: $age } where name = $name }',
  params: { name: 'Alice', age: 31 },
  branch: 'main',
}, { ifGraphCommit: result.graphCommitId! });

if (changed.commit) {
  console.log(changed.commit.graphCommitId); // this operation's publication
}
```

A publishing mutation, load, or merge returns its exact commit
receipt. A data mutation with `commit: null` is a successful no-op. Branch
create/delete return their effect without a commit; an already-up-to-date
merge also publishes no commit. GQ branch statements name their own branches
and must omit the request `branch`.

For read-modify-write, use the read's `graphCommitId` as `ifGraphCommit`.
HTTP 412 means the conditional write had no effects: re-read and reconsider.
The SDK never falls back to an unconditional write.

A timeout, abort, or lost response does not cancel an accepted server operation.
Reconcile intended content and relevant history before replaying a write.
Separately reading the branch head does not identify which writer committed.

## Load or check data

Every load and check requires a `mode`. For a type with `@key`, include every
key property and both endpoints of an edge.

| Mode | Effect |
| --- | --- |
| `append` | Insert new rows. An existing identity fails the batch. |
| `upsert` | Require `@key`. Preserve omitted properties on a match. Explicit `null` clears a nullable property. A new row needs all required properties. |
| `replace` | Write complete rows by identity. Omitted nullable properties become null. Other rows remain. |
| `overwrite` | Replace the entire contents of each type in the batch. |

With `Person.name` as the key, check a batch and then write it on a review branch.

```ts
await og.branches.create({ name: 'review', from: 'main' });
const batch = {
  branch: 'review',
  mode: 'upsert',
  data: '{"type":"Person","data":{"name":"Bob","age":28}}\n',
} as const;
await og.checkLoad(batch);
await og.load(batch);
const receipt = await og.branches.merge({ source: 'review', target: 'main' });
await og.branches.delete('review');
```

`checkLoad` and `checkLoadNdjson` use dedicated validation routes. They never
fall back to a write. A check creates no branch or commit and reserves no
keys. The write validates again against the state it finds. The SDK refuses
the legacy `check` option on all four methods.

Use `from` to create a missing branch on a write. `loadNdjson` accepts node
and edge envelopes as a raw NDJSON body. Explicit entity identity is top-level
`id`.

After HTTP 413, split an incremental load only if each batch can commit
independently. Keep all rows of each type together for `overwrite`. Repeating
`overwrite` for the same type discards the previous batch.

By default, a bad record fails the load. With `loadNdjson`, you can skip
record-level errors on `append`, `replace` or `upsert` and bound the number of rejections.

```ts
const report = await og.loadNdjson({
  branch: 'main',
  mode: 'upsert',
  ndjson: batch.data,
  onError: 'skip',
  maxRejected: 5,
});
console.log(report.status, report.commit?.graphCommitId, report.rejectedCount);
for (const record of report.rejected ?? []) console.log(record.line, record.reason);
```

Accepted records publish together. Exceeding the rejection limit or a
batch-level failure such as a duplicate key refuses the batch. A
`nothing_published` result has no data commit. After publication, inspect
`indexesNotCurrent` for indexes that need work. An `indexCheckError` means
the post-load check failed and the load succeeded.

## Read resources and stream data

```ts
await og.schema.get();
await og.snapshot({ branch: 'main' });
const { indexes } = await og.indexStatus({ branch: 'main' });
for (const index of indexes) console.log(index.typeKey, index.property, index.state, index.remedy);
const { commits, headCommitId, nextPageToken } = await og.commits.list({ branch: 'main', limit: 100 });
await og.commits.retrieve(commitId);
await og.queries.list();
await og.queries.invoke('find_person', { params: { name: 'Alice' }, branch: 'main' });

for await (const record of og.export({ branch: 'main', typeNames: ['Person'] })) {
  // Consume incrementally. An early break closes the response.
}
```

`og.branches.listDetailed()` returns `{ branches, details }`: branch identity,
its `head` commit when available, the branch and commit it started `from`, and
`createdAt`/`updatedAt` (Unix epoch microseconds). Listings can include
branches that are not ready or are retiring. `head` and `updatedAt` may be absent
or null; `retirementPending` signals retirement in progress. Do not assume that
a listed branch can already be queried or that every detail has a commit.
A read ordered by `nearest`,
`bm25` or `rrf()` reports `ranking`: the search, its score `order`, whether it
was `exhaustive`, and the `scoreColumns` holding the score. Pass a `bigint`
parameter for an integer beyond `Number.MAX_SAFE_INTEGER`, such as a `U64` above
`i64::MAX`; it is sent as its exact decimal string.

Snapshots report `graphBranch`, `graphManifestVersion`, and `datasets`.
Published dataset versions identify the graph snapshot. Export returns NDJSON records. Network stream failures and malformed NDJSON
reject iteration. Consume to completion before treating an export as complete.

```ts
const page = await og.changes.poll({ branch: 'main', start: 'now', limit: 100 });
const diff = await og.commits.changes(commitId, { kind: ['node'], limit: 100 });
```

Change methods return one bounded page. Follow `nextPageToken` using `pageToken`,
keeping filters and branch unchanged and omitting `start`/`cursor`. Page tokens
are not durable cursors. Apply complete feed commit blocks idempotently by
`graphCommitId` and persist the terminal cursor with the applied data.

A 410 `changeFeedGap` requires `og.changes.baseline({ branch: 'main' })`. This
streams nodes and edges, followed by `{ baseline: { snapshotCommitId,
resumeCursor } }` only after clean completion. Install the complete snapshot
before saving the cursor. The SDK does not own consumer storage.

```ts
const selector = { entity: 'node' as const, type: 'Document', id: 'manual', property: 'content' };
const metadata = await og.blobs.stat(selector);
const bytes = await og.blobs.get({ ...selector, range: 'bytes=0-1023' });
```

Blob read methods return raw `Response` objects, preserving headers and streams.
GET may return 200, 206, 302 (external reference; never followed), or 304.
Both accept `branch` or commit-ID `snapshot`, `ifMatch`, and `ifNoneMatch`;
GET also accepts `range` and `ifRange`. HEAD failures have no JSON body.
The `Omnigraph-Snapshot-Id` response header is diagnostic identity, not a
snapshot request value. `blobs.put({ ...selector, data: new Uint8Array(...) })`
sends raw bytes, optionally guarded by `ifMatch`. `blobs.clear(selector)` sets a
nullable cell to null. Both return a JSON `BlobWrite` receipt; an already-null
clear returns `commit: null`. Neither operation is retried automatically.

## Live deployments

Schema, query, policy, provider, Blob-binding, and graph lifecycle changes use
cluster deployments. For normal operator workflows, use
`omnigraph cluster plan/apply --target NAME --config DIR` with a local configuration bundle.
Removing a graph declaration deletes its managed storage and history.

Integrations that already produce the server's captured deployment bundle can
use the SDK directly. The bundle contains frozen source bytes and their
identities; these methods do not parse YAML or open local files.

```ts
await og.cluster.plan({ deployment: capturedDeployment });
const accepted = await og.cluster.apply({ deploymentId, deployment: capturedDeployment });
const observed = await og.cluster.getDeployment(deploymentId);
const cluster = await og.cluster.status();
```

Allocate and retain the exact deployment ID before submission. Acceptance is
not activation: inspect `inProgress`, the durable `deployment` result, and
`active`. After a disconnect, observe the same ID; never resubmit just because
the response was lost. The SDK performs one data request per method and does not
poll or retry for you. Nested `deployment`, `plan`, and `status` documents keep
the server's exact wire keys.

## Recorded operations

A cluster server started with `OMNIGRAPH_OPERATION_ROUTES=true` runs `optimize`
on a graph's `main` while it serves, and records the run under an id the
caller chooses (omnigraph-server 0.16). Every route needs the `maintain`
action on `main`.

```ts
import { newOperationId, OperationState } from '@modernrelay/omnigraph';

const operationId = newOperationId(); // keep it before you submit
await og.operations.optimize({ operationId, maxGateHoldMs: 30_000 });
// Stopping the wait (here after ten minutes) leaves the run going on the server.
const result = await og.operations.wait(operationId, { signal: AbortSignal.timeout(600_000) });
if (result.lookup === 'unknown') {
  // The record no longer holds the id. This does not prove the run never
  // happened; never resubmit the same work under this id.
} else if (result.operation?.state === OperationState.SUCCEEDED) {
  for (const d of result.operation.outcome.datasets ?? []) console.log(d.typeKey, d.outcome, d.reason);
}
```

`optimize` resolves once the run is durably accepted (or already terminal).
While the server's record still holds the id (it keeps the 32 newest terminal
operations), the same id and request (same graph, branch, request and
principal) returns the existing record; an evicted id is refused as expired.
The same id with another request is a `ConflictError`, and another active
operation a `TooManyRequestsError` with `retryAfter`. After a lost response,
look the id up with `get` instead of submitting again. `lookup: 'unknown'`
does not prove the run never happened. Every reply must be a receipt for the
id; anything else is an `ApiContractError`. `wait` only calls the lookup and
rejects on its first failure, and retrying a lookup is always safe, a 500
`outcome_unknown` included (a lookup can settle a publication in doubt).
`cancel` asks an `accepted` or `running` operation to stop at its next safe
boundary. The record keeps the first accepted request as
`cancellationRequest` with `by` and `at`, even if the run succeeds.
During `publishing` the server records the request without signalling the run.
Only `cancelled` means it stopped. A `succeeded` run can
still have `deferred` or `failed` datasets, and an `optimized` one can carry
`reason: 'index_failed'`. The record type follows the 0.18 server. The spec
leaves it open, so read unknown fields from the object.

## Errors and cancellation

```ts
import { ApiContractError, PreconditionFailedError, NetworkError } from '@modernrelay/omnigraph';

try {
  await og.query({ query: '...' }, { signal: AbortSignal.timeout(5_000) });
} catch (error) {
  if (error instanceof ApiContractError || error instanceof NetworkError) {
    console.error(error.requestDispatched, error.outcomeUnknown);
  } else if (error instanceof PreconditionFailedError) {
    console.error(error.preconditionFailure);
  } else throw error;
}
```

Methods accept an `AbortSignal`; authenticated operations also accept `ifActor` to require a particular credential identity before execution. Typed errors retain `status`, `code`,
`requestId`, and structured `body`. Discovery refusal sets
`requestDispatched: false`; a failure after a write was sent may set
`outcomeUnknown: true`. An HTTP status alone does not establish retry safety.

A 403 is `ForbiddenError`; its subclass `NotAdmittedError` (`not_admitted`)
means an OIDC token is valid but the server admits no principal for its
subject: signing in again cannot help, the server's operator must admit it.
A refusal whose disposition says `effects: none` is never `outcomeUnknown`; code
`outcome_unknown`, or effects `unknown` or `partial`, always is, on any route.
`WriterFencedError` (409 `writer_fenced`, a `ConflictError`) means another
process claimed the branch; `writerFenced` holds the epochs and nothing was
written. A merge with `dryRun` writes nothing, so a lost answer is not
`outcomeUnknown`; a reply that is not a dry-run receipt is.

From omnigraph-server 0.16 a graph with no applied policy refuses reads too
(`ForbiddenError`), a request setting above the server's resource budget is a
`BadRequestError`, and a conditional mutation that loses a race is a
`PreconditionFailedError` with `preconditionFailure`.

Inspect 409 details: merge/key conflicts require a decision;
`fullTextIndexRebuildRequired` needs operator maintenance. A 503 can mean a
known graph is loading or unavailable; 404 means the target is unknown.
`readiness()` returns readiness information even when its status is 503.
Use readiness, not liveness, for traffic admission.

## Authorization and upgrades

Credentials resolve actors at the server. Permissions come from the cluster's
Cedar policy. `og.graphs.list()` returns the full catalog and requires
`graph_list`; cluster deployment operations require `config_manage`. A token
does not imply write permission.

`og.graphs.discover()` requests names and IDs without storage or runtime
metadata. Since 0.17.1, an admitted identity can discover every registered graph
even without access to its data. Discovery does not grant read or write access,
and it is not a replacement for the catalog permission required by static-token
listing. This differs from 0.17.0, which limited discovery to granted graphs;
use the server's access checks, not discovery membership, to decide what an
actor may do.

Schema changes use cluster deployments; `schema.apply()` and the old HTTP
compatibility routes are unavailable.
Existing data migration depends on its storage format; follow the authoritative
[upgrade guide](https://github.com/ModernRelay/omnigraph/blob/main/docs/user/operations/upgrade.md).
The SDK does not convert stored graphs or legacy credentials.

`SERVER_VERSION` identifies the pinned server release and `HTTP_API_CONTRACT`
the header contract its spec requires. The SDK package version matches the
pinned release, including its patch number. Each client has
isolated configuration and supports a custom `fetch` for testing or tracing.

## Upgrading from 0.18.1

Upgrade the server, CLI and SDK together. HTTP contract `0.15` protects
against executing a strict `insert` on a server that silently replaces rows.
Review stored queries as well as GQ sent through `mutate`.

- GQ `insert` now fails on a matching key. Use `upsert` for partial writes or
  `replace` for the previous whole-row behavior. Both require `@key` in GQ.
  A node `update` still changes matching rows only.
- To keep a field on a matching row, leave its assignment out of the GQ
  `upsert`. If the query assigns `age: $age` and declares `$age: I32?`,
  omitting `age` from `params` binds null and clears a nullable age.
- Every load now requires an explicit mode. Replace `LoadMode.MERGE`, the
  string `'merge'` and omitted modes with `LoadMode.REPLACE` to preserve the
  former behavior. Use `LoadMode.UPSERT` to keep fields absent from incoming
  records. Choose `replace` when restoring exported rows that omit null-valued
  properties. Branch merges are unchanged.
- Use `checkLoad` or `checkLoadNdjson` for a [validation run](#load-or-check-data).

## Upgrading from 0.17

Omnigraph 0.18 introduced `indexStatus`, readiness index counts and the new
load reports. The `Ingest` and `GraphBatchLoad` types now alias `LoadReport`.
Handle an absent or null `uri`. Branch details include `writerEpoch` and
`held`, and `writerFenced` can include `admission` and `currentAdmission`.

When a branch operation needs a snapshot released by cleanup, select a
retained snapshot after `GoneError` (410 `snapshot_released`). The old
`branch_start_refusal` reason `not_retained` is gone. For `ConflictError`
(409 `staged_object_expired`), inspect the disposition before retrying.

## Upgrading from 0.16

Handle absent or null branch `head` and `updatedAt` values and inspect
`retirementPending` before using branch details. The new `branch_exists`,
`branch_deleted`, and `branch_not_ready` codes are `ConflictError` responses;
inspect their disposition before deciding whether a request may have had effects.
Graph discovery follows the 0.17.1 identity rules described above. Upgrade the
CLI and server together and consult the tagged upgrade guide for stored graphs.

## Upgrading from 0.14

Available routes, fields and authorization behavior depend on the server release. `listDetailed()` and `ranking` need
omnigraph-server 0.15, and `operations` and `writer_fenced` need 0.16. New in
0.16: `og.operations`, `newOperationId`, `WriterFencedError`, the `maintain`
access action, and dry-run merges classified as reads. New in 0.15: `branches.listDetailed()`, `Read.ranking` with the
`SearchFunction` and `RankOrder` enums, `Access.clientId`,
`Settings.changeLineage`, `NotAdmittedError`, and exact `bigint` parameters.
See [CHANGELOG.md](../../CHANGELOG.md).

## Upgrading from 0.13

Upgrade server and client together. This SDK requires HTTP contract `0.15`.

- `commits.list()` now returns `{ commits, headCommitId?, nextPageToken? }`,
  preserving the server's page metadata. Use `listing: 'history'` (default),
  `'unpublished'`, or `'unattached'`; only history accepts `limit`/`pageToken`.
  Continue with the same branch and `pageToken`, retaining the returned head.
- `commits.publish(id)` returns the publication receipt. `commits.drop(id)`
  resolves to `undefined` on HTTP 204. Branch deletion and Blob clearing still
  return their JSON receipts; do not treat every DELETE as empty.
- `access({ branch, targetBranch })` returns `actorId`, `graphWide`, and scoped
  `actions`. `diff({ from, to })`, `branches.diff({ source, target })` and
  `branches.mergeBase({ source, target })` expose bounded review operations.
- `branches.create` accepts `fromCommit`; `branches.merge` accepts `dryRun`
  or `asCommit`. Branch names pass through exactly as written.
- Public enums now follow the specification: `EntityKind` replaces
  `BlobEntityKind`/`EntityKindOutput`, `ChangeOp` replaces `ChangeOpOutput`, and
  `MergeConflictKind` replaces `MergeConflictKindOutput`.
- Errors expose the server's `disposition` (effect knowledge and next action)
  alongside their precise `code`. Transport loss still reports uncertainty;
  neither that report nor a retry hint causes an automatic replay.

Use `oauthMetadataAtResourcePath('mcp')` for path-specific OAuth metadata;
these public requests never include credentials or actor preconditions.

## License

MIT
