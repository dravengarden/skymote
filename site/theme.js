// Day, night, or like the system. The choice is stored, not what it leads to. Runs before the page is drawn.
(() => {
  const root = document.documentElement;
  let choice = "auto";
  try { choice = localStorage.getItem("theme") ?? "auto"; } catch { /* storage is off */ }
  if (!["auto", "light", "dark"].includes(choice)) choice = "auto";
  const show = () => {
    if (choice === "auto") delete root.dataset.theme; else root.dataset.theme = choice;
    for (const button of document.querySelectorAll("[data-set]")) button.setAttribute("aria-pressed", String(button.dataset.set === choice));
    // The color of the browser's own bar.
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = (choice === "auto" ? meta.media.includes("dark") : choice === "dark") ? "#060b18" : "#9fcdec";
  };
  root.classList.add("js");
  show();
  addEventListener("DOMContentLoaded", () => {
    show();
    for (const button of document.querySelectorAll("[data-set]")) button.addEventListener("click", () => {
      choice = button.dataset.set;
      try { localStorage.setItem("theme", choice); } catch { /* it lasts until the page is left */ }
      if (document.startViewTransition && !matchMedia("(prefers-reduced-motion: reduce)").matches) document.startViewTransition(show); else show();
    });
    // The other language opens at the same place.
    const other = document.querySelector(".lang");
    other.addEventListener("click", () => { other.hash = location.hash; });
  });
})();
