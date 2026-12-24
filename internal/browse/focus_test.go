package browse

import (
	"os"
	"strings"
	"testing"
)

// Changing the page's title without appTitle would make every tray click open
// another window, with nothing to say why.
func TestAppTitleMatchesThePage(t *testing.T) {
	b, err := os.ReadFile("../../frontend/index.html")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "<title>"+appTitle+"</title>") {
		t.Fatalf("frontend/index.html is not titled %q", appTitle)
	}
}

func TestIsAppTitle(t *testing.T) {
	for title, want := range map[string]bool{
		"NATS Client":                        true,
		"prod - NATS Client":                 true,
		"NATS Client - Google Chrome":        false,
		"prod - NATS Client - Google Chrome": false,
		"nats-desk is not running":           false,
		"":                                   false,
	} {
		if got := isAppTitle(title); got != want {
			t.Errorf("isAppTitle(%q) = %v, want %v", title, got, want)
		}
	}
}
