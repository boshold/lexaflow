import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { emitSourceGroupedDocument, renderSourceGroupedMessage } from '../emitters/grouped.js'
import { canonicalResourceCache, canonicalWriteResource } from '../lock/coordinator.js'
import type { GroupConfig } from '../types/group-engine.js'
import type { RuntimeGroup } from '../types/runtime-group.js'
import type { SourceCatalog } from '../types/source-tree.js'
import type { SourceArtifactWork } from '../types/work-planner.js'
import { validateCandidateGroup } from './message-gate.js'
import { OUTPUT_PATH_PRESETS, renderPathPattern } from '../utils/path-pattern.js'
import { GroupEngineError } from '../api/group-engine.js'

export async function planSourceArtifacts(groups: readonly RuntimeGroup[], catalogs: readonly SourceCatalog[], config: GroupConfig): Promise<SourceArtifactWork[]> {
  const byFile = new Map<string, RuntimeGroup[]>()
  for (const catalog of catalogs) {
    const file = await canonicalWriteResource(resolve(renderPathPattern(config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], {
      outputDir: config.outputDir, locale: config.sourceLocale, namespace: catalog.namespace,
    })))
    byFile.set(file, [])
  }
  const canonicalOutput = canonicalResourceCache()
  for (const group of groups) {
    const result = validateCandidateGroup(group, renderSourceGroupedMessage(group), { producer: 'source', htmlMessages: config.validation.htmlMessages })
    if (!result.accepted) {
      const diagnostic = result.diagnostics.find(item => item.severity === 'error')
      throw new GroupEngineError({
        code: 'SOURCE_INVALID', exitCode: 1,
        message: `Invalid source artifact: ${diagnostic?.code ?? 'SOURCE_MESSAGE_INVALID'}. Source messages must match the configured output syntax and HTML policy.`,
        file: group.sourceMembers[0]?.entry.file, key: group.runtimeKey.join('.'), locale: config.sourceLocale,
      })
    }
    const file = await canonicalOutput(group.outputPath)
    const list = byFile.get(file) ?? []
    list.push({ ...group, outputPath: file })
    byFile.set(file, list)
  }
  const artifacts: SourceArtifactWork[] = []
  for (const [file, definitions] of byFile) {
    const trees = []
    for (const catalog of catalogs) {
      const destination = await canonicalWriteResource(resolve(renderPathPattern(config.output.path ?? OUTPUT_PATH_PRESETS[config.output.namespaceMode], {
        outputDir: config.outputDir, locale: config.sourceLocale, namespace: catalog.namespace,
      })))
      if (destination === file) trees.push(catalog.tree)
    }
    let originalBytes: Uint8Array | null
    try { originalBytes = await readFile(file) }
    catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      originalBytes = null
    }
    artifacts.push({ file, originalBytes, desiredBytes: Buffer.from(emitSourceGroupedDocument(definitions, trees, config.output)) })
  }
  return artifacts
}
