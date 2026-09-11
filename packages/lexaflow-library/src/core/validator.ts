import type { TranslationEntry } from '../types/entry.js'
import type { ValidationConfig } from '../types/config.js'
import type { ValidationResult, ValidationIssue } from '../types/validation.js'
import { ReservedDollarKeys } from '../config/schema.js'
import { compositeKey, entryId } from '../utils/composite-key.js'

const RESERVED_SET = new Set(ReservedDollarKeys.options)

function checkKeyCollisions(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const keys = new Set(entries.map((e) => e.key))

  for (const entry of entries) {
    const segments = entry.key.split('.')
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('.')
      if (keys.has(parent)) {
        issues.push({
          rule: 'keyCollisions',
          key: entry.key,
          message: `Key "${entry.key}" conflicts with parent key "${parent}" which also has a value`,
          file: entry.namespace,
        })
        break
      }
    }
  }

  return issues
}

function checkCrossFileCollisions(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const keyNamespaces = new Map<string, Set<string>>()

  for (const entry of entries) {
    if (!keyNamespaces.has(entry.key)) keyNamespaces.set(entry.key, new Set())
    keyNamespaces.get(entry.key)!.add(entry.namespace)
  }

  for (const [key, namespaces] of keyNamespaces) {
    if (namespaces.size > 1) {
      issues.push({
        rule: 'crossFileCollisions',
        key,
        message: `Key "${key}" defined in multiple files: ${[...namespaces].join(', ')}`,
      })
    }
  }

  return issues
}

function checkDollarReservation(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  for (const entry of entries) {
    const segments = entry.key.split('.')
    for (const seg of segments) {
      if (seg.startsWith('$') && !RESERVED_SET.has(seg as never)) {
        issues.push({
          rule: 'dollarCheck',
          key: entry.key,
          message: `Unknown reserved key "${seg}" in "${entry.key}"`,
          file: entry.namespace,
        })
      }
    }
  }

  return issues
}

function checkRequiredSuffixes(
  entries: TranslationEntry[],
  suffixes: string[],
): ValidationIssue[] {
  if (suffixes.length === 0) return []
  const issues: ValidationIssue[] = []

  for (const entry of entries) {
    const hasSuffix = suffixes.some((s) => entry.key.endsWith(s))
    if (!hasSuffix) {
      issues.push({
        rule: 'requiredSuffixes',
        key: entry.key,
        message: `Key "${entry.key}" does not end with any required suffix: ${suffixes.join(', ')}`,
        file: entry.namespace,
      })
    }
  }

  return issues
}

function checkOrphanedKeys(
  entries: TranslationEntry[],
  logKeys: string[],
  mode: 'warn' | 'error' | 'ignore',
): ValidationIssue[] {
  if (mode === 'ignore' || logKeys.length === 0) return []
  const issues: ValidationIssue[] = []
  const sourceKeys = new Set(entries.map((e) => compositeKey(e.namespace, e.key)))

  for (const logKey of logKeys) {
    if (!sourceKeys.has(logKey)) {
      issues.push({
        rule: 'orphanedKeys',
        key: logKey,
        message: `Key "${logKey}" exists in log but not in source files`,
      })
    }
  }

  return issues
}

function checkConsistentInterpolation(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const namespaceStyles = new Map<string, { double: boolean; single: boolean }>()

  for (const entry of entries) {
    const hasDouble = /\{\{.+?\}\}/.test(entry.value)
    const hasSingle = /(?<!\{)\{(?!\{)[^}]+\}(?!\})/.test(entry.value)

    if (!namespaceStyles.has(entry.namespace)) {
      namespaceStyles.set(entry.namespace, { double: false, single: false })
    }
    const style = namespaceStyles.get(entry.namespace)!
    if (hasDouble) style.double = true
    if (hasSingle) style.single = true
  }

  for (const [namespace, style] of namespaceStyles) {
    if (style.double && style.single) {
      issues.push({
        rule: 'consistentInterpolation',
        key: '*',
        message: `Namespace "${namespace}" mixes {{}} and {} interpolation styles`,
        file: namespace,
      })
    }
  }

  return issues
}

function checkDuplicateKeys(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const seen = new Map<string, number>()

  for (const entry of entries) {
    // Compose a unique identity: namespace + key + pluralForm + contextVariant
    const id = entryId(entry)
    const count = (seen.get(id) ?? 0) + 1
    seen.set(id, count)

    if (count === 2) {
      issues.push({
        rule: 'duplicateKeys',
        key: entry.key,
        message: `Duplicate key "${entry.key}" in namespace "${entry.namespace}"`,
        file: entry.namespace,
      })
    }
  }

  return issues
}

function checkKeySeparator(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  for (const entry of entries) {
    if (entry.key.includes('::')) {
      issues.push({
        rule: 'keySeparator',
        key: entry.key,
        message: `Key "${entry.key}" contains "::", which is reserved as the entry id separator`,
        file: entry.namespace,
      })
    }
  }

  return issues
}

function checkEmptyValues(entries: TranslationEntry[]): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  for (const entry of entries) {
    if (entry.value === '') {
      issues.push({
        rule: 'emptyValues',
        key: entry.key,
        message: `Key "${entry.key}" has an empty value`,
        file: entry.namespace,
      })
    }
  }

  return issues
}

export function validate(
  entries: TranslationEntry[],
  config: ValidationConfig,
  logKeys: string[] = [],
): ValidationResult {
  const errors: ValidationIssue[] = []
  const warnings: ValidationIssue[] = []

  // Always-on rules
  errors.push(...checkDuplicateKeys(entries))
  errors.push(...checkKeySeparator(entries))
  warnings.push(...checkEmptyValues(entries))

  // Toggleable rules
  if (config.keyCollisions) {
    errors.push(...checkKeyCollisions(entries))
  }

  if (config.crossFileCollisions) {
    warnings.push(...checkCrossFileCollisions(entries))
  }

  if (config.dollarCheck) {
    errors.push(...checkDollarReservation(entries))
  }

  if (config.requiredSuffixes.length > 0) {
    errors.push(...checkRequiredSuffixes(entries, config.requiredSuffixes))
  }

  if (config.orphanedKeys !== 'ignore') {
    const orphaned = checkOrphanedKeys(entries, logKeys, config.orphanedKeys)
    if (config.orphanedKeys === 'error') {
      errors.push(...orphaned)
    } else {
      warnings.push(...orphaned)
    }
  }

  if (config.consistentInterpolation) {
    warnings.push(...checkConsistentInterpolation(entries))
  }

  return {
    errors,
    warnings,
    isValid: errors.length === 0,
  }
}
