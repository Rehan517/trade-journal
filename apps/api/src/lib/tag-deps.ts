import { DynamoTagStore, type TagStore } from './tag-store.js';

export type TagHandlerDeps = {
  store: TagStore;
  now?: () => Date;
  newId?: () => string;
};

/** The real store. Doesn't touch AWS until the first request. */
export const defaultTagStore: TagStore = new DynamoTagStore();
