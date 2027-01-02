// ============================================================================
// NATS WEB CLIENT - MAIN APPLICATION LOGIC
// ============================================================================
// This is the "brain" - wires UI events to NATS operations
// Architecture: UI events -> main.js handlers -> nats-client.js API -> UI updates

// ============================================================================
// IMPORTS
// ============================================================================

import { els } from "./dom.js";
import * as utils from "./utils.js";
import * as ui from "./ui.js";
import * as nats from "./api.js";
import * as storage from "./storage.js";
import * as dlg from "./dialogs.js";
import {
  STREAM_FIELDS, CONSUMER_FIELDS, KV_FIELDS, OBJECT_FIELDS, PURGE_FIELDS, PAUSE_FIELDS, RESET_FIELDS,
} from "./configform.js";
import * as topology from "./topology.js";
import { buildTree, renderTree, treeRows } from "./subjecttree.js";
import * as prob from "./problems.js";
import { renderAccount } from "./account.js";
import { drawReceivers } from "./receivers.js";
import { renderStreamHealth, renderStreamSilent } from "./streamhealth.js";
import { initPaneSplitters } from "./splitters.js";

// ============================================================================
// CONFIGURATION CONSTANTS
// ============================================================================

// Maximum messages to fetch from stream in one request
// Fetched as a single ordered-consumer batch; bounded to keep the DOM snappy
const MAX_STREAM_MSG_FETCH = 200;

// How long to batch up dropped-message reports before showing one toast
const DROP_REPORT_THROTTLE_MS = 3000;

// Default RPC timeout in milliseconds
const DEFAULT_RPC_TIMEOUT_MS = 2000;

// How often the map re-asks for what no heartbeat carries: leaf nodes over
// $SYS, and everything over :8222. Only while the map is on screen.
const TOPOLOGY_REFRESH_MS = 30000;
const CONSUMER_REFRESH_MS = 3000;

// Monitor wording, shared by more than one code path
const VIA_LABELS = { sys: "via $SYS", http: "via :8222" };
const ENDPOINT_NO_SOURCE = "Connect the system account, or add monitoring URLs, to ask the servers for these endpoints";
const ACCOUNT_NOT_CONNECTED = "Connect to NATS to see what your account can see about itself";

// ============================================================================
// APPLICATION STATE
// ============================================================================
// All mutable state in one place so grug can find it.
// Selection lives here rather than being read back out of the DOM.

const appState = {
  // Name of the currently selected stream (string) or null
  currentStream: null,

  // The selected stream's subjects as last loaded, and the branches left open
  subjects: null,
  subjExpanded: new Set(),

  // The last stream list, kept so that showing or hiding the KV and object
  // store streams needs no new request
  streams: [],
  streamsUnavailable: [], // [{ name, reason }]

  // The object store bucket and object on show, and the bucket's objects
  objBucket: null,
  objName: null,
  objects: [],
  // Aborts the uploads that are running, or null
  objUpload: null,

  // Key name -> its row in the list, for the currently watched bucket
  kvKeys: new Map(),

  // true = KV value textarea is visible; false = syntax-highlighted <pre>
  kvEditMode: false,

  // Name of the currently selected KV bucket (string) or null
  currentKvBucket: null,

  // The key in the editor and the revision it was at when loaded, as
  // { key, revision }, or null. A save is conditional on that revision, so
  // it is refused rather than replacing a change made since. Revision 0
  // means the key did not exist when loaded, and a save is then create-only.
  // Viewing an old revision from history does not change it: saving one is
  // "restore this", and must still be refused if HEAD has moved on.
  kvLoaded: null,
  // What we last put in the value editor. Anything else in it is the user's.
  kvValueSet: "",
  // The loaded value that came from, bytes included, or null.
  kvSource: null,

  // AsyncIterable streaming key change events. Must be stopped before
  // opening another bucket or the watcher leaks.
  currentKvWatcher: null,

  // Creds file text loaded from the selected profile (null if none)
  profileCredsText: null,

  // Every NATS CLI context the backend can see, as listed
  contexts: [],

  // Name of the context the connection form is using, or null for manual
  contextName: null,

  // The URL typed by hand, parked while a context owns the field
  manualUrl: "",

  // URL we are currently connected to - used to key saved subscriptions
  connectedUrl: null,

  // The saved connection we are connected as, { key, kind, name, url, color },
  // or null. kind is "context", "profile" or "manual" (a typed URL). The
  // switcher marks this row; the form's selection can differ from it.
  connectedAs: null,

  // Switcher: the row the keyboard has highlighted, and the row being
  // switched to, both by key. A switch in progress disables the list.
  connActiveKey: null,
  connBusyKey: null,

  // Set when a dialog closed the popover over the form: the field to focus
  // when it reopens, on the form rather than the list. See reopenConnForm.
  connReopenFocus: null,

  // Whether stream live-tail is running
  isTailing: false,

  // Monitoring: last status payload, the cluster grid, and the selected row
  monitorStatus: null,
  monitorServers: [],
  monitorServer: null,
  // The endpoint answer on screen: { key, via, name, at, answers | error, pending }
  monitorEndpoint: null,
  monitorEndpointSeq: 0,
  monitorAccountSeq: 0,
  // The :8222 card is open for editing although a source is in use
  monitorHttpEditing: false,
  monitorSysEditing: false,
  // The server pane's view, and what the map has had to ask for itself:
  // { via, at, leafs, routes, gateways, errors } - see refreshTopologyExtras
  monitorView: "grid",
  topologyExtras: null,
  topologySeq: 0,
  topologyAsking: null, // the source a refresh is out asking, null when none is
  topologyTimer: null,
  topologyDeferred: false,

  // Services: the last census, and what is selected in it. The backend keeps
  // nothing, so this is the only copy; servicesAt is null until a census has
  // run on this connection. The endpoint is held by name, because that is
  // what carries over from one instance to another - its subject usually
  // does not.
  services: [],
  servicesAt: null,
  serviceName: null,
  serviceId: null,
  serviceEndpoint: null,

  // Whether this platform can start the app at sign-in. Remembered because
  // the toggle is re-enabled after every write and must not become usable on
  // a platform that cannot honour it.
  autostartSupported: false,
  // The context to connect to when a window opens, "" for none
  autoConnect: "",
  // The context last connected through, "" if that was a typed URL
  lastContext: "",
};

// Native popover support - Chrome 114+, Safari 17+, Firefox 125+.
// Older browsers fall back to a class toggle (see toggleConnPopover).
const SUPPORTS_POPOVER = Object.prototype.hasOwnProperty.call(HTMLElement.prototype, "popover");

// ============================================================================
// INITIALIZATION
// ============================================================================

/**
 * Surface backend message drops.
 *
 * The backend caps how many messages it forwards per flush so a firehose
 * cannot outrun the renderer. That is the right trade, but a silent gap in a
 * message log is a lie, so the count is reported - throttled, because at a
 * rate high enough to drop, the reports would themselves become a flood.
 */
function setupDropReporting() {
  let pending = 0;
  let timer = null;

  nats.setProblemsHandler(onProblemsSeen);
  nats.setDroppedHandler((count) => {
    pending += count;
    if (timer) return;
    timer = setTimeout(() => {
      ui.showToast(`${pending.toLocaleString()} messages dropped - arriving faster than the log can render`, "info");
      pending = 0;
      timer = null;
    }, DROP_REPORT_THROTTLE_MS);
  });
}

/**
 * Say when the backend has gone. Without this the window looks perfectly
 * normal until something is clicked.
 *
 * Two cases, with different ways out. A backend that has stopped is started
 * the way the offline page does it, and this window notices when it is up. A
 * session that is no longer accepted needs a fresh window, which carries the
 * token; the browser shares the new cookie, so this window recovers as well.
 *
 * A backend that comes back may be a new process, which has forgotten the
 * monitoring URLs and the NATS connection, so they are put back.
 */
function setupBackendBanner() {
  let sessionExpired = false;

  nats.setBackendHandlers({
    onLost: (expired) => {
      sessionExpired = expired;
      els.backendBannerText.textContent = expired
        ? "This window's session has expired."
        : "nats-desk is not responding. It may have stopped.";
      els.btnBackendStart.textContent = expired ? "Open a fresh window" : "Start nats-desk";
      els.backendBanner.hidden = false;
    },
    onBack: (dropped) => {
      // Whatever this page loaded without a session failed, so start over.
      if (sessionExpired) {
        window.location.reload();
        return;
      }
      els.backendBanner.hidden = true;
      restoreMonitorHttp().then(loadMonitor);
      if (dropped) takeUpConnection(appState.lastContext);
    },
  });
  els.btnBackendStart.addEventListener("click", () => {
    window.location.href = sessionExpired ? "natsdesk://open" : "natsdesk://start";
  });
}

function initializeApp() {
  setupBackendBanner();

  // Early, so the backend counts this window as open from the moment it is.
  nats.openPushChannel();

  ui.initializeEventDelegation();
  ui.initializeLogScrollTracking();
  setupTabNavigation();
  setupSubTabNavigation();
  setupSubscriptionEventDelegation();
  setupConsumerEventDelegation();
  setupServiceEventDelegation();
  setupHeaderEditor();
  setupFallbackPopover(els.btnConnStatus, els.connPopover, handleConnPopoverOpen);
  setupFallbackPopover(els.btnSettings, els.settingsPopover);
  // The pill itself is clicked, so that the shortcut toggles exactly as it does.
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
    e.preventDefault();
    if (!document.querySelector("dialog[open]")) els.btnConnStatus.click();
  });
  setupSettings();
  registerServiceWorker();
  initPaneSplitters();
  setupDropReporting();

  refreshHistoryUi();
  refreshProfileUi();
  refreshTemplateUi();
  // Read now: handleUrlParameters below may strip them from the address.
  const params = new URLSearchParams(window.location.search);
  Promise.all([refreshContextUi(), loadDesktopSettings()]).then(() => {
    // A link that names a server is a request for that server.
    if (!params.has("url") && !params.has("connect")) takeUpConnection(appState.autoConnect);
  });

  nats.setMonitorHandlers({
    onServers: handleMonitorServers,
    onEvent: ui.appendMonitorEvent,
    onStatus: applyMonitorStatus,
  });
  setMonitorView(storage.getMonitorView());
  // Order matters: restoring the URLs re-registers them with the backend, and
  // loadMonitor then reports a status that includes them.
  restoreMonitorHttp().then(loadMonitor);

  // Restore log direction before anything can render into the log
  ui.setNewestFirst(storage.getLogNewestFirst(), { reflow: false });
  ui.clearLogs();
  ui.renderHeaderRows({});

  const savedUrl = storage.getLastUrl();
  if (savedUrl) els.url.value = savedUrl;

  // Start in the disconnected state so [data-requires-conn] controls disable
  ui.setConnectionState("disconnected");

  handleUrlParameters();
}

/**
 * Top-level tabs are data-driven: a tab button and a matching
 * [data-tab-panel] section is all a new section needs.
 */
function setupTabNavigation() {
  // Only a tab that still exists; an unknown name would hide every panel.
  // What the tab shows is loaded once there is a connection.
  const last = storage.getLastTab();
  if ([...els.tabBar.querySelectorAll(".tab")].some((b) => b.dataset.tab === last)) ui.switchTab(last);

  els.tabBar.addEventListener("click", (e) => {
    const btn = e.target.closest(".tab");
    if (!btn) return;
    const name = btn.dataset.tab;
    ui.switchTab(name);
    storage.setLastTab(name);

    // Monitoring works with no NATS connection at all: $SYS and :8222 are
    // their own connections. So it reloads before the guard, not after it.
    if (name === "monitor") loadMonitor();

    if (!nats.isConnected()) return;
    if (name === "kv") loadKvBucketsWrapper();
    else if (name === "obj") loadObjBuckets();
    else if (name === "stream") loadStreamsWrapper();
    else if (name === "problems") loadProblems();
    else if (name === "services") loadServices();
  });
}

/** Sub-tabs inside detail panes, delegated the same way. */
function setupSubTabNavigation() {
  document.querySelectorAll(".subtabs").forEach((nav) => {
    nav.addEventListener("click", (e) => {
      const btn = e.target.closest(".subtab");
      if (!btn) return;
      ui.switchSubTab(nav.dataset.subtabs, btn.dataset.subtab);

      // Opening the account view is asking for it; there is no second step.
      if (nav.dataset.subtabs === "monitor" && btn.dataset.subtab === "account") {
        handleMonAccountLoad();
      }
      if (nav.dataset.subtabs === "stream" && btn.dataset.subtab === "consumers") loadConsumers();
      if (nav.dataset.subtabs === "stream" && btn.dataset.subtab === "subjects") loadSubjects();
    });
  });
}

function setupSubscriptionEventDelegation() {
  els.subList.addEventListener("click", (e) => {
    // Unsubscribe
    if (e.target.classList.contains("danger")) {
      const subId = parseInt(e.target.dataset.subId, 10);
      if (!isNaN(subId)) handleUnsubscribe(subId);
      return;
    }
    // Click the subject to target it for publishing. closest() rather than a
    // tag check so the filter badge nested in the span is not a dead zone
    const label = e.target.closest("span[data-subject]");
    if (label) {
      els.pubSubject.value = label.dataset.subject;
      ui.switchTab("msg");
      els.pubSubject.focus();
    }
  });
}

/**
 * Header key/value rows: add, remove, and keep the count badge in sync.
 * Rows are delegated because they are created and destroyed freely.
 */
function setupHeaderEditor() {
  els.btnHeaderAdd.addEventListener("click", () => {
    const row = ui.addHeaderRow();
    row.querySelector(".header-key").focus();
  });

  els.headerRows.addEventListener("click", (e) => {
    if (!e.target.classList.contains("header-remove")) return;
    e.target.closest(".header-row").remove();
    // Never leave the editor with nothing to type into
    if (!els.headerRows.querySelector(".header-row")) ui.addHeaderRow();
    ui.updateHeaderCount();
  });

  els.headerRows.addEventListener("input", () => ui.updateHeaderCount());
}

function refreshHistoryUi() {
  ui.renderHistoryDatalist("subHistory", storage.getSubjectHistory());
  ui.renderHistoryDatalist("urlHistory", storage.getUrlHistory());
}

/**
 * Handle URL parameters for deep linking
 * Supports auto-connection with pre-filled credentials
 */
function handleUrlParameters() {
  const urlParams = new URLSearchParams(window.location.search);
  const paramUrl = urlParams.get("url");
  const paramToken = urlParams.get("token");
  const paramUser = urlParams.get("user");
  const paramPass = urlParams.get("pass");
  const autoConnect = urlParams.has("connect");

  if (paramUrl) els.url.value = paramUrl;
  if (paramToken) els.authToken.value = paramToken;
  if (paramUser) els.authUser.value = paramUser;
  if (paramPass) els.authPass.value = paramPass;

  // Strip credentials from the address bar so they don't persist
  // in browser history / bookmarks / screen shares
  if (paramToken || paramUser || paramPass) {
    history.replaceState(null, "", window.location.pathname);
  }

  if (autoConnect) setTimeout(() => handleConnect(), 100);
}

initializeApp();

// ============================================================================
// POPOVERS
// ============================================================================

/** Open/close a popover on a browser too old for the popover API. */
function setupFallbackPopover(btn, pop, onOpen = null) {
  if (SUPPORTS_POPOVER) {
    // popovertarget in the markup does the opening
    if (onOpen) pop.addEventListener("toggle", (e) => { if (e.newState === "open") onOpen(); });
    return;
  }

  btn.addEventListener("click", () => {
    if (pop.classList.toggle("fallback-open") && onOpen) onOpen();
  });
  document.addEventListener("click", (e) => {
    if (!pop.contains(e.target) && !btn.contains(e.target)) {
      pop.classList.remove("fallback-open");
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") pop.classList.remove("fallback-open");
  });
}

function closePopover(pop) {
  if (SUPPORTS_POPOVER) {
    try { pop.hidePopover(); } catch { /* already closed */ }
  } else {
    pop.classList.remove("fallback-open");
  }
}

const closeConnPopover = () => closePopover(els.connPopover);

// ============================================================================
// APP SETTINGS
// ============================================================================

/**
 * Register the service worker.
 *
 * One job: the offline page. When this window is an installed app and the
 * backend is not running, a navigation lands on the browser's own connection
 * error, which has nothing in it anyone can press - see public/sw.js.
 *
 * Unawaited on purpose. Nothing in the app depends on it, and a browser that
 * declines simply keeps behaving the way it did before.
 */
function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((err) => {
    console.warn("service worker registration failed:", err);
  });
}

function setupSettings() {
  els.setAutostart.addEventListener("change", handleAutostartToggle);
  els.setQuitOnClose.addEventListener("change", handleQuitOnCloseToggle);
  els.setAutoConnect.addEventListener("change", handleAutoConnectChange);
  els.btnQuit.addEventListener("click", handleQuit);
}

async function loadDesktopSettings() {
  let info;
  try {
    info = await nats.getDesktop();
  } catch (err) {
    // Deliberately not a toast. This runs on every load, and a panel nobody
    // has opened yet is not worth interrupting anyone over; the message is
    // there when they do open it.
    setAutostartHint(err.message);
    return;
  }

  appState.autostartSupported = !!info.autostartSupported;

  els.setVersion.textContent = info.version || "";
  els.setExe.textContent = info.executable || "unknown";
  els.setExe.title = info.executable || "";

  // No log path means the log is going to a terminal, where whoever started
  // the process can already read it.
  els.setLogRow.hidden = !info.logPath;
  els.setLog.textContent = info.logPath || "";
  els.setLog.title = info.logPath || "";

  els.setAutostart.checked = !!info.autostart;
  els.setAutostart.disabled = !appState.autostartSupported;
  setAutostartHint(
    appState.autostartSupported ? info.autostartError : "Not available on this platform",
  );

  els.setQuitOnClose.checked = !!info.quitOnClose;

  appState.autoConnect = info.autoConnect || "";
  renderAutoConnect();
}

/**
 * The auto-connect picker. A chosen context that has since been deleted stays
 * in the list, because showing "Nothing" would hide why opening a window
 * reports an error.
 */
function renderAutoConnect() {
  const items = appState.contexts.map((c) => ({ name: c.name }));
  const chosen = appState.autoConnect;
  if (chosen && !items.some((i) => i.name === chosen)) {
    items.push({ name: chosen, label: `${chosen}  (not found)` });
  }
  ui.renderNamedOptions(els.setAutoConnect, items, "Nothing");
  els.setAutoConnect.value = chosen;
}

async function handleAutoConnectChange() {
  const wanted = els.setAutoConnect.value;
  try {
    await nats.setAutoConnect(wanted);
    appState.autoConnect = wanted;
    ui.showToast(wanted ? `New windows will connect to '${wanted}'` : "Auto-connect turned off", "success");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
  renderAutoConnect();
}

/**
 * Stop the process. The browser may refuse to close the window; then the
 * banner takes over, and its Start button is the way back.
 */
async function handleQuit() {
  try {
    await nats.quitBackend();
    window.close();
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

function setAutostartHint(msg) {
  els.setAutostartHint.textContent = msg || "";
  els.setAutostartHint.hidden = !msg;
}

async function handleAutostartToggle() {
  const wanted = els.setAutostart.checked;
  els.setAutostart.disabled = true;
  try {
    await nats.setAutostart(wanted);
    setAutostartHint("");
    ui.showToast(
      wanted ? "nats-desk will start when you sign in" : "Autostart turned off",
      "success",
    );
  } catch (err) {
    // Put the checkbox back. It reports what the machine is set to, and a
    // write that failed did not change that.
    els.setAutostart.checked = !wanted;
    setAutostartHint(err.message);
    ui.showToast(err.message, "error");
  } finally {
    els.setAutostart.disabled = !appState.autostartSupported;
  }
}

async function handleQuitOnCloseToggle() {
  const wanted = els.setQuitOnClose.checked;
  els.setQuitOnClose.disabled = true;
  try {
    await nats.setQuitOnClose(wanted);
    ui.showToast(
      wanted ? "nats-desk will quit when its last window closes" : "nats-desk will keep running in the background",
      "success",
    );
  } catch (err) {
    // As for autostart: the checkbox reports the stored setting, and a write
    // that failed did not change it.
    els.setQuitOnClose.checked = !wanted;
    ui.showToast(err.message, "error");
  } finally {
    els.setQuitOnClose.disabled = false;
  }
}

// ============================================================================
// CONNECTION HANDLERS
// ============================================================================

/**
 * Reset every data pane to its disconnected state.
 * Called on disconnect and on connection loss.
 */
function resetDataPanels() {
  ui.setEmpty(els.kvBucketList, "Not connected");
  ui.setEmpty(els.streamList, "Not connected");
  cleanupKvUi();
  ui.setEmpty(els.objBucketList, "Not connected");
  // Or the rest of the files would go to the next connection's bucket
  appState.objUpload?.abort();
  clearObjBucket();

  appState.currentStream = null;
  appState.streams = [];
  appState.streamsUnavailable = [];
  els.streamBackingRow.hidden = true;
  els.streamDetailView.hidden = true;
  els.streamEmptyState.hidden = false;

  resetServicesUi("Not connected");
  resetProblems();

  // The account view describes the connection that just went away.
  ui.setEmpty(els.monAccount, ACCOUNT_NOT_CONNECTED);
}

/**
 * The form's Connect button. Connecting replaces whatever is live, the same
 * as picking a row in the list, so the form stays usable for adding or
 * changing a connection while connected; Disconnect is in the list's footer.
 */
async function handleConnect() {
  if (connLive() && !(await disconnectNats({ quiet: true }))) return;
  await connectNats();
}

/** Is there a connection, working or trying to get back? */
function connLive() {
  const state = document.body.dataset.conn;
  return state === "connected" || state === "reconnecting";
}

/**
 * Drop the connection and everything that belonged to it. `quiet` skips the
 * toast, for a switch, where the connect that follows says what happened.
 * Returns false if it failed, or the user chose to keep an unsaved KV edit.
 */
async function disconnectNats({ quiet = false } = {}) {
  if (!(await okToDropKvEdit())) return false;
  try {
    stopTailUi();
    await nats.disconnect();
    ui.setConnectionState("disconnected");

    appState.currentKvBucket = null;
    appState.currentKvWatcher = null;
    appState.connectedUrl = null;
    appState.connectedAs = null;
    resetDataPanels();

    if (!quiet) ui.showToast("Disconnected", "info");
    refreshMonitorStatus();
    return true;
  } catch (err) {
    console.error("Error during disconnect:", err);
    ui.showToast(`Disconnect error: ${err.message}`, "error");
    return false;
  } finally {
    renderConnSwitcher();
  }
}

/**
 * Which saved connection the form is about to connect with, as the switcher
 * keys it. A typed URL is "manual": it has no row of its own until saved.
 */
function formIdentity(url) {
  if (appState.contextName) {
    const ctx = appState.contexts.find((c) => c.name === appState.contextName);
    return { key: `context:${appState.contextName}`, kind: "context", name: appState.contextName, url, color: ctx?.color || "" };
  }
  const profile = els.profileSelect.value;
  if (profile) return { key: `profile:${profile}`, kind: "profile", name: profile, url, color: "" };
  let host = url;
  try { host = new URL(url).host || url; } catch { /* not a URL the parser knows */ }
  return { key: "manual", kind: "manual", name: host, url, color: "" };
}

/** Connection status as the backend pushes it, for the live connection. */
function handleNatsStatus(status, err) {
  ui.setConnectionState(status, appState.connectedUrl);
  if (status === "disconnected") {
    // Connection lost - clear per-connection state so the UI
    // doesn't act on stale handles after a manual reconnect
    appState.currentKvBucket = null;
    appState.currentKvWatcher = null;
    appState.connectedUrl = null;
    appState.connectedAs = null;
    resetDataPanels();
    stopTailUi();
    refreshMonitorStatus();
    if (err) ui.showToast(`Connection lost: ${err.message}`, "error");
  } else if (status === "connected") {
    ui.showToast("Reconnected", "success");
  }
  renderConnSwitcher();
}

const handleNatsStats = (stats) => ui.setRtt(stats.rtt);

/**
 * Show the connection that is now live, named after what the form holds, and
 * load what depends on it.
 */
async function showConnected(url, state = "connected") {
  appState.connectedUrl = url;
  appState.connectedAs = formIdentity(url);
  appState.lastContext = appState.connectedAs.kind === "context" ? appState.connectedAs.name : "";
  ui.setConnectionState(state, url);
  ui.setConnIdentity(
    appState.connectedAs.kind === "manual" ? "" : appState.connectedAs.name,
    appState.connectedAs.color,
  );
  ui.renderLogDivider(`Connected to ${appState.connectedAs.name}`);
  closeConnPopover();
  renderConnSwitcher();
  refreshMonitorStatus();
  if (ui.getActiveTab() === "monitor" && activeMonitorSubtab() === "account") {
    handleMonAccountLoad();
  }

  await restoreSubscriptions(url);

  const tab = ui.getActiveTab();
  if (tab === "kv") loadKvBucketsWrapper();
  else if (tab === "obj") loadObjBuckets();
  else if (tab === "stream") loadStreamsWrapper();
  else if (tab === "services") loadServices();
  if (tab === "problems") loadProblems();
  else countProblems();
}

/**
 * What a window does about a connection when it opens, and when the backend
 * comes back without the one it had. One that is already live is taken up as
 * it is: connecting again would cut off the window that made it. Otherwise it
 * connects to the named context, or to nothing for "".
 */
async function takeUpConnection(name) {
  let live;
  try {
    live = await nats.attachToNats(handleNatsStatus, handleNatsStats);
  } catch (err) {
    console.error("Could not ask the backend for its connection:", err);
    return;
  }
  // The user was quicker than we were.
  if (appState.connectedAs || appState.connBusyKey) return;

  if (live) {
    els.contextSelect.value = live.context;
    applyContextSelection();
    els.url.value = live.url;
    await showConnected(live.url, live.reconnecting ? "reconnecting" : "connected");
    return;
  }

  if (!name) return;
  if (!appState.contexts.some((c) => c.name === name)) {
    ui.showToast(`Could not connect: there is no context '${name}'`, "error");
    return;
  }
  await switchConnection(`context:${name}`);
}

/** Connect with whatever the form holds. Returns whether it worked. */
async function connectNats() {
  const contextName = appState.contextName;
  const url = els.url.value.trim();
  if (!url) {
    ui.showToast("Please enter a server URL", "error");
    return false;
  }

  try {
    // Typed URLs go in the history. A context's does not: it was not typed,
    // and the context picker already lists it.
    if (!contextName) {
      storage.saveUrl(url);
      storage.addUrlToHistory(url);
      refreshHistoryUi();
    }

    els.statusText.textContent = "Connecting…";
    els.btnConnect.disabled = true;

    // A freshly picked .creds file wins over creds stored in the profile
    let credsText = null;
    if (els.creds.files.length > 0) {
      credsText = await els.creds.files[0].text();
    } else if (appState.profileCredsText) {
      credsText = appState.profileCredsText;
    }

    const authOptions = {
      context: contextName,
      credsText,
      user: els.authUser.value.trim(),
      pass: els.authPass.value.trim(),
      token: els.authToken.value.trim(),
    };

    const res = await nats.connectToNats(url, authOptions, handleNatsStatus, handleNatsStats);
    ui.showToast(
      contextName ? `Connected using context '${contextName}'` : "Connected to NATS",
      "success"
    );
    // The pill and the saved subscriptions are keyed on the URL that was
    // dialled, which for a context only the backend knows for certain.
    await showConnected(res.url || url);
    return true;
  } catch (err) {
    console.error("Connection error:", err);
    ui.setConnectionState("disconnected");
    ui.showToast(err.message, "error");
    return false;
  } finally {
    els.btnConnect.disabled = false;
  }
}

function handleShowServerInfo() {
  const info = nats.getServerInfo();
  dlg.infoDialog({
    title: "Server information",
    text: info ? JSON.stringify(info, null, 2) : "Not connected.",
  });
}

els.btnConnect.addEventListener("click", handleConnect);
els.btnInfo.addEventListener("click", handleShowServerInfo);

// ============================================================================
// CONNECTION SWITCHER
// ============================================================================
// The pill opens a list of every saved connection, and one click switches to
// one: disconnect, connect, done. NATS CLI contexts and profiles share the
// list, because to someone switching they are the same thing - a name for a
// server and a way in. The form is behind "+ New connection" and a profile's
// edit button, for the less common job of adding or changing one.

/** Every saved connection, contexts and profiles together, by name. */
function connEntries() {
  const contexts = appState.contexts.map((c) => ({
    key: `context:${c.name}`,
    kind: "context",
    name: c.name,
    url: c.url,
    color: c.color || "",
    note: c.selected ? "context · CLI default" : "context",
    search: `${c.name} ${c.url} ${c.description || ""}`,
    editable: true,
  }));
  const profiles = storage.getProfiles().map((p) => ({
    key: `profile:${p.name}`,
    kind: "profile",
    name: p.name,
    url: p.url || "",
    color: "",
    note: "profile",
    search: `${p.name} ${p.url || ""}`,
    editable: true,
    convertible: true,
  }));
  return [...contexts, ...profiles].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
}

/**
 * Redraw the list for the current filter and return the rows shown. A typed
 * URL has no saved row, so while it is live it gets one at the top - without
 * it the list would show nothing as connected, and nowhere to disconnect.
 */
function renderConnSwitcher() {
  const entries = connEntries();
  const cur = appState.connectedAs;
  if (cur?.kind === "manual" && connLive()) {
    entries.unshift({
      key: "manual", kind: "manual", name: cur.name, url: cur.url, color: "",
      note: "not saved", search: `${cur.name} ${cur.url}`, editable: true,
    });
  }
  // The form's back button, only when the list has something to go back to.
  els.btnConnBack.hidden = entries.length === 0;

  const term = els.connFilter.value.trim().toLowerCase();
  const shown = term ? entries.filter((e) => e.search.toLowerCase().includes(term)) : entries;
  if (!shown.some((e) => e.key === appState.connActiveKey)) {
    appState.connActiveKey = shown[0]?.key ?? null;
  }

  ui.renderConnList(shown, {
    currentKey: connLive() ? cur?.key : null,
    activeKey: appState.connActiveKey,
    busyKey: appState.connBusyKey,
    emptyText: term ? "No saved connection matches" : "No saved connections yet",
  });
  els.btnConnDisconnect.hidden = !connLive();
  return shown;
}

function showConnView(view) {
  els.connListView.hidden = view !== "list";
  els.connFormView.hidden = view !== "form";
}

/**
 * The popover opened: on the list, or on the form if the list is empty or a
 * dialog has just closed the form (reopenConnForm).
 */
function handleConnPopoverOpen() {
  const reopen = appState.connReopenFocus;
  appState.connReopenFocus = null;
  els.connFilter.value = "";
  appState.connActiveKey = null;
  const hasRows = renderConnSwitcher().length > 0;
  const onForm = !!reopen || !hasRows;
  showConnView(onForm ? "form" : "list");
  setTimeout(() => (reopen || (onForm ? els.url : els.connFilter)).focus(), 0);
  // Contexts are files the nats CLI can change while this runs.
  refreshContextUi();
}

function openConnPopover() {
  const open = SUPPORTS_POPOVER
    ? els.connPopover.matches(":popover-open")
    : els.connPopover.classList.contains("fallback-open");
  if (open) {
    handleConnPopoverOpen();
  } else if (SUPPORTS_POPOVER) {
    els.connPopover.showPopover(); // its toggle event calls handleConnPopoverOpen
  } else {
    els.connPopover.classList.add("fallback-open");
    handleConnPopoverOpen();
  }
}

/**
 * Bring the form back after a dialog closed it. Opening a modal dialog closes
 * any open popover, so a save that stops to ask something, or fails, would
 * otherwise leave nothing on screen to correct.
 */
function reopenConnForm(focusEl = els.url) {
  appState.connReopenFocus = focusEl;
  openConnPopover();
}

/** Point the form at a saved connection, which is what connectNats reads. */
function selectInForm(entry) {
  if (entry.kind === "context") {
    els.contextSelect.value = entry.name;
    applyContextSelection();
  } else {
    els.profileSelect.value = entry.name;
    handleProfileChange();
  }
}

/** One click: drop whatever is live and connect to this row. */
async function switchConnection(key) {
  if (appState.connBusyKey) return;
  if (appState.connectedAs?.key === key && connLive()) {
    closeConnPopover();
    return;
  }
  const entry = connEntries().find((e) => e.key === key);
  if (!entry) return;

  appState.connBusyKey = key;
  renderConnSwitcher();
  try {
    if (connLive() && !(await disconnectNats({ quiet: true }))) return;
    selectInForm(entry);
    // Closes the popover on success. On failure the list stays open, with
    // the error in a toast, so another row is one click away.
    await connectNats();
  } finally {
    appState.connBusyKey = null;
    renderConnSwitcher();
  }
}

/**
 * A row's edit button. A context opens its file, as everywhere else; a
 * profile opens in the form, where Save as context converts it. The live
 * typed-URL row opens the form as it was connected, credentials and all -
 * the way to save that connection, since "+ New connection" clears them.
 */
function handleConnEdit(key) {
  if (key === "manual") {
    showConnView("form");
    els.url.focus();
    return;
  }
  const entry = connEntries().find((e) => e.key === key);
  if (!entry) return;
  if (entry.kind === "context") {
    editContext(entry.name, { select: false });
    return;
  }
  els.profileSelect.value = entry.name;
  handleProfileChange();
  showConnView("form");
  els.url.focus();
}

/**
 * Start a connection from nothing. The credentials go too: left over from
 * the last profile, they would be sent to a server nobody meant to give them
 * to, out of sight below the URL. The URL stays, selected, because the next
 * server is often a variation on the last one.
 */
function handleConnNew() {
  if (appState.contextName) {
    els.contextSelect.value = "";
    applyContextSelection();
  }
  els.profileSelect.value = "";
  handleProfileChange();
  els.authUser.value = "";
  els.authPass.value = "";
  els.authToken.value = "";
  els.creds.value = "";
  showConnView("form");
  els.url.focus();
  els.url.select();
}

/**
 * A profile row's Convert: load the profile into the form and save it as a
 * context. The form is shown first, so that if the save stops to ask for a
 * missing password, the field it points at is on screen.
 */
function handleConnConvert(key) {
  const entry = connEntries().find((e) => e.key === key);
  if (entry?.kind !== "profile") return;
  els.profileSelect.value = entry.name;
  handleProfileChange();
  showConnView("form");
  handleSaveAsContext();
}

els.connList.addEventListener("click", (e) => {
  const convert = e.target.closest("[data-convert]");
  if (convert) {
    handleConnConvert(convert.dataset.convert);
    return;
  }
  const edit = e.target.closest("[data-edit]");
  if (edit) {
    handleConnEdit(edit.dataset.edit);
    return;
  }
  const row = e.target.closest(".conn-row-main");
  if (row) switchConnection(row.dataset.key);
});

els.connFilter.addEventListener("input", () => {
  appState.connActiveKey = null;
  renderConnSwitcher();
});

// Arrows move the highlight, Enter switches to it - so a connection is
// reachable without the mouse: open the pill, type part of a name, Enter.
els.connFilter.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
  e.preventDefault();
  const shown = renderConnSwitcher();
  if (!shown.length) return;
  if (e.key === "Enter") {
    if (appState.connActiveKey) switchConnection(appState.connActiveKey);
    return;
  }
  const i = shown.findIndex((x) => x.key === appState.connActiveKey);
  const next = e.key === "ArrowDown" ? Math.min(i + 1, shown.length - 1) : Math.max(i - 1, 0);
  appState.connActiveKey = shown[next].key;
  renderConnSwitcher();
  els.connList.querySelector(".conn-row.is-active")?.scrollIntoView({ block: "nearest" });
});

els.btnConnNew.addEventListener("click", handleConnNew);
els.btnConnBack.addEventListener("click", () => {
  showConnView("list");
  els.connFilter.focus();
});
els.btnConnDisconnect.addEventListener("click", () => disconnectNats());

// ============================================================================
// CONNECTION PROFILE HANDLERS
// ============================================================================
// Profiles are connections kept in this browser's storage, from before Save
// made NATS CLI contexts. They still connect and can be deleted; nothing new
// is saved as one. Save as context converts one: load it into the form, then
// save. See handleSaveAsContext.

function refreshProfileUi() {
  const profiles = storage.getProfiles();
  const selected = els.profileSelect.value;
  ui.renderNamedOptions(els.profileSelect, profiles, "-- No Profile --");
  els.profileSelect.value = profiles.some((p) => p.name === selected) ? selected : "";
  els.profileField.hidden = profiles.length === 0;
  els.btnProfileDelete.hidden = !els.profileSelect.value;
  renderConnSwitcher();
}

function handleProfileChange() {
  const profile = storage.getProfile(els.profileSelect.value);
  appState.profileCredsText = null;
  els.credsHint.hidden = true;
  els.btnProfileDelete.hidden = !profile;

  if (!profile) return;

  // A profile and a context both own the URL and the credentials, so picking
  // one drops the other rather than leaving it unclear which is in effect.
  if (appState.contextName) {
    els.contextSelect.value = "";
    applyContextSelection();
  }

  els.url.value = profile.url || "";
  els.authUser.value = profile.user || "";
  els.authPass.value = profile.pass || "";
  els.authToken.value = profile.token || "";
  els.creds.value = "";

  if (profile.credsText) {
    appState.profileCredsText = profile.credsText;
    els.credsHint.hidden = false;
  }
}

/**
 * Save what the form holds as a new NATS CLI context, which the nats CLI can
 * use too. This is also how a profile is converted: load it into the form
 * (its row's Convert button does that, then calls this) and save.
 *
 * Only the credential a connect would use goes in - creds, then token, then
 * user and password, the order connect applies them - because natscontext
 * refuses a context with two kinds, and the others were never used anyway.
 * A .creds file's text is handed to the backend, which writes it next to the
 * contexts: a context can only point at a file.
 */
async function handleSaveAsContext() {
  const url = els.url.value.trim();
  if (!url) {
    ui.showToast("Enter a server URL first", "error");
    return;
  }
  const fromProfile = els.profileSelect.value || "";

  // A freshly picked .creds file wins over one the profile holds, as it does
  // when connecting.
  let credsText = null;
  if (els.creds.files.length > 0) credsText = await els.creds.files[0].text();
  else if (appState.profileCredsText) credsText = appState.profileCredsText;
  const token = els.authToken.value.trim();
  const user = els.authUser.value.trim();
  const pass = els.authPass.value.trim();

  const config = {
    url,
    description: fromProfile ? `Converted from the nats-desk profile '${fromProfile}'` : "",
  };
  if (!credsText) {
    if (token) config.token = token;
    else if (user) {
      config.user = user;
      config.password = pass;
    }
  }

  // A profile could leave its password out and have it typed at each
  // connect. A context cannot ask, so an empty one would be saved as empty.
  if (!credsText && !token && user && !pass) {
    const ok = await dlg.confirmDialog({
      title: "No password",
      message: `The context will connect as '${user}' with an empty password. ` +
        "A context keeps the password it connects with, so enter it first unless this server takes none.",
      confirmLabel: "Save anyway",
    });
    if (!ok) {
      reopenConnForm(els.authPass);
      return;
    }
  }

  const name = await dlg.promptDialog({
    title: "Save as NATS CLI context",
    label: "Context name",
    value: fromProfile,
    placeholder: "dev / staging / prod",
  });
  if (!name) {
    reopenConnForm();
    return;
  }

  let res;
  try {
    res = await nats.createContext(name, config, credsText);
  } catch (err) {
    // Most often the name is taken. The form comes back as it was, so the
    // next Save as context can try another.
    ui.showToast(err.message, "error");
    reopenConnForm();
    return;
  }

  // If what was just saved is what is live, it is that context now, so the
  // list marks its row and the pill takes its name.
  const cur = appState.connectedAs;
  if (connLive() && cur && cur.url === url &&
      (cur.kind === "manual" || (fromProfile && cur.key === `profile:${fromProfile}`))) {
    appState.connectedAs = { ...cur, key: `context:${name}`, kind: "context", name, color: "" };
    ui.setConnIdentity(name);
  }

  await refreshContextUi(name);
  ui.showToast(
    res.credsPath ? `Context '${name}' saved, with its creds in ${res.credsPath}` : `Context '${name}' saved`,
    "success",
  );

  if (!fromProfile) return;
  const remove = await dlg.confirmDialog({
    title: "Delete the profile?",
    message: `The context '${name}' now holds what the profile '${fromProfile}' did, and the nats CLI ` +
      "can use it too. Delete the profile from this browser?",
    confirmLabel: "Delete profile",
    danger: true,
  });
  if (remove) {
    storage.deleteProfile(fromProfile);
    refreshProfileUi();
    ui.showToast(`Profile '${fromProfile}' deleted`, "info");
  }
}

async function handleProfileDelete() {
  const name = els.profileSelect.value;
  if (!name) {
    ui.showToast("Select a profile first", "info");
    return;
  }

  const ok = await dlg.confirmDialog({
    title: "Delete profile",
    message: `Delete the profile '${name}'? This does not affect the server.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;

  storage.deleteProfile(name);
  appState.profileCredsText = null;
  els.credsHint.hidden = true;
  els.profileSelect.value = "";
  refreshProfileUi();
  ui.showToast(`Profile '${name}' deleted`, "info");
}

els.profileSelect.addEventListener("change", handleProfileChange);
els.btnSaveContext.addEventListener("click", handleSaveAsContext);
els.btnProfileDelete.addEventListener("click", handleProfileDelete);

// ============================================================================
// NATS CLI CONTEXT HANDLERS
// ============================================================================
// Contexts are the `nats` CLI's own files on this machine, and we read and
// write exactly those - a context created here works from the command line,
// and one created there shows up here.
//
// Picking a context to connect with does NOT change which context the CLI
// defaults to. That is shared state every NATS tool on the machine reads, so
// changing it takes its own deliberate button.

// A new context starts from the fields anyone actually fills in. Everything
// omitted takes its zero value, and the saved file carries the full set - the
// same shape `nats context add` writes.
const NEW_CONTEXT_TEMPLATE = {
  description: "",
  url: "nats://localhost:4222",
  user: "",
  password: "",
  token: "",
  creds: "",
  // Colours the connection pill while connected with this context, and the
  // nats CLI's tables: blue, cyan, green, magenta, red or yellow.
  color_scheme: "",
};

/**
 * Reload the context list and re-apply the picker.
 *
 * @param {string} select - context to leave selected; "" for manual settings.
 *                          A name that no longer exists falls back to manual.
 */
async function refreshContextUi(select = appState.contextName) {
  try {
    appState.contexts = await nats.getContexts();
  } catch (err) {
    // We are served by the backend, so it is up; this means the context
    // directory could not be read. Stay on manual settings and say so.
    console.error("Failed to list NATS contexts:", err);
    appState.contexts = [];
    ui.showToast(`Could not read NATS contexts: ${err.message}`, "error");
  }

  const items = appState.contexts.map((c) => ({
    name: c.name,
    label: c.selected ? `${c.name}  (CLI default)` : c.name,
  }));
  ui.renderNamedOptions(els.contextSelect, items, "-- Manual settings --");

  // The monitor's system-account picker offers the same contexts. A system
  // user is usually its own context anyway, which is the tidiest way to give
  // the second connection credentials without nats-desk storing any.
  const monSelected = els.monSysContext.value;
  ui.renderNamedOptions(els.monSysContext, items, "-- Manual settings --");
  els.monSysContext.value = appState.contexts.some((c) => c.name === monSelected) ? monSelected : "";
  els.monSysManual.hidden = !!els.monSysContext.value;

  els.contextSelect.value = appState.contexts.some((c) => c.name === select) ? select : "";
  applyContextSelection();
  renderConnSwitcher();
  renderAutoConnect();
}

/** The context currently picked in the popover, or null in manual mode. */
function currentContext() {
  return appState.contexts.find((c) => c.name === els.contextSelect.value) || null;
}

/**
 * Make the form reflect the picker.
 *
 * A context owns the URL and the credentials, so the fields it supersedes show
 * its values and go disabled - disabled rather than hidden, because "this is
 * what you are about to connect with" is the useful thing to see.
 */
function applyContextSelection() {
  const ctx = currentContext();
  const wasManual = appState.contextName === null;
  appState.contextName = ctx ? ctx.name : null;

  if (ctx) {
    if (wasManual) appState.manualUrl = els.url.value;
    els.url.value = ctx.url;
    els.profileSelect.value = "";
    els.btnProfileDelete.hidden = true;
    appState.profileCredsText = null;
    els.credsHint.hidden = true;
  } else if (!wasManual) {
    els.url.value = appState.manualUrl;
  }

  for (const el of [els.url, els.creds, els.authUser, els.authPass, els.authToken]) {
    el.disabled = !!ctx;
  }
  // It is a context already.
  els.btnSaveContext.disabled = !!ctx;
  els.btnContextEdit.disabled = !ctx;
  els.btnContextDelete.disabled = !ctx;

  els.contextHint.hidden = !ctx;
  els.btnContextDefault.hidden = !ctx || ctx.selected;

  if (ctx) {
    const bits = [ctx.auth, ctx.url];
    if (ctx.selected) bits.push("already the nats CLI default");
    els.contextHint.textContent = bits.join(" · ");
    els.contextHint.title = ctx.description || "";
  }
}

async function handleContextNew() {
  const name = await dlg.promptDialog({
    title: "New NATS context",
    label: "Context name",
    placeholder: "dev / staging / prod",
  });
  if (!name) return;

  dlg.jsonDialog({
    title: `New context '${name}'`,
    hint: "Written where the nats CLI keeps its contexts, so the CLI sees it too.",
    value: NEW_CONTEXT_TEMPLATE,
    saveLabel: "Create",
    onSave: async (config) => {
      await nats.saveContext(name, config);
      await refreshContextUi(name);
      ui.showToast(`Context '${name}' created`, "success");
    },
  });
}

async function handleContextEdit() {
  const ctx = currentContext();
  if (!ctx) {
    ui.showToast("Select a context first", "info");
    return;
  }
  await editContext(ctx.name, { select: true });
}

/**
 * Open a context's file in the editor. `select` leaves it picked in the form
 * afterwards, as the form's own edit button does; the switcher's edit button
 * passes false, so editing one row does not change what the form is set to.
 */
async function editContext(name, { select }) {
  let detail;
  try {
    detail = await nats.getContext(name);
  } catch (err) {
    ui.showToast(err.message, "error");
    return;
  }

  // The file's own JSON, unexpanded - so a portable "~/x.creds" stays portable
  // instead of being rewritten to an absolute path belonging to this machine.
  dlg.jsonDialog({
    title: `Edit context '${name}'`,
    hint: detail.path,
    value: detail.config,
    onSave: async (config) => {
      await nats.saveContext(name, config);
      await refreshContextUi(select ? name : appState.contextName);
      ui.showToast(`Context '${name}' saved`, "success");
    },
  });
}

async function handleContextDelete() {
  const ctx = currentContext();
  if (!ctx) {
    ui.showToast("Select a context first", "info");
    return;
  }

  const ok = await dlg.confirmDialog({
    title: "Delete context",
    message: `Delete the context '${ctx.name}'? This removes the file the nats CLI reads. Any creds file or certificate it points at is left alone.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;

  try {
    await nats.deleteContext(ctx.name);
    await refreshContextUi("");
    ui.showToast(`Context '${ctx.name}' deleted`, "info");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

async function handleContextDefault() {
  const ctx = currentContext();
  if (!ctx) return;

  try {
    await nats.selectContext(ctx.name);
    await refreshContextUi(ctx.name);
    ui.showToast(`'${ctx.name}' is now the default context for the nats CLI`, "success");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}


// ============================================================================
// MONITOR HANDLERS
// ============================================================================
// Three sources, configured separately because they are not interchangeable:
// the data connection sees only its own account, $SYS sees the whole cluster
// and pushes events, and :8222 works where no system user exists. See
// internal/monitor for the full reasoning.

/** Reflect a status payload from the backend across the sources panel. */
function applyMonitorStatus(status) {
  appState.monitorStatus = status;
  ui.setMonitorSources(status);
  renderSourceCards(status);
  syncMonitorEndpoint();

  // The map's extras belong to one source; when the source to ask changes,
  // ask the new one rather than drawing the old answers over new servers.
  if (appState.monitorView === "map" && ui.getActiveTab() === "monitor") {
    const via = topologyVia();
    const have = (appState.topologyExtras && appState.topologyExtras.via) || "";
    if (via !== have && via !== appState.topologyAsking) refreshTopologyExtras();
  }
}

/** "127.0.0.1:4322" out of "nats://127.0.0.1:4322", or the input if it will not parse. */
function hostOf(url) {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

/**
 * A source shows one line: what it is connected to and the way to stop, or a
 * button that opens its form. The Servers pane is there only when a source is
 * set up that can fill it.
 */
function renderSourceCards(status) {
  const sys = (status && status.sys) || {};
  if (sys.configured) appState.monitorSysEditing = false;
  els.monSysForm.hidden = !appState.monitorSysEditing;
  els.btnMonSysSetup.hidden = !!sys.configured || appState.monitorSysEditing;
  els.monSysSummary.hidden = !sys.configured;
  if (sys.configured) {
    const n = sys.servers || 0;
    const label = sys.context || hostOf(sys.url);
    els.monSysSummaryText.textContent = sys.connected
      ? `${label} \u00b7 ${n} server${n === 1 ? "" : "s"}`
      : `${label} \u00b7 reconnecting\u2026`;
    els.monSysSummaryText.title = sys.url;
    els.monSysSummaryText.classList.toggle("bad", !sys.connected);
  }

  const http = (status && status.http) || {};
  const editing = appState.monitorHttpEditing;
  els.monHttpForm.hidden = !editing;
  els.monHttpSummary.hidden = !http.configured || editing;
  els.btnMonHttpSetup.hidden = !!http.configured || editing;

  const servers = !!(sys.configured || http.configured);
  els.monPanes.classList.toggle("no-servers", !servers);
  els.monServersPane.hidden = !servers;
  els.monServersSplitter.hidden = !servers;
  els.monSourceHint.hidden = servers;

  if (http.configured) {
    const bases = http.bases || [];
    const more = bases.length > 1 ? ` +${bases.length - 1}` : "";
    els.monHttpSummaryText.textContent =
      `${hostOf(bases[0] || "")}${more}` + (http.insecure ? " \u00b7 TLS not verified" : "");
    els.monHttpSummaryText.title = bases.join("\n");
    els.monHttpSummaryText.classList.toggle("warn", !!http.insecure);
  }
}

/** Reopen the :8222 form on what is actually in use, not on stale edits. */
function handleMonHttpEdit() {
  const http = (appState.monitorStatus && appState.monitorStatus.http) || {};
  els.monHttpBases.value = (http.bases || []).join("\n");
  els.monHttpInsecure.checked = !!http.insecure;
  setMonHttpForm(true);
}

/** Open or close a source's form, and leave the focus on something still there. */
function setMonHttpForm(open) {
  appState.monitorHttpEditing = open;
  renderSourceCards(appState.monitorStatus);
  const back = els.btnMonHttpSetup.hidden ? els.btnMonHttpEdit : els.btnMonHttpSetup;
  (open ? els.monHttpBases : back).focus();
}

function setMonSysForm(open) {
  appState.monitorSysEditing = open;
  renderSourceCards(appState.monitorStatus);
  (open ? els.monSysContext : els.btnMonSysSetup).focus();
}

function handleMonitorServers(rows) {
  appState.monitorServers = rows;

  // A selected server that has gone - pruned by a census, or restarted under
  // a new ID - leaves nothing to filter the answer down to.
  if (appState.monitorServer && !rows.some((r) => r.id === appState.monitorServer)) {
    appState.monitorServer = null;
    renderMonitorEndpoint();
  }

  ui.renderMonitorServers(rows, selectMonitorServer);
  ui.renderMonitorScope(rows, appState.monitorServer);
  renderMonitorServerCard();
  renderTopologyView();
  if (appState.monitorServer) ui.highlightMonitorServer(appState.monitorServer);

  // The grid arrives on its own - a server heartbeats, a row appears - so the
  // count in the sources panel has to follow it rather than sitting on
  // whatever the last status payload happened to say.
  const st = appState.monitorStatus;
  if (st && st.sys && st.sys.configured && st.sys.servers !== rows.length) {
    applyMonitorStatus({ ...st, sys: { ...st.sys, servers: rows.length } });
  }
}

/**
 * Re-read which sources are live.
 *
 * The data source is the app's own connection, and the backend does not push
 * monitoring status when that changes - so the one dot the connection form
 * owns is refreshed from here instead.
 */
async function refreshMonitorStatus() {
  try {
    applyMonitorStatus(await nats.getMonitorStatus());
  } catch {
    // Purely cosmetic; leave the panel showing what it last knew.
  }
}

/** A row in the grid was clicked: show that server's answer. */
function selectMonitorServer(row) {
  ui.switchSubTab("monitor", "server");
  setMonitorScope(row.id);
  const ep = appState.monitorEndpoint;
  if (!ep || ep.key !== endpointKey(syncEndpointVia())) loadMonitorEndpoint();
}

/**
 * Show one server's answer, or every server's for "".
 *
 * Every endpoint is a scatter-gather, so the answer already holds every
 * server's reply and picking one only filters it - no second request.
 */
function setMonitorScope(id) {
  appState.monitorServer = id || null;
  ui.highlightMonitorServer(appState.monitorServer);
  els.monEndpointScope.value = id || "";
  renderMonitorServerCard();
  renderMonitorEndpoint();
  renderTopologyView({ force: true });
}

function activeMonitorSubtab() {
  return document.querySelector('.subtabs[data-subtabs="monitor"] .subtab.active')?.dataset.subtab;
}

/**
 * Load the Monitor tab.
 *
 * Everything here is safe without a NATS connection: the $SYS and :8222
 * sources have nothing to do with the app's own connection, which is the
 * whole point of keeping them separate.
 */
async function loadMonitor() {
  try {
    applyMonitorStatus(await nats.getMonitorStatus());
    handleMonitorServers(await nats.getMonitorServers());
  } catch (err) {
    ui.showToast(err.message, "error");
  }

  // Opening the tab asks again, so what it shows is current rather than
  // whatever was asked on the last visit. A load the status sync above has
  // just started is not repeated.
  loadMonitorEndpoint();
  if (activeMonitorSubtab() === "account") handleMonAccountLoad();
  if (appState.monitorView === "map") refreshTopologyExtras();
}

// ----------------------------------------------------------------------------
// Endpoints: varz, connz and the rest, asked of every server at once.
//
// Choosing an endpoint, a source or a server shows the answer; there is no
// Load button to press afterwards. ⟳ asks again.
// ----------------------------------------------------------------------------

/** Which sources can answer an endpoint right now. */
function endpointSources() {
  const st = appState.monitorStatus || {};
  return { sys: !!(st.sys && st.sys.connected), http: !!(st.http && st.http.configured) };
}

/**
 * Keep the source picker to sources that can answer, and return the one to
 * ask - "" when neither can. A source that cannot answer is not offered,
 * because picking it could only ever produce an error.
 */
function syncEndpointVia() {
  const live = endpointSources();
  const sel = els.monEndpointVia;
  for (const opt of sel.options) opt.disabled = !live[opt.value];
  if (!live[sel.value]) {
    const other = [...sel.options].find((o) => live[o.value]);
    if (other) sel.value = other.value;
  }
  // A choice of one is not a choice.
  sel.hidden = !(live.sys && live.http);
  return live[sel.value] ? sel.value : "";
}

function endpointKey(via) {
  return `${via}:${els.monEndpoint.value}`;
}

/**
 * Bring the endpoint view in line with the sources, whenever their status
 * changes. This is also how a source that has just come up gets its first
 * answer without anyone asking for it.
 */
function syncMonitorEndpoint() {
  const via = syncEndpointVia();
  if (!via) {
    // The answer on screen came from a source that has gone, and keeping it
    // would show a cluster nats-desk can no longer see.
    if (appState.monitorEndpoint) {
      appState.monitorEndpoint = null;
      appState.monitorEndpointSeq++;
    }
    renderMonitorEndpoint();
    return;
  }
  const shown = appState.monitorEndpoint;
  if (ui.getActiveTab() === "monitor" && (!shown || shown.key !== endpointKey(via))) {
    loadMonitorEndpoint();
  }
}

/**
 * One shape for both sources' answers, sorted by server name so a server
 * keeps its place between refreshes; replies arrive in whatever order the
 * servers answered. $SYS wraps each reply as {server, data, error}; :8222
 * gives {base, body, error}, and the backend adds which server the base is.
 */
function normalizeAnswers(via, res) {
  const list = Array.isArray(res) ? res : [];
  const out = list.map((r) => {
    if (via === "http") {
      return {
        id: r.server_id || "",
        name: r.server_name || r.base,
        title: r.base,
        body: r.body ?? null,
        error: r.error || "",
      };
    }
    const s = r.server || {};
    return {
      id: s.id || "",
      name: s.name || s.id || "?",
      title: [s.id, s.ver && `v${s.ver}`].filter(Boolean).join(" · "),
      body: r.data ?? null,
      error: r.error ? r.error.description || `error ${r.error.code}` : "",
    };
  });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

async function loadMonitorEndpoint() {
  const via = syncEndpointVia();
  if (!via) {
    syncMonitorEndpoint();
    return;
  }

  const name = els.monEndpoint.value;
  const key = endpointKey(via);
  const prev = appState.monitorEndpoint;

  // Already on its way: a second ⟳, or the tab opening just as a status
  // change asked for the same thing.
  if (prev && prev.key === key && prev.pending) return;

  const seq = ++appState.monitorEndpointSeq;
  const sameAnswer = !!(prev && prev.key === key && prev.answers);

  // Refreshing the same answer leaves it on screen until the new one lands. A
  // different endpoint must not sit under a header naming the new one.
  appState.monitorEndpoint = sameAnswer ? { ...prev, pending: true } : { key, via, name, pending: true };
  renderMonitorEndpoint();

  let next;
  try {
    const res = via === "http"
      ? await nats.getMonitorHttpEndpoint(name)
      : await nats.getMonitorEndpoint(name);
    next = { key, via, name, at: new Date(), answers: normalizeAnswers(via, res) };
  } catch (err) {
    next = { key, via, name, at: new Date(), error: err.message };
  }

  // Something newer was picked while this was out; that answer wins.
  if (seq !== appState.monitorEndpointSeq) return;
  appState.monitorEndpoint = next;
  renderMonitorEndpoint({ keepScroll: sameAnswer });
}

function renderMonitorEndpoint({ keepScroll = false } = {}) {
  const ep = appState.monitorEndpoint;
  if (!ep) {
    ui.renderMonitorEndpoint({ empty: ENDPOINT_NO_SOURCE });
    return;
  }
  if (ep.error) {
    ui.renderMonitorEndpoint({ empty: ep.error, isError: true });
    return;
  }
  if (!ep.answers) {
    ui.renderMonitorEndpoint({ empty: `Asking every server for ${ep.name}…` });
    return;
  }

  const row = appState.monitorServer
    ? appState.monitorServers.find((r) => r.id === appState.monitorServer)
    : null;
  const answers = row
    ? ep.answers.filter((a) => (a.id ? a.id === row.id : a.name === row.name))
    : ep.answers;

  const n = ep.answers.length;
  const meta = [
    ep.name,
    row ? row.name : `${n} server${n === 1 ? "" : "s"}`,
    VIA_LABELS[ep.via],
    ep.pending ? "asking…" : ep.at.toLocaleTimeString(),
  ].join(" · ");

  if (!answers.length) {
    ui.renderMonitorEndpoint({
      meta,
      empty: row
        ? `${row.name} is not among the servers that answered ${VIA_LABELS[ep.via]}`
        : "No server answered",
    });
    return;
  }

  // Every server at once gets a line each to compare. One server needs no
  // summary line: the card above already says how it is doing.
  const spec = !row && ui.ENDPOINT_SUMMARY[ep.name];
  const summary = spec && {
    cols: spec.cols,
    rows: answers.map((a) => ({
      rowId: gridRowFor(a),
      name: a.name,
      title: a.title,
      error: a.error,
      cells: a.body && typeof a.body === "object" ? spec.row(a.body) : null,
    })),
  };

  ui.renderMonitorEndpoint({
    meta,
    answers,
    summary,
    onSelect: setMonitorScope,
    keepScroll: keepScroll || !!ep.pending,
  });
}

/** The grid row an answer came from: by ID, or by name for a reply that carried none. */
function gridRowFor(answer) {
  const rows = appState.monitorServers;
  const hit = answer.id
    ? rows.find((r) => r.id === answer.id)
    : rows.find((r) => r.name === answer.name);
  return hit ? hit.id : null;
}

/** The selected server's card, redrawn on every heartbeat so it stays live. */
function renderMonitorServerCard() {
  const row = appState.monitorServer
    ? appState.monitorServers.find((r) => r.id === appState.monitorServer)
    : null;
  ui.renderMonitorServerCard(row, () => setMonitorScope(""));
}

async function handleMonitorRefresh() {
  try {
    handleMonitorServers(await nats.refreshMonitorServers());
    applyMonitorStatus(await nats.getMonitorStatus());
    if (appState.monitorView === "map") refreshTopologyExtras();
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

// ----------------------------------------------------------------------------
// Topology map: the server pane's other view. See topology.js for what it
// draws and why; this is when it draws and what it asks for.
// ----------------------------------------------------------------------------

/** Switch the server pane between the grid and the map. */
function setMonitorView(view) {
  appState.monitorView = view === "map" ? "map" : "grid";
  storage.setMonitorView(appState.monitorView);
  const map = appState.monitorView === "map";
  els.monServerList.hidden = map;
  els.monTopology.hidden = !map;
  for (const [btn, on] of [[els.btnMonViewGrid, !map], [els.btnMonViewMap, map]]) {
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  }

  clearInterval(appState.topologyTimer);
  appState.topologyTimer = null;
  if (map) {
    appState.topologyTimer = setInterval(() => {
      // Nobody is looking: a hidden window or another tab asks nothing.
      if (document.visibilityState === "visible" && ui.getActiveTab() === "monitor") refreshTopologyExtras();
    }, TOPOLOGY_REFRESH_MS);
    renderTopologyView({ force: true });
    if (ui.getActiveTab() === "monitor") refreshTopologyExtras();
  }
}

/** Which source the map asks, as the endpoint view would: $SYS when it is up. */
function topologyVia() {
  const live = endpointSources();
  return live.sys ? "sys" : live.http ? "http" : "";
}

/**
 * Ask for what the grid's heartbeats do not carry.
 *
 * Over $SYS, routes and gateways come with every STATSZ and only leaf nodes
 * have to be asked for. Over :8222 nothing is pushed, so routes and gateways
 * are asked for too - and come without rates, which need two samples.
 */
async function refreshTopologyExtras() {
  const via = topologyVia();
  // Every call supersedes the one in flight, and only the latest clears
  // topologyAsking - so it can never be left set by an answer nobody wants.
  const seq = ++appState.topologySeq;
  appState.topologyAsking = via;
  if (!via) {
    appState.topologyAsking = null;
    appState.topologyExtras = null;
    renderTopologyView({ force: true });
    return;
  }

  const names = via === "http" ? ["leafz", "routez", "gatewayz"] : ["leafz"];
  const ask = (name) =>
    (via === "http" ? nats.getMonitorHttpEndpoint(name) : nats.getMonitorEndpoint(name))
      .then((res) => normalizeAnswers(via, res));
  const settled = await Promise.allSettled(names.map(ask));
  if (seq !== appState.topologySeq) return;
  appState.topologyAsking = null;

  const extras = { via, at: new Date(), leafs: new Map(), routes: new Map(), gateways: new Map(), errors: [] };
  settled.forEach((s, i) => {
    if (s.status === "rejected") {
      extras.errors.push(`${names[i]}: ${s.reason.message}`);
      return;
    }
    for (const a of s.value) {
      // Keyed by the ID the answer carries, not by a grid row: on a fresh
      // connect these answers can land before the grid does, and matching
      // against an empty grid would throw every one of them away.
      const id = a.id || gridRowFor(a);
      if (!id || !a.body || typeof a.body !== "object") continue;
      if (names[i] === "leafz") extras.leafs.set(id, a.body.leafs || []);
      else if (names[i] === "routez") extras.routes.set(id, topology.routezLinks(a.body, appState.monitorServers));
      else if (names[i] === "gatewayz") extras.gateways.set(id, topology.gatewayzLinks(a.body));
    }
  });
  appState.topologyExtras = extras;
  renderTopologyView({ force: true });
}

/**
 * Redraw the map from the grid as it stands.
 *
 * Every heartbeat redraws it, and a redraw under the pointer would snatch away
 * the tooltip being read. So while the pointer is over the map a heartbeat is
 * held back until it leaves; a click or a fresh answer redraws at once.
 */
function renderTopologyView({ force = false } = {}) {
  if (appState.monitorView !== "map") return;
  const el = els.monTopology;
  if (!force && el.matches(":hover")) {
    appState.topologyDeferred = true;
    return;
  }
  appState.topologyDeferred = false;

  const rows = appState.monitorServers;
  if (!rows.length) {
    ui.setEmpty(el, topologyVia() ? "No servers reporting yet" : ENDPOINT_NO_SOURCE);
    return;
  }

  // Extras from a source that has since gone are not about these servers.
  let extras = appState.topologyExtras;
  if (extras && extras.via !== topologyVia()) extras = null;

  let note = null;
  if (extras && extras.errors.length) note = { text: extras.errors.join("; "), cls: "bad" };
  else if (extras && extras.via === "http") {
    note = { text: `routes from :8222 at ${extras.at.toLocaleTimeString()}, without rates` };
  }

  topology.renderTopology(el, topology.buildTopology(rows, extras || {}), {
    selectedId: appState.monitorServer,
    onSelect: (id) => {
      const row = appState.monitorServers.find((r) => r.id === id);
      if (row) selectMonitorServer(row);
    },
    note,
    unmeasured: topologyVia() === "http" ? "no rate over :8222, which needs two samples" : null,
  });
}

async function handleMonSysConnect() {
  const ctx = els.monSysContext.value;

  // A .creds file wins over user/password, which is the order the backend
  // resolves them in and the same rule the main connection form follows. A
  // system account is the likeliest place to need one: operator mode is
  // exactly where a $SYS user exists at all.
  //
  // Read only on the manual branch - a context carries its own credentials.
  const body = ctx
    ? { context: ctx }
    : {
        url: els.monSysUrl.value.trim(),
        credsText: els.monSysCreds.files.length ? await els.monSysCreds.files[0].text() : "",
        user: els.monSysUser.value.trim(),
        pass: els.monSysPass.value,
      };

  if (!ctx && !body.url) {
    ui.showToast("A system account URL or a context is required", "error");
    return;
  }

  els.btnMonSysConnect.disabled = true;
  try {
    applyMonitorStatus(await nats.connectMonitorSys(body));
    ui.switchSubTab("monitor", "server"); // what was just set up
    handleMonitorServers(await nats.getMonitorServers());
    ui.showToast("System account connected", "success");
  } catch (err) {
    ui.showToast(err.message, "error");
  } finally {
    els.btnMonSysConnect.disabled = false;
  }
}

async function handleMonSysDisconnect() {
  try {
    const status = await nats.disconnectMonitorSys();
    applyMonitorStatus(status);
    // A server last heard from over $SYS has just left the grid even if :8222
    // can see it, so ask :8222 for the grid rather than leaving it short.
    handleMonitorServers(
      status.http && status.http.configured ? await nats.refreshMonitorServers() : await nats.getMonitorServers()
    );
    ui.showToast("System account disconnected", "info");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

async function handleMonHttpSave() {
  const bases = els.monHttpBases.value
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);

  try {
    const status = await nats.setMonitorHttp({ bases, insecure: els.monHttpInsecure.checked });
    // Only a source the backend accepted collapses the card. A refused URL
    // leaves the form open on the text that needs fixing.
    appState.monitorHttpEditing = false;
    applyMonitorStatus(status);
    if (status.http?.configured) ui.switchSubTab("monitor", "server");
    storage.setMonitorHttp({ bases, insecure: els.monHttpInsecure.checked });

    // Fetching varz is also what populates the grid from this source, so a
    // "Use" that showed nothing would look like it had not worked.
    await nats.getMonitorHttpEndpoint("varz");
    handleMonitorServers(await nats.getMonitorServers());
    ui.showToast(`Monitoring ${bases.length} URL${bases.length === 1 ? "" : "s"}`, "success");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

async function handleMonHttpClear() {
  try {
    const status = await nats.clearMonitorHttp();
    applyMonitorStatus(status);
    storage.setMonitorHttp(null);
    // The same as a $SYS disconnect the other way round: rows :8222 supplied
    // have gone, and $SYS may still see some of those servers.
    handleMonitorServers(
      status.sys && status.sys.connected ? await nats.refreshMonitorServers() : await nats.getMonitorServers()
    );
    ui.showToast("Monitoring URLs cleared", "info");
  } catch (err) {
    ui.showToast(err.message, "error");
  }
}

async function handleMonAccountLoad() {
  // The account view rides on the app's own connection; without one it has
  // nothing to ask, and an error saying so would read as something broken.
  if (!nats.isConnected()) {
    ui.setEmpty(els.monAccount, ACCOUNT_NOT_CONNECTED);
    return;
  }

  const seq = ++appState.monitorAccountSeq;
  // What is there stays while it asks again
  if (!els.monAccount.querySelector(".acct")) ui.setEmpty(els.monAccount, "Asking\u2026");
  try {
    const view = await nats.getMonitorAccount();
    if (seq === appState.monitorAccountSeq) renderAccount(els.monAccount, view, ui.renderJsonInto);
  } catch (err) {
    if (seq === appState.monitorAccountSeq) ui.setEmpty(els.monAccount, err.message, true);
  }
}

/**
 * Put the remembered monitoring URLs back, in the form and in the backend.
 *
 * The backend holds them only for the life of the process, so a restart would
 * otherwise leave the form showing URLs that are not actually in use. These
 * are addresses, not credentials - re-applying them costs nothing and asks
 * nobody anything until the grid is refreshed.
 */
async function restoreMonitorHttp() {
  const saved = storage.getMonitorHttp();
  if (!saved || !saved.bases || !saved.bases.length) return;

  els.monHttpBases.value = saved.bases.join("\n");
  els.monHttpInsecure.checked = !!saved.insecure;

  try {
    applyMonitorStatus(await nats.setMonitorHttp({ bases: saved.bases, insecure: saved.insecure }));
  } catch (err) {
    // A saved URL that no longer parses should not stop the app loading.
    console.error("Could not restore monitoring URLs:", err);
  }
}

els.btnMonRefresh.addEventListener("click", handleMonitorRefresh);
els.btnMonViewGrid.addEventListener("click", () => setMonitorView("grid"));
els.btnMonViewMap.addEventListener("click", () => setMonitorView("map"));
els.monTopology.addEventListener("mouseleave", () => {
  if (appState.topologyDeferred) renderTopologyView();
});
// The map is drawn to the pane's size, so a splitter drag or a window resize
// redraws it.
new ResizeObserver(() => renderTopologyView({ force: true })).observe(els.monTopology);
els.btnMonSysConnect.addEventListener("click", handleMonSysConnect);
els.btnMonSysDisconnect.addEventListener("click", handleMonSysDisconnect);
els.btnMonHttpSave.addEventListener("click", handleMonHttpSave);
els.btnMonHttpClear.addEventListener("click", handleMonHttpClear);
els.btnMonHttpEdit.addEventListener("click", handleMonHttpEdit);
els.btnMonHttpCancel.addEventListener("click", () => setMonHttpForm(false));
els.btnMonHttpSetup.addEventListener("click", () => setMonHttpForm(true));
els.btnMonSysCancel.addEventListener("click", () => setMonSysForm(false));
els.btnMonSysSetup.addEventListener("click", () => setMonSysForm(true));
els.btnMonEndpoint.addEventListener("click", () => loadMonitorEndpoint());
els.monEndpoint.addEventListener("change", () => loadMonitorEndpoint());
els.monEndpointVia.addEventListener("change", () => loadMonitorEndpoint());
els.monEndpointScope.addEventListener("change", () => setMonitorScope(els.monEndpointScope.value));
els.btnMonAccountLoad.addEventListener("click", handleMonAccountLoad);
els.btnMonEventsClear.addEventListener("click", ui.clearMonitorEvents);
els.monEventFilter.addEventListener("input", () =>
  ui.filterList(els.monEventFilter, els.monEvents, ".mon-event")
);

// A context supplies the URL and the credentials, so the manual fields it
// replaces go away rather than sitting there doing nothing.
els.monSysContext.addEventListener("change", () => {
  els.monSysManual.hidden = !!els.monSysContext.value;
});

els.contextSelect.addEventListener("change", applyContextSelection);
els.btnContextNew.addEventListener("click", handleContextNew);
els.btnContextEdit.addEventListener("click", handleContextEdit);
els.btnContextDelete.addEventListener("click", handleContextDelete);
els.btnContextDefault.addEventListener("click", handleContextDefault);

// Picking a real .creds file overrides profile creds - hide the hint
els.creds.addEventListener("change", () => {
  els.credsHint.hidden = els.creds.files.length > 0 || !appState.profileCredsText;
});

// ============================================================================
// SUBSCRIPTION HANDLERS
// ============================================================================

/**
 * Subscribe to a subject and add it to the UI
 * @param {{subject: string, queue?: string, excludeSystem?: boolean}} sub
 *   queue joins a queue group; excludeSystem drops $SYS/$JS/$KV/_INBOX traffic
 * @param {boolean} quiet - Suppress the success toast (used during bulk restore)
 * @returns {Promise<object>} - What the backend actually set up, which is what
 *   should be saved: the exclusion only applies to some patterns
 */
async function subscribeTo({ subject, queue = "", excludeSystem = false }, quiet = false) {
  const res = await nats.subscribe(subject, (s, data, isRpc, headers, reply, binary) => {
    ui.renderMessage(s, data, isRpc, headers, reply, binary);
  }, { queue, excludeSystem });

  ui.addSubscription(res.id, res.subject, res.excludeSystem, res.queue || "");
  ui.updateSubCount(res.size);
  if (!quiet) {
    const notes = [
      res.queue ? `in queue group ${res.queue}` : "",
      res.excludeSystem ? "system subjects hidden" : "",
    ].filter(Boolean);
    ui.showToast(`Subscribed to ${res.subject}${notes.length ? ` (${notes.join(", ")})` : ""}`, "success");
  }
  return res;
}

async function restoreSubscriptions(url) {
  const saved = storage.getSavedSubscriptions(url);
  if (saved.length === 0) return;

  let count = 0;
  for (const sub of saved) {
    try {
      await subscribeTo(sub, true);
      count++;
    } catch (err) {
      console.error(`Failed to restore subscription '${sub.subject}':`, err);
    }
  }
  if (count > 0) ui.showToast(`Restored ${count} subscription${count > 1 ? "s" : ""}`, "info");
}

async function handleSubscribe() {
  const subj = els.subSubject.value.trim();
  if (!subj) return;
  const queue = els.subQueue.value.trim();

  try {
    storage.addSubjectToHistory(subj);
    refreshHistoryUi();

    // Save what the subscription is really doing, not what was ticked: on a
    // pattern like $JS.> the box is inert and restoring it must stay inert
    const res = await subscribeTo({ subject: subj, queue, excludeSystem: els.excludeSystemChk.checked });
    if (appState.connectedUrl) {
      storage.addSavedSubscription(appState.connectedUrl, subj, res.excludeSystem, res.queue || "");
    }
    els.subSubject.value = "";
    // Cleared too, deliberately: a queue member sees only a share of the
    // traffic, so joining one has to be asked for each time rather than
    // carried over to the next subscription unnoticed
    els.subQueue.value = "";
    syncExcludeSystemRow();
  } catch (err) {
    console.error("Subscribe error:", err);
    ui.showToast(err.message, "error");
  }
}

/**
 * Grey the option out on patterns it cannot affect, so an inert checkbox never
 * looks like a promise the subscription is not keeping.
 */
function syncExcludeSystemRow() {
  const subj = els.subSubject.value.trim();
  const usable = !subj || nats.canExcludeSystem(subj);

  els.excludeSystemChk.disabled = !usable;
  els.excludeSystemRow.classList.toggle("is-disabled", !usable);
  els.excludeSystemRow.title = usable
    ? ""
    : "Only applies to wildcard subjects like > or *.foo";
  syncSubOptionsNote();
}

/** What the closed options would do to the next subscription. */
function syncSubOptionsNote() {
  const subj = els.subSubject.value.trim();
  const notes = [];
  if (els.subQueue.value.trim()) notes.push("queue group");
  if (subj && els.excludeSystemChk.checked && nats.canExcludeSystem(subj)) notes.push("system subjects hidden");
  els.subOptionsNote.textContent = els.subOptions.hidden ? notes.join(", ") : "";
}

async function handleUnsubscribe(id) {
  try {
    const { size, subject, queue } = await nats.unsubscribe(id);
    ui.removeSubscription(id);
    ui.updateSubCount(size);
    if (subject && appState.connectedUrl) {
      storage.removeSavedSubscription(appState.connectedUrl, subject, queue || "");
    }
  } catch (error) {
    console.error("Unsubscribe error:", error);
    ui.showToast(error.message, "error");
  }
}

els.btnSub.addEventListener("click", handleSubscribe);
els.subSubject.addEventListener("keyup", (e) => {
  if (e.key === "Enter") handleSubscribe();
});
els.subQueue.addEventListener("keyup", (e) => {
  if (e.key === "Enter") handleSubscribe();
});
els.subSubject.addEventListener("input", syncExcludeSystemRow);
els.subQueue.addEventListener("input", syncSubOptionsNote);
els.btnSubOptions.addEventListener("click", () => {
  const open = els.subOptions.hidden;
  els.subOptions.hidden = !open;
  els.btnSubOptions.setAttribute("aria-expanded", String(open));
  els.btnSubOptions.querySelector(".chev").textContent = open ? "▾" : "▸";
  syncSubOptionsNote();
  if (open) els.subQueue.focus();
});

els.excludeSystemChk.checked = storage.getExcludeSystem();
els.excludeSystemChk.addEventListener("change", () => {
  storage.setExcludeSystem(els.excludeSystemChk.checked);
  syncSubOptionsNote();
});
syncExcludeSystemRow();

// ============================================================================
// PUBLISH / REQUEST HANDLERS
// ============================================================================

/**
 * Publish or request. Each shows only its own options and button, and
 * Ctrl+Enter does whichever is chosen.
 */
function setSendMode(mode) {
  const req = mode === "request";
  els.pubOpts.hidden = req;
  els.reqOpts.hidden = !req;
  for (const [btn, on] of [[els.btnModePub, !req], [els.btnModeReq, req]]) {
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  }
  els.pubPayload.placeholder = `Payload (Ctrl+Enter to ${req ? "request" : "publish"})`;
}
const sendMode = () => (els.reqOpts.hidden ? "publish" : "request");

// A publish that is waiting for a stream. A flag and not btnPub.disabled,
// which says whether there is a connection.
let storing = false;
let requesting = false;

async function handlePublish() {
  if (storing) return;
  const subj = els.pubSubject.value.trim();
  if (!subj) {
    ui.showToast("Enter a subject", "error");
    return;
  }

  try {
    storage.addSubjectToHistory(subj);
    refreshHistoryUi();

    if (els.pubStored.checked) {
      storing = true;
      els.btnPub.textContent = "…";
      const ack = await nats.publishStored(subj, els.pubPayload.value, ui.readHeadersJson());
      ui.showToast(
        ack.duplicate
          ? `Not stored again: same Nats-Msg-Id as #${ack.seq} in ${ack.stream}`
          : `Stored in ${ack.stream} as #${ack.seq}`,
        ack.duplicate ? "info" : "success",
      );
      els.btnPub.textContent = "Publish";
      return;
    }

    await nats.publish(subj, els.pubPayload.value, ui.readHeadersJson(), els.pubReply.value.trim());

    els.btnPub.textContent = "✓";
    setTimeout(() => (els.btnPub.textContent = "Publish"), 1000);
  } catch (err) {
    console.error("Publish error:", err);
    els.btnPub.textContent = "Publish";
    ui.showToast(err.message, "error");
  } finally {
    storing = false;
  }
}

/** "Confirm stored" takes the reply subject for the stream's answer. */
function setPubStored(on) {
  els.pubStored.checked = on;
  els.pubReply.disabled = on;
}

/**
 * Put a logged or stored message in the composer. The reply-to is cleared
 * for the same reason as in handleLogReply.
 */
function loadIntoComposer(m) {
  els.pubSubject.value = m.subject;
  els.pubReply.value = "";
  els.pubPayload.value = m.data;
  selectTemplate("");
  ui.renderHeaderRows(m.headers);
  // Always opened when there are any: one like Nats-Msg-Id changes what
  // sending the message again does
  setHeadersVisible(Object.keys(m.headers || {}).length > 0);
  if (els.composer.classList.contains("is-collapsed")) handleComposerToggle();
  ui.switchTab("msg");
  els.pubPayload.focus();
}

async function handleRequest() {
  if (requesting) return;
  const subj = els.pubSubject.value.trim();
  if (!subj) {
    ui.showToast("Enter a subject", "error");
    return;
  }

  const timeout = parseInt(els.reqTimeout.value, 10) || DEFAULT_RPC_TIMEOUT_MS;
  const all = els.reqReplies.value === "all";

  try {
    storage.addSubjectToHistory(subj);
    refreshHistoryUi();
    requesting = true;
    els.btnReq.disabled = true;

    if (!all) {
      const msg = await nats.request(subj, els.pubPayload.value, ui.readHeadersJson(), timeout);
      ui.renderMessage(msg.subject, msg.data, true, msg.headers);
      return;
    }

    // Replies show as they arrive, but gathering still waits out the whole
    // timeout for slow responders, so the button says it is still listening.
    // Without that, a reply that turns up late looks like it came from
    // nowhere.
    els.btnReq.textContent = "…";
    const { count, truncated } = await nats.requestAll(
      subj,
      els.pubPayload.value,
      ui.readHeadersJson(),
      timeout,
      (r) => ui.renderMessage(r.subject, r.data, true, r.headers),
    );
    if (truncated) {
      ui.showToast(
        `${(count + truncated).toLocaleString()} replies arrived - ` +
          `the first ${count} are shown, ${truncated.toLocaleString()} more were dropped`,
        "info",
      );
    }
  } catch (err) {
    console.error("Request error:", err);
    ui.showToast(err.message, "error");
  } finally {
    requesting = false;
    els.btnReq.disabled = false;
    els.btnReq.textContent = "Request";
  }
}

/**
 * Collapse the composer to its title bar so the log gets the space.
 *
 * Everything below the head goes, template controls included - they load into
 * fields that are no longer on screen, and leaving half the card behind reads
 * as broken rather than collapsed.
 */
function handleComposerToggle() {
  const expanded = els.btnComposerToggle.getAttribute("aria-expanded") === "true";
  els.btnComposerToggle.setAttribute("aria-expanded", String(!expanded));
  els.composer.classList.toggle("is-collapsed", expanded);
  els.btnComposerToggle.querySelector(".chev").textContent = expanded ? "▸" : "▾";
}

function setHeadersVisible(visible) {
  els.headerContainer.hidden = !visible;
  els.btnHeaderToggle.setAttribute("aria-expanded", String(visible));
  els.btnHeaderToggle.querySelector(".chev").textContent = visible ? "▾" : "▸";
}

function handleHeaderToggle() {
  setHeadersVisible(els.headerContainer.hidden);
}

els.btnPub.addEventListener("click", handlePublish);
els.btnReq.addEventListener("click", handleRequest);
els.pubStored.addEventListener("change", () => setPubStored(els.pubStored.checked));
els.btnHeaderToggle.addEventListener("click", handleHeaderToggle);
els.btnComposerToggle.addEventListener("click", handleComposerToggle);

els.btnModePub.addEventListener("click", () => setSendMode("publish"));
els.btnModeReq.addEventListener("click", () => setSendMode("request"));
setSendMode("publish");

els.pubPayload.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key !== "Enter") return;
  if (sendMode() === "request") handleRequest();
  else handlePublish();
});

// ============================================================================
// MESSAGE TEMPLATE HANDLERS
// ============================================================================
// Saved subject/payload/headers combos - like Postman collections for NATS

function refreshTemplateUi() {
  ui.renderNamedOptions(els.templateSelect, storage.getTemplates(), "-- Templates --");
  selectTemplate(els.templateSelect.value);
}

/** Delete is there only when there is one to delete. */
function selectTemplate(name) {
  els.templateSelect.value = name;
  els.btnTemplateDelete.hidden = !els.templateSelect.value;
}

function handleTemplateChange() {
  selectTemplate(els.templateSelect.value);
  const template = storage.getTemplate(els.templateSelect.value);
  if (!template) return;

  els.pubSubject.value = template.subject || "";
  els.pubReply.value = template.reply || "";
  if (template.reply) setPubStored(false);
  // One saved before there was a mode leaves it as it is
  if (template.mode || template.reply) setSendMode(template.mode || "publish");
  els.pubPayload.value = template.payload || "";
  // Templates still store headers as a JSON string; fan it back out into rows
  let headerObj = {};
  if (template.headers) {
    try {
      headerObj = JSON.parse(template.headers);
    } catch {
      console.warn(`Template '${template.name}' has unparseable headers; ignoring them.`);
    }
  }
  ui.renderHeaderRows(headerObj);
  if (Object.keys(headerObj).length > 0) setHeadersVisible(true);
  utils.validateJsonInput(els.pubPayload);
}

async function handleTemplateSave() {
  const name = await dlg.promptDialog({
    title: "Save message template",
    label: "Template name",
    value: els.templateSelect.value || els.pubSubject.value.trim(),
    placeholder: "e.g. reset-device",
  });
  if (!name) return;

  storage.saveTemplate({
    name,
    mode: sendMode(),
    subject: els.pubSubject.value.trim(),
    reply: sendMode() === "publish" ? els.pubReply.value.trim() : "",
    payload: els.pubPayload.value,
    headers: ui.readHeadersJson(),
  });
  refreshTemplateUi();
  selectTemplate(name);
  ui.showToast(`Template '${name}' saved`, "success");
}

async function handleTemplateDelete() {
  const name = els.templateSelect.value;

  const ok = await dlg.confirmDialog({
    title: "Delete template",
    message: `Delete the template '${name}'?`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;

  storage.deleteTemplate(name);
  refreshTemplateUi();
  selectTemplate("");
  ui.showToast(`Template '${name}' deleted`, "info");
}

els.templateSelect.addEventListener("change", handleTemplateChange);
els.btnTemplateSave.addEventListener("click", handleTemplateSave);
els.btnTemplateDelete.addEventListener("click", handleTemplateDelete);

// ============================================================================
// MESSAGE LOG HANDLERS
// ============================================================================

/**
 * Answer a message from the log: its reply subject becomes the composer's
 * subject. The reply-to box is cleared, because an answer that itself asks
 * for a reply is almost never what was meant - and a stale one left behind
 * from an earlier publish would ride along unseen.
 *
 * The payload is left alone: it is the user's, and may be the answer they
 * already typed.
 */
function handleLogReply(reply) {
  els.pubSubject.value = reply;
  els.pubReply.value = "";
  setPubStored(false); // no stream takes an inbox
  setSendMode("publish");
  if (els.composer.classList.contains("is-collapsed")) handleComposerToggle();
  els.pubPayload.focus();
}

els.messages.addEventListener("click", (e) => {
  const btn = e.target.closest(".reply-btn");
  if (btn) handleLogReply(btn.dataset.reply);
  else if (e.target.closest(".to-composer")) loadIntoComposer(ui.messageFor(e.target));
});

els.btnClear.addEventListener("click", () => ui.clearLogs());
els.logFilter.addEventListener("input", (e) => ui.filterLogs(e.target.value));
els.btnPause.addEventListener("click", ui.toggleLogPause);
els.btnLogOrder.addEventListener("click", () => {
  const next = !ui.isNewestFirst();
  ui.setNewestFirst(next);
  storage.setLogNewestFirst(next);
});
els.btnDownloadLogs.addEventListener("click", ui.downloadLogs);

// ============================================================================
// INPUT VALIDATION
// ============================================================================

// Payloads and KV values are arbitrary bytes - `hello` and `42` are both
// valid messages - so neither is validated as JSON while it is being typed,
// and neither is silently reformatted on blur. Formatting is a button now:
// ask for it and you get the parse error if it is not JSON after all.
function formatInto(el) {
  const err = utils.formatJson(el);
  if (err) ui.showToast(`Not valid JSON - ${err}`, "error");
}

els.btnFormatPayload.addEventListener("click", () => formatInto(els.pubPayload));
els.btnKvFormat.addEventListener("click", () => formatInto(els.kvValueInput));

els.btnReceivers.addEventListener("click", async () => {
  const subject = els.pubSubject.value.trim();
  if (!subject) {
    ui.showToast("Type a subject first", "error");
    els.pubSubject.focus();
    return;
  }
  // The dialog opens at once and is filled in, as the answer can take a moment
  const content = document.createElement("div");
  content.className = "recv-wait";
  content.textContent = "Asking\u2026";
  dlg.infoDialog({ title: `Who gets ${subject}?`, content });
  try {
    content.replaceWith(drawReceivers(await nats.getReceivers(subject)));
  } catch (err) {
    content.className = "dialog-message";
    content.textContent = err.message;
  }
});

// ============================================================================
// KV STORE - BUCKETS
// ============================================================================

function handleKvCreate() {
  dlg.jsonDialog({
    title: "Create KV bucket",
    saveLabel: "Create",
    fields: KV_FIELDS,
    value: {
      bucket: "",
      history: 5,
      ttl: 0,
      max_bytes: -1,
      max_value_size: -1,
      storage: "file",
      num_replicas: 1,
    },
    onSave: async (config) => {
      await nats.createKvBucket(config);
      ui.showToast(`Bucket ${config.bucket} created`, "success");
      loadKvBucketsWrapper();
    },
  });
}

async function handleKvEdit() {
  const bucket = appState.currentKvBucket;
  if (!bucket) {
    ui.showToast("Select a bucket first", "info");
    return;
  }

  try {
    const status = await nats.getKvStatus(bucket);
    dlg.jsonDialog({
      title: `Edit bucket: ${bucket}`,
      hint: "The server may still refuse some changes to an existing bucket.",
      fields: KV_FIELDS,
      editing: true,
      value: status.config,
      onSave: async (config) => {
        // An update goes to whatever the config names, which in the JSON view
        // can be edited into another bucket.
        if (config.bucket !== bucket) throw new Error("A bucket cannot be renamed.");
        await nats.updateKvBucket(config);
        ui.showToast(`Bucket ${bucket} updated`, "success");
      },
    });
  } catch (e) {
    console.error("KV status error:", e);
    ui.showToast("Error fetching KV status: " + e.message, "error");
  }
}

/**
 * Load the bucket list, restoring the previous selection when it still exists
 * so switching tabs doesn't lose the user's working context.
 */
async function loadKvBucketsWrapper() {
  try {
    const list = await nats.getKvBuckets();
    ui.renderKvBuckets(list, (name) => selectKvBucket(name));
    ui.setKvStatus(`${list.length} bucket${list.length === 1 ? "" : "s"}`);

    if (appState.currentKvBucket && list.includes(appState.currentKvBucket)) {
      ui.highlightBucket(appState.currentKvBucket);
      if (!appState.currentKvWatcher) {
        // No live watcher (e.g. after a reconnect) - reopen so the handle is fresh
        await selectKvBucket(appState.currentKvBucket);
      }
    } else if (appState.currentKvBucket) {
      // Bucket was deleted while the user was on another tab
      appState.currentKvBucket = null;
      cleanupKvUi();
      ui.setKvStatus("Previous bucket no longer exists", true);
    }
  } catch (e) {
    console.error("Load KV buckets error:", e);
    ui.setEmpty(els.kvBucketList, e.message, true);
    ui.setKvStatus("Error loading buckets", true);
    ui.showToast(e.message, "error");
  }
}

// Bucket switches run one at a time, in the order they were clicked. Two in
// flight at once could finish in either order, and the page keeps one watch:
// the wrong one would be stopped and the other would run on for nobody.
let kvSwitch = Promise.resolve();

/**
 * Open a bucket: start watching its keys and reveal the key detail pane.
 */
async function selectKvBucket(bucket) {
  // Opening the same bucket again only restarts its key list
  if (bucket !== appState.currentKvBucket) {
    if (!(await okToDropKvEdit())) return;
    clearKvEditor();
  }
  appState.currentKvBucket = bucket;
  ui.highlightBucket(bucket);

  els.kvBucketLabel.textContent = bucket;
  els.kvBucketLabel.title = bucket;
  els.kvBucketLabel.classList.add("as-typed");
  els.btnKvEdit.disabled = !bucket;
  els.btnKvDeleteBucket.disabled = !bucket;

  els.kvKeyList.replaceChildren();
  appState.kvKeys.clear();
  ui.updateKvCount(0);

  // Reveal the detail pane so a new key can be typed straight away
  els.kvEmptyState.hidden = true;
  els.kvDetailView.hidden = false;
  ui.setEmpty(els.kvKeyList, "No keys yet");

  kvSwitch = kvSwitch.then(() => openAndWatchKv(bucket));
  await kvSwitch;
}

async function openAndWatchKv(bucket) {
  appState.currentKvWatcher?.stop();
  appState.currentKvWatcher = null;
  if (appState.currentKvBucket !== bucket) return; // clicked past already
  try {
    await nats.openKvBucket(bucket);
    ui.setKvStatus(`Watching ${bucket}`);

    appState.currentKvWatcher = await nats.watchKvBucket(bucket, (changes) => {
      const added = [];
      for (const c of changes) {
        if (c.bucket !== appState.currentKvBucket) continue; // left over from another bucket
        if (c.operation === "DEL" || c.operation === "PURGE") {
          ui.removeKvKey(appState.kvKeys.get(c.key));
          appState.kvKeys.delete(c.key);
        } else if (!appState.kvKeys.has(c.key)) {
          added.push(c.key);
        }
      }
      for (const row of ui.addKvKeys(added, (k) => pickKvKey(k))) {
        appState.kvKeys.set(row.dataset.key, row);
      }
      ui.updateKvCount(appState.kvKeys.size);
    });
  } catch (e) {
    console.error("KV bucket open error:", e);
    ui.setKvStatus(e.message, true);
    ui.showToast(e.message, "error");
  }
}

/** Empty the key editor, and drop the answer of a key still loading into it. */
function clearKvEditor() {
  kvLoadSeq++;
  appState.kvLoaded = null;
  els.kvKeyInput.value = "";
  setKvValue(null);
  els.kvValueHighlighter.textContent = "";
  els.kvRevLabel.textContent = "";
  els.kvHistoryCount.textContent = "0";
  ui.setEmpty(els.kvHistoryList, "Select a key to view its revisions");
}

/** Clear key-level UI without touching the watcher. */
function cleanupKvUi() {
  ui.setEmpty(els.kvKeyList, "Select a bucket");
  els.kvBucketLabel.textContent = "Keys";
  els.kvBucketLabel.title = "";
  els.kvBucketLabel.classList.remove("as-typed");
  els.btnKvEdit.disabled = true;
  els.btnKvDeleteBucket.disabled = true;
  clearKvEditor();
  els.kvDetailView.hidden = true;
  els.kvEmptyState.hidden = false;
  appState.kvKeys.clear();
  ui.updateKvCount(0);
}

async function handleKvDeleteBucket() {
  const bucket = appState.currentKvBucket;
  if (!bucket) {
    ui.showToast("Select a bucket first", "info");
    return;
  }

  const ok = await dlg.typeToConfirmDialog({
    title: "Delete KV bucket",
    message: `This permanently deletes the bucket '${bucket}', every key in it, and all revision history. It cannot be undone.`,
    phrase: bucket,
    confirmLabel: "Delete bucket",
  });
  if (!ok) return;

  try {
    // Stop watching before destroying the underlying stream
    if (appState.currentKvWatcher) {
      appState.currentKvWatcher.stop();
      appState.currentKvWatcher = null;
    }
    await nats.destroyKvBucket(bucket);
    appState.currentKvBucket = null;
    cleanupKvUi();
    ui.showToast(`Bucket '${bucket}' deleted`, "success");
    loadKvBucketsWrapper();
  } catch (e) {
    console.error("KV bucket delete error:", e);
    ui.showToast(e.message, "error");
  }
}

// ============================================================================
// KV STORE - KEYS
// ============================================================================

/**
 * Toggle between the syntax-highlighted view and the raw editor.
 */
function setKvEditMode(isEdit) {
  appState.kvEditMode = isEdit;

  els.kvValueInput.hidden = !isEdit;
  els.kvValueHighlighter.hidden = isEdit;
  els.btnKvFormat.hidden = !isEdit;
  els.btnKvToggleMode.textContent = isEdit ? "👁 View" : "✎ Edit";

  if (isEdit) {
    els.kvValueInput.focus();
  } else {
    renderKvValueView();
  }
}

/** True until the user changes what setKvValue put in the editor. */
const kvValueUntouched = () => els.kvValueInput.value === appState.kvValueSet;

/** Paint the read-only value pane from whatever is in the editor. */
function renderKvValueView() {
  if (appState.kvSource?.binary && kvValueUntouched()) {
    els.kvValueHighlighter.textContent = appState.kvSource.value;
    return;
  }
  try {
    els.kvValueHighlighter.innerHTML = utils.syntaxHighlight(utils.prettyJson(els.kvValueInput.value));
  } catch {
    els.kvValueHighlighter.textContent = els.kvValueInput.value;
  }
}

/**
 * Fill the value editor with a loaded value, or empty it with null. Only the
 * user's own typing goes around this.
 *
 * The editor is not the value: JSON is reformatted in it, a textarea drops
 * CRs, and binary cannot be shown in it at all. So the loaded value is kept,
 * and a save that changed nothing writes those bytes back (see handleKvPut).
 */
function setKvValue(source) {
  appState.kvSource = source;
  els.kvValueInput.value = !source || source.binary ? "" : source.value;
  els.kvValueInput.placeholder = source?.binary
    ? "This value is binary and cannot be edited as text. Anything typed here replaces all of it."
    : "Value";
  utils.formatJson(els.kvValueInput);
  appState.kvValueSet = els.kvValueInput.value;
}

/**
 * Ask before anything replaces an edit that was not saved. Resolves true when
 * there is none, or the user lets it go.
 */
async function okToDropKvEdit() {
  if (kvValueUntouched()) return true;
  const key = appState.kvLoaded?.key || els.kvKeyInput.value.trim();
  return dlg.confirmDialog({
    title: "Discard changes?",
    message: `${key ? `Your changes to '${key}'` : "Your changes"} have not been saved.`,
    confirmLabel: "Discard changes",
    danger: true,
  });
}

// Counts key loads, so an answer that arrives after another key or bucket was
// picked is dropped. It would otherwise fill the editor with a value that is
// not the one its key name and bucket say.
let kvLoadSeq = 0;

/**
 * Load a key's current value (HEAD) and its revision history.
 */
async function selectKeyWrapper(key) {
  const bucket = appState.currentKvBucket;
  if (!bucket) return;
  const load = ++kvLoadSeq;
  ui.highlightKvKey(key);
  els.kvKeyInput.value = key;
  setKvValue(null);
  els.kvValueHighlighter.textContent = "Loading…";
  els.kvRevLabel.textContent = "";
  appState.kvLoaded = null;

  try {
    const res = await nats.getKvValue(bucket, key);
    if (load !== kvLoadSeq) return;
    if (res) {
      setKvValue(res);
      setKvEditMode(false);
      els.kvRevLabel.textContent = `rev ${res.revision}`;
      appState.kvLoaded = { key, revision: res.revision };
      ui.setKvStatus(`Loaded '${key}'`);
    } else {
      els.kvValueHighlighter.textContent = "";
      appState.kvLoaded = { key, revision: 0 };
      ui.setKvStatus("Key not found", true);
    }

    const hist = await nats.getKvHistory(bucket, key);
    if (load !== kvLoadSeq) return;
    ui.renderKvHistory(hist, async (entry) => {
      if (!(await okToDropKvEdit())) return;
      const isDelete = entry.operation === "DEL" || entry.operation === "PURGE";

      if (isDelete) {
        setKvValue(null);
        els.kvValueHighlighter.textContent = "// [deleted revision]";
      } else {
        setKvValue(entry);
        renderKvValueView();
      }

      // Force view mode so an old revision can't be saved over HEAD by accident
      setKvEditMode(false);
      els.kvRevLabel.textContent = `rev ${entry.revision} (historical)`;
      ui.switchSubTab("kv", "value");
      ui.setKvStatus(`Viewing revision ${entry.revision}`);
    });
  } catch (e) {
    if (load !== kvLoadSeq) return;
    console.error("KV select key error:", e);
    setKvValue(null);
    els.kvValueHighlighter.textContent = "";
    ui.setKvStatus(e.message, true);
    ui.showToast(e.message, "error");
  }
}

/** Load a key the user picked, unless that would lose an edit they want. */
async function pickKvKey(key) {
  if (await okToDropKvEdit()) await selectKeyWrapper(key);
}

async function handleKvGet() {
  const key = els.kvKeyInput.value.trim();
  if (!key) {
    ui.showToast("Enter a key name", "error");
    return;
  }
  await pickKvKey(key);
}

async function handleKvCopy() {
  const binary = appState.kvSource?.binary && kvValueUntouched();
  const val = binary ? appState.kvSource.value : els.kvValueInput.value;
  if (!val) return;

  if (await utils.copyToClipboard(val)) {
    const orig = els.btnKvCopy.textContent;
    els.btnKvCopy.textContent = "Copied!";
    setTimeout(() => (els.btnKvCopy.textContent = orig), 1000);
  }
}

async function handleKvPut() {
  const key = els.kvKeyInput.value.trim();
  if (!key) {
    ui.showToast("Enter a key name", "error");
    return;
  }

  // The revision this editor last saw. A key typed in by name and never
  // loaded counts as new, so the save refuses to replace one that exists.
  const loaded = appState.kvLoaded;
  const last = loaded && loaded.key === key ? loaded.revision : 0;
  const value = kvValueUntouched() && appState.kvSource ? appState.kvSource : els.kvValueInput.value;
  await saveKvValue(appState.currentKvBucket, key, value, last);
}

/**
 * Write a key, conditional on `last` - the revision it was seen at, or 0 for
 * "must not exist". When that no longer holds, ask before overwriting, and
 * make the overwrite conditional on the revision the dialog named: if the
 * key moves again while the dialog is open, the user is asked again rather
 * than replacing something they were never shown.
 */
async function saveKvValue(bucket, key, value, last) {
  try {
    await nats.putKvValue(bucket, key, value, last);
    ui.showToast("Key saved", "success");
    if (appState.currentKvBucket !== bucket) return; // moved on while saving
    ui.setKvStatus(`Saved '${key}'`);
    selectKeyWrapper(key);
  } catch (e) {
    if (!e.body?.conflict) {
      console.error("KV put error:", e);
      ui.setKvStatus(e.message, true);
      ui.showToast(e.message, "error");
      return;
    }

    const current = e.body.revision;
    const question = current
      ? `Save anyway, replacing revision ${current}?`
      : "Save anyway, creating it again?";
    const what = e.message.charAt(0).toUpperCase() + e.message.slice(1);
    const ok = await dlg.confirmDialog({
      title: "Key has changed",
      message: `${what}.\n\n${question}\n\n` +
        "Cancel keeps your edit in the editor, so you can copy it before loading the new value.",
      confirmLabel: "Save anyway",
      danger: true,
    });
    if (ok) {
      await saveKvValue(bucket, key, value, current);
      return;
    }
    ui.setKvStatus(`Not saved - your edit to '${key}' is still in the editor`, true);
  }
}

async function handleKvDelete() {
  const bucket = appState.currentKvBucket;
  const key = els.kvKeyInput.value.trim();
  if (!key) return;

  const ok = await dlg.confirmDialog({
    title: "Delete key",
    message: `Delete '${key}'? Its revision history is kept, so the value can still be recovered.`,
    confirmLabel: "Delete key",
    danger: true,
  });
  if (!ok) return;

  try {
    await nats.deleteKvValue(bucket, key);
    ui.showToast("Key deleted", "info");
    if (appState.currentKvBucket !== bucket) return; // moved on meanwhile
    // Gone by our own hand, so the next save here is a create - not a
    // conflict with the revision this editor loaded before deleting it
    appState.kvLoaded = { key, revision: 0 };
    ui.setKvStatus(`Deleted '${key}'`);
    setKvValue(null);
    els.kvValueHighlighter.textContent = "";
  } catch (e) {
    console.error("KV delete error:", e);
    ui.setKvStatus(e.message, true);
    ui.showToast(e.message, "error");
  }
}

async function handleKvPurge() {
  const bucket = appState.currentKvBucket;
  const key = els.kvKeyInput.value.trim();
  if (!key) return;

  const ok = await dlg.confirmDialog({
    title: "Purge key",
    message: `Purge '${key}'?\n\nThis removes the key AND all of its revision history. It cannot be undone.`,
    confirmLabel: "Purge key",
    danger: true,
  });
  if (!ok) return;

  try {
    await nats.purgeKvValue(bucket, key);
    ui.showToast("Key purged (history removed)", "info");
    if (appState.currentKvBucket !== bucket) return; // moved on meanwhile
    appState.kvLoaded = { key, revision: 0 };
    ui.setKvStatus(`Purged '${key}'`);
    setKvValue(null);
    els.kvValueHighlighter.textContent = "";
    ui.setEmpty(els.kvHistoryList, "Key purged");
    els.kvHistoryCount.textContent = "0";
  } catch (e) {
    console.error("KV purge error:", e);
    ui.setKvStatus(e.message, true);
    ui.showToast(e.message, "error");
  }
}

els.btnKvCreate.addEventListener("click", handleKvCreate);
els.btnKvEdit.addEventListener("click", handleKvEdit);
els.btnKvDeleteBucket.addEventListener("click", handleKvDeleteBucket);
els.btnKvRefresh.addEventListener("click", loadKvBucketsWrapper);
els.btnKvToggleMode.addEventListener("click", () => setKvEditMode(!appState.kvEditMode));
els.btnKvGet.addEventListener("click", handleKvGet);
els.btnKvCopy.addEventListener("click", handleKvCopy);
els.btnKvPut.addEventListener("click", handleKvPut);
els.btnKvDelete.addEventListener("click", handleKvDelete);
els.btnKvPurge.addEventListener("click", handleKvPurge);
els.kvKeyInput.addEventListener("keyup", (e) => {
  if (e.key === "Enter") handleKvGet();
});
els.kvFilter.addEventListener("input", () => {
  ui.filterList(els.kvFilter, els.kvKeyList);
  ui.updateKvCount(appState.kvKeys.size);
});
els.kvBucketFilter.addEventListener("input", () => ui.filterList(els.kvBucketFilter, els.kvBucketList));

// ============================================================================
// OBJECT STORE
// ============================================================================

// Count what was asked for, so that an answer something newer has overtaken is
// dropped: the pane would otherwise show one object while Delete acts on another.
let objListSeq = 0;
let objViewSeq = 0;

async function loadObjBuckets() {
  const seq = ++objListSeq;
  try {
    const buckets = await nats.getObjBuckets();
    if (seq !== objListSeq) return;
    const current = buckets.find((b) => b.name === appState.objBucket);
    ui.renderObjBuckets(buckets, current?.name, selectObjBucket);
    if (!current) return clearObjBucket();
    els.btnObjUpload.disabled = els.btnObjDelete.disabled = current.sealed;

    const objects = await nats.getObjects(current.name);
    if (seq !== objListSeq) return;
    showObjects(objects);
  } catch (e) {
    if (seq !== objListSeq) return;
    console.error("Load object stores error:", e);
    ui.setEmpty(appState.objBucket ? els.objList : els.objBucketList, e.message, true);
    ui.showToast(e.message, "error");
  }
}

function showObjects(objects) {
  const before = appState.objects.find((o) => o.name === appState.objName);
  appState.objects = objects;
  const now = objects.find((o) => o.name === appState.objName);
  ui.renderObjects(objects, now?.name, selectObject);
  if (!now) clearObject();
  else if (now.nuid !== before?.nuid) selectObject(now.name); // replaced since
}

async function selectObjBucket(bucket) {
  clearObjBucket();
  appState.objBucket = bucket;
  ui.highlightObjBucket(bucket);
  els.objBucketLabel.textContent = els.objBucketLabel.title = bucket;
  els.objBucketLabel.classList.add("as-typed");
  els.btnObjEdit.disabled = els.btnObjDeleteBucket.disabled = false;
  ui.setEmpty(els.objList, "Loading…");
  await loadObjBuckets(); // brings the bucket's size up to date as well
}

function clearObject() {
  objViewSeq++;
  appState.objName = null;
  ui.highlightObject(null);
  ui.renderObjectPreview(null);
  els.objDetailView.hidden = true;
  els.objEmptyState.hidden = false;
}

function clearObjBucket() {
  objListSeq++;
  appState.objBucket = null;
  appState.objects = [];
  clearObject();
  els.objBucketLabel.textContent = "Objects";
  els.objBucketLabel.title = "";
  els.objBucketLabel.classList.remove("as-typed");
  els.btnObjEdit.disabled = els.btnObjDeleteBucket.disabled = els.btnObjUpload.disabled = true;
  els.objCount.hidden = true;
  ui.setEmpty(els.objList, "Select a bucket");
}

async function selectObject(name) {
  const info = appState.objects.find((o) => o.name === name);
  if (!info) return;
  const seq = ++objViewSeq;
  appState.objName = name;
  ui.highlightObject(name);
  ui.renderObjectInfo(info);
  ui.renderObjectPreview(null, "Loading preview…");
  els.objEmptyState.hidden = true;
  els.objDetailView.hidden = false;
  try {
    const preview = await nats.previewObject(appState.objBucket, name);
    if (seq === objViewSeq) ui.renderObjectPreview(preview);
  } catch (e) {
    if (seq === objViewSeq) ui.renderObjectPreview(null, `No preview: ${e.message}`);
  }
}

function handleObjCreate() {
  dlg.jsonDialog({
    title: "Create object store bucket",
    saveLabel: "Create",
    fields: OBJECT_FIELDS,
    value: { bucket: "", max_age: 0, max_bytes: -1, storage: "file", num_replicas: 1 },
    onSave: async (config) => {
      await nats.createObjBucket(config);
      ui.showToast(`Bucket ${config.bucket} created`, "success");
      selectObjBucket(config.bucket);
    },
  });
}

async function handleObjEdit() {
  const bucket = appState.objBucket;
  try {
    dlg.jsonDialog({
      title: `Edit bucket: ${bucket}`,
      hint: "The server may still refuse some changes to an existing bucket.",
      fields: OBJECT_FIELDS,
      editing: true,
      value: await nats.getObjBucketConfig(bucket),
      onSave: async (config) => {
        if (config.bucket !== bucket) throw new Error("A bucket cannot be renamed.");
        await nats.updateObjBucket(config);
        ui.showToast(`Bucket ${bucket} updated`, "success");
      },
    });
  } catch (e) {
    ui.showToast(e.message, "error");
  }
}

async function handleObjDeleteBucket() {
  const bucket = appState.objBucket;
  const ok = await dlg.typeToConfirmDialog({
    title: "Delete object store bucket",
    message: `This permanently deletes the bucket '${bucket}' and every object in it. It cannot be undone.`,
    phrase: bucket,
    confirmLabel: "Delete bucket",
  });
  if (!ok) return;
  try {
    await nats.destroyObjBucket(bucket);
    ui.showToast(`Bucket '${bucket}' deleted`, "success");
  } catch (e) {
    ui.showToast(e.message, "error");
  }
  loadObjBuckets();
}

async function handleObjDelete() {
  const { objBucket: bucket, objName: name } = appState;
  const isLink = !!appState.objects.find((o) => o.name === name)?.options?.link;
  const ok = await dlg.confirmDialog({
    title: isLink ? "Delete link" : "Delete object",
    message: isLink
      ? `Delete the link '${name}'? What it links to is kept.`
      : `Permanently delete '${name}' from ${bucket}? An object store keeps no earlier versions, so it cannot be undone.`,
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  try {
    await nats.deleteObject(bucket, name);
    ui.showToast(`'${name}' deleted`, "success");
  } catch (e) {
    ui.showToast(e.message, "error");
  }
  loadObjBuckets();
}

async function handleObjDownload() {
  const { objBucket: bucket, objName: name } = appState;
  try {
    // The browser takes the download from here and can only say that it
    // failed, so find out first whether the object is still there
    await nats.getObjectInfo(bucket, name);
  } catch (e) {
    ui.showToast(e.message, "error");
    return;
  }
  const a = document.createElement("a");
  a.href = nats.objectDownloadUrl(bucket, name);
  a.download = "";
  a.click();
}

/**
 * Store files in the bucket on show, one after the other. One file can be
 * given another name first. Nothing is replaced without asking.
 */
async function uploadObjects(files) {
  const bucket = appState.objBucket;
  if (!files.length || !bucket || els.btnObjUpload.disabled) return;
  if (appState.objUpload) {
    ui.showToast("Wait for the running upload to finish, or cancel it", "info");
    return;
  }
  const upload = new AbortController();
  appState.objUpload = upload;
  const warn = (e) => e.preventDefault(); // closing the window cancels it
  let done = 0;
  try {
    const items = files.map((file) => ({ file, name: file.name }));
    if (items.length === 1) {
      items[0].name = await dlg.promptDialog({
        title: `Upload to ${bucket}`, label: "Object name", value: files[0].name, confirmLabel: "Upload",
      });
      if (!items[0].name) return;
    }

    const there = new Set((await nats.getObjects(bucket)).map((o) => o.name));
    const clash = items.filter((i) => there.has(i.name));
    if (clash.length && !(await dlg.confirmDialog({
      title: clash.length === 1 ? "Replace object" : `Replace ${clash.length} objects`,
      message: `Already in ${bucket}: ${clash.slice(0, 5).map((i) => `'${i.name}'`).join(", ")}` +
        `${clash.length > 5 ? ` and ${clash.length - 5} more` : ""}. Uploading replaces what is there, and that cannot be undone.`,
      confirmLabel: "Replace",
      danger: true,
    }))) return;

    window.addEventListener("beforeunload", warn);
    for (const { file, name } of items) {
      upload.signal.throwIfAborted();
      const count = items.length > 1 ? ` (${done + 1} of ${items.length})` : "";
      const show = (sent, total) => ui.renderUpload(
        sent < total
          ? `${name}${count}: ${utils.formatBytes(sent)} of ${utils.formatBytes(total)}`
          : `${name}${count}: storing…`,
        total ? sent / total : 1,
      );
      show(0, file.size);
      await nats.uploadObject(bucket, name, file, { replace: there.has(name), onProgress: show, signal: upload.signal });
      done++;
    }
    ui.showToast(done === 1 ? `'${items[0].name}' uploaded` : `${done} files uploaded`, "success");
  } catch (e) {
    const rest = files.length > 1 ? ` (${done} of ${files.length} files were uploaded)` : "";
    if (upload.signal.aborted) ui.showToast(`Upload cancelled${rest}`, "info");
    else ui.showToast(e.message + rest, "error");
  } finally {
    window.removeEventListener("beforeunload", warn);
    appState.objUpload = null;
    ui.renderUpload(null);
    if (done && nats.isConnected()) loadObjBuckets();
  }
}

els.btnObjCreate.addEventListener("click", handleObjCreate);
els.btnObjRefresh.addEventListener("click", loadObjBuckets);
els.btnObjEdit.addEventListener("click", handleObjEdit);
els.btnObjDeleteBucket.addEventListener("click", handleObjDeleteBucket);
els.btnObjDownload.addEventListener("click", handleObjDownload);
els.btnObjDelete.addEventListener("click", handleObjDelete);
els.btnObjCancel.addEventListener("click", () => appState.objUpload?.abort());
els.btnObjUpload.addEventListener("click", () => els.objFiles.click());
els.objFiles.addEventListener("change", () => {
  const files = [...els.objFiles.files];
  els.objFiles.value = ""; // so that the same file can be picked again
  uploadObjects(files);
});
els.objBucketFilter.addEventListener("input", () => ui.filterList(els.objBucketFilter, els.objBucketList));
els.objFilter.addEventListener("input", () => ui.filterList(els.objFilter, els.objList));

// A file dropped anywhere else would make the browser open it in place of the
// app, so the whole window takes the drop and only this pane uses it.
const dropTarget = (e) => !els.btnObjUpload.disabled && els.objPane.contains(e.target);
for (const type of ["dragover", "drop", "dragleave"]) {
  window.addEventListener(type, (e) => {
    if (!e.dataTransfer?.types.includes("Files") || e.target.matches?.('input[type="file"]')) return;
    e.preventDefault();
    els.objPane.classList.toggle("is-drop", type === "dragover" && dropTarget(e));
    if (type === "dragover") e.dataTransfer.dropEffect = dropTarget(e) ? "copy" : "none";
    if (type === "drop" && dropTarget(e)) uploadObjects([...e.dataTransfer.files]);
  });
}

// ============================================================================
// STREAM HANDLERS
// ============================================================================

function handleStreamCreate() {
  openStreamCreate();
}

function openStreamCreate(preset = {}, onCreated = loadStreamsWrapper, hint = "") {
  dlg.jsonDialog({
    title: "Create stream",
    hint,
    saveLabel: "Create",
    fields: STREAM_FIELDS,
    // No duplicate_window: the server's default shrinks to fit a short
    // max_age, where an explicit 2m would be refused.
    value: {
      name: "",
      subjects: [],
      retention: "limits",
      max_msgs: -1,
      max_bytes: -1,
      max_age: 0,
      discard: "old",
      storage: "file",
      num_replicas: 1,
      ...preset,
    },
    onSave: async (config) => {
      await nats.createStream(config);
      ui.showToast(`Stream ${config.name} created`, "success");
      onCreated();
    },
  });
}

async function handleStreamEdit() {
  if (!appState.currentStream) {
    ui.showToast("Select a stream first", "info");
    return;
  }

  const name = appState.currentStream;
  try {
    const info = await nats.getStreamInfo(name);
    if (appState.currentStream !== name) return; // picked another meanwhile
    dlg.jsonDialog({
      title: `Edit stream: ${name}`,
      hint: "The server may still refuse some changes to an existing stream.",
      fields: STREAM_FIELDS,
      editing: true,
      value: info.config,
      onSave: async (config) => {
        // As for buckets: another name would change that stream instead.
        if (config.name !== name) throw new Error("A stream cannot be renamed.");
        await nats.updateStream(config);
        ui.showToast(`Stream ${name} updated`, "success");
        selectStreamWrapper(name);
      },
    });
  } catch (e) {
    console.error("Stream info error:", e);
    ui.showToast("Error fetching stream info: " + e.message, "error");
  }
}

function showStreamList() {
  ui.renderStreamList(appState.streams, appState.streamsUnavailable, (name) => selectStreamWrapper(name));
  if (els.streamFilter.value) ui.filterList(els.streamFilter, els.streamList);
  if (appState.currentStream) ui.highlightStream(appState.currentStream);
}

async function loadStreamsWrapper() {
  ui.setEmpty(els.streamList, "Loading…");
  try {
    const { streams: list, unavailable } = await nats.getStreams();
    appState.streamsUnavailable = unavailable;
    list.sort((a, b) => a.config.name.localeCompare(b.config.name));
    appState.streams = list;
    showStreamList();
  } catch (e) {
    console.error("Load streams error:", e);
    ui.setEmpty(els.streamList, e.message, true);
    ui.showToast(e.message, "error");
  }
}

// Each counts the loads into its part of the pane, so an answer that arrives
// after something newer was asked for is dropped. It would otherwise show one
// stream's details while Purge and Delete act on another.
let streamLoadSeq = 0;
let streamViewSeq = 0;

/** Fill the overview, and the stream's row in the list, from a fresh answer. */
function showStreamInfo(info) {
  const { config: conf, state } = info;
  els.streamNameTitle.textContent = conf.name;
  els.streamCreated.textContent = `created ${new Date(info.created).toLocaleString()}`;
  els.streamSubjects.textContent = (conf.subjects || []).join(", ") || "-";
  els.streamStorage.textContent = conf.storage;
  els.streamRetention.textContent = conf.retention;
  els.streamMsgs.textContent = state.messages.toLocaleString();
  els.streamBytes.textContent = utils.formatBytes(state.bytes);
  els.streamFirstSeq.textContent = state.first_seq;
  els.streamLastSeq.textContent = state.last_seq;
  els.streamConsumerCount.textContent = state.consumer_count;
  els.consumerTabCount.textContent = state.consumer_count;
  els.subjTabCount.textContent = (state.num_subjects || 0).toLocaleString();

  renderStreamHealth(els.streamHealth, info);

  const kept = appState.streams.findIndex((s) => s.config.name === conf.name);
  if (kept >= 0) appState.streams[kept] = info;
  ui.updateStreamRow(info);
}

async function selectStreamWrapper(name) {
  stopTailUi();
  const load = ++streamLoadSeq;
  ui.highlightStream(name);
  if (name !== appState.currentStream) clearSubjects();
  appState.currentStream = name;

  els.streamEmptyState.hidden = true;
  els.streamDetailView.hidden = true;
  ui.setEmpty(els.streamMsgContainer, "Click Load to view stream messages");
  ui.setEmpty(els.consumerList, "Loading…");

  try {
    const info = await nats.getStreamInfo(name);
    if (load !== streamLoadSeq || appState.currentStream !== name) return;
    const { state } = info;
    showStreamInfo(info);

    // Default the message range to the last 50 sequences
    const start = Math.max(state.last_seq - 49, state.first_seq);
    els.msgEndSeq.value = state.last_seq;
    els.msgStartSeq.value = start > 0 ? start : 0;
    els.msgSince.value = "";
    syncMsgStart();

    els.streamDetailView.hidden = false;

    // Consumers load automatically - no extra click needed
    handleLoadConsumers();
    if (subjectsOnScreen()) loadSubjects();
  } catch (e) {
    if (load !== streamLoadSeq || appState.currentStream !== name) return;
    console.error("Stream select error:", e);
    els.streamEmptyState.hidden = false;
    ui.showToast(`Error loading stream info: ${e.message}`, "error");
  }
}

// ============================================================================
// STREAMS - SUBJECTS
// ============================================================================

// Counts loads, so that only the newest one is shown.
let subjLoadSeq = 0;

const subjectsOnScreen = () => !els.subjTree.closest(".subtab-panel").hidden;

function clearSubjects() {
  subjLoadSeq++;
  appState.subjects = null;
  appState.subjExpanded.clear();
  els.subjFilter.value = els.subjFind.value = "";
  els.subjSummary.textContent = "";
  els.subjTree.replaceChildren();
}

async function loadSubjects() {
  const stream = appState.currentStream;
  if (!stream) return;
  const load = ++subjLoadSeq;
  if (!appState.subjects) ui.setEmpty(els.subjTree, "Loading…");
  try {
    const res = await nats.getStreamSubjects(stream, els.subjFilter.value.trim());
    if (load !== subjLoadSeq) return;
    const first = !appState.subjects;
    appState.subjects = { entries: Object.entries(res.subjects), total: res.total, lastSeq: res.last_seq };
    showSubjects(first);
  } catch (e) {
    if (load !== subjLoadSeq) return;
    console.error("Load subjects error:", e);
    appState.subjects = null;
    els.subjSummary.textContent = "";
    ui.setEmpty(els.subjTree, e.message, true);
  }
}

function showSubjects(first = false) {
  if (!appState.subjects) return;
  const { entries, total } = appState.subjects;
  const term = els.subjFind.value.trim().toLowerCase();
  const found = term ? entries.filter(([s]) => s.toLowerCase().includes(term)) : entries;
  const root = buildTree(found);

  const some = (n, what) => `${n.toLocaleString()} ${what}${n === 1 ? "" : "s"}`;
  els.subjSummary.textContent = `${some(found.length, "subject")} · ${some(root.messages, "message")}` +
    (total > entries.length
      ? `. Only the first ${entries.length.toLocaleString()} of ${total.toLocaleString()} subjects are here; use the subject filter to reach the rest.`
      : "");
  if (!found.length) {
    ui.setEmpty(els.subjTree, term || els.subjFilter.value.trim() ? "No subjects match" : "This stream holds no messages");
    return;
  }
  // Most streams have everything under one name, and that alone says nothing
  if (first && root.kids.size === 1) {
    for (const row of treeRows(root, "", "name")) if (row.node) appState.subjExpanded.add(row.pattern);
  }
  renderTree(els.subjTree, root, {
    expanded: appState.subjExpanded,
    sort: els.subjSort.value,
    openAll: !!term && found.length <= 200,
  });
}

els.btnSubjLoad.addEventListener("click", loadSubjects);
els.subjFilter.addEventListener("keydown", (e) => {
  if (e.key === "Enter") loadSubjects();
});
els.subjSort.addEventListener("change", () => showSubjects());
let subjFindTimer;
els.subjFind.addEventListener("input", () => {
  clearTimeout(subjFindTimer);
  subjFindTimer = setTimeout(() => showSubjects(), 150);
});
els.subjTree.addEventListener("click", (e) => {
  const action = e.target.closest("button[data-action]")?.dataset.action;
  if (!action) return;
  const { pattern } = e.target.closest(".tree-row").dataset;
  if (action === "purge") {
    handleStreamPurge(pattern);
    return;
  }
  // The whole stream, not the last 50 messages, which may hold none of these
  els.msgSubjectFilter.value = pattern;
  els.msgStartSeq.value = 0;
  els.msgEndSeq.value = appState.subjects.lastSeq;
  els.msgSince.value = "";
  syncMsgStart();
  ui.switchSubTab("stream", "messages");
  handleStreamViewMessages();
});

/** A start time replaces the start sequence, so only one of them is live. */
function syncMsgStart() {
  els.msgStartSeq.disabled = !!els.msgSince.value;
}

async function handleStreamViewMessages() {
  if (!appState.currentStream) return;
  stopTailUi();
  const view = streamViewSeq;

  const start = parseInt(els.msgStartSeq.value, 10) || 0;
  const end = parseInt(els.msgEndSeq.value, 10) || 0;
  const since = els.msgSince.value ? new Date(els.msgSince.value).toISOString() : "";
  const subjectFilter = els.msgSubjectFilter.value.trim();

  if (!since && end < start) {
    ui.showToast("End sequence cannot be less than start sequence", "error");
    return;
  }

  els.btnStreamViewMsgs.disabled = true;
  ui.setEmpty(els.streamMsgContainer, "Loading…");

  try {
    const msgs = await nats.getStreamMessageRange(
      appState.currentStream, start, end, since, subjectFilter, MAX_STREAM_MSG_FETCH
    );
    if (view !== streamViewSeq) return;
    ui.renderStreamMessages(msgs);
    if (msgs.length === MAX_STREAM_MSG_FETCH) {
      ui.showToast(`Stopped at ${msgs.length} messages, the most one load shows`, "info");
    }
    if (els.streamMsgFilter.value) {
      ui.filterList(els.streamMsgFilter, els.streamMsgContainer, ".stream-msg-entry");
    }
  } catch (e) {
    if (view !== streamViewSeq) return;
    console.error("Stream messages error:", e);
    ui.setEmpty(els.streamMsgContainer, e.message, true);
    ui.showToast(e.message, "error");
  } finally {
    els.btnStreamViewMsgs.disabled = false;
  }
}

/**
 * Reset the tail button/state without touching the message container. Called
 * before anything else fills that container, so a load still under way there
 * is dropped too.
 */
function stopTailUi() {
  streamViewSeq++;
  nats.stopStreamTail();
  appState.isTailing = false;
  els.btnStreamTail.textContent = "▶ Tail";
  els.btnStreamTail.classList.remove("paused");
}

function showTailing() {
  streamViewSeq++; // a load still under way must not land on top of the tail
  appState.isTailing = true;
  els.btnStreamTail.textContent = "⏹ Stop";
  els.btnStreamTail.classList.add("paused");
  ui.showTailPlaceholder();
}

async function handleStreamTailToggle() {
  if (!appState.currentStream) return;

  if (appState.isTailing) {
    stopTailUi();
    ui.showToast("Tail stopped", "info");
    return;
  }

  const subjectFilter = els.msgSubjectFilter.value.trim();
  const stream = appState.currentStream;

  try {
    const started = await nats.startStreamTail(stream, subjectFilter, (m) => {
      // The first can beat the call that starts the tail
      if (!appState.isTailing) showTailing();
      ui.appendStreamTailMessage(m);
      if (els.streamMsgFilter.value) {
        ui.filterList(els.streamMsgFilter, els.streamMsgContainer, ".stream-msg-entry");
      }
    });
    if (!started) return;
    if (!appState.isTailing) showTailing();
    ui.showToast(`Tailing ${stream}${subjectFilter ? ` (${subjectFilter})` : ""}…`, "success");
  } catch (e) {
    console.error("Stream tail error:", e);
    ui.showToast(e.message, "error");
  }
}

function handleStreamClearMessages() {
  stopTailUi();
  ui.setEmpty(els.streamMsgContainer, "Click Load to view stream messages");
  els.streamMsgFilter.value = "";
}

// Counts consumer loads, so that only the newest one is shown.
let consumerLoadSeq = 0;

/** `quiet` is the timer asking, which should not raise a toast every time. */
async function loadConsumers({ quiet = false } = {}) {
  const stream = appState.currentStream;
  if (!stream) return;
  const load = ++consumerLoadSeq;
  const stale = () => load !== consumerLoadSeq || appState.currentStream !== stream;

  try {
    // Together, because the strips place one against the other
    const [info, list] = await Promise.all([nats.getStreamInfo(stream), nats.getConsumers(stream)]);
    if (stale()) return;
    showStreamInfo(info);
    ui.renderStreamConsumers(list, info.state);
  } catch (e) {
    if (stale()) return;
    console.error("Load consumers error:", e);
    ui.setEmpty(els.consumerList, e.message, true);
    if (!quiet) ui.showToast(e.message, "error");
  }
}

async function handleLoadConsumers() {
  els.btnLoadConsumers.disabled = true;
  try {
    await loadConsumers();
  } finally {
    els.btnLoadConsumers.disabled = false;
  }
}

const consumersOnScreen = () =>
  nats.isConnected() && appState.currentStream && !document.hidden && !els.streamDetailView.hidden &&
  ui.getActiveTab() === "stream" && !els.consumerList.closest(".subtab-panel").hidden;

const overviewOnScreen = () =>
  nats.isConnected() && appState.currentStream && !document.hidden && !els.streamDetailView.hidden &&
  ui.getActiveTab() === "stream" && !els.streamHealth.closest(".subtab-panel").hidden;

/** A replica catching up, or a server going down, is worth watching live. */
async function refreshOverview() {
  const stream = appState.currentStream;
  const load = streamLoadSeq;
  const stale = () => load !== streamLoadSeq || appState.currentStream !== stream;
  try {
    const info = await nats.getStreamInfo(stream);
    if (!stale()) showStreamInfo(info);
  } catch (e) {
    if (!stale()) renderStreamSilent(els.streamHealth, e.message);
  }
}

/**
 * Keep the strips moving while someone can see them, and the overview. The next ask waits for
 * this one, and for ten times as long as it took, so a slow server or a
 * stream with thousands of consumers is asked less often.
 */
async function consumerRefreshLoop() {
  const start = performance.now();
  if (consumersOnScreen()) await loadConsumers({ quiet: true });
  else if (overviewOnScreen()) await refreshOverview();
  const took = performance.now() - start;
  setTimeout(consumerRefreshLoop, Math.max(CONSUMER_REFRESH_MS, took * 10));
}

/** What a purge request would remove, in words, for the confirmation. */
function describePurge({ filter, seq, keep }) {
  const which = filter ? `messages on '${filter}'` : "messages";
  if (seq) return `all ${which} before sequence ${seq}`;
  if (keep) return `all ${which} except the newest ${keep}`;
  return `ALL ${which}`;
}

/** `filter` is the subject to start the form with, when a row asked for it. */
function handleStreamPurge(filter) {
  if (!appState.currentStream) return;
  const name = appState.currentStream;

  dlg.jsonDialog({
    title: `Purge messages from ${name}`,
    hint: "Leave everything blank to remove every message. The stream and its consumers stay.",
    saveLabel: "Purge…",
    fields: PURGE_FIELDS,
    formOnly: true,
    value: filter ? { filter } : {},
    onSave: async (select) => {
      if (select.seq && select.keep) {
        throw new Error("Use either a sequence or a number to keep, not both.");
      }
      const ok = await dlg.confirmDialog({
        title: "Purge messages",
        message: `Remove ${describePurge(select)} from '${name}'?\n\nThis cannot be undone.`,
        confirmLabel: "Purge messages",
        danger: true,
      });
      if (!ok) throw new Error("Nothing was purged.");

      const n = await nats.purgeStream(name, select);
      ui.showToast(
        n ? `Purged ${n.toLocaleString()} message${n === 1 ? "" : "s"} from ${name}` : "No messages matched, so nothing was purged",
        n ? "success" : "info",
      );
      if (appState.currentStream === name) selectStreamWrapper(name);
    },
  });
}

async function handleStreamMsgDelete(btn) {
  const stream = appState.currentStream;
  const m = ui.messageFor(btn);
  if (!stream || !m) return;

  const ok = await dlg.confirmDialog({
    title: "Delete message",
    message: `Delete message #${m.seq} on '${m.subject}' from '${stream}'?\n\nIts data is overwritten on disk. This cannot be undone.`,
    confirmLabel: "Delete message",
    danger: true,
  });
  if (!ok) return;

  try {
    await nats.deleteStreamMessage(stream, m.seq);
    btn.closest(".stream-msg-entry").remove();
    ui.showToast(`Message #${m.seq} deleted`, "success");
    const info = await nats.getStreamInfo(stream);
    if (appState.currentStream === stream) showStreamInfo(info);
  } catch (e) {
    console.error("Message delete error:", e);
    ui.showToast(e.message, "error");
  }
}

async function handleStreamDelete() {
  if (!appState.currentStream) return;
  const name = appState.currentStream;

  const ok = await dlg.typeToConfirmDialog({
    title: "Delete stream",
    message: `This permanently deletes the stream '${name}', all of its messages, and all of its consumers. It cannot be undone.`,
    phrase: name,
    confirmLabel: "Delete stream",
  });
  if (!ok) return;

  try {
    stopTailUi();
    await nats.deleteStream(name);
    ui.showToast(`Stream '${name}' deleted`, "success");
    if (appState.currentStream === name) {
      appState.currentStream = null;
      els.streamDetailView.hidden = true;
      els.streamEmptyState.hidden = false;
    }
    loadStreamsWrapper();
  } catch (e) {
    console.error("Stream delete error:", e);
    ui.showToast(e.message, "error");
  }
}

// ============================================================================
// CONSUMER MANAGEMENT
// ============================================================================

function handleConsumerCreate() {
  if (!appState.currentStream) return;
  const stream = appState.currentStream;

  dlg.jsonDialog({
    title: `Create consumer on ${stream}`,
    saveLabel: "Create",
    fields: CONSUMER_FIELDS,
    value: {
      durable_name: "",
      filter_subject: "",
      deliver_policy: "all",
      ack_policy: "explicit",
      max_deliver: -1,
    },
    onSave: async (config) => {
      await nats.createConsumer(stream, config);
      ui.showToast(`Consumer ${config.durable_name || config.name || "(ephemeral)"} created`, "success");
      handleLoadConsumers();
    },
  });
}

async function handleConsumerEdit(consumerName) {
  if (!appState.currentStream) return;
  const stream = appState.currentStream;

  try {
    const info = await nats.getConsumerInfo(stream, consumerName);
    const isDurable = !!info.config.durable_name;

    dlg.jsonDialog({
      title: `Consumer: ${consumerName}`,
      hint: isDurable
        ? "The server may still refuse some changes to an existing consumer."
        : "This consumer is ephemeral and cannot be updated - view only.",
      fields: CONSUMER_FIELDS,
      editing: true,
      value: info.config,
      onSave: isDurable && (async (config) => {
        // As for streams: the update goes to whichever consumer this names.
        const names = [config.name, config.durable_name].filter(Boolean);
        if (!names.length || names.some((n) => n !== consumerName)) {
          throw new Error("A consumer cannot be renamed.");
        }
        await nats.updateConsumer(stream, consumerName, config);
        ui.showToast(`Consumer ${consumerName} updated`, "success");
        handleLoadConsumers();
      }),
    });
  } catch (e) {
    console.error("Consumer info error:", e);
    ui.showToast(e.message, "error");
  }
}

async function handleConsumerDelete(consumerName) {
  if (!appState.currentStream) return;
  const stream = appState.currentStream;

  const ok = await dlg.confirmDialog({
    title: "Delete consumer",
    message: `Delete consumer '${consumerName}' from stream '${stream}'?`,
    confirmLabel: "Delete consumer",
    danger: true,
  });
  if (!ok) return;

  try {
    await nats.deleteConsumer(stream, consumerName);
    ui.showToast(`Consumer '${consumerName}' deleted`, "success");
    handleLoadConsumers();
  } catch (e) {
    console.error("Consumer delete error:", e);
    ui.showToast(e.message, "error");
  }
}

function handleConsumerPause(consumerName) {
  const stream = appState.currentStream;
  if (!stream) return;
  dlg.jsonDialog({
    title: `Pause consumer: ${consumerName}`,
    hint: "Delivery stops for everyone using this consumer, and starts again by itself when the time is up.",
    saveLabel: "Pause",
    fields: PAUSE_FIELDS,
    formOnly: true,
    value: {},
    onSave: async (v) => {
      await nats.pauseConsumer(stream, consumerName, v.for);
      ui.showToast(`Consumer ${consumerName} paused`, "success");
      handleLoadConsumers();
    },
  });
}

async function handleConsumerResume(consumerName) {
  const stream = appState.currentStream;
  if (!stream) return;
  try {
    await nats.resumeConsumer(stream, consumerName);
    ui.showToast(`Consumer ${consumerName} resumed`, "success");
    handleLoadConsumers();
  } catch (e) {
    console.error("Consumer resume error:", e);
    ui.showToast(e.message, "error");
  }
}

function handleConsumerReset(consumerName) {
  const stream = appState.currentStream;
  if (!stream) return;
  dlg.jsonDialog({
    title: `Reset consumer: ${consumerName}`,
    hint: "Whoever uses this consumer gets every message from that point again, including ones already handled. Blank repeats only what was not acknowledged.",
    saveLabel: "Reset",
    fields: RESET_FIELDS,
    formOnly: true,
    value: {},
    onSave: async (v) => {
      const seq = await nats.resetConsumer(stream, consumerName, v.seq);
      ui.showToast(`Consumer ${consumerName} now delivers from #${seq}`, "success");
      handleLoadConsumers();
    },
  });
}

function setupConsumerEventDelegation() {
  els.consumerList.addEventListener("click", (e) => {
    const name = e.target.dataset.consumer;
    if (!name) return;

    if (e.target.classList.contains("consumer-edit")) handleConsumerEdit(name);
    else if (e.target.classList.contains("consumer-delete")) handleConsumerDelete(name);
    else if (e.target.classList.contains("consumer-pause")) handleConsumerPause(name);
    else if (e.target.classList.contains("consumer-resume")) handleConsumerResume(name);
    else if (e.target.classList.contains("consumer-reset")) handleConsumerReset(name);
  });
}

// ============================================================================
// STREAM EVENT WIRING
// ============================================================================

els.btnStreamCreate.addEventListener("click", handleStreamCreate);
els.btnStreamEdit.addEventListener("click", handleStreamEdit);
els.btnStreamRefresh.addEventListener("click", loadStreamsWrapper);
els.btnStreamViewMsgs.addEventListener("click", handleStreamViewMessages);
els.btnStreamTail.addEventListener("click", handleStreamTailToggle);
els.btnStreamClearMsgs.addEventListener("click", handleStreamClearMessages);
els.btnLoadConsumers.addEventListener("click", handleLoadConsumers);
consumerRefreshLoop();
els.btnConsumerCreate.addEventListener("click", handleConsumerCreate);
els.btnStreamPurge.addEventListener("click", () => handleStreamPurge());
els.btnStreamDelete.addEventListener("click", handleStreamDelete);
els.streamFilter.addEventListener("input", () => ui.filterList(els.streamFilter, els.streamList));
els.streamBackingChk.checked = storage.getShowBackingStreams();
els.streamBackingChk.addEventListener("change", () => {
  storage.setShowBackingStreams(els.streamBackingChk.checked);
  showStreamList();
});
els.msgSince.addEventListener("input", syncMsgStart);
els.streamMsgContainer.addEventListener("click", (e) => {
  if (e.target.closest(".to-composer")) loadIntoComposer(ui.messageFor(e.target));
  else if (e.target.closest(".delete-msg")) handleStreamMsgDelete(e.target.closest(".delete-msg"));
});
els.streamMsgFilter.addEventListener("input", () =>
  ui.filterList(els.streamMsgFilter, els.streamMsgContainer, ".stream-msg-entry")
);

// ============================================================================
// FAILED MESSAGES
// ============================================================================

// The failures on screen. `seen` is the connection's running count, and
// `looked` what it was when the tab was last showing it.
const problems = { data: null, all: [], group: "", selected: null, msg: null, seen: 0, looked: 0, sent: new Map() };

// Counts loads, so that an answer something newer has overtaken is dropped.
let probLoadSeq = 0;
let probMsgSeq = 0;
let probTimer = null;

const problemsOnScreen = () => ui.getActiveTab() === "problems" && !document.hidden;

function showProblemBadge() {
  if (problemsOnScreen()) problems.looked = problems.seen;
  const fresh = problems.seen - problems.looked;
  els.probBadge.hidden = fresh <= 0;
  els.probBadge.textContent = fresh > 999 ? "999+" : fresh;
  els.probBadge.title = "Failed since you last looked";
}

function resetProblems() {
  probLoadSeq++;
  probMsgSeq++;
  clearTimeout(probTimer);
  probTimer = null;
  Object.assign(problems, { data: null, all: [], group: "", selected: null, msg: null, seen: 0, looked: 0 });
  problems.sent.clear();
  els.probSources.replaceChildren();
  els.probEndless.hidden = true;
  els.probEndless.open = false;
  els.probGroups.replaceChildren();
  els.probListLabel.textContent = "All consumers";
  ui.setEmpty(els.probList, "Not connected");
  els.probDetailView.hidden = true;
  els.probEmptyState.hidden = false;
  showProblemBadge();
}

/** How many have failed already, for the badge, without opening the tab. */
async function countProblems() {
  const load = probLoadSeq;
  try {
    const { seen } = await nats.getProblems(true);
    if (load === probLoadSeq) onProblemsSeen(seen);
  } catch { /* the tab itself says what is wrong */ }
}

/** A consumer that fails everything reports constantly, so look once a second at most. */
function onProblemsSeen(seen) {
  problems.seen = Math.max(problems.seen, seen);
  showProblemBadge();
  if (!problemsOnScreen() || !problems.data || probTimer) return;
  probTimer = setTimeout(() => {
    probTimer = null;
    if (problemsOnScreen()) loadProblems({ liveOnly: true });
  }, 1000);
}

async function loadProblems({ liveOnly = false } = {}) {
  // A live look must not overtake a full one that is still out
  const load = liveOnly ? probLoadSeq : ++probLoadSeq;
  if (!problems.data) ui.setEmpty(els.probList, "Loading…");
  if (!liveOnly) loadEndless(load);
  try {
    const data = await nats.getProblems(liveOnly);
    if (load !== probLoadSeq) return;
    if (liveOnly) {
      if (!problems.data || data.seen < problems.data.seen) return;
      // What dropped off the live list stays, if it was on screen already
      problems.all = prob.mergeProblems(problems.all, [{ problems: data.live }]).slice(0, 1000);
      problems.data = { ...problems.data, ...data };
    } else {
      problems.data = data;
      problems.all = prob.mergeProblems(data.live, data.stores);
    }
    problems.seen = Math.max(problems.seen, data.seen);
    showProblemBadge();
    showProblems();
  } catch (e) {
    if (load !== probLoadSeq) return;
    console.error("Problems error:", e);
    if (!problems.data) ui.setEmpty(els.probList, e.message, true);
    ui.showToast(e.message, "error");
  }
}

/** Apart from the failures, because it has to ask about every stream. */
async function loadEndless(load) {
  try {
    const list = await nats.getEndlessConsumers();
    if (load === probLoadSeq) prob.renderEndless(els.probEndless, list, openConsumers);
  } catch (e) {
    if (load !== probLoadSeq) return;
    console.error("Delivery limit check error:", e);
    els.probEndless.textContent = `Could not check for consumers with no delivery limit: ${e.message}`;
    els.probEndless.hidden = false;
  }
}

function showProblems() {
  const groups = prob.groupProblems(problems.all);
  const group = groups.find((g) => g.key === problems.group);
  if (!group) problems.group = "";

  prob.renderSources(els.probSources, problems.data, keepProblems);
  prob.renderGroups(els.probGroups, groups, problems.all.length, problems.group, (key) => {
    problems.group = key;
    showProblems();
  });
  els.probListLabel.textContent = group ? group.consumer : "All consumers";

  const rows = group ? problems.all.filter((p) => prob.consumerKey(p) === group.key) : problems.all;
  if (!rows.length) {
    ui.setEmpty(els.probList, problems.data.watch_err ? "None found" : "No consumer has given up on a message");
    return;
  }
  prob.renderProblemRows(els.probList, rows, {
    selected: problems.selected?.id, oneConsumer: !!group, sent: problems.sent,
  }, showProblem);
}

/** Store the reports from now on. What has been lost already stays lost. */
function keepProblems(subjects) {
  openStreamCreate({
    name: subjects.length > 1 ? "FAILED_MESSAGES" : "FAILED_MESSAGES_2",
    subjects,
    max_age: 30 * 24 * 3600 * 1e9,
    max_bytes: 64 * 1024 * 1024,
  }, loadProblems,
    "This records which messages failed, not what was in them. A message can be read only while its own stream still has it." +
      (nats.getServerInfo()?.cluster ? " This server is in a cluster: with 1 replica, the record is unavailable while the server holding it is down. 3 replicas avoid that." : ""));
}

async function showProblem(p) {
  const load = ++probMsgSeq;
  problems.selected = p;
  problems.msg = null;
  els.btnProbResend.disabled = true;
  els.probList.querySelectorAll("tbody tr").forEach((tr) => tr.classList.toggle("active", tr.dataset.id === p.id));
  els.probTitle.textContent = `${p.stream} #${p.seq}`;
  els.probWhen.textContent = `${prob.KINDS[p.kind].label} ${new Date(p.time).toLocaleString()}`;
  els.probExplain.textContent = prob.explain(p);
  els.probEmptyState.hidden = true;
  els.probDetailView.hidden = false;

  // A sequence number means another message in another domain's stream
  const elsewhere = (p.domain || "") !== (problems.data.domain || "") && p.domain;
  els.btnProbConsumer.hidden = els.btnProbResend.hidden = !!elsewhere;
  if (elsewhere) {
    ui.setEmpty(els.probMessage, `The message is in the JetStream domain '${p.domain}'. Connect to that domain to see it.`);
    return;
  }

  ui.setEmpty(els.probMessage, "Loading…");
  try {
    const m = await nats.getStreamMessage(p.stream, p.seq);
    if (load !== probMsgSeq) return;
    if (!m) {
      ui.setEmpty(els.probMessage, "The stream no longer has this message. It was deleted, or reached one of the stream's limits.");
      return;
    }
    // Stored after it failed: the stream was deleted and made again since
    if (new Date(m.time) > new Date(p.time)) {
      ui.setEmpty(els.probMessage, "This message is gone. The stream was created again since, and now has another message at this number.");
      return;
    }
    problems.msg = m;
    els.btnProbResend.disabled = false;
    els.probMessage.replaceChildren(ui.createStreamMsgDiv(m, { canDelete: false }));
  } catch (e) {
    if (load !== probMsgSeq) return;
    ui.setEmpty(els.probMessage, e.message, true);
  }
}

async function handleProblemResend() {
  const { selected: p, msg: m } = problems;
  if (!p || !m) return;
  const before = problems.sent.get(p.id);
  const dropped = Object.keys(m.headers || {}).filter((h) => /^nats-/i.test(h));
  const ok = await dlg.confirmDialog({
    title: "Send again",
    message: `Publish this message again on '${m.subject}'?\n\n` +
      `It is stored as a new message, and every consumer of that subject gets it, not only ${p.consumer}. ` +
      "The original stays where it is." +
      (dropped.length ? `\n\nLeft out, because they applied to the first publish: ${dropped.join(", ")}.` : "") +
      (before ? `\n\nYou have already sent it again, as #${before}.` : ""),
    confirmLabel: "Send again",
  });
  if (!ok) return;
  els.btnProbResend.disabled = true;
  try {
    const r = await nats.resendStreamMessage(p.stream, p.seq);
    problems.sent.set(p.id, r.seq);
    ui.showToast(`Stored in ${r.stream} as #${r.seq}`, "success");
    if (problems.data) showProblems();
  } catch (e) {
    console.error("Resend error:", e);
    ui.showToast(e.message, "error");
  } finally {
    els.btnProbResend.disabled = !problems.msg;
  }
}

async function openConsumers(stream) {
  ui.switchTab("stream");
  storage.setLastTab("stream");
  ui.switchSubTab("stream", "consumers");
  await loadStreamsWrapper();
  await selectStreamWrapper(stream);
}

els.btnProbRefresh.addEventListener("click", () => loadProblems());
els.btnProbResend.addEventListener("click", handleProblemResend);
els.btnProbConsumer.addEventListener("click", () => problems.selected && openConsumers(problems.selected.stream));
els.probMessage.addEventListener("click", (e) => {
  if (e.target.closest(".to-composer")) loadIntoComposer(ui.messageFor(e.target));
});
document.addEventListener("visibilitychange", () => {
  if (problemsOnScreen() && nats.isConnected()) loadProblems({ liveOnly: !!problems.data });
});

// ============================================================================
// SERVICE HANDLERS
// ============================================================================
// NATS micro services, found over $SRV on the app's own connection. See
// internal/services for why a census is INFO and STATS together. The backend
// keeps nothing: the census lives in appState until the next one replaces it.

function currentServiceInstance() {
  return appState.services.find((i) => i.id === appState.serviceId) || null;
}

function serviceGroup(name) {
  return name ? appState.services.filter((i) => i.name === name) : [];
}

function clearServiceInstance() {
  appState.serviceId = null;
  els.svcDetailView.hidden = true;
  els.svcEmptyState.hidden = false;
}

function resetServicesUi(message) {
  appState.services = [];
  appState.servicesAt = null;
  appState.serviceName = null;
  appState.serviceEndpoint = null;
  clearServiceInstance();

  els.svcCount.textContent = "(0)";
  ui.renderServiceCensus(null);
  ui.setEmpty(els.svcList, message);
  ui.renderServiceInstances(null, [], selectServiceInstance);
  els.svcReqSubject.value = "";
  updateServiceReqHint();
  ui.clearServiceReply();
}

/**
 * Paint all three panes from appState. A selection survives wherever what it
 * points at still exists, so a refresh never throws away the instance being
 * worked on - and never touches the request form, which is the user's.
 */
function renderServices() {
  ui.renderServiceList(utils.groupServices(appState.services), selectService);
  if (els.svcFilter.value) ui.filterList(els.svcFilter, els.svcList);

  if (appState.serviceName && !appState.services.some((i) => i.name === appState.serviceName)) {
    appState.serviceName = null;
  }
  ui.highlightService(appState.serviceName);
  ui.renderServiceInstances(appState.serviceName, serviceGroup(appState.serviceName), selectServiceInstance);

  const inst = currentServiceInstance();
  if (!inst) {
    clearServiceInstance();
    return;
  }
  ui.highlightServiceInstance(inst.id);
  ui.renderServiceDetail(inst);
  ui.highlightServiceEndpoint(appState.serviceEndpoint);
  updateServiceReqHint();
}

/**
 * Load the Services tab. A census runs the first time it is opened on a
 * connection; after that the list stays as it was until Refresh, and the
 * census line says how old it is.
 */
function loadServices() {
  if (nats.isConnected() && !appState.servicesAt) handleServicesRefresh();
}

async function handleServicesRefresh() {
  const shown = appState.services.length > 0;
  if (!shown) ui.setEmpty(els.svcList, "Asking every service to report in…");

  els.btnSvcRefresh.disabled = true;
  try {
    const census = await nats.discoverServices();
    appState.services = census.instances || [];
    appState.servicesAt = census.at;
    ui.renderServiceCensus(census);
    renderServices();
  } catch (err) {
    // A list on screen is still the last thing that was true, so it stays.
    // An empty one is replaced by the reason, which is the more useful thing
    // to put there.
    if (shown) ui.showToast(err.message, "error");
    else ui.setEmpty(els.svcList, err.message, true);
  } finally {
    els.btnSvcRefresh.disabled = !nats.isConnected();
  }
}

function selectService(name) {
  appState.serviceName = name;
  ui.highlightService(name);

  const group = serviceGroup(name);
  ui.renderServiceInstances(name, group, selectServiceInstance);

  // Keep the instance when it belongs to this service. One instance leaves
  // nothing to choose between, so it is chosen.
  const inst = currentServiceInstance();
  if (inst && inst.name === name) ui.highlightServiceInstance(inst.id);
  else if (group.length === 1) selectServiceInstance(group[0].id);
  else clearServiceInstance();
}

function selectServiceInstance(id) {
  const inst = appState.services.find((i) => i.id === id);
  if (!inst) return;
  const sameService = currentServiceInstance()?.name === inst.name;

  appState.serviceId = id;
  ui.highlightServiceInstance(id);
  ui.renderServiceDetail(inst);
  els.svcEmptyState.hidden = true;
  els.svcDetailView.hidden = false;

  // The subject in the form belongs to one instance's endpoint, and in a
  // fleet where each instance has its own subjects - one per device - leaving
  // it there would send a request meant for this instance to the last one.
  // So it follows the selection: the same endpoint here, or nothing. The
  // payload is the user's and stays either way.
  const ep = sameService && appState.serviceEndpoint
    ? utils.serviceEndpoints(inst).find((e) => e.name === appState.serviceEndpoint)
    : null;
  if (ep) {
    selectServiceEndpoint(ep, { switchTab: false });
    return;
  }
  appState.serviceEndpoint = null;
  els.svcReqSubject.value = "";
  ui.highlightServiceEndpoint(null);
  ui.clearServiceReply();
  updateServiceReqHint();
}

/** Point the request form at an endpoint. The payload is left as typed. */
function selectServiceEndpoint(ep, { switchTab = true } = {}) {
  appState.serviceEndpoint = ep.name;
  els.svcReqSubject.value = ep.subject;
  ui.highlightServiceEndpoint(ep.name);
  ui.clearServiceReply();
  updateServiceReqHint();

  if (switchTab) {
    ui.switchSubTab("services", "request");
    (utils.hasWildcardToken(ep.subject) ? els.svcReqSubject : els.svcReqPayload).focus();
  }
}

/**
 * Say who a request will actually reach.
 *
 * An endpoint is a subject, not an address. Instances of a service usually
 * share it, and which of them answers depends on the queue group. The form is
 * opened from one instance, so without this it would quietly suggest that
 * instance is the one being asked.
 */
function updateServiceReqHint() {
  const subject = els.svcReqSubject.value.trim();
  const inst = currentServiceInstance();
  let hint = "";

  if (subject && utils.hasWildcardToken(subject)) {
    hint = "This subject has a wildcard. Replace each * and > with a real token before sending.";
  } else if (subject && inst) {
    const ep = utils.serviceEndpoints(inst).find((e) => e.subject === subject);
    const sharing = serviceGroup(inst.name).filter(
      (i) => utils.serviceEndpoints(i).some((e) => e.subject === subject),
    ).length;

    if (ep && sharing > 1 && ep.queue_group) {
      hint = `${sharing} instances serve this subject in queue group "${ep.queue_group}". ` +
        "One of them answers, not necessarily this one.";
    } else if (ep && sharing > 1) {
      hint = `${sharing} instances serve this subject with no queue group. ` +
        "All of them get the request, and the first reply is the one shown.";
    }
  }

  els.svcReqHint.textContent = hint;
  els.svcReqHint.hidden = !hint;
}

async function handleServiceSend() {
  const subject = els.svcReqSubject.value.trim();
  if (!subject) {
    ui.showToast("Pick an endpoint, or enter a subject", "error");
    return;
  }
  if (utils.hasWildcardToken(subject)) {
    ui.showToast("Replace the wildcards in the subject before sending", "error");
    return;
  }

  const payload = els.svcReqPayload.value;
  const timeout = parseInt(els.svcReqTimeout.value, 10) || DEFAULT_RPC_TIMEOUT_MS;
  const inst = currentServiceInstance();
  const ep = inst && utils.serviceEndpoints(inst).find((e) => e.subject === subject);

  els.btnSvcSend.disabled = true;
  const started = performance.now();
  try {
    const reply = await nats.request(subject, payload, "", timeout);
    ui.renderServiceReply({ reply, ms: performance.now() - started });
  } catch (err) {
    ui.renderServiceReply({ error: err.message, ms: performance.now() - started });
  } finally {
    els.btnSvcSend.disabled = !nats.isConnected();
  }

  // The endpoint's counters just moved, so read them while the change on
  // screen is still the one this request made.
  if (ep) refreshServiceStats({ quiet: true });
}

/** Ask the selected instance for its stats now, and put them in the census. */
async function refreshServiceStats({ quiet = false } = {}) {
  const inst = currentServiceInstance();
  if (!inst) return;
  try {
    const stats = await nats.getServiceStats(inst.name, inst.id);
    appState.services = appState.services.map((i) => (i.id === inst.id ? { ...i, stats } : i));
    renderServices();
  } catch (err) {
    if (!quiet) ui.showToast(err.message, "error");
  }
}

/** Hand the request to the composer, which has headers and templates. */
function handleServiceToComposer() {
  els.pubSubject.value = els.svcReqSubject.value.trim();
  els.pubPayload.value = els.svcReqPayload.value;
  els.reqTimeout.value = els.svcReqTimeout.value;
  setSendMode("request");
  if (els.composer.classList.contains("is-collapsed")) handleComposerToggle();
  ui.switchTab("msg");
  els.pubSubject.focus();
}

function setupServiceEventDelegation() {
  els.svcEndpoints.addEventListener("click", (e) => {
    const tr = e.target.closest("tr[data-index]");
    const inst = currentServiceInstance();
    if (!tr || !inst) return;
    const ep = utils.serviceEndpoints(inst)[Number(tr.dataset.index)];
    if (ep) selectServiceEndpoint(ep);
  });
}

els.btnSvcRefresh.addEventListener("click", handleServicesRefresh);
els.btnSvcStats.addEventListener("click", () => refreshServiceStats());
els.btnSvcSend.addEventListener("click", handleServiceSend);
els.btnSvcFormat.addEventListener("click", () => formatInto(els.svcReqPayload));
els.btnSvcToComposer.addEventListener("click", handleServiceToComposer);
els.svcFilter.addEventListener("input", () => ui.filterList(els.svcFilter, els.svcList));
els.svcReqSubject.addEventListener("input", updateServiceReqHint);
els.svcReqPayload.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") handleServiceSend();
});
