package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/fstest"
	"time"
)

func testServer(t *testing.T) *httptest.Server {
	t.Helper()
	root := fstest.MapFS{
		"index.html":     {Data: []byte("<p>hi</p>")},
		"a.wasm":         {Data: []byte{0, 97, 115, 109}},
		"ten.bin":        {Data: []byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9}},
		"js/app.js":      {Data: []byte("export {};")},
		"lab/index.html": {Data: []byte("lab page")},
		"empty/x.txt":    {Data: []byte("x")},
	}
	mirror := fstest.MapFS{"a/b.bin": {Data: []byte("mirror")}}
	srv := httptest.NewServer(newHandler(root, mirror))
	t.Cleanup(srv.Close)
	return srv
}

func get(t *testing.T, url string, header map[string]string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	for k, v := range header {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res, string(body)
}

func TestIsolationHeadersOnEveryResponse(t *testing.T) {
	srv := testServer(t)
	for _, p := range []string{"/", "/missing"} {
		res, _ := get(t, srv.URL+p, nil)
		for k, v := range map[string]string{
			"Cross-Origin-Opener-Policy":   "same-origin",
			"Cross-Origin-Embedder-Policy": "require-corp",
			"Cross-Origin-Resource-Policy": "cross-origin",
			"Cache-Control":                "no-store",
		} {
			if got := res.Header.Get(k); got != v {
				t.Errorf("%s: %s = %q, want %q", p, k, got, v)
			}
		}
	}
}

func TestFilesFoldersAndTypes(t *testing.T) {
	srv := testServer(t)
	cases := []struct{ path, status, body, ctype string }{
		{"/", "200", "<p>hi</p>", "text/html; charset=utf-8"},
		{"/lab/", "200", "lab page", "text/html; charset=utf-8"},
		{"/lab", "200", "lab page", "text/html; charset=utf-8"},
		{"/a.wasm", "200", "\x00asm", "application/wasm"},
		{"/js/app.js", "200", "export {};", "text/javascript; charset=utf-8"},
		{"/ten.bin", "200", "\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09", "application/octet-stream"},
		{"/hf-mirror/a/b.bin", "200", "mirror", "application/octet-stream"},
		{"/empty/", "404", "", ""},
		{"/missing.js", "404", "", ""},
	}
	for _, c := range cases {
		res, body := get(t, srv.URL+c.path, nil)
		if got := res.Status[:3]; got != c.status {
			t.Errorf("%s: status %s, want %s", c.path, got, c.status)
		}
		if c.status == "200" && (body != c.body || res.Header.Get("Content-Type") != c.ctype) {
			t.Errorf("%s: %q %q, want %q %q", c.path, body, res.Header.Get("Content-Type"), c.body, c.ctype)
		}
	}
}

func TestDotDotIsRefused(t *testing.T) {
	srv := testServer(t)
	for _, raw := range []string{"/../secret.txt", "/lab/../index.html", "/hf-mirror/../index.html"} {
		req, _ := http.NewRequest(http.MethodGet, srv.URL, nil)
		req.URL.Opaque = raw
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusForbidden {
			t.Errorf("%s: status %d, want 403", raw, res.StatusCode)
		}
	}
	// Escaped dots stay inside the folder.
	if res, body := get(t, srv.URL+"/%2e%2e/%2e%2e/index.html", nil); res.StatusCode != 200 || body != "<p>hi</p>" {
		t.Errorf("escaped dots: %d %q", res.StatusCode, body)
	}
}

func TestRanges(t *testing.T) {
	srv := testServer(t)
	res, body := get(t, srv.URL+"/ten.bin", map[string]string{"Range": "bytes=2-4"})
	if res.StatusCode != 206 || body != "\x02\x03\x04" || res.Header.Get("Content-Range") != "bytes 2-4/10" {
		t.Errorf("2-4: %d %q %q", res.StatusCode, body, res.Header.Get("Content-Range"))
	}
	res, body = get(t, srv.URL+"/ten.bin", map[string]string{"Range": "bytes=-3"})
	if res.StatusCode != 206 || body != "\x07\x08\x09" {
		t.Errorf("-3: %d %q", res.StatusCode, body)
	}
	res, body = get(t, srv.URL+"/ten.bin", map[string]string{"Range": "bytes=5-2"})
	if res.StatusCode != 200 || len(body) != 10 || res.Header.Get("Content-Range") != "" {
		t.Errorf("5-2: %d %d bytes", res.StatusCode, len(body))
	}
	if res, _ = get(t, srv.URL+"/ten.bin", map[string]string{"Range": "bytes=20-"}); res.StatusCode != 416 {
		t.Errorf("20-: %d, want 416", res.StatusCode)
	}
}

func TestHead(t *testing.T) {
	srv := testServer(t)
	res, err := http.Head(srv.URL + "/ten.bin")
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != 200 || res.ContentLength != 10 || res.Header.Get("Accept-Ranges") != "bytes" {
		t.Errorf("HEAD: %d %d %q", res.StatusCode, res.ContentLength, res.Header.Get("Accept-Ranges"))
	}
}

func TestSymlinkOutOfAFolderIsRefused(t *testing.T) {
	tmp := t.TempDir()
	dir := filepath.Join(tmp, "site")
	os.Mkdir(dir, 0o755)
	os.WriteFile(filepath.Join(tmp, "secret.txt"), []byte("secret"), 0o644)
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("<p>hi</p>"), 0o644)
	os.Symlink(filepath.Join(tmp, "secret.txt"), filepath.Join(dir, "out.txt"))
	os.Symlink("index.html", filepath.Join(dir, "same.html")) // os.Root follows only relative links
	root, err := dirFS(dir)
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(newHandler(root, nil))
	defer srv.Close()
	if res, body := get(t, srv.URL+"/out.txt", nil); res.StatusCode != 404 || strings.Contains(body, "secret") {
		t.Errorf("out.txt: %d %q", res.StatusCode, body)
	}
	if _, body := get(t, srv.URL+"/same.html", nil); body != "<p>hi</p>" {
		t.Errorf("same.html: %q", body)
	}
}

func TestIdleStopWaitsForRequestsInWork(t *testing.T) {
	a := newActivity()
	stop := make(chan os.Signal, 1)
	release := make(chan struct{})
	h := recordActivity(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }), a)
	go h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil))
	for a.active.Load() == 0 {
		time.Sleep(time.Millisecond)
	}

	done := make(chan string, 1)
	start := time.Now()
	go func() { done <- waitForShutdown(a, 50*time.Millisecond, true, stop) }()
	select {
	case why := <-done:
		t.Fatalf("stopped while a request was in work: %s", why)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	select {
	case why := <-done:
		if !strings.HasPrefix(why, "idle for 50ms") || time.Since(start) < 250*time.Millisecond {
			t.Errorf("why %q after %s", why, time.Since(start))
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no idle stop")
	}
}

func TestSignalStops(t *testing.T) {
	stop := make(chan os.Signal, 1)
	stop <- syscall.SIGTERM
	if why := waitForShutdown(newActivity(), time.Hour, false, stop); !strings.Contains(why, "terminated") {
		t.Errorf("why %q", why)
	}
}
