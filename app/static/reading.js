// Apply device preferences before the first paint, including in embedded pages.
(function () {
  "use strict";
  var media = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)");
  function get(key, fallback) {
    try { return localStorage.getItem("atrium." + key) || fallback; } catch (e) { return fallback; }
  }
  function apply() {
    var root = document.documentElement, mode = get("mode", "dark"), size = get("size", "100");
    root.dataset.mode = mode === "light" || (mode === "auto" && media && media.matches) ? "light" : "dark";
    root.style.fontSize = ["90", "100", "110", "125"].includes(size) ? size + "%" : "100%";
  }
  function save(key, value) {
    localStorage.setItem("atrium." + key, value);
    apply();
  }
  window.AtriumReading = { get: get, save: save };
  if (media && media.addEventListener) media.addEventListener("change", apply);
  window.addEventListener("storage", apply);
  apply();
})();
