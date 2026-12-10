import { describe, expect, it } from 'vitest';
import { nextUpdatedAt } from './updated-at.js';

describe('nextUpdatedAt', () => {
  it('uses now when it is later than the stored value', () => {
    expect(
      nextUpdatedAt(
        new Date('2026-12-10T12:00:05.000Z'),
        '2026-12-10T12:00:00.000Z',
      ),
    ).toBe('2026-12-10T12:00:05.000Z');
  });

  it('is 1 ms after the stored value when now is not later', () => {
    const stored = '2026-12-10T12:00:00.000Z';
    expect(nextUpdatedAt(new Date(stored), stored)).toBe(
      '2026-12-10T12:00:00.001Z',
    );
    expect(nextUpdatedAt(new Date('2026-12-10T11:00:00.000Z'), stored)).toBe(
      '2026-12-10T12:00:00.001Z',
    );
  });
});
