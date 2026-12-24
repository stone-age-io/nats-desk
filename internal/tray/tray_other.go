//go:build !windows

package tray

func show(string, func(), func()) (func(), error) { return func() {}, nil }
