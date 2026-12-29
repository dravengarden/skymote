// Auto, light or dark. The choice is stored, not what it leads to.
(() => {
  const root = document.documentElement, next = { auto: "light", light: "dark", dark: "auto" };
  let choice = "auto";
  try { choice = localStorage.getItem("theme") ?? "auto"; } catch { /* storage is off */ }
  if (!(choice in next)) choice = "auto";
  const apply = () => { if (choice === "auto") delete root.dataset.theme; else root.dataset.theme = choice; };
  apply();
  addEventListener("DOMContentLoaded", () => {
    const button = document.getElementById("theme");
    const show = () => { button.textContent = { auto: "Auto", light: "Day", dark: "Night" }[choice]; button.setAttribute("aria-label", `Theme: ${button.textContent}. Change it`); };
    show();
    button.hidden = false;
    button.addEventListener("click", () => {
      choice = next[choice];
      try { localStorage.setItem("theme", choice); } catch { /* it lasts until the page is left */ }
      apply(); show();
    });
  });
})();
