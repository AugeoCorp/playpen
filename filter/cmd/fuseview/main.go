// Command fuseview mounts a view of a project in which every masked path is
// an empty, read-only placeholder, whatever the host does to the file behind
// it. The share into the VM serves the view instead of the project.
//
//	fuseview <project> <mountpoint> [<masked>...]
//
// Each masked path is relative to the project and names a file or directory
// there, present or not. Once the view is mounted, fuseview writes "ready"
// and a newline to stdout. On SIGTERM, SIGINT or SIGHUP it unmounts lazily
// through fusermount3 and exits 0: the mountpoint is freed at once, and
// whatever still holds a file in the view, or a copy of its mount in another
// mount namespace, fails from then on.
//
// A usage error exits 2. Any other failure, including the view being
// unmounted by anyone else, writes one line to stderr and exits 1. Nothing
// fuseview writes holds file contents; it may name masked paths.
//
// The view runs as the user and needs fusermount3 and /dev/fuse.
package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"syscall"
)

func main() {
	if len(os.Args) < 3 {
		fmt.Fprintln(os.Stderr, "usage: fuseview <project> <mountpoint> [<masked>...]")
		os.Exit(2)
	}
	if err := run(os.Args[1], os.Args[2], os.Args[3:]); err != nil {
		fmt.Fprintln(os.Stderr, "fuseview:", err)
		os.Exit(1)
	}
}

func run(project, mountpoint string, masked []string) error {
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
	server, err := mount(project, mountpoint, masked)
	if err != nil {
		return err
	}
	served := make(chan struct{})
	go func() {
		server.Wait()
		close(served)
	}()
	fmt.Println("ready")
	select {
	case <-stop:
		// Not server.Unmount: it waits for the view to go everywhere, and a
		// copy in another mount namespace keeps it up until fuseview exits.
		lazy := exec.Command("fusermount3", "-u", "-z", mountpoint)
		lazy.Stderr = os.Stderr
		return lazy.Run()
	case <-served:
		return errors.New("the view was unmounted from outside")
	}
}
