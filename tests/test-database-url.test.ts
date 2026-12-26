import { describe, expect, it } from 'vitest';
import { validateTestDatabaseUrl } from '../packages/database/src/test-database-url.js';

describe('test database URL safety', () => {
  it('accepts an explicitly named local test database', () => {
    const url = 'postgresql://user:password@localhost:5432/twiggy_genie_test?schema=public';
    expect(validateTestDatabaseUrl(url)).toBe(url);
  });

  it.each([
    'postgresql://user:password@example.com:5432/twiggy_genie_test',
    'postgresql://user:password@localhost:5433/twiggy_genie_test',
    'postgresql://user:password@localhost:5432/twiggy_genie_test_copy',
    'postgresql://user@localhost:5432/twiggy_genie_test',
    'not-a-database-url',
  ])('rejects unsafe database targets without echoing credentials', (url) => {
    expect(() => validateTestDatabaseUrl(url)).toThrow(/TEST_DATABASE_URL/);
    expect(() => validateTestDatabaseUrl(url)).not.toThrow(/password/);
  });
});
