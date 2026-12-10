import { waitForExtensions } from "@lib/extensions";
import algorithms from "./algorithms";
import { fetchWithBackoff } from "./lib/backoff";
import { g, u, j } from "@lib/xeact.mjs";

// Tell the inline bootstrap in the challenge page that this script made it off
// the wire and started running.

declare global {
  interface Window {
    __anubisBooted?: boolean;
  }
}

const alreadyBooted = window.__anubisBooted === true;
window.__anubisBooted = true;

const imageURL = (
  mood: string,
  cacheBuster: string,
  basePrefix: string,
): string =>
  u(`${basePrefix}/.within.website/x/cmd/anubis/static/img/${mood}.webp`, {
    cacheBuster,
  });

// Use the browser language from the HTML lang attribute which is set by the server settings or request headers
const getBrowserLanguage = async () => document.documentElement.lang;

// Load translations from JSON files
//
// This runs before anything else on the challenge page, so it must never throw:
// an unhandled rejection here leaves the user staring at "Loading..." forever.
// An untranslated challenge page still passes challenges, so the last resort is
// an empty table, which makes t() fall through to the raw key.
const loadTranslations = async (
  lang: string,
): Promise<Record<string, string>> => {
  const basePrefix = j("anubis_base_prefix");
  if (basePrefix === null) {
    return {};
  }

  try {
    const response = await fetchWithBackoff(
      `${basePrefix}/.within.website/x/cmd/anubis/static/locales/${lang}.json`,
    );
    return (await response.json()) as Record<string, string>;
  } catch (error) {
    console.warn(`Failed to load translations for ${lang}`, error);
    if (lang !== "en") {
      return await loadTranslations("en");
    }
    return {};
  }
};

const getRedirectUrl = (): string | null => {
  const publicUrl = j("anubis_public_url");
  if (publicUrl === null) {
    return "/";
  }
  if (publicUrl && window.location.href.startsWith(publicUrl)) {
    const urlParams = new URLSearchParams(window.location.search);
    return urlParams.get("redir");
  }
  return window.location.href;
};

let translations: Record<string, string> = {};
let currentLang;

// Initialize translations
const initTranslations = async () => {
  currentLang = await getBrowserLanguage();
  translations = await loadTranslations(currentLang);
};

const t = (key: string): string =>
  translations[`js_${key}`] ||
  translations[key] ||
  `unknown translatable string: ${key}`;

// DevOpWeb strings rendered server-side into the challenge page.
const dw = (key: string, fallback: string): string => {
  const strings = j("dw_i18n") as Record<string, string> | null;
  return (strings && strings[key]) || fallback;
};

interface OhNoesParams {
  titleMsg: string;
  statusMsg: string;
  imageSrc: string;
}

(async () => {
  if (alreadyBooted) {
    console.debug("anubis: main.mjs already running, ignoring duplicate load");
    return;
  }

  // Initialize translations first
  await initTranslations();

  const dependencies = [
    {
      name: "Web Workers",
      msg: t("web_workers_error"),
      value: window.Worker,
    },
    {
      name: "Cookies",
      msg: t("cookies_error"),
      value: navigator.cookieEnabled,
    },
  ];

  const status: HTMLParagraphElement = g("status") as HTMLParagraphElement;
  const image: HTMLImageElement = g("image") as HTMLImageElement;
  const title: HTMLHeadingElement = g("title") as HTMLHeadingElement;
  const progress: HTMLDivElement = g("progress") as HTMLDivElement;

  const anubisVersion = j("anubis_version");
  const basePrefix = j("anubis_base_prefix");
  const details = document.querySelector("details");

  const ohNoes = ({ titleMsg, statusMsg, imageSrc }: OhNoesParams) => {
    title.textContent = dw("error_title", titleMsg);
    status.textContent = dw("retry_msg", "Please try again.");
    image.src = imageSrc;
    progress.style.display = "none";

    const retry = document.createElement("a");
    retry.className = "btn";
    retry.href = window.location.href;
    retry.textContent = dw("retry", "Try again");
    progress.insertAdjacentElement("afterend", retry);

    // Technical detail goes into the first <details> as a <pre>.
    if (details) {
      details.open = false;
      const summary = details.querySelector("summary");
      if (summary) summary.textContent = dw("tech_detail", "Technical details");
      details.querySelectorAll("p").forEach((p) => p.remove());
      const pre = document.createElement("pre");
      const tmp = document.createElement("div");
      tmp.innerHTML = `${titleMsg}\n${statusMsg}`;
      pre.textContent = `${tmp.textContent}\nAnubis ${anubisVersion}`;
      details.appendChild(pre);
    }
  };

  status.innerHTML = t("calculating");

  for (const { value, name, msg } of dependencies) {
    if (!value) {
      ohNoes({
        titleMsg: `${t("missing_feature")} ${name}`,
        statusMsg: msg,
        imageSrc: imageURL("reject", anubisVersion, basePrefix),
      });
      return;
    }
  }

  const { challenge, rules } = j("anubis_challenge");

  const process = algorithms[rules.algorithm];
  if (!process) {
    ohNoes({
      titleMsg: t("challenge_error"),
      statusMsg: t("challenge_error_msg"),
      imageSrc: imageURL("reject", anubisVersion, basePrefix),
    });
    return;
  }

  status.textContent = t("calculating");
  progress.style.display = "block";

  let lastSpeedUpdate = 0;
  let showingApology = false;
  const likelihood = Math.pow(16, -rules.difficulty);

  try {
    const t0 = Date.now();
    const { hash, nonce } = await process(
      { basePrefix, version: anubisVersion, algorithm: rules.algorithm },
      challenge.randomData,
      rules.difficulty,
      null,
      (iters: number) => {
        const delta = Date.now() - t0;
        // only update the speed every second so it's less visually distracting
        if (delta - lastSpeedUpdate > 1000) {
          lastSpeedUpdate = delta;
        }
        // the probability of still being on the page is (1 - likelihood) ^ iters.
        // by definition, half of the time the progress bar only gets to half, so
        // apply a polynomial ease-out function to move faster in the beginning
        // and then slow down as things get increasingly unlikely. quadratic felt
        // the best in testing, but this may need adjustment in the future.

        const probability = Math.pow(1 - likelihood, iters);
        const distance = (1 - Math.pow(probability, 2)) * 100;
        progress.ariaValueNow = `${distance}`;
        if (progress.firstElementChild !== null) {
          (progress.firstElementChild as HTMLElement).style.width =
            `${distance}%`;
        }

        if (probability < 0.1 && !showingApology) {
          status.textContent = t("verification_longer");
          showingApology = true;
        }
      },
    );
    const t1 = Date.now();
    console.log({ hash, nonce });

    await waitForExtensions();

    const redir = getRedirectUrl() ?? "/";
    const passURL = u(
      `${basePrefix}/.within.website/x/cmd/anubis/api/pass-challenge`,
      {
        id: challenge.id,
        response: hash,
        nonce,
        redir,
        elapsedTime: `${t1 - t0}`,
      },
    );

    title.textContent = t("success");
    status.textContent = dw("pass_msg", "You can go ahead.");
    if (progress.firstElementChild !== null) {
      (progress.firstElementChild as HTMLElement).style.width = "100%";
    }
    progress.ariaValueNow = "100";

    // Entry is automatic. The Continue button only appears as a fallback if
    // the browser is still on this page ~2 s later.
    setTimeout(() => {
      progress.classList.add("is-done");
      progress.setAttribute("role", "button");
      progress.setAttribute("tabindex", "0");
      progress.textContent = dw("continue", "Continue");
      const go = () => window.location.replace(passURL);
      progress.onclick = go;
      progress.onkeydown = (e: KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") go();
      };
    }, 2000);

    window.location.replace(passURL);
  } catch (err: any) {
    ohNoes({
      titleMsg: t("calculation_error"),
      statusMsg: `${t("calculation_error_msg")} ${err.message}`,
      imageSrc: imageURL("reject", anubisVersion, basePrefix),
    });
  }
})();
