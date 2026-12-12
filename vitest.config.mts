import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC (not esbuild) so `emitDecoratorMetadata` works: Nest resolves constructor injection from it.
export default defineConfig({
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
        target: 'es2022',
      },
    }),
  ],
  test: { include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'], testTimeout: 20000, hookTimeout: 30000 },
});
