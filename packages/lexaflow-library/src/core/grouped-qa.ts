import { parseGroupedDocument, readGroupedValue } from '../emitters/grouped.js'
import { resolveGroupReviewPolicy } from '../api/group-engine.js'
import { acceptedGroupChecks, reviewPolicyHash } from '../lock/review-policy.js'
import type { TranslationEntry } from '../types/entry.js'
import type { GroupConfig, GroupEngineServices, GroupQaResult } from '../types/group-engine.js'
import type { ObservedRuntimeGroup } from '../types/runtime-group.js'
import { matchKeys } from '../utils/glob.js'
import { escapeVueI18nLiteral } from '../emitters/utils.js'
import { GitRefReader } from './git.js'
import { inspectGrouped, inspectionPlan, type GroupedInspectionContext } from './grouped-status.js'
import { checkLocale, type QaValueContext } from './qa.js'
import { localeLanguage } from './echo.js'
import { UsageError } from './errors.js'
import { splitPipePluralForms } from './tokenizer.js'
import { groupInputHash } from './runtime-groups.js'
import type { InspectionSnapshot } from './inspection-snapshot.js'
import type { QaOptions } from '../types/qa.js'

function qaEntry(group: ObservedRuntimeGroup): TranslationEntry {
  const first = group.sourceMembers[0]?.entry
  if (!first) throw new Error('Runtime group has no source')
  const { pluralForm: _sourcePluralForm, isRaw: _raw, ...entry } = first
  const pluralForm = group.members[0]?.entry.pluralForm
  return { ...entry, ...(group.members.every(member => member.entry.isRaw === true) ? { isRaw: true } : {}), ...(group.render.format === 'i18next' && pluralForm !== undefined ? { pluralForm } : {}),
    value: group.sourceMembers.map(member => member.entry.value).join(' | ') }
}
export function createGroupedQaService(context: GroupedInspectionContext): GroupEngineServices['qa'] {
  return async (options = {}) => {
    const { config, cwd, snapshot } = await inspectGrouped(context, 'require-current-lock')
    return qaGroupedSnapshot(config, cwd, snapshot, options)
  }
}

export function qaGroupedSnapshot(config: GroupConfig, cwd: string, snapshot: InspectionSnapshot, options: QaOptions = {}): GroupQaResult {
  const unknown = options.locales?.filter(locale => !config.targetLocales.includes(locale)) ?? []
  if (unknown.length > 0) throw new UsageError(`qa: not a target locale: ${unknown.join(', ')}`)
  if (!('value' in snapshot.lock)) throw snapshot.lock.error
  const lock = snapshot.lock.value
  const plan = inspectionPlan(snapshot, config.handWrittenLocales)
  const result: GroupQaResult = { findings: [], checked: {}, missing: {}, errors: 0, warnings: 0, infos: 0, reviewed: 0,
    diagnostics: [...snapshot.diagnostics.filter(diagnostic => diagnostic.locale === config.sourceLocale), ...plan.diagnostics] }
  const groups = snapshot.outputs.flatMap(output => output.groups)
  const byLocale = new Map<string, ObservedRuntimeGroup[]>()
  const valuesById = new Map<string, Map<string, string>>()
  const groupsByPair = new Map(groups.map(group => [JSON.stringify([group.locale, group.id]), group]))
  for (const group of groups) {
    const localeGroups = byLocale.get(group.locale) ?? []
    localeGroups.push(group)
    byLocale.set(group.locale, localeGroups)
    if (group.observedValue === undefined) continue
    const values = valuesById.get(group.id) ?? new Map<string, string>()
    values.set(group.locale, group.observedValue)
    valuesById.set(group.id, values)
  }
  for (const locale of config.targetLocales) {
    if (options.locales && !options.locales.includes(locale)) continue
    const current = byLocale.get(locale) ?? []
    const entries = current.map(qaEntry)
    const identities = new Map(entries.map((entry, index) => [entry, current[index]?.id ?? '']))
    const definitions = new Map(current.map(group => [group.id, group]))
    const outputs = new Map(current.flatMap(group => group.observedValue === undefined ? [] : [[group.id, group.observedValue] as const]))
    const keys = options.keys === undefined ? undefined : new Set(matchKeys(entries.map(entry => entry.key), options.keys))
    const ids = keys === undefined ? undefined : new Set(entries.filter(entry => keys.has(entry.key)).map(entry => identities.get(entry) ?? ''))
    const categories = (id: string, source: boolean) => {
      const group = definitions.get(id)
      if (!group || group.render.format === 'i18next') return undefined
      return source ? group.sourceMembers.flatMap(member => member.entry.pluralForm ? [member.entry.pluralForm] : []) : group.requiredForms
    }
    const ctx: QaValueContext = {
      sourceLocale: config.sourceLocale, targetLocale: locale, sourceInterpolation: config.interpolation,
      output: { ...(config.outputFormat === 'i18next' ? { prefix: '{{', suffix: '}}' } : { prefix: '{', suffix: '}' }),
        pipePlurals: config.outputFormat !== 'i18next', protectVueI18nSyntax: config.outputFormat !== 'i18next', escapeLiteral: escapeVueI18nLiteral },
      pipePlurals: config.output.pipePlurals ?? 'source', pluralForms: config.output.pluralForms,
      pluralDecimals: config.output.pluralDecimals, countVariables: config.output.countVariables,
      glossary: config.ai?.glossary ?? {}, qa: config.qa ?? {}, entryIdentity: entry => identities.get(entry) ?? '',
      countMessages: new Set(current.filter(group => group.countMessage).map(group => group.id)),
      pipeExpectation: (id) => {
        const group = definitions.get(id)
        return group === undefined || group.render.format === 'i18next' ? undefined
          : { forms: group.render.targetForms, categories: group.requiredForms }
      },
      authoredBlankIds: new Set(current.filter(group => group.valid && group.observedValue?.trim() === '' && group.observedValue === group.sourceMembers[0]?.entry.value
        && group.render.sourceForms === 1 && group.render.targetForms === 1 && group.sourceMembers.length === 1
        && group.sourceMembers[0]?.entry.pluralForm === undefined).map(group => group.id)),
      sourceCategories: id => categories(id, true), targetCategories: id => categories(id, false),
      maxLengthValues: (id, target) => {
        const group = definitions.get(id)
        if (!group) return []
        const parts = group.render.format === 'i18next' ? [target] : splitPipePluralForms(target)
        const values = parts.length > 1 ? parts.map(part => part.trim()) : parts
        const collapsed = group.countMessage && values.length === 1 && group.render.targetForms > 1
        return Array.from({ length: collapsed ? group.render.targetForms : values.length }).flatMap((_, index) => {
          const maxLength = (group.members[index] ?? group.members[0])?.entry.maxLength
          const value = values[collapsed ? 0 : index]
          return maxLength === undefined || value === undefined ? [] : [{ value, maxLength }]
        })
      },
      otherTargets: id => [...(valuesById.get(id) ?? [])].flatMap(([otherLocale, value]) => otherLocale === locale || localeLanguage(otherLocale) === localeLanguage(config.sourceLocale) ? [] : [value]),
    }
    const checked = checkLocale(entries, outputs, ctx, ids)
    result.checked[locale] = current.filter(group => (!ids || ids.has(group.id)) && group.present).length
    result.missing[locale] = current.filter(group => (!ids || ids.has(group.id)) && !group.present).length
    const policyHash = reviewPolicyHash(resolveGroupReviewPolicy(config, locale))
    for (const finding of checked.findings) {
      const group = definitions.get(finding.id)
      const accepted = group?.observedHash === undefined ? undefined : acceptedGroupChecks(lock.groups[group.id]?.targets[locale], {
        valueHash: group.observedHash, inputHash: groupInputHash(group), policyHash, structurallyValid: group.valid })
      if (finding.severity !== 'error' && accepted?.has(finding.check)) { finding.reviewed = true; result.reviewed++ }
      else if (finding.severity === 'error') result.errors++
      else if (finding.severity === 'warning') result.warnings++
      else result.infos++
      result.findings.push(finding)
    }
  }
  for (const diagnostic of result.diagnostics) {
    if (diagnostic.severity === 'error') result.errors++
    else if (diagnostic.severity === 'warning') result.warnings++
    else result.infos++
  }
  if (options.since !== undefined) {
    const reader = GitRefReader.open(cwd, options.since, 'qa')
    const previous = new Map(snapshot.outputs.map(output => {
      const content = reader.read(output.file)
      return [output.file, content === undefined ? undefined : parseGroupedDocument(content)] as const
    }))
    result.since = options.since
    result.newFindings = result.findings.filter(finding => {
      const group = groupsByPair.get(JSON.stringify([finding.locale, finding.id]))
      if (!group) return true
      const document = previous.get(group.outputPath)
      return document === undefined || readGroupedValue(document, group.runtimeKey).value !== finding.target
    })
  }
  return result
}
