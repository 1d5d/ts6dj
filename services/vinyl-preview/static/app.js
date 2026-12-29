(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  const els = {
    panel: $("#panel"),
    tabs: $(".tabs"),
    tabFile: $("#tab-file"),
    tabUrl: $("#tab-url"),
    fileForm: $("#panel-file"),
    urlForm: $("#panel-url"),
    dropzone: $("#dropzone"),
    fileInput: $("#file-input"),
    urlInput: $("#url-input"),
    urlSubmit: $("#url-submit"),
    urlLabel: $("#url-submit .btn__label"),
    demoBtn: $("#demo-btn"),
    modeInputs: $$('input[name="mode"]'),
    modeHint: $("#mode-hint"),
    alert: $("#alert"),
    alertText: $("#alert-text"),
    stageCard: $("#stage-card"),
    record: $("#record"),
    preview: $("#preview"),
    previewChip: $("#preview-chip"),
    resultMeta: $("#result-meta"),
    downloadBtn: $("#download-btn"),
    status: $("#status"),
    maxMbNodes: $$("[data-max-mb]"),
  };

  const state = {
    busy: false,
    objectUrl: null,
    maxUploadBytes: 25 * 1024 * 1024,
    maxUploadMb: 25,
    mode: "crop",
    lastRender: null,
  };

  const IMAGE_EXTENSION = /\.(avif|bmp|gif|heic|heif|jpe?g|png|tiff?|webp)$/i;
  const OUTPUT_FILENAME = "vinyl-320x320.png";
  const MODE_LABELS = {
    crop: "Кадр",
    contain: "Вся картинка",
    ring: "По кругу",
    stretch: "Растянуть",
  };
  const MODE_HINTS = {
    crop: "Центральный квадрат: края широкой картинки обрезаются.",
    contain: "Картинка целиком на размытом фоне.",
    ring: "Панорама свёрнута в кольцо на 360° вокруг отверстия.",
    stretch: "Вся картинка растянута на диск без сохранения пропорций.",
  };

  // ---------------------------------------------------------------- helpers

  function announce(message) {
    if (!els.status) return;
    els.status.textContent = "";
    window.setTimeout(() => {
      els.status.textContent = message;
    }, 40);
  }

  function showAlert(message) {
    if (!message) {
      els.alert.hidden = true;
      els.alertText.textContent = "";
      return;
    }
    els.alertText.textContent = message;
    els.alert.hidden = false;
  }

  function truncate(text, limit) {
    const value = String(text || "");
    return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
  }

  function isLikelyImage(file) {
    if (file.type && file.type.toLowerCase().startsWith("image/")) return true;
    return IMAGE_EXTENSION.test(file.name || "");
  }

  function revealStageOnMobile() {
    if (!window.matchMedia("(max-width: 940px)").matches) return;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.setTimeout(() => {
      els.stageCard.scrollIntoView({
        behavior: reduceMotion ? "auto" : "smooth",
        block: "center",
      });
    }, 60);
  }

  function setBusy(busy) {
    state.busy = busy;
    els.panel.classList.toggle("is-busy", busy);
    els.stageCard.classList.toggle("is-loading", busy);
    els.stageCard.setAttribute("aria-busy", busy ? "true" : "false");

    els.urlSubmit.disabled = busy;
    els.urlSubmit.classList.toggle("is-busy", busy);
    els.urlLabel.textContent = busy ? "Печатаем…" : "Напечатать";

    els.demoBtn.disabled = busy;
    els.fileInput.disabled = busy;
    els.modeInputs.forEach((input) => {
      input.disabled = busy;
    });
    els.dropzone.setAttribute("aria-disabled", busy ? "true" : "false");
    els.downloadBtn.disabled = busy || !state.objectUrl;

    if (busy) {
      els.record.classList.remove("is-fresh");
      revealStageOnMobile();
    }
  }

  // ------------------------------------------------------------------- tabs

  function selectTab(name, { focusTab = false } = {}) {
    const isFile = name === "file";
    els.tabs.dataset.active = isFile ? "file" : "url";
    els.tabFile.setAttribute("aria-selected", String(isFile));
    els.tabUrl.setAttribute("aria-selected", String(!isFile));
    els.tabFile.tabIndex = isFile ? 0 : -1;
    els.tabUrl.tabIndex = isFile ? -1 : 0;
    els.fileForm.hidden = !isFile;
    els.urlForm.hidden = isFile;
    showAlert(null);
    if (focusTab) (isFile ? els.tabFile : els.tabUrl).focus();
  }

  els.tabFile.addEventListener("click", () => selectTab("file"));
  els.tabUrl.addEventListener("click", () => selectTab("url"));

  els.tabs.addEventListener("keydown", (event) => {
    const current = event.target.closest('[role="tab"]');
    if (!current) return;
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = current === els.tabFile ? els.tabUrl : els.tabFile;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = current === els.tabFile ? els.tabUrl : els.tabFile;
    } else if (event.key === "Home") {
      next = els.tabFile;
    } else if (event.key === "End") {
      next = els.tabUrl;
    }
    if (!next) return;
    event.preventDefault();
    selectTab(next === els.tabFile ? "file" : "url", { focusTab: true });
  });

  // ---------------------------------------------------------------- results

  async function applyResult(blob, headers, { demo = false } = {}) {
    const nextUrl = URL.createObjectURL(blob);

    // Decode before swapping so the loading overlay never reveals a half-loaded
    // image, and so a failed render cannot replace the previous preview.
    const probe = new Image();
    probe.src = nextUrl;
    try {
      await probe.decode();
    } catch (_) {
      // The browser can still try to paint the image; keep going.
    }

    const previousUrl = state.objectUrl;
    state.objectUrl = nextUrl;
    if (previousUrl) URL.revokeObjectURL(previousUrl);

    const sourceWidth = Number.parseInt(headers.get("X-Source-Width") || "", 10);
    const sourceHeight = Number.parseInt(headers.get("X-Source-Height") || "", 10);
    const hasSource = Number.isFinite(sourceWidth) && Number.isFinite(sourceHeight);
    const sourceLabel = hasSource ? `${sourceWidth} × ${sourceHeight} px` : "";
    const mode = headers.get("X-Render-Mode") || state.mode;
    const modeLabel = MODE_LABELS[mode] || mode;

    els.preview.src = nextUrl;
    els.preview.alt = demo
      ? "Пример изображения, напечатанного на виниловой пластинке"
      : "Изображение, напечатанное на виниловой пластинке";

    els.previewChip.textContent = demo ? "Пример" : "Готово";
    els.previewChip.classList.toggle("is-done", !demo);

    if (demo) {
      els.resultMeta.textContent = `Пример · 320 × 320 px · ${modeLabel}`;
    } else if (sourceLabel) {
      els.resultMeta.textContent = `${sourceLabel} → 320 × 320 px · ${modeLabel} · PNG · альфа-канал`;
    } else {
      els.resultMeta.textContent = `320 × 320 px · ${modeLabel} · PNG · прозрачный фон`;
    }

    els.record.classList.remove("is-fresh");
    void els.record.offsetWidth;
    els.record.classList.add("is-fresh");
    els.downloadBtn.disabled = false;
  }

  async function renderRequest({ endpoint, options, demo = false }) {
    setBusy(true);
    announce(demo ? "Печатаем пример на виниле…" : "Печатаем изображение на виниле…");

    try {
      const response = await fetch(endpoint, {
        ...options,
        headers: {
          Accept: "image/png",
          ...(options.headers || {}),
        },
      });

      const contentType = (response.headers.get("content-type") || "").toLowerCase();

      if (!response.ok) {
        let message = `Не удалось напечатать изображение (ошибка ${response.status}).`;
        if (contentType.includes("application/json")) {
          try {
            const payload = await response.json();
            if (payload && payload.error && payload.error.message) {
              message = payload.error.message;
            }
          } catch (_) {
            // Keep the generic message if the error body is not valid JSON.
          }
        }
        throw new Error(message);
      }

      if (!contentType.startsWith("image/png")) {
        throw new Error("Сервер вернул неожиданный ответ. Попробуйте ещё раз.");
      }

      const blob = await response.blob();
      if (!blob.size) {
        throw new Error("Сервер вернул пустое изображение. Попробуйте ещё раз.");
      }

      await applyResult(blob, response.headers, { demo });
      announce(
        demo
          ? "Пример готов. PNG 320 на 320 пикселей."
          : "Готово. PNG 320 на 320 пикселей можно скачать."
      );
    } catch (error) {
      let message = "Что-то пошло не так. Попробуйте ещё раз.";
      if (error instanceof TypeError) {
        message = "Не удалось связаться с сервером. Проверьте подключение и попробуйте ещё раз.";
      } else if (error && typeof error.message === "string" && error.message.trim()) {
        message = error.message;
      }
      showAlert(message);
      announce("Не удалось напечатать изображение.");
    } finally {
      setBusy(false);
    }
  }

  // ------------------------------------------------------------------ files

  async function handleFile(file, { demo = false, remember = true } = {}) {
    if (state.busy || !file) return;

    if (!isLikelyImage(file)) {
      showAlert("Это не похоже на изображение. Выберите JPG, PNG, WebP, GIF, BMP или TIFF.");
      return;
    }

    if (file.size > state.maxUploadBytes) {
      showAlert(
        `Файл «${truncate(file.name || "изображение", 48)}» больше допустимых ${state.maxUploadMb} МБ.`
      );
      return;
    }

    if (file.size === 0) {
      showAlert("Файл пустой. Выберите другое изображение.");
      return;
    }

    showAlert(null);
    if (remember) {
      state.lastRender = () => handleFile(file, { demo, remember: false });
    }
    const body = new FormData();
    body.append("image", file, file.name || "image");
    body.append("mode", state.mode);

    await renderRequest({
      endpoint: "/api/vinyl",
      options: { method: "POST", body },
      demo,
    });
  }

  els.dropzone.addEventListener("click", () => {
    if (!state.busy) els.fileInput.click();
  });

  els.dropzone.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    if (!state.busy) els.fileInput.click();
  });

  els.fileInput.addEventListener("change", () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    // Reset so choosing the same file again still fires "change".
    els.fileInput.value = "";
    if (file) handleFile(file);
  });

  function dragHasFiles(event) {
    const transfer = event.dataTransfer;
    if (!transfer) return false;
    const types = Array.from(transfer.types || []);
    if (types.includes("Files")) return true;
    return Array.from(transfer.items || []).some((item) => item.kind === "file");
  }

  let dragDepth = 0;

  els.dropzone.addEventListener("dragenter", (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    dragDepth += 1;
    if (!state.busy) els.dropzone.classList.add("is-dragover");
  });

  els.dropzone.addEventListener("dragover", (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = state.busy ? "none" : "copy";
    if (!state.busy) els.dropzone.classList.add("is-dragover");
  });

  els.dropzone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dropzone.classList.remove("is-dragover");
  });

  els.dropzone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    els.dropzone.classList.remove("is-dragover");
    if (state.busy) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (files && files.length) handleFile(files[0]);
  });

  // Prevent the browser from navigating away when a file is dropped elsewhere.
  window.addEventListener("dragover", (event) => {
    if (dragHasFiles(event)) event.preventDefault();
  });
  window.addEventListener("drop", (event) => {
    if (!dragHasFiles(event)) return;
    event.preventDefault();
    if (state.busy) return;
    // Drops on the dropzone itself are handled above; anywhere else on the page
    // (for example while the "Ссылка" tab is open) still prints the first file.
    const target = event.target;
    if (target instanceof Element && target.closest("#dropzone")) return;
    const files = event.dataTransfer && event.dataTransfer.files;
    if (!files || !files.length) return;
    if (els.fileForm.hidden) selectTab("file");
    handleFile(files[0]);
  });

  // Paste an image from the clipboard anywhere outside a text field.
  document.addEventListener("paste", (event) => {
    if (state.busy) return;
    const target = event.target;
    if (
      target instanceof Element &&
      (target.closest("input, textarea, [contenteditable='true']") ||
        (target instanceof HTMLElement && target.isContentEditable))
    ) {
      return;
    }
    const items = (event.clipboardData && event.clipboardData.items) || [];
    for (const item of Array.from(items)) {
      if (item.kind !== "file" || !item.type.toLowerCase().startsWith("image/")) continue;
      const file = item.getAsFile();
      if (!file) continue;
      event.preventDefault();
      if (els.urlForm.hidden === false) selectTab("file");
      handleFile(file);
      return;
    }
  });

  // -------------------------------------------------------------------- URL

  function validateUrl(rawValue) {
    const value = String(rawValue || "").trim();
    if (!value) return { error: "Вставьте ссылку на изображение." };

    let parsed;
    try {
      parsed = new URL(value);
    } catch (_) {
      return { error: "Введите полную ссылку, начинающуюся с http:// или https://." };
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { error: "Поддерживаются только ссылки http:// и https://." };
    }
    if (!parsed.hostname) {
      return { error: "В ссылке не указан адрес сайта." };
    }
    return { url: parsed.href };
  }

  async function handleUrl(url, { remember = true } = {}) {
    if (state.busy) return;
    showAlert(null);
    if (remember) {
      state.lastRender = () => handleUrl(url, { remember: false });
    }
    await renderRequest({
      endpoint: "/api/vinyl",
      options: {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, mode: state.mode }),
      },
      demo: false,
    });
  }

  // ------------------------------------------------------------------- mode

  function syncMode() {
    const checked = els.modeInputs.find((input) => input.checked);
    state.mode = checked && MODE_LABELS[checked.value] ? checked.value : "crop";
    els.modeHint.textContent = MODE_HINTS[state.mode];
  }

  els.modeInputs.forEach((input) => {
    input.addEventListener("change", () => {
      if (!input.checked) return;
      syncMode();
      // Switching the mode reprints the last image so it is easy to compare.
      if (state.lastRender && !state.busy) state.lastRender();
    });
  });

  els.urlForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (state.busy) return;
    const result = validateUrl(els.urlInput.value);
    if (result.error) {
      showAlert(result.error);
      els.urlInput.focus();
      return;
    }
    handleUrl(result.url);
  });

  // ------------------------------------------------------------------- demo

  els.demoBtn.addEventListener("click", async () => {
    if (state.busy) return;
    showAlert(null);
    try {
      const response = await fetch("/static/demo.jpg", { headers: { Accept: "image/jpeg" } });
      if (!response.ok) throw new Error("Не удалось загрузить пример. Попробуйте выбрать свой файл.");
      const blob = await response.blob();
      const file = new File([blob], "demo.jpg", { type: "image/jpeg" });
      await handleFile(file, { demo: true });
    } catch (error) {
      if (state.busy) return;
      const message =
        error instanceof TypeError
          ? "Не удалось связаться с сервером. Проверьте подключение и попробуйте ещё раз."
          : (error && error.message) || "Не удалось загрузить пример.";
      showAlert(message);
    }
  });

  // --------------------------------------------------------------- download

  els.downloadBtn.addEventListener("click", () => {
    if (!state.objectUrl) return;
    const link = document.createElement("a");
    link.href = state.objectUrl;
    link.download = OUTPUT_FILENAME;
    document.body.appendChild(link);
    link.click();
    link.remove();
    announce("Файл vinyl-320x320.png скачивается.");
  });

  // ----------------------------------------------------------------- config

  async function loadConfig() {
    try {
      const response = await fetch("/api/config", { headers: { Accept: "application/json" } });
      if (!response.ok) return;
      const config = await response.json();
      if (Number.isFinite(config.max_upload_bytes) && config.max_upload_bytes > 0) {
        state.maxUploadBytes = config.max_upload_bytes;
        state.maxUploadMb = Number.isFinite(config.max_upload_mb)
          ? config.max_upload_mb
          : Math.max(1, Math.floor(config.max_upload_bytes / (1024 * 1024)));
        els.maxMbNodes.forEach((node) => {
          node.textContent = String(state.maxUploadMb);
        });
      }
    } catch (_) {
      // Keep the default limits when the config endpoint is unreachable.
    }
  }

  syncMode();
  loadConfig();
})();
