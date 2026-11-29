// The crash-recovery offer: a modal shown once at launch when
// a recovery journal exists.

export function showRecoveryOffer(opts: {
  savedAt: number;
  onRestore: () => Promise<void>;
  onDiscard: () => Promise<void>;
}): void {
  if (document.getElementById("recovery-backdrop")) return;
  const backdrop = document.createElement("div");
  backdrop.id = "recovery-backdrop";
  backdrop.setAttribute("role", "presentation");
  const sheet = document.createElement("div");
  sheet.id = "recovery-dialog";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.setAttribute("aria-label", "Unsaved changes found");
  const title = document.createElement("h2");
  title.textContent = "Unsaved changes found";
  const when = new Date(opts.savedAt).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const body = document.createElement("p");
  body.textContent =
    `Bowerbird closed with changes that never reached the board file (${when}). ` +
    `Restore them to pick up where you left off, or discard them.`;
  const actions = document.createElement("div");
  actions.className = "recovery-actions";
  const restoreBtn = document.createElement("button");
  restoreBtn.className = "recovery-restore";
  restoreBtn.textContent = "Restore changes";
  const discardBtn = document.createElement("button");
  discardBtn.className = "recovery-discard";
  discardBtn.textContent = "Discard";
  const close = () => {
    backdrop.remove();
  };
  restoreBtn.addEventListener("click", async () => {
    restoreBtn.disabled = true;
    discardBtn.disabled = true;
    try {
      await opts.onRestore();
    } finally {
      close();
    }
  });
  discardBtn.addEventListener("click", async () => {
    restoreBtn.disabled = true;
    discardBtn.disabled = true;
    try {
      await opts.onDiscard();
    } finally {
      close();
    }
  });
  // Typing in the dialog must never switch tools or delete a
  // card: the core window handler sees every keydown.
  sheet.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      // Dismiss without choosing: the journal stays, so
      // the offer comes back at the next launch.
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    // Two buttons: Tab cycles between them instead of
    // wandering onto the board behind the modal.
    if (e.shiftKey && document.activeElement === discardBtn) {
      e.preventDefault();
      restoreBtn.focus();
    } else if (!e.shiftKey && document.activeElement === restoreBtn) {
      e.preventDefault();
      discardBtn.focus();
    }
  });
  actions.appendChild(discardBtn);
  actions.appendChild(restoreBtn);
  sheet.appendChild(title);
  sheet.appendChild(body);
  sheet.appendChild(actions);
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  restoreBtn.focus();
}
