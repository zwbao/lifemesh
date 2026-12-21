/**
 * GENERATED from packages/dsh-health-ui/src/client.js by scripts/gen-suite-client.mjs — do not edit.
 * The browser half of @lifemesh/dsh-health-suite is the LifeMesh UI's bundle registered under the suite's id.
 */
/**
 * Browser half of @lifemesh/dsh-health-ui — the format dsh-client-modules loads through
 * `exports["./client"]`: a factory handed to `window.__ModuleLoader__.load`. Plain JavaScript, no build.
 *
 * It seats the LifeMesh app in the dsh Web UI: a row in the left sidebar's global panel list whose id
 * addresses the `main` panel registered under the same key. The sidebar owns the click → navigation.
 * The panel itself is the same-origin app the host half serves at /lifemesh/, framed.
 */
window.__ModuleLoader__.load({
  id: "@lifemesh/dsh-health-suite",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");

    const NS = "@lifemesh/dsh-health-suite";
    /** Sidebar list id and main panel key — the two must match. */
    const PANEL_ID = "lifemesh";
    const MOUNT_PATH = "lifemesh/";
    // Browser Cordis services this plugin calls (package.json lists the modules that provide them, so they load first).
    const inject = ["locale", "slots", "layout"];

    const zh = { "panel.label": "LifeMesh", "panel.title": "LifeMesh · 我的健康" };
    const en = { "panel.label": "LifeMesh", "panel.title": "LifeMesh · My health" };

    /** A mesh of connected nodes: the sidebar glyph. */
    function Glyph({ size = 16, active = false }) {
      // The sidebar colours the glyph through `currentColor`; `active` is already reflected by the row it sits in.
      return react.createElement("svg", { viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor", strokeWidth: active ? 2.2 : 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
        react.createElement("path", { d: "M4 6.5l8-3 8 3-8 14z" }),
        react.createElement("path", { d: "M4 6.5l8 5 8-5M12 11.5V20.5" }),
        react.createElement("circle", { cx: 12, cy: 3.5, r: 1.4, fill: "currentColor", stroke: "none" }),
        react.createElement("circle", { cx: 4, cy: 6.5, r: 1.4, fill: "currentColor", stroke: "none" }),
        react.createElement("circle", { cx: 20, cy: 6.5, r: 1.4, fill: "currentColor", stroke: "none" }),
        react.createElement("circle", { cx: 12, cy: 11.5, r: 1.4, fill: "currentColor", stroke: "none" }),
      );
    }

    function appUrl() {
      // Resolved against the document so a deployment behind a path prefix keeps working.
      return `${new URL(MOUNT_PATH, document.baseURI).toString()}?embed=1`;
    }

    const frames = new WeakSet();
    function Panel() {
      // In the official Mac app the collapsed sidebar overlays native window
      // controls on a full-width panel. Reserve that strip outside the iframe,
      // so scrolling the record list cannot put controls underneath it.
      let mounted, geometry;
      return react.createElement("div", { style: { display: "flex", flex: "1 1 auto", minHeight: "0", minWidth: "0", height: "100%" } },
        react.createElement("iframe", {
          ref: (node) => {
            geometry?.disconnect();
            if (mounted) frames.delete(mounted);
            mounted = node?.contentWindow;
            if (mounted) frames.add(mounted);
            const panel = node?.parentElement;
            if (!panel || window.location.protocol !== "dsh-app:" || typeof ResizeObserver === "undefined") return;
            const update = () => {
              const rect = panel.getBoundingClientRect();
              const inset = rect.left < 164 && rect.top < 48 ? 48 - Math.max(0, rect.top) : 0;
              panel.style.paddingBlockStart = inset + "px";
              panel.style.boxSizing = "border-box";
            };
            update();
            geometry = new ResizeObserver(update);
            geometry.observe(panel, { box: "border-box" });
          },
          src: appUrl(),
          title: "LifeMesh",
          allow: "clipboard-write",
          style: { flex: "1 1 auto", width: "100%", height: "100%", border: "0", display: "block", background: "transparent" },
        }),
      );
    }

    function apply(ctx) {
      const t = ctx.locale.bind(NS);
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), "lifemesh-health-ui: dictionaries");
      ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID, locale: NS }, Panel)), "lifemesh-health-ui: main panel");
      ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, order: 60, label: () => t("panel.label") }, Glyph)), "lifemesh-health-ui: sidebar row");
      // The framed app asks to go back to the conversation (same origin only).
      ctx.effect(() => {
        const onMessage = async (event) => {
          if (event.origin !== window.location.origin || !event.data || typeof event.data !== "object") return;
          if (!frames.has(event.source)) return;
          if (event.data.type === "lifemesh:targets" || event.data.type === "lifemesh:draft") {
            const port = event.ports?.[0];
            if (!port) return;
            let result = "unavailable";
            try {
              const workspaces = ctx.get("workspaces")?.list.getSnapshot().items ?? [];
              const navigation = ctx.get("uiWorkspace");
              if (event.data.type === "lifemesh:targets") {
                result = navigation?.openWorkspace ? workspaces.map(({ workspaceId, title }, index) =>
                  ({ id: workspaceId, label: title || "Workspace " + (index + 1) })) : [];
              } else {
                const { text, target } = event.data;
                if (typeof text !== "string" || !text.trim() || text.length > 2000 ||
                    !workspaces.some((item) => item.workspaceId === target)) return;
                const sessions = ctx.get("sessions");
                await navigation.openWorkspace(target, (id) => {
                  if (!frames.has(event.source)) throw Error("Detached frame");
                  const resolver = ctx.get("conversation")?.input;
                  if (resolver?.requestDraftInitialization) {
                    const outcome = resolver.requestDraftInitialization(sessions.binding(id), {
                      prompt: text, whenDraftExists: "keep",
                    });
                    result = outcome === "applied" ? "ready" : "busy";
                  } else {
                    // DSH 0.1 exposes a session-scoped facade instead.
                    const scope = sessions.scope(id);
                    const input = scope && scope.get("conversation")?.input.for(scope);
                    const state = input?.state.getSnapshot();
                    if (state) {
                      result = "busy";
                      if (state.phase === "plain" && state.draft === "" &&
                          !state.attachmentIds.length && !state.occurrences.length) {
                        input.setDraft(text);
                        if (input.state.getSnapshot().draft === text) result = "ready";
                      }
                    }
                  }
                  if (result !== "ready") throw Error("Draft preserved");
                });
              }
            } catch { /* Optional services differ across DSH releases. */ }
            finally { port.postMessage(result); port.close(); }
            return;
          }
          if (event.data.type !== "lifemesh:navigate") return;
          if (event.data.panel !== "conversation") return;
          const port = event.ports?.[0];
          try {
            if (typeof ctx.layout?.selectPanel !== "function") throw Error("Navigation unavailable");
            // The native action preserves the current DSH session. Never use browser history.
            ctx.layout.selectPanel(null);
            port?.postMessage("ready");
          } catch { port?.postMessage("unavailable"); }
          finally { port?.close(); }
        };
        window.addEventListener("message", onMessage);
        return () => window.removeEventListener("message", onMessage);
      }, "lifemesh-health-ui: frame messages");
    }

    exports.name = NS;
    exports.panelId = PANEL_ID;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  },
});
