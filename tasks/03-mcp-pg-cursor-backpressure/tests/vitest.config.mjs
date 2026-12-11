import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['adversarial.spec.ts'],
    testTimeout: 30000,
    hookTimeout: 45000,
    pool: 'forks',
    reporters: ['verbose'],
  },
});
