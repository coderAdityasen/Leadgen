import { isLoopbackOrigin, originPattern, parseServerOrigin } from "./serverOrigin.js";

type WhatsAppState = "none" | "loading" | "logged_out" | "ready";

const ROLE_LABEL: Record<string, string> = { sender: "Sending", grace: "Taking over", standby: "Standby" };

const WA_TEXT: Record<WhatsAppState, { title: string; text: string; link?: boolean }> = {
  ready: { title: "WhatsApp Web is connected", text: "Messages from Lead Desk are sent from this browser." },
  loading: { title: "WhatsApp Web is loading…", text: "Keep the WhatsApp Web tab open while it finishes." },
  logged_out: {
    title: "Scan the QR code",
    text: "WhatsApp Web is open but not logged in. On your phone: WhatsApp → Linked devices → Link a device.",
  },
  none: { title: "WhatsApp Web is not open", text: "Open WhatsApp Web in this browser and keep the tab open.", link: true },
};

function renderWhatsApp(state: WhatsAppState) {
  const box = document.getElementById("wa-status")!;
  const info = WA_TEXT[state] ?? WA_TEXT.none;
  box.className = `wa wa-${state}`;
  document.getElementById("wa-title")!.textContent = info.title;
  const text = document.getElementById("wa-text")!;
  text.textContent = info.text + (info.link ? " " : "");
  if (info.link) {
    const a = document.createElement("a");
    a.href = "https://web.whatsapp.com/";
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = "Open WhatsApp Web";
    a.addEventListener("click", (e) => {
      e.preventDefault();
      void chrome.tabs.create({ url: "https://web.whatsapp.com/" });
    });
    text.appendChild(a);
  }
}

function updateUI() {
  chrome.runtime.sendMessage({ channel: "leaddesk", type: "leaddesk.popup.status" }, (res) => {
    if (chrome.runtime.lastError || !res) return;

    const unpairedView = document.getElementById("unpaired-view")!;
    const pairedView = document.getElementById("paired-view")!;
    const badge = document.getElementById("role-badge")!;

    if (res.paired) {
      unpairedView.style.display = "none";
      pairedView.style.display = "block";

      document.getElementById("paired-label")!.textContent = res.deviceLabel || "Connected";
      const server = document.getElementById("paired-server")!;
      server.textContent = (res.serverUrl || "").replace(/^https?:\/\//, "");
      server.title = res.serverUrl || "";
      document.getElementById("paired-tab")!.textContent = res.senderTabId
        ? "WhatsApp Web tab"
        : res.hasEligibleTab
          ? "Ready (another computer is sending)"
          : "No WhatsApp tab";

      const role = res.role || "standby";
      badge.textContent = ROLE_LABEL[role] ?? role;
      badge.className = `badge badge-${role}`;
      renderWhatsApp((res.whatsapp as WhatsAppState) || (res.hasEligibleTab ? "ready" : "none"));
    } else {
      unpairedView.style.display = "block";
      pairedView.style.display = "none";

      badge.textContent = "Not connected";
      badge.className = "badge badge-unpaired";
    }
  });
}

document.addEventListener("DOMContentLoaded", () => {
  updateUI();
  // Keep the status live while the popup is open (WhatsApp tab opened, QR scanned, role changes).
  window.setInterval(updateUI, 2000);

  const codeInput = document.getElementById("pairing-code") as HTMLInputElement;
  codeInput.addEventListener("input", () => {
    const pos = codeInput.selectionStart;
    codeInput.value = codeInput.value.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (pos !== null) codeInput.setSelectionRange(pos, pos);
  });

  const pairBtn = document.getElementById("pair-btn")!;
  const errorDiv = document.getElementById("pair-error")!;

  pairBtn.addEventListener("click", () => {
    errorDiv.style.display = "none";
    const parsed = parseServerOrigin((document.getElementById("server-url") as HTMLInputElement).value);
    if ("error" in parsed) {
      errorDiv.textContent = parsed.error;
      errorDiv.style.display = "block";
      return;
    }
    const serverUrl = parsed.origin;
    const label = (document.getElementById("device-label") as HTMLInputElement).value.trim();
    const pairingCode = codeInput.value.trim().toUpperCase();

    if (!pairingCode || pairingCode.length !== 8) {
      errorDiv.textContent = "Enter the 8-character pairing code shown in Lead Desk.";
      errorDiv.style.display = "block";
      return;
    }

    pairBtn.setAttribute("disabled", "true");
    pairBtn.textContent = "Connecting…";

    const sendPair = () => chrome.runtime.sendMessage(
      {
        channel: "leaddesk",
        type: "leaddesk.popup.pair",
        payload: { serverUrl, pairingCode, label },
      },
      (res) => {
        pairBtn.removeAttribute("disabled");
        pairBtn.textContent = "Connect";

        if (res && res.ok) {
          updateUI();
        } else {
          errorDiv.textContent = res?.error || "Pairing failed.";
          errorDiv.style.display = "block";
        }
      }
    );

    if (isLoopbackOrigin(serverUrl)) {
      sendPair();
      return;
    }
    // A remote (VPS) server: ask the browser for access to that one site. This must run
    // directly inside the click handler (a user gesture), before any other await.
    chrome.permissions.request({ origins: [originPattern(serverUrl)] }, (granted) => {
      if (!granted) {
        pairBtn.removeAttribute("disabled");
        pairBtn.textContent = "Connect";
        errorDiv.textContent = `Access to ${serverUrl} was not granted, so the extension cannot reach it.`;
        errorDiv.style.display = "block";
        return;
      }
      sendPair();
    });
  });

  const unpairBtn = document.getElementById("unpair-btn")!;
  unpairBtn.addEventListener("click", () => {
    if (confirm("Disconnect this extension from Lead Desk?")) {
      chrome.runtime.sendMessage({ channel: "leaddesk", type: "leaddesk.popup.forget" }, () => {
        updateUI();
      });
    }
  });
});
