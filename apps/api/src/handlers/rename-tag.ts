import { RenameTagRequestSchema, tagNameKey } from '@trade-journal/shared';
import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { z } from 'zod';
import { getUserId } from '../lib/auth.js';
import {
  badRequest,
  conflict,
  internalError,
  json,
  notFound,
  unauthorized,
  validationError,
} from '../lib/http.js';
import { defaultTagStore, type TagHandlerDeps } from '../lib/tag-deps.js';
import {
  TagConflictError,
  TagNameTakenError,
  TagNotFoundError,
  toTag,
} from '../lib/tag-store.js';
import { nextUpdatedAt } from '../lib/updated-at.js';

export const makeHandler =
  ({ store, now = () => new Date() }: TagHandlerDeps) =>
  async (
    event: APIGatewayProxyEventV2WithJWTAuthorizer,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const userId = getUserId(event);
    if (userId === undefined) return unauthorized();

    // Checked before the body: a bad id is 404 even with a bad body.
    const id = z.uuid().safeParse(event.pathParameters?.id);
    if (!id.success) return notFound('Tag not found');

    let raw: unknown;
    try {
      const text = event.isBase64Encoded
        ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
        : (event.body ?? '');
      raw = JSON.parse(text);
    } catch {
      return badRequest('Body must be valid JSON');
    }

    const parsed = RenameTagRequestSchema.safeParse(raw);
    if (!parsed.success) return validationError('Invalid tag', parsed.error);

    try {
      // Ids are stored lowercase; z.uuid() also accepts uppercase.
      const stored = await store.get(userId, id.data.toLowerCase(), {
        consistent: true,
      });
      if (!stored) return notFound('Tag not found');

      const { name } = parsed.data;
      if (name === stored.name) return json(200, toTag(stored));

      const renamed = {
        ...stored,
        name,
        nameKey: tagNameKey(name),
        updatedAt: nextUpdatedAt(now(), stored.updatedAt),
      };
      await store.rename(userId, renamed, stored);
      return json(200, toTag(renamed));
    } catch (err) {
      if (err instanceof TagNotFoundError) return notFound('Tag not found');
      if (err instanceof TagNameTakenError) {
        return conflict('Tag already exists');
      }
      if (err instanceof TagConflictError) {
        return conflict('Tag changed while saving');
      }
      console.error('rename-tag failed', err);
      return internalError();
    }
  };

export const handler = makeHandler({ store: defaultTagStore });
