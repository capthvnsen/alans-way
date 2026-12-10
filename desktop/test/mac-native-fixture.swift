// OS responses only; all policy, menu, binding and dispatch code is production.
var fixtureTrusted = true
var fixtureScreen = false
var screenRequests = 0
func fixtureRequestScreen() -> Bool { screenRequests += 1; return fixtureScreen }
var fixtureLocked = false
var fixtureOnScreen = true
var activateShowsWindow = true
var activateFocus: AXUIElement?
var posted: [String] = []
var viaHID = 0
var expireAfter = Int.max
func fixtureHID(_ event: CGEvent, _ pid: pid_t) { viaHID += 1; fixturePost(event, pid) }
func fixturePost(_ event: CGEvent, _ pid: pid_t) {
    var length = 0
    var units = [UniChar](repeating: 0, count: 8)
    event.keyboardGetUnicodeString(maxStringLength: 8, actualStringLength: &length, unicodeString: &units)
    if event.type == .keyDown { posted.append(String(utf16CodeUnits: units, count: length)) }
    if posted.count >= expireAfter { actDeadline = 0 }
}
var fixtureIdle = 0.0
var fixtureFront: pid_t? = 7
var fixtureBundleId = "com.example.editor"
var attributes: [AXKey: JSON] = [:]
var menuReads = 0
var menuFailures = 0
var menuError = AXError.cannotComplete
var performed: [String] = []
var opened = 0
var bundleURL: URL?
var reopened = 0
var openedFiles: [URL] = []
func fixtureOpenFiles(_ urls: [URL], withApplicationAt app: URL, configuration: NSWorkspace.OpenConfiguration, completionHandler: ((NSRunningApplication?, Error?) -> Void)?) {
    if configuration.activates { fatalError("opening a file must stay in background") }
    openedFiles += urls
    completionHandler?(registeredApp, nil)
}
func fixtureURL(toOpen url: URL) -> URL? { bundleURL }
var reopenShowsWindow = false
var launchUnregistered = false
let registeredApp = NSWorkspace.shared.runningApplications.first { $0.processIdentifier > 0 }!
let app = appElement(7)
let window = AXUIElementCreateApplication(1001)
let field = AXUIElementCreateApplication(1002)
let sheet = AXUIElementCreateApplication(1003)
let foreign = AXUIElementCreateApplication(1004)
let bar = AXUIElementCreateApplication(1005)
let selected = SelectedWindow(id: 41, frame: CGRect(x: 10, y: 20, width: 420, height: 520), onScreen: true, titled: true)

func fixtureAttribute(_ element: AXUIElement, _ name: CFString, _ value: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
    let key = name as String
    if key == "AXMenuBar" {
        menuReads += 1
        if menuReads <= menuFailures { return menuError }
    }
    guard let found = attributes[AXKey(element: element)]?[key] else { return .noValue }
    if let error = found as? AXError { return error }
    value.pointee = found as CFTypeRef
    return .success
}
func fixtureAttributes(_ element: AXUIElement, _ names: CFArray, _ options: AXCopyMultipleAttributeOptions, _ values: UnsafeMutablePointer<CFArray?>) -> AXError {
    let record = attributes[AXKey(element: element)] ?? [:]
    values.pointee = (names as! [String]).map { record[$0] ?? NSNull() } as CFArray
    return .success
}
var performResult = AXError.success
func fixturePerform(_ element: AXUIElement, _ action: CFString) -> AXError {
    performed.append(action as String)
    return performResult
}
var fixtureHit: AXUIElement?
func fixtureAt(_ app: AXUIElement, _ x: Float, _ y: Float, _ element: UnsafeMutablePointer<AXUIElement?>) -> AXError {
    guard let fixtureHit else { return .noValue }
    element.pointee = fixtureHit
    return .success
}
func fixtureActionNames(_ element: AXUIElement, _ names: UnsafeMutablePointer<CFArray?>) -> AXError {
    names.pointee = ["AXPress", "AXOpen", "AXShowMenu"] as CFArray
    return .success
}
func fixtureSettable(_ element: AXUIElement, _ name: CFString, _ settable: UnsafeMutablePointer<DarwinBoolean>) -> AXError {
    settable.pointee = DarwinBoolean(attributes[AXKey(element: element)]?[name as String] != nil)
    return .success
}
func fixtureSet(_ element: AXUIElement, _ name: CFString, _ value: CFTypeRef) -> AXError {
    attributes[AXKey(element: element), default: [:]][name as String] = value
    return .success
}
var fixtureNoWindows = false
var fixtureDialog = false
var fixtureWindowOwner: pid_t = 7
func fixtureWindows(_ options: CGWindowListOption, _ id: CGWindowID) -> CFArray? {
    if fixtureNoWindows { return [] as CFArray }
    if fixtureDialog {
        return [[kCGWindowOwnerPID as String: 7, kCGWindowLayer as String: 0, kCGWindowNumber as String: 41,
                 kCGWindowBounds as String: ["X": 10, "Y": 20, "Width": 420, "Height": 520],
                 kCGWindowIsOnscreen as String: true, kCGWindowName as String: "Task"],
                [kCGWindowOwnerPID as String: 7, kCGWindowLayer as String: 0, kCGWindowNumber as String: 44,
                 kCGWindowBounds as String: ["X": 60, "Y": 80, "Width": 300, "Height": 200],
                 kCGWindowIsOnscreen as String: true, kCGWindowName as String: "Open"]] as CFArray
    }
    return [[kCGWindowOwnerPID as String: fixtureWindowOwner, kCGWindowLayer as String: 0, kCGWindowNumber as String: 41,
             kCGWindowBounds as String: ["X": 10, "Y": 20, "Width": 420, "Height": 520],
             kCGWindowIsOnscreen as String: fixtureOnScreen, kCGWindowName as String: "Task"]] as CFArray
}
func fixtureURL(withBundleIdentifier id: String) -> URL? { bundleURL }
func fixturePath(forApplication name: String) -> String? { bundleURL?.path }
func fixtureOpen(at url: URL, configuration: NSWorkspace.OpenConfiguration, completionHandler: ((NSRunningApplication?, Error?) -> Void)?) {
    opened += 1
    if configuration.activates { reopened += 1; if reopenShowsWindow { fixtureNoWindows = false; fixtureOnScreen = true } }
    // A command-line process is not registered with LaunchServices, so its own entry reports pid -1.
    completionHandler?(launchUnregistered ? NSRunningApplication.current : registeredApp, nil)
}
func fixtureActivate(_ target: NSRunningApplication, options: NSApplication.ActivationOptions) -> Bool {
    fixtureFront = 7
    fixtureOnScreen = activateShowsWindow
    attributes[AXKey(element: app), default: [:]]["AXFocusedWindow"] = activateFocus ?? window
    return true
}
func expectFixture(_ condition: Bool, _ message: String) throws {
    if !condition { throw Fail("fixture", message) }
}
func refuses(_ code: String, _ work: () throws -> Void) throws {
    do { try work() } catch let failure as Fail {
        try expectFixture(failure.code == code, "expected \(code), got \(failure.code): \(failure.message)")
        return
    }
    throw Fail("fixture", "expected refusal: \(code)")
}
func fixture() throws {
    attributes[AXKey(element: app)] = ["AXWindows": [window], "AXFocusedWindow": window, "AXMenuBar": bar]
    attributes[AXKey(element: window)] = ["AXRole": "AXWindow", "AXWindowNumber": 41, "AXChildren": [field]]
    attributes[AXKey(element: field)] = ["AXRole": "AXButton", "AXTitle": "General", "AXParent": window]
    attributes[AXKey(element: sheet)] = ["AXRole": "AXSheet", "AXParent": window, "AXWindow": window]
    attributes[AXKey(element: foreign)] = ["AXRole": "AXWindow", "AXWindowNumber": 42]
    attributes[AXKey(element: bar)] = ["AXRole": "AXMenuBar", "AXChildren": []]
    switch CommandLine.arguments[1] {
    case "front-read":
        _ = try dispatch(["cmd": "snapshot", "pid": 7])
        _ = try dispatch(["cmd": "menu", "pid": 7])
        fixtureLocked = true
        try refuses("locked") { _ = try dispatch(["cmd": "snapshot", "pid": 7]) }
    case "front-action":
        for idle in [0.0, 1.999, 2.0, 8.0] {
            fixtureIdle = idle
            let reply = respond(["cmd": "act", "pid": 7, "snapshot": false, "steps": []])
            try expectFixture(reply["ok"] as? Bool == (idle >= 2), "front action idle boundary \(idle): \(reply)")
        }
        policyExact = [fixtureBundleId]
        try refuses("off_limits") { _ = try checkApp(7) }
    case "menu-retry":
        for error in [AXError.cannotComplete, .noValue] {
            menuReads = 0; menuFailures = 1; menuError = error
            _ = try menuBar(7)
            try expectFixture(menuReads == 2, "transient menu read must retry once")
        }
        menuReads = 0; menuFailures = 3
        try refuses("unresponsive") { _ = try menuBar(7) }
        try expectFixture(menuReads == 2, "menu retry must be bounded")
        menuReads = 0; menuError = .attributeUnsupported
        try refuses("unsupported_action") { _ = try menuBar(7) }
        try expectFixture(menuReads == 1, "unsupported menu must not retry")
    case "press-uncertain":
        performResult = .cannotComplete
        try refuses("unresponsive") { _ = try pressElement(7, field, role: "AXButton") }
        try expectFixture(performed == ["AXPress"], "a press that may have run is not pressed again: \(performed)")
        let item = AXUIElementCreateApplication(1006)
        attributes[AXKey(element: item)] = ["AXRole": "AXMenuItem", "AXTitle": "Save As…"]
        attributes[AXKey(element: bar)] = ["AXRole": "AXMenuBar", "AXChildren": [item]]
        try refuses("unresponsive") { try pressMenu(7, ["Save As"]) }
        // A point, a double click and a right click answer the same way, and none falls back to a second press or a mouse event.
        fixtureHit = field
        for step in [["action": "click", "x": 50, "y": 60], ["action": "double_click", "x": 50, "y": 60], ["action": "right_click", "x": 50, "y": 60]] as [JSON] {
            performed = []
            try refuses("unresponsive") { _ = try runStep(7, step, windowId: 41) }
            try expectFixture(performed.count == 1 && !postedMouse, "\(step["action"] ?? ""): one attempt, no second press: \(performed), mouse \(postedMouse)")
        }
    case "slider-direction":
        // A vertical slider has its maximum at the top; a vertical scroll bar has its minimum there.
        var frame = CGRect(x: 0, y: 100, width: 20, height: 200)
        let vertical = AXValueCreate(.cgRect, &frame)!
        var wide = CGRect(x: 0, y: 100, width: 200, height: 20)
        let horizontal = AXValueCreate(.cgRect, &wide)!
        fixtureHit = field
        func dragged(_ role: String, _ shape: AXValue, to end: CGPoint) throws -> Double {
            attributes[AXKey(element: field)] = ["AXRole": role, "AXMinValue": 0, "AXMaxValue": 100, "AXFrame": shape, "AXParent": window]
            try expectFixture(setSliderValue(pid: 7, from: CGPoint(x: 10, y: 200), to: end), "\(role) drag was refused")
            return (attributes[AXKey(element: field)]?["AXValue"] as? NSNumber)?.doubleValue ?? -1
        }
        try expectFixture(try dragged("AXSlider", vertical, to: CGPoint(x: 10, y: 100)) == 100, "dragging a vertical slider to its top gives the maximum")
        try expectFixture(try dragged("AXSlider", vertical, to: CGPoint(x: 10, y: 300)) == 0, "dragging a vertical slider to its bottom gives the minimum")
        try expectFixture(try dragged("AXSlider", vertical, to: CGPoint(x: 10, y: 150)) == 75, "a quarter down a vertical slider is three quarters of the range")
        try expectFixture(try dragged("AXSlider", horizontal, to: CGPoint(x: 150, y: 110)) == 75, "a horizontal slider still grows to the right")
        try expectFixture(try dragged("AXScrollBar", vertical, to: CGPoint(x: 10, y: 100)) == 0, "a vertical scroll bar still starts at the top")
    case "launch":
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".app")
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("Contents"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let data = try PropertyListSerialization.data(fromPropertyList: ["CFBundleIdentifier": "com.example.calculator"], format: .xml, options: 0)
        try data.write(to: dir.appendingPathComponent("Contents/Info.plist"))
        bundleURL = dir
        for name in ["com.example.calculator", "Calculator"] {
            let reply = try dispatch(["cmd": "launch", "app": name])
            try expectFixture(reply["pid"] as? Int == Int(registeredApp.processIdentifier), "launch returns pid")
        }
        launchUnregistered = true
        try refuses("unresponsive") { _ = try dispatch(["cmd": "launch", "app": "Calculator"]) }
        launchUnregistered = false
        policyExact = ["com.example.calculator"]
        try refuses("off_limits") { _ = try dispatch(["cmd": "launch", "app": "Calculator"]) }
        try expectFixture(opened == 3 && reopened == 0, "blocked launch must not open, and launch stays in background")
        for name in ["", "/Applications/Calculator.app", "https://example.com"] {
            try refuses("bad_request") { _ = try dispatch(["cmd": "launch", "app": name]) }
        }
        policyExact = []; fixtureLocked = true
        try refuses("locked") { _ = try dispatch(["cmd": "launch", "app": "Calculator"]) }
    case "window-focus":
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = sheet
        try validateWindowStep(7, ["action": "key"], selected)
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = foreign
        try refuses("window_unverified") { try validateWindowStep(7, ["action": "key"], selected) }
    case "window-ref":
        let walk = try refresh(7, menubar: false, windowId: 41)
        guard let ref = walk.elements.first?.ref else { throw Fail("fixture", "fresh snapshot missing field") }
        try validateWindowStep(7, ["action": "press", "ref": ref], selected)
        attributes[AXKey(element: field)]?["AXParent"] = foreign
        try refuses("stale_ref") { try validateWindowStep(7, ["action": "press", "ref": ref], selected) }
        attributes[AXKey(element: field)]?["AXParent"] = field
        try expectFixture(!belongsToWindow(field, selected), "parent cycles fail closed")
    case "bot-cache":
        fixtureIdle = 2
        let seen = try dispatch(["cmd": "snapshot", "pid": 7, "windowId": 41, "bot": "a"])
        guard let generation = seen["generation"] as? Int, let ref = ((seen["elements"] as? [JSON])?.first?["ref"]) as? String else { throw Fail("fixture", "snapshot missing field") }
        let press: (String) -> JSON = { bot in respond(["cmd": "act", "pid": 7, "bot": bot, "generation": generation, "snapshot": false, "steps": [["action": "press", "ref": ref]]]) }
        try expectFixture(press("a")["ok"] as? Bool == true, "the bot that took the snapshot can use its ref")
        try expectFixture(press("b")["code"] as? String == "stale_ref", "another bot's ref and generation are stale: \(press("b"))")
        try expectFixture(press("")["code"] as? String == "stale_ref", "a request naming no bot cannot use a bot's refs")
        let own = try dispatch(["cmd": "snapshot", "pid": 7, "windowId": 41, "bot": "b"])
        try expectFixture(own["generation"] as? Int == generation, "each bot reads its own tree")
        try expectFixture(press("b")["ok"] as? Bool == true, "a bot's own snapshot makes its ref usable")
        currentBot = "c"
        try expectFixture(caches[7] == nil && refBooks[7] == nil, "a bot that never read the app inherits no window or refs")
        currentBot = "a"
        try expectFixture(caches[7]?.windowId == 41, "a bot keeps the window it read")
        currentBot = ""
    case "permissions":
        for trusted in [true, false] { for screen in [true, false] {
            fixtureTrusted = trusted; fixtureScreen = screen
            let reply = try dispatch(["cmd": "permissions"])
            try expectFixture(reply["accessibility"] as? Bool == trusted && reply["screenRecording"] as? Bool == screen, "permissions must be measured")
        } }
    case "screen-request":
        fixtureTrusted = false
        for granted in [false, true] {
            fixtureScreen = granted
            let reply = try dispatch(["cmd": "request_screen"])
            try expectFixture(reply["screenRecording"] as? Bool == granted, "screen request reports its actual result")
        }
        try expectFixture(screenRequests == 1 && performed.isEmpty, "only missing access is requested; no input is sent")
        try expectFixture(!unsureWindowNote.contains("no open") && unsureWindowNote.contains("Continue"), "unknown titles must not end the task")
    case "activate":
        fixtureFront = 99; fixtureIdle = 1
        try refuses("in_front") { _ = try runStep(7, ["action": "activate"], windowId: 41) }
        fixtureIdle = 2
        _ = try runStep(7, ["action": "activate"], windowId: 41)
        try expectFixture(fixtureFront == 7 && performed == ["AXRaise"], "only the selected app window is raised")
        try refuses("stale_window") { _ = try runStep(7, ["action": "activate"], windowId: 42) }
        attributes[AXKey(element: app)]?["AXFocusedUIElement"] = field
        attributes[AXKey(element: field)]?["AXSubrole"] = "AXSecureTextField"
        try refuses("off_limits") { _ = try runStep(7, ["action": "activate"], windowId: 41) }
    case "activate-offscreen":
        fixtureFront = 99; fixtureIdle = 2; fixtureOnScreen = false
        try validateWindowStep(7, ["action": "activate"], try selectedWindow(7, 41))
        try validateWindowStep(7, ["action": "activate"], nil)
        try refuses("stale_window") { try validateWindowStep(7, ["action": "key"], try selectedWindow(7, 41)) }
        let reply = try runStep(7, ["action": "activate"], windowId: 41)
        try expectFixture(fixtureFront == 7 && (reply["note"] as? String ?? "").contains("onto this screen"), "a window on another Space is brought forward")
        try expectFixture(performed.isEmpty, "no window is raised before it can be verified")
    case "activate-nowindow":
        fixtureFront = 99; fixtureIdle = 2; fixtureOnScreen = false; activateShowsWindow = false
        bundleURL = URL(fileURLWithPath: "/Applications/Example.app")
        // Windows on another Space: reopening would show App Exposé instead of a window.
        _ = try runStep(7, ["action": "activate"], windowId: nil)
        try expectFixture(reopened == 0, "an app with windows elsewhere is never reopened")
        fixtureFront = 99; fixtureNoWindows = true
        let reply = try runStep(7, ["action": "activate"], windowId: nil)
        try expectFixture(fixtureFront == 7 && reopened == 1 && (reply["note"] as? String ?? "").contains("menu"), "an app with no window is reopened like a Dock click, then says how to open one")
        fixtureFront = 99; reopenShowsWindow = true; fixtureOnScreen = false; fixtureNoWindows = true
        let shown = try runStep(7, ["action": "activate"], windowId: nil)
        try expectFixture(reopened == 2 && (shown["note"] as? String ?? "").contains("onto this screen"), "a reopened app's new window is reported")
        fixtureFront = 7; reopenShowsWindow = false; fixtureOnScreen = false; fixtureNoWindows = true
        try validateWindowStep(7, ["action": "key"], nil)
        fixtureFront = 99
        do { try validateWindowStep(7, ["action": "key"], nil); throw Fail("fixture", "key to a windowless app in back must be refused") }
        catch let failure as Fail { try expectFixture(failure.code == "no_window" && failure.message.contains("cmd+n"), "the refusal names a way to open a window: \(failure.message)") }
        do { try validateWindowStep(7, ["action": "click", "x": 1, "y": 1], nil); throw Fail("fixture", "click without a window must be refused") }
        catch let failure as Fail { try expectFixture(failure.code == "no_window", "click needs a window") }
        let box = SelectedWindow(id: 41, frame: CGRect(x: 100, y: 50, width: 400, height: 300), onScreen: true, titled: true)
        do { try validateWindowStep(7, ["action": "click", "x": 1, "y": 1], box); throw Fail("fixture", "a point outside the window must be refused") }
        catch let failure as Fail { try expectFixture(failure.code == "wrong_window", "an outside point is wrong_window: \(failure.code)") }
    case "type-focused":
        fixtureIdle = 2
        _ = try runStep(7, ["action": "type", "text": "final.txt"], windowId: 41)
        try expectFixture(posted.joined() == "final.txt", "focused typing posts each character: \(posted)")
        try expectFixture(viaHID == 18, "keys reach a front app's out-of-process panels through the session: \(viaHID)")
        fixtureFront = 99; viaHID = 0; posted = []
        _ = try runStep(7, ["action": "key", "key": "a"], windowId: 41)
        try expectFixture(viaHID == 0 && posted == ["a"], "an app in back gets keys only by pid")
        viaHID = 0; posted = []
        _ = try runStep(7, ["action": "type", "text": "x"], windowId: 41)
        try expectFixture(fixtureFront == 7 && viaHID == 2 && posted == ["x"], "focused typing brings the app forward first so its field gets the keys")
        fixtureFront = 7
        try validateWindowStep(7, ["action": "type", "text": "x"], selected)
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = foreign
        try refuses("window_unverified") { try validateWindowStep(7, ["action": "type", "text": "x"], selected) }
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = window
        attributes[AXKey(element: app)]?["AXFocusedUIElement"] = field
        attributes[AXKey(element: field)]?["AXSubrole"] = "AXSecureTextField"
        try refuses("off_limits") { _ = try runStep(7, ["action": "type", "text": "secret"], windowId: 41) }
    case "act-deadline":
        fixtureIdle = 2
        actBudget = 0
        let reply = respond(["cmd": "act", "pid": 7, "windowId": 41, "snapshot": false, "steps": [["action": "key", "key": "a"], ["action": "key", "key": "b"]]])
        let codes = (reply["results"] as? [JSON] ?? []).map { $0["code"] as? String ?? "ok" }
        try expectFixture(codes == ["ok", "timeout"] && posted == ["a"], "steps stop at the act deadline and keep what ran: \(reply) \(posted)")
        posted = []
        actDeadline = 0
        try refuses("timeout") { _ = try runStep(7, ["action": "type", "text": "abc"], windowId: 41) }
        try expectFixture(posted.isEmpty, "typing stops at the act deadline: \(posted)")
        actDeadline = .infinity
        expireAfter = 2
        posted = []
        do {
            _ = try runStep(7, ["action": "type", "text": "abcdef"], windowId: 41)
            throw Fail("fixture", "typing past the deadline must fail")
        } catch let failure as Fail {
            try expectFixture(failure.code == "timeout" && failure.message.contains("2 of 6 characters"), "the timeout says how much was typed: \(failure.code) \(failure.message)")
        }
        try expectFixture(posted.joined() == "ab", "typing stops where the deadline passed: \(posted)")
        expireAfter = Int.max
    case "shortcut-front":
        fixtureIdle = 2; fixtureOnScreen = false
        let stale = try selectedWindow(7, 41)
        try validateWindowStep(7, ["action": "key", "key": "n", "modifiers": ["meta"]], stale)
        try refuses("stale_window") { try validateWindowStep(7, ["action": "key", "key": "a", "modifiers": []], stale) }
        fixtureFront = 99
        try refuses("stale_window") { try validateWindowStep(7, ["action": "key", "key": "n", "modifiers": ["meta"]], stale) }
    case "own-input":
        fixtureFront = 7; fixtureIdle = 0.1
        lastPosted = Date()
        _ = try checkApp(7, action: true)
        lastPosted = Date().addingTimeInterval(-1)
        try refuses("in_front") { _ = try checkApp(7, action: true) }
        lastPosted = nil
        try refuses("in_front") { _ = try checkApp(7, action: true) }
        _ = try runStep(7, ["action": "key", "key": "a"], windowId: 41)
        try expectFixture(lastPosted.map { Date().timeIntervalSince($0) < 1 } == true, "posting keys records the time")
    case "focus-field":
        // Finder's inline rename box: no focused window, and the focused field's parent is the app itself.
        let editor = AXUIElementCreateApplication(1006)
        attributes[AXKey(element: editor)] = ["AXRole": "AXTextField", "AXParent": app, "AXValue": "a.txt", "AXSelectedText": "a"]
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = AXError.noValue
        attributes[AXKey(element: app)]?["AXFocusedUIElement"] = editor
        fixtureFront = 7; fixtureIdle = 2
        try validateWindowStep(7, ["action": "type", "text": "b"], selected)
        _ = try runStep(7, ["action": "type", "text": "final"], windowId: 41)
        try expectFixture(attributes[AXKey(element: editor)]?["AXSelectedText"] as? String == "final" && posted.isEmpty, "text goes into the focused field's selection, not as keys")
        fixtureFront = 99
        try refuses("window_unverified") { try validateWindowStep(7, ["action": "type", "text": "b"], selected) }
        fixtureFront = 7
        attributes[AXKey(element: app)]?["AXFocusedUIElement"] = foreign
        try refuses("window_unverified") { try validateWindowStep(7, ["action": "type", "text": "b"], selected) }
    case "activate-unmatched":
        // A window that just opened can be on screen before its controls are reachable: with no window named, raise the app.
        fixtureFront = 99; fixtureIdle = 2
        attributes[AXKey(element: app)]?["AXWindows"] = [foreign]
        let reply = try runStep(7, ["action": "activate"], windowId: nil)
        try expectFixture(fixtureFront == 7 && (reply["note"] as? String ?? "").contains("Brought the app forward"), "the app comes forward")
        fixtureFront = 99
        try refuses("window_unverified") { _ = try runStep(7, ["action": "activate"], windowId: 41) }
    case "activate-dialog":
        // A freshly launched app can put its Open panel in front of the window that was read.
        let panel = AXUIElementCreateApplication(1007)
        attributes[AXKey(element: panel)] = ["AXRole": "AXWindow", "AXWindowNumber": 43]
        fixtureFront = 99; fixtureIdle = 2; activateFocus = panel
        let reply = try runStep(7, ["action": "activate"], windowId: 41)
        try expectFixture(fixtureFront == 7 && (reply["note"] as? String ?? "").contains("has focus"), "an app in front with its own dialog focused is brought forward")
    case "focused-dialog":
        // An app whose Open panel has focus: reading the app reads the panel, not the bigger document window.
        fixtureDialog = true
        let panel = AXUIElementCreateApplication(1008)
        attributes[AXKey(element: panel)] = ["AXRole": "AXWindow", "AXWindowNumber": 44]
        try expectFixture(try selectedWindow(7, nil)?.id == 41, "without focus information the largest window is read")
        attributes[AXKey(element: app)]?["AXFocusedWindow"] = panel
        try expectFixture(try selectedWindow(7, nil)?.id == 44, "the focused dialog is read")
        try expectFixture(try selectedWindow(7, 41)?.id == 41, "a named window is still honored")
        // Finder's Go to Folder sheet is focused but absent from the app's window list.
        let walk = try walkApp(7, menubar: false, windowId: nil)
        try expectFixture(walk.windowId == 44, "the focused sheet is read even when the window list omits it")
    case "open-file":
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("Editor.app/Contents"), withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let data = try PropertyListSerialization.data(fromPropertyList: ["CFBundleIdentifier": "com.example.editor"], format: .xml, options: 0)
        try data.write(to: dir.appendingPathComponent("Editor.app/Contents/Info.plist"))
        bundleURL = dir.appendingPathComponent("Editor.app")
        let note = dir.appendingPathComponent("edit.txt"); try "draft".write(to: note, atomically: true, encoding: .utf8)
        let reply = try dispatch(["cmd": "launch", "path": note.path])
        try expectFixture(reply["pid"] as? Int == Int(registeredApp.processIdentifier) && openedFiles.map(\.path) == [note.path], "a document opens in its app, in the background")
        let script = dir.appendingPathComponent("run.command"); try "echo hi".write(to: script, atomically: true, encoding: .utf8)
        try refuses("off_limits") { _ = try dispatch(["cmd": "launch", "path": script.path]) }
        let tool = dir.appendingPathComponent("tool"); try "x".write(to: tool, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tool.path)
        try refuses("off_limits") { _ = try dispatch(["cmd": "launch", "path": tool.path]) }
        try refuses("off_limits") { _ = try dispatch(["cmd": "launch", "path": dir.appendingPathComponent("Editor.app").path]) }
        try refuses("not_found") { _ = try dispatch(["cmd": "launch", "path": dir.appendingPathComponent("missing.txt").path]) }
        try refuses("bad_request") { _ = try dispatch(["cmd": "launch", "path": "relative/edit.txt"]) }
        policyExact = ["com.example.editor"]
        try refuses("off_limits") { _ = try dispatch(["cmd": "launch", "path": note.path]) }
        policyExact = []
        try expectFixture(openedFiles.count == 1, "refused paths never open")
        // The window showing the opened item is named after it; the reply names that window so the bot reads it, not another one.
        let task = dir.appendingPathComponent("Task"); try FileManager.default.createDirectory(at: task, withIntermediateDirectories: true)
        fixtureWindowOwner = registeredApp.processIdentifier
        let shown = try dispatch(["cmd": "launch", "path": task.path])
        fixtureWindowOwner = 7
        try expectFixture(shown["windowId"] as? Int == 41, "the opened folder's window is named in the reply: \(shown)")
        try expectFixture(reply["windowId"] == nil, "no window is claimed when none shows the item")
    default: throw Fail("fixture", "unknown scenario")
    }
}
do { try fixture(); write(["ok": true]) }
catch let failure as Fail { write(["ok": false, "error": failure.message, "code": failure.code]); exit(1) }
catch { write(["ok": false, "error": "\(error)"]); exit(1) }
