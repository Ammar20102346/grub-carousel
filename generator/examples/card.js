// Example page helper: marks the default card and draws the position dots.
(() => {
  const meta = window.CAROUSEL || {};
  document.body.classList.toggle("is-default", Boolean(meta.isDefault));

  const dots = document.querySelector("[data-carousel-dots]");
  if (dots && Number.isInteger(meta.total) && meta.total > 0) {
    dots.textContent = "";
    for (let i = 0; i < meta.total; i++) {
      const pill = document.createElement("span");
      pill.className = "dot-pill" + (i === meta.index ? " active" : "");
      dots.appendChild(pill);
    }
  }
})();
