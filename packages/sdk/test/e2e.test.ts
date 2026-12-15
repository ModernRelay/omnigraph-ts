// Run through `pnpm run test:e2e`: the shared fixture owns bootstrap, readiness,
// policies, seed data, and server cleanup. No production roots are used.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Omnigraph, {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  BranchMergeOutcome,
  LoadMode,
  LoadOnError,
  LoadStatus,
  NotFoundError,
  PreconditionFailedError,
  RangeNotSatisfiableError,
  SERVER_VERSION,
  HTTP_API_CONTRACT,
  UnauthorizedError,
  RankOrder,
  SearchFunction,
  OperationLookup,
  OperationState,
  isTerminal,
  newOperationId,
  type ChangeBaselineRecord,
  type EntityChange,
} from '../src';

const E2E_ENABLED = process.env.OMNIGRAPH_E2E === '1';
const BASE_URL = process.env.OMNIGRAPH_BASE_URL ?? 'http://127.0.0.1:18080';
const TOKEN = process.env.OMNIGRAPH_TOKEN;
const GRAPH_ID = process.env.OMNIGRAPH_GRAPH_ID;
const FIXTURE_QUERIES = readFileSync(new URL('./fixtures/queries.gq', import.meta.url), 'utf8');

// Track branches to clean up after the suite — best-effort, since a recent
// merge can leave a branch flagged 'active' transiently. See MR-811 family.
const branchesToCleanup: string[] = [];
let og: Omnigraph;

function findPerson(branch: string, name: string) {
  return og.query({ query: FIXTURE_QUERIES, name: 'find_person', params: { name }, branch });
}

// Capture the real CLI's frozen bundle through its existing served-plan path.
// This avoids copying cluster source resolution and digest rules into the SDK.
async function captureDeployment(dir: string): Promise<Record<string, unknown>> {
  let captured: Record<string, unknown> | undefined;
  const proxy = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      if (req.url === '/cluster/plan') captured = JSON.parse(body.toString()).deployment;
      const upstream = await fetch(`${BASE_URL}${req.url}`, {
        method: req.method,
        headers: { 'Omnigraph-Http-Api': HTTP_API_CONTRACT, authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: body.length ? body : undefined,
      });
      res.writeHead(upstream.status, { 'Omnigraph-Http-Api': upstream.headers.get('Omnigraph-Http-Api') ?? '', 'content-type': 'application/json' });
      res.end(await upstream.text());
    } catch (error) { res.writeHead(502); res.end(String(error)); }
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('no proxy port');
  // The fixture proxy owns the test token; the CLI's loopback target is anonymous.
  writeFileSync(join(dir, 'capture.json'), JSON.stringify({ version: 1, targets: { capture: { kind: 'server', endpoint: `http://127.0.0.1:${address.port}`, auth: { provider: 'anonymous' } } } }));
  try {
    await promisify(execFile)(process.env.OMNIGRAPH_BIN ?? 'omnigraph', [
      'cluster', 'plan', '--config', dir, '--target', 'capture', '--operator-config', join(dir, 'capture.json'), '--json',
    ], { env: process.env, timeout: 20_000 }).catch((error: { stdout?: string; stderr?: string }) => {
      throw new Error(`CLI capture failed: ${error.stdout ?? ''}${error.stderr ?? ''}`, { cause: error });
    });
    if (!captured) throw new Error('CLI did not submit its captured deployment');
    return captured;
  } finally { await new Promise<void>((resolve) => proxy.close(() => resolve())); }
}

async function deploymentId(): Promise<string> {
  const { status } = await og.cluster.status();
  return `${status.ledger_id}:${status.next_sequence}:01ARZ3NDEKTSV4RRFFQ69G5FAV`;
}

async function waitForDeployment(id: string) {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const result = await og.cluster.getDeployment(id);
    if (!result.inProgress) {
      expect(result.active).toBe(true);
      expect(result.deployment).toMatchObject({ status: 'complete', result: { id, converged: true } });
      return result;
    }
    if (Date.now() > deadline) throw new Error(`deployment ${id} did not activate`);
    await delay(20);
  }
}

describe.skipIf(!E2E_ENABLED)('e2e: live omnigraph-server', () => {
  beforeAll(() => {
    // Fail before dispatch when the fixture is not configured.
    if (!GRAPH_ID || !process.env.OMNIGRAPH_E2E_CLUSTER_DIR || !process.env.OMNIGRAPH_E2E_SERVER_PID) {
      throw new Error('Run through pnpm test:e2e with its isolated local cluster fixture');
    }
    og = new Omnigraph({ baseUrl: BASE_URL, token: TOKEN, graphId: GRAPH_ID });
  });

  afterAll(async () => {
    if (!og) return;
    for (const name of branchesToCleanup) {
      try {
        await og.branches.delete(name);
      } catch {
        // ignore — cleanup is best-effort
      }
    }
  });

  describe('connectivity', () => {
    it('GET /healthz returns ok', async () => {
      const h = await og.health();
      expect(h.status).toBe('ok');
      expect(typeof h.version).toBe('string');
    });

    it('refuses a wrong contract before mutation effects and never retries the write', async () => {
      const before = await findPerson('main', 'contract-refusal');
      let writes = 0;
      const wrongContract = new Omnigraph({ baseUrl: BASE_URL, token: TOKEN, graphId: GRAPH_ID,
        fetch: async (input, init) => {
          if (init?.method === 'POST') {
            writes++;
            const headers = new Headers(init.headers);
            headers.set('Omnigraph-Http-Api', '0.14');
            return fetch(input, { ...init, headers });
          }
          return fetch(input, init);
        },
      });
      await expect(wrongContract.mutate({ query: FIXTURE_QUERIES, name: 'add_person', params: { name: 'contract-refusal', age: 1 } })).rejects.toMatchObject({
        status: 400, code: 'api_contract_mismatch',
      });
      expect(writes).toBe(1);
      expect(await findPerson('main', 'contract-refusal')).toEqual(before);
    });

    it('the running server matches the pinned release exactly', async () => {
      const h = await og.health();
      expect(h.version).toBe(SERVER_VERSION);
    });
  });

  describe('graphs registry + cluster routing', () => {
    it('graphs.list returns the configured graph (and beta)', async () => {
      const graphs = await og.graphs.list();
      const ids = graphs.map((g) => g.graphId);
      expect(ids).toContain(GRAPH_ID);
      expect(ids).toContain('beta');
    });

    it('a static reader cannot use the catalog or identity-only discovery', async () => {
      const reader = new Omnigraph({
        baseUrl: BASE_URL, token: 'reader-token', graphId: GRAPH_ID,
      });
      // A working graph credential is neither the graph_list permit nor an
      // admitted identity. The two inventory routes remain distinct.
      expect((await reader.snapshot()).datasets.length).toBeGreaterThan(0);
      await expect(reader.graphs.list()).rejects.toMatchObject({
        name: 'ForbiddenError', status: 403, code: 'forbidden', outcomeUnknown: false,
      });
      await expect(reader.graphs.discover()).rejects.toMatchObject({
        name: 'ForbiddenError', status: 403, code: 'forbidden', outcomeUnknown: false,
      });
    });

    it('og.graph("beta") routes under /graphs/beta and returns a snapshot', async () => {
      const beta = og.graph('beta');
      const s = await beta.snapshot({ branch: 'main' });
      expect(s.graphBranch).toBe('main');
      expect(s.datasets.length).toBeGreaterThan(0);
    });
  });

  describe('snapshot', () => {
    it('GET /snapshot?branch=main returns node and edge entity counts', async () => {
      const s = await og.snapshot({ branch: 'main' });
      expect(s.graphBranch).toBe('main');
      expect(s.graphManifestVersion).toBeGreaterThan(0);
      const person = s.datasets.find((d) => d.typeName === 'Person' && d.entityKind === 'node');
      expect(person?.entityCount).toBe(4);
      const knows = s.datasets.find((d) => d.typeName === 'Knows' && d.entityKind === 'edge');
      expect(knows?.entityCount).toBe(3);
    });
  });

  describe('branches', () => {
    it('list contains main', async () => {
      const branches = await og.branches.list();
      expect(branches).toContain('main');
    });

    it('create + list + delete round-trip', async () => {
      const name = `e2e-create-${Date.now()}`;
      branchesToCleanup.push(name);
      await og.branches.create({ name, from: 'main' });
      const after = await og.branches.list();
      expect(after).toContain(name);
      await og.branches.delete(name);
      const after2 = await og.branches.list();
      expect(after2).not.toContain(name);
      branchesToCleanup.pop();
    });

    it('an existing branch refuses a create with known no effects and no retry', async () => {
      const name = `e2e-existing-${Date.now()}`;
      branchesToCleanup.push(name);
      await og.branches.create({ name, from: 'main' });
      const before = (await og.branches.listDetailed()).details.find((d) => d.name === name);
      let attempts = 0;
      const client = new Omnigraph({
        baseUrl: BASE_URL, token: TOKEN, graphId: GRAPH_ID,
        fetch: async (input, init) => {
          if (init?.method === 'POST') attempts++;
          return fetch(input, init);
        },
      });
      const error = await client.branches.create({ name, from: 'main' }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        status: 409, code: 'branch_exists', requestDispatched: true,
        outcomeUnknown: false, disposition: { effects: 'none', action: 'refresh' },
      });
      expect(attempts).toBe(1);
      expect((await og.branches.listDetailed()).details.find((d) => d.name === name)).toEqual(before);
    });

    it('publishing merge returns its exact receipt and no-op merge returns null', async () => {
      const source = `e2e-merge-src-${Date.now()}`;
      const target = `e2e-merge-target-${Date.now()}`;
      branchesToCleanup.push(source, target);
      await og.branches.create({ name: source, from: 'main' });
      await og.branches.create({ name: target, from: 'main' });
      const changed = await og.mutate({ query: FIXTURE_QUERIES, name: 'add_person', params: { name: 'merge-person', age: 20 }, branch: source });
      const merged = await og.branches.merge({ source, target });
      expect(merged.outcome).toBe(BranchMergeOutcome.FAST_FORWARD);
      expect(merged.commit?.graphBranch).toBe(target);
      expect(merged.commit?.mergedParentCommitId).toBe(changed.commit?.graphCommitId);
      expect(await og.commits.retrieve(merged.commit!.graphCommitId)).toEqual(merged.commit);
      const unchanged = await og.branches.merge({ source, target });
      expect(unchanged.outcome).toBe(BranchMergeOutcome.ALREADY_UP_TO_DATE);
      expect(unchanged.commit).toBeNull();
    });

    it('listDetailed reports each branch head and where it started', async () => {
      const name = `e2e-detail-${Date.now()}`;
      branchesToCleanup.push(name);
      const created = await og.branches.create({ name, from: 'main' });
      const listing = await og.branches.listDetailed();
      expect(listing.branches).toEqual(await og.branches.list());
      expect(listing.details.map((d) => d.name)).toEqual(listing.branches);
      const detail = listing.details.find((d) => d.name === name)!;
      expect(detail.writerEpoch).toBeGreaterThanOrEqual(0);
      expect(typeof detail.held).toBe('boolean');
      expect(detail.from).toBe('main');
      expect(detail.fromCommitId).toBe(created.fromCommitId);
      expect(detail.head).toBeTruthy();
      expect(detail.head?.graphCommitId).toBe(detail.fromCommitId);
      expect(detail.updatedAt).toBeGreaterThan(0);
      const main = listing.details.find((d) => d.name === 'main')!;
      expect(main.from).toBeUndefined();
      expect(main.head?.graphCommitId).toBe((await findPerson('main', 'Alice')).graphCommitId);
    });

    it('idempotent re-merge yields already_up_to_date', async () => {
      const src = `e2e-idempotent-${Date.now()}`;
      branchesToCleanup.push(src);
      await og.branches.create({ name: src, from: 'main' });
      await og.branches.merge({ source: src, target: 'main' });
      const m2 = await og.branches.merge({ source: src, target: 'main' });
      expect(m2.outcome).toBe(BranchMergeOutcome.ALREADY_UP_TO_DATE);
    });
  });

  describe('queries', () => {
    it('binds a U64 parameter above i64::MAX sent as a bigint', async () => {
      const q = 'query q($n: U64) { match { $p: Person { name: "Alice" } } return { $p.name } }';
      const r = await og.query({ query: q, params: { n: 18446744073709551615n } });
      expect(r.rowCount).toBe(1);
      // One past U64::MAX is refused at bind time, before execution.
      await expect(og.query({ query: q, params: { n: 18446744073709551616n } }))
        .rejects.toBeInstanceOf(BadRequestError);
    });

    it('a ranked read reports its ranking', async () => {
      const r = await og.query({
        query: 'query q($t: String) { match { $p: Person } return { $p.name, bm25($p.name, $t) as score } order { bm25($p.name, $t) desc } limit 2 }',
        params: { t: 'alice' },
      });
      expect(r.ranking).toEqual({ by: SearchFunction.BM25, order: RankOrder.DESCENDING, exhaustive: true, scoreColumns: ['score'] });
      expect(r.columns).toContain('score');
    });

    it('parameterized query returns matching row with camelCased fields', async () => {
      const r = await og.query({
        query:
          'query find($name: String) { match { $p: Person { name: $name } } return { $p.name, $p.age } }',
        name: 'find',
        params: { name: 'Alice' },
        branch: 'main',
      });
      expect(r.rows).toHaveLength(1);
      // Row keys are user-schema-driven and not camelized (opaque).
      const rows = r.rows as Record<string, unknown>[];
      const row = rows[0]!;
      const nameField = row['$p.name'] ?? row['p.name'] ?? row['name'];
      expect(nameField).toBe('Alice');
    });

    it('parameterless query returns multiple rows', async () => {
      const r = await og.query({
        query:
          'query adults() { match { $p: Person\n$p.age > 25 } return { $p.name, $p.age } }',
        name: 'adults',
        branch: 'main',
      });
      expect((r.rows as unknown[]).length).toBeGreaterThanOrEqual(2);
    });

    it('conditional mutation commits once, rejects stale heads, and reports no-op null', async () => {
      const branch = `e2e-mutate-${Date.now()}`;
      branchesToCleanup.push(branch);
      await og.branches.create({ name: branch, from: 'main' });
      const name = `e2e-frank-${Date.now()}`;
      const before = await findPerson(branch, name);
      expect(before.rows).toEqual([]);
      expect(before.graphCommitId).toEqual(expect.any(String));
      const ch = await og.mutate({
        query: FIXTURE_QUERIES,
        name: 'add_person',
        params: { name, age: 50 },
        branch,
      }, { ifGraphCommit: before.graphCommitId! });
      expect(ch.affectedNodes).toBe(1);
      expect(ch.commit).toMatchObject({ graphBranch: branch, parentCommitId: before.graphCommitId });
      expect(await og.commits.retrieve(ch.commit!.graphCommitId)).toEqual(ch.commit);
      const committed = await findPerson(branch, name);
      expect(committed.graphCommitId).toBe(ch.commit!.graphCommitId);
      expect(committed.rows).toEqual([{ name, age: 50 }]);

      await expect(og.mutate({
        query: FIXTURE_QUERIES, name: 'add_person', params: { name, age: 99 }, branch,
      })).rejects.toMatchObject({
        status: 409, requestDispatched: true, outcomeUnknown: false,
        keyConflict: { typeName: 'Person' },
      });
      expect(await findPerson(branch, name)).toEqual(committed);

      const stale = og.mutate({
        query: FIXTURE_QUERIES, name: 'set_age', params: { name, age: 99 }, branch,
      }, { ifGraphCommit: before.graphCommitId! });
      await expect(stale).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(stale).rejects.toMatchObject({
        status: 412,
        preconditionFailure: { expected: before.graphCommitId, actual: ch.commit!.graphCommitId },
      });
      expect(await findPerson(branch, name)).toEqual(committed);

      const noOp = await og.mutate({
        query: FIXTURE_QUERIES, name: 'set_age', params: { name: 'e2e-missing-person', age: 99 }, branch,
      }, { ifGraphCommit: ch.commit!.graphCommitId });
      expect(noOp).toMatchObject({ affectedNodes: 0, affectedEdges: 0, commit: null });
      expect(await findPerson(branch, name)).toEqual(committed);

      await og.mutate({
        query: 'query keep($name: String) { upsert Person { name: $name } }',
        branch, params: { name },
      });
      expect((await findPerson(branch, name)).rows).toEqual([{ name, age: 50 }]);
      await og.mutate({
        query: 'query clear($name: String) { replace Person { name: $name } }',
        branch, params: { name },
      });
      expect((await findPerson(branch, name)).rows).toEqual([{ name }]);
    });

    it('stored mutations use the conditional capability route', async () => {
      const branch = `e2e-stored-${Date.now()}`;
      branchesToCleanup.push(branch);
      await og.branches.create({ name: branch, from: 'main' });
      const before = await findPerson(branch, 'Alice');
      const changed = await og.queries.invoke('set_age', {
        params: { name: 'Alice', age: 31 }, branch, expectMutation: true,
      }, { ifGraphCommit: before.graphCommitId! });
      expect(changed).toMatchObject({ affectedNodes: 1 });
      if (!('affectedNodes' in changed)) throw new Error('stored mutation returned a read envelope');
      expect(await og.commits.retrieve(changed.commit!.graphCommitId)).toEqual(changed.commit);
      const committed = await findPerson(branch, 'Alice');
      expect(committed.rows).toEqual([{ name: 'Alice', age: 31 }]);
      expect(committed.graphCommitId).toBe(changed.commit!.graphCommitId);
      await expect(og.queries.invoke('set_age', {
        params: { name: 'Alice', age: 99 }, branch, expectMutation: true,
      }, { ifGraphCommit: before.graphCommitId! })).rejects.toBeInstanceOf(PreconditionFailedError);
      expect(await findPerson(branch, 'Alice')).toEqual(committed);
    });
  });

  describe('load', () => {
    // `from` is mandatory for a missing branch under 0.7.0 — without it the
    // server returns 404 (no implicit fork). This test passes `from: 'main'`.
    it('upsert forks a branch and writes rows', async () => {
      const branch = `e2e-load-${Date.now()}`;
      const name = `e2e-Carol-${Date.now()}`;
      branchesToCleanup.push(branch);
      const result = await og.load({
        branch,
        from: 'main',
        mode: LoadMode.UPSERT,
        data: JSON.stringify({ type: 'Person', data: { name, age: 33 } }) + '\n',
      });
      expect(result.status).toBe(LoadStatus.PUBLISHED);
      expect(result.timings?.totalMs).toBeGreaterThanOrEqual(0);
      expect(result.indexesNotCurrent).toBeInstanceOf(Array);
      const report = await og.indexStatus({ branch });
      expect(report.graphBranch).toBe(branch);
      expect(report.graphManifestVersion).toBe(result.commit!.graphManifestVersion);
      expect(report.indexes.some((index) => index.typeKey === 'node:Person')).toBe(true);
      expect(result.branch).toBe(branch);
      expect(result.nodes).toEqual([{ name: 'Person', entitiesLoaded: 1 }]);
      expect(result.edges).toEqual([]);
      expect(result.totalEntities).toBe(1);
      expect(result.commit?.graphBranch).toBe(branch);
      expect(await og.commits.retrieve(result.commit!.graphCommitId)).toEqual(result.commit);

      const r = await og.query({
        query:
          'query find($name: String) { match { $p: Person { name: $name } } return { $p.name, $p.age } }',
        name: 'find',
        params: { name },
        branch,
      });
      expect((r.rows as unknown[]).length).toBe(1);
      expect(r.graphCommitId).toBe(result.commit!.graphCommitId);

      const partial = JSON.stringify({ type: 'Person', data: { name } }) + '\n';
      const before = await findPerson(branch, name);
      const checked = await og.checkLoad({ branch, mode: 'replace', data: partial });
      const raw = await og.checkLoadNdjson({ branch, mode: 'replace', ndjson: partial });
      for (const report of [checked, raw]) {
        expect(report).toMatchObject({ status: 'checked', commit: null, branchCreated: false });
      }
      expect(await findPerson(branch, name)).toEqual(before);
      await og.load({ branch, mode: 'upsert', data: partial });
      expect((await findPerson(branch, name)).rows).toEqual([{ name, age: 33 }]);
      await og.loadNdjson({ branch, mode: 'replace', ndjson: partial });
      const rows = (await findPerson(branch, name)).rows;
      expect(rows).toEqual([{ name }]);
    });

    // Raw NDJSON must reach the actual server with its declared content type.
    // This is the one place the raw x-ndjson request body meets a real
    // server — the unit test only proves the shape against our own mock.
    it('loadNdjson reports a skipped line and commits the accepted rows', async () => {
      const branch = `e2e-ndjson-${Date.now()}`;
      const name = `e2e-Dave-${Date.now()}`;
      branchesToCleanup.push(branch);
      const result = await og.loadNdjson({
        branch,
        from: 'main',
        mode: LoadMode.UPSERT,
        onError: LoadOnError.SKIP,
        maxRejected: 1,
        ndjson: JSON.stringify({ type: 'Person', data: { name, age: 44 } }) + '\ninvalid\n',
      });
      expect(result.status).toBe(LoadStatus.PUBLISHED);
      expect(result.rejectedCount).toBe(1);
      expect(result.rejected?.[0]?.line).toBe(2);
      const empty = await og.loadNdjson({ branch, mode: 'upsert', ndjson: 'invalid\n', onError: 'skip' });
      expect(empty.status).toBe(LoadStatus.NOTHING_PUBLISHED);
      expect(empty.commit).toBeNull();
      await expect(og.loadNdjson({ branch, mode: 'upsert', ndjson: 'invalid\n', onError: 'skip', maxRejected: 0 }))
        .rejects.toMatchObject({ outcomeUnknown: false, code: 'bad_request' });
      expect(result.branch).toBe(branch);
      expect(result.nodes).toEqual([{ name: 'Person', entitiesLoaded: 1 }]);
      expect(result.totalEntities).toBe(1);
      expect(await og.commits.retrieve(result.commit!.graphCommitId)).toEqual(result.commit);

      const r = await og.query({
        query:
          'query find($name: String) { match { $p: Person { name: $name } } return { $p.name, $p.age } }',
        name: 'find',
        params: { name },
        branch,
      });
      expect((r.rows as unknown[]).length).toBe(1);
      expect(r.graphCommitId).toBe(result.commit!.graphCommitId);
    });
  });

  describe('commits', () => {
    it('list returns the commit graph for main', async () => {
      const { commits } = await og.commits.list({ branch: 'main' });
      expect(Array.isArray(commits)).toBe(true);
      expect(commits.length).toBeGreaterThanOrEqual(1);
      const first = commits[0];
      expect(typeof first?.graphCommitId).toBe('string');
    });

    it('retrieve round-trips a commit id', async () => {
      const { commits } = await og.commits.list({ branch: 'main' });
      const id = commits[0]!.graphCommitId;
      const got = await og.commits.retrieve(id);
      expect(got.graphCommitId).toBe(id);
    });

    it('retrieve of bogus id throws NotFoundError', async () => {
      await expect(og.commits.retrieve('01HXXXXXXXXXXXXXXXXXXXXXXX')).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  describe('logical changes', () => {
    it('baselines nodes and edges, pages a commit, and checkpoints only complete feed pages', async () => {
      const branch = `e2e-feed-${Date.now()}`;
      const name = `e2e-friend-${Date.now()}`;
      branchesToCleanup.push(branch);
      await og.branches.create({ name: branch, from: 'main' });

      const baseline: ChangeBaselineRecord[] = [];
      for await (const record of og.changes.baseline({ branch })) baseline.push(record);
      const terminal = baseline.pop();
      if (!terminal || !('baseline' in terminal)) throw new Error('baseline has no terminal cursor');
      expect(baseline.every((record) => !('baseline' in record))).toBe(true);
      expect(baseline.some((record) => 'type' in record && record.type === 'Person')).toBe(true);
      expect(baseline.some((record) => 'edge' in record && record.edge === 'Knows')).toBe(true);
      const before = await findPerson(branch, name);
      expect(terminal.baseline.snapshotCommitId).toBe(before.graphCommitId);

      const changed = await og.mutate({
        query: FIXTURE_QUERIES, name: 'add_friend', params: { name, age: 28, from: 'Alice' }, branch,
      });
      expect(changed).toMatchObject({ affectedNodes: 1, affectedEdges: 1 });
      const commitId = changed.commit!.graphCommitId;

      const first = await og.commits.changes(commitId, { limit: 1 });
      expect(first.cause.graphCommitId).toBe(commitId);
      expect(first.changes).toHaveLength(1);
      expect(first.nextPageToken).toEqual(expect.any(String));
      const second = await og.commits.changes(commitId, { limit: 1, pageToken: first.nextPageToken! });
      expect(second.cause.graphCommitId).toBe(commitId);
      expect(second.changes).toHaveLength(1);
      expect(second.nextPageToken ?? null).toBeNull();
      const changes: EntityChange[] = [...first.changes, ...second.changes];
      expect(changes.find((change) => change.kind === 'node')).toMatchObject({
        id: name, op: 'insert', type: { name: 'Person' }, after: { properties: { name, age: 28 } },
      });
      expect(changes.find((change) => change.kind === 'edge')).toMatchObject({
        op: 'insert', type: { name: 'Knows' }, after: { endpoints: { from: 'Alice', to: name } },
      });

      const partial = await og.changes.poll({ branch, cursor: terminal.baseline.resumeCursor, limit: 1 });
      expect(partial.cursor ?? null).toBeNull(); // A page token is NOT a durable checkpoint.
      expect(partial.nextPageToken).toEqual(expect.any(String));
      expect(partial.blocks.flatMap((block) => block.changes)).toEqual(first.changes);
      const completed = await og.changes.poll({ branch, pageToken: partial.nextPageToken!, limit: 1 });
      expect(completed.nextPageToken ?? null).toBeNull();
      expect(completed.cursor).toEqual(expect.any(String));
      expect(completed.blocks.flatMap((block) => block.changes)).toEqual(second.changes);
      for (const block of [...partial.blocks, ...completed.blocks]) {
        expect(block.cause.graphCommitId).toBe(commitId);
      }
      const caughtUp = await og.changes.poll({ branch, cursor: completed.cursor! });
      expect(caughtUp).toMatchObject({ blocks: [], caughtUp: true });
    });
  });

  describe('managed Blob delivery', () => {
    it('GET/HEAD, ranges, and validators preserve byte and metadata semantics', async () => {
      const read = await findPerson('main', 'Alice');
      expect(read.graphCommitId).toEqual(expect.any(String));
      const selector = { entity: 'node' as const, type: 'Person', id: 'Alice', property: 'avatar', snapshot: read.graphCommitId! };
      const full = await og.blobs.get(selector);
      expect(full.status).toBe(200);
      expect(full.headers.get('content-type')).toBe('application/octet-stream');
      expect(full.headers.get('content-length')).toBe('11');
      expect(full.headers.get('accept-ranges')).toBe('bytes');
      const etag = full.headers.get('etag');
      // This header describes the resolved physical snapshot; it is opaque
      // evidence, NOT a graph commit id usable as the snapshot request value.
      const resolvedSnapshot = full.headers.get('omnigraph-snapshot-id');
      expect(etag).toMatch(/^".+"$/);
      expect(resolvedSnapshot).toEqual(expect.any(String));
      expect(await full.text()).toBe('Hello World');

      const head = await og.blobs.stat({ ...selector, range: 'bytes=1-4' });
      expect(head.status).toBe(200);
      expect(head.headers.get('content-length')).toBe('11'); // HEAD ignores Range.
      expect(head.headers.get('etag')).toBe(etag);
      expect(head.headers.get('omnigraph-snapshot-id')).toBe(resolvedSnapshot);
      expect(await head.text()).toBe('');

      const ranged = await og.blobs.get({ ...selector, range: 'bytes=1-4', ifRange: etag! });
      expect(ranged.status).toBe(206);
      expect(ranged.headers.get('content-range')).toBe('bytes 1-4/11');
      expect(await ranged.text()).toBe('ello');
      const notModified = await og.blobs.get({ ...selector, ifNoneMatch: etag! });
      expect(notModified.status).toBe(304);
      expect(notModified.headers.get('etag')).toBe(etag);
      expect(await notModified.text()).toBe('');

      await expect(og.blobs.get({ ...selector, ifMatch: '"stale"' })).rejects.toBeInstanceOf(PreconditionFailedError);
      await expect(og.blobs.stat({ ...selector, ifMatch: '"stale"' })).rejects.toMatchObject({
        name: 'PreconditionFailedError', status: 412,
      });
      const unsatisfiable = og.blobs.get({ ...selector, range: 'bytes=99-' });
      await expect(unsatisfiable).rejects.toBeInstanceOf(RangeNotSatisfiableError);
      await expect(unsatisfiable).rejects.toMatchObject({ status: 416 });
    });
  });

  describe('schema', () => {
    it('get returns the persisted .pg source', async () => {
      const s = await og.schema.get();
      expect(typeof s.schemaSource).toBe('string');
      expect(s.schemaSource).toContain('node Person');
    });
  });

  describe('export', () => {
    it('streams the complete snapshot after a paused consumer', async () => {
      const records = [];
      for await (const row of og.export({ branch: 'main' })) {
        records.push(row);
        if (records.length === 1) await delay(350);
      }
      const snapshot = await og.snapshot({ branch: 'main' });
      expect(records.length).toBe(snapshot.datasets.reduce((sum, dataset) => sum + dataset.entityCount, 0));
      expect(records.filter((row) => 'type' in row && row.type === 'Person')).toHaveLength(4);
    });
  });

  describe('error mapping', () => {
    it('bad token surfaces UnauthorizedError', async () => {
      // Skip when the server is unauthenticated (no token configured).
      if (!TOKEN) return;
      const bad = new Omnigraph({ baseUrl: BASE_URL, token: 'wrong-token', graphId: GRAPH_ID });
      await expect(bad.snapshot({ branch: 'main' })).rejects.toBeInstanceOf(UnauthorizedError);
    });

    it('malformed query surfaces BadRequestError', async () => {
      await expect(
        og.query({ query: 'this is not gq', name: 'broken', branch: 'main' }),
      ).rejects.toBeInstanceOf(BadRequestError);
    });
  });
  describe('0.15 contract workflows', () => {
    it('reports actor identity and refuses a mismatched expectation before effects', async () => {
      const access = await og.access({ branch: 'main' });
      expect(access.actorId).toBe('default');
      expect(access.actions).toContain('change');
      const before = await og.snapshot();
      await expect(og.mutate({ query: FIXTURE_QUERIES, name: 'add_person', params: { name: 'wrong-actor', age: 3 } }, { ifActor: 'someone-else' }))
        .rejects.toMatchObject({ status: 412, code: 'actor_mismatch', outcomeUnknown: false, disposition: { effects: 'none' } });
      expect(await og.snapshot()).toEqual(before);
    });

    it('keeps proposals and unattached snapshots out of branch history, then publishes or drops by id', async () => {
      const branch = `e2e-proposals-${Date.now()}`;
      branchesToCleanup.push(branch);
      await og.branches.create({ name: branch });
      const before = await og.query({ query: FIXTURE_QUERIES, name: 'find_person', params: { name: 'reviewed' }, branch });
      const proposal = await og.mutate({ branch, query: 'query propose() as commit { insert Person { name: "reviewed", age: 21 } }' });
      expect(proposal.commit).toMatchObject({ kind: 'unpublished', published: false });
      const id = proposal.commit!.graphCommitId;
      expect((await og.commits.list({ branch, listing: 'unpublished' })).commits.map(c => c.graphCommitId)).toContain(id);
      expect((await findPerson(branch, 'reviewed')).rows).toEqual([]);
      expect((await og.commits.publish(id)).kind).toBe('published');
      expect((await findPerson(branch, 'reviewed')).rows).toEqual([{ name: 'reviewed', age: 21 }]);
      const page = await og.commits.list({ branch, limit: 1 });
      expect(page.commits).toHaveLength(1);
      expect(page.headCommitId).toBe(id);
      expect(page.nextPageToken).toEqual(expect.any(String));
      const next = await og.commits.list({ branch, limit: 1, pageToken: page.nextPageToken! });
      expect(next.headCommitId).toBe(id);
      expect(next.commits[0]!.graphCommitId).toBe(before.graphCommitId);
      const diff = await og.diff({ from: before.graphCommitId!, to: id });
      expect(diff.changes).toHaveLength(1);
      expect(diff.changes[0]!.after!.properties).toMatchObject({ name: 'reviewed' });
      const detached = await og.mutate({ branch, query: 'query isolated() as unattached branch { insert Person { name: "isolated", age: 8 } }' });
      const detachedId = detached.commit!.graphCommitId;
      expect((await og.commits.list({ branch, listing: 'unattached' })).commits.map(c => c.graphCommitId)).toContain(detachedId);
      await expect(og.commits.publish(detachedId)).rejects.toMatchObject({ status: 409, code: 'unattached_cannot_publish' });
      await expect(og.commits.drop(detachedId)).resolves.toBeUndefined();
      await expect(og.commits.retrieve(detachedId)).rejects.toBeInstanceOf(NotFoundError);
      expect((await findPerson(branch, 'isolated')).rows).toEqual([]);
    });

    it('reviews a merge without publishing and accepts its unpublished merge receipt', async () => {
      const source = `e2e-review-source-${Date.now()}`;
      const target = `e2e-review-target-${Date.now()}`;
      branchesToCleanup.push(source, target);
      const head = (await og.commits.list({ branch: 'main', limit: 1 })).commits[0]!.graphCommitId;
      await og.branches.create({ name: source, fromCommit: head });
      await og.branches.create({ name: target, fromCommit: head });
      await og.mutate({ branch: source, query: FIXTURE_QUERIES, name: 'add_person', params: { name: 'merge-review', age: 4 } });
      expect((await og.branches.mergeBase({ source, target })).mergeBase.graphCommitId).toBe(head);
      expect((await og.branches.diff({ source, target, limit: 1 })).changes).toHaveLength(1);
      const dry = await og.branches.merge({ source, target, dryRun: true });
      expect(dry).toMatchObject({ dryRun: true, commit: null, outcome: 'fast_forward' });
      expect((await findPerson(target, 'merge-review')).rows).toEqual([]);
      const proposal = await og.branches.merge({ source, target, asCommit: true });
      expect(proposal.commit).toMatchObject({ kind: 'unpublished', published: false });
      await og.commits.drop(proposal.commit!.graphCommitId);
      expect((await findPerson(target, 'merge-review')).rows).toEqual([]);
    });

    it('writes and clears binary Blob cells with exact preconditions and JSON receipts', async () => {
      const branch = `e2e-blob-write-${Date.now()}`;
      branchesToCleanup.push(branch);
      await og.branches.create({ name: branch });
      const selector = { entity: 'node' as const, type: 'Person', id: 'Alice', property: 'avatar', branch };
      const original = await og.blobs.stat(selector);
      const bytes = new Uint8Array([0, 1, 255, 10]);
      const put = await og.blobs.put({ ...selector, data: bytes, ifMatch: original.headers.get('etag')! });
      expect(put).toMatchObject({ kind: 'managed', size: 4, actorId: 'default' });
      expect(new Uint8Array(await (await og.blobs.get(selector)).arrayBuffer())).toEqual(bytes);
      await expect(og.blobs.clear({ ...selector, ifMatch: '"old"' })).rejects.toMatchObject({ status: 412, code: 'precondition_failed' });
      const cleared = await og.blobs.clear({ ...selector, ifMatch: put.etag! });
      expect(cleared.kind).toBe('null');
      expect(cleared.commit).not.toBeNull();
      expect((await og.blobs.clear(selector)).commit).toBeNull();
    });
  });

  describe('recorded operations and reads', () => {
    it('access reports the maintain action', async () => {
      const access = await og.access();
      expect(access.graphWide).toContain('maintain');
      expect(access.clientId).toBeUndefined();
    });

    it('optimize runs to a terminal record that a lookup and a resubmission return', async () => {
      const operationId = newOperationId();
      const submitted = await og.operations.optimize({ operationId, maxGateHoldMs: 30_000 });
      expect(submitted.lookup).toBe(OperationLookup.FOUND);
      expect(submitted.operation).toMatchObject({ operationId, graph: GRAPH_ID, settlementBranch: 'main', request: { kind: 'optimize', maxGateHoldMs: 30_000 } });
      const done = await og.operations.wait(operationId, { intervalMs: 100, signal: AbortSignal.timeout(60_000) });
      expect(done.operation?.state).toBe(OperationState.SUCCEEDED);
      expect(isTerminal(done.operation!.state)).toBe(true);
      expect(done.inProgress).toBe(false);
      // A full run reports every dataset of the fixture, under `datasets`.
      const keys = (done.operation!.outcome.datasets ?? []).map((d) => d.typeKey);
      expect(keys).toEqual(expect.arrayContaining(['node:Person', 'node:Company', 'edge:Knows', 'edge:WorksAt']));
      for (const dataset of done.operation!.outcome.datasets!) {
        expect(['optimized', 'unchanged', 'deferred', 'failed']).toContain(dataset.outcome);
        expect(dataset.durationMs).toBeGreaterThanOrEqual(0);
      }
      // The same id and request answers the existing record; nothing reruns.
      const again = await og.operations.optimize({ operationId, maxGateHoldMs: 30_000 });
      expect(again.operation).toEqual(done.operation);
      // Cancelling a terminal operation returns it unchanged.
      expect((await og.operations.cancel(operationId)).operation).toEqual(done.operation);
      // The same id with another request is refused before any effect.
      await expect(og.operations.optimize({ operationId, maxGateHoldMs: 1_000 })).rejects.toMatchObject({
        name: 'ConflictError', status: 409, outcomeUnknown: false,
      });
    });

    it('a run limited to one dataset reports exactly that dataset', async () => {
      const operationId = newOperationId();
      await og.operations.optimize({ operationId, datasets: ['node:Person'] });
      const done = await og.operations.wait(operationId, { intervalMs: 50, signal: AbortSignal.timeout(60_000) });
      expect(done.operation?.request).toEqual({ kind: 'optimize', datasets: ['node:Person'] });
      expect(done.operation?.outcome.datasets?.map((d) => d.typeKey)).toEqual(['node:Person']);
    });

    it('an active run retains the accepted cancellation through completion', async () => {
      // A fixture run takes milliseconds, so cancel concurrently with the
      // submission: the first cancel that finds the record meets it accepted
      // or running unless the run already ended. Retry until one meets an
      // active run, then check the terminal record.
      for (let attempt = 0; attempt < 50; attempt++) {
        const operationId = newOperationId();
        const submit = og.operations.optimize({ operationId });
        const first = await og.operations.cancel(operationId);
        await submit;
        const cancel = first.lookup === 'found' ? first : await og.operations.cancel(operationId);
        expect(cancel.lookup).toBe('found');
        if (isTerminal(cancel.operation!.state)) continue;
        expect(cancel.operation!.cancellationRequest).toMatchObject({ by: 'default', at: expect.any(String) });
        const done = await og.operations.wait(operationId, { intervalMs: 20, signal: AbortSignal.timeout(60_000) });
        const op = done.operation!;
        expect(op.cancellationRequest).toEqual(cancel.operation!.cancellationRequest);
        if (cancel.operation!.state === 'publishing') {
          // The request is recorded without signalling the publishing run.
          expect(op.state).toBe(OperationState.SUCCEEDED);
        } else if (op.state === OperationState.CANCELLED) {
          expect(op.publishedCommit).toBeUndefined();
          expect(op.reason).toMatch(/cancelled by/);
        } else {
          expect(op.state).toBe(OperationState.SUCCEEDED);
          expect(op.reason).toBeUndefined();
        }
        return;
      }
      throw new Error('no cancel met an active run in 50 attempts');
    });

    it('an id the record does not hold answers unknown, and a malformed id is refused', async () => {
      const unknown = await og.operations.get(newOperationId());
      expect(unknown).toMatchObject({ lookup: OperationLookup.UNKNOWN, inProgress: false });
      expect(unknown.operation ?? null).toBeNull();
      expect((await og.operations.wait(newOperationId())).lookup).toBe('unknown');
      await expect(og.operations.optimize({ operationId: 'not-a-ulid' })).rejects.toBeInstanceOf(BadRequestError);
    });

    it('a reader without maintain is refused before any effect', async () => {
      const reader = new Omnigraph({ baseUrl: BASE_URL, token: 'reader-token', graphId: GRAPH_ID });
      await expect(reader.operations.optimize({ operationId: newOperationId() })).rejects.toMatchObject({
        name: 'ForbiddenError', outcomeUnknown: false,
      });
    });

    it('a dry-run merge returns its would-be outcome and writes nothing', async () => {
      const source = `e2e-dry-${Date.now()}`;
      branchesToCleanup.push(source);
      await og.branches.create({ name: source, from: 'main' });
      await og.mutate({ query: FIXTURE_QUERIES, name: 'add_person', params: { name: 'dry-run-person', age: 3 }, branch: source });
      const before = await findPerson('main', 'dry-run-person');
      const dry = await og.branches.merge({ source, dryRun: true });
      expect(dry).toMatchObject({ dryRun: true, commit: null, outcome: BranchMergeOutcome.FAST_FORWARD });
      expect(await findPerson('main', 'dry-run-person')).toEqual(before);
    });
  });

  describe('live deployment lifecycle', () => {
    it('plans, activates schema and policy, creates/deletes a graph, and observes a lost acceptance without replay', async () => {
      const dir = process.env.OMNIGRAPH_E2E_CLUSTER_DIR;
      if (!dir) throw new Error('run through pnpm test:e2e to enable lifecycle qualification');
      for (const name of branchesToCleanup.splice(0)) await og.branches.delete(name);
      const reader = new Omnigraph({ baseUrl: BASE_URL, token: 'reader-token', graphId: GRAPH_ID });
      const mutation = { query: FIXTURE_QUERIES, name: 'set_age', params: { name: 'Alice', age: 41 }, branch: 'main' };
      await expect(reader.mutate(mutation)).rejects.toBeInstanceOf(ForbiddenError);
      const beforeSchema = await og.schema.get();
      const schemaPath = join(dir, 'schema.pg');
      writeFileSync(schemaPath, readFileSync(schemaPath, 'utf8').replace('age: I32?', 'age: I32?\n    bio: String?'));
      const configPath = join(dir, 'cluster.yaml');
      const config = readFileSync(configPath, 'utf8');
      writeFileSync(configPath, config.replace('policies:', '  gamma:\n    schema: ./schema.pg\npolicies:').replace('applies_to: [alpha, beta]', 'applies_to: [alpha, beta, gamma]'));
      const policyPath = join(dir, 'graph.policy.yaml');
      const policy = readFileSync(policyPath, 'utf8');
      writeFileSync(policyPath, policy.replace('actions: [read]','actions: [read, change]'));
      const deployment = await captureDeployment(dir);
      const plan = await og.cluster.plan({ deployment });
      expect(plan).toMatchObject({ ok: true });
      expect(await og.schema.get()).toEqual(beforeSchema);
      await expect(og.graph('gamma').snapshot()).rejects.toBeInstanceOf(NotFoundError);
      const id = await deploymentId();
      let submissions = 0;
      const disconnected = new Omnigraph({ baseUrl: BASE_URL, token: TOKEN, fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (init?.method === 'POST' && new URL(String(input)).pathname === '/cluster/deployments') {
          submissions++;
          expect(response.status).toBe(202);
          await response.text();
          throw new TypeError('simulated lost acceptance response');
        }
        return response;
      } });
      await expect(disconnected.cluster.apply({ deploymentId: id, deployment })).rejects.toMatchObject({
        name: 'NetworkError', requestDispatched: true, outcomeUnknown: true,
      });
      await waitForDeployment(id);
      expect(submissions).toBe(1);
      expect((await og.schema.get()).schemaSource).toContain('bio: String?');
      expect((await og.graph('gamma').schema.get()).schemaSource).toContain('bio: String?');
      expect((await reader.mutate(mutation)).affectedNodes).toBe(1);
      const gamma = await og.graph('gamma').load({ branch: 'main', mode: 'upsert', data: '{"type":"Person","data":{"name":"Temporary"}}\n' });
      expect(gamma.commit).toBeTruthy();
      const peerBefore = await og.graph('beta').query({ query: FIXTURE_QUERIES, name: 'find_person', params: { name: 'Alice' } });
      writeFileSync(configPath, config);
      writeFileSync(policyPath, policy);
      const deletion = await captureDeployment(dir);
      const deleteId = await deploymentId();
      const accepted = await og.cluster.apply({ deploymentId: deleteId, deployment: deletion });
      expect(accepted.inProgress).toBe(true);
      await waitForDeployment(deleteId);
      await expect(reader.mutate(mutation)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(og.graph('gamma').snapshot()).rejects.toBeInstanceOf(NotFoundError);
      expect(existsSync(join(process.env.OMNIGRAPH_E2E_DATA_ROOT!, 'graphs/gamma.omni'))).toBe(false);
      expect(await og.graph('beta').query({ query: FIXTURE_QUERIES, name: 'find_person', params: { name: 'Alice' } })).toEqual(peerBefore);
      expect((await og.readiness()).ready).toBe(true);
      process.kill(Number(process.env.OMNIGRAPH_E2E_SERVER_PID), 0);
    }, 60_000);
  });

});
