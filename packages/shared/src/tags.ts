import { z } from 'zod';

export const TagKindSchema = z.enum(['setup', 'mistake']);
export type TagKind = z.infer<typeof TagKindSchema>;

/*
 * Control characters are checked after the trim and before whitespace is
 * collapsed, so a tab or newline inside a name is rejected rather than
 * quietly turned into a space.
 */
const MAX_KEY_BYTES = 200;

/** UTF-8 byte length (no TextEncoder in this package's TS libs). */
function utf8Length(s: string): number {
  let bytes = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

export const TagNameSchema = z
  .string()
  .trim()
  .refine((s) => !/\p{Cc}/u.test(s), 'Must not contain control characters')
  .transform((s) => s.replace(/\s+/gu, ' '))
  .pipe(
    z
      .string()
      .min(1, 'Required')
      .max(40, 'Use at most 40 characters')
      // NFKC can expand one character many times over; the key is part of a
      // DynamoDB sort key (1024 bytes max), so bound it.
      .refine(
        (s) => utf8Length(tagNameKey(s)) <= MAX_KEY_BYTES,
        'Name is too long',
      ),
  );

/**
 * The key two names of one kind clash on: NFKC, then whitespace collapsed
 * and trimmed (NFKC can itself produce spaces), then lower-case.
 */
export function tagNameKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim()
    .toLowerCase();
}

export const TagSchema = z.object({
  id: z.uuid(),
  kind: TagKindSchema,
  name: TagNameSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type Tag = z.infer<typeof TagSchema>;

export const ListTagsResponseSchema = z.object({
  items: z.array(TagSchema),
});
export type ListTagsResponse = z.infer<typeof ListTagsResponseSchema>;

export const CreateTagRequestSchema = z
  .object({ kind: TagKindSchema, name: TagNameSchema })
  .strict();
export type CreateTagRequest = z.output<typeof CreateTagRequestSchema>;

export const RenameTagRequestSchema = z
  .object({ name: TagNameSchema })
  .strict();
export type RenameTagRequest = z.output<typeof RenameTagRequestSchema>;

/**
 * The tags of `kind` whose id is in `ids`, in the order of `ids`. Unknown
 * ids and tags of the other kind are skipped.
 */
export function resolveTags(
  ids: readonly string[],
  tags: readonly Tag[],
  kind: TagKind,
): Tag[] {
  const byId = new Map(tags.map((t) => [t.id, t]));
  const out: Tag[] = [];
  for (const id of ids) {
    const tag = byId.get(id);
    if (tag !== undefined && tag.kind === kind) out.push(tag);
  }
  return out;
}
