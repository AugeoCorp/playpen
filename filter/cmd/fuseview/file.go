package main

import (
	"context"
	"syscall"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// file is a host file the guest has open. Every read and write checks it
// again, since the host can rename it onto a masked path while it is open.
// Its handles are opened with direct I/O, so no read is served from the
// kernel's page cache without coming here. It implements only the
// operations below; in particular it offers no passthrough descriptor,
// which would let the kernel read the host file without asking.
type file struct {
	fd   int
	view *view
}

var (
	_ fs.FileReader   = (*file)(nil)
	_ fs.FileWriter   = (*file)(nil)
	_ fs.FileFsyncer  = (*file)(nil)
	_ fs.FileReleaser = (*file)(nil)
)

// openFile opens a project path for the guest. A truncation waits until the
// file has passed the guard.
func (v *view) openFile(relative string, flags int, mode uint32) (*file, syscall.Errno) {
	fd, err := v.open(relative, flags&^(unix.O_APPEND|unix.O_TRUNC|fuse.FMODE_EXEC), mode)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	open := &file{fd: fd, view: v}
	if errno := v.guard(fd); errno != 0 {
		open.Release(context.Background())
		return nil, errno
	}
	if flags&unix.O_TRUNC != 0 {
		if err := unix.Ftruncate(fd, 0); err != nil {
			open.Release(context.Background())
			return nil, fs.ToErrno(err)
		}
	}
	return open, 0
}

// Read guards before and after the read: the host can rename the file onto
// a masked path and write to it between the first guard and the read, and
// then the data is dropped.
func (f *file) Read(ctx context.Context, destination []byte, offset int64) (fuse.ReadResult, syscall.Errno) {
	if errno := f.view.guard(f.fd); errno != 0 {
		return nil, errno
	}
	count, err := unix.Pread(f.fd, destination, offset)
	if err != nil {
		return nil, fs.ToErrno(err)
	}
	if errno := f.view.guard(f.fd); errno != 0 {
		return nil, errno
	}
	return fuse.ReadResultData(destination[:count]), 0
}

// Write guards before and after the write. If the host renames the file onto
// a masked path between the first guard and the write, the bytes have already
// landed in the masked file when the second guard refuses; the guest still
// can't read them back.
func (f *file) Write(ctx context.Context, data []byte, offset int64) (uint32, syscall.Errno) {
	if errno := f.view.guard(f.fd); errno != 0 {
		return 0, errno
	}
	count, err := unix.Pwrite(f.fd, data, offset)
	if err != nil {
		return 0, fs.ToErrno(err)
	}
	if errno := f.view.guard(f.fd); errno != 0 {
		return 0, errno
	}
	return uint32(count), 0
}

func (f *file) Fsync(ctx context.Context, flags uint32) syscall.Errno {
	return fs.ToErrno(unix.Fsync(f.fd))
}

func (f *file) Release(ctx context.Context) syscall.Errno {
	return fs.ToErrno(unix.Close(f.fd))
}
