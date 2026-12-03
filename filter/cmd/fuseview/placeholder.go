package main

import (
	"context"
	"os"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
)

// placeholder stands at a masked entry: an empty, read-only file or
// directory that never reaches the host. It implements only the operations
// below; go-fuse refuses every change, so nothing can be made in it, and
// its parent refuses to move, link or remove it. Each operation looks
// before it answers, so whatever the host keeps at the entry meanwhile is
// recorded.
type placeholder struct {
	fs.Inode
	view *view
}

var (
	_ fs.NodeLookuper  = (*placeholder)(nil)
	_ fs.NodeGetattrer = (*placeholder)(nil)
	_ fs.NodeStatfser  = (*placeholder)(nil)
	_ fs.NodeOpener    = (*placeholder)(nil)
	_ fs.NodeReader    = (*placeholder)(nil)
	_ fs.NodeReaddirer = (*placeholder)(nil)
)

func (p *placeholder) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	p.view.look()
	return nil, syscall.ENOENT
}

func (p *placeholder) Getattr(ctx context.Context, handle fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	p.view.look()
	out.Attr = placeholderAttributes(p.StableAttr())
	return 0
}

// Statfs answers with the project's file system. Left unanswered, go-fuse
// answers zeros, and qemu's 9p server divides by the block size when the
// guest opens the placeholder, which kills the VM with SIGFPE.
func (p *placeholder) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	p.view.look()
	return p.view.statfs(out)
}

func (p *placeholder) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	p.view.look()
	if flags&syscall.O_ACCMODE != syscall.O_RDONLY || flags&syscall.O_TRUNC != 0 {
		return nil, 0, syscall.EACCES
	}
	return nil, fuse.FOPEN_DIRECT_IO, 0
}

func (p *placeholder) Read(ctx context.Context, handle fs.FileHandle, destination []byte, offset int64) (fuse.ReadResult, syscall.Errno) {
	p.view.look()
	return fuse.ReadResultData(nil), 0
}

func (p *placeholder) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	p.view.look()
	return fs.NewListDirStream(nil), 0
}

func placeholderAttributes(stable fs.StableAttr) fuse.Attr {
	attributes := fuse.Attr{
		Ino:   stable.Ino,
		Mode:  stable.Mode | 0o444,
		Nlink: 1,
		Owner: fuse.Owner{Uid: uint32(os.Getuid()), Gid: uint32(os.Getgid())},
	}
	if stable.Mode == syscall.S_IFDIR {
		attributes.Mode |= 0o111
		attributes.Nlink = 2
	}
	return attributes
}
