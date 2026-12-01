import { render } from "preact";
import { App } from "./app.js";
import { Snackbar } from "./Snackbar.js";
// First, so it catches the browser's install prompt whenever that fires.
import "./install.js";
import { initTextSize } from "./text-size.js";
import "./styles.css";

initTextSize();

const root = document.getElementById("app");
if (root) {
  render(
    <>
      <App />
      <Snackbar />
    </>,
    root,
  );
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
