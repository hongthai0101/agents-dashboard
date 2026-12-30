import { describe, expect, it } from 'vitest';
import { snapshotKey } from './snapshot';

describe('snapshotKey', () => {
  it('makes one flat object name per repository', () => {
    expect(snapshotKey('acme/shop')).toBe('acme__shop.json.gz');
  });
});
