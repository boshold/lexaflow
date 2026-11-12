import { createClaudeCodeRunner } from '../agent/claude-code.js'
import { createSubscriptionDefinition } from './subscription.js'

export const claudeCode = createSubscriptionDefinition('claude-code', createClaudeCodeRunner(), 'low')
