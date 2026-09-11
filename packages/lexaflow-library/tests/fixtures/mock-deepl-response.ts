import type { TranslateBatchResult, AdapterStatus } from '../../src/types/adapter.js'

export const mockBatchResult: TranslateBatchResult = {
  translations: [
    { id: 'common::nav.home::::', key: 'nav.home', translatedValue: 'Startseite' },
    { id: 'common::nav.about::::', key: 'nav.about', translatedValue: 'Über uns' },
    { id: 'common::dashboard.title::::', key: 'dashboard.title', translatedValue: 'Übersicht' },
  ],
  billedCharacters: 42,
}

export const mockBatchResultWithErrors: TranslateBatchResult = {
  translations: [
    { id: 'common::nav.home::::', key: 'nav.home', translatedValue: 'Startseite' },
  ],
  billedCharacters: 12,
  errors: [
    { id: 'common::nav.about::::', error: 'Translation failed: quota exceeded' },
  ],
}

export const mockAdapterStatusAvailable: AdapterStatus = {
  available: true,
  characterCount: 50000,
  characterLimit: 500000,
}

export const mockAdapterStatusUnavailable: AdapterStatus = {
  available: false,
}
