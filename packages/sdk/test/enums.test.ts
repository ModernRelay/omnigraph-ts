import { describe, expect, it } from 'vitest';
import Omnigraph, {
  BranchMergeOutcome,
  ErrorCode,
  LoadMode,
  MergeConflictKind,
  type LoadMode as LoadModeType,
} from '../src';
import { stubFetch } from './helpers';

describe('runtime enum constants', () => {
  it('LoadMode values match the wire protocol', () => {
    expect(LoadMode.OVERWRITE).toBe('overwrite');
    expect(LoadMode.APPEND).toBe('append');
    expect(LoadMode.UPSERT).toBe('upsert');
    expect(LoadMode.REPLACE).toBe('replace');
    expect(LoadMode).not.toHaveProperty('MERGE');
  });

  it('ErrorCode values match the server enum', () => {
    expect(ErrorCode.UNAUTHORIZED).toBe('unauthorized');
    expect(ErrorCode.FORBIDDEN).toBe('forbidden');
    expect(ErrorCode.NOT_ADMITTED).toBe('not_admitted');
    expect(ErrorCode.WRITER_FENCED).toBe('writer_fenced');
    expect(ErrorCode.BRANCH_EXISTS).toBe('branch_exists');
    expect(ErrorCode.BRANCH_DELETED).toBe('branch_deleted');
    expect(ErrorCode.BRANCH_NOT_READY).toBe('branch_not_ready');
    expect(ErrorCode.BAD_REQUEST).toBe('bad_request');
    expect(ErrorCode.NOT_FOUND).toBe('not_found');
    expect(ErrorCode.METHOD_NOT_ALLOWED).toBe('method_not_allowed');
    expect(ErrorCode.CONFLICT).toBe('conflict');
    expect(ErrorCode.TOO_MANY_REQUESTS).toBe('too_many_requests');
    expect(ErrorCode.INTERNAL).toBe('internal');
  });

  it('BranchMergeOutcome values match the wire protocol', () => {
    expect(BranchMergeOutcome.ALREADY_UP_TO_DATE).toBe('already_up_to_date');
    expect(BranchMergeOutcome.FAST_FORWARD).toBe('fast_forward');
    expect(BranchMergeOutcome.MERGED).toBe('merged');
  });

  it('MergeConflictKind exposes all kinds', () => {
    expect(MergeConflictKind.DIVERGENT_INSERT).toBe('divergent_insert');
    expect(MergeConflictKind.UNIQUE_VIOLATION).toBe('unique_violation');
    expect(MergeConflictKind.VALUE_CONSTRAINT_VIOLATION).toBe('value_constraint_violation');
  });

  it('enum constants pass typecheck when used as call-site values', async () => {
    const { fetch, calls } = stubFetch({
      body: {
        actor_id: null,
        base_branch: 'main',
        branch: 'feat',
        branch_created: false,
        mode: 'upsert',
        nodes: [],
        edges: [],
        total_entities: 0,
        uri: 's3://x',
      },
    });
    const og = new Omnigraph({ baseUrl: 'http://x', graphId: 'g', fetch });
    // Mode accepts LoadModeType; LoadMode.UPSERT is the value.
    const mode: LoadModeType = LoadMode.UPSERT;
    await og.load({ branch: 'feat', data: '{}\n', mode });
    const body = JSON.parse(calls[0]?.body ?? '{}');
    expect(body.mode).toBe('upsert');
  });
});
