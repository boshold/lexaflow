import { pipePluralForms, pluralRulesFor } from '@bosdev/lexaflow-library/plural-rules'

export const counts = [0, 1, 2, 5, 22, 0.5, 1.5]
const rules = pluralRulesFor(['en', 'pl'], undefined, { mode: 'cldr', decimals: 'cldr' })
const sourceRules = pluralRulesFor(['en'], undefined, { mode: 'source', decimals: 'last' })
export const pluralResults = {
  counts,
  forms: { en: pipePluralForms('en', 'cldr'), pl: pipePluralForms('pl', 'cldr') },
  indices: {
    en: counts.map(count => rules.en(count, 2)),
    pl: counts.map(count => rules.pl(count, 4)),
    source: counts.map(count => sourceRules.en(count, 3)),
  },
}
export default pluralResults
