//go:build !windows

package browse

func focus(func(string) bool) bool { return false }
