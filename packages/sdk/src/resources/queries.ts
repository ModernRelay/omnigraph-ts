import type { Transport } from '../transport';
import type { InvokeQuery, InvokeQueryInput, Queries } from '../types';
import type { CallOptions, ConditionalCallOptions } from '../internals';

// Mirror client.ts: `params` keys are caller-controlled (matched by name to
// `$var` in the stored query) and a stored *read* returns opaque
// `rows`/`columns` — both must survive the camel<->snake boundary verbatim.
const OPAQUE_PARAMS = new Set(['params']);
const OPAQUE_READ_RESPONSE = new Set(['rows', 'columns']);

/**
 * The graph's server-side stored queries (the `queries:` registry). Distinct
 * from {@link Omnigraph.query}, which runs ad-hoc GQ source sent in the
 * request body — these operate on queries curated on the server by name.
 */
export class QueriesResource {
  constructor(private readonly t: Transport) {}

  /**
   * List every stored query with its typed parameters. Read-only; the catalog is graph-wide (branch independent).
   */
  list(opts: CallOptions = {}): Promise<Queries> {
    return this.t.request<Queries>('GET', '/queries', {
      signal: opts.signal,
      ifActor: opts.ifActor,
    });
  }

  /**
   * Invoke a curated server-side stored query by `name`. The source comes
   * from the registry, not the caller — pass only runtime inputs (`params`,
   * `branch`, `snapshot`). Returns a read envelope for a stored read or a
   * mutation envelope for a stored mutation (untagged: `Read | Change`).
   *
   * A `name` the caller lacks `invoke_query` for is indistinguishable from an
   * unknown one — both surface as `NotFoundError`.
   *
   * Pass `expectMutation: true` (or `false`) to assert the stored query's kind
   * : the server rejects a mismatch with `BadRequestError`.
   * Omit it to skip the check.
   * `opts.ifGraphCommit` selects the dedicated conditional mutation route;
   * a stored read is rejected there and an unsupported route never falls back.
   */
  async invoke(
    name: string,
    input: InvokeQueryInput = {},
    opts: ConditionalCallOptions = {},
  ): Promise<InvokeQuery> {
    const queryName = encodeURIComponent(name);
    this.t.checkPostInput(`/queries/${queryName}`, input, {
      branch: true, snapshot: true, params: true, expectMutation: true,
    }, opts, true);
    if (opts.ifGraphCommit !== undefined) {
      return this.t.request<InvokeQuery>(
        'POST',
        `/queries/${queryName}/if-graph-commit`,
        {
          body: input,
          headers: { 'Omnigraph-If-Graph-Commit': opts.ifGraphCommit },
          signal: opts.signal,
          ifActor: opts.ifActor,
          opaqueBodyKeys: OPAQUE_PARAMS,
        },
      );
    }
    return this.t.request<InvokeQuery>(
      'POST',
      `/queries/${queryName}`,
      {
        body: input,
        signal: opts.signal,
        ifActor: opts.ifActor,
        opaqueBodyKeys: OPAQUE_PARAMS,
        opaqueResponseKeys: OPAQUE_READ_RESPONSE,
      },
    );
  }
}
