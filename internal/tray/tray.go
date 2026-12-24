// Package tray puts an icon in the Windows notification area while the app
// runs, so that a process with no window still has something to see, click and
// quit.
//
// Windows only. macOS would need cgo, which this project does without, and on
// Linux whether a tray exists at all depends on the desktop. Everywhere else
// Show does nothing; the Quit button in the settings panel works there too.
package tray

// Show adds the icon. A click calls onOpen; the right-click menu offers Open
// and Quit. Both are called on their own goroutine.
//
// The returned function takes the icon away again. Windows does not do that
// for a process that exits: a dead icon stays until the pointer passes over it.
func Show(tip string, onOpen, onQuit func()) (remove func(), err error) {
	return show(tip, onOpen, onQuit)
}
