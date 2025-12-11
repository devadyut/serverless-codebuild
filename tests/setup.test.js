import { describe, it, expect } from 'vitest';
import fc from 'fast-check';

describe('Project Setup Verification', () => {
  it('should have working test framework', () => {
    expect(true).toBe(true);
  });

  it('should have working fast-check property testing', () => {
    fc.assert(
      fc.property(fc.integer(), (n) => {
        return n === n; // Identity property
      })
    );
  });

  it('should support ESM imports', async () => {
    // Test that we can use dynamic imports (ESM feature)
    const result = await Promise.resolve('ESM working');
    expect(result).toBe('ESM working');
  });
});