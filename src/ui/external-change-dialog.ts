// The external-change conflict: the board file changed
// on disk while the app held unsaved edits. Neither side
// is silently discarded: reload takes the disk board (the
// local edits stay in the recovery journal, restorable
// from Versions), keep mine leaves the disk board alone
// and lets the next save overwrite it.

export function showExternalChangeDialog(opts: {
  onReload: () => Promise<void>;
  onKeepMine: () => Promise<void>;
}): void {
  if (document.getElementById("external-change-backdrop")) return;
  const backdrop = document.createElement("div");
  backdrop.id = "external-change-backdrop";
  backdrop.setAttribute("role", "presentation");
  const sheet = document.createElement("div");
  sheet.id = "external-change-dialog";
  sheet.setAttribute("role", "dialog");
  sheet.setAttribute("aria-modal", "true");
  sheet.setAttribute("aria-label", "Board updated on disk");
  sheet.setAttribute("aria-describedby", "external-change-body");
  const title = document.createElement("h2");
  title.textContent = "Board updated on disk";
  const body = document.createElement("p");
  body.id = "external-change-body";
  body.textContent =
    `The board file changed outside Bowerbird while you had unsaved changes. ` +
    `Reload to take the outside version — your changes stay in Versions — ` +
    `or keep your changes and overwrite it on the next save.`;
  const actions = document.createElement("div");
  actions.className = "external-change-actions";
  const reloadBtn = document.createElement("button");
  reloadBtn.className = "external-change-reload";
  reloadBtn.textContent = "Reload board";
  const keepBtn = document.createElement("button");
  keepBtn.className = "external-change-keep";
  keepBtn.textContent = "Keep my changes";
  const close = () => {
    backdrop.remove();
  };
  reloadBtn.addEventListener("click", async () => {
    reloadBtn.disabled = true;
    keepBtn.disabled = true;
    try {
      await opts.onReload();
    } finally {
      close();
    }
  });
  keepBtn.addEventListener("click", async () => {
    reloadBtn.disabled = true;
    keepBtn.disabled = true;
    try {
      await opts.onKeepMine();
    } finally {
      close();
    }
  });
  // Typing in the dialog must never switch tools or delete a
  // card: the core window handler sees every keydown.
  // Tab cycles between the two buttons instead of escaping
  // onto the board behind the modal (the recovery dialog's
  // handler, minus Escape: choosing is mandatory here —
  // dismissing would leave saves blocked forever).
  sheet.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key !== "Tab") return;
    if (e.shiftKey && document.activeElement === reloadBtn) {
      e.preventDefault();
      keepBtn.focus();
    } else if (!e.shiftKey && document.activeElement === keepBtn) {
      e.preventDefault();
      reloadBtn.focus();
    }
  });
  actions.appendChild(reloadBtn);
  actions.appendChild(keepBtn);
  sheet.appendChild(title);
  sheet.appendChild(body);
  sheet.appendChild(actions);
  backdrop.appendChild(sheet);
  document.body.appendChild(backdrop);
  keepBtn.focus();
}
