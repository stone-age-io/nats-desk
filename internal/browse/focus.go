package browse

// appTitle is the title in frontend/index.html. An app window shows exactly
// that, where an ordinary tab's window adds the browser's name.
const appTitle = "NATS Client"

// Focus brings an app window that is already open to the front, and reports
// whether there was one. Asking the browser for the same --app URL again does
// not do this: it opens a second window.
//
// Windows only, for the tray icon; elsewhere it finds nothing.
func Focus() bool { return focus(appTitle) }
