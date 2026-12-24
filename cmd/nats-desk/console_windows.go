package main

import (
	"os"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Neither is wrapped by x/sys, and both are plain kernel32 exports.
var (
	kernel32                  = windows.NewLazySystemDLL("kernel32.dll")
	procFreeConsole           = kernel32.NewProc("FreeConsole")
	procGetConsoleProcessList = kernel32.NewProc("GetConsoleProcessList")
)

// consoleFiles keeps the console's os.Files reachable for the life of the
// process, and must not be removed as unused. See detachConsole.
var consoleFiles []*os.File

// detachConsole closes the console window that a console-subsystem build is
// given when it is started from Explorer, the Run key or the natsdesk://
// handler, and reports whether it did.
//
// The release build is linked -H=windowsgui and never has a console, so this
// finds nothing to do there. It exists for every other way the binary gets
// built: a plain `go build`, or a `go install` run without
// -ldflags=-H=windowsgui. Both produce a console binary, and Windows opens a console
// window for it that stays for the life of the process - and closing that
// window kills the app. Detaching cannot stop the window appearing, only
// close it again at once, so such a build still flashes one up;
// -H=windowsgui remains the only real fix.
//
// A console shared with any other process is left alone. That is a terminal
// someone ran us from - `make dev`, or `nats-desk -version` at a prompt - and
// our output belongs in it.
func detachConsole() bool {
	var pids [2]uint32
	n, _, _ := procGetConsoleProcessList.Call(uintptr(unsafe.Pointer(&pids[0])), uintptr(len(pids)))
	if n != 1 {
		return false
	}

	// Note which standard handles are the console before leaving it. One a
	// parent redirected to a pipe or a file is still good afterwards, and
	// must keep working.
	type std struct {
		file **os.File
		id   uint32
	}
	var onConsole []std
	for _, s := range []std{
		{&os.Stdin, windows.STD_INPUT_HANDLE},
		{&os.Stdout, windows.STD_OUTPUT_HANDLE},
		{&os.Stderr, windows.STD_ERROR_HANDLE},
	} {
		var mode uint32
		if *s.file != nil && windows.GetConsoleMode(windows.Handle((*s.file).Fd()), &mode) == nil {
			onConsole = append(onConsole, s)
		}
	}

	if ok, _, _ := procFreeConsole.Call(); ok == 0 {
		return false
	}

	// Those handles now name a console we are no longer attached to.
	// Clearing them is what sends applog to its file, exactly as it does
	// for a -H=windowsgui build.
	//
	// The old files are kept, never dropped. FreeConsole has already closed
	// their handles, and an unreachable os.File closes its handle again when
	// it is garbage collected. By then Windows may have given that number to
	// one of the Go runtime's own handles, and the process dies.
	//
	// Windows is told as well, for the same reason: the runtime asks it for
	// stderr when it crashes, and would write to whatever has that number now.
	for _, s := range onConsole {
		consoleFiles = append(consoleFiles, *s.file)
		*s.file = nil
		_ = windows.SetStdHandle(s.id, 0)
	}
	return true
}
