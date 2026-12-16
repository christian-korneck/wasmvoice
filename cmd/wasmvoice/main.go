// wasmvoice serves the site, built into the executable, on 127.0.0.1 with the headers that
// cross-origin isolation needs. Started by systemd socket activation, it stops after an idle time.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path"
	"regexp"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coreos/go-systemd/v22/activation"
	"github.com/coreos/go-systemd/v22/daemon"

	"wasmvoice"
)

// The content types of tools/serve.mjs; any other file is application/octet-stream.
var types = map[string]string{
	".html": "text/html; charset=utf-8",
	".js":   "text/javascript; charset=utf-8",
	".mjs":  "text/javascript; charset=utf-8",
	".css":  "text/css; charset=utf-8",
	".json": "application/json",
	".wasm": "application/wasm",
	".txt":  "text/plain; charset=utf-8",
	".svg":  "image/svg+xml",
	".png":  "image/png",
	".m4a":  "audio/mp4",
}

const mirrorPrefix = "/hf-mirror/"

var closedRange = regexp.MustCompile(`^bytes=(\d+)-(\d+)$`)

// newHandler serves root, and mirror (when not nil) under /hf-mirror/.
func newHandler(root, mirror fs.FS) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cross-Origin-Opener-Policy", "same-origin")
		h.Set("Cross-Origin-Embedder-Policy", "require-corp")
		h.Set("Cross-Origin-Resource-Policy", "cross-origin")
		h.Set("Cache-Control", "no-store")

		// The raw URL may hold ".." that parsing removes; refuse it before that.
		raw, _, _ := strings.Cut(r.RequestURI, "?")
		for _, segment := range strings.Split(raw, "/") {
			if segment == ".." {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		}

		base, p := root, r.URL.Path
		if mirror != nil && strings.HasPrefix(p, mirrorPrefix) {
			base, p = mirror, strings.TrimPrefix(p, "/hf-mirror")
		}
		// A cleaned rooted path cannot leave its folder.
		name := strings.TrimPrefix(path.Clean("/"+p), "/")
		if name == "" {
			name = "."
		}

		f, st, err := open(base, name)
		if err == nil && st.IsDir() {
			f.Close()
			name = path.Join(name, "index.html")
			f, st, err = open(base, name)
		}
		if err != nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		defer f.Close()
		content, ok := f.(io.ReadSeeker)
		if !st.Mode().IsRegular() || !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}

		contentType, known := types[path.Ext(name)]
		if !known {
			contentType = "application/octet-stream"
		}
		h.Set("Content-Type", contentType)
		// A range whose end is before its start is invalid, so it is ignored (RFC 9110 14.2): the whole file.
		if m := closedRange.FindStringSubmatch(r.Header.Get("Range")); m != nil {
			start, _ := strconv.ParseUint(m[1], 10, 64)
			end, _ := strconv.ParseUint(m[2], 10, 64)
			if end < start {
				r.Header.Del("Range")
			}
		}
		http.ServeContent(w, r, name, time.Time{}, content)
	})
}

func open(base fs.FS, name string) (fs.File, fs.FileInfo, error) {
	f, err := base.Open(name)
	if err != nil {
		return nil, nil, err
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, st, nil
}

// activity counts the requests in work and signals each start and end to the idle timer.
type activity struct {
	active atomic.Int64
	ping   chan struct{}
}

func newActivity() *activity { return &activity{ping: make(chan struct{}, 1)} }

// poke never blocks: one pending token already says that something happened.
func (a *activity) poke() {
	select {
	case a.ping <- struct{}{}:
	default:
	}
}

func recordActivity(next http.Handler, a *activity) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.active.Add(1)
		a.poke()
		defer func() {
			a.active.Add(-1)
			a.poke()
		}()
		next.ServeHTTP(w, r)
	})
}

// waitForShutdown returns why the server stops: a signal, or (when idleStop) no request for the idle time
// while none is in work. One goroutine owns the timer, so a reset and the expiry cannot race.
func waitForShutdown(a *activity, idle time.Duration, idleStop bool, stop <-chan os.Signal) string {
	if !idleStop {
		log.Print("idle stop off; running until signalled")
		return fmt.Sprintf("received signal %s, shutting down", <-stop)
	}
	timer := time.NewTimer(idle)
	defer timer.Stop()
	for {
		select {
		case <-a.ping:
			timer.Reset(idle)
		case <-timer.C:
			if a.active.Load() > 0 {
				timer.Reset(idle)
				continue
			}
			return fmt.Sprintf("idle for %s, shutting down", idle)
		case sig := <-stop:
			return fmt.Sprintf("received signal %s, shutting down", sig)
		}
	}
}

// listen takes the socket that systemd passed (activated is true), else listens on addr itself.
func listen(addr string) (ln net.Listener, activated bool, err error) {
	listeners, err := activation.Listeners()
	if err != nil {
		return nil, false, fmt.Errorf("activation listeners: %w", err)
	}
	switch {
	case len(listeners) == 1 && listeners[0] != nil:
		log.Print("using systemd socket activation")
		return listeners[0], true, nil
	case len(listeners) > 1:
		return nil, false, fmt.Errorf("expected 1 socket-activated listener, got %d", len(listeners))
	default:
		log.Printf("no socket activation; listening on %s", addr)
		ln, err := net.Listen("tcp", addr)
		return ln, false, err
	}
}

// dirFS is a folder on disk; a symlink in it cannot lead outside it.
func dirFS(dir string) (fs.FS, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	return root.FS(), nil
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8590", "the address to listen on without socket activation")
	mirror := flag.String("mirror", "", "a folder served at /hf-mirror/")
	dir := flag.String("dir", "", "serve this folder instead of the built-in site (for example .deploy/site)")
	idle := flag.Duration("idle", 3*time.Minute, "with socket activation, stop after this time without a request")
	install := flag.Bool("install-systemd", false, "install this executable to ~/.local/bin and a socket-activated systemd user service with these flags, then exit")
	uninstall := flag.Bool("uninstall-systemd", false, "stop and remove the systemd user service and socket (the executable in ~/.local/bin stays), then exit")
	flag.Parse()
	if flag.NArg() > 0 {
		fmt.Fprintf(os.Stderr, "unexpected argument %q\n", flag.Arg(0))
		flag.Usage()
		os.Exit(2)
	}
	if *install && *uninstall {
		fmt.Fprintln(os.Stderr, "--install-systemd and --uninstall-systemd cannot go together")
		os.Exit(2)
	}
	if *install || *uninstall {
		if err := runInstall(*uninstall, *addr, *idle, *mirror, *dir); err != nil {
			fmt.Fprintf(os.Stderr, "wasmvoice: %v\n", err)
			os.Exit(1)
		}
		return
	}

	root, err := fs.Sub(wasmvoice.Site, "site")
	if *dir != "" {
		root, err = dirFS(*dir)
	}
	if err != nil {
		log.Fatalf("site: %v", err)
	}
	var mirrorFS fs.FS
	if *mirror != "" {
		if mirrorFS, err = dirFS(*mirror); err != nil {
			log.Fatalf("mirror: %v", err)
		}
	}

	ln, activated, err := listen(*addr)
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	act := newActivity()
	srv := &http.Server{Handler: recordActivity(newHandler(root, mirrorFS), act), ReadHeaderTimeout: 10 * time.Second}

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)

	// Without systemd there is no notify socket; the error is ignored.
	daemon.SdNotify(false, daemon.SdNotifyReady)
	go func() {
		log.Printf("wasmvoice: http://%s/", ln.Addr())
		if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("serve: %v", err)
		}
	}()

	log.Print(waitForShutdown(act, *idle, activated, stop))
	daemon.SdNotify(false, daemon.SdNotifyStopping)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := srv.Shutdown(ctx); err != nil {
		log.Printf("shutdown: %v", err)
	}
}
