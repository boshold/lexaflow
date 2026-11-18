import { pluralRulesFor } from '@bosdev/lexaflow-library/plural-rules'

export default defineI18nConfig(() => ({
  legacy: false,
  locale: 'de',
  flatJson: true,
  fallbackLocale: {
    en: ['pl', 'de'],
    default: ['pl', 'en', 'de'],
  },
  pluralRules: pluralRulesFor(['de', 'en', 'pl', 'en-GB'], undefined, { mode: 'cldr', decimals: 'cldr' }),
  missingWarn: false,
  fallbackWarn: false,
}))
