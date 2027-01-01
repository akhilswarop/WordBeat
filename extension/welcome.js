"use strict";

// The page shown once, right after installing. The reader runs here too, so
// people can try it before they go anywhere.
document.getElementById("try").addEventListener("click", () => chrome.runtime.connect({ name: "try" }));

async function showSetup() {
  const { isOnToolbar } = await chrome.action.getUserSettings();
  document.getElementById("pin").hidden = isOnToolbar;
  // The browser may not have granted the shortcut, and people can change it.
  const keys = (await chrome.commands.getAll()).find((c) => c.name === "_execute_action")?.shortcut;
  document.getElementById("shortcut").hidden = !keys;
  document.getElementById("keys").textContent = keys || "";
}
showSetup();
addEventListener("focus", showSetup);
