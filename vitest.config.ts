import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // These drive a POSIX shell, bubblewrap or a WSL host. On Windows the bash tool
    // refuses to run (see src/tools/bash/windows.test.ts) and hooks have no shell yet.
    exclude: [
      ...configDefaults.exclude,
      ...(process.platform === 'win32'
        ? [
            'src/tools/bash/bash.test.ts',
            'src/tools/bash/egress.test.ts',
            'src/tools/bash/interop.test.ts',
            'src/tools/bash/wsl.test.ts',
            'src/hooks/index.test.ts',
          ]
        : []),
    ],
    testTimeout: 20_000,
  },
})
