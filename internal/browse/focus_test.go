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
