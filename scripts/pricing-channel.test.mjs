import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
test('the database binds pricing to the approved key and rejects invalid changes',async()=>{
  const db = new PGlite()
  try {
    const fixture = await readFile(new URL('./check-pricing-channel.sql',import.meta.url),'utf8')
    const migration = await readFile(new URL('../supabase/migrations/20261228170000_bind_mcp_pricing.sql',import.meta.url),'utf8')
    await db.exec(fixture.replace(/^\\ir .*$/m,()=>migration))
  } finally {
    await db.close()
  }
})
