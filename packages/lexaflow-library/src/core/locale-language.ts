/** Language subtag of a locale code, lower case (`pt-BR` → `pt`) */
export function localeLanguage(locale: string): string {
  return (locale.split(/[-_]/)[0] ?? locale).toLowerCase()
}
