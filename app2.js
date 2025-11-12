/*
 * CompanyList.prod.rebuilt.js — Production-hardened Lead Finder (reconstructed)
 *
 * Features:
 *  - Axios with keepAlive agents and proxy pool
 *  - Improved page-not-found detection & SPA detection
 *  - Puppeteer fallback that waits for hydration and returns HTML + plain text block
 *  - Drops records with both plant & LO/CL Date null
 *  - Adds result.status: success / no_records / failed
 *
 * Usage (example):
 *   NODE_ENV=production GEONIX_PROXY_USER=xxx GEONIX_PROXY_PASS=yyy node CompanyList.prod.rebuilt.js
 * example of output:
 * [
 * {
 *   "plant": "JMS Engineered Plastics, Inc.",
 *   "location/address": "New York",
 *   "link": "https://www.jmsplastics.com/",
 *   "notice date": "2023-11-15",
 *  "notice type": "LO",
 *  "category": "Plastics",
 *  "employees": "100-500",
 *  "LO/CL Date": "2023-12-01",
 *   "size": "Large"
 * },
 * {
 *   "plant": "Empire Hospitality LLC (dba Westford Regency Inn & Conference Center)",
 *   "location/address": "Westford,MA",
 *   "link": "https://www.westfordregency.com/",
 *   "notice date": "10/16/2025",
 *  "notice type": "null",
 *  "category": "null",
 *  "employees": "62",
 *  "LO/CL Date": "12/19/2025",
 *   "size": "null"
 * }
 * ]
 */
import express from "express";
import axios from "axios";
import * as cheerio from "cheerio";
import dns from "dns";
import { HttpsProxyAgent } from "https-proxy-agent";
import puppeteer from "puppeteer";
import { JSDOM } from "jsdom";
import http from "http";
import https from "https";
import { title } from "process";

// require("dotenv").config();
import dotenv from "dotenv";
dotenv.config();

const OPENAI_API_KEY = process.env.OPENAI_API_KEY || "";
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini"; // change if you prefer another model
const OPENAI_MAX_TOKENS = parseInt(process.env.OPENAI_MAX_TOKENS || "1500", 10);

// Optional: Stop scanning more pages once this many valid leads found
const MAX_LEADS_BEFORE_EARLY_EXIT = 3;

// ---------------------- Configuration ----------------------
const PORT = process.env.PORT || 4411;
const NODE_ENV = process.env.NODE_ENV || "development";
const DISABLE_TLS_VERIFY =
  (process.env.DISABLE_TLS_VERIFY || "false").toLowerCase() === "true";
const MAX_PUPPETEER_CONCURRENCY = parseInt(
  process.env.MAX_PUPPETEER_CONCURRENCY || "2",
  10
);

const GEONIX_PROXY = {
  host: process.env.GEONIX_PROXY_HOST || "pool2.infatica.io",
  basePort: parseInt(process.env.GEONIX_PROXY_BASE_PORT || "10000", 10),
  username: process.env.GEONIX_PROXY_USER || "",
  password: process.env.GEONIX_PROXY_PASS || "",
  maxPorts: parseInt(process.env.GEONIX_PROXY_MAX_PORTS || "10", 10),
};

if (!GEONIX_PROXY.username || !GEONIX_PROXY.password) {
  console.warn(
    "⚠️ GEONIX_PROXY_USER and GEONIX_PROXY_PASS are not both set. Proxy auth may fail. Set them in env for production."
  );
}

// DNS servers
try {
  dns.setServers(["8.8.8.8", "1.1.1.1"]);
  console.log("🔧 DNS servers set to Google + Cloudflare");
} catch (e) {
  console.warn("⚠️ Failed to set DNS servers:", e.message || e);
}

// TLS verification
if (DISABLE_TLS_VERIFY) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  console.warn(
    "⚠️ TLS verification is DISABLED (DISABLE_TLS_VERIFY=true). Not recommended for production."
  );
}

// ---------------------- Simple structured logger ----------------------
function timestamp() {
  return new Date().toISOString();
}
function logInfo(...args) {
  console.log("[info]", timestamp(), ...args);
}
function logWarn(...args) {
  console.warn("[warn]", timestamp(), ...args);
}
function logError(...args) {
  console.error("[error]", timestamp(), ...args);
}

// ---------------------- Express Setup ----------------------
const app = express();
app.use(express.json());

// ---------------------- Network / Axios setup ----------------------
// Keep-alive agents for better performance in production
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 100,
});
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 10000,
  maxSockets: 100,
});

const axiosInstance = axios.create({
  timeout: 30000,
  httpAgent,
  httpsAgent,
  maxRedirects: 5,
  validateStatus: (s) => s >= 200 && s < 400,
  responseType: "text",
});

// ---------------------- Proxy helpers ----------------------
function buildProxyUrl(port) {
  const { username, password, host } = GEONIX_PROXY;
  if (username && password) {
    return `https://${encodeURIComponent(username)}:${encodeURIComponent(
      password
    )}@${host}:${port}`;
  }
  return `https://${host}:${port}`;
}

function newProxyAgent(port) {
  try {
    const proxyUrl = buildProxyUrl(port);
    return new HttpsProxyAgent(proxyUrl);
  } catch (err) {
    logWarn(
      `Proxy agent creation failed for port ${port}:`,
      err && err.message ? err.message : err
    );
    return null;
  }
}

// healthy ports cache
let healthyPorts = [];
let proxyHealthLastChecked = 0;
const PROXY_HEALTH_TTL = 10 * 60 * 1000; // 10 minutes

async function testProxyPort(port) {
  try {
    const agent = newProxyAgent(port);
    if (!agent) return { port, ok: false };

    const res = await axiosInstance.get("https://httpbin.org/ip", {
      httpsAgent: agent,
      proxy: false,
      timeout: 8000,
      validateStatus: (s) => s === 200,
    });
    logInfo(`✅ [Proxy ${port}] OK via ${res.data.origin || "unknown"}`);
    return { port, ok: true };
  } catch (e) {
    logWarn(`❌ [Proxy ${port}] Unhealthy:`, e && e.message ? e.message : e);
    return { port, ok: false };
  }
}

async function getHealthyProxies() {
  const now = Date.now();
  if (healthyPorts.length && now - proxyHealthLastChecked < PROXY_HEALTH_TTL)
    return healthyPorts;
  proxyHealthLastChecked = now;

  try {
    const checks = [];
    for (let i = 0; i < GEONIX_PROXY.maxPorts; i++) {
      checks.push(testProxyPort(GEONIX_PROXY.basePort + i));
    }
    const results = await Promise.all(checks);
    const healthy = results.filter((r) => r.ok).map((r) => r.port);
    if (healthy.length) {
      healthyPorts = healthy;
      logInfo("🌐 Healthy proxies:", healthy.join(", "));
      return healthy;
    }

    // fallback to all ports if none reported healthy
    const fallback = Array.from(
      { length: GEONIX_PROXY.maxPorts },
      (_, i) => GEONIX_PROXY.basePort + i
    );
    logWarn(
      "⚠️ No healthy proxies detected, using fallback ports:",
      fallback.join(", ")
    );
    healthyPorts = fallback;
    return healthyPorts;
  } catch (e) {
    logWarn(
      "⚠️ Proxy health check failed, using default ports:",
      e && e.message ? e.message : e
    );
    healthyPorts = Array.from(
      { length: GEONIX_PROXY.maxPorts },
      (_, i) => GEONIX_PROXY.basePort + i
    );
    return healthyPorts;
  }
}

function getRandomPort() {
  if (!healthyPorts || healthyPorts.length === 0) {
    return (
      GEONIX_PROXY.basePort + Math.floor(Math.random() * GEONIX_PROXY.maxPorts)
    );
  }
  return healthyPorts[Math.floor(Math.random() * healthyPorts.length)];
}

// initialize healthy ports in background
(async () => {
  try {
    healthyPorts = await getHealthyProxies();
    setInterval(async () => {
      healthyPorts = await getHealthyProxies();
    }, PROXY_HEALTH_TTL);
  } catch (e) {
    logWarn("Proxy initialization failed:", e && e.message ? e.message : e);
  }
})();

// ---------------------- Utility helpers ----------------------
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
function jitter(ms) {
  return ms + Math.floor(Math.random() * 200) - 100; // +/-100ms jitter
}

const DEFAULT_USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.4 Safari/605.1.15",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
];
function pickUserAgent() {
  return DEFAULT_USER_AGENTS[
    Math.floor(Math.random() * DEFAULT_USER_AGENTS.length)
  ];
}

// safe URL normalization using WHATWG URL
function safeNormalizeUrl(u, base) {
  try {
    if (!u) return u;
    // Resolve relative URLs when base provided
    if (base)
      return new URL(u, base).toString().split("?")[0].replace(/\/+$/, "");
    return new URL(u).toString().split("?")[0].replace(/\/+$/, "");
  } catch (e) {
    // fallback: basic heuristics
    try {
      if (/^\/\//.test(u)) return "https:" + u;
      if (!/^https?:\/\//i.test(u) && base) return new URL(u, base).toString();
    } catch (e2) {}
    return u;
  }
}

// ---------------------- Page detection & heuristics ----------------------
const SKIP_PUPPETEER_PATH_RE =
  /(privacy|terms|cookie|faq|login|signup|register|support|impressum|press|site-map|sitemap)/i;
const MIN_HTML_LENGTH_FOR_AUTOMATIC_SUCCESS = 600; // tuneable

function stripHtml(s) {
  return (s || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ");
}

function isLikelyEmptyShell(html) {
  if (!html || typeof html !== "string") return false;
  const lower = html.toLowerCase();
  const hasRoot = /<div\s+id="?root"?|<div\s+id="?app"?/i.test(lower);
  const hasBundle =
    /src=("|')?\/assets\/|\.bundle\.js|main\.[a-z0-9]{6,}\.js|__next|vite|nuxt/i.test(
      lower
    );
  const visibleTextCount = (stripHtml(lower).match(/\w+/g) || []).length;
  return hasRoot && hasBundle && visibleTextCount < 30;
}

function isPageNotFound(htmlOrBody, status) {
  // numeric status 404/410 => definitely not found
  if (status === 404 || status === 410) return true;

  const body =
    typeof htmlOrBody === "string" ? htmlOrBody : String(htmlOrBody || "");
  const lower = body.toLowerCase();

  const notFoundSignals = [
    "404 not found",
    "page not found",
    "does not exist",
    "no such page",
    "not exist",
    "error 404",
    "page you requested could not be found",
    "not found",
  ];
  if (notFoundSignals.some((sig) => lower.includes(sig))) return true;

  if (!body || body.trim().length < 50) return true;

  return false;
}

// ---------------------- Axios Fetch with retries ----------------------
async function fetchWithRetries(url, opts = { retries: 3, delay: 800 }) {
  const retries = typeof opts.retries === "number" ? opts.retries : 3;
  const initialDelay = typeof opts.delay === "number" ? opts.delay : 800;

  for (let attempt = 1; attempt <= retries; attempt++) {
    const port = getRandomPort();
    const proxyUrl = buildProxyUrl(port);
    // Disable proxy for .gov or .edu sites (many proxies block them)
    const useProxy = !url.includes(".gov") && !url.includes(".edu");
    const agent = useProxy ? buildProxyAgent(proxyUrl) : undefined;

    logInfo(
      `🔄======== [Axios Attempt ${attempt}/${retries}] ${url} via ${proxyUrl}`
    );

    try {
      const res = await axiosInstance.get(url, {
        timeout: 30000,
        httpAgent: agent || axiosInstance.defaults.httpAgent,
        httpsAgent: agent || axiosInstance.defaults.httpsAgent,
        proxy: false,
        headers: {
          "User-Agent": pickUserAgent(),
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      console.log(
        "------------------------- res:",
        res.status,
        res.data ? String(res.data).length : "null"
      );
      //   if (isPageNotFound(res.data, res.status)) {
      //     logWarn(
      //       `🚫 [Axios] ${url} returned 404/410. Skipping Puppeteer fallback.`
      //     );
      //     return "404";
      //   }

      // debug: (don't spam production logs) but helpful when dev
      // console.log(res.data, res.status);
      logInfo(
        `✅ [Axios] OK (${res.status}) ${url}, length: ${
          String(res.data).length
        }`
      );
      return res.data;
    } catch (err) {
      console.log(
        "========= error: ",
        err.response ? err.response.status : "no response"
      );
      const msg = (err && err.message) || String(err || "unknown error");

      if (err.response.status === 503) {
        logWarn(`🚫 [Axios] ${url} returned 503. go with Puppeteer fallback.`);
        return "puppeteer";
      }
      if (
        isPageNotFound(err?.response, err.response ? err.response.status : null)
      ) {
        logWarn(
          `🚫 [Axios] ${url} returned 404/410. Skipping Puppeteer fallback.`
        );
        return "404";
      }

      // connection problems — try next proxy
      if (/ECONNRESET|socket hang up|ETIMEDOUT|ECONNREFUSED/i.test(msg)) {
        logWarn(
          `⚠️ [Axios Attempt ${attempt}] Connection issue for ${proxyUrl}:`,
          msg
        );
      } else {
        logWarn(`❌ [Axios Attempt ${attempt}] ${msg}`);
      }

      if (attempt === retries) {
        logWarn(
          `❌ [Axios] All ${retries} attempts failed for ${url}. Returning null.`
        );
        return null; // explicit null
      }

      const delay = jitter(initialDelay * Math.pow(2, attempt - 1));
      await sleep(delay);
    }
  }
  return null; // should never reach
}

// ---------------------- Puppeteer concurrency limiter ----------------------
let currentPuppeteer = 0;
const puppeteerQueue = [];

function enqueuePuppeteer(fn) {
  return new Promise((resolve, reject) => {
    puppeteerQueue.push({ fn, resolve, reject });
    processQueue();
  });
}

async function processQueue() {
  if (currentPuppeteer >= MAX_PUPPETEER_CONCURRENCY) return;
  const job = puppeteerQueue.shift();
  if (!job) return;
  currentPuppeteer++;
  try {
    const result = await job.fn();
    job.resolve(result);
  } catch (e) {
    job.reject(e);
  } finally {
    currentPuppeteer--;
    // next tick
    setImmediate(processQueue);
  }
}

// ---------------------- Puppeteer HTML Fetcher (Smart + Safe) ----------------------
async function openWithPuppeteer(url, maxRetries = 2, options = {}) {
  const {
    waitUntil = "networkidle2",
    extraWait = 500,
    timeout = 45000,
  } = options;

  return enqueuePuppeteer(async () => {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      let browser;
      try {
        // choose a proxy port and build host:port for args
        const port = getRandomPort();
        const proxyHostport = `${GEONIX_PROXY.host}:${port}`;
        const proxyArg = `--proxy-server=${proxyHostport}`;

        browser = await puppeteer.launch({
          headless: true,
          args: [
            proxyArg,
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
            "--disable-gpu",
            "--ignore-certificate-errors",
            "--no-zygote",
            "--single-process",
          ],
          defaultViewport: { width: 1280, height: 800 },
        });

        const page = await browser.newPage();
        await page.setUserAgent(pickUserAgent());
        await page.setViewport({ width: 1280, height: 800 });

        // If proxy requires authentication, authenticate the page
        if (GEONIX_PROXY.username && GEONIX_PROXY.password) {
          try {
            await page.authenticate({
              username: GEONIX_PROXY.username,
              password: GEONIX_PROXY.password,
            });
          } catch (e) {
            // some environments may throw, but we continue
            logWarn(
              "⚠️ page.authenticate failed:",
              e && e.message ? e.message : e
            );
          }
        }

        // navigation
        await page.goto(url, { waitUntil, timeout });

        // prefer waiting for visible content root, but do not hang forever
        try {
          await page.waitForFunction(
            () => {
              const root = document.querySelector(
                "#root, #app, #__next, app-root"
              );
              return (
                root && root.innerText && root.innerText.trim().length > 80
              );
            },
            { timeout: 10000 }
          );
        } catch (e) {
          // not fatal
        }

        if (extraWait) await new Promise((r) => setTimeout(r, extraWait));

        // extract page content + plain text
        const content = await page.content();
        const plainText = await page.evaluate(
          () => document.body.innerText || ""
        );

        try {
          await browser.close();
        } catch (e) {}

        if (!content || content.length < 200) {
          logWarn(`⚠️ [Puppeteer] content too small for ${url}`);
          if (attempt === maxRetries) return null;
          continue;
        }

        return `${content}\n<!--plain-text-start-->\n${plainText}\n<!--plain-text-end-->`;
      } catch (err) {
        logWarn(
          `⚠️ [Puppeteer Attempt ${attempt}] ${
            err && err.message ? err.message : err
          }`
        );
        try {
          if (browser) await browser.close();
        } catch (e) {}
        if (attempt === maxRetries) {
          return null;
        }
        await sleep(800 + Math.floor(Math.random() * 400));
      }
    }
    return null;
  });
}

// ---------------------- Plain Text Extraction ----------------------
const MIN_TEXT_LENGTH_FOR_SUCCESS = 80;

function extractPlainText(html, baseUrl) {
  if (!html) return "";
  try {
    const dom = new JSDOM(html, { url: baseUrl });
    let Readability;
    try {
      Readability = require("@mozilla/readability").Readability;
    } catch (e) {
      Readability = null;
    }

    if (Readability) {
      try {
        const reader = new Readability(dom.window.document);
        const parsed = reader.parse();
        if (
          parsed &&
          parsed.textContent &&
          parsed.textContent.trim().length >= MIN_TEXT_LENGTH_FOR_SUCCESS
        ) {
          return sanitizeExtractedText(parsed.textContent);
        }
      } catch (e) {
        logWarn(
          "Readability parse failed, falling back to cheerio:",
          e && e.message ? e.message : e
        );
      }
    }

    const $ = cheerio.load(html);
    $("script, style, nav, header, footer, aside, iframe").remove();
    $(
      "a[href^='#'], .mw-editsection, .toc, .mw-headline .editsection"
    ).remove();

    let bodyText = $("body").text() || "";
    return sanitizeExtractedText(bodyText);
  } catch (e) {
    logWarn(
      "extractPlainText failed, using minimal fallback:",
      e && e.message ? e.message : e
    );
    try {
      const $ = cheerio.load(html || "");
      $("script, style, nav, header, footer, aside").remove();
      return sanitizeExtractedText($("body").text() || "");
    } catch (e2) {
      return "";
    }
  }
}

function sanitizeExtractedText(raw) {
  if (!raw) return "";
  let out = String(raw);
  out = out.replace(/\\u003C/g, "<").replace(/\\u003E/g, ">");
  out = out.replace(/<[^>]*>/g, " ");
  out = out.replace(
    /\b(Jump to content|Jump to navigation|Jump to search)\b/gi,
    ""
  );
  out = out.replace(/\[edit\]/gi, "");
  out = out.replace(/^Contents$/gim, "");
  out = out.replace(/Retrieved from \".*\"/gi, "");
  out = out.replace(/\n{3,}/g, "\n\n");
  out = out.replace(/[ \t\f\v]+/g, " ");
  out = out.replace(/ *\n */g, "\n");
  out = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 1)
    .join("\n");
  return out.trim();
}

function cleanJSON(text) {
  if (!text) return text;
  // Remove code fences like ```json or ```
  text = text.replace(/```json/g, "").replace(/```/g, "");
  // Trim any whitespace or newlines
  text = text.trim();
  // Try to find first [ and last ] for JSON array
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end !== -1) {
    text = text.substring(start, end + 1);
  }
  return text;
}

async function callOpenAIForPeople(text, sourceUrl) {
  if (!OPENAI_API_KEY) {
    logWarn("OpenAI API key missing — skipping OpenAI call.");
    return [];
  }
  if (!text || text.trim().length < 50) return [];

  const MAX_CHARS = 30000;
  let input = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;

  console.log(`🔮 [OpenAI] Analyzing ${input.length} chars from ${sourceUrl}`);
  console.log(`${input.slice(0, 500)}...`);
  const systemPrompt = `You are an automated extractor that finds people mentioned on a company's webpage.
Return JSON array of objects, each with:
- name (string or null)
- title (string or null)
- email (string or null)
- phone (string or null)
- linkedin ( link like https://www.linkedin.com/in/username or null)
- source (string — always the page URL).`;

  const userPrompt = `Page URL: ${sourceUrl}\n\nPage Text:\n${input}\n\nReturn JSON array only.`;

  try {
    const resp = await axios.post(
      "https://api.openai.com/v1/chat/completions",
      {
        model: OPENAI_MODEL,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: OPENAI_MAX_TOKENS,
        temperature: 0,
      },
      {
        headers: {
          Authorization: `Bearer ${OPENAI_API_KEY}`,
          "Content-Type": "application/json",
        },
        timeout: 60000,
      }
    );

    const raw = resp.data?.choices?.[0]?.message?.content || ""; // text returned from OpenAI
    const cleaned = cleanJSON(raw);

    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch (e) {
      console.error("JSON parse failed:", e.message, cleaned);
      return [];
    }

    if (!Array.isArray(parsed)) return [];

    console.log(`🔮 [OpenAI] extracted ${JSON.stringify(parsed, null, 2)}`);

    return parsed.map((p) => ({
      name: p.name?.trim() || null,
      title: p.title?.trim() || null,
      email: p.email?.trim() || null,
      phone: p.phone?.trim() || null,
      linkedin: p.linkedin?.trim() || null,
      source: sourceUrl,
    }));
  } catch (e) {
    logWarn("OpenAI request failed:", e.message || e);
    return [];
  }
}

// ---------------------- tryFetchPage (improved) ----------------------
async function tryFetchPage(url) {
  try {
    const html = await fetchWithRetries(url);

    if (html === "puppeteer") {
      logInfo(
        `⚡ [tryFetchPage] Axios indicated need for Puppeteer for ${url}; trying Puppeteer...`
      );
      const rendered = await openWithPuppeteer(url, 2, {
        waitUntil: "networkidle2",
        extraWait: 800,
        timeout: 45000,
      });

      if (
        rendered &&
        rendered.length >= 200 &&
        !isPageNotFound(rendered, null)
      ) {
        logInfo(
          `✅ [tryFetchPage] Puppeteer rendered ${url} (len=${rendered.length})`
        );
        return rendered;
      }

      logWarn(
        `⚠️ [tryFetchPage] Puppeteer returned empty or unhelpful content for ${url}`
      );

      return null;
    }

    // console.log("Fetched HTML length:", html ? String(html).length : "null");
    if (!html || html === "404") {
      logInfo(`🚫 [tryFetchPage] Axios indicated missing or 404 for ${url}`);
      return null;
    }

    if (
      String(html).length >= MIN_HTML_LENGTH_FOR_AUTOMATIC_SUCCESS &&
      !isLikelyEmptyShell(html)
    ) {
      logInfo(
        `✅ [tryFetchPage] Using Axios HTML for ${url} (len=${
          String(html).length
        })`
      );
      return html;
    }

    logInfo(
      `⚡ [tryFetchPage] Axios short/shell HTML for ${url}; trying Puppeteer...`
    );
    const rendered = await openWithPuppeteer(url, 2, {
      waitUntil: "networkidle2",
      extraWait: 800,
      timeout: 45000,
    });

    if (rendered && rendered.length >= 200 && !isPageNotFound(rendered, null)) {
      logInfo(
        `✅ [tryFetchPage] Puppeteer rendered ${url} (len=${rendered.length})`
      );
      return rendered;
    }

    logWarn(
      `⚠️ [tryFetchPage] Puppeteer returned empty or unhelpful content for ${url}`
    );

    return null;
  } catch (err) {
    logWarn(`⚠️ tryFetchPage exception for ${url}: ${err.message}`);
    return null;
  }
}

//============================================================

// ---------------------- Table / list detection + parsing ----------------------
// Insert this after extractPlainText / sanitizeExtractedText functions

const HEADER_SYNONYMS = {
  plant: [
    "plant",
    "company",
    "employer",
    "business",
    "facility",
    "establishment",
    "name",
  ],
  location: ["location", "address", "city", "state", "county", "site"],
  link: ["website", "link", "site", "url"],
  notice_date: [
    "notice date",
    "date received",
    "received date",
    "date",
    "notice",
  ],
  notice_type: [
    "Notice Date",
    "notice type",
    "type",
    "action",
    "notice kind",
    "layoff/closure",
    "lo/cl",
    "reason",
  ],
  category: ["industry", "category", "sector", "naics"],
  employees: ["employees", "num employees", "count", "workforce", "affected"],
  lo_cl_date: [
    "layoff date",
    "closure date",
    "effective date",
    "layoff/closure date",
    "date effective",
    "lo/cl date",
    " LO/CL Date",
  ],
  size: ["size", "plant size", "company size"],
};

// simple helper to choose best matching canonical header
function canonicalHeader(text) {
  if (!text) return null;
  const t = text.toLowerCase().replace(/\s+/g, " ").trim();
  for (const [canon, synonyms] of Object.entries(HEADER_SYNONYMS)) {
    for (const syn of synonyms) {
      if (t.includes(syn)) return canon;
      // also check word boundaries
      if (new RegExp(`\\b${syn}\\b`, "i").test(t)) return canon;
    }
  }
  // heuristics
  if (t.match(/website|http|https|www\./i)) return "link";
  if (t.match(/date|day|effective/i)) return "notice_date";
  if (t.match(/layoff|closure|closing|furlough|plant closing|plant closing/i))
    return "notice_type";
  if (t.match(/employee|workers|affected/i)) return "employees";
  return null;
}

function textOrNull(s) {
  if (!s) return null;
  const cleaned = String(s).trim();
  return cleaned === "" ? null : cleaned;
}

function parseDateLike(s) {
  if (!s) return null;
  const raw = String(s).trim();
  // keep original if ambiguous; attempt ISO-ish normalization
  try {
    // remove ordinal suffixes: 1st, 2nd, etc
    const cleaned = raw.replace(/(\d)(st|nd|rd|th)/g, "$1");
    const attempt = new Date(cleaned);
    if (!isNaN(attempt.getTime())) {
      // return YYYY-MM-DD
      const y = attempt.getFullYear();
      const m = String(attempt.getMonth() + 1).padStart(2, "0");
      const d = String(attempt.getDate()).padStart(2, "0");
      return `${y}-${m}-${d}`;
    }
  } catch (e) {}
  // fallback: return original trimmed string
  return raw;
}

function normalizeCellText($cell, baseUrl) {
  // if cell has links, pick first absolute link as link
  try {
    const $ = cheerio.load("<root>" + $cell.html() + "</root>");
    const a = $("a[href]").first();
    if (a && a.attr && a.attr("href")) {
      const href = safeNormalizeUrl(a.attr("href"), baseUrl);
      const txt = a.text() || href;
      return { text: txt.trim(), link: href };
    }
  } catch (e) {}
  // fallback: text only
  return { text: ($cell.text() || "").trim(), link: null };
}

function parseHtmlTable($table, baseUrl) {
  const $ = cheerio.load($table);
  // handle header row(s)
  const headerCells = [];
  const headerRow = $("thead tr").first();
  if (headerRow && headerRow.length) {
    headerRow.find("th,td").each((i, el) => {
      headerCells.push($(el).text().trim());
    });
  } else {
    // fallback: first row is header
    const firstRow = $("tr").first();
    firstRow.find("th,td").each((i, el) => {
      headerCells.push($(el).text().trim());
    });
  }

  const mappedHeaders = headerCells.map(
    (h) => canonicalHeader(h) || h.toLowerCase()
  );

  // collect body rows
  const rows = [];
  $("tr").each((ri, rowEl) => {
    const cells = [];
    $(rowEl)
      .find("td,th")
      .each((ci, cellEl) => {
        cells.push($(cellEl));
      });
    // skip header-like rows
    if (cells.length === 0) return;
    // Build object with mapped keys
    const obj = {
      plant: null,
      "location/address": null,
      link: null,
      "notice date": null,
      "notice type": null,
      category: null,
      employees: null,
      "LO/CL Date": null,
      size: null,
      raw: null,
    };

    for (let i = 0; i < cells.length; i++) {
      const ch = mappedHeaders[i] || null;
      const cellInfo = normalizeCellText(cells[i], baseUrl);
      const txt = textOrNull(cellInfo.text);
      switch (ch) {
        case "plant":
          obj.plant = txt || obj.plant;
          if (cellInfo.link) obj.link = obj.link || cellInfo.link;
          break;
        case "location":
          obj["location/address"] = txt || obj["location/address"];
          break;
        case "link":
          obj.link = obj.link || cellInfo.link || txt;
          break;
        case "notice_date":
        case "notice date":
          obj["notice date"] = parseDateLike(txt) || obj["notice date"];
          break;
        case "notice_type":
          obj["notice type"] = txt || obj["notice type"];
          break;
        case "category":
          obj.category = txt || obj.category;
          break;
        case "employees":
          obj.employees = txt || obj.employees;
          break;
        case "lo_cl_date":
        case "lo/cl date":
        case "lo/cl date":
          obj["LO/CL Date"] = parseDateLike(txt) || obj["LO/CL Date"];
          break;
        case "size":
          obj.size = txt || obj.size;
          break;
        default:
          // If header didn't map, attempt to guess by content
          const low = (txt || "").toLowerCase();
          if (
            !obj["notice date"] &&
            low.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/)
          ) {
            obj["notice date"] = parseDateLike(txt);
          } else if (!obj.employees && low.match(/\b\d{1,5}\b/)) {
            obj.employees = txt;
          } else if (!obj.plant) {
            obj.plant = txt;
          }
      }
    }

    // build raw text for fallback extraction
    try {
      const rawText = cells.map((c) => c.text().trim()).join(" | ");
      obj.raw = rawText;
    } catch (e) {
      obj.raw = null;
    }

    // drop rows that are clearly header repeats or empty
    const hasMeaningful =
      obj.plant ||
      obj["location/address"] ||
      obj["notice date"] ||
      obj["LO/CL Date"] ||
      obj.employees;
    if (hasMeaningful) rows.push(obj);
  });

  return rows;
}

// scan the HTML for multiple table candidates and parse them
function findTablesAndParse(html, baseUrl) {
  const $ = cheerio.load(html || "");
  const allTables = [];
  $("table").each((i, t) => {
    const tableHtml = $.html(t);
    const parsed = parseHtmlTable(tableHtml, baseUrl);
    if (parsed && parsed.length) {
      allTables.push(...parsed);
    }
  });
  return allTables;
}

// fallback: find lists (<ul>, <ol>) or repeating "card" divs
function findListsAndParse(html, baseUrl) {
  const $ = cheerio.load(html || "");
  const results = [];

  // UL/OL approach: each LI could be a record: split by separators
  $("ul, ol").each((i, list) => {
    $(list)
      .find("li")
      .each((j, li) => {
        const text = $(li).text().replace(/\s+/g, " ").trim();
        // quick heuristic: must mention layoff/closure or date or employees
        if (!text) return;
        if (
          /layoff|closure|closing|warn|notice|effective|furlough/i.test(text) ||
          text.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/)
        ) {
          // try to extract pieces roughly
          const employeesMatch = text.match(
            /(\b\d{1,5}\b)\s*(employees|workers|affected)/i
          );
          const dateMatch =
            text.match(/(\b\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4}\b)/) ||
            text.match(
              /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/i
            );
          results.push({
            plant: text.split(/—|-|:|\||\(|\[/)[0].slice(0, 120),
            "location/address": null,
            link: null,
            "notice date": dateMatch ? parseDateLike(dateMatch[0]) : null,
            "notice type": /closure|closing|permanent/i.test(text)
              ? "CL"
              : /layoff|furlough|reduction/i.test(text)
              ? "LO"
              : null,
            category: null,
            employees: employeesMatch ? employeesMatch[1] : null,
            "LO/CL Date": dateMatch ? parseDateLike(dateMatch[0]) : null,
            size: null,
            raw: text,
          });
        }
      });
  });

  // Card / grid approach: look for repeating divs with similar class names
  const candidateDivs = {};
  $("div").each((i, d) => {
    const cls = ($(d).attr("class") || "").split(/\s+/).slice(0, 2).join(" ");
    if (!cls) return;
    candidateDivs[cls] = (candidateDivs[cls] || 0) + 1;
  });

  // select classes that appear multiple times (likely grid items)
  const repeating = Object.entries(candidateDivs)
    .filter(([k, v]) => v >= 3)
    .map(([k]) => k);
  for (const cls of repeating) {
    $(`div.${cls.split(" ").join(".")}`).each((i, el) => {
      const text = $(el).text().replace(/\s+/g, " ").trim();
      if (!text) return;
      if (/layoff|closure|closing|warn|notice/i.test(text)) {
        const dateMatch =
          text.match(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/) ||
          text.match(
            /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4}\b/i
          );
        results.push({
          plant: text.split(/—|-|:|\||\(|\[/)[0].slice(0, 120),
          "location/address": null,
          link: null,
          "notice date": dateMatch ? parseDateLike(dateMatch[0]) : null,
          "notice type": /closure|closing|permanent/i.test(text)
            ? "CL"
            : /layoff|furlough|reduction/i.test(text)
            ? "LO"
            : null,
          category: null,
          employees: null,
          "LO/CL Date": dateMatch ? parseDateLike(dateMatch[0]) : null,
          size: null,
          raw: text,
        });
      }
    });
  }

  return results;
}

// strong fallback: scan plain text for patterns like "| Company | City | Date | Employees |"
function parseTextTableFallback(plainText) {
  if (!plainText) return [];
  const lines = plainText
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 4);
  const candidates = [];

  // try to find blocks that look tabular (many pipes or tabs)
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.includes("|") && (l.match(/\|/g) || []).length >= 2) {
      const parts = l
        .split("|")
        .map((p) => p.trim())
        .filter((p) => p);
      // if row looks like at least 3 columns, keep it
      if (parts.length >= 3) {
        // naive mapping: pick likely fields by content
        const maybeDate = parts.find(
          (p) =>
            p.match(/\d{1,2}\/\d{1,2}\/\d{2,4}/) ||
            p.match(/\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i)
        );
        const maybeEmployees = parts.find((p) => p.match(/\b\d{1,5}\b/));
        const maybePlant = parts[0];
        candidates.push({
          plant: maybePlant,
          "location/address": parts[1] || null,
          link: null,
          "notice date": maybeDate ? parseDateLike(maybeDate) : null,
          "notice type": null,
          category: null,
          employees: maybeEmployees || null,
          "LO/CL Date": maybeDate ? parseDateLike(maybeDate) : null,
          size: null,
          raw: l,
        });
      }
    }
  }
  return candidates;
}

// ---------------------- gatherLeadsForDomain (main orchestrator) ----------------------
async function gatherLeadsForDomain(url) {
  const result = {
    company: null,
    website: url,
    leads: [],
    status: "failed",
  };

  try {
    logInfo(`🔎 Gathering leads for ${url}`);
    const html = await tryFetchPage(url);
    if (!html) {
      logWarn(`No HTML returned for ${url}`);
      result.status = "failed";
      return result;
    }

    // extract plain text
    const plain = extractPlainText(html, url);

    // 1) Try to find HTML tables
    let leads = findTablesAndParse(html, url);
    logInfo(`Found ${leads.length} records from HTML tables`);

    // 2) If no tables, try lists / cards
    if (!leads.length) {
      const listLeads = findListsAndParse(html, url);
      if (listLeads && listLeads.length) {
        leads = leads.concat(listLeads);
        logInfo(`Found ${listLeads.length} records from lists/cards`);
      }
    }

    // 3) fallback: parse plain-text pseudo table sections
    if (!leads.length) {
      const textTable = parseTextTableFallback(plain);
      if (textTable && textTable.length) {
        leads = leads.concat(textTable);
        logInfo(`Found ${textTable.length} records from plain-text parsing`);
      }
    }

    // 4) post-process leads: normalize keys & drop empty
    const normalized = leads
      .map((r) => {
        const out = {
          plant: r.plant ? String(r.plant).trim() : null,
          "location/address": r["location/address"]
            ? String(r["location/address"]).trim()
            : null,
          link: r.link ? String(r.link).trim() : null,
          "notice date": r["notice date"]
            ? String(r["notice date"]).trim()
            : null,
          "notice type": r["notice type"]
            ? String(r["notice type"]).trim()
            : null,
          category: r.category ? String(r.category).trim() : null,
          employees: r.employees ? String(r.employees).trim() : null,
          "LO/CL Date": r["LO/CL Date"] ? String(r["LO/CL Date"]).trim() : null,
          size: r.size ? String(r.size).trim() : null,
          raw: r.raw || null,
        };
        return out;
      })
      .filter(
        (r) => r.plant || r["notice date"] || r["LO/CL Date"] || r.employees
      );

    // if still empty, return no_records
    if (!normalized.length) {
      logInfo("No records extracted after parsing attempts.");
      result.status = "no_records";
      result.leads = [];
      return result;
    }

    // optionally: deduplicate by plant + LO/CL Date
    const uniq = [];
    const seen = new Set();
    for (const r of normalized) {
      const key = `${(r.plant || "").toLowerCase()}|${(
        r["LO/CL Date"] ||
        r["notice date"] ||
        ""
      ).toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        // ensure output shape matches your sample exactly (nulls as "null" in sample — we'll use nulls)
        uniq.push({
          plant: r.plant || null,
          "location/address": r["location/address"] || null,
          link: r.link || null,
          "notice date": r["notice date"] || null,
          "notice type": r["notice type"] || null,
          category: r.category || null,
          employees: r.employees || null,
          "LO/CL Date": r["LO/CL Date"] || null,
          size: r.size || null,
        });
      }
    }

    result.leads = uniq;
    result.status = uniq.length ? "success" : "no_records";
    return result;
  } catch (e) {
    logError("gatherLeadsForDomain error:", e && e.message ? e.message : e);
    return { company: null, website: url, leads: [], status: "failed" };
  }
}

//===========================================

// ---------------------- API Endpoint ----------------------
app.get("/scrape", async (req, res) => {
  const url = req.query.url || req.query.website;
  if (!url)
    return res.status(400).json({
      error: "Missing url parameter. Use ?url=https://example.com",
    });
  try {
    const data = await gatherLeadsForDomain(url);

    return res.json({
      company: data.company,
      website: data.website,
      leads: data.leads,
      status: data.status,
    });
  } catch (e) {
    logError("❌ [Error] scrape endpoint:", e && e.message ? e.message : e);
    return res.status(500).json({
      error: "Internal error",
      message: e && e.message ? e.message : String(e),
    });
  }
});

// ---------------------- Start Server ----------------------
app.listen(PORT, "0.0.0.0", () =>
  logInfo(`✅ Lead Finder running on http://0.0.0.0:${PORT} (env=${NODE_ENV})`)
);
