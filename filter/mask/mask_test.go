package mask

import (
	"slices"
	"testing"
)

func TestNew(t *testing.T) {
	t.Run("cleans each entry", func(t *testing.T) {
		rules, err := New([]string{"./.env", "sub//.env/", "a/../secrets"})
		if err != nil {
			t.Fatal(err)
		}
		want := []string{".env", "sub/.env", "secrets"}
		if got := rules.Entries(); !slices.Equal(got, want) {
			t.Errorf("Entries() = %q, want %q", got, want)
		}
	})

	t.Run("keeps an entry given twice once", func(t *testing.T) {
		rules, err := New([]string{".env", "./.env"})
		if err != nil {
			t.Fatal(err)
		}
		if got := rules.Entries(); !slices.Equal(got, []string{".env"}) {
			t.Errorf("Entries() = %q, want one .env", got)
		}
	})

	t.Run("accepts no entries", func(t *testing.T) {
		rules, err := New(nil)
		if err != nil {
			t.Fatal(err)
		}
		if rules.Masked(".env") {
			t.Error("a view with no entries masks .env")
		}
	})

	for _, entry := range []string{"/etc/passwd", ".", "", "..", "../outside", "sub/../../outside"} {
		t.Run("refuses "+entry+" as not inside the project", func(t *testing.T) {
			if _, err := New([]string{".env", entry}); err == nil {
				t.Errorf("New accepted %q", entry)
			}
		})
	}
}

func TestRules(t *testing.T) {
	rules, err := New([]string{".env", "sub/.env", "secrets"})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name           string
		path           string
		masked, pinned bool
	}{
		{"masks an entry at the root", ".env", true, true},
		{"masks a nested entry", "sub/.env", true, true},
		{"masks everything under a masked directory", "secrets/key", true, true},
		{"pins the directory above a nested entry", "sub", false, true},
		{"pins the root, which is above every entry", ".", false, true},
		{"leaves a name that only starts like an entry", ".env.example", false, false},
		{"leaves a directory that only starts like an entry", "secretsplus/key", false, false},
		{"leaves a sibling of a nested entry", "sub/other", false, false},
		{"leaves an entry's name in another directory", "other/.env", false, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := rules.Masked(c.path); got != c.masked {
				t.Errorf("Masked(%q) = %v, want %v", c.path, got, c.masked)
			}
			if got := rules.Pinned(c.path); got != c.pinned {
				t.Errorf("Pinned(%q) = %v, want %v", c.path, got, c.pinned)
			}
		})
	}

	t.Run("names the entries that stand in a directory", func(t *testing.T) {
		want := []string{".env", "secrets"}
		if got := rules.EntriesIn("."); !slices.Equal(got, want) {
			t.Errorf("EntriesIn(.) = %q, want %q", got, want)
		}
	})

	t.Run("names no entries in a directory without any", func(t *testing.T) {
		if got := rules.EntriesIn("secrets"); len(got) != 0 {
			t.Errorf("EntriesIn(secrets) = %q, want none", got)
		}
	})
}

func TestRecord(t *testing.T) {
	recorded := Identity{Device: 1, Inode: 42, Birth: 1000}

	t.Run("knows a file it recorded", func(t *testing.T) {
		var record Record
		record.Add(recorded)
		if !record.Has(recorded) {
			t.Error("a recorded file is unknown")
		}
	})

	t.Run("tells a later file that reuses the inode number from the recorded one", func(t *testing.T) {
		var record Record
		record.Add(recorded)
		if record.Has(Identity{Device: 1, Inode: 42, Birth: 2000}) {
			t.Error("a later file with the same inode number is known")
		}
	})

	t.Run("knows nothing when empty", func(t *testing.T) {
		var record Record
		if record.Has(recorded) {
			t.Error("an empty record knows a file")
		}
	})
}
