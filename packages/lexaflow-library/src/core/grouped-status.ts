import { relative, resolve } from 'node:path'
import { ZodError } from 'zod'
import { UsageError } from './errors.js'
import { SourceCatalogError } from './source-catalog.js'
import { OutputSnapshotError } from './output-snapshot.js'
import { validateCandidateGroup, type MessagePolicy } from './message-gate.js'
import { detectLinkedMessages } from './tokenizer.js'
import { GroupConfigSchema, type GroupEngineServices, type GroupHumanEdits } from '../types/group-engine.js'
import type { StatusOptions } from '../types/engine.js'
import type { ValidationResult } from '../types/validation.js'
import { readInspectionSnapshot, type InspectionRequest, type InspectionSnapshot } from './inspection-snapshot.js'
import { planMessageWork } from './work-planner.js'
import { buildSourceRuntimeGroups } from './runtime-groups.js'
import { validate } from './validator.js'
import { listPendingGroups } from './pending-groups.js'

export interface GroupedInspectionContext {
  config: unknown
  sources: InspectionRequest['sources']
  cwd?: string
  io?: InspectionRequest['io']
}
export async function inspectGrouped(context: GroupedInspectionContext, mode: InspectionRequest['mode']) {
  const cwd = resolve(context.cwd ?? process.cwd())
  const parsed = GroupConfigSchema.parse(context.config)
  const config = { ...parsed, lockFile: resolve(cwd, parsed.lockFile), outputDir: resolve(cwd, parsed.outputDir) }
  const snapshot = await readInspectionSnapshot({ ...context, cwd, config, mode, policy: { htmlMessages: config.validation.htmlMessages } })
  const groups = snapshot.outputs.flatMap(output => output.groups)
  const sourceDiagnostics = snapshot.diagnostics.filter(diagnostic => diagnostic.locale === config.sourceLocale)
  for (const source of snapshot.sources) for (const entry of source.catalog.entries) if (entry.value === '') sourceDiagnostics.push({ code: 'SOURCE_VALUE_EMPTY', severity: 'warning', locale: config.sourceLocale, key: entry.key, message: 'Source value is empty' })
  const keysByLocale = new Map(config.targetLocales.map(locale => [locale, groups.filter(candidate => candidate.present && (candidate.locale === locale || (config.validation.linkFallbackLocales[locale] ?? []).includes(candidate.locale))).map(candidate => candidate.runtimeKey)]))
  const linkTargets = new Map(groups.map(group => [JSON.stringify([group.locale, group.runtimeKey.map(String).join('.')]), group]))
  const format = config.outputFormat === 'i18next' ? 'i18next' : 'vue-i18n'
  const linksByGroup = new Map(groups.map(group => [group, detectLinkedMessages(group.observedValue ?? '').filter(link => link.type === format)]))
  const edges = [...linksByGroup].flatMap(([group, links]) => links.flatMap(link => {
    const target = linkTargets.get(JSON.stringify([group.locale, link.key]))
    return target ? [{ from: JSON.stringify([group.locale, group.runtimeKey]), to: JSON.stringify([target.locale, target.runtimeKey]), token: link.raw }] : []
  }))
  // One snapshot object per locale, so the gate parses and indexes it once.
  const linkSnapshots = new Map<string, NonNullable<MessagePolicy['linkSnapshot']>>()
  const linkSnapshotFor = (locale: string) => {
    let linkSnapshot = linkSnapshots.get(locale)
    if (linkSnapshot === undefined) {
      linkSnapshot = { locale, fallbackLocales: config.validation.linkFallbackLocales[locale] ?? [], edges, ownedKeys: keysByLocale.get(locale) ?? [] }
      linkSnapshots.set(locale, linkSnapshot)
    }
    return linkSnapshot
  }
  for (const output of snapshot.outputs) {
    output.diagnostics = output.diagnostics.filter(diagnostic => !diagnostic.code.startsWith('LINK_'))
    for (const group of output.groups) {
      if (group.observedValue === undefined || !linksByGroup.get(group)?.length) continue
      output.diagnostics.push(...validateCandidateGroup(group, group.observedValue, {
        producer: 'existing', htmlMessages: config.validation.htmlMessages, linkSnapshot: linkSnapshotFor(group.locale),
      }).diagnostics.filter(diagnostic => diagnostic.code.startsWith('LINK_')))
    }
  }
  snapshot.diagnostics = [...sourceDiagnostics, ...snapshot.outputs.flatMap(output => output.diagnostics)]
  return { config, cwd, snapshot }
}
export function inspectionPlan(snapshot: InspectionSnapshot, handWrittenLocales: string[], options: StatusOptions = {}, humanEdits: GroupHumanEdits = 'preserve') {
  if (!('value' in snapshot.lock)) throw snapshot.lock.error
  const groups = snapshot.outputs.flatMap(output => output.groups.map(({ present: _present, valid: _valid, observedValue: _value, observedHash: _hash, ...group }) => group))
  const files = [snapshot.lock.file, ...snapshot.sources.map(source => source.snapshot.file), ...snapshot.outputs.map(output => output.file)]
  return planMessageWork({ lock: snapshot.lock.value, lockFile: snapshot.lock.file, outputs: snapshot.outputs,
    sourceFiles: snapshot.sources.map(source => source.snapshot.file), canonicalResources: new Map(files.map(file => [file, file])) }, groups,
  { check: true, locales: options.locales, handWrittenLocales, humanEdits })
}
export function createGroupedInspectionServices(context: GroupedInspectionContext): Pick<GroupEngineServices, 'status' | 'validate'> {
  return {
    status: async (options = {}) => {
      const { config, snapshot } = await inspectGrouped(context, 'require-current-lock')
      const unknown = options.locales?.filter(locale => !config.targetLocales.includes(locale)) ?? []
      if (unknown.length > 0) throw new UsageError(`status: not a target locale: ${unknown.join(', ')}`)
      const plan = inspectionPlan(snapshot, config.handWrittenLocales, options, config.translation.humanEdits)
      const pending = listPendingGroups(plan.pending)
      return {
        totalKeys: buildSourceRuntimeGroups(snapshot.sources.flatMap(source => source.catalog.entries),
          new Map(snapshot.sources.map(source => [source.catalog.file, source.catalog.tree])), config).length,
        locales: config.targetLocales.filter(locale => !options.locales || options.locales.includes(locale)).map(locale => {
          const metrics = plan.locales[locale]
          const translated = metrics?.present ?? 0
          const missing = metrics?.missing ?? 0
          return { locale, translated, missing, outdated: metrics?.outdated ?? 0, outdatedProtected: metrics?.outdatedProtected ?? 0,
            pendingGroups: pending.groups.filter(group => group.locale === locale), pendingGroupsOmitted: pending.omitted[locale] ?? 0, drifted: metrics?.drifted ?? 0,
            coverage: translated + missing === 0 ? 100 : Math.round(100 * translated / (translated + missing)),
            invalid: metrics?.invalid ?? 0, protected: metrics?.protected ?? 0, untracked: metrics?.untracked ?? 0,
            countPending: metrics?.countPending ?? 0, ...(config.handWrittenLocales.includes(locale) ? { handWritten: true } : {}) }
        }),
        diagnostics: [...snapshot.diagnostics.filter(diagnostic => diagnostic.locale === config.sourceLocale), ...plan.diagnostics],
      }
    },
    validate: async () => {
      let inspected: Awaited<ReturnType<typeof inspectGrouped>>
      try { inspected = await inspectGrouped(context, 'lock-independent-validation') }
      catch (error) {
        if (error instanceof SourceCatalogError || error instanceof OutputSnapshotError) return { isValid: false, warnings: [], errors: [{ rule: error.code, key: '*', file: error.file, message: error.message }] }
        if (error instanceof ZodError) return { isValid: false, warnings: [], errors: error.issues.map(issue => ({ rule: 'CONFIG_INVALID', key: issue.path.join('.'), message: issue.message })) }
        throw error
      }
      const { config, cwd, snapshot } = inspected
      // Typed source/runtime construction already checks collisions and identities.
      const result = validate(snapshot.sources.flatMap(source => source.catalog.entries),
        { ...config.validation, keyCollisions: false, orphanedKeys: 'ignore' })
      result.errors = result.errors.filter(issue => !['keySeparator', 'duplicateKeys'].includes(issue.rule))
      const files = new Map(snapshot.outputs.flatMap(output => output.diagnostics.map(diagnostic => [diagnostic, relative(cwd, output.file)] as const)))
      for (const diagnostic of snapshot.diagnostics) {
        if (diagnostic.code === 'SOURCE_VALUE_EMPTY') continue
        const file = files.get(diagnostic)
        const issue = { rule: diagnostic.code, key: diagnostic.key ?? '*', message: diagnostic.message,
          ...(file === undefined ? {} : { file }), ...(diagnostic.locale === undefined ? {} : { locale: diagnostic.locale }),
          ...(diagnostic.form === undefined ? {} : { form: diagnostic.form }) }
        if (diagnostic.severity === 'error') result.errors.push(issue)
        else result.warnings.push(issue)
      }
      result.isValid = result.errors.length === 0
      return result satisfies ValidationResult
    },
  }
}
