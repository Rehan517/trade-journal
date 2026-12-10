import {
  ListTagsResponseSchema,
  TagSchema,
  TradeViewSchema,
  resolveTags,
} from '@trade-journal/shared';
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { MemoryTagStore } from '../lib/memory-tag-store.js';
import { TagConflictError } from '../lib/tag-store.js';
import { MemoryTradeStore } from '../lib/memory-trade-store.js';
import { makeHandler as makeCreateTrade } from './create-trade.js';
import { makeHandler as makeGetTrade } from './get-trade.js';
import { makeHandler as makeCreate } from './create-tag.js';
import { makeHandler as makeDelete } from './delete-tag.js';
import { makeHandler as makeList } from './list-tags.js';
import { makeHandler as makeRename } from './rename-tag.js';

type Event = APIGatewayProxyEventV2WithJWTAuthorizer;
type Res = { statusCode?: number; body?: string };

const as = (sub: string, extra: Record<string, unknown> = {}) =>
  ({
    requestContext: {
      authorizer: { jwt: { claims: { sub, token_use: 'access' }, scopes: [] } },
    },
    ...extra,
  }) as unknown as Event;

const makeEnv = () => {
  const store = new MemoryTagStore();
  let clock = new Date('2026-12-10T12:00:00.000Z');
  let n = 0;
  const deps = {
    store,
    now: () => clock,
    newId: () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`,
  };
  const list = makeList(deps);
  const create = makeCreate(deps);
  const rename = makeRename(deps);
  const del = makeDelete(deps);
  const body = (b: unknown) => (typeof b === 'string' ? b : JSON.stringify(b));
  return {
    store,
    setNow: (iso: string) => {
      clock = new Date(iso);
    },
    list: (sub: string) => list(as(sub)) as Promise<Res>,
    create: (sub: string, b: unknown) =>
      create(as(sub, { body: body(b) })) as Promise<Res>,
    rename: (sub: string, id: string, b: unknown) =>
      rename(
        as(sub, { pathParameters: { id }, body: body(b) }),
      ) as Promise<Res>,
    del: (sub: string, id: string) =>
      del(as(sub, { pathParameters: { id } })) as Promise<Res>,
    raw: { list, create, rename, del },
  };
};
const parse = (res: Res) =>
  JSON.parse(res.body ?? '') as Record<string, unknown>;
const create = async (
  env: ReturnType<typeof makeEnv>,
  sub: string,
  kind: string,
  name: string,
) => TagSchema.parse(parse(await env.create(sub, { kind, name })));
const names = async (env: ReturnType<typeof makeEnv>, sub: string) =>
  ListTagsResponseSchema.parse(parse(await env.list(sub))).items.map(
    (t) => `${t.kind}:${t.name}`,
  );

describe('tags', () => {
  it('creates and lists sorted, without nameKey', async () => {
    const env = makeEnv();
    await create(env, 'a', 'mistake', 'FOMO');
    await create(env, 'a', 'setup', 'Breakout');
    await create(env, 'a', 'setup', 'ABCD');
    expect(await names(env, 'a')).toEqual([
      'setup:ABCD',
      'setup:Breakout',
      'mistake:FOMO',
    ]);
    expect((await env.list('a')).body).not.toContain('nameKey');
  });

  it('rejects a duplicate name in a kind, allows it across kinds', async () => {
    const env = makeEnv();
    await create(env, 'a', 'mistake', 'FOMO');
    const dup = await env.create('a', { kind: 'mistake', name: ' fomo ' });
    expect(dup.statusCode).toBe(409);
    expect(parse(dup)).toEqual({ message: 'Tag already exists' });
    expect(
      (await env.create('a', { kind: 'setup', name: 'FOMO' })).statusCode,
    ).toBe(201);
  });

  it('renames, frees the old name, and rejects a taken name', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    await create(env, 'a', 'setup', 'Two');
    env.setNow('2026-12-10T13:00:00.000Z');
    const ok = await env.rename('a', a.id, { name: 'Uno' });
    expect(ok.statusCode).toBe(200);
    expect(parse(ok).updatedAt).toBe('2026-12-10T13:00:00.000Z');
    expect(
      (await env.create('a', { kind: 'setup', name: 'One' })).statusCode,
    ).toBe(201);
    const taken = await env.rename('a', a.id, { name: 'two' });
    expect(taken.statusCode).toBe(409);
    expect(parse(taken)).toEqual({ message: 'Tag already exists' });
    expect(await names(env, 'a')).toContain('setup:Uno');
  });

  it('handles a case-only rename and an identical name', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'mistake', 'moved stop');
    env.setNow('2026-12-10T13:00:00.000Z');
    const same = await env.rename('a', a.id, { name: 'moved stop' });
    expect(parse(same).updatedAt).toBe(a.updatedAt);
    const cased = await env.rename('a', a.id, { name: 'Moved stop' });
    expect(cased.statusCode).toBe(200);
    expect(
      (await env.create('a', { kind: 'mistake', name: 'MOVED STOP' }))
        .statusCode,
    ).toBe(409);
  });

  it('rejects kind in a rename body and checks the id before the body', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    expect(
      (await env.rename('a', a.id, { name: 'x', kind: 'mistake' })).statusCode,
    ).toBe(400);
    const bad = await env.rename('a', 'nope', 'not json');
    expect(bad.statusCode).toBe(404);
    expect(parse(bad)).toEqual({ message: 'Tag not found' });
  });

  it('deletes, frees the name, and 404s the second delete', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    const res = await env.del('a', a.id);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBeUndefined();
    expect(await names(env, 'a')).toEqual([]);
    expect(
      (await env.create('a', { kind: 'setup', name: 'One' })).statusCode,
    ).toBe(201);
    expect((await env.del('a', a.id)).statusCode).toBe(404);
  });

  it('keeps users apart', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    expect(await names(env, 'b')).toEqual([]);
    expect((await env.rename('b', a.id, { name: 'X' })).statusCode).toBe(404);
    expect((await env.del('b', a.id)).statusCode).toBe(404);
    expect(
      (await env.create('b', { kind: 'setup', name: 'One' })).statusCode,
    ).toBe(201);
    expect(await names(env, 'a')).toEqual(['setup:One']);
  });

  it.each(['rename', 'delete'] as const)(
    'answers 409 when the tag changed between read and write (%s)',
    async (op) => {
      const env = makeEnv();
      const a = await create(env, 'a', 'setup', 'One');
      const realGet = env.store.get.bind(env.store);
      env.store.get = async (u, id) => {
        const s = await realGet(u, id);
        // Another write lands after our read.
        await env.store.rename(
          u,
          { ...s!, updatedAt: '2026-12-10T12:30:00.000Z' },
          s!,
        );
        return s;
      };
      const res =
        op === 'rename'
          ? await env.rename('a', a.id, { name: 'Two' })
          : await env.del('a', a.id);
      expect(res.statusCode).toBe(409);
      expect(parse(res)).toEqual({ message: 'Tag changed while saving' });
    },
  );

  it('validates create bodies and requires auth', async () => {
    const env = makeEnv();
    for (const b of [
      { name: 'x' },
      { kind: 'other', name: 'x' },
      { kind: 'setup', name: '  ' },
      { kind: 'setup', name: 'x', extra: 1 },
    ]) {
      expect((await env.create('a', b)).statusCode).toBe(400);
    }
    expect((await env.create('a', 'nope')).statusCode).toBe(400);
    const noAuth = {
      requestContext: { authorizer: { jwt: { claims: {} } } },
    } as unknown as Event;
    for (const h of [
      env.raw.list,
      env.raw.create,
      env.raw.rename,
      env.raw.del,
    ]) {
      expect(((await h(noAuth)) as Res).statusCode).toBe(401);
    }
  });
});

describe('tags, more acceptance cases', () => {
  it('a rename to a taken name keeps the old name and the old claim', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    await create(env, 'a', 'setup', 'Two');
    const taken = await env.rename('a', a.id, { name: ' TWO ' });
    expect(taken.statusCode).toBe(409);
    expect(await names(env, 'a')).toEqual(['setup:One', 'setup:Two']);
    // The old claim is still held, so the old name can't be reused.
    expect(
      (await env.create('a', { kind: 'setup', name: 'one' })).statusCode,
    ).toBe(409);
    // The tag is unchanged and can still be renamed afterwards.
    expect((await env.rename('a', a.id, { name: 'Three' })).statusCode).toBe(
      200,
    );
  });

  it('a renamed tag holds its new name', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'mistake', 'One');
    await env.rename('a', a.id, { name: 'Uno' });
    expect(
      (await env.create('a', { kind: 'mistake', name: 'uno' })).statusCode,
    ).toBe(409);
    expect(
      (await env.create('a', { kind: 'mistake', name: 'one' })).statusCode,
    ).toBe(201);
  });

  it('a case-only rename changes the name and moves updatedAt', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'abc');
    env.setNow('2026-12-10T13:00:00.000Z');
    const cased = parse(await env.rename('a', a.id, { name: 'ABC' }));
    expect(cased.name).toBe('ABC');
    expect(cased.createdAt).toBe(a.createdAt);
    expect(cased.updatedAt).toBe('2026-12-10T13:00:00.000Z');
  });

  it('create returns 201 with equal times and a server id', async () => {
    const env = makeEnv();
    const res = await env.create('a', {
      kind: 'setup',
      name: '  Moved   stop ',
    });
    expect(res.statusCode).toBe(201);
    const t = TagSchema.parse(parse(res));
    expect(t.name).toBe('Moved stop');
    expect(t.createdAt).toBe('2026-12-10T12:00:00.000Z');
    expect(t.updatedAt).toBe(t.createdAt);
    expect(t.id).toBe('00000000-0000-4000-8000-000000000001');
  });

  it('A tag is unchanged after B tries to rename or delete it', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    const rb = await env.rename('b', a.id, { name: 'Hacked' });
    expect(rb.statusCode).toBe(404);
    expect(parse(rb)).toEqual({ message: 'Tag not found' });
    expect(parse(await env.del('b', a.id))).toEqual({
      message: 'Tag not found',
    });
    const list = ListTagsResponseSchema.parse(parse(await env.list('a')));
    expect(list.items).toEqual([a]);
  });

  it("B's tag with the same name does not block A", async () => {
    const env = makeEnv();
    await create(env, 'b', 'mistake', 'FOMO');
    expect(
      (await env.create('a', { kind: 'mistake', name: 'fomo' })).statusCode,
    ).toBe(201);
    expect(await names(env, 'b')).toEqual(['mistake:FOMO']);
  });

  it('rename 400s for a bad name or non-JSON body, 404 for an unknown id', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'One');
    for (const b of [
      { name: '' },
      { name: 'a'.repeat(41) },
      { name: 'a\tb' },
      {},
      { name: 'x', extra: 1 },
    ]) {
      const res = await env.rename('a', a.id, b);
      expect(res.statusCode).toBe(400);
      expect(parse(res).message).toBe('Invalid tag');
    }
    const nj = await env.rename('a', a.id, 'not json');
    expect(nj.statusCode).toBe(400);
    expect(parse(nj)).toEqual({ message: 'Body must be valid JSON' });
    const missing = await env.rename(
      'a',
      '00000000-0000-4000-8000-0000000000ff',
      { name: 'x' },
    );
    expect(missing.statusCode).toBe(404);
  });

  it('create 400 bodies carry fieldErrors and formErrors, non-JSON has its own message', async () => {
    const env = makeEnv();
    const res = await env.create('a', { kind: 'other', name: '' });
    expect(res.statusCode).toBe(400);
    const body = parse(res);
    expect(body.message).toBe('Invalid tag');
    expect(body).toHaveProperty('fieldErrors');
    expect(body).toHaveProperty('formErrors');
    expect(parse(await env.create('a', 'nope'))).toEqual({
      message: 'Body must be valid JSON',
    });
  });

  it('delete 404s for a non-UUID id', async () => {
    const env = makeEnv();
    const res = await env.del('a', 'nope');
    expect(res.statusCode).toBe(404);
    expect(parse(res)).toEqual({ message: 'Tag not found' });
  });

  it('401s every route for an ID token, a missing sub and no authorizer', async () => {
    const env = makeEnv();
    const events = [
      {
        requestContext: {
          authorizer: { jwt: { claims: { sub: 'a', token_use: 'id' } } },
        },
      },
      {
        requestContext: {
          authorizer: { jwt: { claims: { token_use: 'access' } } },
        },
      },
      {
        requestContext: {
          authorizer: { jwt: { claims: { sub: '', token_use: 'access' } } },
        },
      },
      { requestContext: {} },
    ].map((e) => ({
      ...e,
      pathParameters: { id: '00000000-0000-4000-8000-000000000001' },
      body: JSON.stringify({ kind: 'setup', name: 'x' }),
    })) as unknown as Event[];
    for (const e of events) {
      for (const h of [
        env.raw.list,
        env.raw.create,
        env.raw.rename,
        env.raw.del,
      ]) {
        const res = (await h(e)) as Res;
        expect(res.statusCode).toBe(401);
        expect(parse(res)).toEqual({ message: 'Unauthorized' });
      }
    }
    expect(await names(env, 'a')).toEqual([]);
  });

  it('keeps a deleted tag id on the trade, and resolveTags drops it', async () => {
    const env = makeEnv();
    const tradeStore = new MemoryTradeStore();
    const tdeps = {
      store: tradeStore,
      now: () => new Date('2026-12-10T12:00:00.000Z'),
      newId: () => '00000000-0000-4000-8000-0000000000a1',
    };
    const createTrade = makeCreateTrade(tdeps);
    const getTrade = makeGetTrade(tdeps);
    const keep = await create(env, 'a', 'setup', 'Keep');
    const gone = await create(env, 'a', 'setup', 'Gone');
    const res = (await createTrade(
      as('a', {
        body: JSON.stringify({
          symbol: 'MES',
          instrumentType: 'future',
          side: 'long',
          quantity: '1',
          pointValue: '5',
          entryPrice: '5000',
          openedAt: '2026-11-19T01:30:00Z',
          setupTagIds: [gone.id, keep.id],
        }),
      }),
    )) as Res;
    expect(res.statusCode).toBe(201);
    const trade = TradeViewSchema.parse(parse(res));
    expect((await env.del('a', gone.id)).statusCode).toBe(204);

    const got = TradeViewSchema.parse(
      parse(
        (await getTrade(as('a', { pathParameters: { id: trade.id } }))) as Res,
      ),
    );
    expect(got.setupTagIds).toEqual([gone.id, keep.id]);
    const tags = ListTagsResponseSchema.parse(parse(await env.list('a'))).items;
    expect(resolveTags(got.setupTagIds, tags, 'setup')).toEqual([keep]);
    // A new tag with the old name gets a new id and isn't picked back up.
    const again = await create(env, 'a', 'setup', 'Gone');
    expect(again.id).not.toBe(gone.id);
    const tags2 = ListTagsResponseSchema.parse(
      parse(await env.list('a')),
    ).items;
    expect(resolveTags(got.setupTagIds, tags2, 'setup')).toEqual([keep]);
  });
});

describe('tags, lost races', () => {
  it('create, rename and delete answer 409 when the store reports a conflict', async () => {
    const env = makeEnv();
    const a = await create(env, 'a', 'setup', 'abc');
    const lost = () => Promise.reject(new TagConflictError('x'));
    env.store.create = lost;
    env.store.rename = lost;
    env.store.delete = lost;
    for (const res of [
      await env.create('a', { kind: 'setup', name: 'new' }),
      await env.rename('a', a.id, { name: 'other' }),
      await env.del('a', a.id),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(parse(res).message).toBe('Tag changed while saving');
    }
  });
});
