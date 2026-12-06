// SUP text in segments, so the names of named types can be told apart from
// the text around them (the inspector makes them links).
//
// valueSegs and typeSegs produce the same text as super-ts's formatValue and
// formatType.  The value formatter here is a copy of super-ts's (src/sup.ts)
// that emits segments instead of a string, and test/segments.test.ts checks
// that the two agree.

import {
  ID,
  TypeAll,
  formatPrimitive,
  implied,
  quotedName,
  quotedTypeName,
  selfDescribing,
  under,
  type MapValue,
  type RecordValue,
  type Type,
  type TypeNamed,
  type TypeRecord,
  type TypeUnion,
  type UnionValue,
  type Value,
} from "@superdb/super-ts"

/** The name of a named type as it's written in some text. */
export interface NameSeg {
  text: string
  type: TypeNamed
}

/** A piece of text: plain, or the name of a named type. */
export type Seg = string | NameSeg

/** Appends segments to out, joining plain text that's adjacent. */
export function push(out: Seg[], ...segs: Seg[]): Seg[] {
  for (const s of segs) {
    const last = out.length - 1
    if (typeof s !== "string") out.push(s)
    else if (s === "") continue
    else if (last >= 0 && typeof out[last] === "string") out[last] += s
    else out.push(s)
  }
  return out
}

export function concat(...parts: (Seg | readonly Seg[])[]): Seg[] {
  const out: Seg[] = []
  for (const p of parts) {
    if (Array.isArray(p)) push(out, ...(p as readonly Seg[]))
    else push(out, p as Seg)
  }
  return out
}

/** The text of segs. */
export function segText(segs: readonly Seg[]): string {
  let s = ""
  for (const seg of segs) s += typeof seg === "string" ? seg : seg.text
  return s
}

/** segs cut to at most max characters, with an ellipsis if cut. */
export function truncateSegs(segs: readonly Seg[], max: number): readonly Seg[] {
  let n = 0
  for (let k = 0; k < segs.length; k++) {
    const seg = segs[k]
    const len = typeof seg === "string" ? seg.length : seg.text.length
    if (n + len > max) {
      const out = segs.slice(0, k)
      const room = Math.max(0, max - 1 - n)
      // A name is kept whole or dropped, so a link is never part of a name.
      if (typeof seg === "string") push(out, seg.slice(0, room))
      return push(out, "…")
    }
    n += len
  }
  return segs
}

/** The segment for a named type's name, as SUP writes it in a type. */
export function nameSeg(t: TypeNamed): NameSeg {
  return { text: quotedName(t.name), type: t }
}

const typeCache = new WeakMap<Type, readonly Seg[]>()

/**
 * typ in SUP type syntax, as formatType writes it.  When parens is true, a
 * union is wrapped in parentheses.
 */
export function typeSegs(typ: Type, parens = false): readonly Seg[] {
  if (parens && typ.kind === "union") return concat("(", typeSegs(typ), ")")
  let segs = typeCache.get(typ)
  if (!segs) {
    segs = formatTypeSegs(typ)
    typeCache.set(typ, segs)
  }
  return segs
}

function formatTypeSegs(typ: Type): Seg[] {
  switch (typ.kind) {
    case "primitive":
      return [typ.name]
    case "named":
      return [nameSeg(typ)]
    case "record": {
      const out: Seg[] = ["{"]
      typ.fields.forEach((f, k) => {
        let t = f.type
        let q = ""
        if (t.kind === "option") {
          q = "?"
          t = t.type
        }
        push(out, `${k > 0 ? "," : ""}${quotedName(f.name)}${q}:`, ...typeSegs(t))
      })
      return push(out, "}")
    }
    case "array":
      return concat("[", typeSegs(typ.type), "]")
    case "set":
      return concat("set[", typeSegs(typ.type), "]")
    case "map":
      return concat("map{", typeSegs(typ.keyType), ":", typeSegs(typ.valType), "}")
    case "union": {
      const out: Seg[] = []
      typ.types.forEach((t, k) => push(out, k > 0 ? "|" : "", ...typeSegs(t)))
      return out
    }
    case "enum":
      return [`enum(${typ.symbols.map(quotedName).join(",")})`]
    case "error":
      return concat("error(", typeSegs(typ.type), ")")
    case "super":
      return concat("super(", typeSegs(typ.type), ")")
    case "option":
      return concat("option(", typeSegs(typ.type), ")")
    case "decimal":
      return [`decimal(${typ.precision},${typ.scale})`]
  }
}

const valueCache = new WeakMap<Value, readonly Seg[]>()
const fieldCache = new WeakMap<Value, readonly Seg[]>()

/**
 * val in SUP syntax, as formatValue writes it (cached; values are
 * immutable).  With optField, val is the value of an optional field and
 * it's as SUP writes it in a record, where the "?" after the field's name
 * says that it's optional: {x?:1}, not {x:some(1)}.
 */
export function valueSegs(val: Value, optField = false): readonly Seg[] {
  const cache = optField ? fieldCache : valueCache
  let segs = cache.get(val)
  if (!segs) {
    const f = new Formatter()
    f.format(val, optField)
    segs = f.out
    cache.set(val, segs)
  }
  return segs
}

/** The text around a container's elements. */
export interface Shell {
  /** The text before the elements, e.g., `error({`. */
  open: Seg[]
  /** The text after them, with any type decorator, e.g., `})::conn`. */
  close: Seg[]
}

/**
 * The text of val before and after the elements of inner, the record, array,
 * set, or map that val is or wraps (as an option, union, or error does).
 * This is val's SUP text without the elements, so it includes the decorator
 * that follows the value, and it takes no formatting of the elements to
 * work out.  It's undefined if val's text doesn't include inner's.  optField
 * is as for valueSegs.
 */
export function shellSegs(val: Value, inner: Value, optField = false): Shell | undefined {
  const f = new Formatter(inner)
  f.format(val, optField)
  if (f.hole < 0) return undefined
  return { open: f.out.slice(0, f.hole), close: f.out.slice(f.hole) }
}

// The rest of this file follows src/sup.ts in super-ts.

function isOptionType(typ: Type): boolean {
  return under(typ).kind === "option"
}

function isOptionNone(typ: Type, val: Value): boolean {
  return typ.kind === "option" && val.kind === "option" && val.value === null
}

function innerEmptyType(typ: Type): boolean {
  switch (typ.kind) {
    case "array":
    case "set":
      return typ.type.kind === "primitive" && typ.type.id === ID.none
    case "map":
      return (
        typ.keyType.kind === "primitive" &&
        typ.keyType.id === ID.none &&
        typ.valType.kind === "primitive" &&
        typ.valType.id === ID.none
      )
  }
  return false
}

function quoteHexyString(s: string): string {
  if (s === "" || s.length > 4) return s
  return /^[0-9a-fA-F]+$/.test(s) ? JSON.stringify(s) : s
}

class Formatter {
  out: Seg[] = []
  /** Where in out the elements of the container to leave out would be. */
  hole = -1
  // A container whose elements are left out.
  private skip: Value | undefined
  private impliedCache = new Map<Type, boolean>()

  constructor(skip?: Value) {
    this.skip = skip
  }

  private emit(...segs: Seg[]) {
    for (const s of segs) {
      if (s === "") continue
      // Text after the hole starts a new segment, so the hole stays a
      // position between segments.
      if (this.hole === this.out.length) this.out.push(s)
      else push(this.out, s)
    }
  }

  // skipped marks where val's elements would go and reports whether they're
  // being left out.
  private skipped(val: Value): boolean {
    if (val !== this.skip) return false
    this.hole = this.out.length
    return true
  }

  private isImplied(typ: Type): boolean {
    let v = this.impliedCache.get(typ)
    if (v === undefined) {
      v = implied(typ)
      this.impliedCache.set(typ, v)
    }
    return v
  }

  private typeValue(typ: Type) {
    this.emit("<", ...typeSegs(typ), ">")
  }

  // format formats val as a value on its own or, with optField, as the
  // value of an optional field of a record, as formatRecord does.
  format(val: Value, optField: boolean) {
    if (optField) this.formatValue(val.type, val, false, true, true)
    else this.formatValueAndDecorate(val.type, val)
  }

  private formatValueAndDecorate(typ: Type, val: Value) {
    const known = typ.kind === "named"
    if (known && isOptionNone(under(typ), val)) {
      this.emit("none")
    } else {
      this.formatValue(typ, val, known, false, false)
    }
    this.decorate(typ, false, isOptionNone(typ, val))
  }

  private formatValue(typ: Type, val: Value, parentKnown: boolean, decorate: boolean, isOptField: boolean) {
    const known = parentKnown || typ.kind === "named"
    let empty = false
    let isNone = false
    switch (typ.kind) {
      case "primitive":
        if (val.kind === "type") this.typeValue(val.value)
        else this.emit(formatPrimitive(val))
        break
      case "named":
        if (!parentKnown && isOptionNone(under(typ), val)) {
          this.emit("none")
        } else {
          this.formatValue(typ.type, val, known, false, isOptField)
        }
        break
      case "record":
        this.formatRecord(typ, val as RecordValue, known)
        break
      case "array":
      case "set":
        if (val.kind !== "array" && val.kind !== "set") throw new Error(`bad ${typ.kind} value`)
        empty = this.formatElems(typ.kind === "set" ? "set[" : "[", "]", typ.type, val, known, typ)
        break
      case "union":
        this.formatUnion(val as UnionValue)
        break
      case "map":
        empty = this.formatMap(typ, val as MapValue, known)
        break
      case "enum":
        if (val.kind !== "enum") throw new Error("bad enum value")
        this.emit(`"${val.symbol}"`)
        break
      case "error":
        if (val.kind !== "error") throw new Error("bad error value")
        this.emit("error(")
        this.formatValue(typ.type, val.value, known, true, false)
        this.emit(")")
        break
      case "super":
        if (val.kind !== "super") throw new Error("bad super value")
        if (typ.type === TypeAll) {
          this.formatValue(val.subtype, val.value, false, true, isOptField)
          this.emit("::any")
          return
        }
        this.emit("super(")
        this.formatValue(typ.type, val.value, known, true, false)
        this.emit(",")
        this.typeValue(val.subtype)
        this.emit(")")
        // A super value's type is always implied by its value.
        return
      case "option":
        if (val.kind !== "option") throw new Error("bad option value")
        if (val.value === null) {
          this.emit("none")
          isNone = true
        } else {
          if (!isOptField) this.emit("some(")
          this.formatValue(typ.type, val.value, known, true, false)
          if (!isOptField) this.emit(")")
        }
        break
      case "decimal":
        this.emit(formatPrimitive(val))
        break
    }
    if (decorate && !parentKnown) this.decorate(typ, empty, isNone)
  }

  private decorate(typ: Type, empty: boolean, isTypedNone: boolean) {
    if (
      (!empty && this.isImplied(typ)) ||
      (empty && innerEmptyType(typ)) ||
      (isOptionType(typ) && typ.kind !== "named" && !isTypedNone)
    ) {
      return
    }
    if (typ.kind === "named") {
      this.emit("::", { text: quoteHexyString(quotedTypeName(typ.name)), type: typ })
      return
    }
    if (!empty && selfDescribing(typ) && !isTypedNone) return
    this.emit("::")
    if (isTypedNone && typ.kind === "option") {
      // A decorator on a none implies an option, so decorate with the type
      // under the option, but distinguish an option of a union.
      if (typ.type.kind === "union") this.emit("option")
      typ = typ.type
    }
    this.emit(...typeSegs(typ, true))
  }

  private formatRecord(typ: TypeRecord, val: RecordValue, known: boolean) {
    this.emit("{")
    if (!this.skipped(val)) {
      let sep = ""
      typ.fields.forEach((field, k) => {
        const elem = val.values[k]
        // When the record type is implied by a parent decorator, optional
        // fields that are none are omitted as the decorator fills them in.
        if (known && isOptionNone(under(field.type), elem)) return
        const isOptField = isOptionType(field.type)
        this.emit(`${sep}${quotedName(field.name)}${isOptField ? "?" : ""}:`)
        this.formatValue(field.type, elem, known, true, isOptField)
        sep = ","
      })
    }
    this.emit("}")
  }

  private formatElems(
    open: string,
    close: string,
    inner: Type,
    val: Extract<Value, { kind: "array" | "set" }>,
    known: boolean,
    typ: Type,
  ): boolean {
    const items = val.items
    this.emit(open)
    if (items.length === 0) {
      this.emit(close)
      return true
    }
    const elems = new ElemHelper(inner)
    const skip = this.skipped(val)
    items.forEach((item, k) => {
      const [t, v] = elems.add(item)
      if (skip) return
      if (k > 0) this.emit(",")
      this.formatValue(t, v, known, true, false)
    })
    this.emit(close)
    if (elems.needsDecoration()) this.decorate(typ, true, false)
    return false
  }

  private formatUnion(val: UnionValue) {
    // Union values are always decorated so the tag can be determined from
    // the value's explicit type.
    this.formatValue(val.value.type, val.value, false, true, false)
  }

  private formatMap(typ: Extract<Type, { kind: "map" }>, val: MapValue, known: boolean): boolean {
    this.emit("map{")
    const keyElems = new ElemHelper(typ.keyType)
    const valElems = new ElemHelper(typ.valType)
    const skip = this.skipped(val)
    val.entries.forEach(([key, value], k) => {
      const [kt, kv] = keyElems.add(key)
      const [vt, vv] = valElems.add(value)
      if (skip) return
      if (k > 0) this.emit(",")
      this.formatValue(kt, kv, known, true, false)
      // Whitespace must separate an IPv6 map key from the colon.
      if (kv.kind === "ip" && kv.bytes.length === 16) this.emit(" ")
      this.emit(":")
      this.formatValue(vt, vv, known, true, false)
    })
    this.emit("}")
    if (keyElems.needsDecoration() || valElems.needsDecoration()) this.decorate(typ, true, false)
    return val.entries.length === 0
  }
}

// ElemHelper untags the elements of a container whose element type is a
// union and tracks which members appear so the container can be decorated
// when they don't all appear.
class ElemHelper {
  private typ: Type
  private union: TypeUnion | null
  private seen = new Set<number>()
  constructor(typ: Type) {
    this.typ = typ
    const u = under(typ)
    this.union = u.kind === "union" ? u : null
  }
  add(v: Value): [Type, Value] {
    if (!this.union || v.kind !== "union") return [this.typ, v]
    this.seen.add(v.tag)
    return [v.value.type, v.value]
  }
  needsDecoration(): boolean {
    return this.union !== null && (this.typ.kind === "named" || this.seen.size < this.union.types.length)
  }
}
