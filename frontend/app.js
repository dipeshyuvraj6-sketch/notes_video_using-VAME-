"use strict";

const fileInput = document.querySelector("#pdf-file");
const dropZone = document.querySelector("#drop-zone");
const selectedFilePanel = document.querySelector("#selected-file");
const fileName = document.querySelector("#file-name");
const fileSize = document.querySelector("#file-size");
const removeFileButton = document.querySelector("#remove-file");
const generateButton = document.querySelector("#generate-button");
const selectionState = document.querySelector("#selection-state");
const processingState = document.querySelector("#processing-state");
const resultState = document.querySelector("#result-state");
const progressList = document.querySelector("#progress-list");
const errorMessage = document.querySelector("#error-message");
const videoPlayer = document.querySelector("#video-player");
const downloadLink = document.querySelector("#download-link");
const createAnotherButton = document.querySelector("#create-another");

const apiBaseUrl = (window.VAWE_API_BASE_URL || "").replace(/\/+$/, "");
let selectedFile = null;
let progressTimer = null;
let elapsedSeconds = 0;

function showError(message) {
  errorMessage.textContent = message;
  errorMessage.hidden = false;
}

function clearError() {
  errorMessage.textContent = "";
  errorMessage.hidden = true;
}

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function resetProgress() {
  if (progressTimer !== null) {
    clearInterval(progressTimer);
    progressTimer = null;
  }
  elapsedSeconds = 0;
}

function setProgressStep(activeStep) {
  for (const step of progressList.querySelectorAll("li")) {
    const number = Number(step.dataset.step);
    step.classList.toggle("complete", number < activeStep);
    step.classList.toggle("active", number === activeStep);
    if (number === activeStep) {
      step.setAttribute("aria-current", "step");
    } else {
      step.removeAttribute("aria-current");
    }
  }
}

function clearSelection() {
  selectedFile = null;
  fileInput.value = "";
  fileName.textContent = "";
  fileSize.textContent = "";
  selectedFilePanel.hidden = true;
  dropZone.hidden = false;
  generateButton.hidden = true;
}

function selectFile(file, alertOnInvalid = false) {
  if (!file) return;
  clearError();

  if (file.type !== "application/pdf") {
    clearSelection();
    const message = "Please choose a PDF file with the application/pdf file type.";
    showError(message);
    if (alertOnInvalid) {
      window.alert(message);
    }
    return;
  }

  selectedFile = file;
  fileName.textContent = file.name;
  fileSize.textContent = formatFileSize(file.size);
  dropZone.hidden = true;
  selectedFilePanel.hidden = false;
  generateButton.hidden = false;
}

function showSelectionState() {
  selectionState.hidden = false;
  processingState.hidden = true;
  resultState.hidden = true;
}

function startProgressTimer() {
  resetProgress();
  setProgressStep(1);
  progressTimer = setInterval(() => {
    elapsedSeconds += 1;
    if (elapsedSeconds >= 45) {
      setProgressStep(3);
      resetProgress();
    } else if (elapsedSeconds >= 15) {
      setProgressStep(2);
    }
  }, 1000);
}

dropZone.addEventListener("click", () => fileInput.click());
fileInput.addEventListener("change", () => selectFile(fileInput.files[0]));
removeFileButton.addEventListener("click", () => {
  clearSelection();
  clearError();
});

for (const eventName of ["dragenter", "dragover"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.add("dragging");
  });
}

for (const eventName of ["dragleave", "drop"]) {
  dropZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropZone.classList.remove("dragging");
  });
}

dropZone.addEventListener("drop", (event) => {
  selectFile(event.dataTransfer.files[0], true);
});

generateButton.addEventListener("click", async () => {
  if (!selectedFile) return;

  clearError();
  selectionState.hidden = true;
  processingState.hidden = false;
  resultState.hidden = true;
  startProgressTimer();

  const formData = new FormData();
  formData.append("pdf", selectedFile);

  try {
    const apiUrl = new URL("/api/generate", apiBaseUrl || window.location.origin);
    const response = await fetch(apiUrl, {
      method: "POST",
      body: formData,
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || "Video generation failed.");
    }
    if (typeof result.videoUrl !== "string" || !result.videoUrl) {
      throw new Error("The server response did not include a video URL.");
    }

    resetProgress();
    videoPlayer.src = new URL(result.videoUrl, apiBaseUrl || window.location.origin);
    downloadLink.href = new URL("/download/final-video", apiBaseUrl || window.location.origin);
    selectionState.hidden = true;
    processingState.hidden = true;
    resultState.hidden = false;
    videoPlayer.load();
  } catch (error) {
    resetProgress();
    clearSelection();
    showSelectionState();
    showError(error.message || "Video generation failed. Please try again.");
  }
});

createAnotherButton.addEventListener("click", () => {
  resetProgress();
  clearSelection();
  clearError();
  videoPlayer.pause();
  videoPlayer.removeAttribute("src");
  videoPlayer.load();
  downloadLink.removeAttribute("href");
  showSelectionState();
});
