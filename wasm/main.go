//go:build js && wasm

// Command main is the SuperDB query engine of SuperLens compiled to
// WebAssembly.  It is built from inside the super repo (see
// scripts/build-wasm.sh) so it compiles against that checkout of SuperDB.
//
// It exposes these functions to JavaScript through golang-wasm:
//
//	setInputs(inputs)
//	run({program, inputs, useLoaded, inputFormat, outputFormat, limit, superfused}) -> Promise
//	version() -> string
//
// inputs is an array of {name, size, read} where read(offset, length)
// synchronously returns a Uint8Array with the length bytes of the file at
// offset (e.g., using FileReaderSync in a worker).  The engine
// reads each file through read as queries need it, so files don't have to
// fit in its memory.  setInputs keeps the inputs so later queries with
// useLoaded set can run over them.  Each input is registered under its name so a query can refer
// to it (e.g., from 'data.json').  When the query doesn't begin with from,
// all of the inputs are scanned.  For BSUP output, run
// resolves to a Uint8Array; for other formats, to a string.  If limit is
// positive, output stops after (about) limit values and a QueryWarning
// control message says so.
//
// For compatibility with super's book playground, a string input field is
// also accepted.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"runtime/debug"
	"strings"
	"syscall/js"

	"github.com/superdb/super"
	"github.com/superdb/super/api"
	"github.com/superdb/super/api/queryio"
	"github.com/superdb/super/compiler"
	"github.com/superdb/super/compiler/ast"
	"github.com/superdb/super/compiler/parser"
	"github.com/superdb/super/pkg/storage"
	"github.com/superdb/super/runtime"
	"github.com/superdb/super/runtime/exec"
	"github.com/superdb/super/runtime/expr"
	"github.com/superdb/super/sio"
	"github.com/superdb/super/sio/anyio"
	"github.com/superdb/super/vector"
	"github.com/superdb/super/vector/vio"
	"github.com/teamortix/golang-wasm/wasm"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "unknown"

// loaded holds the inputs from the last call to setInputs.
var loaded = struct {
	engine *storage.InternalEngine
	paths  []string
}{engine: storage.NewInternalEngine()}

func main() {
	wasm.Expose("setInputs", setInputs)
	wasm.Expose("run", run)
	wasm.Expose("version", func() (string, error) { return version, nil })
	wasm.Ready()
	select {}
}

type input struct {
	Name string   `wasm:"name"`
	Size js.Value `wasm:"size"`
	Read js.Value `wasm:"read"`
}

type opts struct {
	Program      string   `wasm:"program"`
	Input        js.Value `wasm:"input"`
	Inputs       []input  `wasm:"inputs"`
	UseLoaded    bool     `wasm:"useLoaded"`
	InputFormat  string   `wasm:"inputFormat"`
	OutputFormat string   `wasm:"outputFormat"`
	Limit        int      `wasm:"limit"`
	// Superfused keeps super values in the output.  By default they are
	// defused, as the super command does.
	Superfused bool `wasm:"superfused"`
}

func run(o opts) wasm.Promise {
	return wasm.NewPromise(func() (result any, err error) {
		defer func() {
			if r := recover(); r != nil {
				err = fmt.Errorf("panic: %+v\n\n%s", r, debug.Stack())
			}
		}()
		eng, paths := loaded.engine, loaded.paths
		if !o.UseLoaded {
			if eng, paths, err = loadInputs(o.Inputs, o.Input); err != nil {
				return nil, err
			}
		}
		if o.OutputFormat == "" {
			o.OutputFormat = "bsup"
		}
		out, compileErr, err := runQuery(o, eng, paths, true)
		if compileErr && len(paths) > 0 && strings.Contains(err.Error(), "parent") {
			// The query names its own sources (e.g., in a SQL FROM
			// clause), which can't be combined with the implied scan of
			// the inputs, so run it without the scan.  Any other error is
			// the query's or an input's, and running the query without
			// the inputs would only run it over the single null that
			// starts a query with no input, which hides the error.
			out, _, err = runQuery(o, eng, paths, false)
		}
		if err != nil {
			return nil, err
		}
		if o.OutputFormat == "bsup" || o.OutputFormat == "parquet" || o.OutputFormat == "arrows" {
			b := js.Global().Get("Uint8Array").New(len(out))
			js.CopyBytesToJS(b, out)
			return b, nil
		}
		return string(out), nil
	})
}

func setInputs(inputs []input) (int, error) {
	eng, paths, err := loadInputs(inputs, js.Undefined())
	if err != nil {
		return 0, err
	}
	loaded.engine, loaded.paths = eng, paths
	return len(paths), nil
}

func loadInputs(inputs []input, text js.Value) (*storage.InternalEngine, []string, error) {
	eng := storage.NewInternalEngine()
	var paths []string
	seen := map[string]bool{}
	for _, in := range inputs {
		if in.Read.Type() != js.TypeFunction || in.Size.Type() != js.TypeNumber {
			return nil, nil, fmt.Errorf("input %q: needs a read function and a size", in.Name)
		}
		size, read := int64(in.Size.Int()), in.Read
		path, err := uniquePath(in.Name, seen)
		if err != nil {
			return nil, nil, err
		}
		eng.AddOpenFunc(path, func() (storage.Reader, error) {
			return &fileReader{size: size, read: read}, nil
		})
		paths = append(paths, path)
	}
	if text.Type() == js.TypeString {
		if s := text.String(); strings.TrimSpace(s) != "" {
			path, err := uniquePath("input", seen)
			if err != nil {
				return nil, nil, err
			}
			eng.AddBytes(path, []byte(s))
			paths = append(paths, path)
		}
	}
	return eng, paths, nil
}

// fileReader reads a file with a JavaScript read function (see the package
// comment), so its contents never have to be held in Go's memory.  Parquet
// and BSUP need ReadAt and Seek.  Formats that are read from start to end
// can ask for a few KB at a time, so Read asks for more and keeps the rest,
// since each call to read has a cost.
type fileReader struct {
	size  int64
	read  js.Value
	off   int64  // position of the next Read
	ahead []byte // allocated on the first Read
	buf   []byte // unread part of ahead, which starts at off
}

const readAhead = 1 << 20

func (f *fileReader) ReadAt(b []byte, off int64) (n int, err error) {
	if off < 0 {
		return 0, errors.New("negative offset")
	}
	if off >= f.size {
		return 0, io.EOF
	}
	want := len(b)
	b = b[:min(int64(want), f.size-off)]
	defer func() {
		if r := recover(); r != nil {
			n, err = 0, readError(r)
		}
	}()
	n = js.CopyBytesToGo(b, f.read.Invoke(off, len(b)))
	if n < len(b) {
		return n, errors.New("the browser returned less of this file than it should have; if it has changed since it was opened, open it again")
	}
	if n < want {
		return n, io.EOF
	}
	return n, nil
}

// readError is the error for an exception thrown by a read function.
func readError(r any) error {
	e, ok := r.(js.Error)
	if !ok {
		return fmt.Errorf("couldn't read this file: %v", r)
	}
	// The browser throws a NotReadableError when the file has changed
	// since it was opened.
	if e.Get("name").String() == "NotReadableError" {
		return errors.New("the browser can no longer read this file; if it has changed since it was opened, open it again")
	}
	return fmt.Errorf("the browser couldn't read this file: %s", e.Get("message").String())
}

func (f *fileReader) Read(b []byte) (int, error) {
	if len(f.buf) == 0 {
		if f.ahead == nil {
			f.ahead = make([]byte, min(readAhead, f.size))
		}
		n, err := f.ReadAt(f.ahead, f.off)
		if n == 0 || (err != nil && err != io.EOF) {
			return 0, err
		}
		f.buf = f.ahead[:n]
	}
	n := copy(b, f.buf)
	f.buf = f.buf[n:]
	f.off += int64(n)
	return n, nil
}

func (f *fileReader) Seek(offset int64, whence int) (int64, error) {
	switch whence {
	case io.SeekStart:
	case io.SeekCurrent:
		offset += f.off
	case io.SeekEnd:
		offset += f.size
	default:
		return 0, errors.New("invalid whence")
	}
	if offset < 0 {
		return 0, errors.New("negative position")
	}
	f.off, f.buf = offset, nil
	return offset, nil
}

func (f *fileReader) Close() error { return nil }

// uniquePath returns the path under which to register a file so that a
// query naming the file (e.g., from 'data.json') finds it.  This is the
// file's URI as the storage layer resolves it, made unique among the inputs.
func uniquePath(name string, seen map[string]bool) (string, error) {
	name = strings.TrimLeft(strings.ReplaceAll(name, "\\", "/"), "/")
	if name == "" {
		name = "input"
	}
	for k := 1; ; k++ {
		candidate := name
		if k > 1 {
			// Number the name before its extension, which decides its
			// format (e.g., "data (2).json.gz").
			stem := strings.TrimSuffix(name, ".gz")
			ext := path.Ext(stem) + name[len(stem):]
			candidate = fmt.Sprintf("%s (%d)%s", name[:len(name)-len(ext)], k, ext)
		}
		u, err := storage.ParseURI(candidate)
		if err != nil {
			return "", fmt.Errorf("input %q: %w", name, err)
		}
		if p := u.String(); !seen[p] {
			seen[p] = true
			return p, nil
		}
	}
}

// jsonBatchValues is the most values the JSON reader puts in a batch.  With
// super's default of 10,240, a batch of large records (GitHub Archive events
// average 20 KB) takes more than 1 GB of the engine's 4 GB.  When a query
// asks for format auto, super also uses it as the most values in a batch
// from its row-based readers (e.g., CSV), whose batches are also limited to
// 512 KB.
const jsonBatchValues = 1024

// runQuery runs the query and returns its output.  compileErr is true if
// the query failed to parse or compile.
func runQuery(o opts, eng storage.Engine, paths []string, scan bool) ([]byte, bool, error) {
	parsed, err := parser.ParseText(o.Program)
	if err != nil {
		return nil, true, err
	}
	if scan && len(paths) > 0 && !startsWithFrom(parsed.Parsed()) {
		if parsed.Script() != nil {
			return nil, true, errors.New("a script of multiple statements must name its inputs (e.g., from 'file.json')")
		}
		parsed.PrependFileScan(paths)
	}
	env := exec.NewEnvironment(eng, nil)
	// The Format menu applies only to files whose extension doesn't imply a
	// format.
	env.DefaultFormat = o.InputFormat
	env.ReaderOpts.InputCap = jsonBatchValues
	ctx := context.Background()
	sctx := super.NewContext()
	query, err := runtime.CompileQuery(ctx, sctx, compiler.NewCompilerWithEnv(env), parsed)
	if err != nil {
		return nil, true, err
	}
	defer query.Pull(true)
	var buf bytes.Buffer
	w, err := newWriter(&buf, sctx, o.OutputFormat)
	if err != nil {
		return nil, false, err
	}
	var defuse *expr.SuperDefuse
	if !o.Superfused {
		defuse = expr.NewSuperDefuse(sctx)
	}
	var n int
	for {
		vec, err := query.Pull(false)
		if err != nil {
			w.Close()
			return nil, false, err
		}
		if vec == nil {
			break
		}
		if _, ok := vec.(*vector.Control); ok {
			continue
		}
		if vec, _ = vector.Unlabel(vec); vec == nil {
			continue
		}
		if defuse != nil {
			vec = defuse.Eval(vec)
		}
		if err := w.Push(vec); err != nil {
			w.Close()
			return nil, false, err
		}
		n += int(vec.Len())
		if o.Limit > 0 && n >= o.Limit {
			if cw, ok := w.(controlWriter); ok {
				msg := fmt.Sprintf("showing the first %d values; refine the query to see the rest", n)
				if err := cw.WriteControl(api.QueryWarning{Warning: msg}); err != nil {
					w.Close()
					return nil, false, err
				}
			}
			break
		}
	}
	if err := w.Close(); err != nil {
		return nil, false, err
	}
	return buf.Bytes(), false, nil
}

// startsWithFrom is true if a query begins with a from operator, in which case
// it names its own inputs.
func startsWithFrom(seq ast.Seq) bool {
	if len(seq) == 0 {
		return false
	}
	switch op := seq[0].(type) {
	case *ast.FromOp:
		return true
	case *ast.ScopeOp:
		return startsWithFrom(op.Body)
	}
	return false
}

type writer interface {
	vio.Pusher
	io.Closer
}

type controlWriter interface {
	WriteControl(any) error
}

// newWriter returns a writer for the output format.  BSUP output uses the
// service's query writer so it can carry control messages (e.g., warnings).
func newWriter(w io.Writer, sctx *super.Context, format string) (writer, error) {
	if format == "bsup" {
		return queryio.NewBSUPWriter(w), nil
	}
	return anyio.NewWriter(sctx, sio.NopCloser(w), anyio.WriterOpts{Format: format})
}
