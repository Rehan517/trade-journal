import {
  CreateTagRequestSchema,
  tagNameKey,
  type Tag,
} from '@trade-journal/shared';
import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { randomUUID } from 'node:crypto';
import { getUserId } from '../lib/auth.js';
import {
  badRequest,
  conflict,
  internalError,
  json,
  unauthorized,
  validationError,
} from '../lib/http.js';
import { defaultTagStore, type TagHandlerDeps } from '../lib/tag-deps.js';
import { TagConflictError, TagNameTakenError } from '../lib/tag-store.js';

export const makeHandler =
  ({ store, now = () => new Date(), newId = randomUUID }: TagHandlerDeps) =>
  async (
    event: APIGatewayProxyEventV2WithJWTAuthorizer,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const userId = getUserId(event);
    if (userId === undefined) return unauthorized();

    let raw: unknown;
    try {
      const text = event.isBase64Encoded
        ? Buffer.from(event.body ?? '', 'base64').toString('utf8')
        : (event.body ?? '');
      raw = JSON.parse(text);
    } catch {
      return badRequest('Body must be valid JSON');
    }

    const parsed = CreateTagRequestSchema.safeParse(raw);
    if (!parsed.success) return validationError('Invalid tag', parsed.error);

    try {
      const stamp = now().toISOString();
      const tag: Tag = {
        id: newId(),
        kind: parsed.data.kind,
        name: parsed.data.name,
        createdAt: stamp,
        updatedAt: stamp,
      };
      await store.create(userId, {
        ...tag,
        nameKey: tagNameKey(tag.name),
      });
      return json(201, tag);
    } catch (err) {
      if (err instanceof TagNameTakenError) {
        return conflict('Tag already exists');
      }
      if (err instanceof TagConflictError) {
        return conflict('Tag changed while saving');
      }
      console.error('create-tag failed', err);
      return internalError();
    }
  };

export const handler = makeHandler({ store: defaultTagStore });
