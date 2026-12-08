// master-qa-loop iOS XCUITest Runner Template
// Drop into any iOS UITest target to run:
//   1. iOS 17+ performAccessibilityAudit(for: .all) with structured JSON export
//   2. Accessibility hierarchy snapshot + Plan-1B Measurement JSON export
//   3. Real-touch gesture stress sequences (rapid taps, swipe/scroll, background/foreground resume)
//
// Configure via launch environment variables:
//   MQA_SCREEN       (default: "main")
//   MQA_VARIANT      (default: "light")
//   MQA_OUT_DIR      (default: NSTemporaryDirectory()/mqa-ios)
//   MQA_DEBUG_PORT   (optional Tier-2 loopback debug introspection port on 127.0.0.1)

import Foundation
import UIKit
import XCTest

// MARK: - Configuration

public struct MQAConfig: Sendable {
    public let screen: String
    public let variant: String
    public let outputDirectory: URL
    public let minTouchTargetPt: Double
    public let debugPort: Int?

    public static func fromEnvironment(_ env: [String: String] = ProcessInfo.processInfo.environment) -> MQAConfig {
        let screen = env["MQA_SCREEN"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let variant = env["MQA_VARIANT"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let outDirPath = env["MQA_OUT_DIR"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseDir: URL
        if let outDirPath, !outDirPath.isEmpty {
            baseDir = URL(fileURLWithPath: outDirPath, isDirectory: true)
        } else {
            baseDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
                .appendingPathComponent("mqa-ios", isDirectory: true)
        }
        let port = env["MQA_DEBUG_PORT"].flatMap(Int.init)
        return MQAConfig(
            screen: (screen?.isEmpty == false) ? screen! : "main",
            variant: (variant?.isEmpty == false) ? variant! : "light",
            outputDirectory: baseDir,
            minTouchTargetPt: 44.0,
            debugPort: port
        )
    }
}

// MARK: - Snapshot & Plan-1B Measurement Data Models

public struct MQAFrame: Codable, Sendable {
    public let x: Double
    public let y: Double
    public let w: Double
    public let h: Double
}

public struct MQAPropValue: Codable, Sendable {
    public let value: AnyCodableValue
    public let how: String
}

public enum AnyCodableValue: Codable, Sendable {
    case string(String)
    case number(Double)

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let n = try? container.decode(Double.self) {
            self = .number(n)
        } else {
            self = .string(try container.decode(String.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        }
    }
}

public struct MQAPlan1BElement: Codable, Sendable {
    public let id: String
    public let role: String
    public let component: String?
    public let label: String?
    public let parent: String?
    public let frame: MQAFrame
    public let props: [String: MQAPropValue]?
}

public struct MQAPlan1BMeasurement: Codable, Sendable {
    public let screen: String
    public let variant: String
    public let captured_at: String
    public let elements: [MQAPlan1BElement]
    public let evidence: [String]
}

public struct MQARawSnapshotNode: Codable, Sendable {
    public let identifier: String
    public let label: String
    public let title: String
    public let elementType: UInt
    public let role: String
    public let isEnabled: Bool
    public let isSelected: Bool
    public let frame: MQAFrame
    public let children: [MQARawSnapshotNode]
}

public struct MQADynamicTypeMetadata: Codable, Sendable {
    public let contentSizeCategory: String
    public let appearance: String
    public let increaseContrast: Bool
    public let horizontalSizeClass: String
    public let verticalSizeClass: String
}

public struct MQARawSnapshotEnvelope: Codable, Sendable {
    public let screen: String
    public let variant: String
    public let captured_at: String
    public let scaleFactor: Double
    public let coordinateSpace: String
    public let colorSpace: String
    public let screenSizePt: [String: Double]
    public let dynamicType: MQADynamicTypeMetadata
    public let evidence: [String]
    public let root: MQARawSnapshotNode
}

public struct MQAAccessibilityAuditIssueRecord: Codable, Sendable {
    public let auditType: String
    public let compactDescription: String
    public let detailedDescription: String
    public let elementIdentifier: String?
    public let elementLabel: String?
}

public struct MQAAccessibilityAuditReport: Codable, Sendable {
    public let screen: String
    public let variant: String
    public let captured_at: String
    public let issueCount: Int
    public let accessibilityIssues: [MQAAccessibilityAuditIssueRecord]
}

// MARK: - Snapshot & Plan-1B Exporter

@MainActor
public final class MQASnapshotExporter {
    public static func roleName(for elementType: XCUIElement.ElementType) -> String {
        switch elementType {
        case .application: return "application"
        case .window: return "window"
        case .button, .popUpButton, .menuButton, .disclosureTriangle: return "button"
        case .staticText: return "text"
        case .textField, .secureTextField, .textView, .comboBox: return "input"
        case .searchField: return "search"
        case .switch, .toggle, .checkBox, .radioButton: return "toggle"
        case .slider: return "slider"
        case .stepper: return "stepper"
        case .navigationBar: return "navigation"
        case .tabBar: return "tabbar"
        case .tab: return "tab"
        case .toolbar: return "toolbar"
        case .table, .collectionView, .outline: return "list"
        case .cell, .tableRow, .outlineRow: return "list-item"
        case .scrollView: return "scroll"
        case .image, .icon: return "image"
        case .link: return "link"
        case .alert: return "alert"
        case .dialog: return "dialog"
        case .sheet: return "sheet"
        case .popover: return "popover"
        case .picker, .pickerWheel, .datePicker: return "picker"
        case .webView: return "webview"
        case .statusBar: return "status-bar"
        default: return "group"
        }
    }

    private static func round2(_ value: CGFloat) -> Double {
        (Double(value) * 100.0).rounded() / 100.0
    }

    private static func sanitizeId(_ raw: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
        let mapped = raw.unicodeScalars.map { allowed.contains($0) ? Character($0) : "-" }
        let collapsed = String(mapped).trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return String(collapsed.prefix(48))
    }

    private static func convertRawNode(_ snapshot: XCUIElementSnapshot) -> MQARawSnapshotNode {
        let f = snapshot.frame
        let frame = MQAFrame(
            x: round2(f.origin.x),
            y: round2(f.origin.y),
            w: round2(f.size.width),
            h: round2(f.size.height)
        )
        return MQARawSnapshotNode(
            identifier: snapshot.identifier,
            label: snapshot.label,
            title: snapshot.title,
            elementType: snapshot.elementType.rawValue,
            role: roleName(for: snapshot.elementType),
            isEnabled: snapshot.isEnabled,
            isSelected: snapshot.isSelected,
            frame: frame,
            children: snapshot.children.map(convertRawNode)
        )
    }

    private static func flattenPlan1B(
        node: MQARawSnapshotNode,
        parentId: String?,
        treePath: String,
        usedIds: inout Set<String>,
        out: inout [MQAPlan1BElement]
    ) {
        let ident = sanitizeId(node.identifier)
        let lbl = sanitizeId(node.label.isEmpty ? node.title : node.label)
        var base: String
        if !ident.isEmpty {
            base = usedIds.contains(ident) ? "\(node.role):\(ident):\(treePath)" : ident
        } else if !lbl.isEmpty {
            base = "\(node.role):\(lbl):\(treePath)"
        } else {
            base = "\(node.role):\(treePath)"
        }
        var uniqueId = base
        var suffix = 2
        while usedIds.contains(uniqueId) {
            uniqueId = "\(base)-\(suffix)"
            suffix += 1
        }
        usedIds.insert(uniqueId)

        let displayLabel = !node.label.isEmpty ? node.label : (!node.title.isEmpty ? node.title : nil)
        out.append(
            MQAPlan1BElement(
                id: uniqueId,
                role: node.role,
                component: nil,
                label: displayLabel,
                parent: parentId,
                frame: node.frame,
                props: nil
            )
        )

        for (index, child) in node.children.enumerated() {
            flattenPlan1B(
                node: child,
                parentId: uniqueId,
                treePath: "\(treePath).\(index)",
                usedIds: &usedIds,
                out: &out
            )
        }
    }

    public static func exportSnapshot(
        app: XCUIApplication,
        config: MQAConfig,
        testCase: XCTestCase
    ) throws -> (measurementURL: URL, rawSnapshotURL: URL, screenshotURL: URL) {
        try FileManager.default.createDirectory(at: config.outputDirectory, withIntermediateDirectories: true)

        let timestamp = ISO8601DateFormatter().string(from: Date())
        let screenshotName = "\(config.screen)-\(config.variant).png"
        let screenshotURL = config.outputDirectory.appendingPathComponent(screenshotName)
        let screenshot = app.screenshot()
        try screenshot.pngRepresentation.write(to: screenshotURL)

        let screenshotAttachment = XCTAttachment(screenshot: screenshot)
        screenshotAttachment.name = "mqa-screenshot-\(config.screen)-\(config.variant)"
        screenshotAttachment.lifetime = .keepAlways
        testCase.add(screenshotAttachment)

        let rootSnapshot = try app.snapshot()
        let rawRoot = convertRawNode(rootSnapshot)
        let screenSize = app.frame.size
        let scale = Double(screenshot.image.scale)
        let hClass = app.horizontalSizeClass == .regular ? "regular" : "compact"
        let vClass = app.verticalSizeClass == .regular ? "regular" : "compact"

        let dynamicType = MQADynamicTypeMetadata(
            contentSizeCategory: UIApplication.shared.preferredContentSizeCategory.rawValue,
            appearance: config.variant,
            increaseContrast: UIAccessibility.isDarkerSystemColorsEnabled,
            horizontalSizeClass: hClass,
            verticalSizeClass: vClass
        )

        let rawEnvelope = MQARawSnapshotEnvelope(
            screen: config.screen,
            variant: config.variant,
            captured_at: timestamp,
            scaleFactor: scale > 0 ? scale : 3.0,
            coordinateSpace: "points",
            colorSpace: "display-p3",
            screenSizePt: ["width": round2(screenSize.width), "height": round2(screenSize.height)],
            dynamicType: dynamicType,
            evidence: [screenshotName],
            root: rawRoot
        )

        var usedIds = Set<String>()
        var plan1BElements: [MQAPlan1BElement] = []
        flattenPlan1B(node: rawRoot, parentId: nil, treePath: "0", usedIds: &usedIds, out: &plan1BElements)

        let measurement = MQAPlan1BMeasurement(
            screen: config.screen,
            variant: config.variant,
            captured_at: timestamp,
            elements: plan1BElements,
            evidence: [screenshotName]
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]

        let rawURL = config.outputDirectory.appendingPathComponent("snapshot-\(config.screen)-\(config.variant).json")
        let rawData = try encoder.encode(rawEnvelope)
        try rawData.write(to: rawURL)

        let measurementURL = config.outputDirectory.appendingPathComponent("measurement-\(config.screen)-\(config.variant).json")
        let measurementData = try encoder.encode(measurement)
        try measurementData.write(to: measurementURL)

        let jsonAttachment = XCTAttachment(data: measurementData, uniformTypeIdentifier: "public.json")
        jsonAttachment.name = "mqa-measurement-\(config.screen)-\(config.variant).json"
        jsonAttachment.lifetime = .keepAlways
        testCase.add(jsonAttachment)

        return (measurementURL, rawURL, screenshotURL)
    }
}

// MARK: - Real-Touch Gesture & Stress Helper

@MainActor
public final class MQAGestureHelper {
    private let app: XCUIApplication

    public init(app: XCUIApplication) {
        self.app = app
    }

    public func tapNormalized(dx: CGFloat, dy: CGFloat) {
        let coord = app.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: dy))
        coord.tap()
    }

    public func doubleTapNormalized(dx: CGFloat, dy: CGFloat) {
        let coord = app.coordinate(withNormalizedOffset: CGVector(dx: dx, dy: dy))
        coord.doubleTap()
    }

    public func dragNormalized(
        from start: CGVector,
        to end: CGVector,
        pressDuration: TimeInterval = 0.08
    ) {
        let startCoord = app.coordinate(withNormalizedOffset: start)
        let endCoord = app.coordinate(withNormalizedOffset: end)
        startCoord.press(forDuration: pressDuration, thenDragTo: endCoord)
    }

    public func rapidTapStress(element: XCUIElement, count: Int = 5, intervalSec: TimeInterval = 0.08) {
        guard element.waitForExistence(timeout: 3.0) else { return }
        for _ in 0..<max(1, count) {
            element.tap()
            Thread.sleep(forTimeInterval: intervalSec)
        }
    }

    public func swipeScrollStress(element: XCUIElement, cycles: Int = 3) {
        guard element.waitForExistence(timeout: 3.0) else { return }
        for _ in 0..<max(1, cycles) {
            element.swipeUp(velocity: .fast)
            Thread.sleep(forTimeInterval: 0.15)
            element.swipeDown(velocity: .fast)
            Thread.sleep(forTimeInterval: 0.15)
        }
    }

    public func backgroundAndRestoreStress(backgroundDurationSec: TimeInterval = 1.5) {
        XCUIDevice.shared.press(.home)
        Thread.sleep(forTimeInterval: max(0.5, backgroundDurationSec))
        app.activate()
        _ = app.wait(for: .runningForeground, timeout: 10.0)
    }

    public func orientationRoundTripStress() {
        let original = XCUIDevice.shared.orientation
        XCUIDevice.shared.orientation = .landscapeLeft
        Thread.sleep(forTimeInterval: 0.4)
        XCUIDevice.shared.orientation = .portrait
        Thread.sleep(forTimeInterval: 0.4)
        if original.isValidInterfaceOrientation {
            XCUIDevice.shared.orientation = original
        }
    }
}

// MARK: - Drop-In Base XCUITestCase

@MainActor
open class MQABaseUITestCase: XCTestCase {
    public var app: XCUIApplication!
    public var mqaConfig: MQAConfig = .fromEnvironment()

    open override func setUpWithError() throws {
        try super.setUpWithError()
        continueAfterFailure = true
        mqaConfig = .fromEnvironment()
        app = XCUIApplication()
        app.launch()
    }

    public func runAccessibilityAuditAndExport() throws -> MQAAccessibilityAuditReport {
        try FileManager.default.createDirectory(at: mqaConfig.outputDirectory, withIntermediateDirectories: true)
        var collected: [MQAAccessibilityAuditIssueRecord] = []

        if #available(iOS 17.0, *) {
            try app.performAccessibilityAudit(for: .all) { issue in
                let record = MQAAccessibilityAuditIssueRecord(
                    auditType: String(describing: issue.auditType),
                    compactDescription: issue.compactDescription,
                    detailedDescription: issue.detailedDescription,
                    elementIdentifier: issue.element?.identifier,
                    elementLabel: issue.element?.label
                )
                collected.append(record)
                // Return true so the audit collects ALL issues across the screen instead of aborting on #1.
                return true
            }
        }

        let report = MQAAccessibilityAuditReport(
            screen: mqaConfig.screen,
            variant: mqaConfig.variant,
            captured_at: ISO8601DateFormatter().string(from: Date()),
            issueCount: collected.count,
            accessibilityIssues: collected
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(report)
        let outURL = mqaConfig.outputDirectory.appendingPathComponent(
            "accessibility-audit-\(mqaConfig.screen)-\(mqaConfig.variant).json"
        )
        try data.write(to: outURL)

        let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.json")
        attachment.name = "mqa-accessibility-audit-\(mqaConfig.screen)-\(mqaConfig.variant).json"
        attachment.lifetime = .keepAlways
        add(attachment)

        return report
    }

    public func testMQAAccessibilityAuditAndMeasurement() throws {
        _ = try MQASnapshotExporter.exportSnapshot(app: app, config: mqaConfig, testCase: self)
        let auditReport = try runAccessibilityAuditAndExport()
        XCTAssertEqual(
            auditReport.issueCount,
            0,
            "Accessibility audit found \(auditReport.issueCount) issue(s) on \(mqaConfig.screen) / \(mqaConfig.variant)."
        )
    }

    public func testMQAGestureAndLifecycleStress() throws {
        let gestures = MQAGestureHelper(app: app)
        if let firstScroll = app.scrollViews.allElementsBoundByIndex.first {
            gestures.swipeScrollStress(element: firstScroll, cycles: 2)
        }
        if let firstButton = app.buttons.allElementsBoundByIndex.first {
            gestures.rapidTapStress(element: firstButton, count: 3, intervalSec: 0.1)
        }
        gestures.backgroundAndRestoreStress(backgroundDurationSec: 1.0)
        XCTAssertEqual(app.state, .runningForeground, "App failed to resume cleanly to foreground.")
        _ = try MQASnapshotExporter.exportSnapshot(app: app, config: mqaConfig, testCase: self)
    }
}
