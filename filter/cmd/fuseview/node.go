package main

import (
	"context"
	"path"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// cacheTimeout is how long the kernel may keep an entry or its attributes.
// It is safe because a placeholder reply carries no timeout, so a masked
// name is never cached and always comes back to the rules; and a cached
// entry for any other name leads to a node keyed by that name, whose every
// lookup beneath it, listing, link read, attribute read or change, open,
// read and write checks the host file's path again.
const cacheTimeout = time.Second

// node is a host file, directory or symlink in the view, keyed by the path
// the guest walked to it rather than by its host inode. go-fuse would
// otherwise join every name that reaches one inode into one node, whose path
// is whichever name it saw last: after the host renames sub to sub.old, a
// lookup of sub.old would move the node the guest holds as sub, and sub/.env
// would be checked as sub.old/.env.
//
// node implements only the operations below; go-fuse refuses the rest.
type node struct {
	fs.Inode
	view *view
}

var (
	_ fs.NodeLookuper   = (*node)(nil)
	_ fs.NodeGetattrer  = (*node)(nil)
	_ fs.NodeSetattrer  = (*node)(nil)
	_ fs.NodeStatfser   = (*node)(nil)
	_ fs.NodeReadlinker = (*node)(nil)
	_ fs.NodeOpener     = (*node)(nil)
	_ fs.NodeCreater    = (*node)(nil)
	_ fs.NodeMkdirer    = (*node)(nil)
	_ fs.NodeMknoder    = (*node)(nil)
	_ fs.NodeSymlinker  = (*node)(nil)
	_ fs.NodeLinker     = (*node)(nil)
	_ fs.NodeUnlinker   = (*node)(nil)
	_ fs.NodeRmdirer    = (*node)(nil)
	_ fs.NodeRenamer    = (*node)(nil)
	_ fs.NodeReaddirer  = (*node)(nil)
)

// relative is the node's project path. A node the host has removed from
// under the guest gets a path go-fuse makes up, which does not exist.
func (n *node) relative() string {
	return path.Clean(n.Path(n.Root()))
}

func (n *node) child(name string) string {
	return path.Join(n.relative(), name)
}

func (n *node) directory() (int, syscall.Errno) {
	return n.view.openDirectory(n.relative())
}

func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	relative := n.child(name)
	if stable, masked := n.view.placeholders[relative]; masked {
		out.Attr = placeholderAttributes(stable)
		return n.NewInode(ctx, &placeholder{view: n.view}, stable), 0
	}
	fd, err := n.view.open(relative, unix.O_PATH|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	defer unix.Close(fd)
	if errno := n.view.guard(fd); errno != 0 {
		return nil, errno
	}
	var host syscall.Stat_t
	if err := syscall.Fstat(fd, &host); err != nil {
		return nil, fs.ToErrno(err)
	}
	if known := n.GetChild(name); known != nil && known.StableAttr().Ino == host.Ino && known.StableAttr().Mode == host.Mode&syscall.S_IFMT {
		entry(out, &host)
		return known, 0
	}
	return n.adopt(ctx, &host, out), 0
}

// adopt makes a new node for a host file at one of this directory's names.
func (n *node) adopt(ctx context.Context, host *syscall.Stat_t, out *fuse.EntryOut) *fs.Inode {
	entry(out, host)
	return n.NewInode(ctx, &node{view: n.view}, fs.StableAttr{Mode: host.Mode, Ino: host.Ino, Gen: n.view.generation.Add(1)})
}

func entry(out *fuse.EntryOut, host *syscall.Stat_t) {
	out.Attr.FromStat(host)
	out.SetEntryTimeout(cacheTimeout)
	out.SetAttrTimeout(cacheTimeout)
}

func (n *node) Getattr(ctx context.Context, handle fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	var host syscall.Stat_t
	if open, ok := handle.(*file); ok {
		if errno := n.view.guard(open.fd); errno != 0 {
			return errno
		}
		if err := syscall.Fstat(open.fd, &host); err != nil {
			return fs.ToErrno(err)
		}
	} else if errno := n.view.stat(n.relative(), &host); errno != 0 {
		return errno
	}
	out.FromStat(&host)
	out.SetTimeout(cacheTimeout)
	return 0
}

// Setattr changes the file through its /proc descriptor path, which names
// the inode the walk found, once it passes the guard. For a symlink that is
// the symlink itself, as for lchown(2): a change of mode is not supported
// and a truncation is invalid. It guards again after the change, as Write
// does; a change that raced a rename onto a masked path has already landed
// when that guard refuses it.
func (n *node) Setattr(ctx context.Context, handle fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	var fd int
	if open, ok := handle.(*file); ok {
		fd = open.fd
	} else {
		walked, err := n.view.open(n.relative(), unix.O_PATH|unix.O_NOFOLLOW, 0)
		if err != nil {
			return fs.ToErrno(err)
		}
		defer unix.Close(walked)
		fd = walked
	}
	if errno := n.view.guard(fd); errno != 0 {
		return errno
	}
	target := descriptorPath(fd)
	if mode, ok := in.GetMode(); ok {
		if err := syscall.Chmod(target, mode); err != nil {
			return fs.ToErrno(err)
		}
	}
	uid, uidSet := in.GetUID()
	gid, gidSet := in.GetGID()
	if uidSet || gidSet {
		owner, group := -1, -1
		if uidSet {
			owner = int(uid)
		}
		if gidSet {
			group = int(gid)
		}
		if err := syscall.Chown(target, owner, group); err != nil {
			return fs.ToErrno(err)
		}
	}
	if size, ok := in.GetSize(); ok {
		if err := syscall.Truncate(target, int64(size)); err != nil {
			return fs.ToErrno(err)
		}
	}
	accessed, accessedSet := in.GetATime()
	modified, modifiedSet := in.GetMTime()
	if accessedSet || modifiedSet {
		times := []unix.Timespec{{Nsec: unix.UTIME_OMIT}, {Nsec: unix.UTIME_OMIT}}
		if accessedSet {
			times[0] = unix.NsecToTimespec(accessed.UnixNano())
		}
		if modifiedSet {
			times[1] = unix.NsecToTimespec(modified.UnixNano())
		}
		if err := unix.UtimesNanoAt(unix.AT_FDCWD, target, times, 0); err != nil {
			return fs.ToErrno(err)
		}
	}
	if errno := n.view.guard(fd); errno != 0 {
		return errno
	}
	var host syscall.Stat_t
	if err := syscall.Fstat(fd, &host); err != nil {
		return fs.ToErrno(err)
	}
	out.FromStat(&host)
	out.SetTimeout(cacheTimeout)
	return 0
}

func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	return n.view.statfs(out)
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	fd, err := n.view.open(n.relative(), unix.O_PATH|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	defer unix.Close(fd)
	if errno := n.view.guard(fd); errno != 0 {
		return nil, errno
	}
	target := make([]byte, unix.PathMax)
	length, err := unix.Readlinkat(fd, "", target)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	return target[:length], 0
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	open, errno := n.view.openFile(n.relative(), int(flags), 0)
	if errno != 0 {
		return nil, 0, errno
	}
	return open, fuse.FOPEN_DIRECT_IO, 0
}

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	relative := n.child(name)
	if n.view.rules.Masked(relative) {
		return nil, nil, 0, syscall.EACCES
	}
	directory, errno := n.directory()
	if errno != 0 {
		return nil, nil, 0, errno
	}
	unix.Close(directory)
	open, errno := n.view.openFile(relative, int(flags)|unix.O_CREAT, mode)
	if errno != 0 {
		return nil, nil, 0, errno
	}
	var host syscall.Stat_t
	if err := syscall.Fstat(open.fd, &host); err != nil {
		open.Release(ctx)
		return nil, nil, 0, fs.ToErrno(err)
	}
	return n.adopt(ctx, &host, out), open, fuse.FOPEN_DIRECT_IO, 0
}

func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return n.make(ctx, name, out, func(directory int) error {
		return unix.Mkdirat(directory, name, mode)
	})
}

// Mknod makes only FIFOs and sockets, and refuses a name above a masked entry
// too, as Symlink does. Device nodes are refused.
func (n *node) Mknod(ctx context.Context, name string, mode uint32, device uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	kind := mode & syscall.S_IFMT
	if kind != syscall.S_IFIFO && kind != syscall.S_IFSOCK {
		return nil, syscall.EPERM
	}
	if n.view.rules.Pinned(n.child(name)) {
		return nil, syscall.EACCES
	}
	return n.make(ctx, name, out, func(directory int) error {
		return unix.Mknodat(directory, name, mode, 0)
	})
}

// Symlink refuses a name above a masked entry too: the host would follow a
// symlink there when it next writes the entry, out of the project.
func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	if n.view.rules.Pinned(n.child(name)) {
		return nil, syscall.EACCES
	}
	return n.make(ctx, name, out, func(directory int) error {
		return unix.Symlinkat(target, directory, name)
	})
}

// Link refuses a name above a masked entry too, as Symlink does: linkat(2)
// links a symlink itself.
func (n *node) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	source, real := target.(*node)
	if !real || n.view.rules.Pinned(n.child(name)) {
		return nil, syscall.EACCES
	}
	sourcePath := source.relative()
	sourceDirectory, errno := n.view.openDirectory(path.Dir(sourcePath))
	if errno != 0 {
		return nil, errno
	}
	defer unix.Close(sourceDirectory)
	return n.make(ctx, name, out, func(directory int) error {
		return unix.Linkat(sourceDirectory, path.Base(sourcePath), directory, name, 0)
	})
}

// make creates a new entry at name with create, unless name is masked.
func (n *node) make(ctx context.Context, name string, out *fuse.EntryOut, create func(directory int) error) (*fs.Inode, syscall.Errno) {
	if n.view.rules.Masked(n.child(name)) {
		return nil, syscall.EACCES
	}
	directory, errno := n.directory()
	if errno != 0 {
		return nil, errno
	}
	defer unix.Close(directory)
	if err := create(directory); err != nil {
		return nil, fs.ToErrno(err)
	}
	var host syscall.Stat_t
	if errno := n.view.stat(n.child(name), &host); errno != 0 {
		return nil, errno
	}
	return n.adopt(ctx, &host, out), 0
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	return n.remove(name, 0)
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	return n.remove(name, unix.AT_REMOVEDIR)
}

// remove refuses a name above a masked entry too: the host keeps the entry
// beneath it.
func (n *node) remove(name string, flags int) syscall.Errno {
	if n.view.rules.Pinned(n.child(name)) {
		return syscall.EACCES
	}
	directory, errno := n.directory()
	if errno != 0 {
		return errno
	}
	defer unix.Close(directory)
	return fs.ToErrno(unix.Unlinkat(directory, name, flags))
}

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	destination, real := newParent.(*node)
	if !real || n.view.rules.Pinned(n.child(name)) || n.view.rules.Pinned(destination.child(newName)) {
		return syscall.EACCES
	}
	directory, errno := n.directory()
	if errno != 0 {
		return errno
	}
	defer unix.Close(directory)
	destinationDirectory, errno := destination.directory()
	if errno != 0 {
		return errno
	}
	defer unix.Close(destinationDirectory)
	return fs.ToErrno(unix.Renameat2(directory, name, destinationDirectory, newName, uint(flags)))
}

// Readdir lists the host's entries with each masked one swapped for its
// placeholder, and lists every placeholder whether or not the host has the
// entry, so a listing says nothing about the host's copy.
func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	directory := n.relative()
	fd, err := n.view.open(directory, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	if errno := n.view.guard(fd); errno != 0 {
		unix.Close(fd)
		return nil, errno
	}
	host, errno := fs.NewLoopbackDirStreamFd(fd)
	if errno != 0 {
		unix.Close(fd)
		return nil, errno
	}
	defer host.Close()
	entries := []fuse.DirEntry{}
	for host.HasNext() {
		entry, errno := host.Next()
		if errno != 0 {
			return nil, errno
		}
		if _, masked := n.view.placeholders[path.Join(directory, entry.Name)]; !masked {
			entries = append(entries, entry)
		}
	}
	for _, name := range n.view.rules.EntriesIn(directory) {
		stable := n.view.placeholders[path.Join(directory, name)]
		entries = append(entries, fuse.DirEntry{Name: name, Mode: stable.Mode, Ino: stable.Ino})
	}
	return fs.NewListDirStream(entries), 0
}
