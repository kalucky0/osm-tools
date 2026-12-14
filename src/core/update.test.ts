import { describe, expect, test } from 'bun:test';
import { isNewer } from './update';

describe('isNewer', () => {
  test('compares each part as a number', () => {
    expect(isNewer('0.10.0', '0.9.0')).toBe(true);
    expect(isNewer('0.9.0', '0.10.0')).toBe(false);
    expect(isNewer('1.0.0', '0.99.99')).toBe(true);
  });

  test('treats equal versions as not newer', () => {
    expect(isNewer('0.1.0', '0.1.0')).toBe(false);
    expect(isNewer('0.1', '0.1.0')).toBe(false);
  });

  test('treats missing parts as zero', () => {
    expect(isNewer('0.1.1', '0.1')).toBe(true);
  });
});
