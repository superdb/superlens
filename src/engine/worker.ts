// The engine worker runs SuperDB (compiled to WebAssembly) off the main
// thread so a long query doesn't freeze the page.  The engine reads files
// here, in the browser, a piece at a time as queries need them; nothing is
// sent over the network.  The only fetches are for the engine itself
// (super.wasm and superdb_wasm.js), from the same site as the app.

import type { FromWorker, ToWorker } from "./protocol.ts"

interface Input {
  name: string
  size: number
  /** Returns the length bytes of the file at offset. */
  read(offset: number, length: number): Uint8Array
}

// FileReaderSync is only in workers, and tsconfig uses the DOM library.
declare const FileReaderSync: { new (): { readAsArrayBuffer(blob: Blob): ArrayBuffer } }

/** The parts of superdb_wasm.js (see crates/superdb-wasm in super) used here. */
interface SuperWasm {
  default(options: { module_or_path: WebAssembly.Module }): Promise<unknown>
  setInputs(inputs: Input[]): number
  run(args: {
    program: string
    useLoaded: boolean
    inputFormat: string
    outputFormat: string
    limit: number
    superfused?: boolean
  }): Promise<Uint8Array<ArrayBuffer> | string>
  version(): string
}

let api: SuperWasm | undefined

// The engine calls this with a panic's message ("panic: ...") before the
// panic ends it.  It's kept so the app can show it for a bug report.
let panicked = ""
;(globalThis as { __superdb_panic__?: (message: string) => void }).__superdb_panic__ = (message) => {
  panicked = message
  console.error(message)
}

// failed reports an error from a request.  When a query ends the engine by
// running out of memory or panicking, superdb_wasm.js throws an error whose
// cause is the WebAssembly error that ended it.  A query's own errors have
// no cause.
function failed(id: number, e: unknown) {
  const message = errorMessage(e)
  if (e instanceof Error && e.cause instanceof WebAssembly.RuntimeError) {
    // Running out of memory doesn't panic, except when asking for more than
    // 2 GB at once ("capacity overflow") or for more stack ("unable to
    // allocate stack").  Any other panic is a bug, even if superdb_wasm.js
    // says "out of memory", as it does for any crash when the engine has
    // nearly 4 GB, which an earlier query may have used.
    const outOfMemory = panicked
      ? /capacity overflow|unable to allocate stack/.test(panicked)
      : message.startsWith("out of memory")
    post({ type: "crashed", id, outOfMemory, output: panicked || message })
  } else {
    post({ type: "error", id, message })
  }
}

function post(msg: FromWorker, transfer: Transferable[] = []) {
  ;(self as unknown as Worker).postMessage(msg, transfer)
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

async function fetchWithProgress(url: string): Promise<Uint8Array<ArrayBuffer>> {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`can't load ${url}: ${res.status} ${res.statusText}`)
  // When the response is compressed, Content-Length is the compressed size,
  // so use the uncompressed size if the server says what it is (as
  // scripts/serve.mjs does) and otherwise show indeterminate progress.
  const encoded = res.headers.get("Content-Encoding")
  const total = Number(
    res.headers.get("X-Uncompressed-Length") ?? (encoded ? 0 : (res.headers.get("Content-Length") ?? 0)),
  )
  if (!res.body) return new Uint8Array(await res.arrayBuffer())
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let last = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    const now = Date.now()
    if (now - last > 50) {
      post({ type: "progress", loaded, total })
      last = now
    }
  }
  post({ type: "progress", loaded, total: Math.max(total, loaded) })
  const out = new Uint8Array(loaded)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

// load loads both of the engine's files, which must come from the same build.
// So a replacement worker (after a query is stopped) isn't given the module an
// earlier one compiled: the site may have a new build by then.  Loading it
// again takes little time when the browser has it cached.
async function load(req: Extract<ToWorker, { type: "load" }>) {
  const engine: SuperWasm = await import(req.glueURL)
  const module = await WebAssembly.compile(await fetchWithProgress(req.wasmURL))
  await engine.default({ module_or_path: module })
  api = engine
  post({ type: "ready", version: engine.version() })
}

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const req = ev.data
  panicked = ""
  switch (req.type) {
    case "load":
      try {
        await load(req)
      } catch (e) {
        post({ type: "load-error", message: errorMessage(e) })
      }
      return
    case "inputs": {
      // The engine reads each file in pieces, synchronously, so a file
      // doesn't have to fit in its memory (or in an ArrayBuffer).
      const reader = new FileReaderSync()
      const inputs: Input[] = req.files.map((f) => ({
        name: f.name,
        size: f.size,
        read: (offset, length) => new Uint8Array(reader.readAsArrayBuffer(f.slice(offset, offset + length))),
      }))
      // Reading a byte of each file now reports one that can't be read
      // (e.g., a folder) when it's opened, not at the next query.
      for (const f of req.files) {
        try {
          reader.readAsArrayBuffer(f.slice(0, 1))
        } catch (e) {
          post({ type: "error", id: req.id, message: `${f.name}: ${errorMessage(e)}` })
          return
        }
      }
      try {
        api!.setInputs(inputs)
        post({ type: "inputs-done", id: req.id })
      } catch (e) {
        failed(req.id, e)
      }
      return
    }
    case "run":
      try {
        const start = performance.now()
        const out = await api!.run({
          program: req.program,
          useLoaded: true,
          inputFormat: req.format,
          outputFormat: "bsup",
          limit: req.limit,
          // Super values aren't defused here.  The app defuses the ones it shows,
          // which takes far less memory than defusing them all here,
          // especially when values have many different types.
          superfused: true,
        })
        if (typeof out === "string") throw new Error("engine returned text instead of BSUP")
        post({ type: "result", id: req.id, bsup: out, elapsedMs: performance.now() - start }, [out.buffer])
      } catch (e) {
        failed(req.id, e)
      }
      return
    case "export":
      try {
        const out = await api!.run({
          program: req.program,
          useLoaded: true,
          inputFormat: req.format,
          outputFormat: req.outputFormat,
          limit: 0,
          superfused: req.superfused,
        })
        post({ type: "exported", id: req.id, output: out }, typeof out === "string" ? [] : [out.buffer])
      } catch (e) {
        failed(req.id, e)
      }
      return
  }
}
