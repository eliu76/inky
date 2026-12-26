import { defineConfig } from 'vitest/config';

// A proxy on loopback would carry requests past the network block. Test workers must be born
// without one, because Node sets up its proxy before any setup file runs.
for (const name of Object.keys(process.env)) {
  if (/(^|_)(https?|all)_proxy$/i.test(name) || name === 'NODE_USE_ENV_PROXY') {
    delete process.env[name];
  }
}

export default defineConfig({
  // Tests must never pick up real keys from a local .env file.
  envDir: false,
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['./tests/setup/no-network.ts'],
  },
});
