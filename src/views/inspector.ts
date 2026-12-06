// The inspector: values as an expandable tree, like the inspector in zui.
// Type values expand too, into the fields and members of their types.

import type { TypeNamed } from "@superdb/super-ts"
import { kindClass, truncate } from "./cells.ts"
import { truncateSegs, type Seg } from "./segments.ts"
import { VirtualList } from "./virtual.ts"
import {
  TreeModel,
  holdsType,
  openSegs,
  typeTextSegs,
  typeTitle,
  valueTextSegs,
  valueTitle,
  type Row,
  type ValueSource,
} from "./tree.ts"

const ROW_HEIGHT = 22
const INDENT = 16
const MAX_PREVIEW = 400

/** Rows to show when results are first displayed. */
export const AUTO_EXPAND_BUDGET = 400

/**
 * After Expand all, each value is expanded when it scrolls into view, as
 * far as this many rows allow.
 */
const EXPAND_ALL_BUDGET = 20_000

export interface InspectorOptions {
  /**
   * Called when the name of a named type is clicked.  With it, the names
   * are shown as links.
   */
  onType?: (type: TypeNamed) => void
}

export class InspectorView {
  readonly el: HTMLElement
  private list: VirtualList
  private model = new TreeModel([])
  private onType: ((type: TypeNamed) => void) | undefined
  // The types of the names shown as links.
  private links = new WeakMap<Element, TypeNamed>()
  // A top-level item to highlight for a moment, and the timer that ends it.
  private flashed = -1
  private flashTimer = 0
  /**
   * Whether new values open collapsed.  expandAll and collapseAll set it, so
   * the last one used carries over to the next values.
   */
  collapsed = false
  // After Expand all, values expand as they scroll into view.  (Expanding
  // them all up front would mean decoding them all.)
  private expandingAll = false

  constructor(opts: InspectorOptions = {}) {
    this.onType = opts.onType
    this.list = new VirtualList({
      rowHeight: ROW_HEIGHT,
      render: (i) => this.renderRow(i),
      prepare: (first, last) => this.prepare(first, last),
      className: "inspector",
    })
    this.el = this.list.el
    this.el.addEventListener("click", (ev) => this.onClick(ev))
  }

  /** Shows values, expanded as far as budget rows allow unless collapsed is set. */
  setValues(source: ValueSource, budget = AUTO_EXPAND_BUDGET) {
    this.model = new TreeModel(source)
    this.expandingAll = false
    if (!this.collapsed) this.model.expandWithin(budget)
    this.list.scrollToTop()
    this.update()
  }

  /**
   * Shows the definitions of named types instead of values.  Each opens to
   * the fields or members of its type.
   */
  setTypes(types: readonly TypeNamed[]) {
    this.model = TreeModel.ofTypes(types)
    this.expandingAll = false
    this.flashed = -1
    this.list.scrollToTop()
    this.update()
  }

  /**
   * Brings top-level item i into view, opened if it opens, and highlights
   * it for a moment.
   */
  reveal(i: number) {
    const m = this.model
    if (!(i >= 0 && i < m.source.length)) return
    const path = String(i)
    const row = m.row(m.rowOf(i))
    if (row.kind !== "close" && row.kind !== "more" && row.expandable && !m.isExpanded(path)) m.toggle(path)
    this.flashed = i
    clearTimeout(this.flashTimer)
    this.flashTimer = window.setTimeout(() => {
      this.flashed = -1
      this.list.refresh()
    }, 1600)
    this.update()
    this.list.refresh()
    // Put the item at the top if it isn't all in view.
    const first = m.rowOf(i)
    const last = i + 1 < m.source.length ? m.rowOf(i + 1) : m.rowCount
    const h = this.list.rowHeight
    const scroller = this.list.scroller
    if (first * h < scroller.scrollTop || last * h > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = first * h
    }
  }

  expandAll() {
    this.collapsed = false
    this.expandingAll = true
    this.model.forgetExpandOnce()
    this.list.refresh()
  }

  /** Opens every top-level item one level, e.g., each type's definition. */
  expandTop() {
    this.expandingAll = false
    this.model.expandTop()
    this.update()
  }

  collapseAll() {
    this.collapsed = true
    this.expandingAll = false
    this.model.collapseAll()
    this.update()
  }

  private update() {
    this.list.setCount(this.model.rowCount)
  }

  // prepare expands the values about to be shown after Expand all.  The row
  // at the top of the view stays put, so values that expand, including the
  // one it's in, don't move what's being looked at.
  private prepare(first: number, last: number): boolean {
    if (!this.expandingAll || last <= first) return false
    const m = this.model
    const h = this.list.rowHeight
    const scroller = this.list.scroller
    const topRow = Math.floor(scroller.scrollTop / h)
    const anchor = topRow < m.rowCount ? { item: m.locate(topRow).item, path: m.row(topRow).path } : undefined
    const from = m.locate(first).item
    const to = m.locate(Math.min(last, m.rowCount) - 1).item
    if (!m.expandOnce(from, to, EXPAND_ALL_BUDGET)) return false
    this.list.resize(m.rowCount)
    if (anchor) {
      const row = m.rowOfPath(anchor.item, anchor.path) ?? m.rowOf(anchor.item)
      scroller.scrollTop = row * h + (scroller.scrollTop % h)
    }
    return true
  }

  private onClick(ev: MouseEvent) {
    const target = (ev.target as HTMLElement).closest<HTMLElement>("[data-row]")
    if (!target) return
    const index = Number(target.dataset.row)
    if (!(index < this.model.rowCount)) return
    const row = this.model.row(index)
    const link = (ev.target as HTMLElement).closest(".tname")
    const type = link ? this.links.get(link) : undefined
    // The name on the row that defines the type opens and closes the row,
    // as the rest of the row does.
    if (type && this.onType && !(row.kind === "type" && row.define && row.type === type)) {
      this.onType(type)
      return
    }
    if ((row.kind === "value" || row.kind === "type") && row.expandable) {
      // Don't collapse when the user is selecting text.
      if (window.getSelection()?.toString()) return
      this.model.toggle(row.path)
      this.update()
    } else if (row.kind === "more") {
      this.model.showMore(row.parent)
      this.update()
    }
  }

  private renderRow(i: number): HTMLElement {
    const row: Row = this.model.row(i)
    const el = document.createElement("div")
    el.className = "irow"
    el.dataset.row = String(i)
    el.style.paddingLeft = `${8 + row.depth * INDENT}px`
    if (this.flashed >= 0 && this.model.locate(i).item === this.flashed) el.classList.add("flash")
    switch (row.kind) {
      case "value":
      case "type": {
        const toggle = document.createElement("span")
        toggle.className = "toggle"
        toggle.textContent = row.expandable ? (row.expanded ? "▾" : "▸") : ""
        el.append(toggle)
        if (row.expandable) el.classList.add("expandable")
        if (row.key !== undefined) {
          const key = document.createElement("span")
          key.className = "key"
          key.textContent = row.key
          el.append(key, ": ")
        }
        const val = document.createElement("span")
        if (row.kind === "type") {
          // Every part of a type, brackets included, is in the type color.
          val.className = "k-type"
          this.fill(val, row.expanded ? openSegs(row) : typeTextSegs(row))
          el.title = row.expandable ? "" : truncate(typeTitle(row), 2000)
        } else {
          const ofType = holdsType(row.value)
          if (row.expanded) {
            val.className = ofType ? "k-type" : "punct"
            this.fill(val, openSegs(row))
          } else {
            val.className = row.expandable && !ofType ? "k-container" : kindClass(row.value)
            this.fill(val, valueTextSegs(row))
          }
          el.title = row.expandable ? "" : truncate(valueTitle(row.value), 2000)
        }
        el.append(val)
        break
      }
      case "close": {
        const toggle = document.createElement("span")
        toggle.className = "toggle"
        const t = document.createElement("span")
        t.className = row.ofType ? "k-type" : "punct"
        this.fill(t, row.segs)
        el.append(toggle, t)
        break
      }
      case "more": {
        const btn = document.createElement("button")
        btn.className = "more"
        const n = Math.min(row.total - row.shown, 200)
        btn.textContent = `… show ${n.toLocaleString()} more (${row.shown.toLocaleString()} of ${row.total.toLocaleString()})`
        el.append(btn)
        break
      }
    }
    return el
  }

  // fill sets el's text to segs, cut to the longest a row shows, with the
  // names of named types as links if clicking them does something.
  private fill(el: HTMLElement, segs: readonly Seg[]) {
    for (const seg of truncateSegs(segs, MAX_PREVIEW)) {
      if (typeof seg === "string" || !this.onType) {
        el.append(typeof seg === "string" ? seg : seg.text)
        continue
      }
      const a = document.createElement("span")
      a.className = "tname"
      a.setAttribute("role", "link")
      a.textContent = seg.text
      this.links.set(a, seg.type)
      el.append(a)
    }
  }
}
