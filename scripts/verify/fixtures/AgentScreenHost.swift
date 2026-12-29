import AppKit
import CoreGraphics

@MainActor
final class AgentScreenHost: NSObject, NSApplicationDelegate {
    private var windows: [String: NSWindow] = [:]
    private var activations = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSWorkspace.shared.notificationCenter.addObserver(
            self, selector: #selector(activated), name: NSWorkspace.didActivateApplicationNotification, object: nil
        )
        let screen = NSScreen.main!.visibleFrame
        for (index, name) in ["target", "sibling"].enumerated() {
            let frame = NSRect(x: screen.minX + 35 + CGFloat(index * 90), y: screen.minY + 40 + CGFloat(index * 100),
                               width: 500, height: 300)
            let window = NSWindow(contentRect: frame, styleMask: [.titled, .resizable, .miniaturizable, .closable],
                                  backing: .buffered, defer: false)
            window.title = "Pi CUA Agent Screen: \(name)"
            window.isReleasedWhenClosed = false
            windows[name] = window
            window.orderBack(nil)
        }
        send(["ready": true, "pid": ProcessInfo.processInfo.processIdentifier])
        DispatchQueue.global(qos: .utility).async { [self] in
            while let line = readLine() {
                DispatchQueue.main.async { self.command(line) }
            }
            DispatchQueue.main.async { NSApp.stop(nil) }
        }
    }

    @objc private func activated(_ notification: Notification) { activations += 1 }

    private func send(_ value: [String: Any]) {
        let data = try! JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
        FileHandle.standardOutput.write(data + Data([10]))
    }

    private func windowState(_ window: NSWindow) -> [String: Any] {
        let id = CGWindowID(window.windowNumber)
        let list = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]]
        let bounds = list?.first?[kCGWindowBounds as String] as? [String: Any]
        return ["id": id, "minimized": window.isMiniaturized, "bounds": bounds as Any? ?? NSNull()]
    }

    private func command(_ line: String) {
        let words = line.split(separator: " ")
        switch words.first {
        case "state":
            var state: [String: Any] = [
                "windows": windows.mapValues(windowState), "activations": activations,
                "frontPid": NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1,
            ]
            if words.count == 2, let id = UInt32(words[1]) {
                let bounds = CGDisplayBounds(id)
                if !bounds.isNull && !bounds.isEmpty {
                    state["display"] = ["X": bounds.minX, "Y": bounds.minY, "Width": bounds.width, "Height": bounds.height]
                }
            }
            send(state)
        case "resize":
            guard words.count == 4, let window = windows[String(words[1])],
                  let width = Double(words[2]), let height = Double(words[3]),
                  width.isFinite, height.isFinite, width >= 120, height >= 120, width <= 3000, height <= 3000
            else { return send(["error": "expected resize target|sibling WIDTH HEIGHT"]) }
            window.setContentSize(NSSize(width: width, height: height))
            send(["ok": true])
        case "minimize":
            guard words.count == 2, let window = windows[String(words[1])]
            else { return send(["error": "expected minimize target|sibling"]) }
            window.miniaturize(nil)
            send(["ok": true])
        case "hang":
            guard words.count == 2, let seconds = Double(words[1]), seconds >= 0, seconds <= 3
            else { return send(["error": "expected hang SECONDS (0–3)"]) }
            send(["blocking": true])
            Thread.sleep(forTimeInterval: seconds)
            send(["unblocked": true])
        default:
            send(["error": "unknown command"])
        }
    }
}

@main
struct Main {
    @MainActor static func main() {
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let host = AgentScreenHost()
        app.delegate = host
        app.run()
        withExtendedLifetime(host) {}
    }
}
