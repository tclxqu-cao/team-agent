// This suffix is built with the existing input helper's functions, not its stdin loop.
import ScreenCaptureKit
import Darwin
import CoreImage
import CoreMedia
import IOKit.pwr_mgt
import VideoToolbox

// Keep an unsolicited stop until the next request observes it. A user stop is
// terminal for this helper process, including display/quality/audio restarts.
struct RemoteCaptureFailure {
    let error: NSError
    var userStopped: Bool { error.domain == SCStreamErrorDomain && error.code == -3817 }
    var payload: [String: Any] {
        ["ok": false, "error": error.localizedDescription, "errorCode": error.code, "errorDomain": error.domain]
    }
}

struct RemoteCaptureFailureState {
    private var failure: RemoteCaptureFailure?
    mutating func record(_ error: Error, hasWaitingRequests: Bool) -> RemoteCaptureFailure {
        if let failure, failure.userStopped { return failure }
        let next = RemoteCaptureFailure(error: error as NSError)
        failure = next.userStopped || !hasWaitingRequests ? next : nil
        return next
    }
    mutating func take() -> RemoteCaptureFailure? {
        let next = failure
        if next?.userStopped != true { failure = nil }
        return next
    }
}

if CommandLine.arguments.contains("--capture-recovery-self-test") {
    let stopped = NSError(domain: SCStreamErrorDomain, code: -3817)
    let transient = NSError(domain: SCStreamErrorDomain, code: -3805)
    for hasWaitingRequests in [false, true] {
        var state = RemoteCaptureFailureState()
        precondition(state.record(stopped, hasWaitingRequests: hasWaitingRequests).userStopped)
        for _ in 0..<5 { precondition(state.take()?.userStopped == true) }
        precondition(state.record(transient, hasWaitingRequests: false).userStopped)
        precondition(state.take()?.userStopped == true)
    }
    var state = RemoteCaptureFailureState()
    precondition(!state.record(transient, hasWaitingRequests: false).userStopped)
    precondition(state.take()?.error.code == -3805)
    precondition(state.take() == nil)
    _ = state.record(transient, hasWaitingRequests: true)
    precondition(state.take() == nil)
    _ = state.record(NSError(domain: "Other", code: -3817), hasWaitingRequests: false)
    precondition(state.take()?.userStopped == false)
    precondition(state.take() == nil)
    print("capture recovery self-test passed")
    exit(0)
}

struct RemoteDisplaySelection {
    private(set) var selectedID: CGDirectDisplayID?
    private(set) var orderedIDs: [CGDirectDisplayID] = []

    mutating func update(availableIDs: [CGDirectDisplayID], primaryID: CGDirectDisplayID) {
        orderedIDs.removeAll { !availableIDs.contains($0) }
        let added = availableIDs.filter { !orderedIDs.contains($0) }.sorted {
            $0 == primaryID ? $1 != primaryID : ($1 != primaryID && $0 < $1)
        }
        orderedIDs.append(contentsOf: added)
        if let selectedID, orderedIDs.contains(selectedID) { return }
        selectedID = orderedIDs.first
    }

    mutating func select(_ id: CGDirectDisplayID) {
        guard orderedIDs.contains(id) else { return }
        selectedID = id
    }
}

if CommandLine.arguments.contains("--display-self-test") {
    var selection = RemoteDisplaySelection()
    selection.update(availableIDs: [2, 1], primaryID: 1)
    precondition(selection.selectedID == 1 && selection.orderedIDs == [1, 2])
    selection.update(availableIDs: [1, 2], primaryID: 2)
    precondition(selection.selectedID == 1 && selection.orderedIDs == [1, 2])
    selection.select(2)
    selection.update(availableIDs: [2, 1], primaryID: 1)
    precondition(selection.selectedID == 2 && selection.orderedIDs == [1, 2])
    selection.select(99)
    precondition(selection.selectedID == 2)
    selection.update(availableIDs: [1], primaryID: 1)
    precondition(selection.selectedID == 1 && selection.orderedIDs == [1])
    selection.update(availableIDs: [], primaryID: 1)
    precondition(selection.selectedID == nil && selection.orderedIDs.isEmpty)
    selection.update(availableIDs: [3, 2], primaryID: 99)
    precondition(selection.selectedID == 2 && selection.orderedIDs == [2, 3])
    print("display selection self-test passed")
    exit(0)
}

if CommandLine.arguments.contains("--config") || CommandLine.arguments.contains("--diagnose") || CommandLine.arguments.contains("--request-permissions") {
    runStandaloneService()
    exit(0)
}

// Reuse the user-activity assertion across explicit wakes. Input events already
// post real HID activity; only waking a sleeping display needs a synthetic move.
var userActivity = IOPMAssertionID(0)
var displayAssertion = IOPMAssertionID(0)
var displayHeld = false
func wakeRemoteDisplay() {
    _ = IOPMAssertionDeclareUserActivity("AgentRoam remote input" as CFString, kIOPMUserActiveLocal, &userActivity)
    // A real HID event wakes loginwindow on Macs where a power assertion alone
    // only records UserIsActive without physically lighting the display.
    if AXIsProcessTrusted(), let cursor = CGEvent(source: nil)?.location {
        CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
            mouseCursorPosition: cursor, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
}
func holdRemoteDisplay() {
    guard !displayHeld else { return }
    wakeRemoteDisplay()
    displayHeld = IOPMAssertionCreateWithName(kIOPMAssertionTypeNoDisplaySleep as CFString,
        IOPMAssertionLevel(kIOPMAssertionLevelOn), "AgentRoam desktop sharing" as CFString,
        &displayAssertion) == kIOReturnSuccess
}
func releaseRemoteDisplay() {
    if userActivity != 0 {
        _ = IOPMAssertionRelease(userActivity)
        userActivity = 0
    }
    guard displayHeld else { return }
    _ = IOPMAssertionRelease(displayAssertion)
    displayAssertion = IOPMAssertionID(0)
    displayHeld = false
}
if CommandLine.arguments.contains("--wake-self-test") {
    holdRemoteDisplay()
    precondition(displayHeld, "Unable to hold display awake")
    precondition(IOPMAssertionRelease(displayAssertion) == kIOReturnSuccess)
    print("display wake assertion created and released")
    exit(0)
}
if CommandLine.arguments.contains("--input-self-test") {
    for scalar in 65...90 {
        let upper = Character(String(UnicodeScalar(scalar)!))
        let lower = Character(String(UnicodeScalar(scalar + 32)!))
        precondition(textKeycode(upper)?.0 == textKeycode(lower)?.0)
        precondition(textKeycode(upper)?.1 == true)
        precondition(textKeycode(lower)?.1 == false)
    }
    precondition(textKeycode("1")?.0 == 0x12)
    precondition(textKeycode("!")?.1 == true)
    precondition(textKeycode("中") == nil)
    let spaces: [UInt64] = [21, 87, 34]
    precondition(adjacentSpace(spaces, current: 87, next: true) == 34)
    precondition(adjacentSpace(spaces, current: 87, next: false) == 21)
    precondition(adjacentSpace(spaces, current: 34, next: true) == nil)
    precondition(adjacentSpace(spaces, current: 21, next: false) == nil)
    precondition(adjacentSpace(spaces, current: 99, next: true) == nil)
    precondition(adjacentSpace([21], current: 21, next: true) == nil)
    print("input mapping self-test passed")
    exit(0)
}

if CommandLine.arguments.contains("--compound-self-test") {
    RemoteCompoundCapture.selfTest()
    exit(0)
}
if CommandLine.arguments.contains("--encode-transition-self-test") {
    RemoteVideoEncoder.transitionSelfTest(); exit(0)
}
if CommandLine.arguments.contains("--encode-admission-self-test") {
    RemoteVideoEncoder.admissionSelfTest()
    exit(0)
}
if CommandLine.arguments.contains("--cursor-self-test") { RemoteCursorStream.selfTest(); exit(0) }
if CommandLine.arguments.contains("--preview-self-test") {
    let remoteCapture = RemoteCaptureStream()
    let bitmap = CGContext(data: nil, width: 3440, height: 1440, bitsPerComponent: 8, bytesPerRow: 0,
                           space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
    let image = bitmap.makeImage()!
    let first = remoteCapture.makePreview(image)!
    precondition(!first.refined && NSBitmapImageRep(data: first.data)?.pixelsWide == 1280)
    remoteCapture.jpegMaxEdge = 2560
    remoteCapture.jpegBudget = 240 * 1024
    let sharp = remoteCapture.makePreview(image)!
    precondition(sharp.refined && NSBitmapImageRep(data: sharp.data)?.pixelsWide == 2560 && sharp.data.count <= 240 * 1024)
    bitmap.setFillColor(CGColor(gray: 1, alpha: 1))
    bitmap.fill(CGRect(x: 0, y: 0, width: 640, height: 480))
    let changed = remoteCapture.makePreview(bitmap.makeImage()!)!
    precondition(!changed.refined && changed.data != first.data)
    print("preview self-test passed: 1280 -> 2560 -> changed base")
    exit(0)
}
if CommandLine.arguments.contains("--quality-self-test") {
    precondition(RemoteVideoQuality.hd.dimensions(width: 3840, height: 2160) == (2560, 1440))
    precondition(RemoteVideoQuality.smooth.dimensions(width: 1440, height: 2560) == (720, 1280))
    precondition(RemoteVideoQuality.original.dimensions(width: 3024, height: 1964) == (3024, 1964))
    precondition(RemoteVideoQuality.hd.dimensions(width: 1024, height: 768) == (1024, 768))
    precondition(RemoteVideoQuality.hd.dimensions(width: 3840, height: 2160, receiverMaxEdge: 960) == (960, 540))
    precondition(RemoteVideoQuality.smooth.dimensions(width: 3840, height: 2160, receiverMaxEdge: 2560) == (1280, 720))
    precondition(RemoteVideoQuality.original.dimensions(width: 3024, height: 1964, receiverMaxEdge: 1280) == (1280, 830))
    precondition(RemoteVideoQuality(rawValue: "invalid") == nil)
    precondition(RemoteH264Profile.high.videoToolboxValue == kVTProfileLevel_H264_High_AutoLevel)
    printJSON(["default": "hd", "profiles": RemoteVideoQuality.allCases.map { ["quality": $0.rawValue, "bitRate": $0.bitRate] }, "h264Profiles": RemoteH264Profile.allCases.map(\.rawValue)])
    exit(0)
}
if CommandLine.arguments.contains("--self-test") {
    assert(handle("{}") != nil)
    print("remote-helper self-test passed")
    exit(0)
}
guard CommandLine.arguments.count == 4 else { exit(2) }
let socketPath = CommandLine.arguments[1]
let videoSocketPath = CommandLine.arguments[2]
guard socketPath.utf8.count < 104, videoSocketPath.utf8.count < 104, let parent = Int32(CommandLine.arguments[3]) else { exit(2) }
func connectUnixSocket(_ path: String) -> Int32 {
    let descriptor = socket(AF_UNIX, SOCK_STREAM, 0)
    guard descriptor >= 0 else { return -1 }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    withUnsafeMutablePointer(to: &address.sun_path) { pointer in
        pointer.withMemoryRebound(to: CChar.self, capacity: 104) { dest in
            path.withCString { source in _ = strcpy(dest, source) }
        }
    }
    let result = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(descriptor, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
    }
    if result != 0 { close(descriptor); return -1 }
    var noSignal: Int32 = 1
    setsockopt(descriptor, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
    return descriptor
}
let connection = connectUnixSocket(socketPath)
let videoConnection = connectUnixSocket(videoSocketPath)
guard connection >= 0, videoConnection >= 0 else { exit(3) }
let channel = FileHandle(fileDescriptor: connection, closeOnDealloc: true)
let videoChannel = FileHandle(fileDescriptor: videoConnection, closeOnDealloc: true)
func respond(_ id: Int?, _ payload: [String: Any]) {
    DispatchQueue.main.async {
        do { try channel.write(contentsOf: Data((reply(id, payload) + "\n").utf8)) } catch { exit(0) }
    }
}
remoteVideoEncoder.onError = { message in respond(nil, ["event": "video", "error": message]) }
remoteCompoundCapture.onMetadata = { event in respond(nil, event) }
remoteCursorStream.onMetadata = { event in respond(nil, event) }
remoteVideoEncoder.onSubmitted = { pixel, timestamp, version in
    remoteCompoundCapture.noteEncoded(pixel, timestamp: CMTimeGetSeconds(timestamp), contentVersion: version)
}
func appendBigEndian<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
    var bigEndian = value.bigEndian
    withUnsafeBytes(of: &bigEndian) { data.append(contentsOf: $0) }
}
private let videoWriter = DispatchQueue(label: "com.agentroam.remote.video-output", qos: .userInitiated)
func sendVideo(timestamp: Double, nals: [Data], key: Bool, completion: @escaping (Bool) -> Void) {
    // A slow socket must not stall the main run loop that handles mouse input.
    // The encoder holds an admission slot until this serial write completes.
    videoWriter.async {
        var sent = false
        defer {
            let success = sent
            DispatchQueue.main.async { completion(success) }
        }
        guard nals.count <= Int(UInt16.max) else { return }
        var body = Data()
        body.append(1)
        body.append(key ? 1 : 0)
        appendBigEndian(UInt16(nals.count), to: &body)
        appendBigEndian(timestamp.bitPattern, to: &body)
        for nal in nals {
            appendBigEndian(UInt32(nal.count), to: &body)
            body.append(nal)
        }
        guard body.count <= 8 * 1024 * 1024 else { return }
        var frame = Data()
        appendBigEndian(UInt32(body.count), to: &frame)
        frame.append(body)
        do { try videoChannel.write(contentsOf: frame); sent = true } catch { return }
    }
}
// Keep one capture stream alive; per-frame screenshots repeatedly start/stop capture.
final class RemoteCaptureStream: NSObject, SCStreamOutput, SCStreamDelegate {
    var stream: SCStream?
    var latest: CGImage?
    var bounds = CGRect.zero
    var starting = false
    var waiting: [Int?] = []
    var captureFailures = RemoteCaptureFailureState()
    let context = CIContext()
    var latestVideoFrame: CVPixelBuffer?
    var displaySelection = RemoteDisplaySelection()
    var selectedDisplayID: CGDirectDisplayID? { displaySelection.selectedID }
    var captureDisplayID: CGDirectDisplayID?
    var epoch = 0
    var quality = RemoteVideoQuality.hd
    var audioEnabled = false
    var audioSequence = 0
    private var previousPreview: Data?
    var jpegMaxEdge = 1280.0
    var jpegBudget = 128 * 1024
    private let screenQueue = DispatchQueue(label: "com.agentroam.remote.screen", qos: .userInteractive)
    private var screenOutput: RemoteScreenOutput?
    var configuration: SCStreamConfiguration?
    private var captureFps = 30
    private var preferNV12 = false
    private var nv12Unavailable = false
    var independentCursor = false
    private var cursorRequests: [(Bool, (Error?) -> Void)] = []

    func setVideoMode(fps: Int, videoOnly: Bool) {
        captureFps = fps
        if preferNV12 != videoOnly { nv12Unavailable = false }
        preferNV12 = videoOnly
        updateInteractiveResolution()
    }

    var mediaStats: [String: Any] {
        guard let config = configuration else { return [:] }
        let pixelFormat = latestVideoFrame.map { CVPixelBufferGetPixelFormatType($0) }
        return ["captureMaxFps": Int(config.minimumFrameInterval.timescale),
                "capturePixelFormat": pixelFormat.map { $0 == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange ? "NV12" : "BGRA" } ?? "pending"]
    }

    func setIndependentCursor(_ enabled: Bool, completion: @escaping (Error?) -> Void) {
        guard stream != nil, configuration != nil else {
            if !enabled { independentCursor = false; remoteCursorStream.configure(false); completion(nil) }
            else { completion(NSError(domain: "RemoteCursor", code: 1, userInfo: [NSLocalizedDescriptionKey: "Capture stream unavailable"])) }
            return
        }
        independentCursor = enabled
        cursorRequests.append((enabled, completion))
        updateInteractiveResolution()
    }

    private func finishCursorRequests(_ error: Error? = nil) {
        let requests = cursorRequests
        cursorRequests.removeAll()
        for (wanted, completion) in requests {
            let matched = configuration?.showsCursor == !wanted
            completion(matched ? nil : error ?? NSError(domain: "RemoteCursor", code: 2, userInfo: [NSLocalizedDescriptionKey: "Capture configuration changed"]))
        }
    }

    private func clearConfiguration() {
        previousPreview = nil
        configuration = nil
        screenOutput = nil
        resolutionUpdating = false
        finishCursorRequests()
    }
    var sourceDimensions = (0, 0)
    var receiverMaxEdge = 0
    func setReceiverMaxEdge(_ value: Int) {
        guard receiverMaxEdge != value else { return }
        receiverMaxEdge = value
        updateInteractiveResolution()
    }
    var interactiveUntil = Date.distantPast
    var resolutionUpdating = false
    var idleResolutionWork: DispatchWorkItem?

    func noteMobileInteraction() {
        interactiveUntil = Date().addingTimeInterval(4)
        updateInteractiveResolution()
        idleResolutionWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.updateInteractiveResolution() }
        idleResolutionWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.1, execute: work)
    }

    private func streamConfiguration(initial: Bool = false) -> SCStreamConfiguration {
        let target = quality == .hd && Date() < interactiveUntil ? RemoteVideoQuality.smooth : quality
        let size = target.dimensions(width: sourceDimensions.0, height: sourceDimensions.1, receiverMaxEdge: receiverMaxEdge)
        let config = SCStreamConfiguration()
        config.width = size.0; config.height = size.1
        config.showsCursor = !independentCursor
        config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(captureFps))
        config.queueDepth = 3
        let nv12 = !initial && preferNV12 && !nv12Unavailable && !remoteCompoundCapture.enabled
        config.pixelFormat = nv12 ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA
        config.capturesAudio = audioEnabled
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 2
        return config
    }

    func updateInteractiveResolution() {
        guard !starting, !resolutionUpdating, let stream, let applied = configuration else { return }
        let next = streamConfiguration()
        guard next.width != applied.width || next.height != applied.height || next.showsCursor != applied.showsCursor
                || next.pixelFormat != applied.pixelFormat || next.minimumFrameInterval != applied.minimumFrameInterval else {
            finishCursorRequests()
            return
        }
        resolutionUpdating = true
        stream.updateConfiguration(next) { error in
            DispatchQueue.main.async {
                guard self.stream === stream else { return }
                self.resolutionUpdating = false
                if let error {
                    if next.pixelFormat != applied.pixelFormat && next.pixelFormat == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange {
                        self.nv12Unavailable = true
                        self.updateInteractiveResolution()
                    } else {
                        self.independentCursor = !applied.showsCursor
                        self.finishCursorRequests(error)
                    }
                    return
                }
                self.configuration = next
                if next.showsCursor != applied.showsCursor {
                    self.latestVideoFrame = nil
                    remoteVideoEncoder.reset(); remoteCompoundCapture.reset()
                    remoteCursorStream.configure(!next.showsCursor)
                }
                self.updateInteractiveResolution()
            }
        }
    }
    func displays() -> [[String: Any]] {
        let primary = CGMainDisplayID()
        let screens = NSScreen.screens
        let ids = screens.compactMap {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
        }
        displaySelection.update(availableIDs: ids, primaryID: primary)
        return displaySelection.orderedIDs.enumerated().map { index, number in
            let screen = screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == number }
            return ["id": String(number), "label": "第 \(index + 1) 屏 · \(screen?.localizedName ?? "显示器")", "primary": number == primary, "selected": number == selectedDisplayID]
        }
    }
    func select(_ id: Int?, displayID: String?) {
        guard let displayID, let number = UInt32(displayID), displays().contains(where: { $0["id"] as? String == displayID }) else {
            respond(id, ["ok": false, "error": "屏幕已断开，请刷新屏幕列表"]); return
        }
        if selectedDisplayID == number { frame(id); return }
        displaySelection.select(number)
        restart(id)
    }
    func setQuality(_ id: Int?, value: String?) {
        guard let value, let next = RemoteVideoQuality(rawValue: value) else { respond(id, ["ok": false, "error": "未知画质档位"]); return }
        if quality == next { frame(id); return }
        quality = next
        remoteVideoEncoder.bitRate = min(remoteVideoEncoder.bitRate, next.bitRate)
        restart(id)
    }
    func setAudioEnabled(_ id: Int?, enabled: Bool) {
        if audioEnabled == enabled { respond(id, ["ok": true]); return }
        audioEnabled = enabled
        // Cleanup must never start a new stream after capture has failed/stopped.
        if !enabled && stream == nil && !starting { respond(id, ["ok": true]); return }
        restart(id)
    }
    func restart(_ id: Int?) {
        if let failure = captureFailures.take() { respond(id, failure.payload); return }
        epoch += 1
        let currentEpoch = epoch
        let old = stream; stream = nil; latest = nil; latestVideoFrame = nil; starting = true
        clearConfiguration()
        let pending = waiting; waiting.removeAll()
        for request in pending { respond(request, ["ok": false, "error": "屏幕正在切换"]) }
        remoteVideoEncoder.reset()
        remoteCompoundCapture.reset()
        let restart = {
            guard self.epoch == currentEpoch else { return }
            self.starting = false
            self.frame(id)
        }
        if let old { old.stopCapture { _ in DispatchQueue.main.async(execute: restart) } }
        else { restart() }
    }
    func stop(_ id: Int?) {
        epoch += 1
        let old = stream; stream = nil; latest = nil; latestVideoFrame = nil; starting = false
        clearConfiguration()
        idleResolutionWork?.cancel()
        interactiveUntil = .distantPast
        let pending = waiting; waiting.removeAll()
        for request in pending { respond(request, ["ok": false, "error": "屏幕采集已停止"]) }
        remoteVideoEncoder.stop()
        remoteCompoundCapture.reset()
        let finish = { releaseRemoteDisplay(); respond(id, ["ok": true]) }
        if let old { old.stopCapture { _ in DispatchQueue.main.async(execute: finish) } }
        else { finish() }
    }
    func frame(_ id: Int?) {
        if let failure = captureFailures.take() { respond(id, failure.payload); return }
        guard CGPreflightScreenCaptureAccess() else { respond(id, ["ok": false, "error": "请先授予屏幕录制权限"]); return }
        _ = displays()
        if captureDisplayID != selectedDisplayID && (stream != nil || starting) {
            restart(id); return
        }
        holdRemoteDisplay()
        if let latest { encode(id, latest); return }
        if let pixel = latestVideoFrame {
            let image = CIImage(cvPixelBuffer: pixel)
            if let cg = context.createCGImage(image, from: image.extent) {
                latest = cg; encode(id, cg); return
            }
        }
        waiting.append(id)
        if starting || stream != nil { return }
        captureDisplayID = selectedDisplayID
        starting = true
        let currentEpoch = epoch
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
            DispatchQueue.main.async {
                guard self.epoch == currentEpoch else { return }
                guard let target = self.captureDisplayID,
                      let display = content?.displays.first(where: { $0.displayID == target }) else { self.fail(error ?? NSError(domain: "AgentRoamCapture", code: 1, userInfo: [NSLocalizedDescriptionKey: "没有可采集的屏幕"])); return }
                self.bounds = CGDisplayBounds(display.displayID)
                let mode = CGDisplayCopyDisplayMode(display.displayID)
                self.sourceDimensions = (mode?.pixelWidth ?? display.width, mode?.pixelHeight ?? display.height)
                let config = self.streamConfiguration(initial: true)
                let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: self)
                let output = RemoteScreenOutput { [weak capture = self] stream, sample in capture?.receiveScreen(stream, sample) }
                do { try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: self.screenQueue) }
                catch { self.fail(error); return }
                if self.audioEnabled {
                    do { try stream.addStreamOutput(self, type: .audio, sampleHandlerQueue: .main) }
                    catch { self.fail(error); return }
                }
                self.stream = stream
                self.configuration = config
                self.screenOutput = output
                stream.startCapture { error in DispatchQueue.main.async {
                    guard self.stream === stream else { return }
                    self.starting = false
                    if let error { self.fail(error) } else { self.updateInteractiveResolution() }
                } }
            }
        }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard self.stream === stream, type == .audio else { return }
        audioSequence += 1
        if let event = systemAudioEvent(sampleBuffer, sequence: audioSequence) { respond(nil, event) }
    }

    private func receiveScreen(_ stream: SCStream, _ sample: RemoteScreenSample) {
        guard self.stream === stream else { return }
        guard let pixel = sample.pixel else {
            remoteVideoEncoder.noteActivity(dirtyRatio: 0, idle: true)
            return
        }
        // ScreenCaptureKit can deliver an already queued sample from the previous configuration.
        if remoteCompoundCapture.enabled && CVPixelBufferGetPixelFormatType(pixel) != kCVPixelFormatType_32BGRA { return }
        let frameArea = Double(max(1, CVPixelBufferGetWidth(pixel) * CVPixelBufferGetHeight(pixel)))
        let dirtyRects = sample.dirtyRects
        let dirtyArea = dirtyRects?.reduce(0.0) { total, rect in
            total + max(0, Double(rect.width * rect.height))
        }
        let timestamp = sample.timestamp
        remoteCompoundCapture.noteChange(pixel, timestamp: CMTimeGetSeconds(timestamp), dirtyRects: dirtyRects)
        remoteVideoEncoder.noteActivity(dirtyRatio: dirtyArea.map { min(1, $0 / frameArea) } ?? remoteCompoundCapture.lastDirtyRatio)
        latestVideoFrame = pixel
        remoteVideoEncoder.encode(pixel, timestamp: timestamp, contentVersion: remoteCompoundCapture.contentVersion)
        latest = nil
        guard !waiting.isEmpty else { return }
        let image = CIImage(cvPixelBuffer: pixel)
        guard let cg = context.createCGImage(image, from: image.extent) else { return }
        latest = cg
        let requests = waiting; waiting.removeAll()
        for id in requests { encode(id, cg) }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) { DispatchQueue.main.async { if self.stream === stream { self.fail(error) } } }
    func encodeLatestVideoFrame() {
        guard let latestVideoFrame,
              !remoteCompoundCapture.enabled || CVPixelBufferGetPixelFormatType(latestVideoFrame) == kCVPixelFormatType_32BGRA else { return }
        let timestamp = CMClockGetTime(CMClockGetHostTimeClock())
        remoteCompoundCapture.noteChange(latestVideoFrame, timestamp: CMTimeGetSeconds(timestamp), dirtyRects: [])
        remoteVideoEncoder.encode(latestVideoFrame, timestamp: timestamp, contentVersion: remoteCompoundCapture.contentVersion)
    }
    func fail(_ error: Error) {
        let failure = captureFailures.record(error, hasWaitingRequests: !waiting.isEmpty)
        epoch += 1
        let old = stream; stream = nil; latest = nil; latestVideoFrame = nil; starting = false
        clearConfiguration()
        idleResolutionWork?.cancel()
        interactiveUntil = .distantPast
        resolutionUpdating = false
        remoteVideoEncoder.reset()
        remoteCompoundCapture.reset()
        releaseRemoteDisplay()
        old?.stopCapture { _ in }
        let requests = waiting; waiting.removeAll()
        for id in requests { respond(id, failure.payload) }
    }
    private func previewJPEG(_ image: CGImage, edges: [Double], budget: Int, qualities: [Double]) -> Data? {
        for edge in edges {
            let scale = min(1, edge / Double(max(image.width, image.height)))
            let preview = CIImage(cgImage: image).transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            guard let thumbnail = context.createCGImage(preview, from: preview.extent) else { continue }
            let bitmap = NSBitmapImageRep(cgImage: thumbnail)
            for quality in qualities {
                if let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: quality]), jpeg.count <= budget {
                    return jpeg
                }
            }
        }
        return nil
    }

    func makePreview(_ image: CGImage) -> (data: Data, refined: Bool)? {
        let refine = jpegMaxEdge > 1280
        guard let base = previewJPEG(image, edges: [min(jpegMaxEdge, 1280), 640, 320],
                                     budget: refine ? 128 * 1024 : jpegBudget, qualities: [0.7, 0.5, 0.3, 0.15]) else { return nil }
        // The desktop may change after the gateway's stability check. Only
        // refine an identical base, using pixels from this very same capture.
        defer { previousPreview = base }
        if refine, base == previousPreview, max(image.width, image.height) > 1280,
           let enhanced = previewJPEG(image, edges: [jpegMaxEdge], budget: jpegBudget, qualities: [0.82, 0.68, 0.52]) {
            return (enhanced, true)
        }
        return (base, false)
    }

    func encode(_ id: Int?, _ image: CGImage) {
        guard let preview = makePreview(image) else { respond(id, ["ok": false, "error": "屏幕帧过大"]); return }
        respond(id, ["ok": true, "data": preview.data.base64EncodedString(), "refined": preview.refined,
                     "width": bounds.width, "height": bounds.height, "originX": bounds.minX, "originY": bounds.minY,
                     "displayId": String(selectedDisplayID ?? CGMainDisplayID()), "displays": displays(), "quality": quality.rawValue])
    }
}
let remoteCapture = RemoteCaptureStream()
let remoteAudioPlayback = RemoteAudioPlayback()
func capture(_ id: Int?) { remoteCapture.frame(id) }
func remoteCommand(_ line: String) {
    guard let data = line.data(using: .utf8), let cmd = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return }
    let id = (cmd["id"] as? NSNumber)?.intValue
    switch cmd["op"] as? String {
    case "unlock_status", "unlock_set_enabled", "unlock_save", "unlock_remove", "unlock_saved":
        do { var result = try handleUnlock(cmd); result["ok"] = true; respond(id, result) }
        catch let error as HelperError {
            respond(id, ["ok": false, "error": error.description, "errorCode": error.code])
        } catch {
            respond(id, ["ok": false, "error": "Mac 自动解锁失败，请检查钥匙串、密码及锁屏输入法", "errorCode": "unlock_failed"])
        }

    case "status": respond(id, ["ok": true, "screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted(), "locked": lockedScreen() as Any? ?? NSNull()])
    case "wake": wakeRemoteDisplay(); respond(id, ["ok": true])
    case "authorize":
        if cmd["permission"] as? String == "screen" {
            _ = CGRequestScreenCaptureAccess()
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")!)
        } else if cmd["permission"] as? String == "accessibility" {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")!)
        } else { respond(id, ["ok": false, "error": "未知权限"]); return }
        respond(id, ["ok": true])
    case "video":
        if cmd["enabled"] as? Bool == true {
            remoteVideoEncoder.enabled = true
            remoteVideoEncoder.forceKeyframe = true
            remoteCapture.encodeLatestVideoFrame()
        }
        else { remoteVideoEncoder.stop(); remoteCompoundCapture.configure(false); remoteCapture.setReceiverMaxEdge(0); remoteCapture.setVideoMode(fps: 30, videoOnly: false) }
        respond(id, ["ok": true])
    case "compound-enable":
        guard let enabled = cmd["enabled"] as? Bool else { respond(id, ["ok": false, "error": "无效的复合画面参数"]); return }
        remoteCompoundCapture.configure(enabled)
        remoteCapture.updateInteractiveResolution()
        if enabled { remoteVideoEncoder.forceKeyframe = true; remoteCapture.encodeLatestVideoFrame() }
        respond(id, ["ok": true, "version": 1, "codec": "png"])
    case "cursor-enable":
        let enabled = cmd["enabled"] as? Bool == true
        remoteCapture.setIndependentCursor(enabled) { error in
            if let error { respond(id, ["ok": false, "error": error.localizedDescription]) }
            else { respond(id, ["ok": true, "version": 1]) }
        }
    case "compound-sample":
        guard let maxEntropy = (cmd["maxEntropy"] as? NSNumber)?.doubleValue,
              maxEntropy.isFinite, (0...24).contains(maxEntropy) else {
            respond(id, ["ok": false, "error": "无效的内容分类阈值"]); return
        }
        let maxBytes = (cmd["maxBytes"] as? NSNumber)?.intValue ?? 32_000
        let priorities = Array((cmd["priorityIndices"] as? [Int] ?? []).prefix(128)).filter { $0 >= 0 && $0 < 4096 }
        remoteCompoundCapture.sample(maxBytes: maxBytes, maxEntropy: maxEntropy, priorityIndices: priorities, selectedOnly: cmd["selectedOnly"] as? Bool == true) { payload in respond(id, payload) }
    case "video-start":
        let receiverEdge = (cmd["maxEdge"] as? NSNumber)?.intValue ?? 0
        guard receiverEdge == 0 || (640...8192).contains(receiverEdge) else { respond(id, ["ok": false, "error": "无效的视频尺寸上限"]); return }
        guard let profileName = cmd["profile"] as? String,
              let profile = RemoteH264Profile(rawValue: profileName),
              let bitRate = (cmd["bitRate"] as? NSNumber)?.intValue,
              let maxFps = (cmd["maxFps"] as? NSNumber)?.intValue,
              (250_000...20_000_000).contains(bitRate), (5...60).contains(maxFps) else {
            respond(id, ["ok": false, "error": "无效的视频启动参数"]); return
        }
        let admission = (cmd["maxPendingFrames"] as? NSNumber)?.intValue ?? 1
        guard (1...2).contains(admission) else { respond(id, ["ok": false, "error": "无效的编码队列上限"]); return }
        let keyInterval = min(120, max(5, (cmd["keyFrameInterval"] as? NSNumber)?.intValue ?? 60))
        let captureFps = (cmd["captureFps"] as? Int) == 60 ? 60 : 30
        remoteCapture.setVideoMode(fps: captureFps, videoOnly: cmd["videoOnly"] as? Bool == true)
        remoteCapture.setReceiverMaxEdge(receiverEdge)
        remoteVideoEncoder.start(profile: profile, bitRate: bitRate, maxFps: maxFps, maxPendingFrames: admission, keyFrameInterval: keyInterval)
        remoteCapture.encodeLatestVideoFrame()
        respond(id, ["ok": true, "adaptiveResolutionVersion": 1, "maxFrameRate": 60, "encoderPressureVersion": 1, "profile": profile.rawValue, "bitRate": bitRate, "maxFps": maxFps, "maxPendingFrames": admission])
    case "video-backpressure":
        guard let blocked = cmd["blocked"] as? Bool else { respond(id, ["ok": false, "error": "无效的发送队列状态"]); return }
        remoteVideoEncoder.setSenderPressure(blocked)
        respond(id, ["ok": true])
    case "video-stats":
        var stats = remoteVideoEncoder.stats().merging(remoteCapture.mediaStats) { _, value in value }
        stats["ok"] = true
        respond(id, stats)
    case "video-tuning":
        let receiverEdge = (cmd["maxEdge"] as? NSNumber)?.intValue
        guard receiverEdge == nil || receiverEdge == 0 || (640...8192).contains(receiverEdge!) else { respond(id, ["ok": false, "error": "无效的视频尺寸上限"]); return }
        guard let bitRate = (cmd["bitRate"] as? NSNumber)?.intValue,
              let maxFps = (cmd["maxFps"] as? NSNumber)?.intValue,
              (250_000...20_000_000).contains(bitRate), (5...60).contains(maxFps) else {
            respond(id, ["ok": false, "error": "无效的视频调优参数"]); return
        }
        let admission = (cmd["maxPendingFrames"] as? NSNumber)?.intValue ?? 1
        guard (1...2).contains(admission) else { respond(id, ["ok": false, "error": "无效的编码队列上限"]); return }
        let keyInterval = min(120, max(5, (cmd["keyFrameInterval"] as? NSNumber)?.intValue ?? 60))
        if let receiverEdge { remoteCapture.setReceiverMaxEdge(receiverEdge) }
        remoteVideoEncoder.setTuning(bitRate: bitRate, maxFps: maxFps, maxPendingFrames: admission, keyFrameInterval: keyInterval)
        respond(id, ["ok": true, "bitRate": bitRate, "maxFps": maxFps, "maxPendingFrames": admission])
    case "audio-start": remoteCapture.setAudioEnabled(id, enabled: true)
    case "audio-stop":
        remoteAudioPlayback.stop()
        remoteCapture.setAudioEnabled(id, enabled: false)
    case "audio-play":
        do {
            try remoteAudioPlayback.play(base64: cmd["data"] as? String,
                sampleRate: (cmd["sampleRate"] as? NSNumber)?.doubleValue,
                channels: (cmd["channels"] as? NSNumber)?.uint32Value)
            respond(id, ["ok": true])
        } catch { respond(id, ["ok": false, "error": error.localizedDescription]) }
    case "displays": respond(id, ["ok": true, "displays": remoteCapture.displays()])
    case "set-quality": remoteCapture.setQuality(id, value: cmd["quality"] as? String)
    case "set-display": remoteCapture.select(id, displayID: cmd["displayId"] as? String)
    case "interaction": remoteCapture.noteMobileInteraction(); respond(id, ["ok": true])
    case "capture":
        remoteCapture.jpegMaxEdge = min(2560, max(640, (cmd["maxEdge"] as? NSNumber)?.doubleValue ?? 1280))
        remoteCapture.jpegBudget = min(256 * 1024, max(32 * 1024, (cmd["maxBytes"] as? NSNumber)?.intValue ?? 128 * 1024))
        // Restore a live session's selection after the idle helper restarts.
        // A disconnected saved display falls back to the first available one.
        if let requested = cmd["displayId"] as? String,
           remoteCapture.displays().contains(where: { $0["id"] as? String == requested }) {
            remoteCapture.select(id, displayID: requested)
        } else { capture(id) }
    case "stop-capture": remoteCapture.stop(id)
    case "quit": remoteAudioPlayback.stop(); remoteCapture.stop(nil); exit(0)
    default:
        guard AXIsProcessTrusted() else { respond(id, ["ok": false, "error": "请先授予辅助功能权限"]); return }
        // Capture owns the display assertion. Posting the old cursor location
        // here would inject an extra move before every move, drag and wheel.
        if let response = handle(line) { try? channel.write(contentsOf: Data((response + "\n").utf8)) }
    }
}
var buffer = Data()
let source = DispatchSource.makeReadSource(fileDescriptor: connection, queue: .main)
source.setEventHandler {
    let chunk = channel.availableData
    if chunk.isEmpty { exit(0) }
    buffer.append(chunk)
    if buffer.count > 65536 { exit(4) }
    while let newline = buffer.firstIndex(of: 10) {
        let line = buffer.prefix(upTo: newline)
        if let text = String(data: line, encoding: .utf8) { remoteCommand(text) }
        buffer.removeSubrange(...newline)
    }
}
source.resume()
let parentTimer = DispatchSource.makeTimerSource(queue: .main)
parentTimer.schedule(deadline: .now() + 2, repeating: 2)
parentTimer.setEventHandler { if kill(parent, 0) != 0 { exit(0) } }
parentTimer.resume()
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.run()
