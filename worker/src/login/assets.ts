import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, posix, resolve } from "node:path";

const require = createRequire(import.meta.url);

function findNovncRoot(): string | null {
  try {
    const entryPath = require.resolve("@novnc/novnc");
    // @novnc/novnc exports ./core/rfb.js, so its package root is one directory above core/
    return resolve(dirname(entryPath), "..");
  } catch {
    return null;
  }
}

const NOVNC_ROOT = findNovncRoot();

export const LOGIN_CSS = `:root{color-scheme:light dark;--bg:#f4f4f3;--card:#fff;--field:#fafaf9;--fg:#1a1a19;--soft:#4f4f4c;--muted:#70706c;--line:rgba(26,26,25,.12);--line-strong:rgba(26,26,25,.24);--solid:#1a1a19;--solid-fg:#fff;--good:#22744a;--bad:#a3261c;--bad-bg:rgba(163,38,28,.07)}
@media (prefers-color-scheme:dark){:root{--bg:#131313;--card:#1c1c1b;--field:#161616;--fg:#ededeb;--soft:#b5b5b0;--muted:#8d8d88;--line:rgba(237,237,235,.1);--line-strong:rgba(237,237,235,.22);--solid:#ededeb;--solid-fg:#161616;--good:#6fc497;--bad:#f1948a;--bad-bg:rgba(241,148,138,.09)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;padding:20px;background:var(--bg);color:var(--fg);font:400 14px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
.wrap{max-width:1360px;margin:0 auto;display:grid;grid-template-columns:320px 1fr;gap:20px;align-items:start}
@media (max-width:960px){.wrap{grid-template-columns:1fr}}
.panel,.viewer{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
h1{margin:0 0 8px;font-size:18px;font-weight:600}
p.lead{margin:0 0 16px;font-size:13px;color:var(--soft)}
.sites{display:flex;flex-direction:column;gap:12px;margin-bottom:16px}
.site{border:1px solid var(--line);border-radius:10px;padding:12px;background:var(--field)}
.site-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;font-weight:600}
.badge{font-size:13px;font-weight:500}
.badge.ok{color:var(--good)}
.badge.no{color:var(--muted)}
.hint{margin:6px 0 0;font-size:12px;color:var(--bad)}
button{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:38px;padding:8px 14px;border-radius:8px;border:1px solid var(--line-strong);background:var(--card);color:var(--fg);font:500 13px/1.3 inherit;cursor:pointer}
button:hover{opacity:.88}
button:disabled{opacity:.5;cursor:not-allowed}
button.primary{background:var(--solid);color:var(--solid-fg);border-color:transparent;min-height:44px;font-size:14px;margin-top:8px}
.msg{margin:12px 0 0;padding:10px 12px;border-radius:8px;font-size:13px;border:1px solid var(--line);background:var(--field);display:none}
.msg.show{display:block}
.msg.err{border-color:var(--bad);background:var(--bad-bg);color:var(--bad)}
.vnc-bar{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px;font-size:13px;color:var(--soft)}
.vnc-bar button{width:auto;min-height:30px;padding:4px 10px}
#vnc-screen{width:100%;height:75vh;min-height:540px;background:#111;border-radius:10px;overflow:hidden;border:1px solid var(--line)}
`;

export const LOGIN_JS = `import RFB from "/login/assets/novnc/core/rfb.js";

const screen = document.getElementById("vnc-screen");
const vncState = document.getElementById("vnc-state");
const reconnectBtn = document.getElementById("reconnect-btn");
const harvestBtn = document.getElementById("harvest-btn");
const feedback = document.getElementById("feedback");

let rfb = null;

function setFeedback(text, isError) {
  feedback.textContent = text;
  feedback.className = "msg show" + (isError ? " err" : "");
}

function connectVnc() {
  if (rfb) {
    try { rfb.disconnect(); } catch {}
    rfb = null;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  vncState.textContent = "Verbinde…";
  rfb = new RFB(screen, proto + "//" + location.host + "/login/vnc");
  rfb.scaleViewport = true;
  rfb.resizeSession = false;
  rfb.addEventListener("connect", () => {
    vncState.textContent = "Verbunden (Remote-Chrome)";
  });
  rfb.addEventListener("disconnect", () => {
    vncState.textContent = "Getrennt";
  });
}

function applyStatuses(sites, harvest) {
  for (const site of ["kleinanzeigen", "wggesucht", "immoscout"]) {
    const badge = document.getElementById("status-" + site);
    const hint = document.getElementById("hint-" + site);
    const info = sites && sites[site];
    const connected = Boolean(info && info.connected);
    badge.textContent = connected ? "✅ Verbunden" : "❌ Nicht verbunden";
    badge.className = "badge " + (connected ? "ok" : "no");
    const h = harvest && harvest[site];
    if (h && !h.saved && !h.skipped && h.reason) {
      hint.textContent = h.reason;
    } else {
      hint.textContent = "";
    }
  }
}

async function refreshStatus() {
  try {
    const res = await fetch("/login/status", { credentials: "same-origin" });
    if (!res.ok) return;
    const data = await res.json();
    applyStatuses(data.sites, null);
  } catch {}
}

for (const btn of document.querySelectorAll("[data-open-site]")) {
  btn.addEventListener("click", async () => {
    const site = btn.getAttribute("data-open-site");
    btn.disabled = true;
    try {
      const res = await fetch("/login/open", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ site }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFeedback(data.error || "Seite konnte nicht geöffnet werden.", true);
      } else {
        setFeedback("Login-Seite im Remote-Browser geöffnet.", false);
      }
    } catch {
      setFeedback("Netzwerkfehler beim Öffnen der Seite.", true);
    } finally {
      btn.disabled = false;
    }
  });
}

harvestBtn.addEventListener("click", async () => {
  harvestBtn.disabled = true;
  setFeedback("Übernehme Sitzungen aus dem Remote-Browser…", false);
  try {
    const res = await fetch("/login/harvest", {
      method: "POST",
      credentials: "same-origin",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFeedback(data.error || "Übernahme fehlgeschlagen.", true);
      return;
    }
    applyStatuses(data.status && data.status.sites, data.harvest);
    const saved = Object.values(data.harvest || {}).filter((item) => item && item.saved).length;
    setFeedback(saved > 0 ? "Sitzungen übernommen (" + saved + " aktualisiert). Remote-Browser wieder im Login-Modus." : "Keine neuen Sitzungen gespeichert.", saved === 0);
    setTimeout(connectVnc, 800);
  } catch {
    setFeedback("Netzwerkfehler bei der Übernahme.", true);
  } finally {
    harvestBtn.disabled = false;
  }
});

reconnectBtn.addEventListener("click", connectVnc);
connectVnc();
refreshStatus();
`;

export function serveLoginAsset(subpath: string): Response | null {
  if (subpath === "login.css") {
    return new Response(LOGIN_CSS, {
      status: 200,
      headers: {
        "Content-Type": "text/css; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }
  if (subpath === "login.js") {
    return new Response(LOGIN_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }
  if (subpath.startsWith("novnc/")) {
    if (!NOVNC_ROOT) return null;
    const rel = posix.normalize(subpath.slice("novnc/".length));
    if (rel.startsWith("..") || rel.startsWith("/") || !rel.endsWith(".js")) return null;
    if (!rel.startsWith("core/") && !rel.startsWith("vendor/")) return null;
    const full = resolve(NOVNC_ROOT, rel);
    const rootWithSep = NOVNC_ROOT.endsWith("/") ? NOVNC_ROOT : `${NOVNC_ROOT}/`;
    if (!full.startsWith(rootWithSep) || !existsSync(full)) return null;
    return new Response(readFileSync(full), {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }
  return null;
}
