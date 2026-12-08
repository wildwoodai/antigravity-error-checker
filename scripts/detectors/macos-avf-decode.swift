// macos-avf-decode.swift — Zero-dependency native macOS AVFoundation video/audio decoder
// for master-qa-loop temporal-video-audit.py.
//
// Compiles cleanly with `swiftc -O` using only macOS system frameworks
// (Foundation, AVFoundation, CoreVideo, CoreGraphics, ImageIO, UniformTypeIdentifiers).
//
// Subcommands:
//   probe   <video>
//   stream  <video> --width W --height H [--roi x,y,w,h] [--start S] [--end E] [--pts-file P]
//   extract <video> --frames i1,i2,... --out-dir D [--roi x,y,w,h] [--start S] [--end E] [--panel-w 480] [--panel-h 270]
//   sheet   --mode keyframes|anomalies --out P --inputs p1,p2,... [--borders #hex:t,...]
//   audio   <video> [--start S] [--end E]

import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct CLIError: Error, CustomStringConvertible {
    let description: String
    init(_ msg: String) { self.description = msg }
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(Data("ERROR: \(msg)\n".utf8))
    exit(1)
}

func parseFlags(_ args: [String]) -> (positionals: [String], flags: [String: String]) {
    var pos: [String] = []
    var flags: [String: String] = [:]
    var i = 0
    while i < args.count {
        let a = args[i]
        if a.hasPrefix("--") {
            let key = String(a.dropFirst(2))
            if i + 1 < args.count && !args[i + 1].hasPrefix("--") {
                flags[key] = args[i + 1]
                i += 2
            } else {
                flags[key] = "true"
                i += 1
            }
        } else {
            pos.append(a)
            i += 1
        }
    }
    return (pos, flags)
}

struct NormalizedROI {
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

func parseROI(_ raw: String?) throws -> NormalizedROI? {
    guard let raw = raw, !raw.isEmpty else { return nil }
    let parts = raw.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    guard parts.count == 4 else { throw CLIError("Invalid --roi '\(raw)'") }
    let (x, y, w, h) = (parts[0], parts[1], parts[2], parts[3])
    guard x >= 0.0, x < 1.0, y >= 0.0, y < 1.0, w >= 0.01, w <= 1.0, h >= 0.01, h <= 1.0 else {
        throw CLIError("Normalized --roi out of bounds: \(raw)")
    }
    return NormalizedROI(x: x, y: y, w: min(w, 1.0 - x), h: min(h, 1.0 - y))
}

func writeAll(_ fd: Int32, _ ptr: UnsafeRawPointer, _ count: Int) throws {
    var written = 0
    while written < count {
        let n = Darwin.write(fd, ptr.advanced(by: written), count - written)
        if n < 0 {
            if errno == EINTR { continue }
            throw CLIError("stdout write failed (errno=\(errno))")
        }
        if n == 0 {
            throw CLIError("stdout closed prematurely")
        }
        written += n
    }
}

func makeCGImage(from pixelBuffer: CVPixelBuffer) -> CGImage? {
    CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
    guard let baseAddr = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    guard let ctx = CGContext(
        data: baseAddr,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else { return nil }
    return ctx.makeImage()
}

func orientedSize(naturalSize: CGSize, transform: CGAffineTransform) -> (Int, Int) {
    let rect = CGRect(origin: .zero, size: naturalSize).applying(transform)
    return (max(1, Int(round(abs(rect.width)))), max(1, Int(round(abs(rect.height)))))
}

func cropImage(_ image: CGImage, roi: NormalizedROI?) -> CGImage {
    guard let roi = roi else { return image }
    let iw = Double(image.width)
    let ih = Double(image.height)
    let rx = max(0, Int(floor(roi.x * iw)))
    let ry = max(0, Int(floor(roi.y * ih)))
    let rw = max(1, min(image.width - rx, Int(round(roi.w * iw))))
    let rh = max(1, min(image.height - ry, Int(round(roi.h * ih))))
    return image.cropping(to: CGRect(x: rx, y: ry, width: rw, height: rh)) ?? image
}

func orientImage(_ image: CGImage, transform: CGAffineTransform) -> CGImage {
    if transform.isIdentity { return image }
    let w = Double(image.width)
    let h = Double(image.height)
    let outRect = CGRect(x: 0, y: 0, width: w, height: h).applying(transform)
    let ow = max(1, Int(round(abs(outRect.width))))
    let oh = max(1, Int(round(abs(outRect.height))))
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    guard let ctx = CGContext(data: nil, width: ow, height: oh, bitsPerComponent: 8, bytesPerRow: ow * 4, space: cs, bitmapInfo: info) else {
        return image
    }
    ctx.translateBy(x: -outRect.origin.x, y: -outRect.origin.y)
    ctx.concatenate(transform)
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
    return ctx.makeImage() ?? image
}

func hexToRGBA(_ hex: String) -> (CGFloat, CGFloat, CGFloat, CGFloat) {
    var s = hex.trimmingCharacters(in: .whitespacesAndNewlines)
    var alpha: CGFloat = 1.0
    if let at = s.firstIndex(of: "@") {
        if let a = Double(s[s.index(after: at)...]) { alpha = CGFloat(max(0.0, min(1.0, a))) }
        s = String(s[..<at])
    }
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count == 6, let val = UInt32(s, radix: 16) else { return (0.2, 0.25, 0.33, 1.0) }
    let r = CGFloat((val >> 16) & 0xFF) / 255.0
    let g = CGFloat((val >> 8) & 0xFF) / 255.0
    let b = CGFloat(val & 0xFF) / 255.0
    return (r, g, b, alpha)
}

func savePNG(_ image: CGImage, to url: URL) throws {
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        throw CLIError("Failed to create PNG destination at \(url.path)")
    }
    CGImageDestinationAddImage(dest, image, nil)
    if !CGImageDestinationFinalize(dest) {
        throw CLIError("Failed to finalize PNG at \(url.path)")
    }
}

func cmdProbe(_ args: [String]) async throws {
    let (pos, _) = parseFlags(args)
    guard let videoPath = pos.first else { throw CLIError("probe requires <video>") }
    let url = URL(fileURLWithPath: videoPath)
    guard FileManager.default.fileExists(atPath: videoPath) else {
        throw CLIError("Video not found: \(videoPath)")
    }
    let asset = AVURLAsset(url: url)
    let tracks = try await asset.load(.tracks)
    let videoTracks = tracks.filter { $0.mediaType == .video }
    guard let vTrack = videoTracks.first else {
        throw CLIError("No video track found in \(videoPath)")
    }
    let audioTracks = tracks.filter { $0.mediaType == .audio }
    let naturalSize = try await vTrack.load(.naturalSize)
    let transform = try await vTrack.load(.preferredTransform)
    let (width, height) = orientedSize(naturalSize: naturalSize, transform: transform)
    let nominalFPS = Double(try await vTrack.load(.nominalFrameRate))
    let assetDur = try await asset.load(.duration)
    let trackRange = try await vTrack.load(.timeRange)
    var durationSec = CMTimeGetSeconds(assetDur)
    if !durationSec.isFinite || durationSec <= 0 {
        durationSec = CMTimeGetSeconds(trackRange.duration)
    }
    if !durationSec.isFinite || durationSec < 0 { durationSec = 0.0 }

    // Inspect color metadata from format description
    let fmts = try await vTrack.load(.formatDescriptions)
    var colorRange = "unknown"
    var colorPrimaries = "unknown"
    var colorTransfer = "unknown"
    var isHDR = false
    if let desc = fmts.first, let ext = CMFormatDescriptionGetExtensions(desc) as? [String: Any] {
        if let full = ext[kCMFormatDescriptionExtension_FullRangeVideo as String] as? Bool {
            colorRange = full ? "pc" : "tv"
        }
        if let prim = ext[kCVImageBufferColorPrimariesKey as String] as? String {
            colorPrimaries = prim
        }
        if let trc = ext[kCVImageBufferTransferFunctionKey as String] as? String {
            colorTransfer = trc
            if trc.contains("2084") || trc.contains("PQ") || trc.contains("HLG") || trc.contains("2100") {
                isHDR = true
            }
        }
    }

    // Fast compressed-packet PTS scan (no pixel decode!) to detect VFR & exact frame timing
    var ptsList: [Double] = []
    let reader = try AVAssetReader(asset: asset)
    let output = AVAssetReaderTrackOutput(track: vTrack, outputSettings: nil)
    output.alwaysCopiesSampleData = false
    if reader.canAdd(output) {
        reader.add(output)
        if reader.startReading() {
            while let sb = output.copyNextSampleBuffer() {
                if CMSampleBufferGetNumSamples(sb) == 0 || CMSampleBufferGetTotalSampleSize(sb) == 0 {
                    continue
                }
                let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
                if pts.isFinite {
                    ptsList.append(pts)
                }
            }
        }
    }
    ptsList.sort()
    let frameCount = ptsList.count
    var dtsMs: [Double] = []
    if ptsList.count >= 2 {
        for i in 1..<ptsList.count {
            let dt = (ptsList[i] - ptsList[i - 1]) * 1000.0
            if dt > 0.1 { dtsMs.append(dt) }
        }
    }
    let sortedDts = dtsMs.sorted()
    let minDtMs = sortedDts.first ?? (nominalFPS > 0 ? 1000.0 / nominalFPS : 33.333)
    let maxDtMs = sortedDts.last ?? minDtMs
    let medDtMs = sortedDts.isEmpty ? minDtMs : sortedDts[sortedDts.count / 2]
    let p10DtMs = sortedDts.isEmpty ? minDtMs : sortedDts[Int(Double(sortedDts.count - 1) * 0.10)]
    let activeFPS = p10DtMs > 0.5 ? min(240.0, 1000.0 / p10DtMs) : (nominalFPS > 0 ? nominalFPS : 30.0)
    let avgFPS = (durationSec > 0.01 && frameCount > 1) ? Double(frameCount) / durationSec : (nominalFPS > 0 ? nominalFPS : 30.0)
    let isVFR = !sortedDts.isEmpty && (maxDtMs > medDtMs * 1.45 || (medDtMs - minDtMs) > 3.5)

    // Choose reliable source_fps: never let low VFR avg_fps mask a 60fps capture burst
    var sourceFPS = nominalFPS
    if sourceFPS < 5.0 || sourceFPS > 240.0 {
        sourceFPS = activeFPS
    } else if isVFR && activeFPS > sourceFPS * 1.15 && activeFPS <= 120.5 {
        sourceFPS = activeFPS
    }
    if sourceFPS < 5.0 || sourceFPS > 240.0 {
        sourceFPS = max(5.0, min(120.0, avgFPS))
    }

    let info: [String: Any] = [
        "width": width,
        "height": height,
        "duration_sec": (durationSec * 1000.0).rounded() / 1000.0,
        "source_fps": (sourceFPS * 1000.0).rounded() / 1000.0,
        "nominal_fps": (nominalFPS * 1000.0).rounded() / 1000.0,
        "avg_fps": (avgFPS * 1000.0).rounded() / 1000.0,
        "active_fps": (activeFPS * 1000.0).rounded() / 1000.0,
        "frame_count": frameCount,
        "is_vfr": isVFR,
        "min_dt_ms": (minDtMs * 100.0).rounded() / 100.0,
        "median_dt_ms": (medDtMs * 100.0).rounded() / 100.0,
        "max_dt_ms": (maxDtMs * 100.0).rounded() / 100.0,
        "has_audio": !audioTracks.isEmpty,
        "color_range": colorRange,
        "color_primaries": colorPrimaries,
        "color_transfer": colorTransfer,
        "is_hdr": isHDR,
        "decoder": "avfoundation-swift",
    ]
    let jsonData = try JSONSerialization.data(withJSONObject: info, options: [.sortedKeys])
    FileHandle.standardOutput.write(jsonData)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

func cmdStream(_ args: [String]) async throws {
    let (pos, flags) = parseFlags(args)
    guard let videoPath = pos.first else { throw CLIError("stream requires <video>") }
    let outW = Int(flags["width"] ?? "96") ?? 96
    let outH = Int(flags["height"] ?? "54") ?? 54
    guard outW > 0, outH > 0, outW % 2 == 0, outH % 2 == 0 else {
        throw CLIError("width and height must be positive even integers")
    }
    let roi = try parseROI(flags["roi"])
    let startSec = flags["start"].flatMap(Double.init)
    let endSec = flags["end"].flatMap(Double.init)
    let ptsFilePath = flags["pts-file"]

    let url = URL(fileURLWithPath: videoPath)
    let asset = AVURLAsset(url: url)
    let tracks = try await asset.load(.tracks)
    guard let vTrack = tracks.first(where: { $0.mediaType == .video }) else {
        throw CLIError("No video track in \(videoPath)")
    }
    let transform = try await vTrack.load(.preferredTransform)

    let reader = try AVAssetReader(asset: asset)
    if startSec != nil || endSec != nil {
        let s = max(0.0, startSec ?? 0.0)
        let startCM = CMTime(seconds: s, preferredTimescale: 60000)
        if let e = endSec, e > s {
            let durCM = CMTime(seconds: e - s, preferredTimescale: 60000)
            reader.timeRange = CMTimeRange(start: startCM, duration: durCM)
        } else {
            reader.timeRange = CMTimeRange(start: startCM, duration: .positiveInfinity)
        }
    }

    let settings: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ]
    let output = AVAssetReaderTrackOutput(track: vTrack, outputSettings: settings)
    output.alwaysCopiesSampleData = false
    guard reader.canAdd(output) else { throw CLIError("Cannot add AVAssetReaderTrackOutput") }
    reader.add(output)
    guard reader.startReading() else {
        throw CLIError("AVAssetReader failed to start: \(reader.error?.localizedDescription ?? "unknown")")
    }

    // Reusable sRGB BGRA canvas for exact outW x outH scaling
    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    let bgraBytesPerRow = outW * 4
    var bgraBuf = [UInt8](repeating: 0, count: bgraBytesPerRow * outH)
    let ySize = outW * outH
    let cW = outW / 2
    let cH = outH / 2
    let cSize = cW * cH
    var yuvBuf = [UInt8](repeating: 128, count: ySize + 2 * cSize)
    var ptsLines: [String] = []
    let stdoutFD = FileHandle.standardOutput.fileDescriptor

    while let sb = output.copyNextSampleBuffer() {
        let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
        if let s = startSec, pts + 0.0005 < s { continue }
        if let e = endSec, pts > e + 0.0005 { break }
        guard let pb = CMSampleBufferGetImageBuffer(sb), let rawImg = makeCGImage(from: pb) else {
            continue
        }
        let oriented = orientImage(rawImg, transform: transform)
        let cropped = cropImage(oriented, roi: roi)

        bgraBuf.withUnsafeMutableBytes { rawPtr in
            guard let ctx = CGContext(
                data: rawPtr.baseAddress,
                width: outW,
                height: outH,
                bitsPerComponent: 8,
                bytesPerRow: bgraBytesPerRow,
                space: cs,
                bitmapInfo: bitmapInfo
            ) else { return }
            ctx.interpolationQuality = .medium
            ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: outW, height: outH))
        }

        // Convert BGRA (sRGB full-range 0..255) -> YUV420P (full-range BT.709 0..255)
        for r in 0..<outH {
            let rowOff = r * bgraBytesPerRow
            let yRowOff = r * outW
            for c in 0..<outW {
                let p = rowOff + c * 4
                let b = Double(bgraBuf[p])
                let g = Double(bgraBuf[p + 1])
                let red = Double(bgraBuf[p + 2])
                let yv = Int((0.2126 * red + 0.7152 * g + 0.0722 * b).rounded())
                yuvBuf[yRowOff + c] = UInt8(max(0, min(255, yv)))
            }
        }
        for cr in 0..<cH {
            let r0 = cr * 2
            let r1 = r0 + 1
            for cc in 0..<cW {
                let c0 = cc * 2
                let c1 = c0 + 1
                var sumR = 0.0
                var sumG = 0.0
                var sumB = 0.0
                for rr in [r0, r1] {
                    let ro = rr * bgraBytesPerRow
                    for ccc in [c0, c1] {
                        let p = ro + ccc * 4
                        sumB += Double(bgraBuf[p])
                        sumG += Double(bgraBuf[p + 1])
                        sumR += Double(bgraBuf[p + 2])
                    }
                }
                let red = sumR * 0.25
                let g = sumG * 0.25
                let b = sumB * 0.25
                let uv = Int((-0.1146 * red - 0.3854 * g + 0.5000 * b + 128.0).rounded())
                let vv = Int((0.5000 * red - 0.4542 * g - 0.0458 * b + 128.0).rounded())
                let ci = cr * cW + cc
                yuvBuf[ySize + ci] = UInt8(max(0, min(255, uv)))
                yuvBuf[ySize + cSize + ci] = UInt8(max(0, min(255, vv)))
            }
        }

        try yuvBuf.withUnsafeBytes { ptr in
            if let base = ptr.baseAddress {
                try writeAll(stdoutFD, base, ptr.count)
            }
        }
        ptsLines.append(String(format: "%.6f", pts.isFinite ? pts : 0.0))
    }

    if reader.status == .failed {
        throw CLIError("AVAssetReader failed during decode: \(reader.error?.localizedDescription ?? "unknown")")
    }
    if let ptsPath = ptsFilePath {
        let text = ptsLines.joined(separator: "\n") + (ptsLines.isEmpty ? "" : "\n")
        try text.write(toFile: ptsPath, atomically: true, encoding: .utf8)
    }
}

func cmdExtract(_ args: [String]) async throws {
    let (pos, flags) = parseFlags(args)
    guard let videoPath = pos.first else { throw CLIError("extract requires <video>") }
    guard let framesStr = flags["frames"], !framesStr.isEmpty else { throw CLIError("extract requires --frames") }
    guard let outDir = flags["out-dir"], !outDir.isEmpty else { throw CLIError("extract requires --out-dir") }
    let panelW = Int(flags["panel-w"] ?? "480") ?? 480
    let panelH = Int(flags["panel-h"] ?? "270") ?? 270
    let roi = try parseROI(flags["roi"])
    let startSec = flags["start"].flatMap(Double.init)
    let endSec = flags["end"].flatMap(Double.init)

    let requested = Array(Set(framesStr.split(separator: ",").compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }.filter { $0 >= 0 })).sorted()
    if requested.isEmpty { return }
    var targetMap: [Int: Int] = [:]
    for (seqIdx, fIdx) in requested.enumerated() {
        targetMap[fIdx] = seqIdx + 1
    }
    let maxTarget = requested.last!

    try FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
    let url = URL(fileURLWithPath: videoPath)
    let asset = AVURLAsset(url: url)
    let tracks = try await asset.load(.tracks)
    guard let vTrack = tracks.first(where: { $0.mediaType == .video }) else {
        throw CLIError("No video track in \(videoPath)")
    }
    let transform = try await vTrack.load(.preferredTransform)

    let reader = try AVAssetReader(asset: asset)
    if startSec != nil || endSec != nil {
        let s = max(0.0, startSec ?? 0.0)
        let startCM = CMTime(seconds: s, preferredTimescale: 60000)
        if let e = endSec, e > s {
            reader.timeRange = CMTimeRange(start: startCM, duration: CMTime(seconds: e - s, preferredTimescale: 60000))
        } else {
            reader.timeRange = CMTimeRange(start: startCM, duration: .positiveInfinity)
        }
    }
    let output = AVAssetReaderTrackOutput(track: vTrack, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ])
    output.alwaysCopiesSampleData = false
    reader.add(output)
    guard reader.startReading() else {
        throw CLIError("AVAssetReader failed to start: \(reader.error?.localizedDescription ?? "unknown")")
    }

    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    var idx = 0
    while let sb = output.copyNextSampleBuffer() {
        let pts = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sb))
        if let s = startSec, pts + 0.0005 < s { continue }
        if let e = endSec, pts > e + 0.0005 { break }
        if let seqNum = targetMap[idx],
           let pb = CMSampleBufferGetImageBuffer(sb),
           let rawImg = makeCGImage(from: pb) {
            let oriented = orientImage(rawImg, transform: transform)
            let cropped = cropImage(oriented, roi: roi)
            guard let ctx = CGContext(data: nil, width: panelW, height: panelH, bitsPerComponent: 8, bytesPerRow: panelW * 4, space: cs, bitmapInfo: info) else {
                throw CLIError("Failed to create panel CGContext")
            }
            ctx.setFillColor(red: 16.0 / 255.0, green: 19.0 / 255.0, blue: 24.0 / 255.0, alpha: 1.0)
            ctx.fill(CGRect(x: 0, y: 0, width: panelW, height: panelH))
            let scale = min(Double(panelW) / Double(cropped.width), Double(panelH) / Double(cropped.height))
            let dw = Double(cropped.width) * scale
            let dh = Double(cropped.height) * scale
            let dx = (Double(panelW) - dw) * 0.5
            let dy = (Double(panelH) - dh) * 0.5
            ctx.interpolationQuality = .high
            ctx.draw(cropped, in: CGRect(x: dx, y: dy, width: dw, height: dh))
            if let outImg = ctx.makeImage() {
                let fname = String(format: "f_%05d.png", seqNum)
                try savePNG(outImg, to: URL(fileURLWithPath: outDir).appendingPathComponent(fname))
            }
        }
        idx += 1
        if idx > maxTarget {
            reader.cancelReading()
            break
        }
    }
    if reader.status == .failed {
        throw CLIError("AVAssetReader failed during extract: \(reader.error?.localizedDescription ?? "unknown")")
    }
}

func cmdSheet(_ args: [String]) throws {
    let (_, flags) = parseFlags(args)
    guard let mode = flags["mode"], let outPath = flags["out"], let inputsStr = flags["inputs"] else {
        throw CLIError("sheet requires --mode, --out, --inputs")
    }
    let paths = inputsStr.split(separator: ",").map { String($0) }.filter { !$0.isEmpty }
    guard !paths.isEmpty else { throw CLIError("sheet --inputs is empty") }
    var images: [CGImage] = []
    for p in paths {
        guard let src = CGImageSourceCreateWithURL(URL(fileURLWithPath: p) as CFURL, nil),
              let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            throw CLIError("Could not load PNG: \(p)")
        }
        images.append(img)
    }

    let cols = 3
    let rows = max(1, (images.count + cols - 1) / cols)
    let cellW = images[0].width
    let cellH = images[0].height
    let pad = (mode == "anomalies") ? 4 : 3
    let totalW = cols * (cellW + pad * 2)
    let totalH = rows * (cellH + pad * 2)

    let cs = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    let info = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
    guard let ctx = CGContext(data: nil, width: totalW, height: totalH, bitsPerComponent: 8, bytesPerRow: totalW * 4, space: cs, bitmapInfo: info) else {
        throw CLIError("Failed to create contact sheet context")
    }
    ctx.setFillColor(red: 11.0 / 255.0, green: 14.0 / 255.0, blue: 20.0 / 255.0, alpha: 1.0)
    ctx.fill(CGRect(x: 0, y: 0, width: totalW, height: totalH))

    let defaultBorders: [(String, CGFloat)] = (mode == "anomalies")
        ? [("#38bdf8@0.9", 3), ("#ef4444@1.0", 6), ("#22c55e@0.9", 3)]
        : [("#334155@0.9", 2), ("#334155@0.9", 2), ("#334155@0.9", 2)]

    for (i, img) in images.enumerated() {
        let r = i / cols
        let c = i % cols
        let x = c * (cellW + pad * 2) + pad
        // CGContext origin is bottom-left; flip row order so row 0 is top
        let y = (rows - 1 - r) * (cellH + pad * 2) + pad
        let rect = CGRect(x: x, y: y, width: cellW, height: cellH)
        ctx.draw(img, in: rect)

        let (hex, thick) = defaultBorders[c % defaultBorders.count]
        let (cr, cg, cb, ca) = hexToRGBA(hex)
        ctx.setStrokeColor(red: cr, green: cg, blue: cb, alpha: ca)
        ctx.setLineWidth(thick)
        ctx.stroke(rect.insetBy(dx: thick * 0.5, dy: thick * 0.5))
    }

    guard let outImg = ctx.makeImage() else { throw CLIError("Failed to render contact sheet") }
    try savePNG(outImg, to: URL(fileURLWithPath: outPath))
}

func cmdAudio(_ args: [String]) async throws {
    let (pos, flags) = parseFlags(args)
    guard let videoPath = pos.first else { throw CLIError("audio requires <video>") }
    let startSec = flags["start"].flatMap(Double.init)
    let endSec = flags["end"].flatMap(Double.init)

    let url = URL(fileURLWithPath: videoPath)
    let asset = AVURLAsset(url: url)
    let tracks = try await asset.load(.tracks)
    guard let aTrack = tracks.first(where: { $0.mediaType == .audio }) else {
        let out: [String: Any] = ["has_audio": false, "dropouts": [], "window_count": 0]
        let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data("\n".utf8))
        return
    }

    let reader = try AVAssetReader(asset: asset)
    if startSec != nil || endSec != nil {
        let s = max(0.0, startSec ?? 0.0)
        let startCM = CMTime(seconds: s, preferredTimescale: 48000)
        if let e = endSec, e > s {
            reader.timeRange = CMTimeRange(start: startCM, duration: CMTime(seconds: e - s, preferredTimescale: 48000))
        } else {
            reader.timeRange = CMTimeRange(start: startCM, duration: .positiveInfinity)
        }
    }

    let sampleRate = 48000.0
    let settings: [String: Any] = [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVSampleRateKey: sampleRate,
        AVNumberOfChannelsKey: 1,
        AVLinearPCMBitDepthKey: 32,
        AVLinearPCMIsFloatKey: true,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false,
    ]
    let output = AVAssetReaderTrackOutput(track: aTrack, outputSettings: settings)
    output.alwaysCopiesSampleData = false
    reader.add(output)
    guard reader.startReading() else {
        throw CLIError("AVAssetReader audio failed to start: \(reader.error?.localizedDescription ?? "unknown")")
    }

    let winSamples = Int(sampleRate * 0.05) // 50 ms windows
    var winRmsDb: [Double] = []
    var winPeak: [Double] = []
    var curSumSq = 0.0
    var curPeak = 0.0
    var curCount = 0
    let baseTime = max(0.0, startSec ?? 0.0)

    while let sb = output.copyNextSampleBuffer() {
        guard let block = CMSampleBufferGetDataBuffer(sb) else { continue }
        var totalLen = 0
        var dataPtr: UnsafeMutablePointer<Int8>?
        let status = CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &totalLen, dataPointerOut: &dataPtr)
        if status != noErr || dataPtr == nil { continue }
        let floatCount = totalLen / MemoryLayout<Float>.size
        dataPtr!.withMemoryRebound(to: Float.self, capacity: floatCount) { fptr in
            for i in 0..<floatCount {
                let v = Double(fptr[i])
                let av = abs(v)
                curSumSq += v * v
                if av > curPeak { curPeak = av }
                curCount += 1
                if curCount >= winSamples {
                    let rms = sqrt(curSumSq / Double(curCount))
                    let db = rms > 1e-7 ? 20.0 * log10(rms) : -120.0
                    winRmsDb.append(db)
                    winPeak.append(curPeak)
                    curSumSq = 0.0
                    curPeak = 0.0
                    curCount = 0
                }
            }
        }
    }
    if reader.status == .failed {
        throw CLIError("AVAssetReader audio failed: \(reader.error?.localizedDescription ?? "unknown")")
    }

    // Detect mid-playback silence dropouts (>= 150 ms = 3 windows below -45 dBFS bounded by active audio >= -35 dBFS)
    var dropouts: [[String: Any]] = []
    let n = winRmsDb.count
    var i = 0
    while i < n {
        if winRmsDb[i] > -45.0 {
            i += 1
            continue
        }
        let a = i
        while i < n && winRmsDb[i] <= -45.0 { i += 1 }
        let b = i - 1
        let runLen = b - a + 1
        if runLen >= 3 && a > 0 && b < n - 1 {
            let preLo = max(0, a - 40)
            let postHi = min(n, b + 41)
            let preActive = winRmsDb[preLo..<a].contains { $0 >= -35.0 }
            let postActive = winRmsDb[(b + 1)..<postHi].contains { $0 >= -35.0 }
            if preActive && postActive {
                let startT = baseTime + Double(a) * 0.05
                let endT = baseTime + Double(b + 1) * 0.05
                let durMs = Double(runLen) * 50.0
                let minDb = winRmsDb[a...b].min() ?? -120.0
                dropouts.append([
                    "start_sec": (startT * 1000.0).rounded() / 1000.0,
                    "end_sec": (endT * 1000.0).rounded() / 1000.0,
                    "duration_ms": durMs.rounded(),
                    "min_rms_db": (minDb * 10.0).rounded() / 10.0,
                ])
            }
        }
    }

    let out: [String: Any] = [
        "has_audio": true,
        "sample_rate": sampleRate,
        "window_ms": 50.0,
        "window_count": n,
        "max_rms_db": ((winRmsDb.max() ?? -120.0) * 10.0).rounded() / 10.0,
        "dropouts": dropouts,
    ]
    let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

@main
struct MqaAvfDecode {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        guard let cmd = args.first else {
            fail("Usage: macos-avf-decode <probe|stream|extract|sheet|audio> ...")
        }
        let rest = Array(args.dropFirst())
        do {
            switch cmd {
            case "probe":
                try await cmdProbe(rest)
            case "stream":
                try await cmdStream(rest)
            case "extract":
                try await cmdExtract(rest)
            case "sheet":
                try cmdSheet(rest)
            case "audio":
                try await cmdAudio(rest)
            default:
                throw CLIError("Unknown subcommand: \(cmd)")
            }
        } catch {
            fail("\(error)")
        }
    }
}
