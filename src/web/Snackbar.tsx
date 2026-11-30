import { pauseToast, runToastAction, toast } from "./toast.js";

/** The bottom message. The live region is always in the page so screen readers hear it appear. */
export function Snackbar() {
  const shown = toast.value;
  return (
    <div class="snackbar-region" role="status" aria-live="polite">
      {shown && (
        <div
          class="snackbar"
          onPointerEnter={() => pauseToast(true)}
          onPointerLeave={() => pauseToast(false)}
          onFocusIn={() => pauseToast(true)}
          onFocusOut={() => pauseToast(false)}
        >
          <span class="snackbar-text">{shown.text}</span>
          {shown.action && (
            <button type="button" class="snackbar-action" onClick={runToastAction}>
              {shown.action.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
