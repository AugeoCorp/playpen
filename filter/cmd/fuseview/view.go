package main

import (
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"

	"github.com/AugeoCorp/playpen/filter/mask"
)

// placeholderInodes numbers the placeholders, one per masked entry, above
// the inode numbers host file systems hand out and below go-fuse's own
// automatic numbers at 1<<63.
const placeholderInodes = uint64(1) << 62

// view is one mounted project: its rules and the host directory behind it.
type view struct {
	rules mask.Rules
	// root is the project directory, opened once. Every host path the view
	// touches is resolved beneath it.
	root int
	// placeholders holds the node identity of each masked entry. Its type
	// is the host entry's at mount, or a directory when there is none.
	placeholders map[string]fs.StableAttr
	// generation tells apart nodes that share a host inode, so go-fuse
	// keeps one node per path instead of joining them.
	generation atomic.Uint64
}

func mount(project, mountpoint string, masked []string) (*fuse.Server, error) {
	rules, err := mask.New(masked)
	if err != nil {
		return nil, err
	}
	root, err := unix.Open(project, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: project, Err: err}
	}
	view := &view{rules: rules, root: root, placeholders: map[string]fs.StableAttr{}}
	for index, entry := range rules.Entries() {
		mode := uint32(syscall.S_IFDIR)
		var host unix.Stat_t
		if unix.Fstatat(root, entry, &host, 0) == nil && host.Mode&syscall.S_IFMT == syscall.S_IFREG {
			mode = syscall.S_IFREG
		}
		view.placeholders[entry] = fs.StableAttr{Mode: mode, Ino: placeholderInodes + uint64(index)}
	}
	server, err := fs.Mount(mountpoint, &node{view: view}, &fs.Options{
		MountOptions: fuse.MountOptions{FsName: "fuseview", Name: "fuseview"},
	})
	if err != nil {
		unix.Close(root)
		return nil, err
	}
	return server, nil
}

// open resolves a project path beneath the root without following any
// symlink, so neither the host nor the guest can point it out of the
// project or onto a masked path. A mode may carry the file type, as FUSE
// sends it; openat2(2) takes only the permission bits.
func (v *view) open(relative string, flags int, mode uint32) (int, error) {
	how := unix.OpenHow{
		Flags:   uint64(flags | unix.O_CLOEXEC),
		Mode:    uint64(mode &^ syscall.S_IFMT),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS,
	}
	for {
		fd, err := unix.Openat2(v.root, relative, &how)
		// openat2(2) asks for a retry when a rename raced the walk.
		if err != unix.EAGAIN {
			return fd, err
		}
	}
}

// stat reads a project path's attributes, of the symlink itself for a
// symlink, once the file passes the guard.
func (v *view) stat(relative string, attributes *syscall.Stat_t) syscall.Errno {
	fd, err := v.open(relative, unix.O_PATH|unix.O_NOFOLLOW, 0)
	if err != nil {
		return fs.ToErrno(err)
	}
	defer unix.Close(fd)
	if errno := v.guard(fd); errno != 0 {
		return errno
	}
	return fs.ToErrno(syscall.Fstat(fd, attributes))
}

func (v *view) statfs(out *fuse.StatfsOut) syscall.Errno {
	var host syscall.Statfs_t
	if err := syscall.Fstatfs(v.root, &host); err != nil {
		return fs.ToErrno(err)
	}
	out.FromStatfsT(&host)
	return 0
}

// guard refuses a file that now stands at a masked path or outside the
// project. The kernel keeps a descriptor's /proc path in step with renames,
// of the file and of the project alike, so it names where both are now; but
// not with links: after the host links the file at a masked path and unlinks
// the name the guest reached it by, /proc still gives that name, so the
// name must still hold the file.
func (v *view) guard(fd int) syscall.Errno {
	relative, inside, err := v.relative(fd)
	if err != nil {
		return fs.ToErrno(err)
	}
	if !inside || v.rules.Masked(relative) || !v.named(fd, relative) {
		return syscall.EACCES
	}
	return 0
}

// named is true when a project path holds an open file, or the host has
// removed the file from every name.
func (v *view) named(fd int, relative string) bool {
	var host unix.Stat_t
	if unix.Fstat(fd, &host) != nil {
		return false
	}
	if host.Nlink == 0 {
		return true
	}
	walked, err := v.open(relative, unix.O_PATH|unix.O_NOFOLLOW, 0)
	if err != nil {
		return false
	}
	defer unix.Close(walked)
	var named unix.Stat_t
	if unix.Fstat(walked, &named) != nil {
		return false
	}
	return named.Dev == host.Dev && named.Ino == host.Ino
}

// openDirectory opens a project directory to make, remove or rename an entry
// in, once it passes the guard.
func (v *view) openDirectory(relative string) (int, syscall.Errno) {
	fd, err := v.open(relative, unix.O_PATH|unix.O_DIRECTORY, 0)
	if err != nil {
		return -1, fs.ToErrno(err)
	}
	if errno := v.guard(fd); errno != 0 {
		unix.Close(fd)
		return -1, errno
	}
	return fd, 0
}

// relative names an open file's project path. The second result is false
// for a file outside the project.
func (v *view) relative(fd int) (string, bool, error) {
	rootPath, err := os.Readlink(descriptorPath(v.root))
	if err != nil {
		return "", false, err
	}
	hostPath, err := os.Readlink(descriptorPath(fd))
	if err != nil {
		return "", false, err
	}
	hostPath = strings.TrimSuffix(hostPath, " (deleted)")
	if hostPath == rootPath {
		return ".", true, nil
	}
	relative, inside := strings.CutPrefix(hostPath, rootPath+"/")
	return relative, inside, nil
}

func descriptorPath(fd int) string {
	return "/proc/self/fd/" + strconv.Itoa(fd)
}
