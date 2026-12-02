/** T124 ad-hoc: does the creator block actually stop a money path? */
import assert from 'node:assert/strict'
import { eq } from 'drizzle-orm'
import { db } from '../app/db'
import { creatorBlocks, user } from '../app/db/schema'
import { activeBlockFor, liftCreatorBlocks, placeCreatorBlock, requireCreatorActive } from '../lib/services/creator-block'

const results: string[] = []
const ok = (l: string, d = '') => results.push(`PASS ${l}${d ? ` — ${d}` : ''}`)

const id = crypto.randomUUID()
await db.insert(user).values({ id, name: 'Probe', email: `${id}@example.test` })

// Active account is admitted.
await requireCreatorActive(id)
ok('an unblocked creator is admitted')

// Block it, then the money path refuses.
await placeCreatorBlock(id, 'abuse_hold')
await assert.rejects(() => requireCreatorActive(id), (e: any) => e.code === 'creator_blocked')
ok('a blocked creator is refused with creator_blocked')

const state = await activeBlockFor(id)
assert.equal(state.blockedCode, 'abuse_hold')
ok('the stored code is allowlisted and readable')

// Idempotent: a second block does not double up.
const again = await placeCreatorBlock(id, 'abuse_hold')
const rows = await db.select().from(creatorBlocks).where(eq(creatorBlocks.creatorId, id))
assert.equal(rows.length, 1)
ok('placing a block twice keeps one active row', `id=${again.id.slice(0, 6)}…`)

// Lift re-enables without deleting history.
const lifted = await liftCreatorBlocks(id)
assert.equal(lifted, 1)
await requireCreatorActive(id)
ok('lifting re-enables and keeps the row for history')

const all = await db.select().from(creatorBlocks).where(eq(creatorBlocks.creatorId, id))
assert.equal(all.length, 1)
assert.ok(all[0]!.liftedAt instanceof Date)
ok('history survives the lift')

// Re-block after a lift creates a second row, and the newest decides.
await placeCreatorBlock(id, 'billing_hold')
const active = await activeBlockFor(id)
assert.equal(active.blockedCode, 'billing_hold')
ok('re-blocking after a lift works and the newest row decides')

await db.delete(creatorBlocks).where(eq(creatorBlocks.creatorId, id))
await db.delete(user).where(eq(user.id, id))
console.log(results.join('\n'))
console.log(`\n${results.length} checks passed`)
process.exit(0)
