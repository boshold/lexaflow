export interface ValidationResult {
  errors: ValidationIssue[]
  warnings: ValidationIssue[]
  isValid: boolean
}

export interface ValidationIssue {
  rule: string
  key: string
  message: string
  file?: string
}
