package browse

import (
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                  = windows.NewLazySystemDLL("user32.dll")
	procFindWindowEx        = user32.NewProc("FindWindowExW")
	procGetWindowText       = user32.NewProc("GetWindowTextW")
	procIsIconic            = user32.NewProc("IsIconic")
	procShowWindow          = user32.NewProc("ShowWindow")
	procSetForegroundWindow = user32.NewProc("SetForegroundWindow")
)

const swRestore = 9

func focus(match func(title string) bool) bool {
	// Every Chromium browser uses this class for its windows.
	class, _ := windows.UTF16PtrFromString("Chrome_WidgetWin_1")

	// Each call returns the window after the last one. The limit is there
	// because windows can change order while we look.
	var hwnd uintptr
	found := false
	for i := 0; i < 1000 && !found; i++ {
		hwnd, _, _ = procFindWindowEx.Call(0, hwnd, uintptr(unsafe.Pointer(class)), 0)
		if hwnd == 0 {
			return false
		}
		found = windows.IsWindowVisible(windows.HWND(hwnd)) && match(windowTitle(hwnd))
	}
	if !found {
		return false
	}

	// Only when minimised: restoring a maximised window would shrink it.
	if r, _, _ := procIsIconic.Call(hwnd); r != 0 {
		_, _, _ = procShowWindow.Call(hwnd, swRestore)
	}
	_, _, _ = procSetForegroundWindow.Call(hwnd)
	return true
}

func windowTitle(hwnd uintptr) string {
	var buf [512]uint16
	_, _, _ = procGetWindowText.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	return windows.UTF16ToString(buf[:])
}
