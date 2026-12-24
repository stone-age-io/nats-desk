package browse

import "strings"

// appTitle is the title in frontend/index.html. While connected the page puts
// the connection's name in front of it.
const appTitle = "NATS Client"

// Focus brings an app window that is already open to the front, and reports
// whether there was one. Asking the browser for the same --app URL again does
// not do this: it opens a second window.
//
// Windows only; elsewhere it finds nothing.
func Focus() bool { return focus(isAppTitle) }

// isAppTitle reports whether a window title is an app window's. An ordinary
// tab's window does not match, because the browser adds its own name at the end.
func isAppTitle(title string) bool {
	return title == appTitle || strings.HasSuffix(title, " - "+appTitle)
}
