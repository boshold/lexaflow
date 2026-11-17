import { z } from 'zod'

const segment = z.union([z.string(), z.number().int().nonnegative()])
export const RuntimeCaseSchema = z.object({
  api: z.enum(['t', 'tm-rt']), key: z.string(), resourcePath: z.array(segment).optional(),
  arguments: z.record(z.string(), z.union([z.string(), z.number().finite()])),
  count: z.number().finite().optional(), expected: z.string(),
}).strict().superRefine((value, context) => {
  if (value.api === 'tm-rt' && value.resourcePath === undefined) context.addIssue({ code: 'custom', message: 'tm-rt requires a typed resource path' })
  if (value.api === 't' && value.resourcePath !== undefined) context.addIssue({ code: 'custom', message: 'Scalar t cannot use a resource path' })
})
export const BenchmarkFixtureSchema = z.object({
  fixtureId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  category: z.enum(['syntax', 'plural', 'metadata', 'layout', 'workflow', 'failure', 'provider', 'runtime']),
  sourceLocale: z.string().min(1), targetLocale: z.string().min(1),
  expectedRuntimeCases: z.array(RuntimeCaseSchema), compatibility: z.enum(['adapter', 'unsupported']), liveCallsAllowed: z.boolean(),
}).strict()
export const HarnessLimitsSchema = z.object({
  maxRequests: z.number().int().positive().max(20), deadlineAt: z.number().int().positive(), maxOutputTokens: z.number().int().positive().optional(),
}).strict()
export const QualityScoresSchema = z.object({ meaning: z.number().int().min(1).max(5), terminology: z.number().int().min(1).max(5), naturalness: z.number().int().min(1).max(5) }).strict()
const artifact = z.string().min(1).refine(value => !value.startsWith('/') && !value.includes('\\') && !value.split('/').includes('..'), 'Artifact must be project-relative')
const nullableMetric = z.number().finite().nonnegative().nullable()
export const BenchmarkResultSchema = z.object({
  fixtureId: z.string(), tool: z.enum(['lexaflow', 'fixture']), version: z.string().min(1),
  provider: z.string().nullable(), model: z.string().nullable(), reviewProvider: z.string().nullable(), reviewModel: z.string().nullable(),
  locale: z.string(), outcome: z.enum(['pass', 'fail', 'unsupported', 'not-run']), reason: z.string().nullable(), durationMs: z.number().finite().nonnegative(),
  inputTokens: nullableMetric, outputTokens: nullableMetric, costUsd: nullableMetric, paidEquivalentUsd: nullableMetric,
  billing: z.enum(['free', 'paid', 'subscription']).nullable(), artifacts: z.array(artifact), structuralPass: z.boolean().nullable(), runtimePass: z.boolean().nullable(),
  assessmentIds: z.array(z.string()), activeAssessmentId: z.string().nullable(), qualityScores: QualityScoresSchema.nullable(),
}).strict().superRefine((value, context) => {
  if (value.activeAssessmentId !== null && !value.assessmentIds.includes(value.activeAssessmentId)) context.addIssue({ code: 'custom', message: 'Active assessment must be retained' })
  if ((value.activeAssessmentId === null) !== (value.qualityScores === null)) context.addIssue({ code: 'custom', message: 'Scores require one active assessment' })
  if (['unsupported', 'not-run'].includes(value.outcome) && (value.structuralPass !== null || value.runtimePass !== null || value.qualityScores !== null || value.reason === null)) context.addIssue({ code: 'custom', message: 'Unexecuted evidence cannot claim passing checks or scores' })
  if (value.outcome === 'pass' && value.structuralPass !== true) context.addIssue({ code: 'custom', message: 'Passing evidence requires structural checks' })
})
export const ScenarioSchema = z.object({
  source: z.record(z.string(), z.unknown()), initialTarget: z.record(z.string(), z.unknown()).nullable(),
  mode: z.enum(['missing', 'incremental']), fault: z.enum(['none', 'refusal', 'invalid-response', 'abort']), humanEdits: z.enum(['preserve', 'replace']),
}).strict()
export const AdapterEvidenceSchema = z.object({
  version: z.string().min(1), boundary: z.enum(['sdk-injection', 'installed-cli']), status: z.enum(['completed', 'refused', 'unsupported']),
  reason: z.string().nullable(), output: z.unknown(), requests: z.number().int().nonnegative(), exitCode: z.number().int().nullable(), report: z.unknown(), observations: z.array(z.string()),
}).strict()
export type RuntimeCase = z.infer<typeof RuntimeCaseSchema>
export type BenchmarkFixture = z.infer<typeof BenchmarkFixtureSchema>
export type HarnessLimits = z.infer<typeof HarnessLimitsSchema>
export type BenchmarkResult = z.infer<typeof BenchmarkResultSchema>
export type Scenario = z.infer<typeof ScenarioSchema>
export type AdapterEvidence = z.infer<typeof AdapterEvidenceSchema>
export interface AdapterInput { fixture: BenchmarkFixture; projectDir: string; boundary: AdapterEvidence['boundary']; scenario: Scenario; limits: HarnessLimits }
export interface ToolAdapter { tool: BenchmarkResult['tool']; run(input: AdapterInput): Promise<AdapterEvidence> }
