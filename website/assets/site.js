// Pixweft site behaviour: theme switch, CRT toggle, scroll progress,
// scroll reveal, video budget, subtle parallax and the screenshot strip.

const THEME_KEY = "pixweft-site-theme";
const CRT_KEY = "pixweft-site-crt";
const root = document.documentElement;
const body = document.body;
root.classList.add("js");
const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

const store = {
  get(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : value;
    } catch (error) {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (error) {
      /* private mode: keep the in-memory choice only */
    }
  },
};

/* ---------- theme ---------- */

function applyTheme(choice) {
  root.dataset.theme = choice;
  for (const button of document.querySelectorAll("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", String(button.dataset.themeChoice === choice));
  }
  store.set(THEME_KEY, choice);
}

const stored = store.get(THEME_KEY, "system");
applyTheme(stored === "dark" || stored === "light" ? stored : "system");

for (const button of document.querySelectorAll("[data-theme-choice]")) {
  button.addEventListener("click", () => applyTheme(button.dataset.themeChoice));
}

/* ---------- CRT overlay ---------- */

const crtToggle = document.getElementById("crt-toggle");
if (crtToggle) {
  const applyCrt = (on) => {
    body.classList.toggle("crt-on", on);
    crtToggle.setAttribute("aria-pressed", String(on));
    store.set(CRT_KEY, on ? "1" : "0");
  };
  applyCrt(store.get(CRT_KEY, "0") === "1");
  crtToggle.addEventListener("click", () => applyCrt(!body.classList.contains("crt-on")));
}

/* ---------- scroll reveal ---------- */

const revealItems = document.querySelectorAll(".reveal");
if (motionQuery.matches || !("IntersectionObserver" in window)) {
  for (const item of revealItems) item.classList.add("is-in");
} else {
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-in");
        observer.unobserve(entry.target);
      }
    },
    { rootMargin: "0px 0px -8% 0px", threshold: 0.05 }
  );
  for (const item of revealItems) observer.observe(item);
}

/* ---------- scroll progress ---------- */

const progress = document.getElementById("scroll-progress");
if (progress) {
  let ticking = false;
  const update = () => {
    const span = document.documentElement.scrollHeight - window.innerHeight;
    const ratio = span > 0 ? Math.min(1, Math.max(0, window.scrollY / span)) : 0;
    progress.style.width = (ratio * 100).toFixed(2) + "%";
    ticking = false;
  };
  window.addEventListener(
    "scroll",
    () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(update);
    },
    { passive: true }
  );
  update();
}

/* ---------- video budget ---------- */

for (const video of document.querySelectorAll("video")) {
  if (motionQuery.matches) {
    video.removeAttribute("autoplay");
    video.pause();
    continue;
  }
  const stop = () => video.pause();
  const start = () => video.play().catch(() => {});
  if ("IntersectionObserver" in window) {
    const videoObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) start();
          else stop();
        }
      },
      { threshold: 0.12 }
    );
    videoObserver.observe(video);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop();
  });
}

/* ---------- subtle pointer parallax ---------- */

const parallaxItems = [...document.querySelectorAll("[data-parallax]")];
if (parallaxItems.length && !motionQuery.matches && window.matchMedia("(hover: hover)").matches) {
  let pointerX = 0;
  let pointerY = 0;
  let frame = 0;

  const paint = () => {
    frame = 0;
    for (const item of parallaxItems) {
      const depth = Number(item.dataset.parallax) || 0;
      item.style.transform =
        "translate3d(" + (pointerX * depth * 10).toFixed(2) + "px," +
        (pointerY * depth * 10).toFixed(2) + "px,0)";
    }
  };

  window.addEventListener(
    "pointermove",
    (event) => {
      pointerX = event.clientX / window.innerWidth - 0.5;
      pointerY = event.clientY / window.innerHeight - 0.5;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    { passive: true }
  );
}

/* ---------- screenshot strip ---------- */

const strip = document.getElementById("tour-strip");
if (strip) {
  for (const button of document.querySelectorAll("[data-tour]")) {
    button.addEventListener("click", () => {
      const card = strip.querySelector(".tour-card");
      const step = card ? card.getBoundingClientRect().width + 20 : 580;
      strip.scrollBy({
        left: button.dataset.tour === "next" ? step : -step,
        behavior: motionQuery.matches ? "auto" : "smooth",
      });
    });
  }
}
