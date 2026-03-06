import type { TranslationEntry } from '../../src/types/entry.js'

export const flatEntries: TranslationEntry[] = [
  { key: 'nav.home', namespace: 'common', value: 'Home', baseKey: 'nav.home' },
  { key: 'nav.about', namespace: 'common', value: 'About', baseKey: 'nav.about' },
  { key: 'nav.settings', namespace: 'common', value: 'Settings', baseKey: 'nav.settings' },
  { key: 'dashboard.title', namespace: 'common', value: 'Dashboard', baseKey: 'dashboard.title' },
  { key: 'dashboard.welcome', namespace: 'common', value: 'Welcome back', baseKey: 'dashboard.welcome' },
]

export const nestedEntries: TranslationEntry[] = [
  { key: 'nav.home', namespace: 'common', value: 'Home', baseKey: 'nav.home' },
  { key: 'nav.about', namespace: 'common', value: 'About', baseKey: 'nav.about' },
  { key: 'nav.settings', namespace: 'common', value: 'Settings', baseKey: 'nav.settings' },
  { key: 'dashboard.title', namespace: 'common', value: 'Dashboard', baseKey: 'dashboard.title' },
  { key: 'dashboard.welcome', namespace: 'common', value: 'Welcome back', baseKey: 'dashboard.welcome' },
]

export const metadataEntries: TranslationEntry[] = [
  {
    key: 'dashboard.title',
    namespace: 'common',
    value: 'Dashboard',
    context: 'Admin dashboard',
    baseKey: 'dashboard.title',
  },
  {
    key: 'dashboard.users.form.name',
    namespace: 'common',
    value: 'Full Name',
    context: 'User edit form > Name input field',
    example: 'John Doe',
    baseKey: 'dashboard.users.form.name',
  },
  {
    key: 'dashboard.users.form.email',
    namespace: 'common',
    value: 'Email Address',
    context: 'User edit form',
    example: 'user@example.com',
    baseKey: 'dashboard.users.form.email',
  },
  {
    key: 'dashboard.users.count',
    namespace: 'common',
    value: 'No users',
    context: 'Admin dashboard > User management',
    pluralForm: 'zero',
    baseKey: 'dashboard.users.count',
  },
  {
    key: 'dashboard.users.count',
    namespace: 'common',
    value: '{{count}} user',
    context: 'Admin dashboard > User management',
    pluralForm: 'one',
    baseKey: 'dashboard.users.count',
  },
  {
    key: 'dashboard.users.count',
    namespace: 'common',
    value: '{{count}} users',
    context: 'Admin dashboard > User management',
    pluralForm: 'other',
    baseKey: 'dashboard.users.count',
  },
  {
    key: 'friend',
    namespace: 'common',
    value: 'boyfriend',
    contextVariant: 'male',
    baseKey: 'friend',
  },
  {
    key: 'friend',
    namespace: 'common',
    value: 'girlfriend',
    contextVariant: 'female',
    baseKey: 'friend',
  },
  {
    key: 'friend',
    namespace: 'common',
    value: 'friend',
    baseKey: 'friend',
  },
]
