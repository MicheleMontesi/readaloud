// JXA fallback menu bar controller (used only if swiftc is unavailable during install)
ObjC.import("Cocoa");
ObjC.import("signal");

var env = $.NSProcessInfo.processInfo.environment;
var appUrl = ObjC.unwrap(env.objectForKey("LETTORE_URL")) || "http://127.0.0.1:8765";
var serverPid = parseInt(ObjC.unwrap(env.objectForKey("LETTORE_PID")) || "0", 10);
var iconPath = ObjC.unwrap(env.objectForKey("LETTORE_ICON")) || "";

var app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

function openInBrowser() {
  $.NSWorkspace.sharedWorkspace.openURL($.NSURL.URLWithString($(appUrl)));
}

function stopServer() {
  if (serverPid > 0 && $.kill(serverPid, 0) === 0) {
    $.kill(serverPid, 15);
  }
}

var statusItem = null;

ObjC.registerSubclass({
  name: "LettoreMenuDelegate",
  protocols: ["NSApplicationDelegate"],
  methods: {
    "applicationDidFinishLaunching:": {
      types: ["void", ["id"]],
      implementation: function () {
        statusItem = $.NSStatusBar.systemStatusBar.statusItemWithLength($.NSVariableStatusItemLength);
        var btn = statusItem.button;
        var img = iconPath ? $.NSImage.alloc.initWithContentsOfFile($(iconPath)) : null;
        if (img && img.isValid) {
          img.setSize($.NSMakeSize(18, 18));
          img.setTemplate(true);
          btn.setImage(img);
        } else {
          btn.setTitle($("LV"));
        }
        btn.setToolTip($("Lettore Vocale attivo"));

        var menu = $.NSMenu.alloc.init;
        menu.setAutoenablesItems(false);

        var st = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($("Lettore Vocale attivo"), null, $(""));
        st.setEnabled(false);
        menu.addItem(st);

        var op = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($("Apri nel browser"), "openBrowser:", $(""));
        op.setTarget(this);
        menu.addItem(op);

        menu.addItem($.NSMenuItem.separatorItem);

        var qt = $.NSMenuItem.alloc.initWithTitleActionKeyEquivalent($("Spegni Lettore Vocale"), "quitApp:", $(""));
        qt.setTarget(this);
        menu.addItem(qt);

        statusItem.setMenu(menu);
        $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(1.5, this, "checkServer:", null, true);
      }
    },
    "openBrowser:": { types: ["void", ["id"]], implementation: function () { openInBrowser(); } },
    "quitApp:": { types: ["void", ["id"]], implementation: function () { stopServer(); app.terminate(null); } },
    "checkServer:": {
      types: ["void", ["id"]],
      implementation: function () {
        if (serverPid > 0 && $.kill(serverPid, 0) !== 0) app.terminate(null);
      }
    },
    "applicationShouldHandleReopen:hasVisibleWindows:": {
      types: ["bool", ["id", "bool"]],
      implementation: function () { openInBrowser(); return true; }
    },
    "applicationWillTerminate:": { types: ["void", ["id"]], implementation: function () { stopServer(); } }
  }
});

var delegate = $.LettoreMenuDelegate.alloc.init;
app.setDelegate(delegate);
app.run;
