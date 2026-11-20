import { describe, it, expect } from 'vitest'
import { resolveContexts } from '../../../src/core/context-resolver.js'
import type { TranslationEntry } from '../../../src/types/entry.js'

const DEFAULT_SEP = ' > '

function entry(overrides: Partial<TranslationEntry> & { key: string; value: string; baseKey: string }): TranslationEntry {
  return { namespace: 'common', ...overrides }
}

describe('resolveContexts', () => {
  it('single level $context', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        title: 'Dashboard',
      },
    }
    const entries = [entry({ key: 'dashboard.title', baseKey: 'dashboard.title', value: 'Dashboard' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Admin dashboard')
  })

  it('two-level $context chain with separator', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        users: {
          $context: 'User management',
          list: 'User List',
        },
      },
    }
    const entries = [entry({ key: 'dashboard.users.list', baseKey: 'dashboard.users.list', value: 'User List' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Admin dashboard > User management')
  })

  it('three-level deep nesting', () => {
    const parsed = {
      app: {
        $context: 'Application',
        settings: {
          $context: 'Settings page',
          profile: {
            $context: 'Profile section',
            name: 'Name',
          },
        },
      },
    }
    const entries = [entry({ key: 'app.settings.profile.name', baseKey: 'app.settings.profile.name', value: 'Name' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Application > Settings page > Profile section')
  })

  it('$contextOverride resets chain', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        users: {
          $context: 'User management',
          form: {
            $contextOverride: 'User edit form',
            name: 'Full Name',
          },
        },
      },
    }
    const entries = [entry({ key: 'dashboard.users.form.name', baseKey: 'dashboard.users.form.name', value: 'Full Name' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('User edit form')
  })

  it('$contextOverride followed by $context appends to override', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        users: {
          $contextOverride: 'Users',
          form: {
            $context: 'Edit form',
            name: 'Full Name',
          },
        },
      },
    }
    const entries = [entry({ key: 'dashboard.users.form.name', baseKey: 'dashboard.users.form.name', value: 'Full Name' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Users > Edit form')
  })

  it('mixed $context and $contextOverride in same tree', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        title: 'Dashboard',
        users: {
          $contextOverride: 'User edit form',
          name: 'Full Name',
        },
      },
    }
    const entries = [
      entry({ key: 'dashboard.title', baseKey: 'dashboard.title', value: 'Dashboard' }),
      entry({ key: 'dashboard.users.name', baseKey: 'dashboard.users.name', value: 'Full Name' }),
    ]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Admin dashboard')
    expect(result[1]?.context).toBe('User edit form')
  })

  it('flat mode: "key.$context" applies to "key.*"', () => {
    const parsed: Record<string, unknown> = {
      'nav.home': 'Home',
      'nav.home.$context': 'Main navigation',
      'nav.about': 'About Us',
    }
    const entries = [
      entry({ key: 'nav.home', baseKey: 'nav.home', value: 'Home' }),
      entry({ key: 'nav.about', baseKey: 'nav.about', value: 'About Us' }),
    ]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Main navigation')
    expect(result[1]?.context).toBeUndefined()
  })

  it('$example NOT inherited (only on declaring key)', () => {
    const parsed = {
      dashboard: {
        $context: 'Admin dashboard',
        form: {
          name: {
            $value: 'Full Name',
            $example: 'John Doe',
          },
          email: 'Email',
        },
      },
    }
    const entries = [
      entry({ key: 'dashboard.form.name', baseKey: 'dashboard.form.name', value: 'Full Name' }),
      entry({ key: 'dashboard.form.email', baseKey: 'dashboard.form.email', value: 'Email' }),
    ]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.example).toBe('John Doe')
    expect(result[0]?.context).toBe('Admin dashboard')
    expect(result[1]?.example).toBeUndefined()
    expect(result[1]?.context).toBe('Admin dashboard')
  })

  it('$example on parent inherited by plural/gender entries', () => {
    const parsed = {
      items: {
        $context: 'Shopping cart',
        count: {
          $example: '3 items in cart',
          $one: '{{count}} item',
          $other: '{{count}} items',
        },
      },
    }
    const entries = [
      entry({ key: 'items.count', baseKey: 'items.count', value: '{{count}} items', pluralForm: 'other' }),
    ]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Shopping cart')
    expect(result[0]?.example).toBe('3 items in cart')
  })

  it('custom separator string', () => {
    const parsed = {
      app: {
        $context: 'App',
        settings: {
          $context: 'Settings',
          name: 'Name',
        },
      },
    }
    const entries = [entry({ key: 'app.settings.name', baseKey: 'app.settings.name', value: 'Name' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: ' / ' })
    expect(result[0]?.context).toBe('App / Settings')
  })

  it('no context → undefined', () => {
    const parsed = {
      simple: {
        title: 'Hello',
      },
    }
    const entries = [entry({ key: 'simple.title', baseKey: 'simple.title', value: 'Hello' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBeUndefined()
  })

  it('YAML multiline $context preserved', () => {
    const multilineContext = 'This is a multiline\ncontext description'
    const parsed = {
      section: {
        $context: multilineContext,
        title: 'Section Title',
      },
    }
    const entries = [entry({ key: 'section.title', baseKey: 'section.title', value: 'Section Title' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe(multilineContext)
    expect(result[0]?.context).toContain('\n')
  })

  it('YAML trailing newline stripped from $context', () => {
    // YAML | blocks produce trailing \n — must be trimmed
    const parsed = {
      section: {
        $context: "Multi-line context\nwith details\n",
        child: {
          $context: "Child context\n",
          title: 'Title',
        },
      },
    }
    const entries = [entry({ key: 'section.child.title', baseKey: 'section.child.title', value: 'Title' })]

    const result = resolveContexts(entries, parsed, { contextSeparator: DEFAULT_SEP })
    expect(result[0]?.context).toBe('Multi-line context\nwith details > Child context')
    expect(result[0]?.context).not.toMatch(/\n$/)
  })
})
