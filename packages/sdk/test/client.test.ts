import { describe, expect, it, vi } from 'vitest';
import Omnigraph, { IndexState, LoadOnError, LoadStatus, RankOrder, SearchFunction } from '../src';
import { stubFetch, withContract } from './helpers';

describe('top-level client operations', () => {
  it('health sends GET /healthz', async () => {
    const { fetch, calls } = stubFetch({
      body: { status: 'ok', version: '0.10.0', internal_schema_version: 6 },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', fetch });
    const h = await og.health();
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('http://x/healthz');
    expect(h.status).toBe('ok');
    expect(h.version).toBe('0.10.0');
    expect(h.internalSchemaVersion).toBe(6);
  });

  it('snapshot encodes branch as a query param', async () => {
    const { fetch, calls } = stubFetch({
      body: { graph_branch: 'main', graph_manifest_version: 3, internal_schema_version: 6, datasets: [] },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const s = await og.snapshot({ branch: 'main' });
    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe('http://x/graphs/g/snapshot?branch=main');
    expect(s.graphBranch).toBe('main');
    expect(s.graphManifestVersion).toBe(3);
    expect(s.datasets).toEqual([]);
  });

  it('snapshot allows omitting branch (server default)', async () => {
    const { fetch, calls } = stubFetch({
      body: { graph_branch: 'main', graph_manifest_version: 3, internal_schema_version: 6, datasets: [] },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    await og.snapshot();
    expect(calls[0]?.url).toBe('http://x/graphs/g/snapshot');
  });

  it('indexStatus reads the selected branch with the expected actor', async () => {
    const { fetch, calls } = stubFetch({
      body: {
        graph_branch: 'review/one',
        graph_manifest_version: 3,
        indexes: [{ type_key: 'node:Person', property: 'name', kind: 'btree', state: 'lagging', entities_unindexed: 2 }],
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const report = await og.indexStatus({ branch: 'review/one' }, { ifActor: 'editor' });
    expect(calls[0]).toMatchObject({
      method: 'GET', url: 'http://x/graphs/g/index-status?branch=review%2Fone',
      headers: { 'omnigraph-if-actor': 'editor' },
    });
    expect(report.graphManifestVersion).toBe(3);
    expect(report.indexes[0]).toMatchObject({ typeKey: 'node:Person', state: IndexState.LAGGING, entitiesUnindexed: 2 });
  });

  it('refuses missing and retired modes before discovery for both load methods', async () => {
    const fetch = vi.fn();
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const error = { name: 'ConfigurationError', requestDispatched: false, outcomeUnknown: false };
    // @ts-expect-error Every JSON load needs an explicit mode.
    await expect(og.load({ data: '{}\n' })).rejects.toMatchObject(error);
    // @ts-expect-error Raw NDJSON has no default mode either.
    await expect(og.loadNdjson({ ndjson: '{}\n' })).rejects.toMatchObject(error);
    for (const mode of ['merge', 'UPSERT', 'replace ', '', null, undefined, ['overwrite']]) {
      const expected = mode === 'merge'
        ? { ...error, message: expect.stringMatching(/merge.*replace.*upsert/) }
        : error;
      // @ts-expect-error Exercise the JavaScript call boundary.
      await expect(og.load({ mode, data: '{}\n' })).rejects.toMatchObject(expected);
      // @ts-expect-error An array would otherwise serialize as a query parameter.
      await expect(og.loadNdjson({ mode, ndjson: '{}\n' })).rejects.toMatchObject(expected);
      // @ts-expect-error Checks use the same explicit mode contract.
      await expect(og.checkLoad({ mode, data: '{}\n' })).rejects.toMatchObject(expected);
      // @ts-expect-error Checks use the same explicit mode contract.
      await expect(og.checkLoadNdjson({ mode, ndjson: '{}\n' })).rejects.toMatchObject(expected);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['append', 'overwrite', 'replace', 'upsert'] as const)(
    'sends the validated %s mode exactly once for both encodings',
    async (selected) => {
      const { fetch, calls } = stubFetch([{ body: {} }, { body: {} }]);
      const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
      let reads = 0;
      class Batch {
        get mode() { return reads++ === 0 ? selected : 'overwrite' as const; }
      }
      class JsonBatch extends Batch { data = '{}\n'; }
      class RawBatch extends Batch { ndjson = '{}\n'; }
      await og.load(new JsonBatch());
      expect(reads).toBe(1);
      reads = 0;
      await og.loadNdjson(new RawBatch());
      expect(reads).toBe(1);
      expect(JSON.parse(calls[0]!.body!)).toEqual({ mode: selected, data: '{}\n' });
      expect(new URL(calls[1]!.url).searchParams.getAll('mode')).toEqual([selected]);
    },
  );

  it('refuses the legacy check flag before dispatch even from untyped JavaScript', async () => {
    const { fetch, calls } = stubFetch([]);
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const error = { name: 'ConfigurationError', requestDispatched: false, outcomeUnknown: false };
    const batch = { mode: 'append', check: true } as const;
    // @ts-expect-error The write route refuses the check flag.
    await expect(og.load({ ...batch, data: '{}\n' })).rejects.toMatchObject(error);
    // @ts-expect-error Raw NDJSON has its own check route too.
    await expect(og.loadNdjson({ ...batch, ndjson: '{}\n' })).rejects.toMatchObject(error);
    const options = { check: true, ifActor: 'editor' };
    await expect(og.load({ mode: 'append', data: '{}\n' }, options)).rejects.toMatchObject(error);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['branchh in the input', { branchh: 'review' }, {}],
    ['branch in call options', {}, { branch: 'review' }],
  ] as const)('both load methods reject %s before any fetch', async (_name, input, opts) => {
    const fetch = vi.fn();
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const error = { name: 'ConfigurationError', requestDispatched: false, outcomeUnknown: false };
    const ndjson = '{"type":"Person","data":{"name":"A"}}\n';
    const options = { ifActor: 'editor', ...opts };
    await expect(og.load({ data: ndjson, mode: 'append', ...input }, options)).rejects.toMatchObject(error);
    await expect(og.loadNdjson({ ndjson, mode: 'append', ...input }, options)).rejects.toMatchObject(error);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a branch passed as a mutation option before discovery', async () => {
    const fetch = vi.fn();
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const opts = { branch: 'review', ifGraphCommit: 'c1' };
    await expect(og.mutate({ query: 'write' }, opts)).rejects.toMatchObject({
      name: 'ConfigurationError', requestDispatched: false, outcomeUnknown: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('load sends POST /load and tolerates a null base_branch', async () => {
    const { fetch, calls } = stubFetch({
      body: {
        actor_id: null,
        base_branch: null,
        branch: 'main',
        branch_created: false,
        mode: 'upsert',
        nodes: [{ name: 'Person', entities_loaded: 1 }],
        edges: [],
        total_entities: 1,
        status: 'published',
        timings: { parse_ms: 2, validate_ms: 3, commit_ms: 4, total_ms: 9 },
        indexes_not_current: [{ type_key: 'node:Person', property: 'name', kind: 'btree', state: 'missing' }],
        commit: { graph_commit_id: 'c1', graph_manifest_version: 4, created_at: 1714000000000000 },
        uri: 's3://x',
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const r = await og.load({
      branch: 'main',
      mode: 'upsert',
      data: '{"type":"Person","data":{"name":"A"}}\n',
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://x/graphs/g/load');
    expect(r.baseBranch).toBeNull();
    expect(r.branchCreated).toBe(false);
    expect(r.totalEntities).toBe(1);
    expect(r.status).toBe(LoadStatus.PUBLISHED);
    expect(r.timings?.commitMs).toBe(4);
    expect(r.indexesNotCurrent?.[0]?.state).toBe(IndexState.MISSING);
    expect(r.nodes[0]?.entitiesLoaded).toBe(1);
    expect(r.commit?.graphCommitId).toBe('c1');
  });

  it('loadNdjson sends the raw NDJSON body with the x-ndjson content type', async () => {
    const ndjson =
      '{"type":"Person","data":{"name":"A"}}\n' +
      '{"edge":"Knows","from":"a","to":"b","data":{}}\n' +
      '{"type":"Unknown","data":{}}\n';
    const { fetch, calls } = stubFetch({
      body: {
        actor_id: null,
        base_branch: null,
        branch: 'main',
        branch_created: false,
        mode: 'replace',
        nodes: [{ name: 'Person', entities_loaded: 1 }],
        edges: [{ name: 'Knows', entities_loaded: 1 }],
        total_entities: 2,
        status: 'published',
        rejected_count: 1,
        rejected: [{ line: 3, reason: 'unknown type' }],
        commit: { graph_commit_id: 'c2', graph_manifest_version: 5, created_at: 1714000000000001 },
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const r = await og.loadNdjson({ ndjson, branch: 'main', mode: 'replace', onError: LoadOnError.SKIP, maxRejected: 1 });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://x/graphs/g/load/ndjson?branch=main&mode=replace&on_error=skip&max_rejected=1');
    // The body must pass through verbatim — no JSON re-encoding, no
    // camel-to-snake rewriting of the user-schema `data` keys.
    expect(calls[0]?.body).toBe(ndjson);
    expect(calls[0]?.headers['content-type']).toBe('application/x-ndjson');
    expect(r.branchCreated).toBe(false);
    expect(r.nodes[0]?.name).toBe('Person');
    expect(r.edges[0]?.entitiesLoaded).toBe(1);
    expect(r.totalEntities).toBe(2);
    expect(r.rejectedCount).toBe(1);
    expect(r.rejected?.[0]?.line).toBe(3);
    expect(r.commit?.graphCommitId).toBe('c2');
  });

  it('loadNdjson omits absent query params entirely', async () => {
    const { fetch, calls } = stubFetch({
      body: { branch: 'main', branch_created: false, mode: 'append', nodes: [], edges: [] },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    await og.loadNdjson({ mode: 'append', ndjson: '{"type":"Person","data":{}}\n' });
    expect(calls[0]?.url).toBe('http://x/graphs/g/load/ndjson?mode=append');
  });

  it('validates on dedicated check routes with the same payload and request options', async () => {
    const payload = '{"type":"Person","data":{"name":"A"}}\n';
    const body = { status: 'checked', mode: 'replace', branch_created: false, commit: null };
    const { fetch, calls } = stubFetch([{ body }, { body }]);
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const input = { mode: 'replace', branch: 'next', from: 'main' } as const;
    const opts = { ifActor: 'editor' };
    const json = await og.checkLoad({ ...input, data: payload }, opts);
    const raw = await og.checkLoadNdjson({
      ...input, ndjson: payload, onError: 'skip', maxRejected: 1,
    }, opts);
    expect(json.status).toBe(LoadStatus.CHECKED);
    expect(raw).toEqual(json);
    expect(calls.map((call) => call.url)).toEqual([
      'http://x/graphs/g/load/check',
      'http://x/graphs/g/load/ndjson/check?branch=next&from=main&mode=replace&on_error=skip&max_rejected=1',
    ]);
    expect(calls.map((call) => call.headers['omnigraph-if-actor'])).toEqual(['editor', 'editor']);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ ...input, data: payload });
    expect(calls[1]?.body).toBe(payload);
    expect(calls[1]?.headers['content-type']).toBe('application/x-ndjson');
  });

  it('never retries a missing check endpoint as a write', async () => {
    const { fetch, calls } = stubFetch([{ status: 404 }, { status: 404 }]);
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    const err = { status: 404, requestDispatched: true, outcomeUnknown: false };
    await expect(og.checkLoad({ mode: 'append', data: '{}\n' })).rejects.toMatchObject(err);
    await expect(og.checkLoadNdjson({ mode: 'append', ndjson: '{}\n' })).rejects.toMatchObject(err);
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      '/graphs/g/load/check', '/graphs/g/load/ndjson/check',
    ]);
  });

  it('refuses a contradictory check receipt', async () => {
    const { fetch } = stubFetch({
      body: { status: 'published', mode: 'replace', branch_created: false, commit: {} },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    await expect(og.checkLoad({ mode: 'replace', data: '{}\n' }))
      .rejects.toMatchObject({ name: 'ApiContractError', requestDispatched: true });
  });
});

describe('og.query and og.mutate (canonical successors to read/change)', () => {
  it('uses the dedicated conditional route and preserves the raw commit token', async () => {
    const { fetch, calls } = stubFetch({
      body: { branch: 'main', query_name: 'q', affected_nodes: 0, affected_edges: 0, commit: null },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const result = await og.mutate(
      { query: 'query q($userId: String) { delete Person where id = $userId }', params: { userId: 'absent' } },
      { ifGraphCommit: 'commit-1' },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://x/graphs/g/mutate/if-graph-commit');
    expect(calls[0]?.headers['omnigraph-if-graph-commit']).toBe('commit-1');
    expect(JSON.parse(calls[0]?.body ?? '{}').params).toEqual({ userId: 'absent' });
    expect(result.commit).toBeNull();
  });

  it('never falls back to an unconditional mutation on an older server', async () => {
    const { fetch, calls } = stubFetch({ status: 404, body: { error: 'not found' } });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    await expect(og.mutate({ query: 'query q() { delete Person where id = "a" }' }, { ifGraphCommit: 'old' }))
      .rejects.toMatchObject({ status: 404 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://x/graphs/g/mutate/if-graph-commit');
  });

  it('an empty conditional token still selects the guarded route, never an ordinary write', async () => {
    const { fetch, calls } = stubFetch({ status: 400, body: { error: 'invalid commit' } });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    await expect(og.mutate({ query: 'query q() {}' }, { ifGraphCommit: '' })).rejects.toMatchObject({ status: 400 });
    expect(calls[0]?.url).toBe('http://x/graphs/g/mutate/if-graph-commit');
  });

  it('og.query sends POST /query with canonical snake_case body and camelizes response', async () => {
    const { fetch, calls } = stubFetch({
      body: {
        query_name: 'find',
        graph_commit_id: 'read-cut',
        target: { branch: 'main', snapshot: null },
        row_count: 1,
        columns: ['$p.name'],
        rows: [{ '$p.name': 'Alice' }],
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const r = await og.query({
      query: 'query find($name: String) { match { $p: Person { name: $name } } return { $p.name } }',
      name: 'find',
      params: { name: 'Alice' },
      branch: 'main',
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://x/graphs/g/query');
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.query).toContain('match');
    expect(body.name).toBe('find');
    expect(body.branch).toBe('main');
    expect(body.params).toEqual({ name: 'Alice' });
    expect(r.queryName).toBe('find');
    expect(r.rowCount).toBe(1);
    expect(r.graphCommitId).toBe('read-cut');
  });

  it('og.query preserves opaque param keys verbatim', async () => {
    const { fetch, calls } = stubFetch({
      body: { query_name: 'q', target: { branch: 'main', snapshot: null }, row_count: 0, columns: [], rows: [] },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    await og.query({
      query: 'query q($keyName: String) { match { $u: User { id: $keyName } } return { $u.name } }',
      params: { keyName: 'value', $internal: 1 },
    });
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.params).toEqual({ keyName: 'value', $internal: 1 });
  });

  it('og.mutate sends POST /mutate with canonical snake_case body and camelizes response', async () => {
    const { fetch, calls } = stubFetch({
      body: {
        actor_id: null,
        affected_edges: 0,
        affected_nodes: 1,
        branch: 'feature',
        query_name: 'addPerson',
        commit: { graph_commit_id: 'c3', graph_branch: 'feature', graph_manifest_version: 6, created_at: 1714000000000002 },
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const r = await og.mutate({
      query: 'query addPerson($name: String) { insert Person { name: $name } }',
      name: 'addPerson',
      params: { name: 'Frank' },
      branch: 'feature',
    });
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe('http://x/graphs/g/mutate');
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.query).toContain('insert Person');
    expect(body.name).toBe('addPerson');
    expect(body.branch).toBe('feature');
    expect(body.params).toEqual({ name: 'Frank' });
    expect(r.affectedNodes).toBe(1);
    expect(r.commit?.graphCommitId).toBe('c3');
    expect(r.commit?.graphBranch).toBe('feature');
    expect(calls[0]?.headers['omnigraph-if-graph-commit']).toBeUndefined();
  });
});

describe('og.graph(id)', () => {
  it('returns a new client scoped to graphId; original is unchanged', async () => {
    const { fetch, calls } = stubFetch([
      { body: { branches: [] } },
      { body: { branches: [] } },
    ]);
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'orig', fetch });
    const scoped = og.graph('alpha');
    expect(scoped).not.toBe(og);
    await scoped.branches.list();
    await og.branches.list();
    expect(calls[0]?.url).toBe('http://x/graphs/alpha/branches');
    expect(calls[1]?.url).toBe('http://x/graphs/orig/branches');
  });

  it('inherits token and fetch from the parent client', async () => {
    const { fetch, calls } = stubFetch({ body: { branches: [] } });
    const og = new Omnigraph({ baseUrl: 'http://x', token: 't', fetch });
    await og.graph('alpha').branches.list();
    expect(calls[0]?.headers['authorization']).toBe('Bearer t');
  });

  it('replaces a previously-configured graphId rather than nesting it', async () => {
    const { fetch, calls } = stubFetch({ body: { branches: [] } });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'alpha', fetch });
    await og.graph('beta').branches.list();
    expect(calls[0]?.url).toBe('http://x/graphs/beta/branches');
  });
});

describe('export streaming options', () => {
  it('passes typed row generic through the iterator', async () => {
    interface PersonRow {
      type: string;
      data: { name: string };
    }
    const ndjson = '{"type":"Person","data":{"name":"Alice"}}\n';
    const { fetch, calls } = stubFetch({
      body: ndjson,
      headers: { 'content-type': 'application/x-ndjson' },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch: withContract(fetch) });
    const rows: PersonRow[] = [];
    for await (const row of og.export<PersonRow>({ branch: 'main', typeNames: ['Person'] })) {
      rows.push(row);
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]?.data.name).toBe('Alice');
    expect(JSON.parse(calls[0]?.body ?? '{}')).toEqual({ branch: 'main', type_names: ['Person'] });
  });

  it('aborts mid-stream when the signal is triggered', async () => {
    // A body that never completes — the abort must terminate iteration.
    const ac = new AbortController();
    const abortablefetch = async (_input: unknown, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a":1}\n'));
          // Then stall — caller must abort.
          init?.signal?.addEventListener('abort', () => {
            controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      });
    };
    const og = new Omnigraph({
      baseUrl: 'http://x',
      graphId: 'g',
      fetch: withContract(abortablefetch as unknown as typeof globalThis.fetch),
    });
    const rows: unknown[] = [];
    let caught: unknown;
    try {
      for await (const r of og.export({ branch: 'main' }, { signal: ac.signal })) {
        rows.push(r);
        ac.abort();
      }
    } catch (e) {
      caught = e;
    }
    expect(rows).toEqual([{ a: 1 }]);
    expect(caught).toBeDefined();
  });
});

it('serializes request settings while preserving query parameters and result keys', async () => {
  const { fetch, calls } = stubFetch({ body: { rows: [{ userName: 'Alice', user_id: '1' }], columns: ['userName', 'user_id'], graph_commit_id: 'c', target: { branch: 'main' }, query_name: 'q', row_count: 1 } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  const result = await og.query({ query: 'query q() {}', params: { userName: 'Alice' }, settings: { engine: 'v2', annNprobes: 4, traversalWorkLimit: 100 } });
  expect(JSON.parse(calls[0]!.body!)).toMatchObject({ params: { userName: 'Alice' }, settings: { engine: 'v2', ann_nprobes: 4, traversal_work_limit: 100 } });
  expect(result.rows).toEqual([{ userName: 'Alice', user_id: '1' }]);
});

it('reports a ranked read\'s ranking in camelCase without touching row keys', async () => {
  const { fetch } = stubFetch({ body: {
    rows: [{ score_bm25: 1.5, doc_title: 'a' }], columns: ['score_bm25', 'doc_title'], graph_commit_id: 'c',
    target: { branch: 'main' }, query_name: 'q', row_count: 1,
    ranking: { by: 'bm25', order: 'descending', exhaustive: true, score_columns: ['score_bm25'] },
  } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  const result = await og.query({ query: 'query q() {}' });
  expect(result.ranking).toEqual({ by: SearchFunction.BM25, order: RankOrder.DESCENDING, exhaustive: true, scoreColumns: ['score_bm25'] });
  expect(result.rows).toEqual([{ score_bm25: 1.5, doc_title: 'a' }]);
});

it('sends the change_lineage setting in snake case', async () => {
  const { fetch, calls } = stubFetch({ body: { rows: [], columns: [], graph_commit_id: 'c', target: { branch: 'main' }, query_name: 'q', row_count: 0 } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  await og.query({ query: 'query q() {}', settings: { changeLineage: 'verify' } });
  expect(JSON.parse(calls[0]!.body!).settings).toEqual({ change_lineage: 'verify' });
});

it('access reports the OAuth client of an OIDC token beside the actor', async () => {
  const { fetch } = stubFetch({ body: { actor_id: 'principal:user_1', client_id: 'client_studio', graph_id: 'g', graph_wide: ['read'], actions: ['read'] } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  expect(await og.access()).toMatchObject({ actorId: 'principal:user_1', clientId: 'client_studio' });
});

it('exposes unsupported server-side embedding generation instead of implying it ran', async () => {
  const { fetch } = stubFetch({ body: { branch: 'main', mode: 'upsert', nodes: [], edges: [], embedding_generation: 'unsupported' } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  expect((await og.load({ mode: 'upsert', data: '{}\n' })).embeddingGeneration).toBe('unsupported');
});

it('access returns actorId and scoped actions with an actor precondition', async () => {
  const { fetch, calls } = stubFetch({ body: { actor_id: 'alice', graph_id: 'g', graph_wide: ['read'], branch: 'source', target_branch: 'dest', actions: ['branch_merge'] } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  expect(await og.access({ branch: 'source', targetBranch: 'dest' }, { ifActor: 'alice' }))
    .toEqual({ actorId: 'alice', graphId: 'g', graphWide: ['read'], branch: 'source', targetBranch: 'dest', actions: ['branch_merge'] });
  expect(calls[0]!.url).toBe('http://x/graphs/g/access?branch=source&target_branch=dest');
  expect(calls[0]!.headers['omnigraph-if-actor']).toBe('alice');
});

it('diff encodes selectors and pages while preserving caller property names', async () => {
  const properties = { first_name: 'A', nested_value: { userKey: 2 } };
  const { fetch, calls } = stubFetch({ body: { from_commit_id: 'a', to_commit_id: 'b', next_page_token: 'next', changes: [{ after: { properties } }] } });
  const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
  const result = await og.diff({ from: 'commit a', to: 'branch main', limit: 1, kind: ['node'], type: ['Person'], op: ['insert'], pageToken: 'page+/=' });
  expect(result.changes[0]!.after!.properties).toEqual(properties);
  expect(result.nextPageToken).toBe('next');
  const params = new URL(calls[0]!.url).searchParams;
  expect(Object.fromEntries(params)).toEqual({ from: 'commit a', to: 'branch main', limit: '1', kind: 'node', type: 'Person', op: 'insert', page_token: 'page+/=' });
});

it('resource-specific OAuth metadata is public, unprefixed and preserves its wire keys', async () => {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const og = new Omnigraph({ baseUrl: 'http://x/proxy', graphId: 'g', token: 'secret', fetch: async (input, init) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return Response.json({ resource: 'http://x/proxy/mcp', authorization_servers: ['http://auth'] });
  } });
  expect(await og.oauthMetadataAtResourcePath('mcp', { ifActor: 'alice' })).toHaveProperty('authorization_servers');
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe('http://x/proxy/.well-known/oauth-protected-resource/mcp');
  expect(calls[0]!.headers.has('authorization')).toBe(false);
  expect(calls[0]!.headers.has('omnigraph-if-actor')).toBe(false);
});
