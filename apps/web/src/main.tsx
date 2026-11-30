import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// A link opened while the app is already open, as a scan does on a phone where it
// is installed, changes only the part after the "#" and loads nothing. Pairing
// links are read when the page loads, so it loads again.
window.addEventListener("hashchange", () => {
  const params = new URLSearchParams(window.location.hash.slice(1));
  if (["pair", "bridge", "token", "qr", "desk"].some(name => params.has(name))) window.location.reload();
});
