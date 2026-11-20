import { renderGroupedMessage } from '../../emitters/grouped.js'
import { escapeVueI18nLiteral } from '../../emitters/utils.js'
import type { MessageDiagnostic, MessagePolicy } from '../../types/message-gate.js'
import type { RuntimeGroup } from '../../types/runtime-group.js'
import { plainText } from '../generated-text.js'
import { validateCandidateGroup } from '../message-gate.js'
import { detokenize, tokenize } from '../tokenizer.js'
import { runChecks } from './registry.js'

export interface AdmissionInput {
  group: RuntimeGroup
  /** Tokenized model answers (`<x id="n">…</x>`) by member id, after invisible characters were stripped */
  answers: ReadonlyMap<string, string>
  policy?: Omit<MessagePolicy, 'producer'> & { producer?: 'translation' | 'review' }
}

export interface AdmissionFailure {
  /** Check id (`quotes`) or gate code (`MESSAGE_SYNTAX_INVALID`) */
  code: string
  /** Fit as retry feedback for the model */
  reason: string
  /** `retry`: the model can fix it; `block`: the source or config is at fault, a retry cannot help */
  disposition: 'retry' | 'block'
  memberId?: string
}

export type AdmissionResult =
  /** `value`: the restored output, when the gate ran (every member answered) */
  | { ok: true; value?: string }
  | { ok: false; code: string; reason: string; disposition: 'retry' | 'block'; failures: AdmissionFailure[] }

const BLOCKING_CODES = new Set(['SOURCE_MESSAGE_INVALID', 'MESSAGE_INPUT_INVALID'])
const TEXT_GUARD_CODES: Readonly<Record<string, string>> = { MESSAGE_ENCODING_INVALID: 'encoding', MESSAGE_SCRIPT_INVALID: 'script' }

const GATE_HINTS: Readonly<Record<string, string>> = {
  MESSAGE_SYNTAX_INVALID: 'write braces and @ as plain text and keep every <x> token unchanged',
  MESSAGE_FORMS_INVALID: 'write exactly the requested plural forms separated by |',
  MESSAGE_EMPTY: 'write a translation for every form',
  HTML_MESSAGE_REJECTED: 'add no HTML tags',
  MESSAGE_PLACEHOLDERS_INVALID: 'keep every <x> token of the source exactly as often as the source has it',
  MESSAGE_LITERALS_INVALID: 'keep every <x> token of the source unchanged',
  MESSAGE_LINKS_INVALID: 'keep every <x> token of the source unchanged',
  MESSAGE_MAX_LENGTH: 'shorten the text',
}

/** A model answer restored to the output syntax of its member (placeholders, escaped literals, brace-form links). */
export function restoreMemberAnswer(group: RuntimeGroup, member: RuntimeGroup['members'][number], value: string): string {
  const source = tokenize(member.entry.value, group.render.sourceInterpolation, { protectVueI18nSyntax: group.render.format !== 'i18next' })
  return detokenize(value, { ...group.render.interpolation,
    ...(group.render.format === 'i18next' ? {} : { escapeLiteral: escapeVueI18nLiteral, braceFusedLinks: true }) }, source.variableSpacing)
}

function gateFailure(diagnostic: MessageDiagnostic): AdmissionFailure {
  const hint = GATE_HINTS[diagnostic.code]
  return {
    code: diagnostic.code,
    reason: hint === undefined ? diagnostic.message : `${diagnostic.message}; ${hint}`,
    disposition: BLOCKING_CODES.has(diagnostic.code) ? 'block' : 'retry',
  }
}

/**
 * Admission of one candidate: the admission-stage text checks per answered member plus the mandatory write gate
 * on the restored group, so an admitted candidate is never refused at write time. A group of several members
 * (i18next plural forms) gets the gate only once every member is answered.
 */
export function admitCandidate(input: AdmissionInput): AdmissionResult {
  const { group, answers } = input
  const policy = input.policy ?? { qa: {} }
  const protect = group.render.format !== 'i18next'
  const failures: AdmissionFailure[] = []
  const textChecks = new Set<string>()
  for (const member of group.members) {
    const answer = answers.get(member.id)
    if (answer === undefined) continue
    const source = tokenize(member.entry.value, group.render.sourceInterpolation, { protectVueI18nSyntax: protect }).tokenized
    for (const hit of runChecks('admission', {
      source: { raw: source, plain: plainText(source) },
      target: { raw: answer, plain: plainText(answer) },
      targetLocale: group.locale, qa: policy.qa ?? {},
    })) {
      textChecks.add(hit.check)
      failures.push({ code: hit.check, reason: hit.reason, disposition: 'retry', memberId: member.id })
    }
  }
  let value: string | undefined
  if (group.members.every(member => answers.has(member.id))) {
    const restored = new Map(group.members.flatMap((member) => {
      const answer = answers.get(member.id)
      return answer === undefined ? [] : [[member.id, restoreMemberAnswer(group, member, answer)] as const]
    }))
    const gate = validateCandidateGroup(group, renderGroupedMessage(group, restored), { ...policy, producer: policy.producer ?? 'translation' })
    for (const diagnostic of gate.diagnostics) {
      const textCheck = TEXT_GUARD_CODES[diagnostic.code]
      if (diagnostic.severity !== 'error' || textCheck !== undefined && textChecks.has(textCheck)) continue
      failures.push(gateFailure(diagnostic))
    }
    if (gate.accepted) value = gate.value
  }
  const first = failures[0]
  if (first === undefined) return value === undefined ? { ok: true } : { ok: true, value }
  return {
    ok: false, code: first.code,
    reason: [...new Set(failures.map(failure => failure.reason))].join('; '),
    disposition: failures.some(failure => failure.disposition === 'block') ? 'block' : 'retry',
    failures,
  }
}
