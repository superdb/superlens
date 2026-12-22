// Messages between the app and the engine worker.

export interface LoadRequest {
  type: "load"
  /** URL of superdb_wasm.js, the JavaScript that loads super.wasm. */
  glueURL: string
  /** URL of super.wasm. */
  wasmURL: string
}

export interface InputsRequest {
  type: "inputs"
  id: number
  files: File[]
}

export interface RunRequest {
  type: "run"
  id: number
  program: string
  format: string
  limit: number
}

/** Runs a query with no limit and returns its output in outputFormat. */
export interface ExportRequest {
  type: "export"
  id: number
  program: string
  format: string
  outputFormat: string
  /** Keeps super values instead of defusing them, as for BSUP. */
  superfused: boolean
}

export type ToWorker = LoadRequest | InputsRequest | RunRequest | ExportRequest

export type FromWorker =
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready"; version: string }
  | { type: "load-error"; message: string }
  | { type: "inputs-done"; id: number }
  | { type: "result"; id: number; bsup: Uint8Array<ArrayBuffer>; elapsedMs: number }
  // Text formats come back as a string and binary ones as bytes.
  | { type: "exported"; id: number; output: string | Uint8Array<ArrayBuffer> }
  | { type: "error"; id: number; message: string }
  // The request ended the engine.  output is what's known about why: a
  // panic's message or superdb_wasm.js's error.
  | { type: "crashed"; id: number; outOfMemory: boolean; output: string }
