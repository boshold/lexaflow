import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/unit/command-options.test.ts', 'tests/unit/grouped-commands.test.ts'],
  },
})
