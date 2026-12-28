import { readFile } from 'node:fs/promises'

// The original October schema is needed only to exercise the legacy upgrade paths in PGlite.
export function readTestMigration(file) {
  const directory = /^2026100[2-6]/.test(file) ? './fixtures/legacy/' : '../supabase/migrations/'
  return readFile(new URL(directory + file, import.meta.url), 'utf8')
}
