import { localeListFor, severitiesFor } from '../core/locale-list.js'
import { GroupCommandErrorSchema, type GroupCommandError, type GroupConfig, type LexaflowEngine, type GroupEngineServices } from '../types/group-engine.js'

export class GroupEngineError extends Error implements GroupCommandError {
  override readonly name = 'GroupCommandError'
  readonly code: string
  readonly exitCode: number
  readonly file?: string
  readonly key?: string
  readonly locale?: string

  constructor(input: Omit<GroupCommandError, 'name'>) {
    const error = GroupCommandErrorSchema.parse({ ...input, name: 'GroupCommandError' })
    super(error.message)
    this.code = error.code
    this.exitCode = error.exitCode
    this.file = error.file
    this.key = error.key
    this.locale = error.locale
  }
}

export function composeGroupEngine(services: GroupEngineServices): LexaflowEngine {
  return {
    translate: options => services.translate(options),
    validate: () => services.validate(),
    status: options => services.status(options),
    qa: options => services.qa(options),
    review: options => services.review(options),
    adopt: options => services.adopt(options),
    suggestGlossary: options => services.suggestGlossary(options),
    mergeLocks: options => services.mergeLocks(options),
    watch: options => services.watch(options),
    stopWatch: () => services.stopWatch(),
  }
}

export function resolveGroupReviewPolicy(config: GroupConfig, locale: string) {
  const ai = config.ai
  return {
    glossary: ai?.glossary[locale] ?? {},
    termNotes: ai?.termNotes ?? {},
    qa: config.qa === undefined ? undefined : { ...config.qa, severity: severitiesFor(config.qa, locale) },
    customInstructions: localeListFor(ai?.customInstructions ?? config.deepl?.customInstructions ?? [], locale),
    formality: ai?.formalityPerLocale[locale] ?? ai?.formality ?? config.deepl?.formalityPerLocale[locale] ?? config.deepl?.formality ?? 'prefer_more',
  }
}
