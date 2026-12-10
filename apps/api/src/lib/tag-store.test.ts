import { TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DynamoTagStore,
  TagConflictError,
  TagNameTakenError,
  TagNotFoundError,
  type StoredTag,
} from './tag-store.js';

const ddb = mockClient(DynamoDBDocumentClient);
const store = () =>
  new DynamoTagStore(() => 'TagsTable', { region: 'eu-west-2' });
const ID = '00000000-0000-4000-8000-000000000001';
const tag = (over: Partial<StoredTag> = {}): StoredTag => ({
  id: ID,
  kind: 'mistake',
  name: 'FOMO',
  nameKey: 'fomo',
  createdAt: '2026-12-10T12:00:00.000Z',
  updatedAt: '2026-12-10T12:00:00.000Z',
  ...over,
});
const cancelled = (codes: string[]) =>
  new TransactionCanceledException({
    message: 'cancelled',
    $metadata: {},
    CancellationReasons: codes.map((Code) => ({ Code })),
  });

beforeEach(() => ddb.reset());

describe('DynamoTagStore', () => {
  it('lists with begins_with TAG#, consistently, following pages, sorted', async () => {
    const item = (t: StoredTag) => ({ ...t, pk: 'USER#a', sk: `TAG#${t.id}` });
    ddb
      .on(QueryCommand)
      .resolvesOnce({
        Items: [item(tag())],
        LastEvaluatedKey: { pk: 'USER#a', sk: 'x' },
      })
      .resolvesOnce({
        Items: [
          item(
            tag({
              id: ID.replace('1', '2'),
              kind: 'setup',
              name: 'B',
              nameKey: 'b',
            }),
          ),
        ],
      });
    const tags = await store().list('a');
    const calls = ddb.commandCalls(QueryCommand);
    expect(calls).toHaveLength(2);
    const input = calls[0]?.args[0].input;
    expect(input?.KeyConditionExpression).toBe(
      'pk = :pk AND begins_with(sk, :tag)',
    );
    expect(input?.ExpressionAttributeValues).toEqual({
      ':pk': 'USER#a',
      ':tag': 'TAG#',
    });
    expect(input?.ConsistentRead).toBe(true);
    expect(calls[1]?.args[0].input.ExclusiveStartKey).toEqual({
      pk: 'USER#a',
      sk: 'x',
    });
    expect(tags.map((t) => t.kind)).toEqual(['setup', 'mistake']);
    expect(tags[0]).not.toHaveProperty('nameKey');
  });

  it('creates the tag and claim in one transaction', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store().create('a', tag());
    const items =
      ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.Put?.Item).toMatchObject({
      pk: 'USER#a',
      sk: `TAG#${ID}`,
      nameKey: 'fomo',
    });
    expect(items?.[1]?.Put?.Item).toEqual({
      pk: 'USER#a',
      sk: 'NAME#mistake#fomo',
      tagId: ID,
    });
    expect(items?.[1]?.Put?.ConditionExpression).toBe(
      'attribute_not_exists(sk)',
    );
  });

  it('maps cancellation reasons by position', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['None', 'ConditionalCheckFailed']));
    await expect(store().create('a', tag())).rejects.toBeInstanceOf(
      TagNameTakenError,
    );

    const renamed = tag({
      name: 'Other',
      nameKey: 'other',
      updatedAt: '2026-12-10T13:00:00.000Z',
    });
    ddb.reset();
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['None', 'None', 'ConditionalCheckFailed']));
    await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
      TagNameTakenError,
    );

    ddb.reset();
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['ConditionalCheckFailed', 'None', 'None']));
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
      TagNotFoundError,
    );
    await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
      TagConflictError,
    );
  });

  it('renames in place with one conditional PutItem when the key is unchanged', async () => {
    ddb.on(PutCommand).resolves({});
    await store().rename(
      'a',
      tag({ name: 'fomo', updatedAt: '2026-12-10T13:00:00.000Z' }),
      tag(),
    );
    const input = ddb.commandCalls(PutCommand)[0]?.args[0].input;
    expect(input?.ConditionExpression).toBe(
      'attribute_exists(sk) AND updatedAt = :readUpdatedAt',
    );
    expect(input?.ExpressionAttributeValues).toEqual({
      ':readUpdatedAt': '2026-12-10T12:00:00.000Z',
    });
  });

  it('deletes the tag then its claim', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store().delete('a', tag());
    const items =
      ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.Delete?.Key).toEqual({ pk: 'USER#a', sk: `TAG#${ID}` });
    expect(items?.[1]?.Delete?.Key).toEqual({
      pk: 'USER#a',
      sk: 'NAME#mistake#fomo',
    });
    expect(items?.[1]?.Delete?.ConditionExpression).toBe('tagId = :id');
  });

  it('create: the tag Put is conditional too, and a failed tag Put stays an error', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store().create('a', tag());
    const items =
      ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items).toHaveLength(2);
    expect(items?.[0]?.Put?.TableName).toBe('TagsTable');
    expect(items?.[0]?.Put?.ConditionExpression).toBe(
      'attribute_not_exists(sk)',
    );
    ddb.reset();
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['ConditionalCheckFailed', 'None']));
    await expect(store().create('a', tag())).rejects.not.toBeInstanceOf(
      TagNameTakenError,
    );
  });

  it('rename with a new key writes tag, deletes the old claim, puts the new claim, in order', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    const renamed = tag({
      name: 'Other',
      nameKey: 'other',
      updatedAt: '2026-12-10T13:00:00.000Z',
    });
    await store().rename('a', renamed, tag());
    const items =
      ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items).toHaveLength(3);
    expect(items?.[0]?.Put?.Item).toMatchObject({
      pk: 'USER#a',
      sk: `TAG#${ID}`,
      name: 'Other',
      nameKey: 'other',
      updatedAt: '2026-12-10T13:00:00.000Z',
      createdAt: '2026-12-10T12:00:00.000Z',
    });
    expect(items?.[0]?.Put?.ConditionExpression).toBe(
      'attribute_exists(sk) AND updatedAt = :readUpdatedAt',
    );
    expect(items?.[0]?.Put?.ExpressionAttributeValues).toEqual({
      ':readUpdatedAt': '2026-12-10T12:00:00.000Z',
    });
    expect(items?.[1]?.Delete?.Key).toEqual({
      pk: 'USER#a',
      sk: 'NAME#mistake#fomo',
    });
    expect(items?.[1]?.Delete?.ConditionExpression).toBe('tagId = :id');
    expect(items?.[1]?.Delete?.ExpressionAttributeValues).toEqual({
      ':id': ID,
    });
    expect(items?.[2]?.Put?.Item).toEqual({
      pk: 'USER#a',
      sk: 'NAME#mistake#other',
      tagId: ID,
    });
    expect(items?.[2]?.Put?.ConditionExpression).toBe(
      'attribute_not_exists(sk)',
    );
  });

  it('an in-place rename sends no transaction and puts the tag under the caller pk', async () => {
    ddb.on(PutCommand).resolves({});
    await store().rename(
      'a',
      tag({ name: 'fomo', updatedAt: '2026-12-10T13:00:00.000Z' }),
      tag(),
    );
    expect(ddb.commandCalls(TransactWriteCommand)).toHaveLength(0);
    expect(ddb.commandCalls(PutCommand)[0]?.args[0].input.Item).toMatchObject({
      pk: 'USER#a',
      sk: `TAG#${ID}`,
      name: 'fomo',
      nameKey: 'fomo',
    });
  });

  it('rename: a failed old-claim delete rereads and answers gone or changed', async () => {
    const renamed = tag({ name: 'Other', nameKey: 'other' });
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['None', 'ConditionalCheckFailed', 'None']));
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
      TagNotFoundError,
    );
    await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
      TagConflictError,
    );
  });

  it('rename: the reread is consistent and uses the caller pk', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['ConditionalCheckFailed', 'None', 'None']));
    ddb.on(GetCommand).resolves({});
    await expect(
      store().rename('a', tag({ name: 'Other', nameKey: 'other' }), tag()),
    ).rejects.toBeInstanceOf(TagNotFoundError);
    expect(ddb.commandCalls(GetCommand)[0]?.args[0].input).toEqual({
      TableName: 'TagsTable',
      Key: { pk: 'USER#a', sk: `TAG#${ID}` },
      ConsistentRead: true,
    });
  });

  it('an in-place rename that loses the race maps a ConditionalCheckFailedException', async () => {
    const err = Object.assign(new Error('x'), {
      name: 'ConditionalCheckFailedException',
    });
    ddb.on(PutCommand).rejects(err);
    ddb
      .on(GetCommand)
      .resolves({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(
      store().rename('a', tag({ name: 'fomo' }), tag()),
    ).rejects.toBeInstanceOf(TagConflictError);
  });

  it('delete maps cancellation to not found or conflict by rereading', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['ConditionalCheckFailed', 'None']));
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(store().delete('a', tag())).rejects.toBeInstanceOf(
      TagNotFoundError,
    );
    await expect(store().delete('a', tag())).rejects.toBeInstanceOf(
      TagConflictError,
    );
  });

  it('delete: the tag Delete is conditional on updatedAt', async () => {
    ddb.on(TransactWriteCommand).resolves({});
    await store().delete('a', tag());
    const items =
      ddb.commandCalls(TransactWriteCommand)[0]?.args[0].input.TransactItems;
    expect(items?.[0]?.Delete?.ConditionExpression).toBe(
      'attribute_exists(sk) AND updatedAt = :readUpdatedAt',
    );
    expect(items?.[0]?.Delete?.ExpressionAttributeValues).toEqual({
      ':readUpdatedAt': '2026-12-10T12:00:00.000Z',
    });
    expect(items?.[1]?.Delete?.ExpressionAttributeValues).toEqual({
      ':id': ID,
    });
  });

  it('does not match cancellation reasons by message text', async () => {
    ddb.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: 'Transaction cancelled [None, ConditionalCheckFailed]',
        $metadata: {},
        CancellationReasons: [{ Code: 'None' }, { Code: 'None' }],
      }),
    );
    await expect(store().create('a', tag())).rejects.not.toBeInstanceOf(
      TagNameTakenError,
    );
  });

  it('get reads the caller key, optionally consistent, and parses the item', async () => {
    ddb
      .on(GetCommand)
      .resolves({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    const got = await store().get('a', ID, { consistent: true });
    expect(got).toEqual(tag());
    expect(ddb.commandCalls(GetCommand)[0]?.args[0].input).toEqual({
      TableName: 'TagsTable',
      Key: { pk: 'USER#a', sk: `TAG#${ID}` },
      ConsistentRead: true,
    });
    ddb.reset();
    ddb.on(GetCommand).resolves({});
    expect(await store().get('b', ID)).toBeUndefined();
  });

  it('list rejects a stored item that fails parsing', async () => {
    ddb
      .on(QueryCommand)
      .resolves({ Items: [{ pk: 'USER#a', sk: 'TAG#x', id: 'x' }] });
    await expect(store().list('a')).rejects.toThrow();
  });

  it('create: a TransactionConflict at any position is a TagConflictError', async () => {
    for (const codes of [
      ['TransactionConflict', 'None'],
      ['None', 'TransactionConflict'],
    ]) {
      ddb.reset();
      ddb.on(TransactWriteCommand).rejects(cancelled(codes));
      await expect(store().create('a', tag())).rejects.toBeInstanceOf(
        TagConflictError,
      );
    }
  });

  it('create: a claim failure still wins as name taken, a tag Put failure stays an error', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['TransactionConflict', 'ConditionalCheckFailed']));
    await expect(store().create('a', tag())).rejects.toBeInstanceOf(
      TagNameTakenError,
    );
    ddb.reset();
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['ConditionalCheckFailed', 'None']));
    const err = await store()
      .create('a', tag())
      .catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TagConflictError);
    expect(err).not.toBeInstanceOf(TagNameTakenError);
  });

  it('rename: a TransactionConflict rereads and answers gone or changed', async () => {
    const renamed = tag({ name: 'Other', nameKey: 'other' });
    for (const codes of [
      ['TransactionConflict', 'None', 'None'],
      ['None', 'None', 'TransactionConflict'],
    ]) {
      ddb.reset();
      ddb.on(TransactWriteCommand).rejects(cancelled(codes));
      ddb
        .on(GetCommand)
        .resolvesOnce({})
        .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
      await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
        TagNotFoundError,
      );
      await expect(store().rename('a', renamed, tag())).rejects.toBeInstanceOf(
        TagConflictError,
      );
    }
  });

  it('an in-place rename that hits a TransactionConflictException rereads', async () => {
    const err = Object.assign(new Error('x'), {
      name: 'TransactionConflictException',
    });
    ddb.on(PutCommand).rejects(err);
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(
      store().rename('a', tag({ name: 'fomo' }), tag()),
    ).rejects.toBeInstanceOf(TagNotFoundError);
    await expect(
      store().rename('a', tag({ name: 'fomo' }), tag()),
    ).rejects.toBeInstanceOf(TagConflictError);
  });

  it('delete: a TransactionConflict rereads and answers gone or changed', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['None', 'TransactionConflict']));
    ddb
      .on(GetCommand)
      .resolvesOnce({})
      .resolvesOnce({ Item: { ...tag(), pk: 'USER#a', sk: `TAG#${ID}` } });
    await expect(store().delete('a', tag())).rejects.toBeInstanceOf(
      TagNotFoundError,
    );
    await expect(store().delete('a', tag())).rejects.toBeInstanceOf(
      TagConflictError,
    );
  });

  it('delete: a failed claim delete (position 1) rereads', async () => {
    ddb
      .on(TransactWriteCommand)
      .rejects(cancelled(['None', 'ConditionalCheckFailed']));
    ddb.on(GetCommand).resolves({});
    await expect(store().delete('a', tag())).rejects.toBeInstanceOf(
      TagNotFoundError,
    );
    expect(ddb.commandCalls(GetCommand)[0]?.args[0].input).toMatchObject({
      Key: { pk: 'USER#a', sk: `TAG#${ID}` },
      ConsistentRead: true,
    });
  });
});
