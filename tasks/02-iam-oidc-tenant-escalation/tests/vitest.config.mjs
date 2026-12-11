import { defineConfig } from 'vitest/config';

export default defineConfig({
  server: {
    fs: {
      allow: ['/workspace', '/tmp/hidden_verifier']
    }
  },
  test: {
    include: ['adversarial.spec.ts'],
    environment: 'node',
    testTimeout: 60000,
    hookTimeout: 30000,
    reporters: ['verbose']
  }
});
