// macos-avf-synth.swift — Zero-dependency native macOS AVAssetWriter synthetic H.264 .mov generator
// for testing master-qa-loop temporal-video-audit.py on real compressed video streams (including VFR & audio).
//
// Usage:
//   macos-avf-synth --spec <spec.json> --out <out.mov>

import AVFoundation
import CoreGraphics
import CoreMedia
import CoreVideo
import Foundation

struct SynthError: Error, CustomStringConvertible {
    let description: String
    init(_ m: String) { self.description = m }
}

func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(Data("ERROR: \(msg)\n".utf8))
    exit(1)
}

struct SegmentSpec: Decodable {
    let kind: String
    let frames: Int
    let dt_ms: Double?
    let area: [Double]?
}

struct AudioDropoutSpec: Decodable {
    let start_sec: Double
    let end_sec: Double
}

struct AudioSpec: Decodable {
    let tone_hz: Double?
    let amplitude: Double?
    let dropouts: [AudioDropoutSpec]?
}

struct VideoSpec: Decodable {
    let width: Int?
    let height: Int?
    let fps: Double?
    let codec: String?
    let segments: [SegmentSpec]
    let audio: AudioSpec?
}

func parseArgs(_ args: [String]) -> [String: String] {
    var out: [String: String] = [:]
    var i = 0
    while i < args.count {
        if args[i].hasPrefix("--"), i + 1 < args.count {
            out[String(args[i].dropFirst(2))] = args[i + 1]
            i += 2
        } else {
            i += 1
        }
    }
    return out
}

@inline(__always)
func movingPixel(c: Int, r: Int, w: Int, h: Int, idx: Int) -> (UInt8, UInt8, UInt8) {
    let bar = (idx * 7) % max(1, w)
    let barHalf = max(4, w / 28)
    if abs(c - bar) < barHalf {
        return (230, 225, 210)
    }
    let yBar = (idx * 5) % max(1, h)
    if abs(r - yBar) < max(2, h / 32) {
        return (90, 175, 225)
    }
    let rv = 55 + ((c * 3 + r * 2 + idx * 4) % 130)
    let gv = 60 + ((c * 2 + r * 3 + idx * 3) % 120)
    let bv = 65 + ((c + r * 4 + idx * 5) % 120)
    return (UInt8(rv), UInt8(gv), UInt8(bv))
}

func renderFrame(
    into buffer: CVPixelBuffer,
    width: Int,
    height: Int,
    kind: String,
    globalIdx: Int,
    segIdx: Int,
    segTotal: Int,
    area: [Double]?
) {
    CVPixelBufferLockBaseAddress(buffer, [])
    defer { CVPixelBufferUnlockBaseAddress(buffer, []) }
    guard let base = CVPixelBufferGetBaseAddress(buffer) else { return }
    let bpr = CVPixelBufferGetBytesPerRow(buffer)
    let ptr = base.assumingMemoryBound(to: UInt8.self)

    let ax0 = Int((area?.count == 4 ? area![0] : 0.25) * Double(width))
    let ay0 = Int((area?.count == 4 ? area![1] : 0.08) * Double(height))
    let ax1 = Int((area?.count == 4 ? area![2] : 1.00) * Double(width))
    let ay1 = Int((area?.count == 4 ? area![3] : 0.80) * Double(height))

    let c80x0 = Int(0.10 * Double(width))
    let c80y0 = Int(0.10 * Double(height))
    let c80x1 = Int(0.90 * Double(width))
    let c80y1 = Int(0.90 * Double(height))

    let fadeScale = max(0.0, 1.0 - Double(segIdx) / Double(max(1, segTotal)))
    let tileSize = max(16, width / 20)

    for r in 0..<height {
        let row = ptr.advanced(by: r * bpr)
        for c in 0..<width {
            var red: UInt8 = 0
            var green: UInt8 = 0
            var blue: UInt8 = 0

            switch kind {
            case "moving":
                (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
            case "moving_fast":
                (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx * 4)
            case "black":
                (red, green, blue) = (0, 0, 0)
            case "white":
                (red, green, blue) = (255, 255, 255)
            case "green":
                (red, green, blue) = (0, 215, 0)
            case "magenta":
                (red, green, blue) = (255, 0, 255)
            case "checkerboard":
                let parity = ((c / tileSize) + (r / tileSize)) & 1
                (red, green, blue) = parity == 0 ? (255, 0, 255) : (8, 8, 8)
            case "freeze":
                (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: 42)
            case "fade_out":
                let (mr, mg, mb) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                red = UInt8(Double(mr) * fadeScale)
                green = UInt8(Double(mg) * fadeScale)
                blue = UInt8(Double(mb) * fadeScale)
            case "centered_80_black":
                if c >= c80x0 && c < c80x1 && r >= c80y0 && r < c80y1 {
                    (red, green, blue) = (0, 0, 0)
                } else {
                    (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                }
            case "sidebar_moving":
                if c >= ax0 && c < ax1 && r >= ay0 && r < ay1 {
                    (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                } else {
                    (red, green, blue) = (72, 74, 80)
                }
            case "sidebar_black":
                if c >= ax0 && c < ax1 && r >= ay0 && r < ay1 {
                    (red, green, blue) = (0, 0, 0)
                } else {
                    (red, green, blue) = (72, 74, 80)
                }
            case "sidebar_white":
                if c >= ax0 && c < ax1 && r >= ay0 && r < ay1 {
                    (red, green, blue) = (255, 255, 255)
                } else {
                    (red, green, blue) = (72, 74, 80)
                }
            case "dark_ui_clean":
                // Realistic dark app UI (#101318 chrome + subtle controls + moving center viewport)
                let inViewport = c >= ax0 && c < ax1 && r >= ay0 && r < ay1
                if inViewport {
                    (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                } else if r < ay0 && (c % 48) < 28 && r > 6 && r < ay0 - 6 {
                    // Toolbar buttons
                    (red, green, blue) = (44, 52, 66)
                } else if c < ax0 && (r % 26) < 10 && c > 12 && c < ax0 - 12 {
                    // Sidebar rows
                    (red, green, blue) = (36, 42, 54)
                } else {
                    (red, green, blue) = (16, 19, 24)
                }
            case "light_ui_clean":
                let grid = ((c + globalIdx) % 32) < 4 || (r % 32) < 4
                (red, green, blue) = grid ? (185, 190, 198) : (232, 234, 238)
            case "tear":
                // Authentic horizontal screen tear: top half from previous frame, bottom half from next frame
                let srcIdx = (r < height / 2) ? max(0, (globalIdx - 1) * 4) : ((globalIdx + 1) * 4)
                (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: srcIdx)
            case "nan_block":
                let bx0 = Int(0.35 * Double(width))
                let bx1 = Int(0.60 * Double(width))
                let by0 = Int(0.30 * Double(height))
                let by1 = Int(0.55 * Double(height))
                if c >= bx0 && c < bx1 && r >= by0 && r < by1 {
                    (red, green, blue) = (0, 255, 255)
                } else {
                    (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                }
            case "tone_snap":
                let (mr, mg, mb) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                let gray = 0.2126 * Double(mr) + 0.7152 * Double(mg) + 0.0722 * Double(mb)
                red = UInt8(max(0, min(255, (Double(mr) * 0.5 + gray * 0.5) * 0.58)))
                green = UInt8(max(0, min(255, (Double(mg) * 0.5 + gray * 0.5) * 0.58)))
                blue = UInt8(max(0, min(255, (Double(mb) * 0.5 + gray * 0.5) * 0.58)))
            case "strobe":
                let (mr, mg, mb) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
                if (segIdx & 1) == 0 {
                    red = UInt8(Double(mr) * 0.35)
                    green = UInt8(Double(mg) * 0.35)
                    blue = UInt8(Double(mb) * 0.35)
                } else {
                    (red, green, blue) = (mr, mg, mb)
                }
            default:
                (red, green, blue) = movingPixel(c: c, r: r, w: width, h: height, idx: globalIdx)
            }

            let p = c * 4
            row[p] = blue
            row[p + 1] = green
            row[p + 2] = red
            row[p + 3] = 255
        }
    }
}

func makeAudioBuffer(
    sampleRate: Double,
    startSample: Int,
    sampleCount: Int,
    toneHz: Double,
    amplitude: Double,
    dropouts: [AudioDropoutSpec]
) throws -> CMSampleBuffer {
    var asbd = AudioStreamBasicDescription(
        mSampleRate: sampleRate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 4,
        mFramesPerPacket: 1,
        mBytesPerFrame: 4,
        mChannelsPerFrame: 1,
        mBitsPerChannel: 32,
        mReserved: 0
    )
    var formatDesc: CMAudioFormatDescription?
    let fStatus = CMAudioFormatDescriptionCreate(
        allocator: kCFAllocatorDefault,
        asbd: &asbd,
        layoutSize: 0,
        layout: nil,
        magicCookieSize: 0,
        magicCookie: nil,
        extensions: nil,
        formatDescriptionOut: &formatDesc
    )
    guard fStatus == noErr, let fmt = formatDesc else {
        throw SynthError("CMAudioFormatDescriptionCreate failed: \(fStatus)")
    }

    var samples = [Float](repeating: 0.0, count: sampleCount)
    let twoPi = 2.0 * Double.pi
    for i in 0..<sampleCount {
        let sIdx = startSample + i
        let t = Double(sIdx) / sampleRate
        var muted = false
        for d in dropouts {
            if t >= d.start_sec && t <= d.end_sec {
                muted = true
                break
            }
        }
        if !muted {
            samples[i] = Float(sin(twoPi * toneHz * t) * amplitude)
        }
    }

    let byteSize = sampleCount * MemoryLayout<Float>.size
    var blockBuffer: CMBlockBuffer?
    let bStatus = CMBlockBufferCreateWithMemoryBlock(
        allocator: kCFAllocatorDefault,
        memoryBlock: nil,
        blockLength: byteSize,
        blockAllocator: kCFAllocatorDefault,
        customBlockSource: nil,
        offsetToData: 0,
        dataLength: byteSize,
        flags: 0,
        blockBufferOut: &blockBuffer
    )
    guard bStatus == noErr, let block = blockBuffer else {
        throw SynthError("CMBlockBufferCreate failed: \(bStatus)")
    }
    let rStatus = samples.withUnsafeBytes { raw in
        CMBlockBufferReplaceDataBytes(with: raw.baseAddress!, blockBuffer: block, offsetIntoDestination: 0, dataLength: byteSize)
    }
    guard rStatus == noErr else { throw SynthError("CMBlockBufferReplaceDataBytes failed: \(rStatus)") }

    let pts = CMTime(value: CMTimeValue(startSample), timescale: CMTimeScale(sampleRate))
    var sampleBuffer: CMSampleBuffer?
    var timing = CMSampleTimingInfo(
        duration: CMTime(value: 1, timescale: CMTimeScale(sampleRate)),
        presentationTimeStamp: pts,
        decodeTimeStamp: .invalid
    )
    let sStatus = CMSampleBufferCreate(
        allocator: kCFAllocatorDefault,
        dataBuffer: block,
        dataReady: true,
        makeDataReadyCallback: nil,
        refcon: nil,
        formatDescription: fmt,
        sampleCount: sampleCount,
        sampleTimingEntryCount: 1,
        sampleTimingArray: &timing,
        sampleSizeEntryCount: 0,
        sampleSizeArray: nil,
        sampleBufferOut: &sampleBuffer
    )
    guard sStatus == noErr, let sb = sampleBuffer else {
        throw SynthError("CMSampleBufferCreate audio failed: \(sStatus)")
    }
    return sb
}

@main
struct MqaAvfSynth {
    static func main() async {
        let flags = parseArgs(Array(CommandLine.arguments.dropFirst()))
        guard let specPath = flags["spec"], let outPath = flags["out"] else {
            fail("Usage: macos-avf-synth --spec <spec.json> --out <out.mov>")
        }
        do {
            let data = try Data(contentsOf: URL(fileURLWithPath: specPath))
            let spec = try JSONDecoder().decode(VideoSpec.self, from: data)
            let width = spec.width ?? 320
            let height = spec.height ?? 180
            let fps = spec.fps ?? 60.0
            let defaultDtSec = 1.0 / fps

            let outURL = URL(fileURLWithPath: outPath)
            try? FileManager.default.removeItem(at: outURL)
            let writer = try AVAssetWriter(outputURL: outURL, fileType: .mov)

            let codecType: AVVideoCodecType = (spec.codec == "hevc") ? .hevc : .h264
            let videoSettings: [String: Any] = [
                AVVideoCodecKey: codecType,
                AVVideoWidthKey: width,
                AVVideoHeightKey: height,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: max(1_500_000, width * height * 12),
                    AVVideoExpectedSourceFrameRateKey: Int(fps.rounded()),
                ],
            ]
            let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
            videoInput.expectsMediaDataInRealTime = false
            let adaptor = AVAssetWriterInputPixelBufferAdaptor(
                assetWriterInput: videoInput,
                sourcePixelBufferAttributes: [
                    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                    kCVPixelBufferWidthKey as String: width,
                    kCVPixelBufferHeightKey as String: height,
                ]
            )
            guard writer.canAdd(videoInput) else { throw SynthError("Cannot add video input") }
            writer.add(videoInput)

            var audioInput: AVAssetWriterInput?
            let sampleRate = 48000.0
            if spec.audio != nil {
                let aSettings: [String: Any] = [
                    AVFormatIDKey: kAudioFormatMPEG4AAC,
                    AVSampleRateKey: sampleRate,
                    AVNumberOfChannelsKey: 1,
                    AVEncoderBitRateKey: 128_000,
                ]
                let aIn = AVAssetWriterInput(mediaType: .audio, outputSettings: aSettings)
                aIn.expectsMediaDataInRealTime = false
                if writer.canAdd(aIn) {
                    writer.add(aIn)
                    audioInput = aIn
                }
            }

            guard writer.startWriting() else {
                throw SynthError("startWriting failed: \(writer.error?.localizedDescription ?? "unknown")")
            }
            writer.startSession(atSourceTime: .zero)

            // Flatten segment schedule into frame entries for deadlock-free A/V interleaving
            struct FrameJob {
                let kind: String
                let globalIdx: Int
                let segIdx: Int
                let segTotal: Int
                let area: [Double]?
                let ptsSec: Double
            }
            var frameJobs: [FrameJob] = []
            var curTimeSec = 0.0
            var globalIdx = 0
            for seg in spec.segments {
                let dtSec = seg.dt_ms != nil ? (seg.dt_ms! / 1000.0) : defaultDtSec
                for sIdx in 0..<seg.frames {
                    frameJobs.append(FrameJob(
                        kind: seg.kind,
                        globalIdx: globalIdx,
                        segIdx: sIdx,
                        segTotal: seg.frames,
                        area: seg.area,
                        ptsSec: curTimeSec
                    ))
                    curTimeSec += dtSec
                    globalIdx += 1
                }
            }
            let totalDurSec = curTimeSec
            let totalSamples = Int((totalDurSec * sampleRate).rounded())
            let chunkSize = 2400 // 50 ms audio chunks for fine interleaving
            let toneHz = spec.audio?.tone_hz ?? 440.0
            let amp = spec.audio?.amplitude ?? 0.35
            let dropouts = spec.audio?.dropouts ?? []

            var vIdx = 0
            var audioPos = 0
            var vDone = frameJobs.isEmpty
            var aDone = (audioInput == nil || totalSamples == 0)
            if vDone { videoInput.markAsFinished() }
            if aDone { audioInput?.markAsFinished() }

            var stallSpins = 0
            while !vDone || !aDone {
                var progressed = false
                let vTime = vDone ? Double.greatestFiniteMagnitude : frameJobs[vIdx].ptsSec
                let aTime = aDone ? Double.greatestFiniteMagnitude : (Double(audioPos) / sampleRate)

                if !vDone && videoInput.isReadyForMoreMediaData && (aDone || vTime <= aTime + 0.15) {
                    guard let pool = adaptor.pixelBufferPool else {
                        throw SynthError("PixelBufferPool unavailable")
                    }
                    var pbOut: CVPixelBuffer?
                    let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pbOut)
                    guard status == kCVReturnSuccess, let pb = pbOut else {
                        throw SynthError("CVPixelBufferPoolCreatePixelBuffer failed: \(status)")
                    }
                    let job = frameJobs[vIdx]
                    renderFrame(
                        into: pb,
                        width: width,
                        height: height,
                        kind: job.kind,
                        globalIdx: job.globalIdx,
                        segIdx: job.segIdx,
                        segTotal: job.segTotal,
                        area: job.area
                    )
                    let pts = CMTime(seconds: job.ptsSec, preferredTimescale: 60000)
                    if !adaptor.append(pb, withPresentationTime: pts) {
                        throw SynthError("append frame failed at \(job.globalIdx): \(writer.error?.localizedDescription ?? "unknown")")
                    }
                    vIdx += 1
                    if vIdx >= frameJobs.count {
                        vDone = true
                        videoInput.markAsFinished()
                    }
                    progressed = true
                }

                if !aDone, let aIn = audioInput, aIn.isReadyForMoreMediaData, (vDone || aTime <= vTime + 0.15) {
                    let count = min(chunkSize, totalSamples - audioPos)
                    let sb = try makeAudioBuffer(
                        sampleRate: sampleRate,
                        startSample: audioPos,
                        sampleCount: count,
                        toneHz: toneHz,
                        amplitude: amp,
                        dropouts: dropouts
                    )
                    if !aIn.append(sb) {
                        throw SynthError("append audio failed: \(writer.error?.localizedDescription ?? "unknown")")
                    }
                    audioPos += count
                    if audioPos >= totalSamples {
                        aDone = true
                        aIn.markAsFinished()
                    }
                    progressed = true
                }

                if progressed {
                    stallSpins = 0
                } else {
                    try await Task.sleep(nanoseconds: 1_000_000)
                    stallSpins += 1
                    if stallSpins > 5000 {
                        throw SynthError("AVAssetWriter stalled (vIdx=\(vIdx)/\(frameJobs.count), audioPos=\(audioPos)/\(totalSamples))")
                    }
                }
            }

            await writer.finishWriting()
            if writer.status != .completed {
                throw SynthError("finishWriting status=\(writer.status.rawValue): \(writer.error?.localizedDescription ?? "unknown")")
            }
            let summary: [String: Any] = [
                "out": outPath,
                "frames": globalIdx,
                "duration_sec": (curTimeSec * 1000.0).rounded() / 1000.0,
                "width": width,
                "height": height,
            ]
            let json = try JSONSerialization.data(withJSONObject: summary, options: [.sortedKeys])
            FileHandle.standardOutput.write(json)
            FileHandle.standardOutput.write(Data("\n".utf8))
        } catch {
            fail("\(error)")
        }
    }
}
