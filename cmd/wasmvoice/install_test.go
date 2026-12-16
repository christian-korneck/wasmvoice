package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func installFixture(t *testing.T) installOptions {
	t.Helper()
	tmp := t.TempDir()
	exe := filepath.Join(tmp, "build", "wasmvoice")
	os.MkdirAll(filepath.Dir(exe), 0o755)
	if err := os.WriteFile(exe, []byte("binary"), 0o700); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(tmp, "home")
	return installOptions{home: home, configDir: filepath.Join(home, ".config"), exe: exe,
		addr: "127.0.0.1:8590", idle: 3 * time.Minute, out: io.Discard}
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestInstallWritesTheBinaryAndTheUnitsThenStartsTheSocket(t *testing.T) {
	o := installFixture(t)
	o.addr = "127.0.0.1:9000"
	o.mirror = "/models/hf"
	o.dir = "/srv/my site%"
	var calls []string
	err := installSystemd(o, func(args ...string) error {
		calls = append(calls, strings.Join(args, " "))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	bin := filepath.Join(o.home, ".local/bin/wasmvoice")
	st, err := os.Stat(bin)
	if err != nil || st.Mode().Perm() != 0o755 || read(t, bin) != "binary" {
		t.Fatalf("binary: %v %v", st, err)
	}
	units := filepath.Join(o.configDir, "systemd/user")
	if s := read(t, filepath.Join(units, "wasmvoice.socket")); !strings.Contains(s, "\nListenStream=127.0.0.1:9000\n") {
		t.Errorf("socket unit:\n%s", s)
	}
	want := `ExecStart=%h/.local/bin/wasmvoice "-idle" "3m0s" "-mirror" "/models/hf" "-dir" "/srv/my site%%"` + "\n"
	if s := read(t, filepath.Join(units, "wasmvoice.service")); !strings.Contains(s, want) || !strings.Contains(s, "Type=notify") {
		t.Errorf("service unit:\n%s\nwant line %s", s, want)
	}
	if got := strings.Join(calls, "; "); got != "daemon-reload; enable --now wasmvoice.socket; stop wasmvoice.service" {
		t.Errorf("systemctl calls: %s", got)
	}
}

func TestInstallAgainReplacesTheBinaryAndASkippedStopIsNoError(t *testing.T) {
	o := installFixture(t)
	ok := func(args ...string) error {
		if args[0] == "stop" {
			return errors.New("not loaded")
		}
		return nil
	}
	if err := installSystemd(o, ok); err != nil {
		t.Fatal(err)
	}
	os.WriteFile(o.exe, []byte("binary 2"), 0o700)
	if err := installSystemd(o, ok); err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(o.home, ".local/bin/wasmvoice")); got != "binary 2" {
		t.Errorf("binary %q", got)
	}
	// Run from the installed copy: nothing to copy.
	o.exe = filepath.Join(o.home, ".local/bin/wasmvoice")
	if err := installSystemd(o, ok); err != nil {
		t.Fatal(err)
	}
}

func TestInstallReportsAFailedSystemctl(t *testing.T) {
	o := installFixture(t)
	err := installSystemd(o, func(args ...string) error { return errors.New("no user bus") })
	if err == nil || !strings.Contains(err.Error(), "systemctl --user daemon-reload: no user bus") {
		t.Errorf("err %v", err)
	}
}

func TestSystemdQuote(t *testing.T) {
	for in, want := range map[string]string{
		"3m0s":       `"3m0s"`,
		"/a b":       `"/a b"`,
		`50%$HOME"\`: `"50%%$$HOME\"\\"`,
	} {
		if got := systemdQuote(in); got != want {
			t.Errorf("systemdQuote(%q) = %s, want %s", in, got, want)
		}
	}
}

func TestUninstallRemovesTheUnitsAndKeepsTheBinary(t *testing.T) {
	o := installFixture(t)
	if err := installSystemd(o, func(...string) error { return nil }); err != nil {
		t.Fatal(err)
	}
	var calls []string
	run := func(args ...string) error {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "stop" {
			return errors.New("not loaded")
		}
		return nil
	}
	if err := uninstallSystemd(o, run); err != nil {
		t.Fatal(err)
	}
	for _, name := range unitNames {
		if _, err := os.Stat(filepath.Join(o.configDir, "systemd/user", name)); !os.IsNotExist(err) {
			t.Errorf("%s is still there: %v", name, err)
		}
	}
	if got := read(t, filepath.Join(o.home, ".local/bin/wasmvoice")); got != "binary" {
		t.Errorf("binary %q", got)
	}
	if got := strings.Join(calls, "; "); got != "disable --now wasmvoice.socket; stop wasmvoice.service; daemon-reload" {
		t.Errorf("systemctl calls: %s", got)
	}
	// Again, with nothing installed: no error.
	if err := uninstallSystemd(o, run); err != nil {
		t.Errorf("second uninstall: %v", err)
	}
}
