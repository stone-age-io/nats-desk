package tray

import (
	"fmt"
	"os"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// None of these are wrapped by x/sys.
var (
	user32  = windows.NewLazySystemDLL("user32.dll")
	shell32 = windows.NewLazySystemDLL("shell32.dll")

	procRegisterClassEx       = user32.NewProc("RegisterClassExW")
	procCreateWindowEx        = user32.NewProc("CreateWindowExW")
	procDefWindowProc         = user32.NewProc("DefWindowProcW")
	procGetMessage            = user32.NewProc("GetMessageW")
	procDispatchMessage       = user32.NewProc("DispatchMessageW")
	procPostMessage           = user32.NewProc("PostMessageW")
	procRegisterWindowMessage = user32.NewProc("RegisterWindowMessageW")
	procSetForegroundWindow   = user32.NewProc("SetForegroundWindow")
	procGetCursorPos          = user32.NewProc("GetCursorPos")
	procCreatePopupMenu       = user32.NewProc("CreatePopupMenu")
	procAppendMenu            = user32.NewProc("AppendMenuW")
	procTrackPopupMenu        = user32.NewProc("TrackPopupMenu")
	procDestroyMenu           = user32.NewProc("DestroyMenu")
	procExtractIconEx         = shell32.NewProc("ExtractIconExW")
	procShellNotifyIcon       = shell32.NewProc("Shell_NotifyIconW")
)

const (
	nimAdd    = 0
	nimDelete = 2

	nifMessage = 1
	nifIcon    = 2
	nifTip     = 4

	wmNull      = 0x0000
	wmLButtonUp = 0x0202
	wmRButtonUp = 0x0205
	wmTray      = 0x8001 // WM_APP + 1: ours, sent by the shell for the icon

	tpmRightButton = 0x0002
	tpmReturnCmd   = 0x0100

	menuOpen = 1
	menuQuit = 2
)

// notifyIconData is NOTIFYICONDATAW. Its size is part of the call, so every
// field is here although most stay zero.
type notifyIconData struct {
	size            uint32
	hwnd            uintptr
	id              uint32
	flags           uint32
	callbackMessage uint32
	icon            uintptr
	tip             [128]uint16
	state           uint32
	stateMask       uint32
	info            [256]uint16
	version         uint32
	infoTitle       [64]uint16
	infoFlags       uint32
	guid            windows.GUID
	balloonIcon     uintptr
}

type wndClassEx struct {
	size, style                        uint32
	wndProc                            uintptr
	clsExtra, wndExtra                 int32
	instance, icon, cursor, background uintptr
	menuName, className                *uint16
	iconSm                             uintptr
}

type point struct{ x, y int32 }

type msg struct {
	hwnd    uintptr
	message uint32
	wParam  uintptr
	lParam  uintptr
	time    uint32
	pt      point
	private uint32
}

type icon struct {
	data           notifyIconData
	taskbarCreated uintptr
	onOpen, onQuit func()
	lastOpen       time.Time
}

func show(tip string, onOpen, onQuit func()) (func(), error) {
	t := &icon{onOpen: onOpen, onQuit: onQuit}
	ready := make(chan error, 1)
	go func() {
		// A window belongs to the thread that made it, and only that thread
		// gets its messages. Held for the life of the process.
		runtime.LockOSThread()
		err := t.create(tip)
		ready <- err
		if err == nil {
			t.loop()
		}
	}()
	if err := <-ready; err != nil {
		return nil, err
	}
	return func() { t.notify(nimDelete) }, nil
}

// create makes a window that is never shown, because the shell reports clicks
// on an icon as messages to a window. It is an ordinary window and not a
// message-only one: those do not receive the TaskbarCreated broadcast.
func (t *icon) create(tip string) error {
	class, _ := windows.UTF16PtrFromString("nats-desk-tray")
	created, _ := windows.UTF16PtrFromString("TaskbarCreated")
	t.taskbarCreated, _, _ = procRegisterWindowMessage.Call(uintptr(unsafe.Pointer(created)))

	wc := wndClassEx{wndProc: windows.NewCallback(t.wndProc), className: class}
	wc.size = uint32(unsafe.Sizeof(wc))
	if r, _, err := procRegisterClassEx.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		return fmt.Errorf("register window class: %w", err)
	}
	hwnd, _, err := procCreateWindowEx.Call(0, uintptr(unsafe.Pointer(class)), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)
	if hwnd == 0 {
		return fmt.Errorf("create window: %w", err)
	}

	t.data = notifyIconData{
		hwnd:            hwnd,
		id:              1,
		flags:           nifMessage | nifIcon | nifTip,
		callbackMessage: wmTray,
		icon:            exeIcon(),
	}
	t.data.size = uint32(unsafe.Sizeof(t.data))
	text, _ := windows.UTF16FromString(tip)
	copy(t.data.tip[:len(t.data.tip)-1], text)

	// A failure here is not an error. At sign-in we can be running before the
	// taskbar is, and it announces itself with TaskbarCreated when it comes.
	t.notify(nimAdd)
	return nil
}

func (t *icon) notify(what uintptr) {
	_, _, _ = procShellNotifyIcon.Call(what, uintptr(unsafe.Pointer(&t.data)))
}

func (t *icon) loop() {
	var m msg
	for {
		// 0 is WM_QUIT and -1 is an error; neither leaves anything to do.
		if r, _, _ := procGetMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0); int32(r) <= 0 {
			return
		}
		_, _, _ = procDispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
	}
}

func (t *icon) wndProc(hwnd, message, wParam, lParam uintptr) uintptr {
	switch message {
	case wmTray:
		switch lParam {
		case wmLButtonUp:
			t.open()
		case wmRButtonUp:
			t.menu()
		}
		return 0
	case t.taskbarCreated:
		// Explorer restarted, or has only now started, and has no icons.
		t.notify(nimAdd)
		return 0
	}
	r, _, _ := procDefWindowProc.Call(hwnd, message, wParam, lParam)
	return r
}

// open ignores a second click right after the first. People double-click tray
// icons, and that would open two windows.
func (t *icon) open() {
	if time.Since(t.lastOpen) < time.Second {
		return
	}
	t.lastOpen = time.Now()
	go t.onOpen()
}

func (t *icon) menu() {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer func() { _, _, _ = procDestroyMenu.Call(menu) }()
	for _, item := range []struct {
		id   uintptr
		text string
	}{{menuOpen, "Open nats-desk"}, {menuQuit, "Quit"}} {
		text, _ := windows.UTF16PtrFromString(item.text)
		_, _, _ = procAppendMenu.Call(menu, 0, item.id, uintptr(unsafe.Pointer(text)))
	}

	// Without the foreground call before, and the empty message after, the menu
	// does not close when the user clicks somewhere else. Both are documented
	// under TrackPopupMenu.
	var p point
	_, _, _ = procGetCursorPos.Call(uintptr(unsafe.Pointer(&p)))
	_, _, _ = procSetForegroundWindow.Call(t.data.hwnd)
	picked, _, _ := procTrackPopupMenu.Call(menu, tpmReturnCmd|tpmRightButton,
		uintptr(p.x), uintptr(p.y), 0, t.data.hwnd, 0)
	_, _, _ = procPostMessage.Call(t.data.hwnd, wmNull, 0, 0)

	switch picked {
	case menuOpen:
		t.open()
	case menuQuit:
		go t.onQuit()
	}
}

// exeIcon is the small icon the .syso put in this executable. Zero, if there
// is none, leaves a blank space in the tray that still works.
func exeIcon() uintptr {
	exe, err := os.Executable()
	if err != nil {
		return 0
	}
	path, err := windows.UTF16PtrFromString(exe)
	if err != nil {
		return 0
	}
	var small uintptr
	_, _, _ = procExtractIconEx.Call(uintptr(unsafe.Pointer(path)), 0, 0, uintptr(unsafe.Pointer(&small)), 1)
	return small
}
