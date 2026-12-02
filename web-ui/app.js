const pathInput = document.querySelector("#target-path");
const analyzeButton = document.querySelector("#analyze-path");
const uploadInput = document.querySelector("#asar-file");
const panel = document.querySelector("#job-panel");
const title = document.querySelector("#job-title");
const state = document.querySelector("#job-state");
const message = document.querySelector("#job-message");
const progress = document.querySelector("#progress-track");
const errorBox = document.querySelector("#error-box");
const results = document.querySelector("#results");
const resultJson = document.querySelector("#result-json");
const summaryCards = document.querySelector("#summary-cards");
let pollTimer;

const showError = (text) => { errorBox.textContent = text; errorBox.classList.remove("hidden"); };
const startRequest = async (url, options) => {
  clearTimeout(pollTimer);
  panel.classList.remove("hidden"); results.classList.add("hidden"); errorBox.classList.add("hidden");
  progress.classList.remove("hidden", "complete"); title.textContent = "Preparing analysis…";
  state.textContent = "RUNNING"; state.className = "state-chip"; message.textContent = "Connecting to the local REA engine…";
  try {
    const response = await fetch(url, options); const body = await response.json();
    if (!response.ok) throw new Error(body.error ?? "Could not start analysis.");
    title.textContent = "Analysis in progress"; poll(body.id);
  } catch (error) {
    title.textContent = "Could not start analysis"; state.textContent = "ERROR"; state.classList.add("error");
    showError(error instanceof Error ? error.message : "Unexpected error."); progress.classList.add("hidden");
  }
};
const poll = async (id) => {
  try {
    const response = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { cache: "no-store" }); const job = await response.json();
    if (!response.ok) throw new Error(job.error ?? "Analysis status is unavailable.");
    message.textContent = job.message ?? "Working…";
    if (job.status === "running") { pollTimer = setTimeout(() => poll(id), 900); return; }
    progress.classList.add("complete");
    if (job.status === "error") { title.textContent = "Analysis did not complete"; state.textContent = "ERROR"; state.classList.add("error"); showError(job.error ?? "REA reported an error."); return; }
    title.textContent = "Analysis complete"; state.textContent = "COMPLETE"; state.classList.add("success");
    message.textContent = "The result is ready. Expand the Evidence section to inspect the JSON."; renderResult(job.result);
  } catch (error) {
    title.textContent = "Connection interrupted"; state.textContent = "ERROR"; state.classList.add("error"); showError(error instanceof Error ? error.message : "Could not read the analysis status.");
  }
};
const renderResult = (result) => {
  results.classList.remove("hidden"); const text = JSON.stringify(result, null, 2); resultJson.textContent = text; summaryCards.replaceChildren();
  const summary = result?.summary ?? result?.data?.summary; const statistics = result?.statistics ?? result?.data?.statistics; const cards = [];
  if (statistics?.modules !== undefined) cards.push(["Modules", statistics.modules]);
  if (statistics?.parsed_javascript_files !== undefined) cards.push(["JS files parsed", statistics.parsed_javascript_files]);
  if (statistics?.findings !== undefined) cards.push(["Findings", statistics.findings]);
  if (summary?.preload_entrypoints !== undefined) cards.push(["Preload entrypoints", summary.preload_entrypoints]);
  if (cards.length === 0) cards.push(["Result", "Evidence ready"]);
  for (const [label, value] of cards) { const card = document.createElement("div"); card.className = "summary-card"; const number = document.createElement("strong"); number.textContent = String(value); const caption = document.createElement("span"); caption.textContent = label; card.append(number, caption); summaryCards.append(card); }
};

analyzeButton.addEventListener("click", () => {
  const path = pathInput.value.trim();
  if (!path) { pathInput.focus(); pathInput.setCustomValidity("Enter an absolute path to an app folder or ASAR archive."); pathInput.reportValidity(); pathInput.addEventListener("input", () => pathInput.setCustomValidity(""), { once: true }); return; }
  analyzeButton.disabled = true;
  void startRequest("/api/analyze", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).finally(() => { analyzeButton.disabled = false; });
});
pathInput.addEventListener("keydown", (event) => { if (event.key === "Enter") analyzeButton.click(); });
uploadInput.addEventListener("change", () => {
  const file = uploadInput.files?.[0]; if (!file) return;
  if (!file.name.toLowerCase().endsWith(".asar")) { panel.classList.remove("hidden"); showError("Choose an .asar archive file."); return; }
  void startRequest("/api/upload", { method: "POST", headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent(file.name) }, body: file }).finally(() => { uploadInput.value = ""; });
});
document.querySelector("#copy-result").addEventListener("click", async (event) => {
  try { await navigator.clipboard.writeText(resultJson.textContent ?? ""); event.currentTarget.textContent = "Copied"; setTimeout(() => { event.currentTarget.textContent = "Copy JSON"; }, 1400); }
  catch { showError("Clipboard permission was unavailable. Select and copy the Evidence JSON instead."); }
});
