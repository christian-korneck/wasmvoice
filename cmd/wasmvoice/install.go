package main

import (
	"bytes"
	"embed"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"text/template"
	"time"
)

//go:embed systemd
var unitFiles embed.FS

var unitNames = []string{"wasmvoice.socket", "wasmvoice.service"}

// installOptions: where to install, the executable to copy, and the server flags for the units.
type installOptions struct {
	home, configDir, exe string
	addr                 string
	idle                 time.Duration
	mirror, dir          string
	out                  io.Writer
}

// runInstall is installSystemd (or with uninstall, uninstallSystemd) for this user, with this executable
// and the real systemctl.
func runInstall(uninstall bool, addr string, idle time.Duration, mirror, dir string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	configDir := os.Getenv("XDG_CONFIG_HOME")
	if configDir == "" {
		configDir = filepath.Join(home, ".config")
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	o := installOptions{home: home, configDir: configDir, exe: exe, addr: addr, idle: idle, mirror: mirror, dir: dir, out: os.Stdout}
	run := func(args ...string) error {
		cmd := exec.Command("systemctl", append([]string{"--user"}, args...)...)
		cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
		return cmd.Run()
	}
	if uninstall {
		return uninstallSystemd(o, run)
	}
	return installSystemd(o, run)
}

// installSystemd copies the executable to ~/.local/bin, writes the user units for socket activation,
// and turns the socket on with run (systemctl --user <args>).
func installSystemd(o installOptions, run func(args ...string) error) error {
	if runtime.GOOS != "linux" {
		return errors.New("--install-systemd works on Linux only")
	}
	args := []string{"-idle", o.idle.String()}
	for _, f := range []struct{ name, value string }{{"-mirror", o.mirror}, {"-dir", o.dir}} {
		if f.value == "" {
			continue
		}
		abs, err := filepath.Abs(f.value)
		if err != nil {
			return err
		}
		args = append(args, f.name, abs)
	}
	quoted := make([]string, len(args))
	for i, a := range args {
		quoted[i] = systemdQuote(a)
	}
	data := struct{ Addr, Args string }{o.addr, strings.Join(quoted, " ")}

	bin := filepath.Join(o.home, ".local", "bin", "wasmvoice")
	if err := copyExecutable(o.exe, bin); err != nil {
		return fmt.Errorf("install %s: %w", bin, err)
	}
	fmt.Fprintf(o.out, "installed %s\n", bin)

	unitDir := filepath.Join(o.configDir, "systemd", "user")
	if err := os.MkdirAll(unitDir, 0o755); err != nil {
		return err
	}
	for _, name := range unitNames {
		tmpl, err := template.ParseFS(unitFiles, "systemd/"+name)
		if err != nil {
			return err
		}
		var buf bytes.Buffer
		if err := tmpl.Execute(&buf, data); err != nil {
			return err
		}
		path := filepath.Join(unitDir, name)
		if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
			return err
		}
		fmt.Fprintf(o.out, "wrote %s\n", path)
	}

	for _, step := range [][]string{{"daemon-reload"}, {"enable", "--now", "wasmvoice.socket"}} {
		if err := run(step...); err != nil {
			return fmt.Errorf("systemctl --user %s: %w", strings.Join(step, " "), err)
		}
	}
	// A copy that still runs the old binary stops; the next request starts the new one. Not running is fine.
	_ = run("stop", "wasmvoice.service")
	fmt.Fprintf(o.out, "open http://%s/\n", o.addr)
	return nil
}

// uninstallSystemd stops and disables the socket and the service and removes their unit files; the
// executable in ~/.local/bin stays. A unit that is not loaded or not there is no error.
func uninstallSystemd(o installOptions, run func(args ...string) error) error {
	_ = run("disable", "--now", "wasmvoice.socket")
	_ = run("stop", "wasmvoice.service")
	unitDir := filepath.Join(o.configDir, "systemd", "user")
	for _, name := range unitNames {
		path := filepath.Join(unitDir, name)
		err := os.Remove(path)
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		fmt.Fprintf(o.out, "removed %s\n", path)
	}
	if err := run("daemon-reload"); err != nil {
		return fmt.Errorf("systemctl --user daemon-reload: %w", err)
	}
	fmt.Fprintf(o.out, "kept %s\n", filepath.Join(o.home, ".local", "bin", "wasmvoice"))
	return nil
}

// copyExecutable writes src to dst through a temp file and a rename, so a running dst is no obstacle.
func copyExecutable(src, dst string) error {
	if same(src, dst) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".wasmvoice-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := io.Copy(tmp, in); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o755); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), dst)
}

func same(a, b string) bool {
	ra, errA := filepath.EvalSymlinks(a)
	rb, errB := filepath.EvalSymlinks(b)
	return errA == nil && errB == nil && ra == rb
}

// systemdQuote makes one ExecStart argument: specifiers (%) and variables ($) are escaped, and the value is quoted.
func systemdQuote(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, `%`, `%%`, `$`, `$$`)
	return `"` + r.Replace(s) + `"`
}
