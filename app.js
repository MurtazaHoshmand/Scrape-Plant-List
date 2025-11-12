/*
 * CompanyList.prod.rebuilt.with_openai.js — Production-hardened Lead Finder with OpenAI function-calling
 *
 * Changes made:
 *  - Added OpenAI function-calling based table extractor (robust JSON enforcement)
 *  - Added AI caching (file-backed) to avoid repeated OpenAI calls in production
 *  - Added safe concurrency limiter for OpenAI requests
 *  - Integrated AI-assisted parser into table parsing flow with deterministic fallback
 *  - Added retry + exponential backoff for OpenAI calls
 *  - Kept existing behavior + heuristics as fallback
 *
 * IMPORTANT: review ENV vars and set in production before deploying:
 *  - OPENAI_API_KEY
 *  - OPENAI_MODEL (optional, default: gpt-4o-mini)
 *  - OPENAI_MAX_TOKENS (optional)
 *
 * Usage reminder: keep backups, run tests, and perform a rolling reload (pm2 reload) in production.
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
import fs from "fs";
import path from "path";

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
const MAX_OPENAI_CONCURRENCY = parseInt(
  process.env.MAX_OPENAI_CONCURRENCY || "2",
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
  const hasRoot =
    /<div\s+id="?root"?|<div\s+id="?app"?|<div\s+id="?__next"?|app-root/i.test(
      lower
    );
  const hasBundle =
    /src=("|')?\/assets\//i.test(lower) ||
    /\.bundle\.js|main\.[a-z0-9]{6,}\.js|__next|vite|nuxt/i.test(lower);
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
    const agent = useProxy ? newProxyAgent(port) : undefined;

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

      if (err.response && err.response.status === 503) {
        logWarn(`🚫 [Axios] ${url} returned 503. go with Puppeteer fallback.`);
        return "puppeteer";
      }
      if (
        err.response &&
        isPageNotFound(
          err?.response?.data || err?.response,
          err.response ? err.response.status : null
        )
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

// ---------------------- OpenAI table extraction (function-calling) ----------------------
// File-backed cache for AI mappings to avoid repeated calls in production
const AI_CACHE_FILE = path.join(process.cwd(), "ai_table_cache.json");
let aiCache = new Map();
try {
  if (fs.existsSync(AI_CACHE_FILE)) {
    const raw = fs.readFileSync(AI_CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw || "{}");
    Object.entries(parsed).forEach(([k, v]) => aiCache.set(k, v));
    logInfo("Loaded AI cache entries:", Object.keys(parsed).length);
  }
} catch (e) {
  logWarn("Failed to load AI cache file:", e && e.message ? e.message : e);
}

function persistAICache() {
  try {
    const obj = {};
    aiCache.forEach((v, k) => (obj[k] = v));
    fs.writeFileSync(AI_CACHE_FILE, JSON.stringify(obj, null, 2), "utf8");
    logInfo("AI cache persisted to disk.");
  } catch (e) {
    logWarn("Failed to persist AI cache:", e && e.message ? e.message : e);
  }
}

// Simple OpenAI concurrency limiter
let currentOpenAI = 0;
const openAIQueue = [];
function enqueueOpenAI(fn) {
  return new Promise((resolve, reject) => {
    openAIQueue.push({ fn, resolve, reject });
    processOpenAIQueue();
  });
}
async function processOpenAIQueue() {
  if (currentOpenAI >= MAX_OPENAI_CONCURRENCY) return;
  const job = openAIQueue.shift();
  if (!job) return;
  currentOpenAI++;
  try {
    const r = await job.fn();
    job.resolve(r);
  } catch (e) {
    job.reject(e);
  } finally {
    currentOpenAI--;
    setImmediate(processOpenAIQueue);
  }
}

/**
 * Use OpenAI function-calling to extract a mapping and sample rows parsing.
 * Returns object { mapping: { originalHeader -> canonicalKey|null }, rows: [ { ...canonical keys... } ] }
 */
async function callOpenAIForTableFunctionCalling(headers, sampleRows, baseUrl) {
  console.log("openAI call for table:", headers, sampleRows.slice(0, 2));
  if (!OPENAI_API_KEY) {
    logWarn("OpenAI API key missing — skipping OpenAI call.");
    return null;
  }
  if (!headers || !headers.length || !sampleRows || !sampleRows.length)
    return null;

  // create compact signature for caching
  const signature = `${headers.join("||").slice(0, 800)}::${sampleRows
    .slice(0, 5)
    .map((r) => r.join("||"))
    .join("::")
    .slice(0, 2000)}`;

  if (aiCache.has(signature)) {
    logInfo("AI cache hit for signature");
    return aiCache.get(signature);
  }

  // Trim inputs to respect token limits
  const headersText = headers.join(" | ").slice(0, 2000);
  const sampleText = sampleRows
    .slice(0, 5)
    .map((r, i) => `ROW ${i + 1}: ` + r.join(" || "))
    .join("\n")
    .slice(0, 20000);

  const systemPrompt = `You are a precise extractor that must respond by invoking the provided function
   'extract_table' with valid JSON arguments. Do NOT include analysis or any text outside of the function
    response. The function arguments must be a single JSON object with keys:\n- mapping: object mapping each
     original header string to one of these canonical keys or null if it does not match:\n
      ["plant","location/address","link","notice date","notice type","category","employees","LO/CL Date","size"]
      \n- rows: array of objects where each object corresponds to the provided sample rows.
       Each row object must include all canonical keys (use null for missing values).\n
       Rules:
       \n
       - Keep date strings exactly as they appear in the sample rows (do not normalize).\n
       - For link, prefer href if an href was visible; otherwise use cell text.\n
    - Return only the function call (no surrounding text).
    - only return notice date and "LO/CL Date" which is 2025-01-01 or greater(like 2026-09-04). so check the year in those fields(necessary).`;

  const userPrompt = `Page URL: ${baseUrl}\n\nHeaders: ${headersText}\n\nSample rows (cells separated by ||):\n${sampleText}\n\nInvoke the function 'extract_table' with a proper JSON object.`;

  const functions = [
    {
      name: "extract_table",
      description: "Return mapping and extracted rows",
      parameters: {
        type: "object",
        properties: {
          mapping: {
            type: "object",
            description: "Map original header -> canonical key or null",
            additionalProperties: {
              enum: [
                "plant",
                "location/address",
                "link",
                "notice date",
                "notice type",
                "category",
                "employees",
                "LO/CL Date",
                "size",
                null,
              ],
            },
          },
          rows: {
            type: "array",
            items: {
              type: "object",
              properties: {
                plant: { type: ["string", "null"] },
                "location/address": { type: ["string", "null"] },
                link: { type: ["string", "null"] },
                "notice date": { type: ["string", "null"] },
                "notice type": { type: ["string", "null"] },
                category: { type: ["string", "null"] },
                employees: { type: ["string", "null"] },
                "LO/CL Date": { type: ["string", "null"] },
                size: { type: ["string", "null"] },
              },
              required: [
                "plant",
                "location/address",
                "link",
                "notice date",
                "notice type",
                "category",
                "employees",
                "LO/CL Date",
                "size",
              ],
            },
          },
        },
        required: ["mapping", "rows"],
      },
    },
  ];

  // wrap actual call so it can be queued and concurrency-limited
  return enqueueOpenAI(async () => {
    const maxRetries = 2;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const resp = await axios.post(
          "https://api.openai.com/v1/chat/completions",
          {
            model: OPENAI_MODEL,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            functions,
            function_call: "auto",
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

        const choice = resp.data?.choices?.[0];
        if (!choice) {
          throw new Error("No choices returned from OpenAI");
        }

        // If model used function_call, arguments are the JSON we want
        let funcArgs = null;
        if (
          choice.message &&
          choice.message.function_call &&
          choice.message.function_call.arguments
        ) {
          try {
            funcArgs = JSON.parse(choice.message.function_call.arguments);
          } catch (e) {
            logWarn(
              "Failed to parse function_call.arguments:",
              e && e.message ? e.message : e
            );
            // fallback: try to clean content text if present
          }
        }

        // second fallback: if model returned content with JSON directly
        if (!funcArgs) {
          const raw = choice.message?.content || "";
          try {
            const cleaned = raw.trim();
            const parsed = JSON.parse(cleaned);
            funcArgs = parsed;
          } catch (e) {
            logWarn("OpenAI returned non-function output and parsing failed.");
            funcArgs = null;
          }
        }

        if (!funcArgs || !funcArgs.mapping || !Array.isArray(funcArgs.rows)) {
          throw new Error("OpenAI response missing required fields");
        }

        // cache and persist
        aiCache.set(signature, funcArgs);
        try {
          persistAICache();
        } catch (e) {}

        return funcArgs;
      } catch (e) {
        logWarn(
          `OpenAI table attempt ${attempt} failed:`,
          e && e.message ? e.message : e
        );
        if (attempt === maxRetries) return null;
        await sleep(500 * Math.pow(2, attempt));
      }
    }
    return null;
  });
}

// ---------------------- Table / list detection + parsing ----------------------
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

// ---------------------- parseHtmlTableWithAI (integrates AI mapping) ----------------------
async function parseHtmlTableWithAI(tableHtml, baseUrl, domainCache = null) {
  // returns array of parsed row objects
  const $ = cheerio.load(tableHtml);

  // Build headerTexts
  const headerCells = [];
  const headerRow = $("thead tr").first();
  if (headerRow && headerRow.length) {
    headerRow.find("th,td").each((i, el) => {
      headerCells.push($(el).text().trim());
    });
  } else {
    const firstRow = $("tr").first();
    firstRow.find("th,td").each((i, el) => {
      headerCells.push($(el).text().trim());
    });
  }

  const mappedHeaders = headerCells.map((h) => canonicalHeader(h) || null);

  // collect sample rows (text cells)
  const sampleRows = [];
  $("tr")
    .slice(1, 6) // first N non-header rows for context
    .each((ri, rowEl) => {
      const cells = [];
      $(rowEl)
        .find("td,th")
        .each((ci, cellEl) => {
          cells.push($(cellEl).text().trim());
        });
      if (cells.length) sampleRows.push(cells);
    });

  // create fingerprint cache key
  const tableFingerprint = headerCells.join("||").slice(0, 400);

  const unknownCount = mappedHeaders.filter((m) => !m).length;
  const unknownRatio = headerCells.length
    ? unknownCount / headerCells.length
    : 1;

  console.log(
    "Table unknown ratio:",
    unknownRatio,
    "unknownCount:",
    unknownCount,
    "headerCells:",
    headerCells
  );
  const shouldAskAI = unknownRatio >= 0.1 && sampleRows.length > 0;

  if (!shouldAskAI) {
    // use existing heuristics parser to parse entire table
    return parseHtmlTable(tableHtml, baseUrl);
  }

  // check domain cache
  if (domainCache && domainCache[tableFingerprint]) {
    const mapping = domainCache[tableFingerprint];
    return buildRowsFromMappingCheerio($, headerCells, mapping, baseUrl);
  }

  // call OpenAI function-calling
  const aiResp = await callOpenAIForTableFunctionCalling(
    headerCells,
    sampleRows,
    baseUrl
  );
  if (!aiResp || !aiResp.mapping || !Array.isArray(aiResp.rows)) {
    logWarn("AI mapping failed — using local heuristics fallback.");
    return parseHtmlTable(tableHtml, baseUrl);
  }

  // cache mapping
  const mapping = aiResp.mapping;
  if (domainCache) domainCache[tableFingerprint] = mapping;

  // use mapping to parse all rows
  return buildRowsFromMappingCheerio($, headerCells, mapping, baseUrl);
}

function buildRowsFromMappingCheerio($, headerCells, mapping, baseUrl) {
  const allRows = [];
  $("tr").each((ri, rowEl) => {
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

    const cells = [];
    $(rowEl)
      .find("td,th")
      .each((ci, cellEl) => {
        cells.push($(cellEl));
      });

    if (cells.length === 0) return; // skip

    for (let i = 0; i < cells.length; i++) {
      const headerOriginal = headerCells[i] || `col${i}`;
      const canonical =
        mapping[headerOriginal] || mapping[headerOriginal.trim()] || null;
      const cellInfo = normalizeCellText(cells[i], baseUrl);
      const txt = textOrNull(cellInfo.text);

      switch (canonical) {
        case "plant":
          obj.plant = txt || obj.plant;
          if (cellInfo.link) obj.link = obj.link || cellInfo.link;
          break;
        case "location/address":
          obj["location/address"] = txt || obj["location/address"];
          break;
        case "link":
          obj.link = obj.link || cellInfo.link || txt;
          break;
        case "notice date":
          obj["notice date"] = parseDateLike(txt) || obj["notice date"];
          break;
        case "notice type":
          obj["notice type"] = txt || obj["notice type"];
          break;
        case "category":
          obj.category = txt || obj.category;
          break;
        case "employees":
          obj.employees = txt || obj.employees;
          break;
        case "LO/CL Date":
          obj["LO/CL Date"] = parseDateLike(txt) || obj["LO/CL Date"];
          break;
        case "size":
          obj.size = txt || obj.size;
          break;
        default:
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

    try {
      const rawText = cells.map((c) => c.text().trim()).join(" | ");
      obj.raw = rawText;
    } catch (e) {
      obj.raw = null;
    }

    const hasMeaningful =
      obj.plant ||
      obj["location/address"] ||
      obj["notice date"] ||
      obj["LO/CL Date"] ||
      obj.employees;
    if (hasMeaningful) allRows.push(obj);
  });

  return allRows;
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

    // 1) Try to find HTML tables (AI-assisted)
    const domainCache = {}; // short-lived cache per domain/page
    const $ = cheerio.load(html);
    const tableHtmls = [];
    $("table").each((i, t) => {
      tableHtmls.push($.html(t));
    });

    // -----------------------------------------------
    // 🔁 Puppeteer fallback when no <table> found
    // -----------------------------------------------
    if (tableHtmls.length === 0) {
      logWarn(
        `⚠️ No HTML tables found on first pass for ${url}, trying Puppeteer fetch...`
      );

      const puppeteerHtml = await openWithPuppeteer(url, 2, {
        waitUntil: "networkidle2",
        extraWait: 1000,
      });

      if (puppeteerHtml && puppeteerHtml.length > 200) {
        const $p = cheerio.load(puppeteerHtml);
        $p("table").each((i, t) => {
          tableHtmls.push($p.html(t));
        });

        if (tableHtmls.length > 0) {
          logInfo(
            `✅ Puppeteer successfully extracted ${tableHtmls.length} tables from ${url}`
          );
        } else {
          logWarn(`⚠️ Puppeteer also found no tables for ${url}`);
        }
      } else {
        logWarn(`❌ Puppeteer failed to fetch usable HTML for ${url}`);
      }
    }
    // -----------------------------------------------

    console.log("Found tables:", tableHtmls.length);

    let leads = [];
    if (tableHtmls.length) {
      // parse each table with AI-assisted parser (returns arrays)
      const parsedPromises = tableHtmls.map((th) =>
        parseHtmlTableWithAI(th, url, domainCache)
      );
      const results = await Promise.all(parsedPromises);
      for (const r of results) {
        if (Array.isArray(r)) leads.push(...r);
      }
      logInfo(`Found ${leads.length} records from HTML tables (AI-assisted)`);
    }

    // 2) If no tables or none produced leads, try lists / cards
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
const extractionSchema = {
  name: "extract_warn_table",
  description: "Extract WARN notice data from an HTML page",
  parameters: {
    type: "object",
    properties: {
      rows: {
        type: "array",
        items: {
          type: "object",
          properties: {
            company: { type: "string" },
            location: { type: "string" },
            employees_affected: { type: "string" },
            date_posted: { type: "string" },
            notice_date: { type: "string" },
            more_info: { type: "string" },
          },
          required: ["company"],
        },
      },
    },
    required: ["rows"],
  },
};

import OpenAI from "openai";
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

async function extractTableFromHTML(html) {
  const response = await openai.chat.completions.create({
    model: "gpt-4o-mini", // fast + accurate
    messages: [
      {
        role: "system",
        content:
          "You are a data extraction expert. Find any tabular data in the HTML and return structured JSON of WARN notices.",
      },
      {
        role: "user",
        content: html.slice(0, 40000), // keep under token limit
      },
    ],
    functions: [extractionSchema],
    function_call: { name: "extract_warn_table" },
  });

  const fn = response.choices[0].message.function_call;
  return JSON.parse(fn.arguments).rows;
}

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
