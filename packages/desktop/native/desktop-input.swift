// desktop-input — JSON-lines helper that injects global mouse/keyboard events on macOS.
// Requests on stdin, one JSON object per line; replies on stdout, one JSON object per line.
// Requires Accessibility (AX) trust for event injection; `check` reports AXIsProcessTrusted.

import AppKit
import Vision
import ApplicationServices
import CoreGraphics
import Foundation
import Security
import Carbon
import IOKit.pwr_mgt

let keycodes: [String: Int64] = [
    "KeyA": 0x00, "KeyS": 0x01, "KeyD": 0x02, "KeyF": 0x03, "KeyH": 0x04, "KeyG": 0x05,
    "KeyZ": 0x06, "KeyX": 0x07, "KeyC": 0x08, "KeyV": 0x09, "KeyB": 0x0B, "KeyQ": 0x0C,
    "KeyW": 0x0D, "KeyE": 0x0E, "KeyR": 0x0F, "KeyY": 0x10, "KeyT": 0x11,
    "Digit1": 0x12, "Digit2": 0x13, "Digit3": 0x14, "Digit4": 0x15, "Digit6": 0x16,
    "Digit5": 0x17, "Digit9": 0x19, "Digit7": 0x1A, "Digit8": 0x1C, "Digit0": 0x1D,
    "KeyO": 0x1F, "KeyU": 0x20, "KeyI": 0x22, "KeyP": 0x23, "KeyL": 0x25, "KeyJ": 0x26,
    "KeyK": 0x28, "KeyN": 0x2D, "KeyM": 0x2E,
    "Minus": 0x1B, "Equal": 0x18, "BracketLeft": 0x21, "BracketRight": 0x1E,
    "Semicolon": 0x29, "Quote": 0x27, "Backslash": 0x2A, "Comma": 0x2B, "Slash": 0x2C,
    "Period": 0x2F, "Backquote": 0x32,
    "Space": 0x31, "Enter": 0x24, "Tab": 0x30, "Escape": 0x35, "Backspace": 0x33,
    "Delete": 0x75, "ArrowUp": 0x7E, "ArrowDown": 0x7D, "ArrowLeft": 0x7B, "ArrowRight": 0x7C,
    "Home": 0x73, "End": 0x77, "PageUp": 0x74, "PageDown": 0x79,
    "F1": 0x7A, "F2": 0x78, "F3": 0x63, "F4": 0x76, "F5": 0x60, "F6": 0x61,
    "F7": 0x62, "F8": 0x64, "F9": 0x65, "F10": 0x6D, "F11": 0x67, "F12": 0x6F,
]

func modifierFlags(_ names: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for name in names {
        switch name {
        case "Shift": flags.insert(.maskShift)
        case "Control": flags.insert(.maskControl)
        case "Alt": flags.insert(.maskAlternate)
        case "Meta": flags.insert(.maskCommand)
        default: break
        }
    }
    return flags
}

func mouseButton(_ name: String?) -> CGMouseButton {
    switch name {
    case "right": return .right
    case "middle": return .center
    default: return .left
    }
}

func postMouse(_ command: [String: Any]) throws {
    guard let op = command["op"] as? String else { throw HelperError("mouse command missing op") }
    let x = CGFloat((command["x"] as? NSNumber)?.doubleValue ?? 0)
    let y = CGFloat((command["y"] as? NSNumber)?.doubleValue ?? 0)
    let point = CGPoint(x: x, y: y)
    let button = mouseButton(command["button"] as? String)

    let type: CGEventType
    let eventButton: CGMouseButton
    // Double-click semantics ride in as click:2/3 from the viewer.
    let clickState: Int64 = (op == "down" || op == "up") ? Int64((command["click"] as? NSNumber)?.intValue ?? 1) : 0
    switch op {
    case "move":
        type = .mouseMoved
        eventButton = .left
    case "drag":
        type = .leftMouseDragged
        eventButton = .left
    case "down":
        switch button {
        case .left: type = .leftMouseDown
        case .right: type = .rightMouseDown
        case .center: type = .otherMouseDown
        @unknown default: type = .leftMouseDown
        }
        eventButton = button
        if button == .left {
            activateAppUnder(x: x, y: y)
        }
    case "up":
        switch button {
        case .left: type = .leftMouseUp
        case .right: type = .rightMouseUp
        case .center: type = .otherMouseUp
        @unknown default: type = .leftMouseUp
        }
        eventButton = button
    default:
        throw HelperError("unsupported mouse op \(op)")
    }
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: eventButton) else {
        throw HelperError("failed to create mouse event")
    }
    if clickState > 0 {
        event.setIntegerValueField(.mouseEventClickState, value: clickState)
    }
    event.post(tap: .cghidEventTap)
}

// Plain discrete wheel events. Verified against macOS 26 apps: AppKit
// (TextEdit) AND SwiftUI (System Settings) scroll with phase-less pixel wheel
// events. Trackpad-style phase framing (Began/Changed/Ended) must NOT be used:
// SwiftUI panes ignore it entirely, so keep these events mouse-wheel shaped.
func postWheel(_ command: [String: Any]) throws {
    let deltaX = (command["deltaX"] as? NSNumber)?.doubleValue ?? 0
    let deltaY = (command["deltaY"] as? NSNumber)?.doubleValue ?? 0
    // DOM wheel deltas are positive when scrolling down/right; CG pixel scroll is inverted.
    let wheelCount: UInt32 = deltaX != 0 ? 2 : 1
    guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: wheelCount, wheel1: Int32(clamping: -Int(deltaY)), wheel2: Int32(clamping: -Int(deltaX)), wheel3: 0) else {
        throw HelperError("failed to create scroll event")
    }
    event.post(tap: .cghidEventTap)
}

func postKey(_ command: [String: Any]) throws {
    let down = (command["action"] as? String) != "up"
    let code = command["code"] as? String ?? ""
    let fallbackKey = command["key"] as? String ?? ""
    let flags = modifierFlags(command["modifiers"] as? [String] ?? [])

    if let keycode = keycodes[code] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(clamping: keycode), keyDown: down) else {
            throw HelperError("failed to create keyboard event")
        }
        event.flags = flags
        event.post(tap: .cghidEventTap)
        return
    }
    // Unknown keycode: fall back to unicode text injection when a single character is available.
    if down, fallbackKey.count == 1 {
        try postText(["text": fallbackKey, "modifiers": command["modifiers"] as? [String] ?? []])
    }
}

// Character → (virtualKey, requiresShift) on the US (ABC) layout. Secure text
// entry (loginwindow password box) drops keyboardSetUnicodeString events, so
// typed text must go out as real keycode events to unlock a locked Mac.
let charKeycodes: [String: (Int64, Bool)] = [
    "a": (0x00, false), "s": (0x01, false), "d": (0x02, false), "f": (0x03, false),
    "h": (0x04, false), "g": (0x05, false), "z": (0x06, false), "x": (0x07, false),
    "c": (0x08, false), "v": (0x09, false), "b": (0x0B, false), "q": (0x0C, false),
    "w": (0x0D, false), "e": (0x0E, false), "r": (0x0F, false), "y": (0x10, false),
    "t": (0x11, false), "o": (0x1F, false), "u": (0x20, false), "i": (0x22, false),
    "p": (0x23, false), "l": (0x25, false), "j": (0x26, false), "k": (0x28, false),
    "n": (0x2D, false), "m": (0x2E, false),
    "1": (0x12, false), "2": (0x13, false), "3": (0x14, false), "4": (0x15, false),
    "5": (0x17, false), "6": (0x16, false), "7": (0x1A, false), "8": (0x1C, false),
    "9": (0x19, false), "0": (0x1D, false),
    "-": (0x1B, false), "=": (0x18, false), "[": (0x21, false), "]": (0x1E, false),
    "\\": (0x2A, false), ";": (0x29, false), "'": (0x27, false), ",": (0x2B, false),
    ".": (0x2F, false), "/": (0x2C, false), "`": (0x32, false), " ": (0x31, false),
    "\n": (0x24, false), "\t": (0x30, false),
    "!": (0x12, true), "@": (0x13, true), "#": (0x14, true), "$": (0x15, true),
    "%": (0x17, true), "^": (0x16, true), "&": (0x1A, true), "*": (0x1C, true),
    "(": (0x19, true), ")": (0x1D, true),
    "_": (0x1B, true), "+": (0x18, true), "{": (0x21, true), "}": (0x1E, true),
    "|": (0x2A, true), ":": (0x29, true), "\"": (0x27, true), "<": (0x2B, true),
    ">": (0x2F, true), "?": (0x2C, true), "~": (0x32, true),
]

// Secure text fields require physical key events for ASCII, including capitals.
func textKeycode(_ ch: Character) -> (Int64, Bool)? {
    if let direct = charKeycodes[String(ch)] { return direct }
    if ch >= "A" && ch <= "Z", let lower = charKeycodes[String(ch).lowercased()] {
        return (lower.0, true)
    }
    return nil
}

func postText(_ command: [String: Any]) throws {
    guard let text = command["text"] as? String, !text.isEmpty else { throw HelperError("text command missing text") }
    let flags = modifierFlags(command["modifiers"] as? [String] ?? [])
    for ch in text {
        let resolved = textKeycode(ch)
        if let (virtualKey, requiresShift) = resolved {
            var eventFlags = flags
            if requiresShift { eventFlags.insert(.maskShift) }
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(clamping: virtualKey), keyDown: down) else {
                    throw HelperError("failed to create keyboard event")
                }
                event.flags = eventFlags
                event.post(tap: .cghidEventTap)
            }
        } else {
            // Non-ASCII (CJK etc.) has no US-layout keycode; unicode-string
            // injection still works in ordinary (non-secure) text fields.
            let utf16 = Array(String(ch).utf16)
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down) else {
                    throw HelperError("failed to create text event")
                }
                event.flags = flags
                event.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
                event.post(tap: .cghidEventTap)
            }
        }
    }
}

// Model-driven GUI typing must be independent of the user's active input
// source. Keep `text` above for physical-key secure-entry compatibility, but
// send this path as literal Unicode so a Chinese IME cannot reinterpret ASCII
// as pinyin composition.
func postUnicodeText(_ command: [String: Any]) throws {
    guard let text = command["text"] as? String, !text.isEmpty else {
        throw HelperError("unicode text command missing text")
    }
    let utf16 = Array(text.utf16)
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
        throw HelperError("failed to create unicode text event")
    }
    down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    down.post(tap: .cghidEventTap)
    up.post(tap: .cghidEventTap)
}

// Roles that accept text entry. Remote viewers use this to decide whether a
// tap should raise the soft keyboard.
let editableRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXComboBox", "AXSearchField",
    "AXPasswordField", "AXSecureText",
]

// Interactive controls a tap should NOT re-raise the keyboard over.
let controlRoles: Set<String> = [
    "AXButton", "AXPopUpButton", "AXMenuButton", "AXCheckBox", "AXRadioButton",
    "AXTabGroup", "AXTab", "AXToolbar", "AXMenuBar", "AXMenuBarItem", "AXMenu",
    "AXMenuItem", "AXSlider", "AXIncrementor", "AXDisclosureTriangle",
    "AXLink", "AXImage", "AXSplitGroup", "AXScrollArea", "AXDockItem",
    "AXApplicationDockItem", "AXToggle", "AXStaticText", "AXHeading", "AXGroup",
]

// Clicking a background app's window via posted CGEvents lands the click but
// does not bring that app/window forward the way a physical click does. After
// a left press, activate the app under the cursor and raise its window so the
// click behaves like a physical one (ToDesk-style focus follows tap).
func activateAppUnder(x: CGFloat, y: CGFloat) {
    guard AXIsProcessTrusted() else { return }
    let systemWide = AXUIElementCreateSystemWide()
    var elementRef: AXUIElement?
    guard AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &elementRef) == .success,
          let element = elementRef else { return }
    var pid: pid_t = 0
    AXUIElementGetPid(element, &pid)
    guard pid != 0, let app = NSRunningApplication(processIdentifier: pid) else { return }
    // Only ordinary window apps need this focus workaround. Dock items and
    // system overlays handle their own activation.
    guard app.activationPolicy == .regular else { return }
    guard !app.isActive else { return }
    app.activate(options: [.activateIgnoringOtherApps])
    var windowRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &windowRef) == .success,
       let window = windowRef {
        AXUIElementPerformAction(window as! AXUIElement, kAXRaiseAction as CFString)
    }
    // Give the window server a beat to reorder before the click lands.
    usleep(80_000)
}

// Hit-tests the element under a click via the system-wide AX tree and reports
// what kind of thing it is, so the viewer can decide whether a tap should
// raise the soft keyboard:
//   editable:true  — text entry → raise
//   kind:"control" — buttons/menus/etc → leave the keyboard alone
//   editable:false — blank/background or unknown → do not raise
func hitTestEditable(x: CGFloat, y: CGFloat) -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["editable": false] }
    let systemWide = AXUIElementCreateSystemWide()
    var elementRef: AXUIElement?
    guard AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &elementRef) == .success,
          let element = elementRef else {
        return ["editable": false]
    }
    var roleRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef) == .success,
          let role = roleRef as? String else {
        return ["editable": false]
    }
    if !editableRoles.contains(role) {
        if controlRoles.contains(role) {
            return ["editable": false, "kind": "control", "role": role]
        }
        return ["editable": false]
    }
    var bounds: [String: Double] = ["x": 0, "y": 0, "w": 0, "h": 0]
    var positionRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &positionRef) == .success,
       let value = positionRef, CFGetTypeID(value) == AXValueGetTypeID() {
        var point: CGPoint = .zero
        AXValueGetValue(value as! AXValue, .cgPoint, &point)
        bounds["x"] = Double(point.x)
        bounds["y"] = Double(point.y)
    }
    var sizeRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
       let value = sizeRef, CFGetTypeID(value) == AXValueGetTypeID() {
        var size: CGSize = .zero
        AXValueGetValue(value as! AXValue, .cgSize, &size)
        bounds["w"] = Double(size.width)
        bounds["h"] = Double(size.height)
    }
    return ["editable": true, "role": role, "bounds": bounds]
}

let axNodeLimit = 500
let axDepthLimit = 20
let axTextLimit = 40_000
let axSnapshotTimeout: TimeInterval = 1.5
var axRevisionSequence = 0
var currentAXRevision = ""
var currentAXRegistry: [String: AXUIElement] = [:]

struct AXCommandError: Error, CustomStringConvertible {
    let code: String
    let description: String
    init(_ code: String, _ description: String) {
        self.code = code
        self.description = description
    }
}

func axAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func axString(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = axAttribute(element, name) else { return nil }
    if let string = value as? String { return string }
    if let number = value as? NSNumber { return number.stringValue }
    return nil
}

func axBool(_ element: AXUIElement, _ name: String) -> Bool? {
    guard let value = axAttribute(element, name) else { return nil }
    return (value as? NSNumber)?.boolValue
}

func axBounds(_ element: AXUIElement) -> [String: Double]? {
    var point = CGPoint.zero
    var size = CGSize.zero
    guard let position = axAttribute(element, kAXPositionAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(),
          AXValueGetValue(position as! AXValue, .cgPoint, &point),
          let sizeValue = axAttribute(element, kAXSizeAttribute),
          CFGetTypeID(sizeValue) == AXValueGetTypeID(),
          AXValueGetValue(sizeValue as! AXValue, .cgSize, &size) else { return nil }
    return ["x": Double(point.x), "y": Double(point.y), "width": Double(size.width), "height": Double(size.height)]
}

func axActionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success,
          let values = names as? [String] else { return [] }
    return values
}

func boundedAXText(_ value: String?, remaining: inout Int) -> String? {
    guard remaining > 0, let value, !value.isEmpty else { return nil }
    let bounded = String(value.prefix(remaining))
    remaining -= bounded.count
    return bounded
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    guard let value = axAttribute(element, kAXChildrenAttribute),
          let children = value as? [AXUIElement] else { return [] }
    return children
}

// Unlike NSWorkspace's cached foreground application, WindowServer ordering
// stays current while this helper waits for commands on stdin.
func frontmostWindowInfo() -> [String: Any]? {
    guard let windows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements],
        kCGNullWindowID
    ) as? [[String: Any]] else { return nil }
    for window in windows {
        let layer = (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
        let alpha = (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 0
        let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value ?? 0
        if layer == 0, alpha > 0, pid > 0 { return window }
    }
    return nil
}

func frontmostWindowBounds() -> [String: Double]? {
    guard let window = frontmostWindowInfo(),
          let dictionary = window[kCGWindowBounds as String] as? [String: Any],
          let bounds = CGRect(dictionaryRepresentation: dictionary as CFDictionary),
          !bounds.isEmpty else { return nil }
    return ["x": Double(bounds.minX), "y": Double(bounds.minY),
            "width": Double(bounds.width), "height": Double(bounds.height)]
}

func selectedAXRoot() throws -> (NSRunningApplication, AXUIElement, AXUIElement?) {
    guard let owner = frontmostWindowInfo()?[kCGWindowOwnerPID as String] as? NSNumber else {
        throw AXCommandError("action_not_supported", "no frontmost application window")
    }
    let pid = pid_t(owner.int32Value)
    guard pid != 0, let application = NSRunningApplication(processIdentifier: pid) else {
        throw AXCommandError("action_not_supported", "frontmost application process is unavailable")
    }
    let appElement = AXUIElementCreateApplication(pid)
    let focusedWindow = axAttribute(appElement, kAXFocusedWindowAttribute) as! AXUIElement?
    let focusedElement = axAttribute(appElement, kAXFocusedUIElementAttribute) as! AXUIElement?
    let overlayRoles: Set<String> = ["AXSheet", "AXDialog", "AXMenu", "AXPopover"]
    let focusedRole = focusedElement.flatMap { axString($0, kAXRoleAttribute) }
    let root = focusedRole.map(overlayRoles.contains) == true
        ? focusedElement!
        : (focusedWindow ?? appElement)
    return (application, root, focusedWindow)
}

func accessibilitySnapshot() -> [String: Any] {
    axRevisionSequence += 1
    currentAXRevision = "ax_\(axRevisionSequence)"
    currentAXRegistry.removeAll(keepingCapacity: true)
    guard AXIsProcessTrusted() else {
        return ["ok": true, "status": "denied", "message": "macOS Accessibility permission is required"]
    }

    let startedAt = Date()
    do {
        let (application, root, focusedWindow) = try selectedAXRoot()
        var queue: [(element: AXUIElement, parentId: String?, depth: Int)] = [(root, nil, 0)]
        var visited = Set<CFHashCode>()
        var nodes: [[String: Any]] = []
        var remainingText = axTextLimit
        var partial = false

        while !queue.isEmpty {
            if Date().timeIntervalSince(startedAt) > axSnapshotTimeout {
                partial = true
                break
            }
            if nodes.count >= axNodeLimit {
                partial = true
                break
            }
            let entry = queue.removeFirst()
            let identity = CFHash(entry.element)
            if visited.contains(identity) { continue }
            visited.insert(identity)
            let id = "\(currentAXRevision):\(nodes.count + 1)"
            currentAXRegistry[id] = entry.element

            let role = axString(entry.element, kAXRoleAttribute) ?? "AXUnknown"
            let subrole = axString(entry.element, kAXSubroleAttribute)
            let secure = role.localizedCaseInsensitiveContains("secure")
                || (subrole?.localizedCaseInsensitiveContains("secure") ?? false)
            var node: [String: Any] = [
                "id": id,
                "role": role,
                "actions": axActionNames(entry.element),
            ]
            if let parentId = entry.parentId { node["parentId"] = parentId }
            if let value = boundedAXText(subrole, remaining: &remainingText) { node["subrole"] = value }
            if let value = boundedAXText(axString(entry.element, kAXTitleAttribute), remaining: &remainingText) { node["name"] = value }
            if !secure, let value = boundedAXText(axString(entry.element, kAXValueAttribute), remaining: &remainingText) { node["value"] = value }
            if let value = boundedAXText(axString(entry.element, kAXDescriptionAttribute), remaining: &remainingText) { node["description"] = value }
            if let value = boundedAXText(axString(entry.element, kAXIdentifierAttribute), remaining: &remainingText) { node["identifier"] = value }
            if let value = axBool(entry.element, kAXEnabledAttribute) { node["enabled"] = value }
            if let value = axBool(entry.element, kAXFocusedAttribute) { node["focused"] = value }
            if let value = axBool(entry.element, kAXSelectedAttribute) { node["selected"] = value }
            if let value = axBounds(entry.element) { node["bounds"] = value }
            nodes.append(node)

            let children = axChildren(entry.element)
            if entry.depth >= axDepthLimit {
                if !children.isEmpty { partial = true }
                continue
            }
            for child in children {
                queue.append((child, id, entry.depth + 1))
            }
            if remainingText <= 0 { partial = true }
        }

        var observation: [String: Any] = [
            "source": "accessibility",
            "revision": currentAXRevision,
            "coverage": partial ? "partial" : "complete",
            "app": [
                "name": application.localizedName ?? "",
                "bundleId": application.bundleIdentifier ?? "",
                "pid": Int(application.processIdentifier),
            ],
            "nodes": nodes,
            "truncated": partial,
            "elapsedMs": Int(Date().timeIntervalSince(startedAt) * 1000),
        ]
        if let focusedWindow {
            var window: [String: Any] = [:]
            if let title = axString(focusedWindow, kAXTitleAttribute) { window["title"] = title }
            if let bounds = axBounds(focusedWindow) { window["bounds"] = bounds }
            if !window.isEmpty { observation["window"] = window }
        }
        return ["ok": true, "status": "ok", "observation": observation]
    } catch let error as AXCommandError {
        return ["ok": true, "status": "unavailable", "message": error.description]
    } catch {
        return ["ok": true, "status": "unavailable", "message": String(describing: error)]
    }
}

func performAccessibilityAction(_ command: [String: Any]) throws {
    guard AXIsProcessTrusted() else {
        throw AXCommandError("accessibility_denied", "macOS Accessibility permission is required")
    }
    guard let revision = command["revision"] as? String,
          revision == currentAXRevision else {
        throw AXCommandError("stale_observation", "Accessibility observation is stale; observe again")
    }
    guard let nodeId = command["nodeId"] as? String,
          let element = currentAXRegistry[nodeId] else {
        throw AXCommandError("node_not_found", "Accessibility node no longer exists; observe again")
    }
    let action = command["action"] as? String ?? ""
    switch action {
    case "press":
        guard axActionNames(element).contains(kAXPressAction) else {
            throw AXCommandError("action_not_supported", "Accessibility node does not support press")
        }
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        guard result == .success else {
            throw AXCommandError("action_not_supported", "AXPress failed with code \(result.rawValue)")
        }
    case "focus":
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        if let app = NSRunningApplication(processIdentifier: pid) {
            app.activate(options: [.activateIgnoringOtherApps])
        }
        let result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard result == .success else {
            throw AXCommandError("action_not_supported", "AX focus failed with code \(result.rawValue)")
        }
    default:
        throw AXCommandError("action_not_supported", "unsupported Accessibility action \(action)")
    }
}

func setAccessibilityText(_ command: [String: Any]) throws {
    guard AXIsProcessTrusted() else {
        throw AXCommandError("accessibility_denied", "macOS Accessibility permission is required")
    }
    guard let revision = command["revision"] as? String,
          revision == currentAXRevision else {
        throw AXCommandError("stale_observation", "Accessibility observation is stale; observe again")
    }
    guard let nodeId = command["nodeId"] as? String,
          let element = currentAXRegistry[nodeId] else {
        throw AXCommandError("node_not_found", "Accessibility node no longer exists; observe again")
    }
    guard let text = command["text"] as? String else {
        throw AXCommandError("invalid_request", "Accessibility text action is missing text")
    }
    let replace = (command["replace"] as? Bool) == true
    let attribute = replace ? kAXValueAttribute : kAXSelectedTextAttribute
    var settable = DarwinBoolean(false)
    let settableResult = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    guard settableResult == .success, settable.boolValue else {
        throw AXCommandError("action_not_supported", "Accessibility node does not support exact text input")
    }
    let result = AXUIElementSetAttributeValue(element, attribute as CFString, text as CFString)
    guard result == .success else {
        throw AXCommandError("action_not_supported", "AX text input failed with code \(result.rawValue)")
    }
}

struct HelperError: Error, CustomStringConvertible {
    let description: String
    let code: String
    init(_ description: String, code: String = "unlock_failed") { self.description = description; self.code = code }
}

// Trackpad system gestures. macOS 26's WindowManager ignores synthetic CGEvent
// hotkeys (Ctrl+ArrowUp never reaches Mission Control), so system-level gestures
// are executed through LaunchServices and SkyLight directly from this already
// trusted helper instead of posting keyboard events.
private typealias SpaceMainConnFn = @convention(c) () -> Int32
private typealias SpaceCopyDisplaysFn = @convention(c) (Int32) -> CFArray?
private typealias SpaceSetCurrentFn = @convention(c) (Int32, CFString, UInt64) -> Int32
private typealias SpaceWindowListFn = @convention(c) (Int32, UInt32, CFArray, UInt32, UnsafeMutablePointer<UInt64>?, UnsafeMutablePointer<UInt64>?) -> CFArray?
private typealias SpaceAXWindowFn = @convention(c) (AXUIElement, UnsafeMutablePointer<UInt32>) -> AXError

private func displayUUID(atX x: CGFloat, y: CGFloat) -> String? {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    guard count > 0 else { return nil }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetOnlineDisplayList(count, &ids, &count)
    let point = CGPoint(x: x, y: y)
    for id in ids where CGDisplayBounds(id).contains(point) {
        if let uuid = CGDisplayCreateUUIDFromDisplayID(id)?.takeRetainedValue() {
            return CFUUIDCreateString(nil, uuid) as String
        }
    }
    // A disconnected capture display must never redirect a swipe to the primary display.
    return nil
}

func adjacentSpace(_ spaces: [UInt64], current: UInt64, next: Bool) -> UInt64? {
    guard let index = spaces.firstIndex(of: current) else { return nil }
    let target = index + (next ? 1 : -1)
    return spaces.indices.contains(target) ? spaces[target] : nil
}

// CGSManagedDisplaySetCurrentSpace changes the space id but leaves the previous
// app in front, so the target space's window never comes forward. Raise the
// frontmost real window on the destination space and make its app frontmost.
private func revealSpaceOwner(cid: Int32, sky: UnsafeMutableRawPointer, space: UInt64) -> String? {
    guard let copySym = dlsym(sky, "SLSCopyWindowsWithOptionsAndTags"),
          let axHandle = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_NOW),
          let axSym = dlsym(axHandle, "_AXUIElementGetWindow") else { return nil }
    let copyWindows = unsafeBitCast(copySym, to: SpaceWindowListFn.self)
    let windowID = unsafeBitCast(axSym, to: SpaceAXWindowFn.self)
    var setTags: UInt64 = 0
    var clearTags: UInt64 = 0
    let listed = copyWindows(cid, 0, [NSNumber(value: space)] as CFArray, 0x7, &setTags, &clearTags) as? [NSNumber] ?? []
    let onSpace = Set(listed.map { $0.uint32Value })
    guard !onSpace.isEmpty else { return nil }
    let ordered = (CGWindowListCopyWindowInfo(.optionAll, kCGNullWindowID) as? [[String: Any]]) ?? []
    func metric(_ value: Any?) -> Double? {
        if let number = value as? NSNumber { return number.doubleValue }
        if let number = value as? Double { return number }
        if let number = value as? Int { return Double(number) }
        return nil
    }
    var chosenPID: pid_t?
    var chosenWindow: UInt32 = 0
    for item in ordered {
        guard let wid = metric(item["kCGWindowNumber"]).map({ UInt32($0) }), onSpace.contains(wid),
              metric(item["kCGWindowLayer"]) == 0,
              let pid = metric(item["kCGWindowOwnerPID"]).map({ pid_t($0) }), pid != getpid(),
              let bounds = item["kCGWindowBounds"] as? [String: Any] else { continue }
        guard (metric(bounds["Width"]) ?? 0) >= 200, (metric(bounds["Height"]) ?? 0) >= 80,
              let app = NSRunningApplication(processIdentifier: pid),
              app.activationPolicy == .regular,
              app.bundleIdentifier != "com.agentroam.remote-desktop" else { continue }
        chosenPID = pid
        chosenWindow = wid
        break
    }
    guard let pid = chosenPID, let app = NSRunningApplication(processIdentifier: pid) else { return nil }
    let axApp = AXUIElementCreateApplication(pid)
    var windowsRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef) == .success,
       let windows = windowsRef as? [AXUIElement] {
        for window in windows {
            var id: UInt32 = 0
            guard windowID(window, &id) == .success, id == chosenWindow else { continue }
            AXUIElementPerformAction(window, kAXRaiseAction as CFString)
            break
        }
    }
    AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    app.activate(options: [.activateIgnoringOtherApps])
    return app.localizedName ?? app.bundleIdentifier
}

func switchManagedSpace(next: Bool, x: CGFloat, y: CGFloat) throws -> [String: Any] {
    guard let handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/Versions/A/SkyLight", RTLD_NOW),
          let mainConnSym = dlsym(handle, "SLSMainConnectionID"),
          let copySym = dlsym(handle, "CGSCopyManagedDisplaySpaces"),
          let setSym = dlsym(handle, "CGSManagedDisplaySetCurrentSpace") else {
        throw HelperError("space-api-unavailable", code: "space_api_unavailable")
    }
    guard let uuid = displayUUID(atX: x, y: y) else { throw HelperError("no-display", code: "no_display") }
    let cid = unsafeBitCast(mainConnSym, to: SpaceMainConnFn.self)()
    let copyDisplays = unsafeBitCast(copySym, to: SpaceCopyDisplaysFn.self)
    let setSpace = unsafeBitCast(setSym, to: SpaceSetCurrentFn.self)
    let displays = (copyDisplays(cid) as? [[String: Any]]) ?? []
    for item in displays {
        guard let displayUUID = (item["Display Identifier"] ?? item["DisplayUUID"]) as? String, displayUUID == uuid,
              let rawSpaces = item["Spaces"] as? [[String: Any]] else { continue }
        let spaces = rawSpaces.compactMap { ($0["id64"] as? NSNumber)?.uint64Value }
        guard let current = ((item["Current Space"] as? [String: Any])?["id64"] as? NSNumber)?.uint64Value,
              spaces.contains(current) else { throw HelperError("无法确认当前桌面", code: "unknown_space") }
        guard let target = adjacentSpace(spaces, current: current, next: next) else {
            return ["ok": true, "space": current, "previous": current]
        }
        let rc = setSpace(cid, displayUUID as CFString, target)
        guard rc == 0 else { throw HelperError("切换桌面失败", code: "space_switch_failed") }
        let app = revealSpaceOwner(cid: cid, sky: handle, space: target)
        return ["ok": true, "space": target, "previous": current, "app": app ?? ""]
    }
    throw HelperError("display-not-managed", code: "display_not_managed")
}

func switchRunningApp(next: Bool) throws -> [String: Any] {
    let running = NSWorkspace.shared.runningApplications
        .filter { $0.activationPolicy == .regular && !$0.isHidden && $0.bundleIdentifier != "com.apple.loginwindow" }
        .sorted { $0.processIdentifier < $1.processIdentifier }
    guard !running.isEmpty else { throw HelperError("没有可切换的应用", code: "no_apps") }
    let front = NSWorkspace.shared.frontmostApplication
    let target: NSRunningApplication
    if let front, let idx = running.firstIndex(where: { $0.processIdentifier == front.processIdentifier }) {
        target = running[next ? (idx + 1) % running.count : (idx - 1 + running.count) % running.count]
    } else {
        target = running[0]
    }
    target.activate(options: [.activateIgnoringOtherApps])
    return ["ok": true, "app": target.localizedName ?? target.bundleIdentifier ?? ""]
}

func unlockKeychainUnlocked() -> Bool {
    var keychain: SecKeychain? = nil
    let path = (NSHomeDirectory() as NSString).appendingPathComponent("Library/Keychains/login.keychain-db")
    guard SecKeychainOpen(path, &keychain) == errSecSuccess, let ref = keychain else { return false }
    var status: SecKeychainStatus = 0
    guard SecKeychainGetStatus(ref, &status) == errSecSuccess else { return false }
    return (status & kSecUnlockStateStatus) != 0
}

let permissionQueue = DispatchQueue(label: "desktop-input.permissions")


// Credentials stay in the native remote component. Responses never include a password.
let unlockService = "com.agentroam.desktop-unlock"
let unlockPreferences = UserDefaults(suiteName: "com.agentroam.desktop-unlock")!
let unlockEnabledKey = "enabled"
func unlockLocked() -> Bool? {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
    return (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false
}
func unlockQuery() -> [String: Any] {
    [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: unlockService,
     kSecAttrAccount as String: String(getuid())]
}
func unlockConfigured() -> Bool {
    var query = unlockQuery()
    query[kSecReturnAttributes as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    var allowed = DarwinBoolean(true)
    _ = SecKeychainGetUserInteractionAllowed(&allowed)
    SecKeychainSetUserInteractionAllowed(false)
    defer { SecKeychainSetUserInteractionAllowed(allowed.boolValue) }
    return SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess
}
func unlockAttribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}
func unlockIsSecure(_ element: AXUIElement) -> Bool {
    let role = unlockAttribute(element, kAXRoleAttribute) as? String ?? ""
    let subrole = unlockAttribute(element, kAXSubroleAttribute) as? String ?? ""
    return role == "AXSecureText" || role == "AXPasswordField" || subrole == "AXSecureTextField"
}
func unlockFocusedField(pid: pid_t) -> AXUIElement? {
    guard let value = unlockAttribute(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute),
          CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    let field = unsafeBitCast(value, to: AXUIElement.self)
    var owner: pid_t = 0
    guard AXUIElementGetPid(field, &owner) == .success, owner == pid, unlockIsSecure(field) else { return nil }
    return field
}
func unlockSameField(_ field: AXUIElement, pid: pid_t) -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          (session["kCGSSessionUserIDKey"] as? NSNumber)?.uint32Value == getuid(),
          (session["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue == true,
          let focused = unlockFocusedField(pid: pid) else { return false }
    return CFEqual(focused, field)
}
func unlockFindField(pid: pid_t) -> AXUIElement? {
    let root = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(root, 0.2)
    var queue = [root]
    var count = 0
    let deadline = Date().addingTimeInterval(2)
    while !queue.isEmpty && count < 300 && Date() < deadline {
        let element = queue.removeFirst(); count += 1
        if unlockIsSecure(element) { return element }
        if let children = unlockAttribute(element, kAXChildrenAttribute) as? [AXUIElement] { queue.append(contentsOf: children.prefix(100)) }
    }
    return nil
}
func handleUnlock(_ command: [String: Any]) throws -> [String: Any] {
    let op = command["op"] as? String ?? ""
    if unlockLocked() == false { unlockPreferences.set(false, forKey: "submitted") }
    if op == "unlock_status" {
        let configured = unlockConfigured()
        return ["configured": configured, "enabled": unlockPreferences.object(forKey: unlockEnabledKey) as? Bool ?? configured]
    }
    if op == "unlock_set_enabled" {
        guard let enabled = command["enabled"] as? Bool else { throw HelperError("需要自动解锁开关状态") }
        unlockPreferences.set(enabled, forKey: unlockEnabledKey)
        return ["enabled": enabled]
    }
    if op == "unlock_remove" {
        let status = SecItemDelete(unlockQuery() as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw HelperError("无法删除钥匙串密码") }
        if unlockPreferences.object(forKey: unlockEnabledKey) != nil {
            unlockPreferences.set(false, forKey: unlockEnabledKey)
        }
        unlockPreferences.set(false, forKey: "submitted")
        return ["configured": false]
    }
    if op == "unlock_save" {
        guard unlockPreferences.object(forKey: unlockEnabledKey) as? Bool != false else { throw HelperError("请先开启 Mac 自动解锁", code: "unlock_disabled") }
        guard let password = command["password"] as? String, (1...128).contains(password.utf8.count),
              password.unicodeScalars.allSatisfy({ (32...126).contains($0.value) }),
              password.allSatisfy({ textKeycode($0) != nil }) else { throw HelperError("密码包含不支持的字符", code: "invalid_password_format") }
        let data = Data(password.utf8)
        let query = unlockQuery()
        var trusted: SecTrustedApplication?
        let executable = URL(fileURLWithPath: CommandLine.arguments[0]).resolvingSymlinksInPath().path
        guard SecTrustedApplicationCreateFromPath(executable, &trusted) == errSecSuccess, let trusted else { throw HelperError("无法登记原生组件", code: "keychain_save_failed") }
        var access: SecAccess?
        guard SecAccessCreate("AgentRoam Mac 自动解锁" as CFString, [trusted] as CFArray, &access) == errSecSuccess, let access else { throw HelperError("无法设置钥匙串访问权限", code: "keychain_save_failed") }
        // Refresh ACL on updates too: an existing item may still trust a previous ad-hoc helper cdhash.
        var status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data, kSecAttrAccess as String: access] as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            let deleted = SecItemDelete(query as CFDictionary)
            if deleted == errSecSuccess || deleted == errSecItemNotFound {
                var item = query
                item[kSecValueData as String] = data
                item[kSecAttrAccess as String] = access
                status = SecItemAdd(item as CFDictionary, nil)
            }
        }
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            item[kSecAttrAccess as String] = access
            status = SecItemAdd(item as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw HelperError("钥匙串拒绝保存密码（状态码 \(status)）", code: "keychain_save_failed") }
        // Self-check read while unlocked so any one-time keychain prompt can be approved now.
        var verifyQuery = query
        verifyQuery[kSecReturnData as String] = true
        var verified: CFTypeRef?
        let verifyStatus = SecItemCopyMatching(verifyQuery as CFDictionary, &verified)
        guard verifyStatus == errSecSuccess, let verifiedData = verified as? Data, String(data: verifiedData, encoding: .utf8) != nil else {
            throw HelperError("密码已保存，但解锁组件自检读取未获授权（状态码 \(verifyStatus)），请确认钥匙串访问授权", code: "keychain_verify_read_failed")
        }
        unlockPreferences.set(false, forKey: "submitted")
        return ["configured": true, "verified": true]
    }
    guard op == "unlock_saved" else { throw HelperError("不支持的自动解锁操作") }
    if unlockLocked() == false { return ["unlocked": true] }
    guard unlockPreferences.object(forKey: unlockEnabledKey) as? Bool != false else { throw HelperError("Mac 自动解锁已关闭", code: "unlock_disabled") }
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          (session["kCGSSessionUserIDKey"] as? NSNumber)?.uint32Value == getuid(),
          (session["kCGSSessionOnConsoleKey"] as? NSNumber)?.boolValue == true else { throw HelperError("当前会话不属于已配置的用户", code: "session_mismatch") }
    guard unlockLocked() == true, unlockConfigured() else { throw HelperError("未配置 Mac 自动解锁", code: "not_configured") }
    guard !unlockPreferences.bool(forKey: "submitted") else { throw HelperError("本次锁屏已尝试解锁，请手动检查密码", code: "unlock_already_attempted") }
    guard AXIsProcessTrusted() else { throw HelperError("请授予辅助功能权限", code: "accessibility_missing") }
    var activity = IOPMAssertionID(0)
    _ = IOPMAssertionDeclareUserActivity("AgentRoam automatic desktop unlock" as CFString, kIOPMUserActiveLocal, &activity)
    defer { if activity != 0 { IOPMAssertionRelease(activity) } }
    for down in [true, false] {
        guard let wake = CGEvent(keyboardEventSource: nil, virtualKey: 0x38, keyDown: down) else { throw HelperError("无法唤醒锁屏界面") }
        wake.post(tap: .cghidEventTap)
    }
    Thread.sleep(forTimeInterval: 0.2)
    // Real keycodes must use the US/ABC layout. Never reinterpret a password via an IME.
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
          let rawID = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { throw HelperError("无法确认键盘布局", code: "keyboard_layout_unknown") }
    let sourceID = Unmanaged<CFString>.fromOpaque(rawID).takeUnretainedValue() as String
    guard ["com.apple.keylayout.ABC", "com.apple.keylayout.US"].contains(sourceID) else { throw HelperError("请将锁屏输入法设为 ABC 或美式英文", code: "keyboard_layout_not_abc") }
    guard let login = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.loginwindow" }) else { throw HelperError("无法确认系统锁屏会话", code: "loginwindow_missing") }
    let pid = login.processIdentifier
    guard let field = unlockFocusedField(pid: pid) ?? unlockFindField(pid: pid) else { throw HelperError("无法定位系统密码框", code: "password_field_missing") }
    _ = AXUIElementSetAttributeValue(field, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    guard unlockSameField(field, pid: pid), unlockLocked() == true else { throw HelperError("系统密码框未获得焦点", code: "password_field_unfocused") }
    guard unlockKeychainUnlocked() else { throw HelperError("登录钥匙串处于锁定状态，无法读取已保存密码（解锁屏幕不一定会同步解锁钥匙串）", code: "keychain_locked") }
    var allowed = DarwinBoolean(true)
    _ = SecKeychainGetUserInteractionAllowed(&allowed)
    SecKeychainSetUserInteractionAllowed(false)
    defer { SecKeychainSetUserInteractionAllowed(allowed.boolValue) }
    var query = unlockQuery(); query[kSecReturnData as String] = true
    var item: CFTypeRef?
    let readStatus = SecItemCopyMatching(query as CFDictionary, &item)
    guard readStatus == errSecSuccess,
          let data = item as? Data, let password = String(data: data, encoding: .utf8),
          password.allSatisfy({ textKeycode($0) != nil }) else {
        throw HelperError("读取已保存密码失败（钥匙串授权或密码字符不匹配，状态码 \(readStatus)）", code: "keychain_read_denied")
    }
    // Persist before any credential keystroke. A timeout or restart cannot replay this attempt.
    unlockPreferences.set(true, forKey: "submitted"); unlockPreferences.synchronize()
    try postKey(["code": "KeyA", "modifiers": ["Meta"], "action": "down"])
    try postKey(["code": "KeyA", "modifiers": ["Meta"], "action": "up"])
    try postKey(["code": "Backspace", "action": "down"])
    try postKey(["code": "Backspace", "action": "up"])
    for character in password {
        guard unlockLocked() == true, unlockSameField(field, pid: pid) else { throw HelperError("锁屏状态或焦点已变化，停止输入") }
        try postText(["text": String(character)])
    }
    guard unlockLocked() == true, unlockSameField(field, pid: pid) else { throw HelperError("系统密码框已变化") }
    try postKey(["code": "Enter", "action": "down"])
    try postKey(["code": "Enter", "action": "up"])
    let deadline = Date().addingTimeInterval(8)
    while Date() < deadline {
        if unlockLocked() == false { unlockPreferences.set(false, forKey: "submitted"); return ["unlocked": true] }
        Thread.sleep(forTimeInterval: 0.1)
    }
    throw HelperError("未确认解锁成功，未自动重试", code: "unlock_unconfirmed")
}

// OCR runs off the input queue on the exact frame already authorized for capture.
let recognitionQueue = DispatchQueue(label: "agentroam.desktop.ocr", qos: .userInitiated)
var recognitionInProgress = false  // Only accessed on the main queue.

func recognizeScreenText(_ jpeg: Data) throws -> [[String: Any]] {
    guard let source = CGImageSourceCreateWithData(jpeg as CFData, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else { return [] }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["zh-Hans", "en-US"]
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    var lines: [[String: Any]] = []
    var remaining = 12000
    for item in request.results ?? [] {
        if remaining <= 0 || lines.count >= 200 { break }
        guard let candidate = item.topCandidates(1).first else { continue }
        let text = String(candidate.string.prefix(min(remaining, 512)))
        remaining -= text.count
        let rect = VNImageRectForNormalizedRect(item.boundingBox, image.width, image.height)
        lines.append(["text": text, "bounds": [
            "x": Int(rect.minX), "y": Int(CGFloat(image.height) - rect.maxY),
            "width": Int(rect.width.rounded()), "height": Int(rect.height.rounded())
        ]])
    }
    return lines
}

func handle(_ line: String) -> String? {
    guard let data = line.data(using: .utf8) else { return replyError(nil, "invalid utf8") }
    guard let command = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return replyError(nil, "invalid json")
    }
    let id = (command["id"] as? NSNumber)?.intValue
    let op = command["op"] as? String ?? ""
    do {
        switch op {
        case "unlock_status", "unlock_set_enabled", "unlock_save", "unlock_remove", "unlock_saved":
            var payload = try handleUnlock(command); payload["ok"] = true
            return reply(id, payload)
        case "check":
            let trusted = AXIsProcessTrusted()
            return reply(id, ["ok": true, "trusted": trusted, "locked": unlockLocked() as Any? ?? NSNull()])
        case "request_permission":
            // Acknowledge scheduling without waiting for the macOS dialog.
            switch command["permission"] as? String {
            case "screen":
                permissionQueue.async { _ = CGRequestScreenCaptureAccess() }
            case "accessibility":
                permissionQueue.async {
                    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                    _ = AXIsProcessTrustedWithOptions(options)
                }
            default:
                return replyError(id, "unsupported permission")
            }
            return reply(id, ["ok": true])
        case "recognize_text":
            // The caller can time out during Vision's first load. Don't queue stale frames.
            guard !recognitionInProgress else { return reply(id, ["ok": true, "lines": []]) }
            guard let encoded = command["jpeg"] as? String, encoded.utf8.count <= 5600000,
                  let jpeg = Data(base64Encoded: encoded) else { return replyError(id, "Invalid OCR frame") }
            recognitionInProgress = true
            recognitionQueue.async {
                let lines = (try? recognizeScreenText(jpeg)) ?? []
                let result = reply(id, ["ok": true, "lines": lines])
                DispatchQueue.main.async {
                    recognitionInProgress = false
                    FileHandle.standardOutput.write(Data((result + "\n").utf8))
                }
            }
            return nil
        case "ax_snapshot":
            return reply(id, accessibilitySnapshot())
        case "frontmost_window_bounds":
            var payload: [String: Any] = ["ok": true]
            if let bounds = frontmostWindowBounds() { payload["bounds"] = bounds }
            return reply(id, payload)
        case "ax_action":
            try performAccessibilityAction(command)
            return reply(id, ["ok": true])
        case "ax_text":
            try setAccessibilityText(command)
            return reply(id, ["ok": true])
        case "hit-test":
            guard let x = command["x"] as? NSNumber, let y = command["y"] as? NSNumber else {
                return replyError(id, "hit-test requires coordinates")
            }
            var payload = hitTestEditable(x: CGFloat(x.doubleValue), y: CGFloat(y.doubleValue))
            payload["ok"] = true
            return reply(id, payload)
        case "move", "down", "up", "drag":
            try postMouse(command)
            // The click release also reports what the user tapped on so the
            // remote viewer can raise/lower the soft keyboard accordingly.
            if op == "up", let xNumber = command["x"] as? NSNumber, let yNumber = command["y"] as? NSNumber {
                var payload = hitTestEditable(x: CGFloat(xNumber.doubleValue), y: CGFloat(yNumber.doubleValue))
                payload["ok"] = true
                return reply(id, payload)
            }
            return reply(id, ["ok": true])
        case "wheel":
            try postWheel(command)
            return reply(id, ["ok": true])
        case "mission-control":
            guard NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Applications/Mission Control.app")) else {
                throw HelperError("无法打开调度中心", code: "mission_control_failed")
            }
            return reply(id, ["ok": true])
        case "switch-space":
            let next = command["next"] as? Bool ?? true
            let x = CGFloat((command["x"] as? NSNumber)?.doubleValue ?? .infinity)
            let y = CGFloat((command["y"] as? NSNumber)?.doubleValue ?? .infinity)
            return reply(id, try switchManagedSpace(next: next, x: x, y: y))
        case "switch-app":
            return reply(id, try switchRunningApp(next: command["next"] as? Bool ?? true))
        case "key":
            try postKey(command)
            return reply(id, ["ok": true])
        case "text":
            try postText(command)
            return reply(id, ["ok": true])
        case "unicode_text":
            try postUnicodeText(command)
            return reply(id, ["ok": true])
        default:
            return replyError(id, "unsupported op \(op)")
        }
    } catch let error as AXCommandError {
        return replyError(id, error.description, code: error.code)
    } catch {
        return replyError(id, String(describing: error))
    }
}

func reply(_ id: Int?, _ payload: [String: Any]) -> String {
    var payload = payload
    if let id { payload["id"] = id }
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return "{\"ok\":false,\"error\":\"encode failed\"}" }
    return String(data: data, encoding: .utf8) ?? "{\"ok\":false,\"error\":\"encode failed\"}"
}

func replyError(_ id: Int?, _ message: String) -> String {
    replyError(id, message, code: nil)
}

func replyError(_ id: Int?, _ message: String, code: String?) -> String {
    var payload: [String: Any] = ["id": id as Any, "ok": false, "error": message]
    if let code { payload["code"] = code }
    guard let data = try? JSONSerialization.data(withJSONObject: payload) else { return "{\"ok\":false,\"error\":\"\(message)\"}" }
    return String(data: data, encoding: .utf8) ?? "{\"ok\":false,\"error\":\"\(message)\"}"
}

// Dispatch-driven stdin loop so the process exits cleanly on EOF (a blocking
// readLine() loop would linger after the gateway closes the pipe).
let stdinSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
var inputBuffer = Data()

func processInputData() {
    while let newline = inputBuffer.firstIndex(of: UInt8(ascii: "\n")) {
        let line = Data(inputBuffer[inputBuffer.startIndex..<newline])
        inputBuffer.removeSubrange(inputBuffer.startIndex...newline)
        guard let text = String(data: line, encoding: .utf8)?.trimmingCharacters(in: .whitespaces),
              !text.isEmpty,
              let response = handle(text) else { continue }
        FileHandle.standardOutput.write(Data((response + "\n").utf8))
    }
}

stdinSource.setEventHandler { [weak stdinSource] in
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty {
        stdinSource?.cancel()
        return
    }
    inputBuffer.append(chunk)
    // Don't scan the entire accumulated JPEG for each partial pipe read.
    if chunk.contains(UInt8(ascii: "\n")) { processInputData() }
}
stdinSource.setCancelHandler {
    // dispatchMain() never returns; exit explicitly once stdin closes.
    exit(0)
}
stdinSource.resume()
dispatchMain()
