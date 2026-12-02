package main

import (
	"bufio"
	"bytes"
	"errors"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// fuseMagic is the file system type statfs(2) reports for a FUSE mount.
const fuseMagic = 0x65735546

func TestFuseview(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "fuseview")
	if output, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("building fuseview: %v\n%s", err, output)
	}

	t.Run("serves the view until SIGTERM, then unmounts and exits 0", func(t *testing.T) {
		requireFuse(t)
		project := newProject(t, map[string]string{".env": secret})
		mountpoint := t.TempDir()
		command := exec.Command(binary, project, mountpoint, ".env")
		var stderr bytes.Buffer
		command.Stderr = &stderr
		stdout, err := command.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := command.Start(); err != nil {
			t.Fatal(err)
		}
		output := bufio.NewReader(stdout)
		if line, err := output.ReadString('\n'); line != "ready\n" {
			command.Process.Kill()
			t.Fatalf("fuseview wrote %q (%v), want ready; stderr: %s", line, err, stderr.String())
		}
		if got := read(t, filepath.Join(mountpoint, ".env")); got != "" {
			t.Errorf(".env reads %q through the view, want nothing", got)
		}

		if err := command.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatal(err)
		}
		if err := command.Wait(); err != nil {
			t.Errorf("fuseview exited with %v after SIGTERM; stderr: %s", err, stderr.String())
		}
		var mounted unix.Statfs_t
		if err := unix.Statfs(mountpoint, &mounted); err != nil || mounted.Type == fuseMagic {
			t.Errorf("the mountpoint is still a FUSE mount, or unreadable (%v)", err)
		}
		rest, _ := output.ReadString(0)
		if strings.Contains(rest+stderr.String(), secret) {
			t.Error("fuseview wrote the secret")
		}
	})

	t.Run("exits 2 without a project and a mountpoint", func(t *testing.T) {
		err := exec.Command(binary, t.TempDir()).Run()
		if exit := new(exec.ExitError); !errors.As(err, &exit) || exit.ExitCode() != 2 {
			t.Errorf("fuseview with one argument ended with %v, want exit status 2", err)
		}
	})

	t.Run("exits 1 for a masked entry outside the project", func(t *testing.T) {
		output, err := exec.Command(binary, t.TempDir(), t.TempDir(), "../outside").CombinedOutput()
		if exit := new(exec.ExitError); !errors.As(err, &exit) || exit.ExitCode() != 1 {
			t.Errorf("fuseview ended with %v, want exit status 1", err)
		}
		if !strings.Contains(string(output), "../outside") {
			t.Errorf("fuseview wrote %q, want it to name the entry", output)
		}
	})
}
