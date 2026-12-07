// Table columns for values of one record shape: a column per leaf field,
// with nested records flattened into dotted paths.  Options and unions
// (e.g., the T|missing of a field that fuse found in only some values) are
// looked through, so a record in one gets columns for its fields too.

import { recordOf, under, type Type, type Value } from "@superdb/super-ts"

export interface TableColumn {
  /** A unique key for the column's path. */
  id: string
  path: string[]
  label: string
}

// Types nested more deeply than this (e.g., a recursive named type) don't
// get columns of their own.
const MAX_DEPTH = 32

/** The columns for values of type t, or none if t isn't a record type. */
export function buildColumns(t: Type): TableColumn[] {
  const cols: TableColumn[] = []
  const seen = new Set<string>()
  const add = (path: string[]) => {
    const id = path.join("\u0000")
    if (seen.has(id)) return
    seen.add(id)
    cols.push({ id, path, label: path.join(".") })
  }
  const walk = (t: Type, path: string[], depth: number) => {
    let u = under(t)
    while (u.kind === "option" && depth < MAX_DEPTH) {
      u = under(u.type)
      depth++
    }
    if (u.kind === "union" && depth < MAX_DEPTH) {
      for (const m of u.types) walk(m, path, depth + 1)
      return
    }
    // A missing or none member of a union isn't a value to show.
    if (u.kind === "primitive" && (u.name === "missing" || u.name === "none")) return
    if (u.kind === "record" && u.fields.length > 0 && depth < MAX_DEPTH) {
      for (const f of u.fields) walk(f.type, [...path, f.name], depth + 1)
      return
    }
    add(path)
  }
  for (const f of recordOf(t)?.fields ?? []) walk(f.type, [f.name], 1)
  return cols
}

/** Finds the value of each column in a row by following the column's path. */
export class CellLookup {
  private columns: readonly TableColumn[]

  constructor(columns: readonly TableColumn[]) {
    this.columns = columns
  }

  /** The value of column k in row v, or undefined if v doesn't have the column. */
  cell(v: Value, k: number): Value | undefined {
    const path = this.columns[k].path
    let cur: Value | undefined = v
    for (const name of path) {
      const rec: Value = cur.unwrap()
      if (rec.kind !== "record") return undefined
      cur = rec.get(name)
      if (cur === undefined) return undefined
    }
    return cur
  }
}
