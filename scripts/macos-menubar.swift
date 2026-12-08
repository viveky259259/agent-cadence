import AppKit
import Foundation

// Optional lightweight macOS Menu Bar companion that polls the local daemon's
// /api/v1/attention endpoint and opens the local web UI in the default browser.
// Compile with: swiftc scripts/macos-menubar.swift -o agents-clock-menubar

final class MenuBarController: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var timer: Timer?
    private let baseURL: String

    init(baseURL: String) {
        self.baseURL = baseURL
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        statusItem.button?.title = "⏱ AC"
        rebuildMenu(attentionCount: 0, statusText: "Connecting…")

        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            self?.pollAttention()
        }
        pollAttention()
    }

    private func pollAttention() {
        guard let url = URL(string: "\(baseURL)/api/v1/attention") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, err in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let err = err {
                    self.statusItem.button?.title = "⏱ !"
                    self.rebuildMenu(attentionCount: 0, statusText: "Daemon offline: \(err.localizedDescription)")
                    return
                }
                guard
                    let data = data,
                    let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                else { return }
                let incidents = (obj["incidents"] as? [Any])?.count ?? 0
                let proposals = (obj["proposals"] as? [Any])?.count ?? 0
                let total = incidents + proposals
                self.statusItem.button?.title = total > 0 ? "⏱ \(total)" : "⏱"
                self.rebuildMenu(
                    attentionCount: total,
                    statusText: "\(incidents) open alert(s), \(proposals) pending approval(s)"
                )
            }
        }.resume()
    }

    private func rebuildMenu(attentionCount: Int, statusText: String) {
        let menu = NSMenu()
        let infoItem = NSMenuItem(title: statusText, action: nil, keyEquivalent: "")
        infoItem.isEnabled = false
        menu.addItem(infoItem)
        menu.addItem(NSMenuItem.separator())

        let openItem = NSMenuItem(title: "Open Local Dashboard (\(attentionCount) pending)", action: #selector(openDashboard), keyEquivalent: "o")
        openItem.target = self
        menu.addItem(openItem)

        menu.addItem(NSMenuItem.separator())
        let quitItem = NSMenuItem(title: "Quit Menu Bar", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)
        statusItem.menu = menu
    }

    @objc private func openDashboard() {
        if let url = URL(string: baseURL) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func quitApp() {
      NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let port = ProcessInfo.processInfo.environment["AGENTS_CLOCK_PORT"] ?? "4873"
let delegate = MenuBarController(baseURL: "http://127.0.0.1:\(port)")
app.delegate = delegate
app.run()
