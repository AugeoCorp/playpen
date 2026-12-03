// Package mask holds the rules of a masked view of a project: which paths
// the guest may not reach, and which files the host has kept at them. It
// knows nothing of FUSE or of any operating system, so every backend that
// serves a view applies the same rules.
//
// Paths are slash-separated and relative to the project root, which is ".".
package mask

import (
	"fmt"
	"path"
	"slices"
	"strings"
	"sync"
)

// Rules are the masked entries of one project.
type Rules struct {
	entries []string
}

// New checks each entry where it comes in: it must name a path inside the
// project other than the root. An entry given twice is kept once.
func New(entries []string) (Rules, error) {
	clean := make([]string, 0, len(entries))
	for _, entry := range entries {
		relative := path.Clean(entry)
		if path.IsAbs(relative) || relative == "." || relative == ".." || strings.HasPrefix(relative, "../") {
			return Rules{}, fmt.Errorf("masked entry %q is not a path inside the project", entry)
		}
		if !slices.Contains(clean, relative) {
			clean = append(clean, relative)
		}
	}
	return Rules{entries: clean}, nil
}

// Entries lists the masked entries, cleaned, each once, in the order given.
func (r Rules) Entries() []string {
	return r.entries
}

// Masked is true for an entry and everything under it.
func (r Rules) Masked(relative string) bool {
	for _, entry := range r.entries {
		if relative == entry || strings.HasPrefix(relative, entry+"/") {
			return true
		}
	}
	return false
}

// Pinned is true where nothing may be moved or replaced: at an entry, under
// one, or above one, since moving a directory above an entry would carry the
// host's copy out from under the masked name.
func (r Rules) Pinned(relative string) bool {
	if r.Masked(relative) {
		return true
	}
	for _, entry := range r.entries {
		if relative == "." || strings.HasPrefix(entry, relative+"/") {
			return true
		}
	}
	return false
}

// EntriesIn names the entries that stand directly in a directory.
func (r Rules) EntriesIn(directory string) []string {
	names := []string{}
	for _, entry := range r.entries {
		if path.Dir(entry) == directory {
			names = append(names, path.Base(entry))
		}
	}
	return names
}

// Identity tells one host file from every other, including a later file
// that reuses its inode number. Birth is the file's creation time in
// nanoseconds, or zero where the file system does not keep one; without it,
// a new file that reuses the number is refused too.
type Identity struct {
	Device uint64
	Inode  uint64
	Birth  int64
}

// Record remembers every file that has stood at a masked entry. A file keeps
// its identity when the host renames or links it to another name, so it can
// be refused there too. The zero Record is empty and ready to use.
type Record struct {
	mutex      sync.Mutex
	identities map[Identity]bool
}

// Add remembers a file found at a masked entry.
func (r *Record) Add(identity Identity) {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	if r.identities == nil {
		r.identities = map[Identity]bool{}
	}
	r.identities[identity] = true
}

// Has is true for a file that has stood at a masked entry.
func (r *Record) Has(identity Identity) bool {
	r.mutex.Lock()
	defer r.mutex.Unlock()
	return r.identities[identity]
}
