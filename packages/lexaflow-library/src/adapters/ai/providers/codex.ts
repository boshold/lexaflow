import { createCodexRunner } from '../agent/codex.js'
import { createSubscriptionDefinition } from './subscription.js'

export const codex = createSubscriptionDefinition('codex', createCodexRunner(), 'none')
