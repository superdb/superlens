import { test } from "node:test"
import assert from "node:assert/strict"
import {
  ArrayValue,
  ErrorValue,
  IntValue,
  MapValue,
  OptionValue,
  RecordValue,
  StringValue,
  TypeContext,
  TypeInt64,
  TypeString,
  TypeType,
  TypeUint16,
  TypeUint8,
  TypeValue,
  UintValue,
  UnionValue,
  formatType,
  formatValue,
  type Type,
  type Value,
} from "@superdb/super-ts"
import { segText, shellSegs, truncateSegs, typeSegs, valueSegs, type Seg } from "../src/views/segments.ts"
import { TreeModel, openSegs, openText, typeText } from "../src/views/tree.ts"
import { collectNamedTypes } from "../src/views/types.ts"

const ctx = new TypeContext()
const field = (name: string, type: Type) => ({ name, type })
const int = (n: number) => new IntValue(TypeInt64, n)
const str = (s: string) => new StringValue(TypeString, s)

const port = ctx.named("port", TypeUint16)
const endpoint = ctx.named("endpoint", ctx.record([field("host", TypeString), field("port", port)]))
const conn = ctx.named("conn", ctx.record([field("orig", endpoint), field("resp", endpoint)]))

function endpointValue(host: string, p: number): Value {
  return new RecordValue(endpoint, [str(host), new UintValue(port, p)])
}
const connValue = new RecordValue(conn, [endpointValue("a", 1), endpointValue("b", 443)])

/** The names of the named types marked in segs. */
function names(segs: readonly Seg[]): string[] {
  return segs.flatMap((s) => (typeof s === "string" ? [] : [s.type.name]))
}

/** The rows as text. */
function lines(model: TreeModel): string[] {
  return model.rows().map((r) => {
    const pad = "  ".repeat(r.depth)
    if (r.kind === "close") return pad + r.text
    if (r.kind === "more") return `${pad}...`
    const key = r.key === undefined ? "" : `${r.key}: `
    return pad + key + (r.expanded ? openText(r) : r.kind === "type" ? typeText(r) : r.value.toString())
  })
}

test("segments have the text of formatValue and formatType", () => {
  const u = ctx.union([TypeInt64, port])
  const opt = ctx.option(port)
  const values: Value[] = [
    int(1),
    new UintValue(port, 80),
    new UintValue(TypeUint8, 1),
    connValue,
    new ArrayValue(ctx.array(port), [new UintValue(port, 1), new UintValue(port, 2)]),
    new ArrayValue(ctx.array(port), []),
    new ArrayValue(ctx.array(u), [new UnionValue(u, 1, new UintValue(port, 1))]),
    new MapValue(ctx.map(TypeString, endpoint), [[str("k"), endpointValue("a", 1)]]),
    new ErrorValue(ctx.error(conn), connValue),
    new OptionValue(opt, new UintValue(port, 1)),
    new OptionValue(opt, null),
    new RecordValue(ctx.record([field("p", opt), field("t", TypeType)]), [
      new OptionValue(opt, null),
      new TypeValue(TypeType, conn),
    ]),
    new TypeValue(TypeType, ctx.record([field("c", conn), field("u", u)])),
  ]
  for (const v of values) assert.equal(segText(valueSegs(v)), formatValue(v))
  for (const v of values) assert.equal(segText(typeSegs(v.type)), formatType(v.type))
  assert.equal(segText(typeSegs(u, true)), formatType(u, true))
})

test("segments mark the names of named types", () => {
  // The record's decorator implies the types of its fields.
  assert.equal(formatValue(connValue), '{orig:{host:"a",port:1},resp:{host:"b",port:443}}::conn')
  assert.deepEqual(names(valueSegs(connValue)), ["conn"])
  const plain = new RecordValue(ctx.record([field("e", endpoint), field("n", TypeInt64)]), [endpointValue("a", 1), int(2)])
  assert.equal(formatValue(plain), '{e:{host:"a",port:1}::endpoint,n:2}')
  assert.deepEqual(names(valueSegs(plain)), ["endpoint"])
  assert.deepEqual(names(typeSegs(conn.type)), ["endpoint", "endpoint"])
  assert.deepEqual(names(valueSegs(new TypeValue(TypeType, endpoint.type))), ["port"])
  // A name in a type that isn't a type's name isn't marked.
  const t = ctx.record([field("port", TypeString)])
  assert.deepEqual(names(typeSegs(t)), [])
})

test("truncating segments keeps names whole", () => {
  const segs = valueSegs(connValue)
  assert.equal(truncateSegs(segs, 1000), segs)
  const cut = truncateSegs(segs, 10)
  assert.equal(segText(cut), '{orig:{ho…')
  assert.deepEqual(names(cut), [])
  // A cut that falls inside the name drops it.
  const text = segText(segs)
  assert.equal(segText(truncateSegs(segs, text.length - 1)), text.slice(0, text.length - "conn".length) + "…")
})

test("shells are a value's text without its elements", () => {
  const shell = (v: Value, inner: Value = v) => {
    const s = shellSegs(v, inner)
    return s && [segText(s.open), segText(s.close)]
  }
  assert.deepEqual(shell(connValue), ["{", "}::conn"])
  assert.deepEqual(shell(new ErrorValue(ctx.error(conn), connValue), connValue), ["error({", "}::conn)"])
  const ports = new ArrayValue(ctx.array(port), [new UintValue(port, 1)])
  assert.deepEqual(shell(ports), ["[", "]"])
  const u = ctx.union([TypeInt64, port])
  const mixed = new ArrayValue(ctx.array(u), [new UnionValue(u, 1, new UintValue(port, 1))])
  assert.equal(formatValue(mixed), "[1::port]::[int64|port]")
  assert.deepEqual(shell(mixed), ["[", "]::[int64|port]"])
  assert.deepEqual(names(shellSegs(mixed, mixed)!.close), ["port"])
  // A value that the text doesn't include has no shell.
  assert.equal(shell(connValue, int(1)), undefined)
})

test("an expanded value closes with its decorator", () => {
  const v = new RecordValue(ctx.record([field("c", conn), field("n", TypeInt64)]), [connValue, int(1)])
  const m = new TreeModel([v])
  m.expandWithin(100)
  assert.deepEqual(lines(m), [
    "{",
    "  c: {",
    "    orig: {",
    '      host: "a"',
    "      port: 1::port",
    "    }::endpoint",
    "    resp: {",
    '      host: "b"',
    "      port: 443::port",
    "    }::endpoint",
    "  }::conn",
    "  n: 1",
    "}",
  ])
  const close = m.rows().find((r) => r.kind === "close" && r.text === "}::conn")
  assert.ok(close && close.kind === "close")
  assert.deepEqual(names(close.segs), ["conn"])
})

test("optional fields are written with a question mark, not some()", () => {
  const optPort = ctx.option(port)
  const optEndpoint = ctx.option(endpoint)
  const t = ctx.record([field("p", optPort), field("q", optPort), field("e", optEndpoint), field("n", TypeInt64)])
  const v = new RecordValue(t, [
    new OptionValue(optPort, new UintValue(port, 80)),
    new OptionValue(optPort, null),
    new OptionValue(optEndpoint, endpointValue("a", 1)),
    int(1),
  ])
  assert.equal(formatValue(v), '{p?:80::port,q?:none::port,e?:{host:"a",port:1}::endpoint,n:1}')
  const text = (m: TreeModel) =>
    m.rows().map((r) => {
      if (r.kind === "close") return r.text
      if (r.kind !== "value") return ""
      return (r.key === undefined ? "" : `${r.key}: `) + (r.expanded ? openText(r) : segText(valueSegs(r.value, r.optional)))
    })
  const m = new TreeModel([v])
  m.toggle("0")
  assert.deepEqual(text(m), ["{", "p?: 80::port", "q?: none::port", 'e?: {host:"a",port:1}::endpoint', "n: 1", "}"])
  m.toggle("0/2")
  assert.deepEqual(text(m).slice(3, 7), ["e?: {", 'host: "a"', "port: 1::port", "}::endpoint"])
  // On its own, an option's value is written with some().
  assert.equal(segText(valueSegs(v.values[0])), "some(80::port)")
  assert.equal(segText(valueSegs(v.values[0], true)), "80::port")
})

test("a tree of types defines each type", () => {
  const m = TreeModel.ofTypes([conn, endpoint, port])
  assert.equal(m.rowCount, 3)
  assert.deepEqual(lines(m), ["conn={orig:endpoint,resp:endpoint}", "endpoint={host:string,port:port}", "port=uint16"])
  m.toggle("1")
  assert.deepEqual(lines(m), [
    "conn={orig:endpoint,resp:endpoint}",
    "endpoint={",
    "  host: string",
    "  port: port",
    "}",
    "port=uint16",
  ])
  const rows = m.rows()
  assert.ok(rows[1].kind === "type" && rows[1].define && rows[1].expanded)
  if (rows[1].kind === "type") assert.deepEqual(names(openSegs(rows[1])), ["endpoint"])
  // A field's type refers to its type by name.
  assert.ok(rows[3].kind === "type" && !rows[3].define && !rows[3].expandable)
  // A type that doesn't open is still defined.
  assert.ok(rows[5].kind === "type" && rows[5].define && !rows[5].expandable)
  assert.equal(m.rowOf(2), 5)
  // Every type opens one level, and the types its fields refer to stay closed.
  m.expandTop()
  assert.deepEqual(lines(m), [
    "conn={",
    "  orig: endpoint",
    "  resp: endpoint",
    "}",
    "endpoint={",
    "  host: string",
    "  port: port",
    "}",
    "port=uint16",
  ])
  m.collapseAll()
  assert.equal(m.rowCount, 3)
})

test("named types are collected from types and type values", () => {
  const other = ctx.named("other", TypeString)
  const fused = ctx.super(ctx.union([conn, TypeString]))
  assert.deepEqual(
    collectNamedTypes([fused]).map((t) => t.name),
    ["conn", "endpoint", "port"],
  )
  const values = [new RecordValue(ctx.record([field("t", TypeType)]), [new TypeValue(TypeType, ctx.array(other))])]
  assert.deepEqual(
    collectNamedTypes([fused, conn], values).map((t) => t.name),
    ["conn", "endpoint", "other", "port"],
  )
  assert.deepEqual(collectNamedTypes([TypeInt64]), [])
})
