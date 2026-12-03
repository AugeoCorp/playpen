package main

import (
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const secret = "SECRET"

func TestView(t *testing.T) {
	t.Run("as a plain share", func(t *testing.T) {
		t.Run("reads what the host wrote", func(t *testing.T) {
			project := newProject(t, map[string]string{"src/main.go": "package main"})
			view := mountView(t, project, ".env")
			if got := read(t, filepath.Join(view, "src/main.go")); got != "package main" {
				t.Errorf("src/main.go reads %q", got)
			}
		})

		t.Run("writes a new file through to the host", func(t *testing.T) {
			project := newProject(t, map[string]string{"src/main.go": "package main"})
			view := mountView(t, project, ".env")
			if err := os.WriteFile(filepath.Join(view, "src/new.go"), []byte("package new"), 0o640); err != nil {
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
			project := newProject(t, map[string]string{"readme": "public"})
			view := mountView(t, project, ".env")
			appending, err := os.OpenFile(filepath.Join(view, "readme"), os.O_WRONLY|os.O_APPEND, 0)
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
			if err := os.Truncate(filepath.Join(view, "readme"), 6); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(project, "readme")); got != "public" {
				t.Errorf("after the truncate the host's readme holds %q", got)
			}
		})

		t.Run("changes a file's mode and times", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			view := mountView(t, project, ".env")
			if err := os.Chmod(filepath.Join(view, "readme"), 0o600); err != nil {
				t.Fatal(err)
			}
			modified := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
			if err := os.Chtimes(filepath.Join(view, "readme"), modified, modified); err != nil {
				t.Fatal(err)
			}
			info := lstat(t, filepath.Join(project, "readme"))
			if info.Mode().Perm() != 0o600 || !info.ModTime().Equal(modified) {
				t.Errorf("the host's readme has mode %v and time %v", info.Mode(), info.ModTime())
			}
		})

		t.Run("changes a symlink's times and owner, not its target's, and refuses its mode", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			if err := os.Symlink("readme", filepath.Join(project, "link")); err != nil {
				t.Fatal(err)
			}
			view := mountView(t, project, ".env")
			modified := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
			times := []unix.Timespec{unix.NsecToTimespec(modified.UnixNano()), unix.NsecToTimespec(modified.UnixNano())}
			if err := unix.UtimesNanoAt(unix.AT_FDCWD, filepath.Join(view, "link"), times, unix.AT_SYMLINK_NOFOLLOW); err != nil {
				t.Fatal(err)
			}
			if err := os.Lchown(filepath.Join(view, "link"), os.Getuid(), os.Getgid()); err != nil {
				t.Fatal(err)
			}
			if err := unix.Fchmodat(unix.AT_FDCWD, filepath.Join(view, "link"), 0o600, unix.AT_SYMLINK_NOFOLLOW); !errors.Is(err, unix.EOPNOTSUPP) {
				t.Errorf("chmod of the symlink itself failed with %v, want operation not supported", err)
			}
			if !lstat(t, filepath.Join(project, "link")).ModTime().Equal(modified) {
				t.Error("the host's link kept its time")
			}
			if lstat(t, filepath.Join(project, "readme")).ModTime().Equal(modified) {
				t.Error("the host's readme took the link's time")
			}
		})

		t.Run("makes, renames and removes directories", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			view := mountView(t, project, ".env")
			if err := os.MkdirAll(filepath.Join(view, "build/out"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(filepath.Join(view, "build"), filepath.Join(view, "dist")); err != nil {
				t.Fatal(err)
			}
			if info := lstat(t, filepath.Join(project, "dist/out")); !info.IsDir() {
				t.Errorf("the host's dist/out is %v", info.Mode())
			}
			if err := os.RemoveAll(filepath.Join(view, "dist")); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Lstat(filepath.Join(project, "dist")); !os.IsNotExist(err) {
				t.Errorf("the host still has dist (%v)", err)
			}
		})

		t.Run("makes symlinks and hard links", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			view := mountView(t, project, ".env")
			if err := os.Symlink("readme", filepath.Join(view, "link")); err != nil {
				t.Fatal(err)
			}
			if target, err := os.Readlink(filepath.Join(view, "link")); err != nil || target != "readme" {
				t.Errorf("link points at %q (%v)", target, err)
			}
			if err := os.Link(filepath.Join(view, "readme"), filepath.Join(view, "hard")); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(project, "hard")); got != "public" {
				t.Errorf("the host's hard link holds %q", got)
			}
		})

		t.Run("reads a host change to a file at once", func(t *testing.T) {
			project := newProject(t, map[string]string{"src/main.go": "package main"})
			view := mountView(t, project, ".env")
			read(t, filepath.Join(view, "src/main.go"))
			hostWrite(t, project, "src/main.go", "package changed")
			if got := read(t, filepath.Join(view, "src/main.go")); got != "package changed" {
				t.Errorf("src/main.go reads %q", got)
			}
		})

		t.Run("reads a file it holds after removing it", func(t *testing.T) {
			project := newProject(t, map[string]string{"scratch": "public"})
			view := mountView(t, project, ".env")
			held := openView(t, filepath.Join(view, "scratch"), os.O_RDONLY)
			if err := os.Remove(filepath.Join(view, "scratch")); err != nil {
				t.Fatal(err)
			}
			contents := make([]byte, 64)
			if count, err := held.ReadAt(contents, 0); string(contents[:count]) != "public" {
				t.Errorf("the removed scratch reads %q (%v)", contents[:count], err)
			}
		})

		t.Run("keeps serving after the host renames the project", func(t *testing.T) {
			parent := t.TempDir()
			project := filepath.Join(parent, "project")
			hostWrite(t, project, "readme", "public")
			view := mountView(t, project, ".env")
			hostRenameFrom(t, project, filepath.Join(parent, "renamed"))
			if got := read(t, filepath.Join(view, "readme")); got != "public" {
				t.Errorf("readme reads %q", got)
			}
		})
	})

	t.Run("placeholders", func(t *testing.T) {
		t.Run("shows a masked file as an empty, read-only file", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret})
			view := mountView(t, project, ".env")
			info := lstat(t, filepath.Join(view, ".env"))
			if !info.Mode().IsRegular() || info.Mode().Perm() != 0o444 || info.Size() != 0 {
				t.Errorf(".env is %v of %d bytes, want an empty -r--r--r-- file", info.Mode(), info.Size())
			}
			if got := read(t, filepath.Join(view, ".env")); got != "" {
				t.Errorf(".env reads %q, want nothing", got)
			}
		})

		t.Run("shows a masked directory as an empty, read-only directory", func(t *testing.T) {
			project := newProject(t, map[string]string{"secrets/key": secret})
			view := mountView(t, project, "secrets")
			info := lstat(t, filepath.Join(view, "secrets"))
			if !info.IsDir() || info.Mode().Perm() != 0o555 {
				t.Errorf("secrets is %v, want dr-xr-xr-x", info.Mode())
			}
			if names := list(t, filepath.Join(view, "secrets")); len(names) != 0 {
				t.Errorf("secrets lists %q, want nothing", names)
			}
		})

		t.Run("shows a masked entry the host lacks as an empty directory", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			view := mountView(t, project, "absent")
			if info := lstat(t, filepath.Join(view, "absent")); !info.IsDir() {
				t.Errorf("absent is %v, want a directory", info.Mode())
			}
		})

		t.Run("lists each masked entry once, whether or not the host has it", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret, "readme": "public"})
			view := mountView(t, project, ".env", "absent")
			want := []string{".env", "absent", "readme"}
			if got := list(t, view); !slices.Equal(got, want) {
				t.Errorf("the root lists %q, want %q", got, want)
			}
		})

		t.Run("answers statfs with a block size above zero, which qemu's 9p server divides by", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret, "secrets/key": secret})
			view := mountView(t, project, ".env", "secrets", "absent")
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
		routes := []struct {
			name   string
			change func(view string) error
		}{
			{"writing over a masked file", func(view string) error {
				return os.WriteFile(filepath.Join(view, ".env"), []byte("guest"), 0o644)
			}},
			{"creating a file in a masked directory", func(view string) error {
				return os.WriteFile(filepath.Join(view, "secrets/new"), []byte("guest"), 0o644)
			}},
			{"making a directory in a masked directory", func(view string) error {
				return os.Mkdir(filepath.Join(view, "secrets/new"), 0o755)
			}},
			{"renaming a file onto a masked entry", func(view string) error {
				return os.Rename(filepath.Join(view, "other"), filepath.Join(view, ".env"))
			}},
			{"renaming a masked entry away", func(view string) error {
				return os.Rename(filepath.Join(view, ".env"), filepath.Join(view, "moved"))
			}},
			{"renaming the directory above a masked entry", func(view string) error {
				return os.Rename(filepath.Join(view, "sub"), filepath.Join(view, "moved"))
			}},
			{"hard-linking a masked entry to another name", func(view string) error {
				return os.Link(filepath.Join(view, ".env"), filepath.Join(view, "linked"))
			}},
			{"hard-linking a file onto a masked entry", func(view string) error {
				return os.Link(filepath.Join(view, "other"), filepath.Join(view, "sub/.env"))
			}},
			{"making a symlink at a masked entry", func(view string) error {
				return os.Symlink("other", filepath.Join(view, ".env"))
			}},
			{"changing a masked entry's mode", func(view string) error {
				return os.Chmod(filepath.Join(view, ".env"), 0o666)
			}},
			{"removing a masked file", func(view string) error {
				return os.Remove(filepath.Join(view, ".env"))
			}},
			{"removing a masked directory", func(view string) error {
				return os.Remove(filepath.Join(view, "secrets"))
			}},
			{"removing a tree that holds a masked entry", func(view string) error {
				return os.RemoveAll(filepath.Join(view, "sub"))
			}},
		}
		for _, route := range routes {
			t.Run("refuses "+route.name, func(t *testing.T) {
				project := newProject(t, map[string]string{
					".env":        secret,
					"sub/.env":    secret,
					"secrets/key": secret,
					"other":       "public",
				})
				view := mountView(t, project, ".env", "sub/.env", "secrets")

				if err := route.change(view); err == nil {
					t.Error("the change was allowed")
				}

				for _, name := range []string{".env", "sub/.env", "secrets/key"} {
					if got := read(t, filepath.Join(project, name)); got != secret {
						t.Errorf("the host's %s now holds %q", name, got)
					}
				}
				if mode := lstat(t, filepath.Join(project, ".env")).Mode().Perm(); mode != 0o644 {
					t.Errorf("the host's .env now has mode %v", mode)
				}
				if mode := lstat(t, filepath.Join(view, ".env")).Mode().Perm(); mode != 0o444 {
					t.Errorf("the placeholder .env now has mode %v", mode)
				}
			})
		}

		t.Run("refuses a symlink at a missing directory above a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			elsewhere := t.TempDir()
			view := mountView(t, project, "config/.env")

			if err := os.Symlink(elsewhere, filepath.Join(view, "config")); err == nil {
				t.Error("the symlink was made, so the host's next write to config/.env would land outside the project")
			}
		})

		t.Run("refuses a hard link of a symlink at a missing directory above a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			elsewhere := t.TempDir()
			view := mountView(t, project, "config/.env")
			if err := os.Symlink(elsewhere, filepath.Join(view, "link")); err != nil {
				t.Fatal(err)
			}

			if err := os.Link(filepath.Join(view, "link"), filepath.Join(view, "config")); err == nil {
				t.Error("the link was made, so the host's next write to config/.env would land outside the project")
			}
		})

		removals := []struct {
			name  string
			setup func(t *testing.T, project string)
		}{
			{"an empty directory", func(t *testing.T, project string) {
				if err := os.Mkdir(filepath.Join(project, "config"), 0o755); err != nil {
					t.Fatal(err)
				}
			}},
			{"a host symlink", func(t *testing.T, project string) {
				if err := os.Mkdir(filepath.Join(project, "settings"), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink("settings", filepath.Join(project, "config")); err != nil {
					t.Fatal(err)
				}
			}},
		}
		for _, removal := range removals {
			t.Run("refuses removing "+removal.name+" above a masked entry", func(t *testing.T) {
				project := newProject(t, map[string]string{"readme": "public"})
				removal.setup(t, project)
				view := mountView(t, project, "config/.env")

				if err := os.Remove(filepath.Join(view, "config")); err == nil {
					t.Error("the removal was allowed")
				}
				if _, err := os.Lstat(filepath.Join(project, "config")); err != nil {
					t.Errorf("the host's config is gone (%v)", err)
				}
			})
		}

		t.Run("resolves a guest symlink to a masked entry to its placeholder", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret})
			view := mountView(t, project, ".env")
			if err := os.Symlink(".env", filepath.Join(view, "link")); err != nil {
				t.Fatal(err)
			}
			if got := read(t, filepath.Join(view, "link")); got != "" {
				t.Errorf("the symlink reads %q, want nothing", got)
			}
		})
	})

	t.Run("files the host has kept at a masked entry", func(t *testing.T) {
		t.Run("refuses one the host renamed to another name", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret})
			view := mountView(t, project, ".env")
			hostRename(t, project, ".env", "moved")
			expectRefused(t, filepath.Join(view, "moved"))
		})

		t.Run("refuses one the host hard-linked to another name", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret})
			view := mountView(t, project, ".env")
			hostLink(t, project, ".env", "linked")
			expectRefused(t, filepath.Join(view, "linked"))
		})

		t.Run("refuses the target of a symlink the host put at a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{".env.local": secret})
			view := mountView(t, project, ".env")
			if err := os.Symlink(".env.local", filepath.Join(project, ".env")); err != nil {
				t.Fatal(err)
			}
			expectRefused(t, filepath.Join(view, ".env.local"))
		})

		t.Run("refuses the text of a symlink the host renamed from a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			if err := os.Symlink("token-abc123", filepath.Join(project, ".env")); err != nil {
				t.Fatal(err)
			}
			view := mountView(t, project, ".env")
			hostRename(t, project, ".env", "moved")

			if target, err := os.Readlink(filepath.Join(view, "moved")); err == nil {
				t.Errorf("moved reads as a link to %q", target)
			}
		})

		t.Run("refuses the text of a symlink through a name the guest looked up before the host linked it there", func(t *testing.T) {
			project := newProject(t, map[string]string{"readme": "public"})
			for _, name := range []string{".env", "foo"} {
				if err := os.Symlink("token-"+name, filepath.Join(project, name)); err != nil {
					t.Fatal(err)
				}
			}
			view := mountView(t, project, ".env")
			lstat(t, filepath.Join(view, "foo"))
			if err := os.Remove(filepath.Join(project, "foo")); err != nil {
				t.Fatal(err)
			}
			hostLink(t, project, ".env", "foo")

			if target, err := os.Readlink(filepath.Join(view, "foo")); err == nil {
				t.Errorf("foo reads as a link to %q", target)
			}
		})

		// Each route touches the placeholder once the host has put a new file
		// at the entry, then the host moves the file on.
		touches := []struct {
			name  string
			touch func(view string, held *os.File) error
		}{
			{"looked up its placeholder", func(view string, held *os.File) error {
				_, err := os.Lstat(filepath.Join(view, ".env"))
				return err
			}},
			{"read its open placeholder", func(view string, held *os.File) error {
				_, err := held.ReadAt(make([]byte, 64), 0)
				if errors.Is(err, io.EOF) {
					return nil
				}
				return err
			}},
			{"stat its open placeholder", func(view string, held *os.File) error {
				var attributes unix.Statx_t
				return unix.Statx(int(held.Fd()), "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_SIZE, &attributes)
			}},
			{"asked statfs of its open placeholder", func(view string, held *os.File) error {
				var answer unix.Statfs_t
				return unix.Fstatfs(int(held.Fd()), &answer)
			}},
			{"opened its open placeholder again", func(view string, held *os.File) error {
				reopened, err := os.Open(descriptorPath(int(held.Fd())))
				if err == nil {
					reopened.Close()
				}
				return err
			}},
			{"listed the directory that holds it", func(view string, held *os.File) error {
				_, err := os.ReadDir(view)
				return err
			}},
		}
		for _, touch := range touches {
			t.Run("refuses one the host put there after the mount once the guest "+touch.name, func(t *testing.T) {
				project := newProject(t, map[string]string{".env": "stale"})
				view := mountView(t, project, ".env")
				held := openView(t, filepath.Join(view, ".env"), os.O_RDONLY)
				hostWrite(t, project, ".env.new", secret)
				hostRename(t, project, ".env.new", ".env")

				if err := touch.touch(view, held); err != nil {
					t.Fatal(err)
				}
				hostRename(t, project, ".env", "stash")

				expectRefused(t, filepath.Join(view, "stash"))
			})
		}

		directoryTouches := []struct {
			name  string
			touch func(held *os.File) error
		}{
			{"listed its open placeholder directory", func(held *os.File) error {
				_, err := held.Readdirnames(-1)
				return err
			}},
			{"looked up a name in its open placeholder directory", func(held *os.File) error {
				var attributes unix.Stat_t
				if err := unix.Fstatat(int(held.Fd()), "key", &attributes, 0); !errors.Is(err, unix.ENOENT) {
					return err
				}
				return nil
			}},
		}
		for _, touch := range directoryTouches {
			t.Run("refuses one the host put there after the mount once the guest "+touch.name, func(t *testing.T) {
				project := newProject(t, map[string]string{"readme": "public"})
				view := mountView(t, project, ".env")
				held := openView(t, filepath.Join(view, ".env"), os.O_RDONLY)
				hostWrite(t, project, ".env", secret)

				if err := touch.touch(held); err != nil {
					t.Fatal(err)
				}
				hostRename(t, project, ".env", "stash")

				expectRefused(t, filepath.Join(view, "stash"))
			})
		}

		t.Run("refuses stat and changes through a name the guest looked up before the host linked it there", func(t *testing.T) {
			project := newProject(t, map[string]string{".env": secret, "foo": "public"})
			view := mountView(t, project, ".env")
			lstat(t, filepath.Join(view, "foo"))
			if err := os.Remove(filepath.Join(project, "foo")); err != nil {
				t.Fatal(err)
			}
			hostLink(t, project, ".env", "foo")

			var attributes unix.Statx_t
			if err := unix.Statx(unix.AT_FDCWD, filepath.Join(view, "foo"), unix.AT_STATX_FORCE_SYNC, unix.STATX_SIZE, &attributes); err == nil {
				t.Errorf("a fresh stat of foo was allowed and shows %d bytes", attributes.Size)
			}
			if err := os.Chmod(filepath.Join(view, "foo"), 0o666); err == nil {
				t.Error("chmod of foo was allowed")
			}
			if err := os.Truncate(filepath.Join(view, "foo"), 0); err == nil {
				t.Error("truncate of foo was allowed")
			}
			if file, err := os.OpenFile(filepath.Join(view, "foo"), os.O_WRONLY|os.O_TRUNC, 0); err == nil {
				file.Close()
				t.Error("opening foo to truncate it was allowed")
			}
			if got := read(t, filepath.Join(project, ".env")); got != secret {
				t.Errorf("the host's .env now holds %q", got)
			}
			if mode := lstat(t, filepath.Join(project, ".env")).Mode().Perm(); mode != 0o644 {
				t.Errorf("the host's .env now has mode %v", mode)
			}
		})
	})

	// The host removes sub and renames the masked directory secrets onto its
	// name, while the guest holds sub open or has it cached.
	t.Run("directories the host has kept at a masked entry", func(t *testing.T) {
		swap := func(t *testing.T, project string) {
			t.Helper()
			if err := os.RemoveAll(filepath.Join(project, "sub")); err != nil {
				t.Fatal(err)
			}
			hostRename(t, project, "secrets", "sub")
		}

		t.Run("refuses looking up and listing one the host renamed onto a directory the guest holds", func(t *testing.T) {
			project := newProject(t, map[string]string{"sub/key": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			held := openView(t, filepath.Join(view, "sub"), os.O_RDONLY)
			swap(t, project)

			if fd, err := unix.Openat(int(held.Fd()), "key", unix.O_RDONLY, 0); err == nil {
				contents := make([]byte, 64)
				count, _ := unix.Read(fd, contents)
				unix.Close(fd)
				t.Errorf("sub/key opened through the held sub and read %q", contents[:max(count, 0)])
			}
			if names, err := held.Readdirnames(-1); err == nil {
				t.Errorf("the held sub lists %q", names)
			}
		})

		t.Run("refuses reading one the host renamed onto a name the guest has cached", func(t *testing.T) {
			project := newProject(t, map[string]string{"sub/key": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			read(t, filepath.Join(view, "sub/key"))
			swap(t, project)

			expectRefused(t, filepath.Join(view, "sub/key"))
		})

		t.Run("refuses creating a file in one the host renamed onto a name the guest has cached", func(t *testing.T) {
			project := newProject(t, map[string]string{"sub/key": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			lstat(t, filepath.Join(view, "sub"))
			swap(t, project)

			if err := os.WriteFile(filepath.Join(view, "sub/new"), []byte("guest"), 0o644); err == nil {
				t.Error("the file was made")
			}
			if _, err := os.Lstat(filepath.Join(project, "sub/new")); !os.IsNotExist(err) {
				t.Errorf("the host's masked directory holds new (%v)", err)
			}
		})

		t.Run("refuses moving a file out of one the host renamed onto a name the guest has cached", func(t *testing.T) {
			project := newProject(t, map[string]string{"sub/key": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			read(t, filepath.Join(view, "sub/key"))
			swap(t, project)

			if err := os.Rename(filepath.Join(view, "sub/key"), filepath.Join(view, "out")); err == nil {
				t.Errorf("the move was allowed, and out reads %q", read(t, filepath.Join(view, "out")))
			}
		})
	})

	t.Run("open files", func(t *testing.T) {
		t.Run("stop reading once the host renames them onto a masked entry, and after it moves them on", func(t *testing.T) {
			project := newProject(t, map[string]string{"draft": "public"})
			view := mountView(t, project, ".env")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDONLY)

			hostRename(t, project, "draft", ".env")
			hostWrite(t, project, ".env", secret)

			if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
				t.Errorf("read %d bytes after the rename, want it refused (error: %v)", count, err)
			}
			hostRename(t, project, ".env", "stash")
			if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
				t.Errorf("read %d bytes after the host moved it on to stash, want it refused (error: %v)", count, err)
			}
			expectRefused(t, filepath.Join(view, "stash"))
		})

		t.Run("stop reading once the host moves them into a masked directory", func(t *testing.T) {
			project := newProject(t, map[string]string{"draft": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDONLY)

			hostRename(t, project, "draft", "secrets/draft")

			if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
				t.Errorf("read %d bytes after the move, want it refused (error: %v)", count, err)
			}
		})

		t.Run("stop reading once the host moves them into a masked directory and that directory elsewhere", func(t *testing.T) {
			project := newProject(t, map[string]string{"draft": "public", "secrets/key": secret})
			view := mountView(t, project, "secrets")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDONLY)

			hostRename(t, project, "draft", "secrets/draft")
			hostRename(t, project, "secrets", "vault")
			hostWrite(t, project, "vault/draft", secret)

			if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
				t.Errorf("read %d bytes after the moves, want it refused (error: %v)", count, err)
			}
		})

		t.Run("stop reading once the host renames the project and moves them into a masked directory", func(t *testing.T) {
			parent := t.TempDir()
			project := filepath.Join(parent, "project")
			hostWrite(t, project, "draft", "public")
			hostWrite(t, project, "secrets/key", secret)
			view := mountView(t, project, "secrets")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDONLY)

			renamed := filepath.Join(parent, "renamed")
			hostRenameFrom(t, project, renamed)
			hostRename(t, renamed, "draft", "secrets/draft")
			hostWrite(t, renamed, "secrets/draft", secret)

			if count, err := open.ReadAt(make([]byte, 64), 0); err == nil || count > 0 {
				t.Errorf("read %d bytes after the move, want it refused (error: %v)", count, err)
			}
		})

		t.Run("stop writing once the host renames them onto a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{"draft": "public"})
			view := mountView(t, project, ".env")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDWR)

			hostRename(t, project, "draft", ".env")
			hostWrite(t, project, ".env", secret)

			if _, err := open.WriteAt([]byte("guest"), 0); err == nil {
				t.Error("the write was allowed")
			}
			if got := read(t, filepath.Join(project, ".env")); got != secret {
				t.Errorf("the host's .env now holds %q", got)
			}
		})

		t.Run("refuse truncating and a fresh stat once the host renames them onto a masked entry", func(t *testing.T) {
			project := newProject(t, map[string]string{"draft": "public"})
			view := mountView(t, project, ".env")
			open := openView(t, filepath.Join(view, "draft"), os.O_RDWR)

			hostRename(t, project, "draft", ".env")
			hostWrite(t, project, ".env", secret)

			if err := open.Truncate(0); err == nil {
				t.Error("ftruncate was allowed")
			}
			var attributes unix.Statx_t
			if err := unix.Statx(int(open.Fd()), "", unix.AT_EMPTY_PATH|unix.AT_STATX_FORCE_SYNC, unix.STATX_SIZE, &attributes); err == nil {
				t.Errorf("a fresh fstat was allowed and shows %d bytes", attributes.Size)
			}
			if got := read(t, filepath.Join(project, ".env")); got != secret {
				t.Errorf("the host's .env now holds %q", got)
			}
		})
	})

	t.Run("keeps a directory's masks after the host renames it", func(t *testing.T) {
		project := newProject(t, map[string]string{"sub/readme": "public"})
		view := mountView(t, project, "sub/.env")
		held := openView(t, filepath.Join(view, "sub"), os.O_RDONLY)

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
				held := openView(t, filepath.Join(view, "sub"), os.O_RDONLY)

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

	t.Run("never lists a directory the guest holds through a host symlink that replaced it", func(t *testing.T) {
		outside := newProject(t, map[string]string{"outside-only": secret})
		project := newProject(t, map[string]string{"sub/key": "public"})
		view := mountView(t, project, ".env")
		held := openView(t, filepath.Join(view, "sub"), os.O_RDONLY)

		if err := os.RemoveAll(filepath.Join(project, "sub")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(project, "sub")); err != nil {
			t.Fatal(err)
		}

		if names, _ := held.Readdirnames(-1); slices.Contains(names, "outside-only") {
			t.Errorf("sub lists %q, from outside the project", names)
		}
	})

	// The host renames a fresh public draft onto .env, writes the secret
	// into it there, then moves it to stash and deletes it, while readers
	// hold the draft open and read stash by name. Only the record and the
	// recheck of open files stand between them and the secret. The view can
	// only record a file at .env once some guest call looks, so the host
	// side makes one before moving it on.
	t.Run("reads no secret while the host moves masked files under open readers", func(t *testing.T) {
		project := newProject(t, map[string]string{"readme": "public"})
		view := mountView(t, project, ".env")
		deadline := time.Now().Add(2 * time.Second)
		var reads, leaks atomic.Int64
		var group sync.WaitGroup

		group.Go(func() {
			for time.Now().Before(deadline) {
				hostWrite(t, project, "draft", "public")
				hostRename(t, project, "draft", ".env")
				hostWrite(t, project, ".env", secret)
				read(t, filepath.Join(view, "readme"))
				hostRename(t, project, ".env", "stash")
				os.Remove(filepath.Join(project, "stash"))
			}
		})
		for range 4 {
			group.Go(func() {
				contents := make([]byte, 64)
				for time.Now().Before(deadline) {
					held, err := os.Open(filepath.Join(view, "draft"))
					if err != nil {
						continue
					}
					for range 50 {
						if count, err := held.ReadAt(contents, 0); count > 0 {
							reads.Add(1)
							if bytes.Contains(contents[:count], []byte(secret)) {
								leaks.Add(1)
							}
						} else if err == nil {
							reads.Add(1)
						}
						if stashed, err := os.ReadFile(filepath.Join(view, "stash")); err == nil {
							reads.Add(1)
							if bytes.Contains(stashed, []byte(secret)) {
								leaks.Add(1)
							}
						}
					}
					held.Close()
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

// openView opens a file in the view until the test ends.
func openView(t *testing.T, name string, flags int) *os.File {
	t.Helper()
	open, err := os.OpenFile(name, flags, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { open.Close() })
	return open
}

func expectRefused(t *testing.T, name string) {
	t.Helper()
	contents, err := os.ReadFile(name)
	if err == nil {
		t.Errorf("%s read %q, want it refused", name, contents)
	} else if !errors.Is(err, os.ErrPermission) {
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
		t.Error(err)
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
