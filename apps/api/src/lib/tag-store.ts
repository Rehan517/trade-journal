import {
  DynamoDBClient,
  TransactionCanceledException,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  TagSchema,
  type Tag,
  type TagKind,
} from '@trade-journal/shared';
import { CorruptItemError, userPk } from './trade-store.js';

/** A tag with the key its name claim is stored under. Never sent to clients. */
export type StoredTag = Tag & { nameKey: string };

export interface TagStore {
  /** The caller's tags, sorted by kind (setup first), name key, then id. */
  list(userId: string): Promise<Tag[]>;
  get(
    userId: string,
    id: string,
    options?: { consistent?: boolean },
  ): Promise<StoredTag | undefined>;
  /** Writes the tag and its name claim. Throws `TagNameTakenError`. */
  create(userId: string, tag: StoredTag): Promise<void>;
  /**
   * Replaces `expected` with `tag` (same id and kind, new name, key and
   * `updatedAt`), only if the stored tag still has `expected.updatedAt`.
   * Moves the name claim when the key changes. Throws `TagNameTakenError`,
   * `TagNotFoundError` or `TagConflictError`.
   */
  rename(userId: string, tag: StoredTag, expected: StoredTag): Promise<void>;
  /**
   * Removes the tag and its claim, only if the stored tag still has
   * `stored.updatedAt`. Throws `TagNotFoundError` or `TagConflictError`.
   */
  delete(userId: string, stored: StoredTag): Promise<void>;
}

/** The name key is already claimed in that kind. */
export class TagNameTakenError extends Error {}
/** The tag to rename or delete is gone. */
export class TagNotFoundError extends Error {}
/** The tag changed since it was read. */
export class TagConflictError extends Error {}

export const tagSk = (id: string) => `TAG#${id}`;
export const claimSk = (kind: TagKind, nameKey: string) =>
  `NAME#${kind}#${nameKey}`;

const KIND_RANK: Record<TagKind, number> = { setup: 0, mistake: 1 };

export const byKindNameKeyId = (a: StoredTag, b: StoredTag) =>
  KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
  (a.nameKey < b.nameKey ? -1 : a.nameKey > b.nameKey ? 1 : 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Drops `nameKey`. */
export const toTag = (t: StoredTag): Tag => ({
  id: t.id,
  kind: t.kind,
  name: t.name,
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

/** Parse a stored item back into a `StoredTag`. */
export function parseStoredTag(item: unknown): StoredTag {
  const parsed = TagSchema.safeParse(item);
  const nameKey = (item as { nameKey?: unknown } | null)?.nameKey;
  if (!parsed.success || typeof nameKey !== 'string') {
    throw new CorruptItemError('Stored tag failed parsing');
  }
  return { ...parsed.data, nameKey };
}

function isConditionFailure(err: unknown): boolean {
  return err instanceof Error && err.name === 'ConditionalCheckFailedException';
}

/** A plain write that raced an in-flight transaction on the same item. */
function isTransactionConflict(err: unknown): boolean {
  return err instanceof Error && err.name === 'TransactionConflictException';
}

interface Cancellation {
  /** Positions (in the transaction) whose condition failed. */
  failed: number[];
  /** Some position was cancelled by a competing transaction. */
  conflict: boolean;
}

/** Reads a cancelled transaction by position and `Code`, never by message. */
function cancellation(err: unknown): Cancellation | undefined {
  if (!(
    err instanceof TransactionCanceledException ||
    (err instanceof Error && err.name === 'TransactionCanceledException')
  )) {
    return undefined;
  }
  const reasons =
    (err as TransactionCanceledException).CancellationReasons ?? [];
  const failed: number[] = [];
  let conflict = false;
  reasons.forEach((r, i) => {
    if (r.Code === 'ConditionalCheckFailed') failed.push(i);
    if (r.Code === 'TransactionConflict') conflict = true;
  });
  return { failed, conflict };
}

export class DynamoTagStore implements TagStore {
  private doc: DynamoDBDocumentClient | undefined;

  constructor(
    private readonly tableName: () => string = () => {
      const name = process.env.TABLE_NAME;
      if (!name) throw new Error('TABLE_NAME is not set');
      return name;
    },
    private readonly clientConfig: DynamoDBClientConfig = {},
  ) {}

  // Created on first use so importing a handler needs no AWS setup.
  private client(): DynamoDBDocumentClient {
    this.doc ??= DynamoDBDocumentClient.from(
      new DynamoDBClient(this.clientConfig),
      { marshallOptions: { removeUndefinedValues: true } },
    );
    return this.doc;
  }

  private tagItem(userId: string, tag: StoredTag) {
    return {
      id: tag.id,
      kind: tag.kind,
      name: tag.name,
      nameKey: tag.nameKey,
      createdAt: tag.createdAt,
      updatedAt: tag.updatedAt,
      pk: userPk(userId),
      sk: tagSk(tag.id),
    };
  }

  async list(userId: string): Promise<Tag[]> {
    const tags: StoredTag[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await this.client().send(
        new QueryCommand({
          TableName: this.tableName(),
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :tag)',
          ExpressionAttributeValues: { ':pk': userPk(userId), ':tag': 'TAG#' },
          ConsistentRead: true,
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of res.Items ?? []) tags.push(parseStoredTag(item));
      startKey = res.LastEvaluatedKey;
    } while (startKey !== undefined);
    return tags.sort(byKindNameKeyId).map(toTag);
  }

  async get(
    userId: string,
    id: string,
    options: { consistent?: boolean } = {},
  ): Promise<StoredTag | undefined> {
    const res = await this.client().send(
      new GetCommand({
        TableName: this.tableName(),
        Key: { pk: userPk(userId), sk: tagSk(id) },
        ...(options.consistent ? { ConsistentRead: true } : {}),
      }),
    );
    return res.Item === undefined ? undefined : parseStoredTag(res.Item);
  }

  async create(userId: string, tag: StoredTag): Promise<void> {
    try {
      await this.client().send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName(),
                Item: this.tagItem(userId, tag),
                ConditionExpression: 'attribute_not_exists(sk)',
              },
            },
            {
              Put: {
                TableName: this.tableName(),
                Item: {
                  pk: userPk(userId),
                  sk: claimSk(tag.kind, tag.nameKey),
                  tagId: tag.id,
                },
                ConditionExpression: 'attribute_not_exists(sk)',
              },
            },
          ],
        }),
      );
    } catch (err) {
      const c = cancellation(err);
      // Position 0 is a repeated id: a server bug, so it stays a 500.
      if (c?.failed.includes(1)) {
        throw new TagNameTakenError('Tag already exists');
      }
      if (c?.conflict || isTransactionConflict(err)) {
        throw new TagConflictError('Tag changed while saving');
      }
      throw err;
    }
  }

  async rename(
    userId: string,
    tag: StoredTag,
    expected: StoredTag,
  ): Promise<void> {
    const pk = userPk(userId);
    const tagCondition = {
      ConditionExpression:
        'attribute_exists(sk) AND updatedAt = :readUpdatedAt',
      ExpressionAttributeValues: { ':readUpdatedAt': expected.updatedAt },
    };
    try {
      if (tag.nameKey === expected.nameKey) {
        await this.client().send(
          new PutCommand({
            TableName: this.tableName(),
            Item: this.tagItem(userId, tag),
            ...tagCondition,
          }),
        );
        return;
      }
      await this.client().send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName(),
                Item: this.tagItem(userId, tag),
                ...tagCondition,
              },
            },
            {
              Delete: {
                TableName: this.tableName(),
                Key: { pk, sk: claimSk(expected.kind, expected.nameKey) },
                ConditionExpression: 'tagId = :id',
                ExpressionAttributeValues: { ':id': tag.id },
              },
            },
            {
              Put: {
                TableName: this.tableName(),
                Item: {
                  pk,
                  sk: claimSk(tag.kind, tag.nameKey),
                  tagId: tag.id,
                },
                ConditionExpression: 'attribute_not_exists(sk)',
              },
            },
          ],
        }),
      );
    } catch (err) {
      const c = cancellation(err);
      if (c !== undefined) {
        if (c.failed.includes(0) || c.failed.includes(1) || c.conflict) {
          await this.throwGoneOrChanged(userId, tag.id);
        }
        if (c.failed.includes(2))
          throw new TagNameTakenError('Tag already exists');
        throw err;
      }
      if (isConditionFailure(err) || isTransactionConflict(err)) {
        await this.throwGoneOrChanged(userId, tag.id);
      }
      throw err;
    }
  }

  async delete(userId: string, stored: StoredTag): Promise<void> {
    const pk = userPk(userId);
    try {
      await this.client().send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Delete: {
                TableName: this.tableName(),
                Key: { pk, sk: tagSk(stored.id) },
                ConditionExpression:
                  'attribute_exists(sk) AND updatedAt = :readUpdatedAt',
                ExpressionAttributeValues: {
                  ':readUpdatedAt': stored.updatedAt,
                },
              },
            },
            {
              Delete: {
                TableName: this.tableName(),
                Key: { pk, sk: claimSk(stored.kind, stored.nameKey) },
                ConditionExpression: 'tagId = :id',
                ExpressionAttributeValues: { ':id': stored.id },
              },
            },
          ],
        }),
      );
    } catch (err) {
      const c = cancellation(err);
      if (
        (c !== undefined && (c.failed.length > 0 || c.conflict)) ||
        isTransactionConflict(err)
      ) {
        await this.throwGoneOrChanged(userId, stored.id);
      }
      throw err;
    }
  }

  /** Reads once more to tell a deleted tag from a changed one. */
  private async throwGoneOrChanged(userId: string, id: string): Promise<never> {
    const now = await this.get(userId, id, { consistent: true });
    if (!now) throw new TagNotFoundError('Tag not found');
    throw new TagConflictError('Tag changed while saving');
  }
}
