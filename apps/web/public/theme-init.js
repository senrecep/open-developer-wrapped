// Applies the stored theme choice before first paint, so a pinned theme never flashes the other one.
// Loaded as a plain synchronous script from <head>; same-origin, so it runs under script-src 'self'.
(function () {
  var choice = "system";
  try {
    choice = window.localStorage.getItem("odw-theme") || "system";
  } catch (e) {
    // Storage blocked: follow the system setting.
  }
  if (choice === "light" || choice === "dark") document.documentElement.setAttribute("data-theme", choice);
  else document.documentElement.removeAttribute("data-theme");
})();
