import Foundation
import AppKit
import CoreGraphics
import ApplicationServices
import AVFoundation
import CoreMedia
import CoreVideo
import ImageIO
import ScreenCaptureKit

// ============================================================================
// mqa-macos-driver.swift — Native Zero-Dependency macOS Platform Driver CLI
//
// Subcommands:
//   preflight
//   snapshot [--owner <name>] [--pid <pid>]
//   inspect  (--pid <pid> | --app <name>) [--screen <id>] [--variant <id>]
//            [--screenshot <png>] [--debug-json <path>] [--out <json>]
//            [--evidence <name>] [--max-depth <n>] [--timeout <sec>]
//   input    <click|double-click|move|drag|key|shortcut|scroll|script> ...
//   record   --out <mov> [--duration <sec>] [--fps 60] [--display main|<idx>]
//            [--owner <name>] [--pid <pid>] [--meta-out <json>]
//            [--backend auto|sck|screencapture] [--hdr] [--sentinel-hz 40]
//   monitor  [--owner <name>] [--pid <pid>] --duration <sec> [--hz 40] --out <json>
//   signals  [--pid <pid>] [--app <name>] [--since <iso8601>] [--timeout <sec>]
//            [--diag-dir <dir>] [--skip-log-show]
// ============================================================================

// MARK: - CLI Argument Helpers

struct CLIArgs {
    let raw: [String]

    func value(_ flag: String, default defaultValue: String = "") -> String {
        if let idx = raw.firstIndex(of: flag), idx + 1 < raw.count {
            return raw[idx + 1]
        }
        return defaultValue
    }

    func optionalValue(_ flag: String) -> String? {
        if let idx = raw.firstIndex(of: flag), idx + 1 < raw.count {
            return raw[idx + 1]
        }
        return nil
    }

    func hasFlag(_ flag: String) -> Bool {
        return raw.contains(flag)
    }

    func intValue(_ flag: String, default defaultValue: Int) -> Int {
        guard let s = optionalValue(flag), let v = Int(s) else { return defaultValue }
        return v
    }

    func doubleValue(_ flag: String, default defaultValue: Double) -> Double {
        guard let s = optionalValue(flag), let v = Double(s) else { return defaultValue }
        return v
    }

    func positionalArgs(startingAt startIdx: Int) -> [String] {
        var out: [String] = []
        var i = startIdx
        while i < raw.count {
            let token = raw[i]
            if token.hasPrefix("--") {
                if i + 1 < raw.count && !raw[i + 1].hasPrefix("--") {
                    i += 2
                } else {
                    i += 1
                }
            } else {
                out.append(token)
                i += 1
            }
        }
        return out
    }
}

func emitJSON<T: Encodable>(_ value: T, to path: String? = nil) {
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    do {
        let data = try enc.encode(value)
        if let path = path, !path.isEmpty {
            let url = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        } else if let str = String(data: data, encoding: .utf8) {
            print(str)
        }
    } catch {
        fputs("ERROR encoding JSON: \(error)\n", stderr)
        exit(1)
    }
}

func emitRawJSON(_ obj: Any, to path: String? = nil) {
    do {
        let data = try JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys])
        if let path = path, !path.isEmpty {
            let url = URL(fileURLWithPath: path)
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        } else if let str = String(data: data, encoding: .utf8) {
            print(str)
        }
    } catch {
        fputs("ERROR serializing JSON: \(error)\n", stderr)
        exit(1)
    }
}

func failJSON(_ code: String, message: String, extra: [String: Any] = [:], exitCode: Int32 = 1) -> Never {
    var payload: [String: Any] = [
        "ok": false,
        "error": code,
        "message": message,
    ]
    for (k, v) in extra { payload[k] = v }
    emitRawJSON(payload)
    exit(exitCode)
}

func round2(_ v: Double) -> Double {
    return (v * 100.0).rounded() / 100.0
}

func round3(_ v: Double) -> Double {
    return (v * 1000.0).rounded() / 1000.0
}

func isoNow() -> String {
    let fmt = ISO8601DateFormatter()
    fmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return fmt.string(from: Date())
}

func parseISO8601(_ str: String) -> Date? {
    let fmtFrac = ISO8601DateFormatter()
    fmtFrac.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = fmtFrac.date(from: str) { return d }
    let fmtStd = ISO8601DateFormatter()
    fmtStd.formatOptions = [.withInternetDateTime]
    if let d = fmtStd.date(from: str) { return d }
    let df = DateFormatter()
    df.locale = Locale(identifier: "en_US_POSIX")
    df.dateFormat = "yyyy-MM-dd HH:mm:ss"
    return df.date(from: str)
}

// MARK: - Color Conversion (Display-P3 / ICC -> Canonical sRGB Hex)

let srgbColorSpace = CGColorSpace(name: CGColorSpace.sRGB)!

func cgColorToSRGBHex(_ color: CGColor) -> String? {
    guard let converted = color.converted(to: srgbColorSpace, intent: .relativeColorimetric, options: nil),
          let comps = converted.components,
          comps.count >= 3 else {
        return nil
    }
    let r = max(0, min(255, Int((comps[0] * 255.0).rounded())))
    let g = max(0, min(255, Int((comps[1] * 255.0).rounded())))
    let b = max(0, min(255, Int((comps[2] * 255.0).rounded())))
    let aVal = comps.count >= 4 ? comps[3] : color.alpha
    let a = max(0, min(255, Int((aVal * 255.0).rounded())))
    if a >= 255 {
        return String(format: "#%02X%02X%02X", r, g, b)
    } else {
        return String(format: "#%02X%02X%02X%02X", r, g, b, a)
    }
}

func rgbaToHex(r: Int, g: Int, b: Int, a: Int = 255) -> String {
    let cr = max(0, min(255, r))
    let cg = max(0, min(255, g))
    let cb = max(0, min(255, b))
    let ca = max(0, min(255, a))
    if ca >= 255 {
        return String(format: "#%02X%02X%02X", cr, cg, cb)
    }
    return String(format: "#%02X%02X%02X%02X", cr, cg, cb, ca)
}

struct SRGBBitmap {
    let width: Int
    let height: Int
    let sourceColorSpace: String
    let pixels: [UInt8] // RGBA, 4 bytes/pixel, top-left origin, straight (un-premultiplied) sRGB

    static func load(fromFile path: String) -> SRGBBitmap? {
        let url = URL(fileURLWithPath: path)
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            return nil
        }
        return fromCGImage(cgImage)
    }

    static func fromCGImage(_ cgImage: CGImage) -> SRGBBitmap? {
        let w = cgImage.width
        let h = cgImage.height
        guard w > 0, h > 0 else { return nil }
        let srcName = (cgImage.colorSpace?.name as String?) ?? "unknown"
        var buf = [UInt8](repeating: 0, count: w * h * 4)
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        let ok = buf.withUnsafeMutableBytes { rawPtr -> Bool in
            guard let ctx = CGContext(
                data: rawPtr.baseAddress,
                width: w,
                height: h,
                bitsPerComponent: 8,
                bytesPerRow: w * 4,
                space: srgbColorSpace,
                bitmapInfo: bitmapInfo
            ) else {
                return false
            }
            ctx.interpolationQuality = .none
            ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: w, height: h))
            return true
        }
        guard ok else { return nil }
        // Un-premultiply alpha into straight sRGB RGBA
        for i in stride(from: 0, to: buf.count, by: 4) {
            let a = Int(buf[i + 3])
            if a > 0 && a < 255 {
                buf[i] = UInt8(min(255, (Int(buf[i]) * 255 + a / 2) / a))
                buf[i + 1] = UInt8(min(255, (Int(buf[i + 1]) * 255 + a / 2) / a))
                buf[i + 2] = UInt8(min(255, (Int(buf[i + 2]) * 255 + a / 2) / a))
            }
        }
        return SRGBBitmap(width: w, height: h, sourceColorSpace: srcName, pixels: buf)
    }

    func pixelAt(x: Int, y: Int) -> (r: Int, g: Int, b: Int, a: Int)? {
        guard x >= 0, x < width, y >= 0, y < height else { return nil }
        let idx = (y * width + x) * 4
        return (Int(pixels[idx]), Int(pixels[idx + 1]), Int(pixels[idx + 2]), Int(pixels[idx + 3]))
    }

    func medianColor(in rect: CGRect, inset: Double) -> (hex: String, r: Int, g: Int, b: Int, a: Int, spread: Double)? {
        let rx0 = Int((rect.minX + inset).rounded(.up))
        let ry0 = Int((rect.minY + inset).rounded(.up))
        let rx1 = Int((rect.maxX - inset).rounded(.down))
        let ry1 = Int((rect.maxY - inset).rounded(.down))
        guard rx1 > rx0, ry1 > ry0 else { return nil }
        let stepX = max(1, (rx1 - rx0) / 16)
        let stepY = max(1, (ry1 - ry0) / 16)
        var rs: [Int] = []
        var gs: [Int] = []
        var bs: [Int] = []
        var asArr: [Int] = []
        var y = ry0
        while y <= ry1 {
            var x = rx0
            while x <= rx1 {
                if let p = pixelAt(x: x, y: y) {
                    rs.append(p.r)
                    gs.append(p.g)
                    bs.append(p.b)
                    asArr.append(p.a)
                }
                x += stepX
            }
            y += stepY
        }
        guard !rs.isEmpty else { return nil }
        rs.sort(); gs.sort(); bs.sort(); asArr.sort()
        let mid = rs.count / 2
        let p25 = rs.count / 4
        let p75 = min(rs.count - 1, (rs.count * 3) / 4)
        let spread = Double((rs[p75] - rs[p25]) + (gs[p75] - gs[p25]) + (bs[p75] - bs[p25])) / 3.0
        let mr = rs[mid], mg = gs[mid], mb = bs[mid], ma = asArr[mid]
        return (rgbaToHex(r: mr, g: mg, b: mb, a: ma), mr, mg, mb, ma, spread)
    }

    func borderColor(in rect: CGRect, interior: (r: Int, g: Int, b: Int)) -> String? {
        let x0 = max(0, min(width - 1, Int(rect.minX.rounded())))
        let y0 = max(0, min(height - 1, Int(rect.minY.rounded())))
        let x1 = max(0, min(width - 1, Int(rect.maxX.rounded()) - 1))
        let y1 = max(0, min(height - 1, Int(rect.maxY.rounded()) - 1))
        guard x1 - x0 >= 10, y1 - y0 >= 10 else { return nil }
        let margin = min(12, max(4, (x1 - x0) / 5))
        let stepX = max(1, (x1 - x0 - 2 * margin) / 12)
        // Try outer pixel ring (offset 0) first, then inset 1px ring (offset 1) for retina/2px borders
        for offset in [0, 1] {
            let topY = min(height - 1, y0 + offset)
            let botY = max(0, y1 - offset)
            guard botY > topY else { continue }
            var rs: [Int] = [], gs: [Int] = [], bs: [Int] = [], asArr: [Int] = []
            var x = x0 + margin
            while x <= x1 - margin {
                for y in [topY, botY] {
                    if let p = pixelAt(x: x, y: y) {
                        rs.append(p.r); gs.append(p.g); bs.append(p.b); asArr.append(p.a)
                    }
                }
                x += stepX
            }
            guard rs.count >= 6 else { continue }
            rs.sort(); gs.sort(); bs.sort(); asArr.sort()
            let mid = rs.count / 2
            let p25 = rs.count / 4
            let p75 = min(rs.count - 1, (rs.count * 3) / 4)
            let iqr = (rs[p75] - rs[p25]) + (gs[p75] - gs[p25]) + (bs[p75] - bs[p25])
            if iqr > 45 { continue }
            let diff = abs(rs[mid] - interior.r) + abs(gs[mid] - interior.g) + abs(bs[mid] - interior.b)
            if diff >= 18 {
                return rgbaToHex(r: rs[mid], g: gs[mid], b: bs[mid], a: asArr[mid])
            }
        }
        return nil
    }
}

// MARK: - Display & Window Info Models

struct RectDict: Codable {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

struct DisplayInfo: Codable {
    let display_id: UInt32
    let is_main: Bool
    let bounds: RectDict
    let pixel_width: Int
    let pixel_height: Int
    let scale_factor: Double
    let refresh_hz: Double
    let max_fps: Int
    let color_space: String
    let edr_headroom: Double
    let potential_edr_headroom: Double
}

struct WinInfo: Codable {
    let pid: Int32
    let wid: Int
    let owner: String
    let title: String
    let layer: Int
    let x: Double
    let y: Double
    let w: Double
    let h: Double
    let alpha: Double
}

struct ModalInfo: Codable {
    let pid: Int32
    let wid: Int
    let owner: String
    let title: String
    let layer: Int
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

let suspiciousModalOwners: Set<String> = [
    "SecurityAgent",
    "CoreServicesUIAgent",
    "ProblemReporter",
    "ReportCrash",
    "Keychain Access",
    "UserNotificationCenter",
    "UniversalAccessAuthWarn",
]

func collectDisplays() -> [DisplayInfo] {
    var count: UInt32 = 0
    CGGetOnlineDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(max(1, count)))
    if count > 0 {
        CGGetOnlineDisplayList(count, &ids, &count)
    } else {
        ids = [CGMainDisplayID()]
        count = 1
    }
    let mainId = CGMainDisplayID()
    let screens = NSScreen.screens

    var out: [DisplayInfo] = []
    for i in 0..<Int(count) {
        let did = ids[i]
        let b = CGDisplayBounds(did)
        let mode = CGDisplayCopyDisplayMode(did)
        let pw = mode?.pixelWidth ?? Int(b.width)
        let ph = mode?.pixelHeight ?? Int(b.height)
        let scale = b.width > 0 ? round2(Double(pw) / Double(b.width)) : 1.0
        var refresh = mode?.refreshRate ?? 0.0
        var maxFps = 60
        var colorSpaceName = (CGDisplayCopyColorSpace(did).name as String?) ?? "unknown"
        var edr = 1.0
        var potEdr = 1.0

        for screen in screens {
            if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
               num.uint32Value == did {
                maxFps = screen.maximumFramesPerSecond
                if refresh <= 0.1 { refresh = Double(maxFps) }
                if let cs = screen.colorSpace?.localizedName, !cs.isEmpty {
                    colorSpaceName = cs
                }
                edr = round3(Double(screen.maximumExtendedDynamicRangeColorComponentValue))
                potEdr = round3(Double(screen.maximumPotentialExtendedDynamicRangeColorComponentValue))
                break
            }
        }
        if refresh <= 0.1 { refresh = 60.0 }

        out.append(DisplayInfo(
            display_id: did,
            is_main: did == mainId,
            bounds: RectDict(x: round2(b.origin.x), y: round2(b.origin.y), w: round2(b.size.width), h: round2(b.size.height)),
            pixel_width: pw,
            pixel_height: ph,
            scale_factor: scale,
            refresh_hz: round2(refresh),
            max_fps: maxFps,
            color_space: colorSpaceName,
            edr_headroom: edr,
            potential_edr_headroom: potEdr
        ))
    }
    return out
}

func queryWindows(ownerQuery: String = "", targetPid: Int32? = nil) -> ([WinInfo], [ModalInfo]) {
    let q = ownerQuery.lowercased()
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return ([], [])
    }
    var matched: [WinInfo] = []
    var modals: [ModalInfo] = []

    for item in list {
        let owner = (item[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (item[kCGWindowName as String] as? String) ?? ""
        let layer = (item[kCGWindowLayer as String] as? Int) ?? 0
        let pid = Int32((item[kCGWindowOwnerPID as String] as? Int) ?? 0)
        let wid = (item[kCGWindowNumber as String] as? Int) ?? 0
        let alpha = (item[kCGWindowAlpha as String] as? Double) ?? 1.0
        guard let bdict = item[kCGWindowBounds as String] as? [String: Any] else { continue }
        let x = (bdict["X"] as? Double) ?? 0
        let y = (bdict["Y"] as? Double) ?? 0
        let w = (bdict["Width"] as? Double) ?? 0
        let h = (bdict["Height"] as? Double) ?? 0
        if alpha <= 0.01 || w < 20 || h < 20 { continue }

        if suspiciousModalOwners.contains(owner) && w >= 160 && h >= 70 {
            modals.append(ModalInfo(pid: pid, wid: wid, owner: owner, title: title, layer: layer, x: x, y: y, w: w, h: h))
        }

        let pidMatches = targetPid != nil && pid == targetPid!
        let ownerMatches = !q.isEmpty && owner.lowercased().contains(q)
        if (pidMatches || ownerMatches) && layer == 0 && w >= 60 && h >= 40 {
            matched.append(WinInfo(pid: pid, wid: wid, owner: owner, title: title, layer: layer, x: x, y: y, w: w, h: h, alpha: alpha))
        }
    }
    matched.sort { ($0.w * $0.h) > ($1.w * $1.h) }
    return (matched, modals)
}

func resolvePid(pidArg: Int32?, appArg: String?) -> (pid: Int32, name: String)? {
    if let p = pidArg, p > 0 {
        if let app = NSRunningApplication(processIdentifier: p) {
            return (p, app.localizedName ?? app.executableURL?.lastPathComponent ?? "pid-\(p)")
        }
        // Fallback: process may be non-LS binary still alive
        if kill(p, 0) == 0 {
            return (p, appArg ?? "pid-\(p)")
        }
        return nil
    }
    guard let query = appArg, !query.isEmpty else { return nil }
    let q = query.lowercased()
    for app in NSWorkspace.shared.runningApplications {
        let name = (app.localizedName ?? "").lowercased()
        let bid = (app.bundleIdentifier ?? "").lowercased()
        let exe = (app.executableURL?.lastPathComponent ?? "").lowercased()
        if name == q || bid == q || exe == q || name.contains(q) || exe.contains(q) {
            return (app.processIdentifier, app.localizedName ?? app.executableURL?.lastPathComponent ?? query)
        }
    }
    let (wins, _) = queryWindows(ownerQuery: query)
    if let first = wins.first {
        return (first.pid, first.owner)
    }
    return nil
}

// MARK: - Subcommand 1: preflight

struct PreflightReport: Codable {
    let ok: Bool
    let platform: String
    let macos_version: String
    let accessibility_trusted: Bool
    let screen_recording_granted: Bool
    let screencapture_available: Bool
    let screen_capture_kit_available: Bool
    let ready_for_input: Bool
    let ready_for_inspect: Bool
    let ready_for_capture: Bool
    let main_display: DisplayInfo?
    let displays: [DisplayInfo]
    let permission_hints: [String]
    let checked_at: String
}

func cmdPreflight() {
    let axTrusted = AXIsProcessTrusted()
    let scGranted = CGPreflightScreenCaptureAccess()
    let scCli = FileManager.default.isExecutableFile(atPath: "/usr/sbin/screencapture")
    let displays = collectDisplays()
    let mainDisp = displays.first(where: { $0.is_main }) ?? displays.first
    var hints: [String] = []
    if !axTrusted {
        hints.append("Grant Accessibility permission in System Settings > Privacy & Security > Accessibility for your terminal/runner binary (required for AX inspect and CGEvent HID input).")
    }
    if !scGranted {
        hints.append("Grant Screen & System Audio Recording permission in System Settings > Privacy & Security > Screen & System Audio Recording for your terminal/runner binary (required for ScreenCaptureKit / screencapture video capture).")
    }
    let report = PreflightReport(
        ok: true,
        platform: "macos",
        macos_version: ProcessInfo.processInfo.operatingSystemVersionString,
        accessibility_trusted: axTrusted,
        screen_recording_granted: scGranted,
        screencapture_available: scCli,
        screen_capture_kit_available: true,
        ready_for_input: axTrusted,
        ready_for_inspect: axTrusted,
        ready_for_capture: scGranted,
        main_display: mainDisp,
        displays: displays,
        permission_hints: hints,
        checked_at: isoNow()
    )
    emitJSON(report)
}

// MARK: - Subcommand: snapshot

struct SnapshotReport: Codable {
    let ok: Bool
    let captured_at: String
    let frontmost_app: String?
    let frontmost_pid: Int32?
    let main_display: DisplayInfo?
    let windows: [WinInfo]
    let unexpected_modals: [ModalInfo]
}

func cmdSnapshot(_ cli: CLIArgs) {
    let owner = cli.value("--owner")
    let pidVal = cli.optionalValue("--pid").flatMap { Int32($0) }
    let (wins, modals) = queryWindows(ownerQuery: owner, targetPid: pidVal)
    let front = NSWorkspace.shared.frontmostApplication
    let displays = collectDisplays()
    let mainDisp = displays.first(where: { $0.is_main }) ?? displays.first
    emitJSON(SnapshotReport(
        ok: true,
        captured_at: isoNow(),
        frontmost_app: front?.localizedName,
        frontmost_pid: front?.processIdentifier,
        main_display: mainDisp,
        windows: wins,
        unexpected_modals: modals
    ))
}

// MARK: - Subcommand 2: inspect (AXUIElement + Display-P3->sRGB Pixel Sampling + Plan 1B Measurement)

func axCopyAttr(_ el: AXUIElement, _ attr: String) -> AnyObject? {
    var val: AnyObject?
    let err = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    return err == .success ? val : nil
}

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    guard let v = axCopyAttr(el, attr) else { return nil }
    if let s = v as? String { return s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    guard let v = axCopyAttr(el, attr) else { return nil }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    guard let v = axCopyAttr(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let axVal = v as! AXValue
    var pt = CGPoint.zero
    return AXValueGetValue(axVal, .cgPoint, &pt) ? pt : nil
}

func axSize(_ el: AXUIElement, _ attr: String) -> CGSize? {
    guard let v = axCopyAttr(el, attr), CFGetTypeID(v) == AXValueGetTypeID() else { return nil }
    let axVal = v as! AXValue
    var sz = CGSize.zero
    return AXValueGetValue(axVal, .cgSize, &sz) ? sz : nil
}

func normalizeAxRole(_ axRole: String) -> String {
    switch axRole {
    case "AXWindow": return "window"
    case "AXButton", "AXPopUpButton", "AXMenuButton": return "button"
    case "AXStaticText": return "text"
    case "AXTextField", "AXTextArea", "AXComboBox": return "textfield"
    case "AXCheckBox": return "checkbox"
    case "AXRadioButton": return "radio"
    case "AXSlider": return "slider"
    case "AXImage": return "image"
    case "AXToolbar": return "toolbar"
    case "AXScrollArea": return "scrollarea"
    case "AXList": return "list"
    case "AXTable", "AXOutline": return "table"
    case "AXTabGroup": return "tabgroup"
    case "AXGroup", "AXSplitGroup", "AXLayoutArea", "AXSheet", "AXPopover": return "group"
    case "AXLink": return "link"
    case "AXMenu", "AXMenuBar": return "menu"
    case "AXMenuItem": return "menuitem"
    case "AXProgressIndicator", "AXBusyIndicator": return "progress"
    default:
        let stripped = axRole.hasPrefix("AX") ? String(axRole.dropFirst(2)) : axRole
        return stripped.isEmpty ? "unknown" : stripped.lowercased()
    }
}

func sanitizeIdSegment(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return "_" }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
    var out = ""
    for scalar in trimmed.unicodeScalars {
        if allowed.contains(scalar) {
            out.append(Character(scalar))
        } else {
            out.append("_")
        }
    }
    return String(out.prefix(48))
}

func inferFontWeight(fontName: String, ctFont: CTFont?) -> Int {
    if let ct = ctFont {
        let traits = CTFontCopyTraits(ct) as? [CFString: Any]
        if let weightNum = traits?[kCTFontWeightTrait] as? Double {
            // Apple CTFontWeightTrait ranges approx -0.8 (UltraLight) .. 0.0 (Regular) .. +0.62 (Black)
            if weightNum <= -0.55 { return 200 }
            if weightNum <= -0.30 { return 300 }
            if weightNum < 0.15 { return 400 }
            if weightNum < 0.28 { return 500 }
            if weightNum < 0.38 { return 600 }
            if weightNum < 0.50 { return 700 }
            if weightNum < 0.60 { return 800 }
            return 900
        }
    }
    let lower = fontName.lowercased()
    if lower.contains("ultralight") || lower.contains("thin") { return 200 }
    if lower.contains("light") { return 300 }
    if lower.contains("medium") { return 500 }
    if lower.contains("semibold") || lower.contains("demibold") { return 600 }
    if lower.contains("extrabold") || lower.contains("heavy") { return 800 }
    if lower.contains("black") { return 900 }
    if lower.contains("bold") { return 700 }
    return 400
}

func extractAxTextStyle(_ el: AXUIElement) -> [String: [String: Any]] {
    var props: [String: [String: Any]] = [:]
    let textLen = (axCopyAttr(el, kAXNumberOfCharactersAttribute) as? Int) ?? (axString(el, kAXValueAttribute)?.count ?? 0)
    guard textLen > 0 else { return props }
    var range = CFRange(location: 0, length: min(textLen, 64))
    guard let axRange = AXValueCreate(.cfRange, &range) else { return props }
    var attrVal: AnyObject?
    let err = AXUIElementCopyParameterizedAttributeValue(
        el,
        kAXAttributedStringForRangeParameterizedAttribute as CFString,
        axRange,
        &attrVal
    )
    guard err == .success, let nsAttr = attrVal as? NSAttributedString, nsAttr.length > 0 else {
        return props
    }
    let attrs = nsAttr.attributes(at: 0, effectiveRange: nil)
    for (key, value) in attrs {
        let k = key.rawValue
        if k == "AXFont", let fontDict = value as? [String: Any] {
            let fontName = (fontDict["AXFontName"] as? String) ?? ""
            let fontFamily = (fontDict["AXFontFamily"] as? String) ?? fontName
            if !fontFamily.isEmpty {
                props["font_family"] = ["value": fontFamily, "how": "ax"]
            }
            if let fontSize = fontDict["AXFontSize"] as? Double, fontSize > 0 {
                props["font_size"] = ["value": round2(fontSize), "how": "ax"]
            } else if let fontSizeNum = fontDict["AXFontSize"] as? NSNumber, fontSizeNum.doubleValue > 0 {
                props["font_size"] = ["value": round2(fontSizeNum.doubleValue), "how": "ax"]
            }
            if !fontName.isEmpty {
                let sz = (fontDict["AXFontSize"] as? Double) ?? 13.0
                let ct = CTFontCreateWithName(fontName as CFString, CGFloat(sz), nil)
                let weight = inferFontWeight(fontName: fontName, ctFont: ct)
                props["font_weight"] = ["value": weight, "how": "ax"]
            }
        } else if k == "AXForegroundColor" {
            let obj = value as AnyObject
            if CFGetTypeID(obj) == CGColor.typeID {
                let cg = obj as! CGColor
                if let hex = cgColorToSRGBHex(cg) {
                    props["text_colour"] = ["value": hex, "how": "ax"]
                }
            }
        } else if k == "AXBackgroundColor" {
            let obj = value as AnyObject
            if CFGetTypeID(obj) == CGColor.typeID {
                let cg = obj as! CGColor
                if let hex = cgColorToSRGBHex(cg) {
                    props["fill"] = ["value": hex, "how": "ax"]
                }
            }
        }
    }
    return props
}

func cmdInspect(_ cli: CLIArgs) {
    let pidArg = cli.optionalValue("--pid").flatMap { Int32($0) }
    let appArg = cli.optionalValue("--app")
    let screenId = cli.value("--screen", default: "main")
    let variantId = cli.value("--variant", default: "light")
    let screenshotPath = cli.optionalValue("--screenshot")
    let debugJsonPath = cli.optionalValue("--debug-json")
    let outPath = cli.optionalValue("--out")
    let evidenceArg = cli.optionalValue("--evidence")
    let maxDepth = cli.intValue("--max-depth", default: 12)
    let timeoutSec = cli.doubleValue("--timeout", default: 2.0)

    if pidArg == nil && (appArg == nil || appArg!.isEmpty) && debugJsonPath == nil {
        failJSON("invalid_arguments", message: "inspect requires --pid <pid>, --app <name>, or --debug-json <path>")
    }

    let bitmap: SRGBBitmap? = screenshotPath.flatMap { SRGBBitmap.load(fromFile: $0) }

    // Load optional Tier 2 debug dump
    var debugByIdentifier: [String: [String: Any]] = [:]
    var debugElementsFallback: [[String: Any]] = []
    if let dbgPath = debugJsonPath,
       let data = try? Data(contentsOf: URL(fileURLWithPath: dbgPath)),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let els = obj["elements"] as? [[String: Any]] {
        debugElementsFallback = els
        for e in els {
            if let ident = e["identifier"] as? String, !ident.isEmpty {
                debugByIdentifier[ident] = e
            } else if let eid = e["id"] as? String, !eid.isEmpty {
                debugByIdentifier[eid] = e
            }
        }
    }

    var axElements: [[String: Any]] = []
    var axMetaElements: [[String: Any]] = []
    var windowFrames: [[String: Any]] = []
    var resolvedPid: Int32 = pidArg ?? 0
    var resolvedName: String = appArg ?? ""
    var blockedReason: String? = nil

    if pidArg != nil || (appArg != nil && !appArg!.isEmpty) {
        if let res = resolvePid(pidArg: pidArg, appArg: appArg) {
            resolvedPid = res.pid
            resolvedName = res.name
        } else if debugElementsFallback.isEmpty {
            failJSON("app_not_found", message: "Target process not found for inspect")
        }

        let (cgWins, _) = queryWindows(ownerQuery: resolvedName, targetPid: resolvedPid > 0 ? resolvedPid : nil)
        for w in cgWins {
            windowFrames.append(["wid": w.wid, "title": w.title, "x": round2(w.x), "y": round2(w.y), "w": round2(w.w), "h": round2(w.h)])
        }

        if resolvedPid > 0 {
            if !AXIsProcessTrusted() {
                if debugElementsFallback.isEmpty {
                    blockedReason = "accessibility_permission_required"
                }
            } else {
                let appRef = AXUIElementCreateApplication(resolvedPid)
                AXUIElementSetMessagingTimeout(appRef, Float(timeoutSec))
                // Wake up lazy Chromium/Electron/WebView AX trees best-effort
                AXUIElementSetAttributeValue(appRef, "AXManualAccessibility" as CFString, kCFBooleanTrue)
                AXUIElementSetAttributeValue(appRef, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)

                var windowsVal: AnyObject?
                let wErr = AXUIElementCopyAttributeValue(appRef, kAXWindowsAttribute as CFString, &windowsVal)
                if wErr == .cannotComplete {
                    blockedReason = "ax_timeout_or_unresponsive"
                } else if let axWindows = windowsVal as? [AXUIElement], !axWindows.isEmpty {
                    var usedIds = Set<String>()
                    let primaryWinOrigin: CGPoint = axPoint(axWindows[0], kAXPositionAttribute) ?? .zero
                    let primaryWinSize: CGSize = axSize(axWindows[0], kAXSizeAttribute) ?? .zero
                    let bitmapScaleX: Double = (bitmap != nil && primaryWinSize.width > 0) ? Double(bitmap!.width) / Double(primaryWinSize.width) : 1.0
                    let bitmapScaleY: Double = (bitmap != nil && primaryWinSize.height > 0) ? Double(bitmap!.height) / Double(primaryWinSize.height) : 1.0

                    func walk(_ el: AXUIElement, parentId: String?, pathSegments: [Int], depth: Int) {
                        if depth > maxDepth || axElements.count >= 600 { return }
                        let rawRole = axString(el, kAXRoleAttribute) ?? "AXUnknown"
                        let role = normalizeAxRole(rawRole)
                        let subrole = axString(el, kAXSubroleAttribute) ?? ""
                        let ident = axString(el, kAXIdentifierAttribute) ?? ""
                        let title = axString(el, kAXTitleAttribute) ?? ""
                        let desc = axString(el, kAXDescriptionAttribute) ?? ""
                        let valStr = axString(el, kAXValueAttribute) ?? ""
                        let enabled = axBool(el, kAXEnabledAttribute) ?? true
                        let focused = axBool(el, kAXFocusedAttribute) ?? false

                        guard let pos = axPoint(el, kAXPositionAttribute),
                              let sz = axSize(el, kAXSizeAttribute),
                              sz.width >= 0, sz.height >= 0 else {
                            // Still walk children if container has no frame
                            if let children = axCopyAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                                for (idx, child) in children.enumerated() {
                                    walk(child, parentId: parentId, pathSegments: pathSegments + [idx], depth: depth + 1)
                                }
                            }
                            return
                        }

                        let pathStr = pathSegments.map(String.init).joined(separator: ".")
                        let identSeg = sanitizeIdSegment(ident.isEmpty ? (title.isEmpty ? subrole : title) : ident)
                        var elemId = "\(role):\(identSeg):\(pathStr)"
                        var suffix = 1
                        while usedIds.contains(elemId) {
                            elemId = "\(role):\(identSeg):\(pathStr)_\(suffix)"
                            suffix += 1
                        }
                        usedIds.insert(elemId)

                        let labelCandidate = !title.isEmpty ? title : (!desc.isEmpty ? desc : (role == "text" ? valStr : ""))
                        var props = extractAxTextStyle(el)

                        // Merge Tier 2 debug properties if matching identifier exists
                        var component: String? = nil
                        if !ident.isEmpty, let dbg = debugByIdentifier[ident] {
                            if let comp = dbg["component"] as? String, !comp.isEmpty { component = comp }
                            if let dbgProps = dbg["props"] as? [String: [String: Any]] {
                                for (pk, pv) in dbgProps {
                                    props[pk] = pv
                                }
                            }
                        }

                        // Tier 3 Display-P3 -> sRGB pixel sampling when screenshot is available
                        if let bmp = bitmap, sz.width >= 10, sz.height >= 10 {
                            let relX = (Double(pos.x) - Double(primaryWinOrigin.x)) * bitmapScaleX
                            let relY = (Double(pos.y) - Double(primaryWinOrigin.y)) * bitmapScaleY
                            let relW = Double(sz.width) * bitmapScaleX
                            let relH = Double(sz.height) * bitmapScaleY
                            let pxRect = CGRect(x: relX, y: relY, width: relW, height: relH)
                            let inset = max(4.0, min(relW, relH) * 0.15)
                            if let med = bmp.medianColor(in: pxRect, inset: inset) {
                                if props["fill"] == nil {
                                    props["fill"] = ["value": med.hex, "how": "pixels"]
                                }
                                if props["border_colour"] == nil,
                                   let bHex = bmp.borderColor(in: pxRect, interior: (med.r, med.g, med.b)) {
                                    props["border_colour"] = ["value": bHex, "how": "pixels"]
                                }
                            }
                        }

                        var entry: [String: Any] = [
                            "id": elemId,
                            "role": role,
                            "frame": [
                                "x": round2(Double(pos.x)),
                                "y": round2(Double(pos.y)),
                                "w": round2(Double(sz.width)),
                                "h": round2(Double(sz.height)),
                            ],
                        ]
                        if let comp = component { entry["component"] = comp }
                        if !labelCandidate.isEmpty { entry["label"] = labelCandidate }
                        if let pid = parentId { entry["parent"] = pid }
                        if !props.isEmpty { entry["props"] = props }
                        axElements.append(entry)

                        axMetaElements.append([
                            "id": elemId,
                            "ax_role": rawRole,
                            "ax_subrole": subrole,
                            "ax_identifier": ident,
                            "title": title,
                            "description": desc,
                            "value": valStr,
                            "enabled": enabled,
                            "focused": focused,
                        ])

                        if let children = axCopyAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
                            for (idx, child) in children.enumerated() {
                                walk(child, parentId: elemId, pathSegments: pathSegments + [idx], depth: depth + 1)
                            }
                        }
                    }

                    for (wIdx, win) in axWindows.enumerated() {
                        walk(win, parentId: nil, pathSegments: [wIdx], depth: 0)
                    }
                }
            }
        }
    }

    // If AX yielded no elements (e.g. headless/no-TCC mode) but --debug-json was provided, use debug elements + pixel sampling!
    if axElements.isEmpty && !debugElementsFallback.isEmpty {
        blockedReason = nil
        let rootFrame = (debugElementsFallback.first?["frame"] as? [String: Any])
        let winX = (rootFrame?["x"] as? Double) ?? 0.0
        let winY = (rootFrame?["y"] as? Double) ?? 0.0
        let winW = (rootFrame?["w"] as? Double) ?? 0.0
        let winH = (rootFrame?["h"] as? Double) ?? 0.0
        let scaleX = (bitmap != nil && winW > 0) ? Double(bitmap!.width) / winW : 1.0
        let scaleY = (bitmap != nil && winH > 0) ? Double(bitmap!.height) / winH : 1.0

        for dbg in debugElementsFallback {
            guard let eid = dbg["id"] as? String,
                  let role = dbg["role"] as? String,
                  let fr = dbg["frame"] as? [String: Any],
                  let x = (fr["x"] as? NSNumber)?.doubleValue,
                  let y = (fr["y"] as? NSNumber)?.doubleValue,
                  let w = (fr["w"] as? NSNumber)?.doubleValue,
                  let h = (fr["h"] as? NSNumber)?.doubleValue else { continue }
            var props = (dbg["props"] as? [String: [String: Any]]) ?? [:]
            if let bmp = bitmap, w >= 10, h >= 10 {
                let pxRect = CGRect(x: (x - winX) * scaleX, y: (y - winY) * scaleY, width: w * scaleX, height: h * scaleY)
                let inset = max(4.0, min(pxRect.width, pxRect.height) * 0.15)
                if let med = bmp.medianColor(in: pxRect, inset: inset) {
                    if props["fill"] == nil {
                        props["fill"] = ["value": med.hex, "how": "pixels"]
                    }
                    if props["border_colour"] == nil,
                       let bHex = bmp.borderColor(in: pxRect, interior: (med.r, med.g, med.b)) {
                        props["border_colour"] = ["value": bHex, "how": "pixels"]
                    }
                }
            }
            var entry: [String: Any] = [
                "id": eid,
                "role": role,
                "frame": ["x": round2(x), "y": round2(y), "w": round2(w), "h": round2(h)],
            ]
            if let comp = dbg["component"] as? String, !comp.isEmpty { entry["component"] = comp }
            if let lbl = dbg["label"] as? String, !lbl.isEmpty { entry["label"] = lbl }
            if let par = dbg["parent"] as? String, !par.isEmpty { entry["parent"] = par }
            if !props.isEmpty { entry["props"] = props }
            axElements.append(entry)
        }
    }

    var evidenceList: [String] = []
    if let ev = evidenceArg, !ev.isEmpty {
        evidenceList.append(ev)
    } else if let sp = screenshotPath, !sp.isEmpty {
        evidenceList.append(URL(fileURLWithPath: sp).lastPathComponent)
    }

    var measurement: [String: Any] = [
        "screen": screenId,
        "variant": variantId,
        "elements": axElements,
        "evidence": evidenceList,
    ]
    if axElements.isEmpty {
        measurement["blocked"] = blockedReason ?? "no_visible_elements"
    }

    if let out = outPath, !out.isEmpty {
        emitRawJSON(measurement, to: out)
    }

    let response: [String: Any] = [
        "ok": true,
        "pid": resolvedPid,
        "app": resolvedName,
        "element_count": axElements.count,
        "screenshot_color_space": bitmap?.sourceColorSpace ?? "none",
        "window_frames": windowFrames,
        "ax_metadata": axMetaElements,
        "measurement": measurement,
        "out": outPath ?? "",
    ]
    emitRawJSON(response)
}

// MARK: - Subcommand 3: input (Real HID via CGEvent)

let keyNameMap: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
    "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
    "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
    "return": 36, "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
    ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
    "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
    "left": 123, "right": 124, "down": 125, "up": 126,
    "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98,
    "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

func parseModifierFlags(_ names: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for n in names {
        switch n.lowercased().trimmingCharacters(in: .whitespaces) {
        case "cmd", "command", "meta", "super": flags.insert(.maskCommand)
        case "shift": flags.insert(.maskShift)
        case "alt", "option", "opt": flags.insert(.maskAlternate)
        case "ctrl", "control": flags.insert(.maskControl)
        default: break
        }
    }
    return flags
}

func makeHidSource() -> CGEventSource? {
    return CGEventSource(stateID: .hidSystemState)
}

func postMouseEvent(
    _ type: CGEventType,
    x: Double,
    y: Double,
    button: CGMouseButton = .left,
    dx: Int64 = 0,
    dy: Int64 = 0,
    clickState: Int64? = nil,
    source: CGEventSource?
) {
    let pt = CGPoint(x: x, y: y)
    guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: pt, mouseButton: button) else { return }
    if dx != 0 || dy != 0 {
        ev.setIntegerValueField(.mouseEventDeltaX, value: dx)
        ev.setIntegerValueField(.mouseEventDeltaY, value: dy)
    }
    if let cs = clickState {
        ev.setIntegerValueField(.mouseEventClickState, value: cs)
    }
    ev.post(tap: .cghidEventTap)
}

func performSmoothDrag(
    x1: Double, y1: Double,
    x2: Double, y2: Double,
    steps: Int,
    durationMs: Double,
    holdMs: Double,
    source: CGEventSource?
) {
    // 60-80Hz smooth drag (12.5-16.7ms interval) to avoid WindowServer Mach IPC drops
    let n = max(4, steps)
    let rawStepUs = (durationMs * 1000.0) / Double(n)
    let stepUs = UInt32(max(12_500.0, min(50_000.0, rawStepUs)))
    let safeHoldUs = UInt32(max(50_000.0, holdMs * 1000.0))

    postMouseEvent(.mouseMoved, x: x1, y: y1, source: source)
    usleep(40_000)
    postMouseEvent(.leftMouseDown, x: x1, y: y1, clickState: 1, source: source)
    usleep(safeHoldUs)

    var prevX = x1
    var prevY = y1
    for i in 1...n {
        let u = Double(i) / Double(n)
        let cx = x1 + (x2 - x1) * u
        let cy = y1 + (y2 - y1) * u
        let dx = Int64((cx - prevX).rounded())
        let dy = Int64((cy - prevY).rounded())
        postMouseEvent(.leftMouseDragged, x: cx, y: cy, dx: dx, dy: dy, source: source)
        prevX = cx
        prevY = cy
        usleep(stepUs)
    }
    usleep(30_000)
    postMouseEvent(.leftMouseUp, x: x2, y: y2, clickState: 1, source: source)
}

func postKeyCode(_ code: CGKeyCode, flags: CGEventFlags = [], source: CGEventSource?) {
    if let down = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true) {
        down.flags = flags
        down.post(tap: .cghidEventTap)
    }
    usleep(30_000)
    if let up = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false) {
        up.flags = flags
        up.post(tap: .cghidEventTap)
    }
}

func postUnicodeText(_ text: String, source: CGEventSource?) {
    for scalar in text.utf16 {
        var ch = scalar
        if let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true) {
            down.keyboardSetUnicodeString(stringLength: 1, unicodeString: &ch)
            down.post(tap: .cghidEventTap)
        }
        usleep(12_000)
        if let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) {
            up.keyboardSetUnicodeString(stringLength: 1, unicodeString: &ch)
            up.post(tap: .cghidEventTap)
        }
        usleep(12_000)
    }
}

func cmdInput(_ cli: CLIArgs) {
    guard cli.raw.count >= 3 else {
        failJSON("invalid_arguments", message: "Usage: mqa-macos-driver input <click|double-click|move|drag|key|shortcut|scroll|script> ...")
    }
    let action = cli.raw[2]
    let dryRun = cli.hasFlag("--dry-run")
    if !dryRun && !AXIsProcessTrusted() {
        failJSON(
            "accessibility_permission_required",
            message: "Accessibility permission is not granted. Enable it in System Settings > Privacy & Security > Accessibility.",
            extra: ["action": action],
            exitCode: 2
        )
    }

    let pos = cli.positionalArgs(startingAt: 3)
    let source = dryRun ? nil : makeHidSource()

    switch action {
    case "click", "double-click":
        guard pos.count >= 2, let x = Double(pos[0]), let y = Double(pos[1]) else {
            failJSON("invalid_arguments", message: "\(action) requires <x> <y>")
        }
        let isRight = cli.value("--button", default: "left").lowercased() == "right"
        let btn: CGMouseButton = isRight ? .right : .left
        let downType: CGEventType = isRight ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = isRight ? .rightMouseUp : .leftMouseUp
        let waitAfterMs = cli.doubleValue("--wait-after-ms", default: 120.0)
        if !dryRun {
            postMouseEvent(.mouseMoved, x: x, y: y, source: source)
            usleep(40_000)
            postMouseEvent(downType, x: x, y: y, button: btn, clickState: 1, source: source)
            usleep(35_000)
            postMouseEvent(upType, x: x, y: y, button: btn, clickState: 1, source: source)
            if action == "double-click" {
                usleep(45_000)
                postMouseEvent(downType, x: x, y: y, button: btn, clickState: 2, source: source)
                usleep(35_000)
                postMouseEvent(upType, x: x, y: y, button: btn, clickState: 2, source: source)
            }
            if waitAfterMs > 0 { usleep(UInt32(waitAfterMs * 1000.0)) }
        }
        emitRawJSON(["ok": true, "action": action, "x": x, "y": y, "dry_run": dryRun])

    case "move":
        guard pos.count >= 2, let x = Double(pos[0]), let y = Double(pos[1]) else {
            failJSON("invalid_arguments", message: "move requires <x> <y>")
        }
        if !dryRun {
            postMouseEvent(.mouseMoved, x: x, y: y, source: source)
        }
        emitRawJSON(["ok": true, "action": "move", "x": x, "y": y, "dry_run": dryRun])

    case "drag":
        guard pos.count >= 4,
              let x1 = Double(pos[0]), let y1 = Double(pos[1]),
              let x2 = Double(pos[2]), let y2 = Double(pos[3]) else {
            failJSON("invalid_arguments", message: "drag requires <x1> <y1> <x2> <y2>")
        }
        let steps = cli.intValue("--steps", default: 20)
        let durMs = cli.doubleValue("--duration-ms", default: max(300.0, Double(steps) * 15.0))
        let holdMs = cli.doubleValue("--hold-ms", default: 60.0)
        if !dryRun {
            performSmoothDrag(x1: x1, y1: y1, x2: x2, y2: y2, steps: steps, durationMs: durMs, holdMs: holdMs, source: source)
        }
        emitRawJSON(["ok": true, "action": "drag", "from": [x1, y1], "to": [x2, y2], "steps": steps, "dry_run": dryRun])

    case "key":
        guard pos.count >= 1 else {
            failJSON("invalid_arguments", message: "key requires <keycode|keyname|text>")
        }
        let token = pos[0]
        if !dryRun {
            if let num = UInt16(token) {
                postKeyCode(CGKeyCode(num), source: source)
            } else if let mapped = keyNameMap[token.lowercased()] {
                postKeyCode(mapped, source: source)
            } else {
                postUnicodeText(token, source: source)
            }
        }
        emitRawJSON(["ok": true, "action": "key", "input": token, "dry_run": dryRun])

    case "shortcut":
        guard pos.count >= 1 else {
            failJSON("invalid_arguments", message: "shortcut requires <combo> (e.g. cmd+o)")
        }
        let combo = pos[0]
        let parts = combo.split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces).lowercased() }
        guard let keyPart = parts.last else {
            failJSON("invalid_arguments", message: "Invalid shortcut combo: \(combo)")
        }
        let mods = Array(parts.dropLast())
        let flags = parseModifierFlags(mods)
        guard let code = UInt16(keyPart).map({ CGKeyCode($0) }) ?? keyNameMap[keyPart] else {
            failJSON("invalid_arguments", message: "Unknown key in shortcut: \(keyPart)")
        }
        if !dryRun {
            postKeyCode(code, flags: flags, source: source)
        }
        emitRawJSON(["ok": true, "action": "shortcut", "combo": combo, "modifiers": mods, "keycode": Int(code), "dry_run": dryRun])

    case "scroll":
        guard pos.count >= 2, let dx = Int32(pos[0]), let dy = Int32(pos[1]) else {
            failJSON("invalid_arguments", message: "scroll requires <dx> <dy>")
        }
        if !dryRun {
            if let xs = cli.optionalValue("--x"), let ys = cli.optionalValue("--y"),
               let x = Double(xs), let y = Double(ys) {
                postMouseEvent(.mouseMoved, x: x, y: y, source: source)
                usleep(25_000)
            }
            if let ev = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
                ev.post(tap: .cghidEventTap)
            }
        }
        emitRawJSON(["ok": true, "action": "scroll", "dx": Int(dx), "dy": Int(dy), "dry_run": dryRun])

    case "script":
        guard pos.count >= 1 else {
            failJSON("invalid_arguments", message: "script requires <json-path>")
        }
        let scriptPath = pos[0]
        let owner = cli.value("--owner")
        let pidVal = cli.optionalValue("--pid").flatMap { Int32($0) }
        let logOut = cli.optionalValue("--log-out")
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: scriptPath)),
              let steps = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            failJSON("invalid_script", message: "Could not read gesture JSON array from \(scriptPath)")
        }
        let t0 = Date()
        var logs: [[String: Any]] = []
        for (idx, step) in steps.enumerated() {
            let kind = (step["type"] as? String) ?? ""
            let label = (step["label"] as? String) ?? kind
            let expectChange = (step["expect_visual_change"] as? Bool) ?? (kind == "drag")
            let tStart = Date().timeIntervalSince(t0)

            func resolveXY(_ arr: [Double], relative: Bool) -> (Double, Double)? {
                guard arr.count == 2 else { return nil }
                if !relative { return (arr[0], arr[1]) }
                let (wins, _) = queryWindows(ownerQuery: owner, targetPid: pidVal)
                guard let b = wins.first else { return nil }
                return (b.x + b.w * arr[0], b.y + b.h * arr[1])
            }
            let isRel = (step["relative"] as? Bool) ?? true

            if !dryRun {
                switch kind {
                case "wait":
                    let ms = (step["ms"] as? Double) ?? 300.0
                    usleep(UInt32(max(0, ms * 1000.0)))
                case "click":
                    if let p = step["pos"] as? [Double], let (px, py) = resolveXY(p, relative: isRel) {
                        postMouseEvent(.mouseMoved, x: px, y: py, source: source)
                        usleep(40_000)
                        postMouseEvent(.leftMouseDown, x: px, y: py, clickState: 1, source: source)
                        usleep(40_000)
                        postMouseEvent(.leftMouseUp, x: px, y: py, clickState: 1, source: source)
                        let after = (step["wait_after_ms"] as? Double) ?? 200.0
                        usleep(UInt32(max(0, after * 1000.0)))
                    }
                case "hover", "hover_dwell":
                    if let p = step["pos"] as? [Double], let (px, py) = resolveXY(p, relative: isRel) {
                        postMouseEvent(.mouseMoved, x: px, y: py, source: source)
                        let dur = (step["duration_ms"] as? Double) ?? 900.0
                        usleep(UInt32(max(0, dur * 1000.0)))
                    }
                case "drag":
                    if let f = step["from"] as? [Double], let t = step["to"] as? [Double],
                       let (x1, y1) = resolveXY(f, relative: isRel),
                       let (x2, y2) = resolveXY(t, relative: isRel) {
                        let st = (step["steps"] as? Int) ?? 24
                        let dur = (step["duration_ms"] as? Double) ?? 500.0
                        let hold = (step["hold_ms"] as? Double) ?? 60.0
                        performSmoothDrag(x1: x1, y1: y1, x2: x2, y2: y2, steps: st, durationMs: dur, holdMs: hold, source: source)
                        let after = (step["wait_after_ms"] as? Double) ?? 250.0
                        usleep(UInt32(max(0, after * 1000.0)))
                    }
                case "key":
                    if let keyName = step["key"] as? String {
                        let mods = (step["modifiers"] as? [String]) ?? []
                        if let mapped = keyNameMap[keyName.lowercased()] {
                            postKeyCode(mapped, flags: parseModifierFlags(mods), source: source)
                        } else {
                            postUnicodeText(keyName, source: source)
                        }
                    } else if let code = step["keycode"] as? Int {
                        let mods = (step["modifiers"] as? [String]) ?? []
                        postKeyCode(CGKeyCode(code), flags: parseModifierFlags(mods), source: source)
                    }
                    let after = (step["wait_after_ms"] as? Double) ?? 200.0
                    usleep(UInt32(max(0, after * 1000.0)))
                case "scroll":
                    let dx = Int32((step["dx"] as? Int) ?? 0)
                    let dy = Int32((step["dy"] as? Int) ?? -60)
                    if let ev = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0) {
                        ev.post(tap: .cghidEventTap)
                    }
                    let after = (step["wait_after_ms"] as? Double) ?? 200.0
                    usleep(UInt32(max(0, after * 1000.0)))
                default:
                    break
                }
            }
            let tEnd = Date().timeIntervalSince(t0)
            if kind != "wait" {
                logs.append([
                    "index": idx,
                    "type": kind,
                    "label": label,
                    "t_start": round3(tStart),
                    "t_end": round3(tEnd),
                    "expect_visual_change": expectChange,
                ])
            }
        }
        if let out = logOut, !out.isEmpty {
            emitRawJSON(logs, to: out)
        }
        emitRawJSON(["ok": true, "action": "script", "executed": logs.count, "events": logs, "dry_run": dryRun])

    default:
        failJSON("unknown_input_action", message: "Unknown input action: \(action)")
    }
}

// MARK: - 40 Hz OS Sentinel (Windows, Modals, Display Modesets, EDR Headroom)

struct DisplayModesetEvent: Codable {
    let t: Double
    let from_hz: Double
    let to_hz: Double
    let width: Int
    let height: Int
    let pixel_width: Int
    let pixel_height: Int
}

struct EdrHeadroomSummary: Codable {
    let initial: Double
    let min: Double
    let max: Double
    let final: Double
    let transitions: Int
}

struct FrameDelta: Codable {
    let dx: Double
    let dy: Double
    let dw: Double
    let dh: Double
}

struct SentinelSummary: Codable {
    let owner_query: String
    let duration_sec: Double
    let hz: Double
    let total_ticks: Int
    let first_seen_tick: Int
    let zero_window_ticks: Int
    let unexpected_modal_ticks: Int
    let display_modeset_count: Int
    let drag_miss_count: Int
    let initial_display_refresh_hz: Double
    let final_display_refresh_hz: Double
    let display_modeset_events: [DisplayModesetEvent]
    let edr_headroom: EdrHeadroomSummary
    let max_frame_delta: FrameDelta
    let observed_pids: [Int32]
    let unexpected_modals_summary: [String]
    let initial_bounds: [Double]?
    let final_bounds: [Double]?
    let window_bounds: RectDict?
    let roi: [String: AnyCodable]?
}

// Lightweight AnyCodable for flexible JSON output
struct AnyCodable: Codable {
    let value: Any
    init(_ value: Any) { self.value = value }
    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let v = try? c.decode(Double.self) { value = v }
        else if let v = try? c.decode(Int.self) { value = v }
        else if let v = try? c.decode(Bool.self) { value = v }
        else if let v = try? c.decode(String.self) { value = v }
        else if let v = try? c.decode([AnyCodable].self) { value = v.map { $0.value } }
        else if let v = try? c.decode([String: AnyCodable].self) { value = v.mapValues { $0.value } }
        else { value = NSNull() }
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch value {
        case let v as Int: try c.encode(v)
        case let v as Double: try c.encode(v)
        case let v as Bool: try c.encode(v)
        case let v as String: try c.encode(v)
        case let v as [Double]: try c.encode(v)
        case let v as [Int]: try c.encode(v)
        case let v as [String]: try c.encode(v)
        case let v as [Any]: try c.encode(v.map { AnyCodable($0) })
        case let v as [String: Any]: try c.encode(v.mapValues { AnyCodable($0) })
        default: try c.encodeNil()
        }
    }
}

final class ReconfigCounterBox: @unchecked Sendable {
    let lock = NSLock()
    var count: Int = 0
    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }
    func read() -> Int {
        lock.lock()
        let v = count
        lock.unlock()
        return v
    }
}

let displayReconfigCallback: CGDisplayReconfigurationCallBack = { _, flags, userInfo in
    if flags.contains(.setModeFlag) || flags.contains(.beginConfigurationFlag) {
        if let ptr = userInfo {
            let box = Unmanaged<ReconfigCounterBox>.fromOpaque(ptr).takeUnretainedValue()
            box.increment()
        }
    }
}

final class SentinelRunner: @unchecked Sendable {
    let owner: String
    let targetPid: Int32?
    let hz: Double
    let displayId: CGDirectDisplayID
    private let stopLock = NSLock()
    private var shouldStop = false

    init(owner: String, targetPid: Int32?, hz: Double, displayId: CGDirectDisplayID = CGMainDisplayID()) {
        self.owner = owner
        self.targetPid = targetPid
        self.hz = max(1.0, hz)
        self.displayId = displayId
    }

    func requestStop() {
        stopLock.lock()
        shouldStop = true
        stopLock.unlock()
    }

    private func isStopped() -> Bool {
        stopLock.lock()
        let v = shouldStop
        stopLock.unlock()
        return v
    }

    func run(maxDuration: Double) -> SentinelSummary {
        let intervalUs = UInt32(max(5_000, Int(1_000_000.0 / hz)))
        let start = Date()
        var tick = 0
        var firstSeenTick = -1
        var zeroTicks = 0
        var modalTicks = 0
        var pids = Set<Int32>()
        var modalKeys = Set<String>()
        var prevBounds: WinInfo? = nil
        var initialBounds: [Double]? = nil
        var finalBounds: [Double]? = nil
        var maxDx = 0.0, maxDy = 0.0, maxDw = 0.0, maxDh = 0.0

        let reconfigBox = ReconfigCounterBox()
        let boxPtr = Unmanaged.passUnretained(reconfigBox).toOpaque()
        CGDisplayRegisterReconfigurationCallback(displayReconfigCallback, boxPtr)
        defer { CGDisplayRemoveReconfigurationCallback(displayReconfigCallback, boxPtr) }

        func queryMode() -> (hz: Double, w: Int, h: Int, pw: Int, ph: Int) {
            guard let m = CGDisplayCopyDisplayMode(displayId) else { return (60.0, 0, 0, 0, 0) }
            let r = m.refreshRate > 0.1 ? m.refreshRate : Double(NSScreen.main?.maximumFramesPerSecond ?? 60)
            return (r, m.width, m.height, m.pixelWidth, m.pixelHeight)
        }

        func queryEdr() -> Double {
            return round3(Double(NSScreen.main?.maximumExtendedDynamicRangeColorComponentValue ?? 1.0))
        }

        let initMode = queryMode()
        var prevMode = initMode
        var modesetEvents: [DisplayModesetEvent] = []

        let initEdr = queryEdr()
        var prevEdr = initEdr
        var minEdr = initEdr
        var maxEdr = initEdr
        var edrTransitions = 0

        let dispBounds = CGDisplayBounds(displayId)

        while true {
            let elapsed = Date().timeIntervalSince(start)
            if (elapsed >= maxDuration && tick > 0) || isStopped() { break }

            let curMode = queryMode()
            if curMode.w > 0 && prevMode.w > 0 &&
               (abs(curMode.hz - prevMode.hz) > 0.1 || curMode.w != prevMode.w || curMode.h != prevMode.h ||
                curMode.pw != prevMode.pw || curMode.ph != prevMode.ph) {
                modesetEvents.append(DisplayModesetEvent(
                    t: round3(elapsed),
                    from_hz: round2(prevMode.hz),
                    to_hz: round2(curMode.hz),
                    width: curMode.w,
                    height: curMode.h,
                    pixel_width: curMode.pw,
                    pixel_height: curMode.ph
                ))
                prevMode = curMode
            }

            if tick % 4 == 0 {
                let curEdr = queryEdr()
                minEdr = Swift.min(minEdr, curEdr)
                maxEdr = Swift.max(maxEdr, curEdr)
                if abs(curEdr - prevEdr) >= 0.05 {
                    edrTransitions += 1
                    prevEdr = curEdr
                }
            }

            let (wins, modals) = queryWindows(ownerQuery: owner, targetPid: targetPid)
            if !wins.isEmpty {
                if firstSeenTick < 0 { firstSeenTick = tick }
                for w in wins { pids.insert(w.pid) }
                let primary = wins[0]
                if initialBounds == nil { initialBounds = [primary.x, primary.y, primary.w, primary.h] }
                finalBounds = [primary.x, primary.y, primary.w, primary.h]
                if let prev = prevBounds {
                    maxDx = Swift.max(maxDx, abs(primary.x - prev.x))
                    maxDy = Swift.max(maxDy, abs(primary.y - prev.y))
                    maxDw = Swift.max(maxDw, abs(primary.w - prev.w))
                    maxDh = Swift.max(maxDh, abs(primary.h - prev.h))
                }
                prevBounds = primary
            } else if firstSeenTick >= 0 {
                zeroTicks += 1
            }

            if !modals.isEmpty {
                modalTicks += 1
                for m in modals {
                    modalKeys.insert("\(m.owner):\(m.title)@L\(m.layer)")
                }
            }

            tick += 1
            usleep(intervalUs)
        }

        let elapsedFinal = round3(Date().timeIntervalSince(start))
        let totalModesets = Swift.max(modesetEvents.count, reconfigBox.read())
        var winRect: RectDict? = nil
        var roiObj: [String: AnyCodable]? = nil
        if let b = finalBounds ?? initialBounds, b.count == 4 {
            winRect = RectDict(x: round2(b[0]), y: round2(b[1]), w: round2(b[2]), h: round2(b[3]))
            if dispBounds.width > 0 && dispBounds.height > 0 {
                let nx = Swift.max(0.0, Swift.min(1.0, (b[0] - dispBounds.origin.x) / dispBounds.width))
                let ny = Swift.max(0.0, Swift.min(1.0, (b[1] - dispBounds.origin.y) / dispBounds.height))
                let nw = Swift.max(0.0, Swift.min(1.0 - nx, b[2] / dispBounds.width))
                let nh = Swift.max(0.0, Swift.min(1.0 - ny, b[3] / dispBounds.height))
                roiObj = [
                    "x": AnyCodable(round2(b[0])),
                    "y": AnyCodable(round2(b[1])),
                    "w": AnyCodable(round2(b[2])),
                    "h": AnyCodable(round2(b[3])),
                    "normalized": AnyCodable([round3(nx), round3(ny), round3(nw), round3(nh)]),
                ]
            }
        }

        return SentinelSummary(
            owner_query: owner,
            duration_sec: elapsedFinal,
            hz: hz,
            total_ticks: tick,
            first_seen_tick: firstSeenTick,
            zero_window_ticks: zeroTicks,
            unexpected_modal_ticks: modalTicks,
            display_modeset_count: totalModesets,
            drag_miss_count: 0,
            initial_display_refresh_hz: round2(initMode.hz),
            final_display_refresh_hz: round2(prevMode.hz),
            display_modeset_events: modesetEvents,
            edr_headroom: EdrHeadroomSummary(
                initial: initEdr,
                min: minEdr,
                max: maxEdr,
                final: prevEdr,
                transitions: edrTransitions
            ),
            max_frame_delta: FrameDelta(dx: round2(maxDx), dy: round2(maxDy), dw: round2(maxDw), dh: round2(maxDh)),
            observed_pids: Array(pids).sorted(),
            unexpected_modals_summary: Array(modalKeys).sorted(),
            initial_bounds: initialBounds,
            final_bounds: finalBounds,
            window_bounds: winRect,
            roi: roiObj
        )
    }
}

func cmdMonitor(_ cli: CLIArgs) {
    let owner = cli.value("--owner")
    let pidVal = cli.optionalValue("--pid").flatMap { Int32($0) }
    let dur = cli.doubleValue("--duration", default: 5.0)
    let hz = cli.doubleValue("--hz", default: 40.0)
    let out = cli.optionalValue("--out")
    let runner = SentinelRunner(owner: owner, targetPid: pidVal, hz: hz)
    let summary = runner.run(maxDuration: dur)
    emitJSON(summary, to: out)
}

// MARK: - Subcommand 4: record (Native ScreenCaptureKit + screencapture Fallback)

final class SCKVideoRecorder: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let outURL: URL
    let width: Int
    let height: Int
    let fps: Int
    let useHDR: Bool

    private let lock = NSLock()
    private var assetWriter: AVAssetWriter?
    private var videoInput: AVAssetWriterInput?
    private var sessionStarted = false
    private var firstPts: CMTime = .invalid
    private var lastPts: CMTime = .invalid
    private var stoppedError: String? = nil

    var framesComplete = 0
    var framesIdle = 0
    var framesBlank = 0
    var framesSuspended = 0
    var framesDropped = 0
    var framesWritten = 0

    init(outURL: URL, width: Int, height: Int, fps: Int, useHDR: Bool) {
        self.outURL = outURL
        self.width = width - (width % 2)
        self.height = height - (height % 2)
        self.fps = fps
        self.useHDR = useHDR
        super.init()
    }

    func prepareWriter() throws {
        if FileManager.default.fileExists(atPath: outURL.path) {
            try FileManager.default.removeItem(at: outURL)
        }
        try FileManager.default.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)
        let codec: AVVideoCodecType = useHDR ? .hevc : .h264
        var compression: [String: Any] = [
            AVVideoAverageBitRateKey: max(8_000_000, width * height * 6),
            AVVideoExpectedSourceFrameRateKey: fps,
        ]
        if useHDR {
            compression[AVVideoProfileLevelKey] = "HEVC_Main10_AutoLevel"
        }
        let settings: [String: Any] = [
            AVVideoCodecKey: codec,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
            AVVideoCompressionPropertiesKey: compression,
        ]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        guard writer.canAdd(input) else {
            throw NSError(domain: "mqa-driver", code: 10, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter cannot add video input"])
        }
        writer.add(input)
        guard writer.startWriting() else {
            throw writer.error ?? NSError(domain: "mqa-driver", code: 11, userInfo: [NSLocalizedDescriptionKey: "AVAssetWriter startWriting failed"])
        }
        self.assetWriter = writer
        self.videoInput = input
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid else { return }
        lock.lock()
        defer { lock.unlock() }

        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
           let first = attachments.first,
           let statusRaw = first[.status] as? Int,
           let status = SCFrameStatus(rawValue: statusRaw) {
            switch status {
            case .complete:
                framesComplete += 1
            case .idle:
                framesIdle += 1
                return
            case .blank:
                framesBlank += 1
                framesDropped += 1
                return
            case .suspended:
                framesSuspended += 1
                framesDropped += 1
                return
            default:
                return
            }
        }

        guard let writer = assetWriter, let input = videoInput, writer.status == .writing else { return }
        let pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer)
        if !sessionStarted {
            writer.startSession(atSourceTime: pts)
            sessionStarted = true
            firstPts = pts
        }
        lastPts = pts
        if input.isReadyForMoreMediaData {
            if input.append(sampleBuffer) {
                framesWritten += 1
            } else {
                framesDropped += 1
            }
        } else {
            framesDropped += 1
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock()
        stoppedError = error.localizedDescription
        lock.unlock()
    }

    private func snapshotWriterState() -> (writer: AVAssetWriter?, input: AVAssetWriterInput?, written: Int, span: Double, errStr: String?) {
        return lock.withLock {
            let span: Double
            if firstPts.isValid && lastPts.isValid {
                span = max(0.001, CMTimeGetSeconds(CMTimeSubtract(lastPts, firstPts)))
            } else {
                span = 0.0
            }
            return (assetWriter, videoInput, framesWritten, span, stoppedError)
        }
    }

    func readFrameStats() -> [String: Int] {
        return lock.withLock {
            return [
                "complete": framesComplete,
                "idle": framesIdle,
                "blank": framesBlank,
                "suspended": framesSuspended,
                "dropped": framesDropped,
                "written": framesWritten,
            ]
        }
    }

    func finish() async -> (actualFps: Double, streamError: String?) {
        let state = snapshotWriterState()
        if let input = state.input, let writer = state.writer, writer.status == .writing {
            input.markAsFinished()
            await withCheckedContinuation { cont in
                writer.finishWriting {
                    cont.resume()
                }
            }
        }
        let actualFps = (state.span > 0 && state.written > 1) ? round2(Double(state.written - 1) / state.span) : 0.0
        return (actualFps, state.errStr)
    }
}

func runScreencaptureFallback(outMov: String, durationSec: Double, displayIndex: Int?) -> (ok: Bool, stderr: String) {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    var args = ["-v", "-x", "-C", "-V", String(format: "%.2f", durationSec)]
    if let d = displayIndex, d > 0 {
        args.append(contentsOf: ["-D", String(d)])
    }
    args.append(outMov)
    proc.arguments = args
    let errPipe = Pipe()
    proc.standardError = errPipe
    proc.standardOutput = Pipe()
    do {
        try proc.run()
        proc.waitUntilExit()
        let errStr = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
        return (proc.terminationStatus == 0 && FileManager.default.fileExists(atPath: outMov), errStr)
    } catch {
        return (false, error.localizedDescription)
    }
}

func cmdRecord(_ cli: CLIArgs) {
    guard let outMov = cli.optionalValue("--out"), !outMov.isEmpty else {
        failJSON("invalid_arguments", message: "record requires --out <mov>")
    }
    if !CGPreflightScreenCaptureAccess() {
        failJSON(
            "screen_recording_permission_required",
            message: "Screen Recording permission is not granted. Enable it in System Settings > Privacy & Security > Screen & System Audio Recording.",
            exitCode: 2
        )
    }

    let durationSec = max(0.5, cli.doubleValue("--duration", default: 5.0))
    let requestedFps = max(15, min(120, cli.intValue("--fps", default: 60)))
    let displaySpec = cli.value("--display", default: "main")
    let owner = cli.value("--owner")
    let targetPid = cli.optionalValue("--pid").flatMap { Int32($0) }
    let metaOut = cli.optionalValue("--meta-out") ?? (outMov + ".meta.json")
    let backend = cli.value("--backend", default: "auto").lowercased()
    let useHDR = cli.hasFlag("--hdr")
    let sentinelHz = cli.doubleValue("--sentinel-hz", default: 40.0)

    let displays = collectDisplays()
    let chosenDisplay: DisplayInfo = {
        if displaySpec == "main" {
            return displays.first(where: { $0.is_main }) ?? displays[0]
        }
        if let idx = Int(displaySpec), idx >= 0 && idx < displays.count {
            return displays[idx]
        }
        return displays.first(where: { $0.is_main }) ?? displays[0]
    }()

    // Start 40 Hz OS Sentinel concurrently on a background queue
    let sentinel = SentinelRunner(owner: owner, targetPid: targetPid, hz: sentinelHz, displayId: chosenDisplay.display_id)
    var sentinelResult: SentinelSummary? = nil
    let sentinelGroup = DispatchGroup()
    sentinelGroup.enter()
    DispatchQueue.global(qos: .userInteractive).async {
        sentinelResult = sentinel.run(maxDuration: durationSec + 0.35)
        sentinelGroup.leave()
    }

    var usedBackend = "screencapturekit"
    var actualFps = 0.0
    var frameStats: [String: Int] = ["complete": 0, "idle": 0, "blank": 0, "suspended": 0, "dropped": 0, "written": 0]
    var captureError: String? = nil

    if backend == "screencapture" {
        usedBackend = "screencapture"
        let scRes = runScreencaptureFallback(outMov: outMov, durationSec: durationSec, displayIndex: Int(displaySpec))
        if !scRes.ok { captureError = scRes.stderr }
        actualFps = Double(requestedFps)
    } else {
        // Attempt native ScreenCaptureKit capture
        let sem = DispatchSemaphore(value: 0)
        var sckOk = false
        var sckErrMsg: String? = nil

        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let scDisplay = content.displays.first(where: { $0.displayID == chosenDisplay.display_id }) ?? content.displays.first else {
                    throw NSError(domain: "mqa-driver", code: 20, userInfo: [NSLocalizedDescriptionKey: "No SCDisplay available"])
                }
                let filter = SCContentFilter(display: scDisplay, excludingWindows: [])
                let cfg = SCStreamConfiguration()
                let capW = chosenDisplay.pixel_width > 0 ? chosenDisplay.pixel_width : Int(chosenDisplay.bounds.w)
                let capH = chosenDisplay.pixel_height > 0 ? chosenDisplay.pixel_height : Int(chosenDisplay.bounds.h)
                cfg.width = capW - (capW % 2)
                cfg.height = capH - (capH % 2)
                cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(requestedFps))
                cfg.showsCursor = true
                cfg.queueDepth = 8
                cfg.pixelFormat = useHDR ? kCVPixelFormatType_420YpCbCr10BiPlanarFullRange : kCVPixelFormatType_32BGRA
                cfg.colorSpaceName = CGColorSpace.displayP3

                let recorder = SCKVideoRecorder(
                    outURL: URL(fileURLWithPath: outMov),
                    width: cfg.width,
                    height: cfg.height,
                    fps: requestedFps,
                    useHDR: useHDR
                )
                try recorder.prepareWriter()

                let stream = SCStream(filter: filter, configuration: cfg, delegate: recorder)
                let sampleQueue = DispatchQueue(label: "mqa.sck.samples", qos: .userInteractive)
                try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: sampleQueue)
                try await stream.startCapture()

                let sleepNs = UInt64(durationSec * 1_000_000_000.0)
                let stopFlag = ReconfigCounterBox()
                signal(SIGINT, SIG_IGN)
                signal(SIGTERM, SIG_IGN)
                let sigIntSrc = DispatchSource.makeSignalSource(signal: SIGINT, queue: DispatchQueue.global())
                let sigTermSrc = DispatchSource.makeSignalSource(signal: SIGTERM, queue: DispatchQueue.global())
                sigIntSrc.setEventHandler { stopFlag.increment() }
                sigTermSrc.setEventHandler { stopFlag.increment() }
                sigIntSrc.resume()
                sigTermSrc.resume()
                defer {
                    sigIntSrc.cancel()
                    sigTermSrc.cancel()
                }

                let deadlineNs = DispatchTime.now().uptimeNanoseconds + sleepNs
                while DispatchTime.now().uptimeNanoseconds < deadlineNs && stopFlag.read() == 0 {
                    try await Task.sleep(nanoseconds: 50_000_000)
                }

                try await stream.stopCapture()
                let fin = await recorder.finish()
                actualFps = fin.actualFps
                frameStats = recorder.readFrameStats()
                if let se = fin.streamError {
                    sckErrMsg = se
                }
                sckOk = FileManager.default.fileExists(atPath: outMov) && (frameStats["written"] ?? 0) > 0
            } catch {
                sckErrMsg = error.localizedDescription
            }
            sem.signal()
        }
        sem.wait()

        if !sckOk {
            if backend == "sck" {
                captureError = sckErrMsg ?? "ScreenCaptureKit failed to produce output video"
            } else {
                // Automatic fallback to macOS screencapture -v
                usedBackend = "screencapture"
                let scRes = runScreencaptureFallback(outMov: outMov, durationSec: durationSec, displayIndex: Int(displaySpec))
                if !scRes.ok {
                    captureError = "SCK: \(sckErrMsg ?? "failed"); screencapture: \(scRes.stderr)"
                }
            }
        }
    }

    sentinel.requestStop()
    sentinelGroup.wait()

    if let err = captureError {
        failJSON("capture_failed", message: err, extra: ["backend": usedBackend], exitCode: 1)
    }

    let s = sentinelResult
    let modalsSignals: [String] = s?.unexpected_modals_summary ?? []
    let metadata: [String: Any] = [
        "ok": true,
        "video_path": URL(fileURLWithPath: outMov).path,
        "capture_backend": usedBackend,
        "capture_mode": "fullscreen",
        "capture_fps": requestedFps,
        "actual_fps": actualFps,
        "vfr": true,
        "hdr": useHDR,
        "observability_ceiling": useHDR ? "compositor_hdr_10bit" : "compositor_sdr",
        "color_space": chosenDisplay.color_space,
        "display_bounds": [
            "x": chosenDisplay.bounds.x,
            "y": chosenDisplay.bounds.y,
            "w": chosenDisplay.bounds.w,
            "h": chosenDisplay.bounds.h,
            "pixel_width": chosenDisplay.pixel_width,
            "pixel_height": chosenDisplay.pixel_height,
            "scale_factor": chosenDisplay.scale_factor,
            "refresh_hz": chosenDisplay.refresh_hz,
        ],
        "window_bounds": s?.window_bounds.map { ["x": $0.x, "y": $0.y, "w": $0.w, "h": $0.h] } ?? NSNull(),
        "roi": s?.roi?.mapValues { $0.value } ?? NSNull(),
        "edr_headroom": [
            "initial": s?.edr_headroom.initial ?? chosenDisplay.edr_headroom,
            "min": s?.edr_headroom.min ?? chosenDisplay.edr_headroom,
            "max": s?.edr_headroom.max ?? chosenDisplay.edr_headroom,
            "final": s?.edr_headroom.final ?? chosenDisplay.edr_headroom,
            "transitions": s?.edr_headroom.transitions ?? 0,
        ],
        "frame_drops": frameStats["dropped"] ?? 0,
        "frame_stats": frameStats,
        "duration_sec": s?.duration_sec ?? durationSec,
        "total_ticks": s?.total_ticks ?? 0,
        "zero_window_ticks": s?.zero_window_ticks ?? 0,
        "unexpected_modal_ticks": s?.unexpected_modal_ticks ?? 0,
        "display_modeset_count": s?.display_modeset_count ?? 0,
        "drag_miss_count": s?.drag_miss_count ?? 0,
        "observed_pids": s?.observed_pids.map { Int($0) } ?? [],
        "max_frame_delta": [
            "dx": s?.max_frame_delta.dx ?? 0,
            "dy": s?.max_frame_delta.dy ?? 0,
            "dw": s?.max_frame_delta.dw ?? 0,
            "dh": s?.max_frame_delta.dh ?? 0,
        ],
        "signals": [
            "crashes": [] as [String],
            "hangs": [] as [String],
            "errors": [] as [String],
            "console_errors": [] as [String],
            "http_errors": [] as [String],
            "dialogs": modalsSignals,
        ],
        "recorded_at": isoNow(),
    ]

    emitRawJSON(metadata, to: metaOut)
    emitRawJSON(metadata)
}

// MARK: - Subcommand 5: signals (Crash .ips, Unified Log NDJSON, AX Hang Probe, Modals)

func parseIpsFile(path: String, filterApp: String?, filterPid: Int32?) -> [String: Any]? {
    guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
    let lines = text.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    guard !lines.isEmpty,
          let headerData = String(lines[0]).data(using: .utf8),
          let header = try? JSONSerialization.jsonObject(with: headerData) as? [String: Any] else {
        return nil
    }
    let appName = (header["app_name"] as? String) ?? ""
    let bugType = (header["bug_type"] as? String) ?? ""
    var pidFound: Int32? = nil
    var excType = ""
    var termination = ""

    if lines.count > 1,
       let bodyData = String(lines[1]).data(using: .utf8),
       let body = try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any] {
        if let p = body["pid"] as? Int { pidFound = Int32(p) }
        if let exc = body["exception"] as? [String: Any] {
            excType = (exc["type"] as? String) ?? ""
        }
        if let term = body["termination"] as? [String: Any] {
            termination = (term["indicator"] as? String) ?? ""
        }
    }

    let appMatches: Bool = {
        if let fp = filterPid, let pf = pidFound, fp == pf { return true }
        if let fa = filterApp, !fa.isEmpty {
            let low = fa.lowercased()
            if appName.lowercased().contains(low) { return true }
            if URL(fileURLWithPath: path).lastPathComponent.lowercased().contains(low) { return true }
        }
        if appName == "WindowServer" { return true }
        return (filterApp == nil || filterApp!.isEmpty) && filterPid == nil
    }()

    guard appMatches else { return nil }
    return [
        "file": path,
        "app_name": appName,
        "pid": pidFound.map { Int($0) } ?? -1,
        "bug_type": bugType,
        "exception": excType,
        "termination": termination,
        "timestamp": (header["timestamp"] as? String) ?? "",
    ]
}

func cmdSignals(_ cli: CLIArgs) {
    let pidArg = cli.optionalValue("--pid").flatMap { Int32($0) }
    let appArg = cli.optionalValue("--app")
    let sinceStr = cli.optionalValue("--since")
    let sinceDate = sinceStr.flatMap { parseISO8601($0) } ?? Date().addingTimeInterval(-300)
    let timeoutSec = cli.doubleValue("--timeout", default: 1.5)
    let customDiagDir = cli.optionalValue("--diag-dir")
    let skipLogShow = cli.hasFlag("--skip-log-show")

    var crashes: [[String: Any]] = []
    var hangs: [[String: Any]] = []
    var errors: [[String: Any]] = []
    var dialogs: [String] = []
    var axProbeStatus = "not_checked"

    // 1. Scan DiagnosticReports for .ips / .hang / .spin files >= sinceDate
    var dirs: [String] = []
    if let custom = customDiagDir, !custom.isEmpty {
        dirs = [custom]
    } else {
        dirs = [
            (NSHomeDirectory() as NSString).appendingPathComponent("Library/Logs/DiagnosticReports"),
            "/Library/Logs/DiagnosticReports",
        ]
    }
    let fm = FileManager.default
    for dir in dirs {
        guard let items = try? fm.contentsOfDirectory(atPath: dir) else { continue }
        for name in items {
            let lower = name.lowercased()
            let isIps = lower.hasSuffix(".ips")
            let isHang = lower.hasSuffix(".hang") || lower.hasSuffix(".spin") || lower.hasSuffix(".diag")
            guard isIps || isHang else { continue }
            let full = (dir as NSString).appendingPathComponent(name)
            guard let attrs = try? fm.attributesOfItem(atPath: full),
                  let mtime = attrs[.modificationDate] as? Date,
                  mtime >= sinceDate.addingTimeInterval(-1.0) else { continue }
            if isIps {
                if let parsed = parseIpsFile(path: full, filterApp: appArg, filterPid: pidArg) {
                    crashes.append(parsed)
                }
            } else if isHang {
                let matches = (appArg == nil || appArg!.isEmpty) || lower.contains(appArg!.lowercased())
                if matches {
                    hangs.append(["file": full, "kind": "diagnostic_report", "name": name])
                }
            }
        }
    }

    // 2. Unified Logging (`log show --style ndjson`) for Fault / Error events
    if !skipLogShow && (pidArg != nil || (appArg != nil && !appArg!.isEmpty)) {
        var predParts: [String] = []
        if let p = pidArg, p > 0 { predParts.append("processID == \(p)") }
        if let a = appArg, !a.isEmpty {
            let esc = a.replacingOccurrences(of: "\"", with: "\\\"")
            predParts.append("process == \"\(esc)\"")
        }
        let predicate = "(\(predParts.joined(separator: " OR "))) AND (messageType == error OR messageType == fault)"
        let df = DateFormatter()
        df.locale = Locale(identifier: "en_US_POSIX")
        df.dateFormat = "yyyy-MM-dd HH:mm:ss"
        let startArg = df.string(from: sinceDate)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/log")
        proc.arguments = ["show", "--start", startArg, "--style", "ndjson", "--predicate", predicate]
        let outPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = Pipe()
        do {
            try proc.run()
            let deadline = Date().addingTimeInterval(5.0)
            while proc.isRunning && Date() < deadline {
                usleep(25_000)
            }
            if proc.isRunning { proc.terminate() }
            let data = outPipe.fileHandleForReading.readDataToEndOfFile()
            if let text = String(data: data, encoding: .utf8) {
                for rawLine in text.split(separator: "\n") {
                    if errors.count >= 50 { break }
                    let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.hasPrefix("{") { continue }
                    guard let ld = trimmed.data(using: .utf8),
                          let obj = try? JSONSerialization.jsonObject(with: ld) as? [String: Any] else { continue }
                    let msgType = (obj["messageType"] as? String) ?? ""
                    let msg = (obj["eventMessage"] as? String) ?? ""
                    if (msgType == "Error" || msgType == "Fault") && !msg.isEmpty {
                        errors.append([
                            "timestamp": (obj["timestamp"] as? String) ?? "",
                            "level": msgType,
                            "subsystem": (obj["subsystem"] as? String) ?? "",
                            "category": (obj["category"] as? String) ?? "",
                            "message": String(msg.prefix(300)),
                        ])
                    }
                }
            }
        } catch {
            // Non-fatal if unified log is unavailable
        }
    }

    // 3. AX Hang / Spin Responsiveness Probe
    if let p = pidArg, p > 0 {
        if kill(p, 0) != 0 {
            axProbeStatus = "process_not_running"
        } else if !AXIsProcessTrusted() {
            axProbeStatus = "skipped_accessibility_not_trusted"
        } else {
            let appRef = AXUIElementCreateApplication(p)
            AXUIElementSetMessagingTimeout(appRef, Float(timeoutSec))
            let t0 = Date()
            var val: AnyObject?
            let err = AXUIElementCopyAttributeValue(appRef, kAXWindowsAttribute as CFString, &val)
            let ms = round2(Date().timeIntervalSince(t0) * 1000.0)
            if err == .cannotComplete && kill(p, 0) == 0 {
                axProbeStatus = "timed_out"
                hangs.append([
                    "kind": "ax_timeout",
                    "pid": Int(p),
                    "timeout_sec": timeoutSec,
                    "elapsed_ms": ms,
                ])
            } else {
                axProbeStatus = "responsive_\(Int(ms))ms"
            }
        }
    }

    // 4. Unexpected System Modals
    let (_, modals) = queryWindows(ownerQuery: appArg ?? "", targetPid: pidArg)
    for m in modals {
        dialogs.append("\(m.owner):\(m.title)@L\(m.layer)")
    }

    let result: [String: Any] = [
        "ok": true,
        "since": sinceStr ?? isoNow(),
        "ax_probe": axProbeStatus,
        "signals": [
            "crashes": crashes,
            "hangs": hangs,
            "errors": errors,
            "console_errors": [] as [String],
            "http_errors": [] as [String],
            "dialogs": dialogs,
        ],
    ]
    emitRawJSON(result)
}

// MARK: - Main Dispatch

let cli = CLIArgs(raw: CommandLine.arguments)
if cli.raw.count < 2 {
    failJSON("missing_subcommand", message: "Usage: mqa-macos-driver <preflight|snapshot|inspect|input|record|monitor|signals> [options]")
}

switch cli.raw[1] {
case "preflight":
    cmdPreflight()
case "snapshot":
    cmdSnapshot(cli)
case "inspect":
    cmdInspect(cli)
case "input":
    cmdInput(cli)
case "record":
    cmdRecord(cli)
case "monitor":
    cmdMonitor(cli)
case "signals":
    cmdSignals(cli)
default:
    failJSON("unknown_subcommand", message: "Unknown subcommand: \(cli.raw[1])")
}
