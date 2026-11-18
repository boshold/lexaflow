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
  /** Target locale of a diagnostic for a present output value */
  locale?: string
  /** Zero-based plural form the diagnostic refers to */
  form?: number
}
