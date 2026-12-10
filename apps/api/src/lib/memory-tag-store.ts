import {
  byKindNameKeyId,
  claimSk,
  TagConflictError,
  TagNameTakenError,
  TagNotFoundError,
  toTag,
  type StoredTag,
  type TagStore,
} from './tag-store.js';
import type { Tag } from '@trade-journal/shared';

type UserData = {
  tags: Map<string, StoredTag>;
  /** claim sk -> tag id */
  claims: Map<string, string>;
};

/** In-memory `TagStore` that enforces the same conditions as DynamoDB's. */
export class MemoryTagStore implements TagStore {
  private readonly byUser = new Map<string, UserData>();

  private data(userId: string): UserData {
    let d = this.byUser.get(userId);
    if (!d) {
      d = { tags: new Map(), claims: new Map() };
      this.byUser.set(userId, d);
    }
    return d;
  }

  list(userId: string): Promise<Tag[]> {
    const tags = [...this.data(userId).tags.values()].sort(byKindNameKeyId);
    return Promise.resolve(structuredClone(tags.map(toTag)));
  }

  get(userId: string, id: string): Promise<StoredTag | undefined> {
    return Promise.resolve(structuredClone(this.data(userId).tags.get(id)));
  }

  create(userId: string, tag: StoredTag): Promise<void> {
    const d = this.data(userId);
    const claim = claimSk(tag.kind, tag.nameKey);
    if (d.tags.has(tag.id)) {
      return Promise.reject(new Error('Tag id already exists'));
    }
    if (d.claims.has(claim)) {
      return Promise.reject(new TagNameTakenError('Tag already exists'));
    }
    d.tags.set(tag.id, structuredClone(tag));
    d.claims.set(claim, tag.id);
    return Promise.resolve();
  }

  rename(userId: string, tag: StoredTag, expected: StoredTag): Promise<void> {
    const d = this.data(userId);
    const current = d.tags.get(tag.id);
    if (!current) return Promise.reject(new TagNotFoundError('Tag not found'));
    if (current.updatedAt !== expected.updatedAt) {
      return Promise.reject(new TagConflictError('Tag changed while saving'));
    }
    const oldClaim = claimSk(expected.kind, expected.nameKey);
    const newClaim = claimSk(tag.kind, tag.nameKey);
    if (newClaim !== oldClaim) {
      if (d.claims.get(oldClaim) !== tag.id) {
        return Promise.reject(new TagConflictError('Tag changed while saving'));
      }
      if (d.claims.has(newClaim)) {
        return Promise.reject(new TagNameTakenError('Tag already exists'));
      }
      d.claims.delete(oldClaim);
      d.claims.set(newClaim, tag.id);
    }
    d.tags.set(tag.id, structuredClone(tag));
    return Promise.resolve();
  }

  delete(userId: string, stored: StoredTag): Promise<void> {
    const d = this.data(userId);
    const current = d.tags.get(stored.id);
    if (!current) return Promise.reject(new TagNotFoundError('Tag not found'));
    if (current.updatedAt !== stored.updatedAt) {
      return Promise.reject(new TagConflictError('Tag changed while saving'));
    }
    const claim = claimSk(stored.kind, stored.nameKey);
    if (d.claims.get(claim) !== stored.id) {
      return Promise.reject(new TagConflictError('Tag changed while saving'));
    }
    d.tags.delete(stored.id);
    d.claims.delete(claim);
    return Promise.resolve();
  }
}
