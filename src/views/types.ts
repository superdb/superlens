// The Type Explorer: the named types of the results, each of which opens to
// its definition.  It's a pane above the inspector that's collapsed to its
// title bar until it's clicked, or until a type's name is clicked in the
// inspector, which opens it at that type.  Its Expand all and Collapse all
// open and close every definition.

import { namedTypesOf, type Type, type TypeNamed, type Value } from "@superdb/super-ts"
import { InspectorView } from "./inspector.ts"

/** How far into a value to look for type values. */
const MAX_DEPTH = 8
/** How many elements of a container to look at. */
const MAX_ELEMS = 100

/**
 * The named types that types refer to, and those in the type values of
 * values (e.g., the result of typeof or Superfuse), sorted by name.
 */
export function collectNamedTypes(types: Iterable<Type>, values: Iterable<Value> = []): TypeNamed[] {
  const found = new Set<TypeNamed>()
  const add = (t: Type) => {
    for (const named of namedTypesOf(t)) found.add(named)
  }
  for (const t of types) add(t)
  const walk = (v: Value, depth: number) => {
    if (depth > MAX_DEPTH) return
    switch (v.kind) {
      case "type":
        add(v.value)
        break
      case "super":
        add(v.subtype)
        walk(v.value, depth + 1)
        break
      case "record":
        for (const f of v.values.slice(0, MAX_ELEMS)) walk(f, depth + 1)
        break
      case "array":
      case "set":
        for (const item of v.items.slice(0, MAX_ELEMS)) walk(item, depth + 1)
        break
      case "map":
        for (const [, item] of v.entries.slice(0, MAX_ELEMS)) walk(item, depth + 1)
        break
      case "union":
      case "error":
        walk(v.value, depth + 1)
        break
      case "option":
        if (v.value) walk(v.value, depth + 1)
        break
    }
  }
  for (const v of values) walk(v, 0)
  return sortTypes([...found])
}

function sortTypes(types: TypeNamed[]): TypeNamed[] {
  // Types with the same name stay in the order they were found.
  return types.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

export interface TypeExplorerOptions {
  /** Called when the pane is opened or closed by the user. */
  onToggle?: (open: boolean) => void
}

export class TypeExplorer {
  /** The pane: a title bar and, when it's open, the list of types. */
  readonly el: HTMLElement
  private bar: HTMLButtonElement
  private body: HTMLElement
  private count: HTMLElement
  private empty: HTMLElement
  private list: InspectorView
  private types: TypeNamed[] = []
  private onToggle: ((open: boolean) => void) | undefined

  /**
   * el is the pane's element.  It has a title bar with the button that opens
   * and closes the pane (.types-toggle), an element for the count
   * (.types-count), and buttons that expand and collapse the definitions
   * (.types-expand and .types-collapse), and it has the body (.types-body).
   */
  constructor(el: HTMLElement, opts: TypeExplorerOptions = {}) {
    this.el = el
    this.onToggle = opts.onToggle
    this.bar = el.querySelector<HTMLButtonElement>(".types-toggle")!
    this.body = el.querySelector<HTMLElement>(".types-body")!
    this.count = el.querySelector<HTMLElement>(".types-count")!
    // A name in a definition goes to that type's own definition.
    this.list = new InspectorView({ onType: (t) => this.show(t) })
    this.empty = document.createElement("p")
    this.empty.className = "types-empty"
    this.empty.textContent = "These results have no named types."
    this.body.append(this.list.el, this.empty)
    this.bar.addEventListener("click", () => {
      this.open = !this.open
      this.onToggle?.(this.open)
    })
    el.querySelector(".types-expand")!.addEventListener("click", () => this.list.expandTop())
    el.querySelector(".types-collapse")!.addEventListener("click", () => {
      this.list.collapseAll()
      // collapseAll is also how the inspector is told to open later values
      // collapsed, which doesn't apply to a list of types.
      this.list.collapsed = false
    })
    this.open = false
  }

  get open(): boolean {
    return !this.body.hidden
  }

  set open(open: boolean) {
    this.body.hidden = !open
    this.el.classList.toggle("open", open)
    this.bar.setAttribute("aria-expanded", String(open))
  }

  /** Lists types, which collectNamedTypes gathers from results. */
  setTypes(types: readonly TypeNamed[]) {
    this.types = [...types]
    this.update()
  }

  private update() {
    const n = this.types.length
    this.count.textContent = n === 0 ? "no named types" : `${n.toLocaleString()} named type${n === 1 ? "" : "s"}`
    this.el.classList.toggle("none", n === 0)
    this.list.el.hidden = n === 0
    this.empty.hidden = n > 0
    this.list.setTypes(this.types)
  }

  /** Opens the pane with type's definition in view, opened and highlighted. */
  show(type: TypeNamed) {
    let i = this.types.indexOf(type)
    if (i < 0) {
      // A type that isn't in the results' own types, e.g., one inside a
      // type value past those that were looked at.
      this.types = sortTypes([...this.types, type])
      this.update()
      i = this.types.indexOf(type)
    }
    if (!this.open) {
      this.open = true
      this.onToggle?.(true)
    }
    // The list has no size until the pane has been laid out.
    requestAnimationFrame(() => this.list.reveal(i))
  }
}
