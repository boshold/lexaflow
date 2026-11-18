import { compileVueMessage } from './vue-syntax.js'
import { readGroupedValue, type RuntimeValue } from '../emitters/grouped.js'
import type { LexaflowConfig } from '../types/config.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import { pipePluralFormsFor } from './plurals.js'
import { splitPipePluralForms } from './tokenizer.js'

/** One-form, non-raw CLDR pipe group without count variable: an existing target value can make it a count message. */
export function isCountHintCandidate(group: RuntimeGroup): boolean {
  return !group.countMessage && group.render.format !== 'i18next' && group.render.pipePlurals === 'cldr' && group.render.sourceForms === 1
    && group.sourceMembers.every(member => member.entry.pluralForm === undefined && member.entry.isRaw !== true)
}

/**
 * Ids of one-form CLDR pipe groups that an existing target value marks as count messages:
 * at least two forms, exactly the plural forms of that target locale, and valid message syntax.
 */
export function countMessageHints(
  groups: readonly RuntimeGroup[],
  documentOf: (group: RuntimeGroup) => RuntimeValue | undefined,
  config: Pick<LexaflowConfig, 'output'>,
): Set<string> {
  const hints = new Set<string>()
  for (const group of groups) {
    if (hints.has(group.id) || !isCountHintCandidate(group)) continue
    const document = documentOf(group)
    if (document === undefined) continue
    let value: unknown
    try {
      const observation = readGroupedValue(document, group.runtimeKey)
      if (observation.blockedAt !== undefined) continue
      value = observation.value
    } catch { continue }
    if (typeof value !== 'string') continue
    const forms = splitPipePluralForms(value).length
    if (forms < 2) continue
    let expected: number
    try {
      expected = pipePluralFormsFor(group.locale, { overrides: config.output.pluralForms, decimals: group.render.pluralDecimals }).length
    } catch { continue }
    if (forms === expected && compileVueMessage(value).ok) hints.add(group.id)
  }
  return hints
}
