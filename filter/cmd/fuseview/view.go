package main

import (
	"errors"
	"os"
	"path"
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

// view is one mounted project: its rules, the host directory behind it, and
// every file the host has kept at a masked entry.
type view struct {
	rules mask.Rules
	// root is the project directory, opened once. Every host path the view
	// touches is resolved beneath it.
	root int
	// placeholders holds the node identity of each masked entry. Its type
	// is the host entry's at mount, or a directory when there is none.
	placeholders map[string]fs.StableAttr
	// rootIdentity ends the walk up from a file to the project directory.
	rootIdentity mask.Identity
	seen         mask.Record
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
	rootIdentity, err := identify(root, "", unix.AT_EMPTY_PATH)
	if err != nil {
		unix.Close(root)
		return nil, &os.PathError{Op: "statx", Path: project, Err: err}
	}
	view := &view{rules: rules, root: root, placeholders: map[string]fs.StableAttr{}, rootIdentity: rootIdentity}
	for index, entry := range rules.Entries() {
		mode := uint32(syscall.S_IFDIR)
		var host unix.Stat_t
		if unix.Fstatat(root, entry, &host, 0) == nil && host.Mode&syscall.S_IFMT == syscall.S_IFREG {
			mode = syscall.S_IFREG
		}
		view.placeholders[entry] = fs.StableAttr{Mode: mode, Ino: placeholderInodes + uint64(index)}
	}
	view.look()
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

// look records the file at each masked entry now: the entry itself, and
// what it points at when it is a symlink, since a symlinked entry masks its
// target too. Every lookup, check of a host
// file, placeholder operation and refusal of a masked or pinned path looks
// first, so a file is recorded once it has stood at an entry while the
// guest reached it, even when the guest is refused.
func (v *view) look() {
	for _, entry := range v.rules.Entries() {
		for _, flags := range []int{unix.AT_SYMLINK_NOFOLLOW, 0} {
			if identity, err := identify(v.root, entry, flags); err == nil {
				v.seen.Add(identity)
			}
		}
	}
}

// masked looks, then tells whether a project path is masked.
func (v *view) masked(relative string) bool {
	v.look()
	return v.rules.Masked(relative)
}

// pinned looks, then tells whether a project path is pinned.
func (v *view) pinned(relative string) bool {
	v.look()
	return v.rules.Pinned(relative)
}

// tainted is true for an open file that has stood at a masked entry, or one
// that cannot be identified.
func (v *view) tainted(fd int) bool {
	v.look()
	identity, err := identify(fd, "", unix.AT_EMPTY_PATH)
	return err != nil || v.seen.Has(identity)
}

// guard refuses a file that now stands at a masked path, outside the
// project, or beneath a directory that has stood at a masked entry, or that
// has stood at one itself: the host may have renamed it, or a directory
// above it, since the guest reached it. The kernel keeps a descriptor's path
// in step with renames, of the file and of the project alike, so /proc names
// where both are now.
func (v *view) guard(fd int) syscall.Errno {
	tainted := v.tainted(fd)
	relative, inside, err := v.relative(fd)
	if err != nil {
		return fs.ToErrno(err)
	}
	if tainted || !inside || v.rules.Masked(relative) || v.beneathRecorded(fd, relative) {
		return syscall.EACCES
	}
	return 0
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

// beneathRecorded is true when a directory between an open file and the
// root has stood at a masked entry: the host may have moved a masked
// directory elsewhere, or onto a name the guest holds open or has cached.
// It walks up through "..", which follows the host's directories as they
// are now, and is true too when the walk fails or never reaches the root. A
// file the host has removed is in no directory.
func (v *view) beneathRecorded(fd int, relative string) bool {
	directory, err := v.holder(fd, relative)
	if errors.Is(err, errRemoved) {
		return false
	}
	if err != nil {
		return true
	}
	// At the file system's root, ".." is the root again.
	below := mask.Identity{}
	for {
		identity, err := identify(directory, "", unix.AT_EMPTY_PATH)
		if err != nil || identity == below || v.seen.Has(identity) {
			unix.Close(directory)
			return true
		}
		if identity == v.rootIdentity {
			unix.Close(directory)
			return false
		}
		above, err := unix.Openat(directory, "..", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		unix.Close(directory)
		if err != nil {
			return true
		}
		directory, below = above, identity
	}
}

// errRemoved is holder's answer for a file the host has removed.
var errRemoved = errors.New("the file has been removed")

// holder opens the directory an open file stands in, or the directory
// itself for a directory. A file has no ".." to walk, so its directory is
// found by name, and must still hold the same file.
func (v *view) holder(fd int, relative string) (int, error) {
	var host unix.Stat_t
	if err := unix.Fstat(fd, &host); err != nil {
		return -1, err
	}
	if host.Mode&unix.S_IFMT == unix.S_IFDIR {
		return unix.Openat(fd, ".", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	}
	if host.Nlink == 0 {
		return -1, errRemoved
	}
	directory, err := v.open(path.Dir(relative), unix.O_PATH|unix.O_DIRECTORY, 0)
	if err != nil {
		return -1, err
	}
	var named unix.Stat_t
	if err := unix.Fstatat(directory, path.Base(relative), &named, unix.AT_SYMLINK_NOFOLLOW); err != nil {
		unix.Close(directory)
		return -1, err
	}
	if named.Dev != host.Dev || named.Ino != host.Ino {
		unix.Close(directory)
		return -1, errMoved
	}
	return directory, nil
}

// errMoved is holder's answer for a file the host moved while it looked.
var errMoved = errors.New("the file moved while its directory was found")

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

func identify(directory int, name string, flags int) (mask.Identity, error) {
	var host unix.Statx_t
	if err := unix.Statx(directory, name, flags, unix.STATX_INO|unix.STATX_BTIME, &host); err != nil {
		return mask.Identity{}, err
	}
	identity := mask.Identity{Device: unix.Mkdev(host.Dev_major, host.Dev_minor), Inode: host.Ino}
	if host.Mask&unix.STATX_BTIME != 0 {
		identity.Birth = host.Btime.Sec*1e9 + int64(host.Btime.Nsec)
	}
	return identity, nil
}

func descriptorPath(fd int) string {
	return "/proc/self/fd/" + strconv.Itoa(fd)
}
