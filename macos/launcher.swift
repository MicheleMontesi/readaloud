import Cocoa
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let homeDir: String = {
        if let env = ProcessInfo.processInfo.environment["LETTORE_HOME"], !env.isEmpty { return env }
        if let path = Bundle.main.path(forResource: "home", ofType: "txt"),
           let value = try? String(contentsOfFile: path, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines),
           !value.isEmpty {
            return value
        }
        return FileManager.default.homeDirectoryForCurrentUser.path + "/.lettore-vocale"
    }()

    private let port = ProcessInfo.processInfo.environment["LETTORE_PORT"] ?? "8765"
    private var appURL: URL { URL(string: "http://127.0.0.1:\(port)")! }
    private var healthURL: URL { URL(string: "http://127.0.0.1:\(port)/api/health")! }
    private var statusItem: NSStatusItem?
    private var serverProcess: Process?

    private func isHealthy() -> Bool {
        var req = URLRequest(url: healthURL)
        req.timeoutInterval = 1.0
        let sem = DispatchSemaphore(value: 0)
        var ok = false
        URLSession.shared.dataTask(with: req) { _, resp, _ in
            if let http = resp as? HTTPURLResponse, http.statusCode == 200 { ok = true }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 1.2)
        return ok
    }

    private func openInBrowser() {
        NSWorkspace.shared.open(appURL)
    }

    private func setupMenuBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let btn = item.button {
            if let path = Bundle.main.path(forResource: "MenuBarIcon", ofType: "png"),
               let img = NSImage(contentsOfFile: path) {
                img.size = NSSize(width: 18, height: 18)
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "LV"
            }
            btn.toolTip = "Lettore Vocale attivo"
        }

        let menu = NSMenu()
        menu.autoenablesItems = false

        let status = NSMenuItem(title: "Lettore Vocale attivo", action: nil, keyEquivalent: "")
        status.isEnabled = false
        menu.addItem(status)

        let openItem = NSMenuItem(title: "Apri nel browser", action: #selector(openAction), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "Spegni Lettore Vocale", action: #selector(quitAction), keyEquivalent: "")
        quitItem.target = self
        menu.addItem(quitItem)

        item.menu = menu
        statusItem = item
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if isHealthy() {
            openInBrowser()
            NSApp.terminate(nil)
            return
        }

        setupMenuBar()

        DispatchQueue.global(qos: .userInitiated).async {
            let fm = FileManager.default
            try? fm.createDirectory(atPath: self.homeDir, withIntermediateDirectories: true)
            let logPath = self.homeDir + "/server.log"
            if !fm.fileExists(atPath: logPath) { fm.createFile(atPath: logPath, contents: nil) }
            let logHandle = FileHandle(forWritingAtPath: logPath)
            logHandle?.seekToEndOfFile()

            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: self.homeDir + "/venv/bin/python")
            proc.arguments = ["-m", "app.main"]
            proc.currentDirectoryURL = URL(fileURLWithPath: self.homeDir + "/src")
            var env = ProcessInfo.processInfo.environment
            env["LETTORE_HOME"] = self.homeDir
            env["LETTORE_PORT"] = self.port
            proc.environment = env
            if let handle = logHandle {
                proc.standardOutput = handle
                proc.standardError = handle
            }
            proc.terminationHandler = { _ in
                try? logHandle?.close()
                DispatchQueue.main.async { NSApp.terminate(nil) }
            }

            do {
                try proc.run()
            } catch {
                DispatchQueue.main.async {
                    self.showStartError()
                    NSApp.terminate(nil)
                }
                return
            }

            self.serverProcess = proc
            try? "\(proc.processIdentifier)\n".write(
                toFile: self.homeDir + "/server.pid",
                atomically: true,
                encoding: .utf8
            )

            for _ in 0..<60 {
                if !proc.isRunning { break }
                if self.isHealthy() {
                    DispatchQueue.main.async { self.openInBrowser() }
                    return
                }
                Thread.sleep(forTimeInterval: 0.25)
            }

            proc.terminate()
            DispatchQueue.main.async {
                self.showStartError()
                NSApp.terminate(nil)
            }
        }
    }

    private func showStartError() {
        let alert = NSAlert()
        alert.alertStyle = .critical
        alert.messageText = "Lettore Vocale non si è avviato"
        alert.informativeText = "Controlla il file ~/.lettore-vocale/server.log oppure riprova tra qualche secondo."
        alert.runModal()
    }

    @objc private func openAction() {
        openInBrowser()
    }

    @objc private func quitAction() {
        stopServer()
        NSApp.terminate(nil)
    }

    private func stopServer() {
        if let proc = serverProcess, proc.isRunning {
            proc.terminate()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openInBrowser()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopServer()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
