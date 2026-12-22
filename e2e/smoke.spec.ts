// Smoke tests of a built SuperLens in a browser (npm run test:e2e).  They
// check that the page loads the engine under its content security policy,
// runs queries, shows results, and downloads and reopens them.  They're
// meant to catch a build that's broken, e.g., by a change in super or
// super-ts, before it's deployed.  The expected values are what super
// gives for the same queries.

import { readFileSync } from "node:fs"
import { expect, test, type Page } from "@playwright/test"

const SAMPLE_QUERY = "count() by type | sort count desc"
const SAMPLE_RESULTS = [
  '{type:"PushEvent",count:75}',
  '{type:"WatchEvent",count:39}',
  '{type:"PullRequestEvent",count:38}',
  '{type:"IssuesEvent",count:33}',
  '{type:"IssueCommentEvent",count:31}',
  '{type:"ForkEvent",count:14}',
  '{type:"CreateEvent",count:10}',
]

// Anything the page throws or logs as an error, such as a content security
// policy violation, fails the test.
let errors: string[] = []

async function open(page: Page) {
  await page.goto("./")
  await expect(page.locator("#engine-status")).toHaveText(/^SuperDB \S+ ready$/)
}

// Waits for a query to finish, failing with the page's message if it
// failed, and checks the status line (e.g., "7 values · 12 ms").
async function expectStatus(page: Page, status: RegExp) {
  const messages = page.locator("#messages")
  // Both match if a query that succeeds also shows a warning.
  await expect(page.locator("#status").filter({ hasText: status }).or(messages.filter({ hasText: /\S/ })).first()).toBeVisible()
  expect((await messages.innerText()).trim()).toBe("")
  await expect(page.locator("#status")).toHaveText(status)
}

async function supLines(page: Page) {
  await page.locator('.tabs [data-view="text"]').click()
  return page.locator(".tline")
}

async function download(page: Page, format: string) {
  await page.locator("#export-select").selectOption(format)
  const download = page.waitForEvent("download")
  await page.locator("#download-button").click()
  return download
}

test.beforeEach(async ({ page }) => {
  errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text())
  })
  await open(page)
})

test.afterEach(() => {
  expect(errors).toEqual([])
})

async function showTable(page: Page) {
  await page.locator('.tabs [data-view="table"]').click()
}

test("the sample data opens in the inspector and shows in the table", async ({ page }) => {
  await page.locator("#sample-button").click()
  await expect(page.locator("#query")).toHaveValue(SAMPLE_QUERY)
  await expectStatus(page, /^7 values · /)
  await expect(page.locator('.tabs [data-view="inspector"]')).toHaveClass(/\bactive\b/)
  await expect(page.locator("#view .inspector")).toContainText("PushEvent")
  await showTable(page)
  await expect(page.locator(".th:not(.index)")).toHaveText(["type", "count"])
  await expect(page.locator(".trow")).toHaveCount(7)
  await expect(page.locator(".trow").first()).toContainText("PushEvent")
  await expect(await supLines(page)).toHaveText(SAMPLE_RESULTS)
})

test("values of different shapes download as NDJSON", async ({ page }) => {
  const json = '{"a":1}\n{"b":"x"}\n{"a":2,"c":[1,"y"]}\n'
  await page.locator("#file-input").setInputFiles({ name: "mixed.json", mimeType: "application/json", buffer: Buffer.from(json) })
  await expectStatus(page, /^3 values · 3 shapes · /)
  await expect(await supLines(page)).toHaveText(["{a:1}", '{b:"x"}', '{a:2,c:[1,"y"]}'])
  const file = await download(page, "json")
  expect(file.suggestedFilename()).toBe("results.ndjson")
  expect(readFileSync(await file.path(), "utf8")).toBe(json)
})

// The Table shows results of one shape.  For more, it says how many there
// are, with the inspector beneath, and its fuse link gives them one shape.
test("the table says how many shapes there are, and fuse makes one", async ({ page }) => {
  const json = '{"a":1}\n{"b":"x"}\n{"a":2,"c":[1,"y"]}\n'
  await page.locator("#file-input").setInputFiles({ name: "mixed.json", mimeType: "application/json", buffer: Buffer.from(json) })
  await expectStatus(page, /^3 values · 3 shapes · /)
  await showTable(page)
  await expect(page.locator(".shapes-note")).toHaveText("3 Shapes — Filter or fuse to view results as one shape.")
  await expect(page.locator(".shapes .inspector")).toContainText('"x"')
  await expect(page.locator("#expand-button")).toBeVisible()
  await page.locator(".shapes-note button").click()
  await expect(page.locator("#query")).toHaveValue("fuse")
  await expectStatus(page, /^3 values · /)
  await expect(page.locator('.tabs [data-view="table"]')).toHaveClass(/\bactive\b/)
  await expect(page.locator(".th:not(.index)")).toHaveText(["a", "b", "c"])
  await expect(page.locator(".trow")).toHaveCount(3)
})

// The inspector under the note keeps its place when the Table is shown
// again, e.g., when a download finishes, and its type names open the Type
// Explorer, as on the Inspector tab.
test("the inspector under the table's note keeps its place and shows types", async ({ page }) => {
  const lines = ["type foo={a:int64}", "type bar={b:string}"]
  for (let i = 0; i < 100; i++) lines.push(`{a:${i}}::foo`, `{b:"x${i}"}::bar`)
  await page.locator("#file-input").setInputFiles({ name: "named.sup", mimeType: "text/plain", buffer: Buffer.from(lines.join("\n") + "\n") })
  await expectStatus(page, /^200 values · 2 shapes · /)
  await showTable(page)
  await expect(page.locator(".shapes-note")).toHaveText("2 Shapes — Filter or fuse to view results as one shape.")
  const inspector = page.locator(".shapes .inspector")
  const scrollTop = () => inspector.evaluate((el) => el.scrollTop)
  await inspector.evaluate((el) => (el.scrollTop = 1000))
  await showTable(page)
  expect(await scrollTop()).toBe(1000)
  await download(page, "json")
  await expect(page.locator("#download-button")).toBeEnabled()
  expect(await scrollTop()).toBe(1000)
  const types = page.locator("#type-explorer")
  await expect(types).toBeVisible()
  await expect(types).not.toHaveClass(/\bopen\b/)
  await inspector.locator(".tname").first().click()
  await expect(types).toHaveClass(/\bopen\b/)
  await expect(types).toContainText("foo")
})

// For results of more values than the status line samples, the engine
// counts the shapes.  The columns are those of the results' own shape, not
// of every shape in the file.
test("the table counts the shapes of a big result", async ({ page }) => {
  const lines: string[] = []
  for (let i = 0; i < 250; i++) lines.push(`{"a":${i}}`)
  for (let i = 0; i < 250; i++) lines.push(`{"b":"x${i}"}`)
  await page.locator("#file-input").setInputFiles({
    name: "big.json",
    mimeType: "application/json",
    buffer: Buffer.from(lines.join("\n") + "\n"),
  })
  await expectStatus(page, /^500 values · /)
  await showTable(page)
  await expect(page.locator(".shapes-note")).toHaveText("2 Shapes — Filter or fuse to view results as one shape.")
  await page.locator("#query").fill("head 250")
  await page.locator("#query").press("Enter")
  await expectStatus(page, /^250 values · /)
  await expect(page.locator(".th:not(.index)")).toHaveText(["a"])
  await expect(page.locator(".trow").first()).toContainText("0")
})

// When Show cuts the results off, the engine's warning about it is in their
// BSUP, so counting the shapes must leave it out.
test("the table counts the shapes of results that Show cut off", async ({ page }) => {
  await page.locator("#limit-select").selectOption("1000")
  const lines: string[] = []
  for (let i = 0; i < 750; i++) lines.push(`{"a":${i}}`, `{"b":"x${i}"}`)
  await page.locator("#file-input").setInputFiles({
    name: "cut.json",
    mimeType: "application/json",
    buffer: Buffer.from(lines.join("\n") + "\n"),
  })
  await expect(page.locator("#messages")).toContainText("showing the first")
  await showTable(page)
  await expect(page.locator(".shapes-note")).toHaveText("2 Shapes — Filter or fuse to view results as one shape.")
})

// Values that aren't records have no fields to be columns, so the Table
// shows them in the inspector, as zui did.
test("the table shows values that aren't records in the inspector", async ({ page }) => {
  await page.locator("#query").fill("values 1,2,3")
  await page.locator("#query").press("Enter")
  await expectStatus(page, /^3 values · /)
  await showTable(page)
  await expect(page.locator(".shapes .inspector")).toContainText("3")
  await expect(page.locator(".shapes-note")).toHaveCount(0)
  await expect(page.locator(".th")).toHaveCount(0)
})

// The view the user picks applies to later results but not after a reload.
test("a view sticks until the page is reloaded", async ({ page }) => {
  await page.locator("#sample-button").click()
  await expectStatus(page, /^7 values · /)
  await showTable(page)
  await page.locator("#query").fill("head 1")
  await page.locator("#query").press("Enter")
  await expectStatus(page, /^1 value · /)
  await expect(page.locator('.tabs [data-view="table"]')).toHaveClass(/\bactive\b/)
  await expect(page.locator(".trow")).toHaveCount(1)
  await page.reload()
  await expect(page.locator("#engine-status")).toHaveText(/^SuperDB \S+ ready$/)
  await expect(page.locator('.tabs [data-view="inspector"]')).toHaveClass(/\bactive\b/)
})

// Parquet is written by the engine's export and read back in pieces from
// the browser's File, so this checks both.
test("results downloaded as Parquet open again", async ({ page }) => {
  await page.locator("#sample-button").click()
  await expectStatus(page, /^7 values · /)
  const file = await download(page, "parquet")
  expect(file.suggestedFilename()).toBe("results.parquet")
  const parquet = readFileSync(await file.path())

  await open(page)
  await page.locator("#query").fill("")
  await page.locator("#file-input").setInputFiles({ name: "results.parquet", mimeType: "application/octet-stream", buffer: parquet })
  await expectStatus(page, /^7 values · /)
  await expect(await supLines(page)).toHaveText(SAMPLE_RESULTS)
})

test("a query error is shown", async ({ page }) => {
  await page.locator("#query").fill("count(")
  await page.locator("#query").press("Enter")
  await expect(page.locator("#messages")).toContainText("parse error")
})

// The engine reads a BSUP file's type from its super footer before it runs
// the query, so this checks that an error from reading a file at that point
// is shown rather than replaced by a result.
test("a file the engine can't read shows its error", async ({ page }) => {
  await page.locator("#sample-button").click()
  await expectStatus(page, /^7 values · /)
  const bsup = readFileSync(await (await download(page, "bsup")).path())
  // The last 8 bytes are the super footer's size.  Give the footer version
  // 63.0, which no super writes.
  const footer = bsup.length - Number(bsup.readBigUInt64LE(bsup.length - 8))
  expect(bsup.subarray(footer, footer + 4).toString()).toBe("SUPS")
  bsup[footer + 4] = 0
  bsup[footer + 5] = 63 << 2

  await open(page)
  await page.locator("#query").fill("")
  await page.locator("#file-input").setInputFiles({ name: "old.bsup", mimeType: "application/octet-stream", buffer: bsup })
  await expect(page.locator("#messages")).toContainText("/old.bsup: version mismatch")
  await expect(page.locator("#status")).toHaveText("")
})

// A query that names an open file in a SQL FROM clause runs on that file
// alone, so another open file that can't be read doesn't stop it.
test("a SQL query can name an open file", async ({ page }) => {
  await page.locator("#query").fill("SELECT count(*) AS c FROM 'a.json'")
  await page.locator("#file-input").setInputFiles([
    { name: "a.json", mimeType: "application/json", buffer: Buffer.from('{"x":1}\n{"x":2}\n') },
    { name: "bad.sup", mimeType: "text/plain", buffer: Buffer.from("{a:1} xyz\n") },
  ])
  await expectStatus(page, /^1 value · /)
  await expect(await supLines(page)).toHaveText(["{c:2}"])
})

// A file's extension decides its format, so a Format menu choice left from
// other files doesn't stop the sample or a BSUP file from opening.
test("the Format menu doesn't change how a file with a recognized extension is read", async ({ page }) => {
  await page.locator("#format-select").selectOption("bsup")
  await page.locator("#sample-button").click()
  await expectStatus(page, /^7 values · /)
  const bsup = readFileSync(await (await download(page, "bsup")).path())

  await open(page)
  await page.locator("#query").fill("count()")
  await page.locator("#format-select").selectOption("json")
  await page.locator("#file-input").setInputFiles([
    { name: "results.bsup", mimeType: "application/octet-stream", buffer: bsup },
    { name: "a.json", mimeType: "application/json", buffer: Buffer.from('{"x":1}\n{"x":2}\n') },
  ])
  await expect(await supLines(page)).toHaveText(["9"])
  await expectStatus(page, /^1 value · /)
})

// A file without a recognized extension is read in the format the Format
// menu says, and auto-detect detects it.  Files with a recognized extension
// opened with it are still read by their extension, even two of the same
// name.
test("a file without a recognized extension is read as the Format menu says", async ({ page }) => {
  await page.locator("#query").fill("aggregate count() by t:=typeof(this) | sort count")
  await page.locator("#file-input").setInputFiles({ name: "events", mimeType: "application/octet-stream", buffer: Buffer.from('{"x":1}\n{"x":2}\n') })
  await expect(await supLines(page)).toHaveText(["{t:<{x:int64}>,count:2}"])
  await page.locator("#format-select").selectOption("line")
  await expect(await supLines(page)).toHaveText(["{t:<string>,count:2}"])

  await page.locator("#file-input").setInputFiles([
    { name: "a.json", mimeType: "application/json", buffer: Buffer.from('{"x":3}\n') },
    { name: "a.json", mimeType: "application/json", buffer: Buffer.from('{"x":4}\n{"x":5}\n{"x":6}\n') },
  ])
  await expect(await supLines(page)).toHaveText(["{t:<string>,count:2}", "{t:<{x:int64}>,count:4}"])
})

// The engine is restarted after a query uses up its memory, with the same
// files open.
test("running out of memory shows advice, and the next query works", async ({ page }) => {
  await page.locator("#query").fill("count()")
  await page.locator("#file-input").setInputFiles({ name: "a.json", mimeType: "application/json", buffer: Buffer.from('{"x":1}\n{"x":2}\n') })
  await expectStatus(page, /^1 value · /)
  // Doubles a 1 KB string until it's 8 GB.
  await page.locator("#query").fill(`head 1 | values "${"x".repeat(1024)}" ${"| values this||this ".repeat(23)} | len(this)`)
  await page.locator("#query").press("Enter")
  await expect(page.locator("#messages")).toContainText("The query engine ran out of memory, so it was restarted.")
  await expect(page.locator("#messages")).not.toContainText("bug")
  errors = []
  await page.locator("#query").fill("sum(x)")
  await page.locator("#query").press("Enter")
  await expect(await supLines(page)).toHaveText(["3"])
  await expectStatus(page, /^1 value · /)
})

// panicOn makes a query fail the way superdb_wasm.js reports a panic when the
// engine has nearly 4 GB of memory.
async function panicOn(page: Page, query: string, panic: string) {
  await page.route("**/superdb_wasm.js", async (route) => {
    const response = await route.fetch()
    const body = (await response.text()).replace(
      "export function run(opts) {",
      `$&
      if (opts.program === ${JSON.stringify(query)}) {
        globalThis.__superdb_panic__(${JSON.stringify(panic)})
        const cause = new WebAssembly.RuntimeError("unreachable")
        return Promise.reject(new Error("out of memory (the engine had 3600 MB)", { cause }))
      }`,
    )
    await route.fulfill({ response, body })
  })
}

// It takes gigabytes of data to run out of memory just when the engine needs
// more stack.
test("running out of memory for the stack isn't called a bug", async ({ page }) => {
  await panicOn(page, "values crash", "panic: unable to allocate stack (at alloc_stack_restore_guard.rs:24)")
  await open(page)
  await page.locator("#query").fill("values crash")
  await page.locator("#query").press("Enter")
  await expect(page.locator("#messages")).toContainText("The query engine ran out of memory, so it was restarted.")
  await expect(page.locator("#messages")).not.toContainText("bug")
  errors = []
})

// No query is known to crash the engine.
test("an engine crash shows the panic for a bug report", async ({ page }) => {
  await panicOn(page, "values crash", "panic: test (at lib.rs:1)")
  const loads: string[] = []
  page.on("request", (r) => {
    if (/super\.wasm$|superdb_wasm\.js$/.test(r.url())) loads.push(r.url().replace(/.*\//, ""))
  })
  await open(page)
  await page.locator("#query").fill("values crash")
  await page.locator("#query").press("Enter")
  await expect(page.locator("#messages")).toContainText("The query engine crashed, so it was restarted. This is a bug in SuperDB.")
  await expect(page.locator("#messages summary")).toHaveText("panic: test (at lib.rs:1)")
  await expect(page.locator("#messages .copy-details")).toBeVisible()
  // The two files have to come from the same build, so the new engine loads
  // both of them again.
  await expect.poll(() => loads.sort()).toEqual(["super.wasm", "super.wasm", "superdb_wasm.js", "superdb_wasm.js"])
  await expect(page.locator("#engine-status")).toHaveText(/^SuperDB .* ready$/)
  errors = []
})
