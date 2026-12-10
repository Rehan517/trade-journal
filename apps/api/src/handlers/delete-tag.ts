import type {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { z } from 'zod';
import { getUserId } from '../lib/auth.js';
import {
  conflict,
  internalError,
  noContent,
  notFound,
  unauthorized,
} from '../lib/http.js';
import { defaultTagStore, type TagHandlerDeps } from '../lib/tag-deps.js';
import { TagConflictError, TagNotFoundError } from '../lib/tag-store.js';

export const makeHandler =
  ({ store }: TagHandlerDeps) =>
  async (
    event: APIGatewayProxyEventV2WithJWTAuthorizer,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const userId = getUserId(event);
    if (userId === undefined) return unauthorized();

    const id = z.uuid().safeParse(event.pathParameters?.id);
    if (!id.success) return notFound('Tag not found');

    try {
      const stored = await store.get(userId, id.data.toLowerCase(), {
        consistent: true,
      });
      if (!stored) return notFound('Tag not found');
      await store.delete(userId, stored);
      return noContent();
    } catch (err) {
      if (err instanceof TagNotFoundError) return notFound('Tag not found');
      if (err instanceof TagConflictError) {
        return conflict('Tag changed while saving');
      }
      console.error('delete-tag failed', err);
      return internalError();
    }
  };

export const handler = makeHandler({ store: defaultTagStore });
