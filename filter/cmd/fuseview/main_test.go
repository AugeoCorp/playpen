package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// fuseMagic is the file system type statfs(2) reports for a FUSE mount.
const fuseMagic = 0x65735546

// stopWindow is how long fuseview gets to exit after a signal before stop
// kills it, as the helper does.
const stopWindow = 10 * time.Second

func TestFuseview(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "fuseview")
	if output, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("building fuseview: %v\n%s", err, output)
	}

	for _, stop := range []syscall.Signal{syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP} {
		t.Run("serves the view until "+unix.SignalName(stop)+", then unmounts and exits 0", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret})
			mountpoint := t.TempDir()
			running := startFuseview(t, binary, project, mountpoint, ".env")
			if got := read(t, filepath.Join(mountpoint, ".env")); got != "" {
				t.Errorf(".env reads %q through the view, want nothing", got)
			}

			output, err := running.stop(stop)

			if err != nil {
				t.Errorf("fuseview exited with %v; it wrote: %s", err, output)
			}
			expectUnmounted(t, mountpoint)
			if strings.Contains(output, secret) {
				t.Error("fuseview wrote the secret")
			}
		})
	}

	t.Run("detaches a view still in use when it stops, and exits 0", func(t *testing.T) {
		project := newProject(t, map[string]string{"readme": "public"})
		mountpoint := t.TempDir()
		running := startFuseview(t, binary, project, mountpoint, ".env")
		held := openView(t, filepath.Join(mountpoint, "readme"), os.O_RDONLY)

		output, err := running.stop(syscall.SIGTERM)

		if err != nil {
			t.Errorf("fuseview exited with %v; it wrote: %s", err, output)
		}
		expectUnmounted(t, mountpoint)
		held.Close()
	})

	t.Run("exits 0 when it stops while another mount namespace has a copy of the view", func(t *testing.T) {
		project := newProject(t, map[string]string{"readme": "public"})
		mountpoint := t.TempDir()
		requireMountNamespace(t)
		running := startFuseview(t, binary, project, mountpoint, ".env")
		copyInNewNamespace(t)

		output, err := running.stop(syscall.SIGTERM)

		if err != nil {
			t.Errorf("fuseview exited with %v; it wrote: %s", err, output)
		}
		expectUnmounted(t, mountpoint)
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

// fuseview is a running fuseview process.
type fuseview struct {
	command *exec.Cmd
	stdout  *bufio.Reader
	stderr  *bytes.Buffer
}

// startFuseview runs fuseview until it reports ready.
func startFuseview(t *testing.T, binary string, arguments ...string) fuseview {
	t.Helper()
	requireFuse(t)
	running := fuseview{command: exec.Command(binary, arguments...), stderr: &bytes.Buffer{}}
	running.command.Stderr = running.stderr
	stdout, err := running.command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := running.command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { running.command.Process.Kill() })
	running.stdout = bufio.NewReader(stdout)
	if line, err := running.stdout.ReadString('\n'); line != "ready\n" {
		t.Fatalf("fuseview wrote %q (%v), want ready", line, err)
	}
	return running
}

// stop signals fuseview and waits for it to exit, killing it once
// stopWindow has passed. It returns everything fuseview wrote after ready.
func (f fuseview) stop(signal syscall.Signal) (string, error) {
	if err := f.command.Process.Signal(signal); err != nil {
		return "", err
	}
	overdue := time.AfterFunc(stopWindow, func() { f.command.Process.Kill() })
	defer overdue.Stop()
	rest, _ := io.ReadAll(f.stdout)
	err := f.command.Wait()
	return string(rest) + f.stderr.String(), err
}

// unshareMountNamespace is the command that runs the rest of its arguments in
// a new mount namespace, without needing root.
var unshareMountNamespace = []string{"unshare", "--user", "--map-root-user", "--mount"}

// requireMountNamespace skips a test that needs a mount namespace where none
// can be made. Called before anything is mounted, so a skip leaves no view
// behind.
func requireMountNamespace(t *testing.T) {
	t.Helper()
	probe := exec.Command(unshareMountNamespace[0], append(unshareMountNamespace[1:], "true")...)
	if output, err := probe.CombinedOutput(); err != nil {
		t.Skipf("skipped: unshare cannot make a mount namespace here (%v): %s", err, output)
	}
}

// copyInNewNamespace keeps a mount namespace made now, with its copy of every
// mount, for the rest of the test, as bwrap does for the VM it starts once
// the view is up. cat echoing a line back shows it runs in there.
func copyInNewNamespace(t *testing.T) {
	t.Helper()
	copied := exec.Command(unshareMountNamespace[0], append(unshareMountNamespace[1:], "cat")...)
	input, err := copied.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	output, err := copied.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := copied.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		copied.Process.Kill()
		copied.Wait()
	})
	io.WriteString(input, "copied\n")
	if line, err := bufio.NewReader(output).ReadString('\n'); line != "copied\n" {
		t.Fatalf("unshare wrote %q (%v), want copied", line, err)
	}
}

func expectUnmounted(t *testing.T, mountpoint string) {
	t.Helper()
	var mounted unix.Statfs_t
	if err := unix.Statfs(mountpoint, &mounted); err != nil || mounted.Type == fuseMagic {
		t.Errorf("the mountpoint is still a FUSE mount, or unreadable (%v)", err)
	}
}
