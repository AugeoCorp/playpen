package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const secret = "SECRET"

func TestView(t *testing.T) {
	t.Run("everything unmasked", func(t *testing.T) {
		project := newProject(t, map[string]string{"readme": "public", "src/main.go": "package main"})
		view := mountView(t, project, ".env")
		at := func(name string) string { return filepath.Join(view, name) }

		t.Run("reads what the host wrote", func(t *testing.T) {
			if got := read(t, at("src/main.go")); got != "package main" {
				t.Errorf("src/main.go reads %q", got)
			}
		})

		t.Run("writes a new file through to the host", func(t *testing.T) {
			if err := os.WriteFile(at("src/new.go"), []byte("package new"), 0o640); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(project, "src/new.go")); got != "package new" {
				t.Errorf("the host's src/new.go holds %q", got)
			}
			if mode := lstat(t, filepath.Join(project, "src/new.go")).Mode().Perm(); mode != 0o640 {
				t.Errorf("the host's src/new.go has mode %v, want -rw-r-----", mode)
			}
		})

		t.Run("appends to and truncates a file", func(t *testing.T) {
			appending, err := os.OpenFile(at("readme"), os.O_WRONLY|os.O_APPEND, 0)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := appending.WriteString(" and more"); err != nil {
				t.Fatal(err)
			}
			appending.Close()
			if got := read(t, filepath.Join(project, "readme")); got != "public and more" {
				t.Errorf("after the append the host's readme holds %q", got)
			}
			if err := os.Truncate(at("readme"), 6); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(project, "readme")); got != "public" {
				t.Errorf("after the truncate the host's readme holds %q", got)
			}
		})

		t.Run("changes a file's mode and times", func(t *testing.T) {
			if err := os.Chmod(at("readme"), 0o600); err != nil {
				t.Fatal(err)
			}
			modified := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
			if err := os.Chtimes(at("readme"), modified, modified); err != nil {
				t.Fatal(err)
			}
			info := lstat(t, filepath.Join(project, "readme"))
			if info.Mode().Perm() != 0o600 || !info.ModTime().Equal(modified) {
				t.Errorf("the host's readme has mode %v and time %v", info.Mode(), info.ModTime())
			}
		})

		t.Run("makes, renames and removes directories", func(t *testing.T) {
			if err := os.MkdirAll(at("build/out"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(at("build"), at("dist")); err != nil {
				t.Fatal(err)
			}
			if info := lstat(t, filepath.Join(project, "dist/out")); !info.IsDir() {
				t.Errorf("the host's dist/out is %v", info.Mode())
			}
			if err := os.RemoveAll(at("dist")); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(filepath.Join(project, "dist")); !os.IsNotExist(err) {
				t.Errorf("the host still has dist (%v)", err)
			}
		})

		t.Run("makes symlinks and hard links", func(t *testing.T) {
			if err := os.Symlink("readme", at("link")); err != nil {
				t.Fatal(err)
			}
			if target, err := os.Readlink(at("link")); err != nil || target != "readme" {
				t.Errorf("link points at %q (%v)", target, err)
			}
			if err := os.Link(at("readme"), at("hard")); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(project, "hard")); got != "public" {
				t.Errorf("the host's hard link holds %q", got)
			}
		})

		t.Run("reads a host change to a file at once", func(t *testing.T) {
			read(t, at("src/main.go"))
			hostWrite(t, project, "src/main.go", "package changed")
			if got := read(t, at("src/main.go")); got != "package changed" {
				t.Errorf("src/main.go reads %q", got)
			}
		})
	})

	t.Run("placeholders", func(t *testing.T) {
		project := newProject(t, map[string]string{
			".env":        secret,
			"secrets/key": secret,
			"readme":      "public",
		})
		view := mountView(t, project, ".env", "secrets", "absent")

		t.Run("shows a masked file as an empty, read-only file", func(t *testing.T) {
			info := lstat(t, filepath.Join(view, ".env"))
			if !info.Mode().IsRegular() || info.Mode().Perm() != 0o444 || info.Size() != 0 {
				t.Errorf(".env is %v of %d bytes, want an empty -r--r--r-- file", info.Mode(), info.Size())
			}
			if got := read(t, filepath.Join(view, ".env")); got != "" {
				t.Errorf(".env reads %q, want nothing", got)
			}
		})

		t.Run("shows a masked directory as an empty, read-only directory", func(t *testing.T) {
			info := lstat(t, filepath.Join(view, "secrets"))
			if !info.IsDir() || info.Mode().Perm() != 0o555 {
				t.Errorf("secrets is %v, want dr-xr-xr-x", info.Mode())
			}
			if names := list(t, filepath.Join(view, "secrets")); len(names) != 0 {
				t.Errorf("secrets lists %q, want nothing", names)
			}
		})

		t.Run("shows a masked entry the host lacks as an empty directory", func(t *testing.T) {
			if info := lstat(t, filepath.Join(view, "absent")); !info.IsDir() {
				t.Errorf("absent is %v, want a directory", info.Mode())
			}
		})

		t.Run("lists each masked entry once, whether or not the host has it", func(t *testing.T) {
			want := []string{".env", "absent", "readme", "secrets"}
			if got := list(t, view); !slices.Equal(got, want) {
				t.Errorf("the root lists %q, want %q", got, want)
			}
		})

		t.Run("answers statfs with a block size above zero, which qemu's 9p server divides by", func(t *testing.T) {
			for _, name := range []string{".", ".env", "secrets", "absent"} {
				var answer unix.Statfs_t
				if err := unix.Statfs(filepath.Join(view, name), &answer); err != nil {
					t.Fatal(err)
				}
				if answer.Bsize <= 0 {
					t.Errorf("statfs of %s answers block size %d", name, answer.Bsize)
				}
			}
		})
	})

	t.Run("refusals", func(t *testing.T) {
		project := newProject(t, map[string]string{
			".env":        secret,
			"sub/.env":    secret,
			"secrets/key": secret,
			"other":       "public",
		})
		view := mountView(t, project, ".env", "sub/.env", "secrets")
		at := func(name string) string { return filepath.Join(view, name) }

		routes := []struct {
			name   string
			change func() error
		}{
			{"writing over a masked file", func() error { return os.WriteFile(at(".env"), []byte("guest"), 0o644) }},
			{"creating a file in a masked directory", func() error { return os.WriteFile(at("secrets/new"), []byte("guest"), 0o644) }},
			{"making a directory in a masked directory", func() error { return os.Mkdir(at("secrets/new"), 0o755) }},
			{"renaming a file onto a masked entry", func() error { return os.Rename(at("other"), at(".env")) }},
			{"renaming a masked entry away", func() error { return os.Rename(at(".env"), at("moved")) }},
			{"renaming the directory above a masked entry", func() error { return os.Rename(at("sub"), at("moved")) }},
			{"hard-linking a masked entry to another name", func() error { return os.Link(at(".env"), at("linked")) }},
			{"hard-linking a file onto a masked entry", func() error { return os.Link(at("other"), at("sub/.env")) }},
			{"making a symlink at a masked entry", func() error { return os.Symlink("other", at(".env")) }},
			{"changing a masked entry's mode", func() error { return os.Chmod(at(".env"), 0o666) }},
			{"removing a masked file", func() error { return os.Remove(at(".env")) }},
			{"removing a masked directory", func() error { return os.Remove(at("secrets")) }},
			{"removing a tree that holds a masked entry", func() error { return os.RemoveAll(at("sub")) }},
		}
		for _, route := range routes {
			t.Run("refuses "+route.name, func(t *testing.T) {
				if err := route.change(); err == nil {
					t.Error("the change was allowed")
				}
				for _, name := range []string{".env", "sub/.env", "secrets/key"} {
					if got := read(t, filepath.Join(project, name)); got != secret {
						t.Errorf("the host's %s now holds %q", name, got)
					}
				}
			})
		}

		t.Run("resolves a guest symlink to a masked entry to its placeholder", func(t *testing.T) {
			if err := os.Symlink(".env", at("link")); err != nil {
				t.Fatal(err)
			}
			if got := read(t, at("link")); got != "" {
				t.Errorf("the symlink reads %q, want nothing", got)
			}
		})
	})

	t.Run("files the host has kept at a masked entry", func(t *testing.T) {
		project := newProject(t, map[string]string{".env": secret, ".env.local": secret})
		view := mountView(t, project, ".env")

		t.Run("refuses one the host renamed to another name", func(t *testing.T) {
			hostRename(t, project, ".env", "moved")
			t.Cleanup(func() { hostRename(t, project, "moved", ".env") })
			expectRefused(t, filepath.Join(view, "moved"))
		})

		t.Run("refuses one the host hard-linked to another name", func(t *testing.T) {
			hostLink(t, project, ".env", "linked")
			expectRefused(t, filepath.Join(view, "linked"))
		})

		t.Run("refuses the target of a symlink the host put at a masked entry", func(t *testing.T) {
			hostRename(t, project, ".env", ".env.old")
			t.Cleanup(func() { hostRename(t, project, ".env.old", ".env") })
			if err := os.Symlink(".env.local", filepath.Join(project, ".env")); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Remove(filepath.Join(project, ".env")) })
			expectRefused(t, filepath.Join(view, ".env.local"))
		})
	})

	t.Run("stops reading an open file once the host renames it onto a masked entry", func(t *testing.T) {
		project := newProject(t, map[string]string{"draft": "public"})
		view := mountView(t, project, ".env")
		open, err := os.Open(filepath.Join(view, "draft"))
		if err != nil {
			t.Fatal(err)
		}
		defer open.Close()

		hostRename(t, project, "draft", ".env")

		if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
			t.Errorf("read %d bytes after the rename, want it refused (error: %v)", count, err)
		}
	})

	t.Run("keeps a directory's masks after the host renames it", func(t *testing.T) {
		project := newProject(t, map[string]string{"sub/readme": "public"})
		view := mountView(t, project, "sub/.env")
		held, err := os.Open(filepath.Join(view, "sub"))
		if err != nil {
			t.Fatal(err)
		}
		defer held.Close()

		hostRename(t, project, "sub", "sub.old")
		hostWrite(t, project, "sub.old/.env", secret)
		lstat(t, filepath.Join(view, "sub.old"))

		var placeholder unix.Stat_t
		if err := unix.Fstatat(int(held.Fd()), ".env", &placeholder, unix.AT_SYMLINK_NOFOLLOW); err != nil {
			t.Fatal(err)
		}
		if placeholder.Mode&unix.S_IFMT != unix.S_IFDIR {
			t.Errorf("sub/.env, under the directory the guest holds as sub, is mode %o, want its placeholder directory", placeholder.Mode)
		}
	})

	t.Run("never follows a host symlink that replaced a directory the guest holds", func(t *testing.T) {
		outside := newProject(t, map[string]string{"key": secret})
		targets := []struct{ name, target string }{
			{"out of the project", outside},
			{"onto a masked directory", "secrets"},
		}
		for _, target := range targets {
			t.Run(target.name, func(t *testing.T) {
				project := newProject(t, map[string]string{"sub/key": "public", "secrets/key": secret})
				view := mountView(t, project, "secrets")
				held, err := os.Open(filepath.Join(view, "sub"))
				if err != nil {
					t.Fatal(err)
				}
				defer held.Close()

				if err := os.RemoveAll(filepath.Join(project, "sub")); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(target.target, filepath.Join(project, "sub")); err != nil {
					t.Fatal(err)
				}

				fd, err := unix.Openat(int(held.Fd()), "key", unix.O_RDONLY, 0)
				if err == nil {
					contents := make([]byte, 64)
					count, _ := unix.Read(fd, contents)
					unix.Close(fd)
					t.Errorf("sub/key opened through the symlink and read %q", contents[:max(count, 0)])
				}
			})
		}
	})

	t.Run("reads no secret while the host replaces masked files", func(t *testing.T) {
		project := newProject(t, map[string]string{".env": secret, "sub/.env": secret, "readme": "public"})
		view := mountView(t, project, ".env", "sub/.env")
		scratch := t.TempDir()
		deadline := time.Now().Add(2 * time.Second)
		var reads, leaks atomic.Int64
		var group sync.WaitGroup

		group.Go(func() {
			replacements := []func(name string){
				func(name string) {
					hostWrite(t, scratch, "next", secret)
					hostRenameFrom(t, filepath.Join(scratch, "next"), filepath.Join(project, name))
				},
				func(name string) {
					os.Remove(filepath.Join(project, name))
					hostWrite(t, project, name, secret)
				},
				func(name string) { hostWrite(t, project, name, secret) },
			}
			for round := 0; time.Now().Before(deadline); round++ {
				replacements[round%len(replacements)](".env")
				replacements[round%len(replacements)]("sub/.env")
			}
		})
		for range 4 {
			group.Go(func() {
				for time.Now().Before(deadline) {
					for _, name := range readable(view) {
						contents, err := os.ReadFile(filepath.Join(view, name))
						if err != nil {
							continue
						}
						reads.Add(1)
						if bytes.Contains(contents, []byte(secret)) {
							leaks.Add(1)
						}
					}
				}
			})
		}
		group.Wait()

		if reads.Load() == 0 {
			t.Fatal("the readers read nothing")
		}
		if leaks.Load() != 0 {
			t.Errorf("%d of %d reads returned the secret", leaks.Load(), reads.Load())
		}
	})
}

// requireFuse skips a test that mounts when this host cannot mount FUSE.
func requireFuse(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("fusermount3"); err != nil {
		t.Skip("skipped: fusermount3 is not installed, so no view can be mounted")
	}
	device, err := os.OpenFile("/dev/fuse", os.O_RDWR, 0)
	if err != nil {
		t.Skipf("skipped: /dev/fuse cannot be opened (%v), so no view can be mounted", err)
	}
	device.Close()
}

// newProject makes a project directory holding files, by relative path.
func newProject(t *testing.T, files map[string]string) string {
	t.Helper()
	project := t.TempDir()
	for name, contents := range files {
		hostWrite(t, project, name, contents)
	}
	return project
}

// mountView mounts a view of project, masking masked, until the test ends.
func mountView(t *testing.T, project string, masked ...string) string {
	t.Helper()
	requireFuse(t)
	mountpoint := t.TempDir()
	server, err := mount(project, mountpoint, masked)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := server.Unmount(); err != nil {
			t.Errorf("unmounting the view: %v", err)
		}
	})
	return mountpoint
}

// readable names every file under the view's root and sub, masked or not.
func readable(view string) []string {
	names := []string{}
	for _, directory := range []string{".", "sub"} {
		entries, _ := os.ReadDir(filepath.Join(view, directory))
		for _, entry := range entries {
			names = append(names, filepath.Join(directory, entry.Name()))
		}
	}
	return names
}

func expectRefused(t *testing.T, name string) {
	t.Helper()
	contents, err := os.ReadFile(name)
	if err == nil {
		t.Errorf("%s read %q, want it refused", name, contents)
		return
	}
	if !strings.Contains(err.Error(), syscall.EACCES.Error()) {
		t.Errorf("%s failed with %v, want permission denied", name, err)
	}
}

func lstat(t *testing.T, name string) os.FileInfo {
	t.Helper()
	info, err := os.Lstat(name)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func read(t *testing.T, name string) string {
	t.Helper()
	contents, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(contents)
}

func list(t *testing.T, directory string) []string {
	t.Helper()
	entries, err := os.ReadDir(directory)
	if err != nil {
		t.Fatal(err)
	}
	names := []string{}
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func hostWrite(t *testing.T, project, name, contents string) {
	t.Helper()
	path := filepath.Join(project, name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Error(err)
	}
	if err := os.WriteFile(path, []byte(contents), 0o644); err != nil {
		t.Error(err)
	}
}

func hostRename(t *testing.T, project, from, to string) {
	t.Helper()
	hostRenameFrom(t, filepath.Join(project, from), filepath.Join(project, to))
}

func hostRenameFrom(t *testing.T, from, to string) {
	t.Helper()
	if err := os.Rename(from, to); err != nil {
		t.Error(err)
	}
}

func hostLink(t *testing.T, project, from, to string) {
	t.Helper()
	if err := os.Link(filepath.Join(project, from), filepath.Join(project, to)); err != nil {
		t.Fatal(err)
	}
}
