const button = document.getElementById("open");
const status = document.getElementById("status");
button.addEventListener("click", async () => {
  button.disabled = true;
  status.textContent = "Waking the machine. This takes about 10 seconds…";
  try {
    const res = await fetch(`${location.pathname}/open`, { method: "POST", headers: { "X-Bottle-Launch": "1" } });
    const { url, message } = await res.json();
    if (url) return location.assign(url);
    status.textContent = message;
  } catch {
    status.textContent = "Could not reach the launcher. Please try again.";
  }
  button.disabled = false;
});
// Coming back with the Back button can restore the page with the button still disabled.
addEventListener("pageshow", () => { button.disabled = false; });
