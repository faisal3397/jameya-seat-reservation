/**
 * Tests run against a real PostgreSQL. If DATABASE_URL is not set, the global
 * setup starts a throwaway embedded PostgreSQL and exports DATABASE_URL for the
 * test files. Tests run in band because they share one database and reset it
 * between tests.
 */
module.exports = {
  rootDir: '.',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.spec.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }],
  },
  moduleFileExtensions: ['ts', 'js', 'json'],
  globalSetup: '<rootDir>/test/setup/global-setup.mjs',
  globalTeardown: '<rootDir>/test/setup/global-teardown.mjs',
  testTimeout: 120000,
};
