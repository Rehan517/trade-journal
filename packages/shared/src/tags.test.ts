import { describe, expect, it } from 'vitest';
import {
  CreateTagRequestSchema,
  RenameTagRequestSchema,
  TagNameSchema,
  resolveTags,
  tagNameKey,
  type Tag,
} from './tags.js';

describe('TagNameSchema', () => {
  it('trims and collapses whitespace', () => {
    expect(TagNameSchema.parse('  Moved   stop ')).toBe('Moved stop');
  });
  it('rejects empty, blank, too long and control characters', () => {
    expect(TagNameSchema.safeParse('').success).toBe(false);
    expect(TagNameSchema.safeParse('   ').success).toBe(false);
    expect(TagNameSchema.safeParse('a'.repeat(41)).success).toBe(false);
    expect(TagNameSchema.safeParse('a\tb').success).toBe(false);
    expect(TagNameSchema.safeParse('a\nb').success).toBe(false);
  });
  it('accepts exactly 40 characters', () => {
    expect(TagNameSchema.safeParse('a'.repeat(40)).success).toBe(true);
  });
});

describe('TagNameSchema key size', () => {
  it('rejects a name whose NFKC key is too long', () => {
    const r = TagNameSchema.safeParse('\uFDFA'.repeat(40));
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message)).toContain('Name is too long');
  });

  it('accepts 40 UTF-16 units of 4-byte emoji', () => {
    expect(TagNameSchema.safeParse('😀'.repeat(20)).success).toBe(true);
  });
});

describe('tagNameKey', () => {
  it('leaves no double space when NFKC produces one', () => {
    expect(tagNameKey('a ¨')).not.toMatch(/\s{2}/u);
  });

  it('ignores case and full-width forms', () => {
    const k = tagNameKey('FOMO');
    expect(tagNameKey('fomo')).toBe(k);
    expect(tagNameKey('Fomo')).toBe(k);
    expect(tagNameKey('ＦＯＭＯ')).toBe(k);
  });
  it('keeps punctuation significant', () => {
    expect(tagNameKey('Moved-stop')).not.toBe(tagNameKey('Moved stop'));
  });
});

describe('request schemas', () => {
  it('are strict', () => {
    expect(
      CreateTagRequestSchema.safeParse({ kind: 'setup', name: 'x', id: 'y' })
        .success,
    ).toBe(false);
    expect(
      RenameTagRequestSchema.safeParse({ name: 'x', kind: 'setup' }).success,
    ).toBe(false);
    expect(
      CreateTagRequestSchema.safeParse({ kind: 'other', name: 'x' }).success,
    ).toBe(false);
  });
});

describe('resolveTags', () => {
  const tag = (n: number, kind: Tag['kind']): Tag => ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    kind,
    name: `t${n}`,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  });
  const tags = [tag(1, 'setup'), tag(2, 'setup'), tag(3, 'mistake')];
  it('keeps the trade order, skips unknown ids and the other kind', () => {
    const ids = [
      tags[1]!.id,
      '00000000-0000-4000-8000-000000000009',
      tags[2]!.id,
      tags[0]!.id,
    ];
    expect(resolveTags(ids, tags, 'setup').map((t) => t.name)).toEqual([
      't2',
      't1',
    ]);
  });
});
