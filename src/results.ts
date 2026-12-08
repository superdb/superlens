// Query results for the views.  The engine doesn't defuse super values, and
// the results keep its BSUP: values are decoded and defused only when a
// view asks for them, and the most recently used ones are cached.  Values
// that drop out of the cache can be garbage collected, so scrolling through
// a big result doesn't keep it all in memory.

import { BSUPResults, Defuser, hasSuper, type Type, type TypeContext, type Value } from "@superdb/super-ts"
import type { ValueSource } from "./views/tree.ts"

/** Decoded values to keep, which is more than any view shows at once. */
export const VALUE_CACHE = 2000

/**
 * The query that counts the shapes of results from their BSUP, read back by
 * the engine.  The results' warnings, e.g., that Show cut them off, are in
 * the BSUP too, and they read back as values (QueryWarning records), so if
 * there are any, the query leaves them out.  (It would also leave out values
 * of a type the user named QueryWarning, which seems unlikely enough.)
 */
export function shapesQuery(warned: boolean): string {
  const count = "aggregate shapes:=count(distinct typeof(this))"
  return warned ? `where coalesce(nameof(this),'')!='QueryWarning' | ${count}` : count
}

export class ResultSet implements ValueSource {
  readonly length: number
  /** The fused types of the BSUP's frames. */
  readonly fusedTypes: readonly Type[]
  readonly warnings: readonly string[]
  /** The size of the BSUP. */
  readonly bytes: number
  /**
   * The number of shapes among the values, if known: right away when the
   * fused types show it (see mixed), or once the app has counted them.
   */
  shapes: number | undefined
  /** The BSUP, as the engine returned it. */
  readonly data: Uint8Array<ArrayBuffer>
  private bsup: BSUPResults
  private defuser: Defuser
  private cache = new Map<number, Value>()
  private cacheSize: number

  constructor(bsup: Uint8Array<ArrayBuffer>, context: TypeContext, cacheSize = VALUE_CACHE) {
    this.bsup = new BSUPResults(bsup, { context })
    if (this.bsup.errors.length > 0) throw new Error(this.bsup.errors[0])
    this.defuser = new Defuser(context)
    this.length = this.bsup.length
    this.fusedTypes = this.bsup.fusedTypes
    this.warnings = this.bsup.warnings
    this.bytes = bsup.length
    this.data = bsup
    this.cacheSize = cacheSize
    this.shapes = this.length === 0 ? 0 : this.mixed ? undefined : 1
  }

  /** Value i, defused. */
  get(i: number): Value {
    let v = this.cache.get(i)
    if (v) {
      // Move it to the end, the most recently used.
      this.cache.delete(i)
      this.cache.set(i, v)
      return v
    }
    v = this.defuser.defuse(this.bsup.get(i))
    this.cache.set(i, v)
    if (this.cache.size > this.cacheSize) this.cache.delete(this.cache.keys().next().value!)
    return v
  }

  /** The first n values (or all of them if there are fewer). */
  head(n: number): Value[] {
    const out: Value[] = []
    for (let i = 0; i < Math.min(n, this.length); i++) out.push(this.get(i))
    return out
  }

  /**
   * Whether the values may have more than one shape, judged by their fused
   * types: they do if there's more than one, or if one has super values
   * inside (which mark where values differ).
   */
  get mixed(): boolean {
    return this.fusedTypes.length > 1 || this.fusedTypes.some((t) => hasSuper(t) || t.kind === "union")
  }
}
