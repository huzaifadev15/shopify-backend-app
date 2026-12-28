import "dotenv/config";
import express from "express";
import cors from "cors";
import { readFile } from "fs/promises";
import { createRequire } from "module";
import path from "path";
import multer from "multer";
import { fal } from "@fal-ai/client";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import sharp from "sharp";
import { loadPricing, matchRows, quoteFromRows } from "./pricing.js";
import { signQuote } from "./token.js";
import {
  submitFormToStore,
  handleDelivery,
  getQStashReceiver,
} from "./formQueue.js";
import {
  sendEventAsync as sendOpenAiEventAsync,
  buildUser as buildOpenAiUser,
  toMinorUnits as toOpenAiMinorUnits,
} from "./openai-capi.js";
import {
  sendEventAsync as sendMetaEventAsync,
  buildUserData as buildMetaUserData,
  toValue as toMetaValue,
} from "./meta-capi.js";

const app = express();
app.use(express.json({ limit: "1mb" }));
const defaultCorsOrigin =
  process.env.STOREFRONT_ORIGIN ||
  (process.env.SHOPIFY_SHOP_DOMAIN
    ? `https://${normalizeShopDomain(process.env.SHOPIFY_SHOP_DOMAIN)}`
    : "");
const rawCorsOrigin = process.env.CORS_ORIGIN || defaultCorsOrigin;
const allowAllOrigins = rawCorsOrigin
  .split(",")
  .map((s) => s.trim())
  .includes("*");
const allowedOrigins = allowAllOrigins
  ? []
  : rawCorsOrigin
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
app.use(
  cors({
    origin(origin, callback) {
      if (allowAllOrigins || !origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }),
);

// ── Geo restriction for /api/ai ───────────────────────────────────────────────
// The AI endpoints burn paid fal.ai credits, so they are limited to the markets
// we actually sell in. We resolve the country in two steps:
//   1. A CDN/edge header, if one is present (Cloudflare, CloudFront, Vercel).
//   2. Otherwise an offline IP -> country lookup (geoip-lite). This is the path
//      that actually runs on the Plesk box, since Nginx/Apache send no such
//      header. The database ships with the package; to refresh it later run
//      `npm run updatedb license_key=YOUR_MAXMIND_KEY` inside
//      node_modules/geoip-lite (needs a free MaxMind GeoLite2 account).
const GEO_ALLOWED_COUNTRIES = (process.env.GEO_ALLOWED_COUNTRIES || "US,CA")
  .split(",")
  .map((item) => item.trim().toUpperCase())
  .filter(Boolean);
// OFF by default — the gate was a test and /api/ai is open to all countries.
// Set GEO_BLOCK_ENABLED=1 to switch it back on (US/CA per GEO_ALLOWED_COUNTRIES).
const GEO_BLOCK_ENABLED =
  String(process.env.GEO_BLOCK_ENABLED ?? "0").trim() === "1";
// We fail closed: if the platform gives us no country header, the request is
// blocked. Requests coming from localhost / private ranges (local dev, curl
// against the origin directly) are exempt so development still works.
// Set GEO_BLOCK_UNKNOWN=0 to go back to allowing unknown countries.
const GEO_BLOCK_UNKNOWN =
  String(process.env.GEO_BLOCK_UNKNOWN ?? "1").trim() !== "0";
// Country headers are only trustworthy when a CDN/edge you control sets them
// AND strips any client-supplied copy. On a plain Plesk/Nginx box nothing does
// that, so a caller could simply send `x-country-code: US` to walk past the
// gate — hence default off. Turn on only if you put Cloudflare in front.
const GEO_TRUST_HEADERS =
  String(process.env.GEO_TRUST_HEADERS ?? "0").trim() === "1";
// Set GEO_IP_LOOKUP=0 to skip the offline database and rely on headers only.
const GEO_IP_LOOKUP_ENABLED =
  String(process.env.GEO_IP_LOOKUP ?? "1").trim() !== "0";
const GEO_ALLOW_IPS = new Set(
  (process.env.GEO_ALLOW_IPS || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean),
);

// Loopback / RFC1918 / link-local. Used to keep local development working
// while unknown countries are blocked everywhere else.
function isLocalIp(ip) {
  if (!ip) return false;
  const value = String(ip).trim().replace(/^::ffff:/i, "").toLowerCase();
  if (value === "::1" || value === "127.0.0.1" || value === "localhost") return true;
  if (/^127\./.test(value)) return true;
  if (/^10\./.test(value)) return true;
  if (/^192\.168\./.test(value)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(value)) return true;
  if (/^169\.254\./.test(value)) return true;
  if (/^f[cd]/.test(value)) return true; // fc00::/7 unique-local
  if (/^fe80:/.test(value)) return true; // link-local
  return false;
}

// geoip-lite is loaded lazily so a missing/broken install degrades to
// header-only matching instead of taking the whole server down at boot.
const requireCjs = createRequire(import.meta.url);
let geoipModule;
let geoipLoadFailed = false;
function getGeoip() {
  if (geoipModule || geoipLoadFailed) return geoipModule;
  try {
    geoipModule = requireCjs("geoip-lite");
  } catch (err) {
    geoipLoadFailed = true;
    console.error(
      `[GEO] geoip-lite unavailable (${err?.message || err}) — falling back to header-only country detection.`,
    );
  }
  return geoipModule;
}

// getClientIp() reads the LEFTMOST x-forwarded-for entry, which is what we want
// for logging but is attacker-controlled: Nginx appends the real peer to
// whatever the client sent, so "X-Forwarded-For: 8.8.8.8" from Berlin reads as
// US. For the geo gate we instead count from the RIGHT — the last entries are
// the ones our own proxies appended. GEO_PROXY_HOPS is how many proxies sit in
// front of Node (Plesk Nginx alone = 1; add 1 if you later add Cloudflare).
const GEO_PROXY_HOPS = Math.max(
  1,
  Number.parseInt(process.env.GEO_PROXY_HOPS ?? "1", 10) || 1,
);

function getGeoClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const chain = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const parts = String(chain || "")
    .split(",")
    .map((item) => item.trim().replace(/^::ffff:/i, ""))
    .filter(Boolean);
  if (parts.length) {
    // With N trusted proxies the client is at index length - N.
    const index = parts.length - GEO_PROXY_HOPS;
    const candidate = parts[index >= 0 ? index : 0];
    if (candidate) return candidate.slice(0, 45);
  }
  const direct = String(req.socket?.remoteAddress || "")
    .trim()
    .replace(/^::ffff:/i, "");
  return direct ? direct.slice(0, 45) : null;
}

function lookupCountryByIp(ip) {
  if (!GEO_IP_LOOKUP_ENABLED || !ip || isLocalIp(ip)) return null;
  const geoip = getGeoip();
  if (!geoip) return null;
  try {
    const code = geoip.lookup(ip)?.country;
    return code ? String(code).trim().toUpperCase() : null;
  } catch {
    return null;
  }
}

function getRequestCountry(req) {
  if (!GEO_TRUST_HEADERS) return null;
  const raw =
    req.headers["x-vercel-ip-country"] ||
    req.headers["cf-ipcountry"] ||
    req.headers["x-country-code"] ||
    "";
  const code = String(Array.isArray(raw) ? raw[0] : raw)
    .trim()
    .toUpperCase();
  // "XX" / "T1" mean "unknown" or "Tor exit node" — not real countries.
  return code && code !== "XX" && code !== "T1" ? code : null;
}

function enforceGeoRestriction(req, res, next) {
  if (!GEO_BLOCK_ENABLED) return next();

  const ip = getClientIp(req);
  if (ip && GEO_ALLOW_IPS.has(ip)) return next();

  const geoIp = getGeoClientIp(req);
  const country = getRequestCountry(req) || lookupCountryByIp(geoIp);
  if (!country) {
    if (!GEO_BLOCK_UNKNOWN) return next();
    if (isLocalIp(ip)) return next();
    console.warn(`[GEO] Blocked ${req.method} ${req.originalUrl} — unknown country (ip=${ip || "unknown"})`);
    return res.status(403).json({
      ok: false,
      code: "GEO_BLOCKED",
      message: "This service is only available in the United States and Canada.",
    });
  }

  if (GEO_ALLOWED_COUNTRIES.includes(country)) return next();

  console.warn(`[GEO] Blocked ${req.method} ${req.originalUrl} from ${country} (ip=${ip || "unknown"})`);
  return res.status(403).json({
    ok: false,
    code: "GEO_BLOCKED",
    message: "This service is only available in the United States and Canada.",
  });
}

// Mounted on the router path only, so the rest of the API is untouched.
app.use("/api/ai", enforceGeoRestriction);

const PORT = Number(process.env.PORT || 8787);
const QUOTE_SECRET = process.env.QUOTE_SECRET || "dev-secret";
const PRICING_FILE = process.env.PRICING_FILE || "./data/pricing.json";
const SHOPIFY_SHOP_DOMAIN = process.env.SHOPIFY_SHOP_DOMAIN || "";
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-04";
const SHOPIFY_API_KEY = (process.env.SHOPIFY_API_KEY || "").trim();
const SHOPIFY_API_SECRET = (process.env.SHOPIFY_API_SECRET || "").trim();
const APP_URL = (process.env.APP_URL || "").trim().replace(/\/$/, "");
const R2_ACCOUNT_ID = (process.env.R2_ACCOUNT_ID || "").trim();
const R2_BUCKET = (process.env.R2_BUCKET || "fineyst-artwork").trim();
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || "").trim().replace(/\/$/, "");
const r2Client = R2_ACCOUNT_ID
  ? new S3Client({
      region: "auto",
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: (process.env.R2_ACCESS_KEY_ID || "").trim(),
        secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY || "").trim(),
      },
    })
  : null;
const SHOPIFY_SCOPES = (
  process.env.SHOPIFY_SCOPES ||
  "write_files,read_files,write_discounts,read_discounts,write_cart_transforms,read_cart_transforms,read_locations,write_products,read_products,write_inventory,read_inventory,read_publications,write_publications,write_orders,read_orders"
).trim();
// Mutable — updated at runtime when OAuth completes
let SHOPIFY_ADMIN_ACCESS_TOKEN = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN || "";
const QUOTE_FUNCTION_ID = (process.env.QUOTE_FUNCTION_ID || "").trim();
const CART_TRANSFORM_FUNCTION_ID = (
  process.env.CART_TRANSFORM_FUNCTION_ID || ""
).trim();
const FAL_KEY = (process.env.FAL_KEY || "").trim();
if (FAL_KEY) fal.config({ credentials: FAL_KEY });
const GROQ_API_KEY = (process.env.GROQ_API_KEY || "").trim();
const FIREBASE_API_KEY = (process.env.FIREBASE_API_KEY || "").trim();
const FIREBASE_AUTH_DOMAIN = (process.env.FIREBASE_AUTH_DOMAIN || "").trim();
const FIREBASE_PROJECT_ID = (process.env.FIREBASE_PROJECT_ID || "").trim();
const FIREBASE_STORAGE_BUCKET = (
  process.env.FIREBASE_STORAGE_BUCKET || ""
).trim();
const FIREBASE_MESSAGING_SENDER_ID = (
  process.env.FIREBASE_MESSAGING_SENDER_ID || ""
).trim();
const FIREBASE_APP_ID = (process.env.FIREBASE_APP_ID || "").trim();
const FIREBASE_MEASUREMENT_ID = (
  process.env.FIREBASE_MEASUREMENT_ID || ""
).trim();
const AI_RATE_LIMIT_MAX = Number(process.env.AI_RATE_LIMIT_MAX || 10);
const AI_RATE_LIMIT_WINDOW_MS = Number(
  process.env.AI_RATE_LIMIT_WINDOW_MS || 60_000,
);
const AI_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS || 12_000);
const AI_AWAIT_TIMEOUT_MS = Number(process.env.AI_AWAIT_TIMEOUT_MS || 45_000);
const AI_AWAIT_POLL_MS = Number(process.env.AI_AWAIT_POLL_MS || 1500);
const AI_STATUS_MIN_POLL_MS = Number(process.env.AI_STATUS_MIN_POLL_MS || 1500);
const AI_ALLOWED_MODELS = (
  process.env.AI_ALLOWED_MODELS || "flux,flux-pro,flux-schnell"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const AI_NEGATIVE_PROMPT = (
  process.env.AI_NEGATIVE_PROMPT ||
  "photorealistic, photograph, 3d render, hyperrealistic, skin texture, bokeh, camera, lens, realistic lighting, blurry, watermark, ugly, deformed"
).trim();

const aiRequestMeta = new Map();
const aiRateLimitByIp = new Map();
const aiStatusCache = new Map();
const aiStatusLastPollByKey = new Map();

let pricingCache = null;

function normalizeShopDomain(value) {
  return String(value || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/g, "");
}

// ── Fal.ai model registry ─────────────────────────────────────────────────────
const FAL_MODEL_PATHS = {
  flux: "fal-ai/flux",
  "flux-pro": "fal-ai/flux-pro",
  "flux-schnell": "fal-ai/flux/schnell",
  "flux-realism": "fal-ai/flux-realism",
  "recraft-v3": "fal-ai/recraft-v3",
};

function buildFalModelPath(provider, model) {
  if (provider !== "fal.ai") {
    throw new Error(
      "Unsupported provider. Only fal.ai is currently supported.",
    );
  }
  if (!AI_ALLOWED_MODELS.includes(model)) {
    throw new Error(
      `Unsupported model "${model}". Allowed: ${AI_ALLOWED_MODELS.join(", ")}.`,
    );
  }
  const path = FAL_MODEL_PATHS[model];
  if (!path) {
    throw new Error(`No fal.ai path configured for model "${model}".`);
  }
  return path;
}

function getFalHeaders() {
  if (!FAL_KEY) {
    throw new Error("Missing FAL_KEY environment variable.");
  }
  return {
    Authorization: `Key ${FAL_KEY}`,
    "Content-Type": "application/json",
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = AI_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function readJsonSafely(response) {
  const raw = await response.text();
  try {
    return raw ? JSON.parse(raw) : {};
  } catch (_error) {
    return {};
  }
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function getRequesterKey(req) {
  return String(
    req.ip ||
      req.headers["x-forwarded-for"] ||
      req.socket?.remoteAddress ||
      "unknown",
  );
}

/**
 * The end customer's IP for storefront submissions. The theme calls this API
 * straight from the shopper's browser, so the proxy headers hold their real
 * address — we forward it on to the dashboard, which otherwise would only see
 * this server's IP. x-forwarded-for is "client, proxy1, …": the first entry
 * is the client.
 */
function getClientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  const chain = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
  const candidate =
    (typeof chain === "string" && chain.split(",")[0]) ||
    req.headers["x-real-ip"] ||
    req.headers["cf-connecting-ip"] ||
    req.socket?.remoteAddress ||
    "";
  const ip = String(candidate).trim().replace(/^::ffff:/i, "");
  return ip ? ip.slice(0, 45) : null;
}

function enforceAiRateLimit(req, res) {
  const ip =
    req.ip ||
    req.headers["x-forwarded-for"] ||
    req.socket?.remoteAddress ||
    "unknown";
  const now = Date.now();
  const current = aiRateLimitByIp.get(ip) || { count: 0, windowStart: now };
  if (now - current.windowStart > AI_RATE_LIMIT_WINDOW_MS) {
    current.count = 0;
    current.windowStart = now;
  }
  current.count += 1;
  aiRateLimitByIp.set(ip, current);
  if (current.count > AI_RATE_LIMIT_MAX) {
    res.status(429).json({
      ok: false,
      message: "Rate limit exceeded. Please try again shortly.",
    });
    return false;
  }
  return true;
}

const SHOP_DOMAIN = normalizeShopDomain(SHOPIFY_SHOP_DOMAIN);

function appendCheckoutParams(invoiceUrl) {
  if (!invoiceUrl) return invoiceUrl;
  const sep = invoiceUrl.includes("?") ? "&" : "?";
  return `${invoiceUrl}${sep}auto_redirect=false&edge_redirect=true&skip_shop_pay=true`;
}

async function getPricing() {
  if (!pricingCache) pricingCache = await loadPricing(PRICING_FILE);
  return pricingCache;
}

// ── Groq prompt rewriter ──────────────────────────────────────────────────────
// Dynamically rewrites any user prompt into proper patch-style art prompt.
// Works for ALL patch types: embroidered, PVC, woven, leather, chenille, etc.
// If no GROQ_API_KEY is set, falls back to a simple suffix append.
async function rewritePromptForPatch(userPrompt) {
  if (!GROQ_API_KEY) {
    return `patch design of ${userPrompt}, flat 2D graphic, bold simple shapes, hard border, isolated on white background, no depth`;
  }

  try {
    const response = await fetchWithTimeout(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "llama-3.1-8b-instant",
          max_tokens: 120,
          messages: [
            {
              role: "system",
              content: `You are a prompt rewriter for a patch design generator.
              Your ONLY job is to rewrite the user's prompt so the image looks like a real physical patch.
               
              You must detect which patch type the user mentions and apply the correct style rules below.
              If no patch type is mentioned, default to "embroidered patch".
               
              ━━━ PATCH TYPE STYLE RULES ━━━
               
              EMBROIDERED PATCH:
              - Stitched thread texture on fabric
              - Hard merrowed rolled border around the edge
              - Flat 2D design, bold simple shapes
              - Limited thread colors (4-8 colors max)
              - Prompt style: "embroidered patch, stitched thread texture, merrowed border, flat 2D bold shapes, limited thread colors, isolated on white background"
               
              PVC / RUBBER PATCH:
              - Molded rubber or silicone material
              - Raised slightly but still flat graphic design
              - Very bold clean shapes, hard edges
              - Used on tactical gear, bags, jackets
              - Prompt style: "PVC rubber patch, molded silicone material, bold clean shapes, hard edges, slightly raised surface, tactical badge style, isolated on white background"
               
              CHENILLE PATCH:
              - Thick fuzzy looped yarn texture, feels like velvet
              - Very bold chunky shapes, no fine detail possible
              - 2-3 solid block colors max
              - Felt or twill backing
              - Varsity letterman jacket style
              - Prompt style: "chenille varsity patch, thick fuzzy looped yarn texture, bold chunky shapes, felt backing, solid block colors, fluffy raised surface, isolated on white background"
               
              WOVEN PATCH:
              - Tightly woven fabric, like a label
              - Very fine detail possible, almost photographic
              - Thinner and flatter than embroidered
              - Soft texture, used on clothing labels and hats
              - Prompt style: "woven fabric patch, tightly woven label texture, fine detail, flat thin profile, soft fabric texture, clean border, isolated on white background"
               
              LEATHER PATCH:
              - Natural or synthetic leather material
              - Debossed or engraved design (pressed into leather)
              - Usually 1-2 tones, raw or colored leather
              - Used on jeans, bags, jackets, boots
              - Prompt style: "leather patch, debossed engraved design, natural leather texture, earthy tones, clean die-cut edge, isolated on white background"
               
              BULLION / WIRE PATCH:
              - Handmade with real gold or silver metallic wire
              - Very luxurious, military or formal style
              - Raised 3D texture from coiled metallic threads
              - Rich gold/silver tones on dark backgrounds
              - Used on military uniforms, blazers, caps
              - Prompt style: "bullion wire patch, gold metallic coiled thread texture, raised 3D embroidery, military formal style, rich gold tones, dark backing, isolated on white background"
               
              PRINTED / SUBLIMATED PATCH:
              - Full color photographic print on fabric
              - Unlimited colors, gradients allowed
              - Flat surface, no texture
              - Clean cut or shaped border
              - Prompt style: "sublimated printed patch, full color print on fabric, flat surface, clean shaped border, vibrant colors, isolated on white background"
               
              FELT PATCH:
              - Soft flat felt fabric
              - Simple flat shapes, no texture detail
              - Bold solid colors, clean edges
              - Craft or vintage style
              - Prompt style: "felt patch, soft flat felt fabric, simple bold shapes, solid colors, clean cut edge, vintage craft style, isolated on white background"
               
              ━━━ RULES ━━━
              - ALWAYS start the output with the patch type (e.g. "Embroidered patch of...", "PVC patch of...", "Chenille patch of...")
              - Keep the subject 100% as the user intended — NEVER drop or replace the main subject (if user says "a woman drinking coffee", the woman must be in the rewrite, not just the coffee cup)
              - Detect and preserve the patch type if user mentions it; if no type mentioned, default to embroidered patch
              - If the user mentions specific text or a name to appear on the patch, preserve it exactly in the rewrite
              - If the user mentions a specific shape (circle, shield, rectangle, hexagon), preserve it; if NO shape mentioned, default to circular patch shape
              - If the user mentions a background color, preserve it
              - If the input contains multiple subjects on separate lines, summarize them into ONE single unified patch design — do not list separately, create one cohesive concept
              - Apply the matching style rules from above for the detected patch type
              - Always end with: isolated on plain white background, no scenery, no backdrop
              - Strip out any words like: realistic, cinematic, photo, painting, render, atmospheric
              - Return ONLY the rewritten prompt as a single sentence, nothing else, no explanation`,
            },
            {
              role: "user",
              content: userPrompt,
            },
          ],
        }),
      },
      8000,
    );

    const data = await readJsonSafely(response);

    if (!response.ok) {
      const errMsg =
        data?.error?.message || data?.message || `HTTP ${response.status}`;
      console.warn(`[GROQ] API error: ${errMsg} — using fallback`);
      return `Embroidered circular patch of ${userPrompt}, stitched thread texture, merrowed border, flat 2D bold shapes, limited thread colors, isolated on plain white background, no scenery`;
    }

    const rewritten = data?.choices?.[0]?.message?.content?.trim();

    if (!rewritten) {
      return `Embroidered circular patch of ${userPrompt}, stitched thread texture, merrowed border, flat 2D bold shapes, limited thread colors, isolated on plain white background, no scenery`;
    }

    return rewritten;
  } catch (error) {
    console.warn(
      `[GROQ] Prompt rewrite failed: ${error?.message || "unknown error"} — using fallback`,
    );
    return `Embroidered circular patch of ${userPrompt}, stitched thread texture, merrowed border, flat 2D bold shapes, limited thread colors, isolated on plain white background, no scenery`;
  }
}

async function shopifyAdminGraphql(query, variables = {}) {
  if (!SHOP_DOMAIN || !SHOPIFY_ADMIN_ACCESS_TOKEN) {
    throw new Error(
      "Missing Shopify env vars. Set SHOPIFY_SHOP_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN.",
    );
  }

  const response = await fetch(
    `https://${SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": SHOPIFY_ADMIN_ACCESS_TOKEN,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    },
  );

  const raw = await response.text();
  let data = null;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch (_error) {
    throw new Error(
      `Shopify GraphQL returned non-JSON response (status ${response.status}).`,
    );
  }
  if (!response.ok) {
    const errMessage =
      data?.errors?.[0]?.message ||
      data?.error ||
      data?.message ||
      raw ||
      `Shopify GraphQL request failed with status ${response.status}.`;
    throw new Error(
      `Shopify GraphQL request failed with status ${response.status}: ${String(errMessage).slice(0, 300)}`,
    );
  }

  if (data.errors?.length) {
    throw new Error(
      data.errors[0].message || "Shopify GraphQL returned errors.",
    );
  }

  return data.data;
}

async function getQuoteFunctionId() {
  if (QUOTE_FUNCTION_ID) {
    return { functionId: QUOTE_FUNCTION_ID, functions: [], source: "env" };
  }

  const query = `
    query AppFunctions {
      shopifyFunctions(first: 50) {
        nodes {
          id
          title
          apiType
        }
      }
    }
  `;
  const data = await shopifyAdminGraphql(query);
  const functions = data?.shopifyFunctions?.nodes || [];
  const byTitle = functions.find((item) => {
    const title = (item?.title || "").toLowerCase();
    return (
      title.includes("quote-pricing-function") ||
      title.includes("quote pricing function") ||
      title.includes("quote pricing")
    );
  });

  if (byTitle?.id)
    return { functionId: byTitle.id, functions, source: "title" };

  const byType = functions.find((item) => {
    const apiType = (item?.apiType || "").toLowerCase();
    return apiType.includes("discount");
  });

  if (byType?.id)
    return { functionId: byType.id, functions, source: "apiType" };

  return { functionId: null, functions, source: "none" };
}

async function getCartTransformFunctionId() {
  if (CART_TRANSFORM_FUNCTION_ID) {
    return {
      functionId: CART_TRANSFORM_FUNCTION_ID,
      functions: [],
      source: "env",
    };
  }

  const query = `
    query AppFunctions {
      shopifyFunctions(first: 50) {
        nodes {
          id
          title
          apiType
        }
      }
    }
  `;
  const data = await shopifyAdminGraphql(query);
  const functions = data?.shopifyFunctions?.nodes || [];
  const byTitle = functions.find((item) => {
    const title = (item?.title || "").toLowerCase();
    return (
      title.includes("cart-transformer") || title.includes("cart transformer")
    );
  });

  if (byTitle?.id)
    return { functionId: byTitle.id, functions, source: "title" };

  const byType = functions.find((item) => {
    const apiType = (item?.apiType || "").toLowerCase();
    return apiType.includes("cart_transform");
  });

  if (byType?.id)
    return { functionId: byType.id, functions, source: "apiType" };

  return { functionId: null, functions, source: "none" };
}

function discountEndsAt(days = 3650) {
  const now = new Date();
  now.setDate(now.getDate() + days);
  return now.toISOString();
}

async function findExistingQuoteAutomaticDiscount() {
  const listQuery = `
    query ExistingDiscounts($query: String!) {
      discountNodes(first: 25, query: $query) {
        nodes {
          id
          discount {
            __typename
            ... on DiscountAutomaticApp {
              title
              status
            }
          }
        }
      }
    }
  `;
  const existingData = await shopifyAdminGraphql(listQuery, {
    query: "title:'Quote Pricing Auto'",
  });
  return (existingData?.discountNodes?.nodes || []).find((node) => {
    const discount = node?.discount;
    return (
      discount?.__typename === "DiscountAutomaticApp" &&
      discount?.title === "Quote Pricing Auto"
    );
  });
}

async function createQuoteAutomaticDiscount(functionId) {
  const mutation = `
    mutation DiscountAutomaticAppCreate($automaticAppDiscount: DiscountAutomaticAppInput!) {
      discountAutomaticAppCreate(automaticAppDiscount: $automaticAppDiscount) {
        automaticAppDiscount {
          discountId
          title
          status
          appDiscountType {
            functionId
          }
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const variables = {
    automaticAppDiscount: {
      title: "Quote Pricing Auto",
      functionId,
      discountClasses: ["ORDER", "PRODUCT", "SHIPPING"],
      startsAt: new Date().toISOString(),
      endsAt: discountEndsAt(),
      combinesWith: {
        orderDiscounts: true,
        productDiscounts: true,
        shippingDiscounts: true,
      },
    },
  };

  const createData = await shopifyAdminGraphql(mutation, variables);
  const result = createData?.discountAutomaticAppCreate;
  const userErrors = result?.userErrors || [];
  return { result, userErrors };
}

async function findExistingCartTransform(functionId) {
  const listQuery = `
    query ExistingCartTransforms {
      cartTransforms(first: 25) {
        nodes {
          id
          functionId
        }
      }
    }
  `;
  const existingData = await shopifyAdminGraphql(listQuery);
  const nodes = existingData?.cartTransforms?.nodes || [];
  if (!functionId) return nodes[0] || null;
  return nodes.find((node) => node?.functionId === functionId) || null;
}

// ── Shopify OAuth ─────────────────────────────────────────────────────────────
const oauthNonces = new Set();

app.get("/shopify/auth", (req, res) => {
  const shop = normalizeShopDomain(
    String(req.query.shop || SHOPIFY_SHOP_DOMAIN),
  );
  if (!shop) return res.status(400).send("Missing shop parameter.");
  if (!SHOPIFY_API_KEY)
    return res.status(500).send("SHOPIFY_API_KEY is not configured.");

  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  oauthNonces.add(nonce);

  const redirectUri = `${APP_URL}/shopify/callback`;
  const authUrl = `https://${shop}/admin/oauth/authorize?client_id=${SHOPIFY_API_KEY}&scope=${encodeURIComponent(SHOPIFY_SCOPES)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${nonce}`;
  res.redirect(authUrl);
});

app.get("/shopify/callback", async (req, res) => {
  const { shop, code, state, hmac, ...rest } = req.query;

  if (!shop || !code) return res.status(400).send("Missing shop or code.");

  // Validate nonce to prevent CSRF
  if (!oauthNonces.has(state)) {
    return res
      .status(403)
      .send("Invalid state parameter. Possible CSRF attack.");
  }
  oauthNonces.delete(state);

  // Verify HMAC signature from Shopify
  if (hmac && SHOPIFY_API_SECRET) {
    const crypto = await import("crypto");
    const message = Object.entries({ shop, code, state, ...rest })
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const digest = crypto
      .createHmac("sha256", SHOPIFY_API_SECRET)
      .update(message)
      .digest("hex");
    if (digest !== hmac) return res.status(403).send("HMAC validation failed.");
  }

  try {
    const tokenRes = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: SHOPIFY_API_KEY,
        client_secret: SHOPIFY_API_SECRET,
        code,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || !tokenData.access_token) {
      return res
        .status(400)
        .send("Failed to get access token: " + JSON.stringify(tokenData));
    }

    // Update the in-memory token so all subsequent API calls use it
    SHOPIFY_ADMIN_ACCESS_TOKEN = tokenData.access_token;

    console.log(
      `[OAUTH] Token obtained for shop: ${shop} — set SHOPIFY_ADMIN_ACCESS_TOKEN in your env to persist it.`,
    );

    res.type("html").send(`
      <!doctype html><html><head><meta charset="UTF-8"/>
      <style>body{font-family:Arial,sans-serif;max-width:600px;margin:60px auto;padding:24px}
      code{background:#f4f4f4;padding:4px 8px;border-radius:4px;word-break:break-all;display:block;margin:8px 0}
      .btn{display:inline-block;margin-top:16px;padding:10px 20px;background:#111;color:#fff;border-radius:8px;text-decoration:none}</style>
      </head><body>
      <h2>✓ OAuth successful</h2>
      <p>Access token obtained for <strong>${shop}</strong>.</p>
      <p>Save this token as <code>SHOPIFY_ADMIN_ACCESS_TOKEN</code> in your Vercel environment variables to persist it across deployments:</p>
      <code>${tokenData.access_token}</code>
      <p>Granted scopes: <code>${tokenData.scope}</code></p>
      <a class="btn" href="/">Go to admin panel</a>
      </body></html>
    `);
  } catch (err) {
    res.status(500).send("OAuth error: " + (err?.message || String(err)));
  }
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    quoteSecretConfigured: QUOTE_SECRET !== "dev-secret",
    pricingFile: PRICING_FILE,
  });
});

app.get("/", (_req, res) => {
  const firebaseConfig = JSON.stringify({
    apiKey: FIREBASE_API_KEY,
    authDomain: FIREBASE_AUTH_DOMAIN,
    projectId: FIREBASE_PROJECT_ID,
    storageBucket: FIREBASE_STORAGE_BUCKET,
    messagingSenderId: FIREBASE_MESSAGING_SENDER_ID,
    appId: FIREBASE_APP_ID,
    measurementId: FIREBASE_MEASUREMENT_ID,
  });

  res.type("html").send(`
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Patches Setup</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      body {
        font-family: Arial, sans-serif;
        margin: 0;
        min-height: 100vh;
        background: #f5f5f5;
        display: flex;
        align-items: center;
        justify-content: center;
        line-height: 1.5;
      }

      /* ── Auth card ── */
      #auth-section {
        background: #fff;
        border: 1px solid #ddd;
        border-radius: 12px;
        padding: 36px 40px;
        width: 100%;
        max-width: 400px;
        box-shadow: 0 2px 12px rgba(0,0,0,.08);
      }
      #auth-section h1 { margin: 0 0 6px; font-size: 22px; }
      #auth-section p.sub { margin: 0 0 24px; color: #666; font-size: 14px; }
      .field { display: flex; flex-direction: column; gap: 4px; margin-bottom: 14px; }
      .field label { font-size: 13px; font-weight: 600; color: #333; }
      .field input {
        padding: 9px 12px;
        border: 1px solid #ccc;
        border-radius: 8px;
        font-size: 14px;
        outline: none;
        transition: border-color .15s;
      }
      .field input:focus { border-color: #555; }
      #auth-submit {
        width: 100%;
        padding: 10px;
        background: #111;
        color: #fff;
        border: none;
        border-radius: 8px;
        font-size: 15px;
        cursor: pointer;
        margin-top: 4px;
        transition: background .15s;
      }
      #auth-submit:hover { background: #333; }
      #auth-submit:disabled { background: #999; cursor: default; }
      #auth-error { color: #c0392b; font-size: 13px; margin-top: 10px; min-height: 18px; }

      /* ── Admin panel ── */
      #admin-section {
        background: #fff;
        border: 1px solid #ddd;
        border-radius: 12px;
        padding: 32px 36px;
        width: 100%;
        max-width: 700px;
        box-shadow: 0 2px 12px rgba(0,0,0,.08);
      }
      #admin-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 4px;
      }
      #admin-header h1 { margin: 0; font-size: 22px; }
      #logout-btn {
        padding: 6px 14px;
        background: #fff;
        border: 1px solid #ccc;
        border-radius: 8px;
        font-size: 13px;
        cursor: pointer;
        color: #333;
      }
      #logout-btn:hover { background: #f5f5f5; }
      #user-email { font-size: 13px; color: #666; margin-bottom: 20px; }

      /* ── Shopify buttons ── */
      .btn-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 16px; }
      .btn-row button {
        padding: 9px 14px;
        border: 1px solid #444;
        border-radius: 8px;
        cursor: pointer;
        font-size: 13px;
        background: #fff;
      }
      .btn-row button:hover { background: #f0f0f0; }
      pre {
        background: #111;
        color: #e8e8e8;
        padding: 14px;
        border-radius: 8px;
        overflow: auto;
        font-size: 13px;
        margin: 0 0 24px;
      }

      /* ── Create user box ── */
      .section-title {
        font-size: 15px;
        font-weight: 700;
        margin: 0 0 12px;
        padding-top: 20px;
        border-top: 1px solid #eee;
      }
      #create-user-form {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
        align-items: flex-end;
      }
      #create-user-form .field { margin: 0; flex: 1; min-width: 160px; }
      #create-user-btn {
        padding: 9px 18px;
        background: #111;
        color: #fff;
        border: none;
        border-radius: 8px;
        font-size: 13px;
        cursor: pointer;
        white-space: nowrap;
      }
      #create-user-btn:hover { background: #333; }
      #create-user-btn:disabled { background: #999; cursor: default; }
      #create-user-msg { font-size: 13px; margin-top: 10px; min-height: 18px; }
      #create-user-msg.ok  { color: #27ae60; }
      #create-user-msg.err { color: #c0392b; }

      .hidden { display: none !important; }
    </style>
  </head>
  <body>

    <!-- ── Login card ── -->
    <div id="auth-section">
      <h1>Sign in</h1>
      <p class="sub">Patches admin panel</p>
      <div class="field">
        <label for="email">Email</label>
        <input id="email" type="email" placeholder="you@example.com" autocomplete="email" />
      </div>
      <div class="field">
        <label for="password">Password</label>
        <input id="password" type="password" placeholder="••••••••" autocomplete="current-password" />
      </div>
      <button id="auth-submit">Sign in</button>
      <div id="auth-error"></div>
    </div>

    <!-- ── Admin panel (hidden until logged in) ── -->
    <div id="admin-section" class="hidden">
      <div id="admin-header">
        <h1>Patches app</h1>
        <button id="logout-btn">Sign out</button>
      </div>
      <div id="user-email"></div>

      <div class="btn-row">
        <button id="ensure">Create/activate quote discount</button>
        <button id="disableQuoteDiscount">Disable quote discount</button>
        <button id="recreateQuoteDiscount">Recreate quote discount</button>
        <button id="ensureTransform">Create/activate cart transform</button>
        <button id="disableTransform">Disable cart transform</button>
      </div>
      <pre id="out">Ready.</pre>

      <!-- ── Create user ── -->
      <p class="section-title">Create a new user</p>
      <div id="create-user-form">
        <div class="field">
          <label for="new-email">Email</label>
          <input id="new-email" type="email" placeholder="newuser@example.com" autocomplete="off" />
        </div>
        <div class="field">
          <label for="new-password">Password</label>
          <input id="new-password" type="password" placeholder="Min 6 characters" autocomplete="new-password" />
        </div>
        <button id="create-user-btn">Create user</button>
      </div>
      <div id="create-user-msg"></div>
    </div>

    <!-- Firebase compat SDK (v10) -->
    <script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js"></script>
    <script src="https://www.gstatic.com/firebasejs/10.12.2/firebase-auth-compat.js"></script>

    <script>
      // ── Firebase init ─────────────────────────────────────────────────────────
      const firebaseConfig = ${firebaseConfig};

      // Primary app — used for the admin's own session
      firebase.initializeApp(firebaseConfig);
      const auth = firebase.auth();

      // Secondary app — used to create new users without signing out the admin
      const secondaryApp = firebase.initializeApp(firebaseConfig, "secondary");
      const secondaryAuth = secondaryApp.auth();

      // ── UI refs ───────────────────────────────────────────────────────────────
      const authSection   = document.getElementById("auth-section");
      const adminSection  = document.getElementById("admin-section");
      const emailInput    = document.getElementById("email");
      const passInput     = document.getElementById("password");
      const submitBtn     = document.getElementById("auth-submit");
      const errorDiv      = document.getElementById("auth-error");
      const userEmailDiv  = document.getElementById("user-email");
      const out           = document.getElementById("out");
      const newEmailInput = document.getElementById("new-email");
      const newPassInput  = document.getElementById("new-password");
      const createBtn     = document.getElementById("create-user-btn");
      const createMsg     = document.getElementById("create-user-msg");

      // ── Login ─────────────────────────────────────────────────────────────────
      submitBtn.addEventListener("click", async () => {
        const email    = emailInput.value.trim();
        const password = passInput.value;
        errorDiv.textContent = "";
        if (!email || !password) { errorDiv.textContent = "Please enter your email and password."; return; }

        submitBtn.disabled = true;
        submitBtn.textContent = "Signing in…";
        try {
          await auth.signInWithEmailAndPassword(email, password);
        } catch (err) {
          errorDiv.textContent = friendlyError(err.code);
          submitBtn.disabled = false;
          submitBtn.textContent = "Sign in";
        }
      });

      [emailInput, passInput].forEach(el =>
        el.addEventListener("keydown", e => { if (e.key === "Enter") submitBtn.click(); })
      );

      // ── Auth state ────────────────────────────────────────────────────────────
      auth.onAuthStateChanged(user => {
        if (user) {
          authSection.classList.add("hidden");
          adminSection.classList.remove("hidden");
          userEmailDiv.textContent = "Signed in as " + user.email;
        } else {
          authSection.classList.remove("hidden");
          adminSection.classList.add("hidden");
          emailInput.value = "";
          passInput.value  = "";
          submitBtn.disabled = false;
          submitBtn.textContent = "Sign in";
        }
      });

      // ── Logout ────────────────────────────────────────────────────────────────
      document.getElementById("logout-btn").addEventListener("click", () => auth.signOut());

      // ── Create user (secondary app keeps admin signed in) ─────────────────────
      createBtn.addEventListener("click", async () => {
        const email    = newEmailInput.value.trim();
        const password = newPassInput.value;
        createMsg.className = "";
        createMsg.textContent = "";

        if (!email || !password) { createMsg.className = "err"; createMsg.textContent = "Email and password are required."; return; }
        if (password.length < 6) { createMsg.className = "err"; createMsg.textContent = "Password must be at least 6 characters."; return; }

        createBtn.disabled = true;
        createBtn.textContent = "Creating…";
        try {
          await secondaryAuth.createUserWithEmailAndPassword(email, password);
          await secondaryAuth.signOut();
          createMsg.className = "ok";
          createMsg.textContent = "User " + email + " created successfully.";
          newEmailInput.value = "";
          newPassInput.value  = "";
        } catch (err) {
          createMsg.className = "err";
          createMsg.textContent = friendlyError(err.code);
        } finally {
          createBtn.disabled = false;
          createBtn.textContent = "Create user";
        }
      });

      // ── Shopify admin buttons ─────────────────────────────────────────────────
      async function callApi(url, label) {
        out.textContent = label + "…";
        try {
          const res  = await fetch(url, { method: "POST" });
          const data = await res.json();
          out.textContent = JSON.stringify(data, null, 2);
        } catch (err) {
          out.textContent = "Request failed: " + (err.message || String(err));
        }
      }

      document.getElementById("ensure").addEventListener("click",
        () => callApi("/api/shopify/discounts/quote/ensure", "Creating discount"));
      document.getElementById("disableQuoteDiscount").addEventListener("click",
        () => callApi("/api/shopify/discounts/quote/disable", "Disabling quote discount"));
      document.getElementById("recreateQuoteDiscount").addEventListener("click",
        () => callApi("/api/shopify/discounts/quote/recreate", "Recreating quote discount"));
      document.getElementById("ensureTransform").addEventListener("click",
        () => callApi("/api/shopify/cart-transform/ensure", "Creating cart transform"));
      document.getElementById("disableTransform").addEventListener("click",
        () => callApi("/api/shopify/cart-transform/disable", "Disabling cart transform"));

      // ── Friendly error messages ───────────────────────────────────────────────
      function friendlyError(code) {
        const map = {
          "auth/invalid-email":          "Invalid email address.",
          "auth/user-not-found":         "No account found with this email.",
          "auth/wrong-password":         "Incorrect password.",
          "auth/invalid-credential":     "Incorrect email or password.",
          "auth/email-already-in-use":   "An account with this email already exists.",
          "auth/weak-password":          "Password must be at least 6 characters.",
          "auth/too-many-requests":      "Too many attempts. Please try again later.",
          "auth/network-request-failed": "Network error. Check your connection.",
        };
        return map[code] || "Something went wrong. Please try again.";
      }
    </script>
  </body>
</html>
  `);
});

app.get("/api/shopify/check", async (_req, res) => {
  if (!SHOP_DOMAIN || !SHOPIFY_ADMIN_ACCESS_TOKEN) {
    return res.status(400).json({
      ok: false,
      message:
        "Missing Shopify env vars. Set SHOPIFY_SHOP_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN.",
    });
  }
  try {
    const response = await fetch(
      `https://${SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}/shop.json`,
      {
        headers: {
          "X-Shopify-Access-Token": SHOPIFY_ADMIN_ACCESS_TOKEN,
          "Content-Type": "application/json",
        },
      },
    );
    if (!response.ok) {
      const text = await response.text();
      return res.status(response.status).json({
        ok: false,
        message: "Shopify API check failed.",
        details: text,
      });
    }
    const data = await response.json();
    return res.json({
      ok: true,
      shop: data?.shop?.domain || SHOP_DOMAIN,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Shopify connectivity check failed.",
    });
  }
});

app.get("/api/shopify/functions", async (_req, res) => {
  try {
    const query = `
      query AppFunctions {
        shopifyFunctions(first: 50) {
          nodes {
            id
            title
            apiType
          }
        }
      }
    `;
    const data = await shopifyAdminGraphql(query);
    return res.json({
      ok: true,
      functions: data?.shopifyFunctions?.nodes || [],
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to load Shopify Functions.",
    });
  }
});

// ── GET /api/ai/models ────────────────────────────────────────────────────────
// Returns the list of models the frontend is allowed to use.
app.get("/api/ai/models", (_req, res) => {
  res.json({
    ok: true,
    provider: "fal.ai",
    models: AI_ALLOWED_MODELS,
  });
});

// ── POST /api/ai/generate ─────────────────────────────────────────────────────
app.post("/api/ai/generate", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;

  try {
    const {
      prompt = "",
      provider = "fal.ai",
      model = "flux",
      productHandle = "",
    } = req.body || {};

    // Normalize the prompt — collapse blank lines, trim each line.
    // Groq handles multiple subjects by summarizing them into one patch concept.
    const userPrompt = String(prompt || "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join("\n");

    if (!userPrompt) {
      return res
        .status(400)
        .json({ ok: false, message: "prompt is required." });
    }
    if (userPrompt.length < 3 || userPrompt.length > 300) {
      return res.status(400).json({
        ok: false,
        message: "prompt must be between 3 and 300 characters.",
      });
    }

    // If the user didn't mention any patch type, tag it as embroidered so Groq
    // always has a type to apply the correct style rules against.
    const PATCH_TYPE_KEYWORDS = [
      "embroidered",
      "pvc",
      "rubber",
      "chenille",
      "woven",
      "leather",
      "bullion",
      "wire",
      "printed",
      "sublimated",
      "felt",
    ];
    const promptLower = userPrompt.toLowerCase();
    const hasPatchType = PATCH_TYPE_KEYWORDS.some((kw) =>
      promptLower.includes(kw),
    );
    const promptForGroq = hasPatchType
      ? userPrompt
      : `embroidered patch: ${userPrompt}`;

    // Groq rewrites into full patch-style language with correct type rules applied.
    // We only prepend visual style constraints — never override the patch type itself.
    const patchPrompt = await rewritePromptForPatch(promptForGroq);
    const finalPrompt = `2D flat vector patch design, sticker art style, no 3D, no depth, no clay, hard outer border, isolated on pure white background: ${patchPrompt}`;
    console.log(
      `[AI_GENERATE] original="${userPrompt}" groqInput="${promptForGroq}" rewritten="${patchPrompt}"`,
    );
    console.log(`[AI_GENERATE] finalPrompt="${finalPrompt}"`);

    const modelPath = buildFalModelPath(provider, model);
    const response = await fetchWithTimeout(
      `https://queue.fal.run/${modelPath}`,
      {
        method: "POST",
        headers: getFalHeaders(),
        body: JSON.stringify({
          prompt: finalPrompt,
          negative_prompt: AI_NEGATIVE_PROMPT,
          num_inference_steps: 35,
          guidance_scale: 9.0,
          image_size: "square",
        }),
      },
    );

    const raw = await response.text();
    let payload = {};
    try {
      payload = raw ? JSON.parse(raw) : {};
    } catch (_error) {
      payload = {};
    }

    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        message:
          payload?.error ||
          payload?.message ||
          "fal.ai generate request failed.",
      });
    }

    const requestId = payload?.request_id || payload?.requestId;
    if (!requestId) {
      return res.status(502).json({
        ok: false,
        message: "fal.ai did not return requestId.",
      });
    }

    aiRequestMeta.set(requestId, { provider, model });

    const shop =
      req.headers["x-shopify-shop-domain"] || SHOP_DOMAIN || "unknown-shop";
    console.log(
      `[AI_GENERATE] requestId=${requestId} shop=${shop} promptLen=${userPrompt.length}`,
    );

    const compositeId = Buffer.from(
      JSON.stringify({ modelPath: FAL_MODEL_PATHS[model], id: requestId }),
    ).toString("base64url");
    return res.json({
      requestId: compositeId,
      status: "processing",
    });
  } catch (error) {
    const isTimeout = error?.name === "AbortError";
    return res.status(isTimeout ? 504 : 500).json({
      ok: false,
      message: isTimeout
        ? "AI generation request timed out."
        : error?.message || "Failed to start AI generation.",
    });
  }
});

// ── Shared fal.ai status poller ──────────────────────────────────────────────
async function pollFalStatus(compositeRequestId, res) {
  const requestId = String(compositeRequestId || "").trim();
  if (!requestId)
    return res
      .status(400)
      .json({ ok: false, message: "requestId is required." });

  let falRequestId = requestId;
  let modelPath = "fal-ai/flux";
  try {
    const decoded = JSON.parse(Buffer.from(requestId, "base64url").toString());
    if (decoded.modelPath && decoded.id) {
      modelPath = decoded.modelPath;
      falRequestId = decoded.id;
    }
  } catch (_) {}

  const falBase = `https://queue.fal.run/${modelPath}/requests/${encodeURIComponent(falRequestId)}`;
  const statusResponse = await fetchWithTimeout(`${falBase}/status`, {
    method: "GET",
    headers: getFalHeaders(),
  });
  const statusPayload = await readJsonSafely(statusResponse);

  if (!statusResponse.ok) {
    return res.status(502).json({
      status: "failed",
      error:
        statusPayload?.detail ||
        statusPayload?.error ||
        statusPayload?.message ||
        `fal.ai status check failed (${statusResponse.status}).`,
    });
  }

  const falStatus = String(statusPayload?.status || "").toUpperCase();

  if (falStatus === "COMPLETED") {
    const resultResponse = await fetchWithTimeout(falBase, {
      method: "GET",
      headers: getFalHeaders(),
    });
    const resultPayload = await readJsonSafely(resultResponse);
    if (!resultResponse.ok) {
      return res.status(502).json({
        status: "failed",
        error:
          resultPayload?.detail ||
          resultPayload?.error ||
          resultPayload?.message ||
          "fal.ai result fetch failed.",
      });
    }
    const images = resultPayload?.image?.url
      ? [{ url: resultPayload.image.url }]
      : (resultPayload?.images || [])
          .map((item) => ({ url: item?.url }))
          .filter((item) => Boolean(item.url));
    return res.json({ status: "completed", images });
  }

  if (falStatus === "FAILED" || falStatus === "ERROR") {
    return res.json({
      status: "failed",
      error:
        statusPayload?.error ||
        statusPayload?.detail ||
        statusPayload?.message ||
        "Job failed.",
    });
  }

  return res.json({ status: "processing", falStatus });
}

// ── GET /api/ai/generate/:requestId ──────────────────────────────────────────
app.get("/api/ai/generate/:requestId", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;
  try {
    return await pollFalStatus(req.params.requestId, res);
  } catch (error) {
    const isTimeout = error?.name === "AbortError";
    return res.status(isTimeout ? 504 : 500).json({
      status: "failed",
      error: isTimeout
        ? "Timed out."
        : error?.message || "Status check failed.",
    });
  }
});

// ── GET /api/ai/edit/:requestId ───────────────────────────────────────────────
app.get("/api/ai/edit/:requestId", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;

  const compositeId = String(req.params.requestId || "").trim();
  if (!compositeId)
    return res
      .status(400)
      .json({ ok: false, message: "requestId is required." });

  if (!FAL_KEY)
    return res
      .status(500)
      .json({ ok: false, message: "FAL_KEY is not configured." });

  let model, falRequestId;
  try {
    const decoded = JSON.parse(
      Buffer.from(compositeId, "base64url").toString(),
    );
    model = decoded.model || decoded.modelPath;
    falRequestId = decoded.id;
    if (!model || !falRequestId) throw new Error("missing fields");
  } catch (_) {
    return res
      .status(400)
      .json({ ok: false, message: "Invalid or malformed requestId." });
  }

  try {
    const statusResult = await fal.queue.status(model, {
      requestId: falRequestId,
      logs: false,
    });

    if (statusResult.status === "COMPLETED") {
      const resultData = await fal.queue.result(model, {
        requestId: falRequestId,
      });
      const output = resultData.data || {};
      const images = output.images ?? (output.image ? [output.image] : []);
      return res.json({
        status: "completed",
        images: images.map((img) => ({
          url: img.url,
          width: img.width,
          height: img.height,
          content_type: img.content_type,
        })),
      });
    }

    if (statusResult.status === "FAILED") {
      return res.json({ status: "failed", error: "Job failed on fal.ai." });
    }

    return res.json({ status: "processing" });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Status check failed";
    if (
      message.toLowerCase().includes("failed") ||
      message.toLowerCase().includes("cancelled")
    ) {
      return res.json({ status: "failed", error: message });
    }
    return res.status(500).json({ ok: false, message });
  }
});

app.post("/api/shopify/discounts/quote/ensure", async (_req, res) => {
  try {
    const { functionId, functions, source } = await getQuoteFunctionId();
    if (!functionId) {
      return res.status(404).json({
        ok: false,
        message:
          "Could not auto-detect quote function ID from Shopify Functions.",
        hint: "Set QUOTE_FUNCTION_ID in .env, or call GET /api/shopify/functions and copy the correct id.",
        candidates: functions.map((item) => ({
          id: item?.id,
          title: item?.title,
          apiType: item?.apiType,
        })),
      });
    }

    const existingNode = await findExistingQuoteAutomaticDiscount();

    if (existingNode) {
      return res.json({
        ok: true,
        created: false,
        message: "Quote automatic discount already exists.",
        functionSource: source,
        functionId,
        discountNodeId: existingNode.id,
      });
    }

    const { result, userErrors } =
      await createQuoteAutomaticDiscount(functionId);
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message:
          "Shopify returned user errors while creating automatic discount.",
        userErrors,
        functionId,
      });
    }

    return res.json({
      ok: true,
      created: true,
      functionSource: source,
      functionId,
      automaticAppDiscount: result?.automaticAppDiscount,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to ensure quote automatic discount.",
    });
  }
});

app.post("/api/shopify/discounts/quote/disable", async (_req, res) => {
  try {
    const existingNode = await findExistingQuoteAutomaticDiscount();
    if (!existingNode?.id) {
      return res.json({
        ok: true,
        disabled: false,
        message: "No existing quote automatic discount found.",
      });
    }

    const deleteMutation = `
      mutation DiscountAutomaticDelete($id: ID!) {
        discountAutomaticDelete(id: $id) {
          deletedAutomaticDiscountId
          userErrors {
            field
            message
          }
        }
      }
    `;
    const deleteData = await shopifyAdminGraphql(deleteMutation, {
      id: existingNode.id,
    });
    const deleteResult = deleteData?.discountAutomaticDelete;
    const deleteErrors = deleteResult?.userErrors || [];
    if (deleteErrors.length) {
      return res.status(400).json({
        ok: false,
        message: "Failed to disable existing quote automatic discount.",
        userErrors: deleteErrors,
        discountNodeId: existingNode.id,
      });
    }

    return res.json({
      ok: true,
      disabled: true,
      deletedAutomaticDiscountId:
        deleteResult?.deletedAutomaticDiscountId || existingNode.id,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to disable quote automatic discount.",
    });
  }
});

app.post("/api/shopify/discounts/quote/recreate", async (_req, res) => {
  try {
    const { functionId, functions, source } = await getQuoteFunctionId();
    if (!functionId) {
      return res.status(404).json({
        ok: false,
        message:
          "Could not auto-detect quote function ID from Shopify Functions.",
        hint: "Set QUOTE_FUNCTION_ID in .env, or call GET /api/shopify/functions and copy the correct id.",
        candidates: functions.map((item) => ({
          id: item?.id,
          title: item?.title,
          apiType: item?.apiType,
        })),
      });
    }

    const existingNode = await findExistingQuoteAutomaticDiscount();
    let deletedAutomaticDiscountId = null;

    if (existingNode?.id) {
      const deleteMutation = `
        mutation DiscountAutomaticDelete($id: ID!) {
          discountAutomaticDelete(id: $id) {
            deletedAutomaticDiscountId
            userErrors {
              field
              message
            }
          }
        }
      `;
      const deleteData = await shopifyAdminGraphql(deleteMutation, {
        id: existingNode.id,
      });
      const deleteResult = deleteData?.discountAutomaticDelete;
      const deleteErrors = deleteResult?.userErrors || [];
      if (deleteErrors.length) {
        return res.status(400).json({
          ok: false,
          message: "Failed to disable existing quote automatic discount.",
          userErrors: deleteErrors,
          discountNodeId: existingNode.id,
        });
      }
      deletedAutomaticDiscountId =
        deleteResult?.deletedAutomaticDiscountId || existingNode.id;
    }

    const { result, userErrors } =
      await createQuoteAutomaticDiscount(functionId);
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message:
          "Existing discount was disabled, but creating replacement failed.",
        userErrors,
        functionId,
        deletedAutomaticDiscountId,
      });
    }

    return res.json({
      ok: true,
      recreated: true,
      functionSource: source,
      functionId,
      deletedAutomaticDiscountId,
      automaticAppDiscount: result?.automaticAppDiscount,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to recreate quote automatic discount.",
    });
  }
});

app.post("/api/shopify/cart-transform/ensure", async (_req, res) => {
  try {
    const { functionId, functions, source } =
      await getCartTransformFunctionId();
    if (!functionId) {
      return res.status(404).json({
        ok: false,
        message:
          "Could not auto-detect cart transform function ID from Shopify Functions.",
        hint: "Set CART_TRANSFORM_FUNCTION_ID in .env, or call GET /api/shopify/functions and copy the correct id.",
        candidates: functions.map((item) => ({
          id: item?.id,
          title: item?.title,
          apiType: item?.apiType,
        })),
      });
    }

    const existingNode = await findExistingCartTransform(functionId);

    if (existingNode) {
      return res.json({
        ok: true,
        created: false,
        message: "Cart transform already exists.",
        functionSource: source,
        functionId,
        cartTransformId: existingNode.id,
      });
    }

    const createMutation = `
      mutation CartTransformCreate($functionId: String!, $blockOnFailure: Boolean!) {
        cartTransformCreate(functionId: $functionId, blockOnFailure: $blockOnFailure) {
          cartTransform {
            id
            functionId
          }
          userErrors {
            field
            message
          }
        }
      }
    `;
    const createData = await shopifyAdminGraphql(createMutation, {
      functionId,
      blockOnFailure: false,
    });
    const result = createData?.cartTransformCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: "Shopify returned user errors while creating cart transform.",
        userErrors,
        functionId,
      });
    }

    return res.json({
      ok: true,
      created: true,
      functionSource: source,
      functionId,
      cartTransform: result?.cartTransform,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to ensure cart transform.",
    });
  }
});

app.post("/api/shopify/cart-transform/disable", async (_req, res) => {
  try {
    const { functionId } = await getCartTransformFunctionId();
    const existingNode = await findExistingCartTransform(functionId || null);
    if (!existingNode?.id) {
      return res.json({
        ok: true,
        disabled: false,
        message: "No existing cart transform found.",
      });
    }

    const mutation = `
      mutation CartTransformDelete($id: ID!) {
        cartTransformDelete(id: $id) {
          deletedId
          userErrors {
            field
            message
          }
        }
      }
    `;
    const data = await shopifyAdminGraphql(mutation, { id: existingNode.id });
    const result = data?.cartTransformDelete;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: "Shopify returned user errors while disabling cart transform.",
        userErrors,
        cartTransformId: existingNode.id,
      });
    }

    return res.json({
      ok: true,
      disabled: true,
      deletedCartTransformId: result?.deletedId || existingNode.id,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to disable cart transform.",
    });
  }
});

app.post("/api/quote", async (req, res) => {
  try {
    const {
      productName = "",
      width = 2,
      height = 2.19,
      qty = 10,
      options = {},
    } = req.body || {};

    const parsedQty = Math.max(10, Number(qty) || 10);
    const parsedHeight = Math.max(1, Number(height) || 1);
    const parsedWidth = Math.max(1, Number(width) || 1);

    const pricingRows = await getPricing();
    const matchedRows = matchRows(pricingRows, productName);
    const quote = quoteFromRows(matchedRows, {
      height: parsedHeight,
      qty: parsedQty,
    });

    if (!quote) {
      return res.status(404).json({
        ok: false,
        message: "No pricing found for this product/size/qty.",
      });
    }

    const payload = {
      productName,
      width: parsedWidth,
      height: parsedHeight,
      qty: parsedQty,
      unitPrice: Number(quote.unitPrice.toFixed(2)),
      total: Number(quote.total.toFixed(2)),
      sizeUsed: quote.sizeUsed,
      tierQty: quote.tierQty,
      ts: Date.now(),
      options,
    };

    const quoteToken = signQuote(payload, QUOTE_SECRET);

    return res.json({
      ok: true,
      unitPrice: payload.unitPrice,
      calculatedUnitPrice: payload.unitPrice,
      total: payload.total,
      custom_price: payload.unitPrice.toFixed(2),
      cartLineProperties: {
        custom_price: payload.unitPrice.toFixed(2),
        quote_token: quoteToken,
        quote_qty: String(payload.qty),
        quote_height: String(payload.height),
        quote_width: String(payload.width),
      },
      tier: {
        minQty: quote.tierQty,
        label: quote.tierRange,
      },
      quoteToken,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      message: err?.message || "Unknown quote error",
    });
  }
});

// ── POST /api/ai/remove-background ──────────────────────────────────────────
app.post("/api/ai/remove-background", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;
  try {
    const { image_url } = req.body || {};
    if (!image_url)
      return res
        .status(400)
        .json({ ok: false, message: "image_url is required." });

    const response = await fetchWithTimeout(
      "https://queue.fal.run/fal-ai/birefnet",
      {
        method: "POST",
        headers: getFalHeaders(),
        body: JSON.stringify({ image_url }),
      },
      AI_TIMEOUT_MS,
    );
    const payload = await readJsonSafely(response);
    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        message:
          payload?.error ||
          payload?.message ||
          "fal.ai birefnet request failed.",
      });
    }
    const requestId = payload?.request_id || payload?.requestId;
    if (!requestId)
      return res
        .status(502)
        .json({ ok: false, message: "fal.ai did not return requestId." });
    aiRequestMeta.set(requestId, {
      provider: "fal.ai",
      model: "birefnet",
      modelPath: "fal-ai/birefnet",
    });
    const compositeIdBg = Buffer.from(
      JSON.stringify({ modelPath: "fal-ai/birefnet", id: requestId }),
    ).toString("base64url");
    return res.json({ requestId: compositeIdBg, status: "processing" });
  } catch (error) {
    const isTimeout = error?.name === "AbortError";
    return res.status(isTimeout ? 504 : 500).json({
      ok: false,
      message: isTimeout
        ? "Request timed out."
        : error?.message || "Failed to start background removal.",
    });
  }
});

// ── POST /api/ai/crop ─────────────────────────────────────────────────────────
app.post("/api/ai/crop", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;
  try {
    const { image_url } = req.body || {};
    if (!image_url)
      return res
        .status(400)
        .json({ ok: false, message: "image_url is required." });

    const cropPrompt =
      "Tightly crop the image so the patch artwork fills the entire frame with minimal whitespace around the edges. Keep the patch design intact, do not alter or modify the artwork.";
    const response = await fetchWithTimeout(
      "https://queue.fal.run/fal-ai/flux-pro/kontext/max",
      {
        method: "POST",
        headers: getFalHeaders(),
        body: JSON.stringify({ prompt: cropPrompt, image_url }),
      },
      AI_TIMEOUT_MS,
    );
    const payload = await readJsonSafely(response);
    if (!response.ok) {
      return res.status(502).json({
        ok: false,
        message:
          payload?.error || payload?.message || "fal.ai crop request failed.",
      });
    }
    const requestId = payload?.request_id || payload?.requestId;
    if (!requestId)
      return res
        .status(502)
        .json({ ok: false, message: "fal.ai did not return requestId." });
    aiRequestMeta.set(requestId, {
      provider: "fal.ai",
      model: "flux-pro-kontext-max",
      modelPath: "fal-ai/flux-pro/kontext/max",
    });
    const compositeIdCrop = Buffer.from(
      JSON.stringify({
        modelPath: "fal-ai/flux-pro/kontext/max",
        id: requestId,
      }),
    ).toString("base64url");
    return res.json({ requestId: compositeIdCrop, status: "processing" });
  } catch (error) {
    const isTimeout = error?.name === "AbortError";
    return res.status(isTimeout ? 504 : 500).json({
      ok: false,
      message: isTimeout
        ? "Request timed out."
        : error?.message || "Failed to start crop.",
    });
  }
});

// ── AI edit helpers ───────────────────────────────────────────────────────────
const EDIT_MODEL_BY_ACTION = {
  remove_background: "fal-ai/birefnet",
  crop: "fal-ai/flux-pro/kontext/max",
  edit: "fal-ai/flux-pro/kontext/max",
};

const EDIT_MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

async function resolveEditImageUrl(imageUrl) {
  if (imageUrl.startsWith("http://") || imageUrl.startsWith("https://")) {
    return imageUrl;
  }
  if (!imageUrl.startsWith("/")) {
    throw new Error(
      "Invalid image path: must be an absolute URL or a path starting with /",
    );
  }
  if (!FAL_KEY) throw new Error("Missing FAL_KEY environment variable.");

  const safePath = path.normalize(imageUrl).replace(/^(\.\.(\/|\\|$))+/, "");
  const absolutePath = path.join(process.cwd(), "public", safePath);
  const ext = path.extname(absolutePath).toLowerCase();
  const mimeType = EDIT_MIME_BY_EXT[ext] ?? "application/octet-stream";
  const bytes = await readFile(absolutePath);

  const fileBlob = new Blob([bytes], { type: mimeType });
  return fal.storage.upload(fileBlob);
}

function buildEditActionInput(action, imageUrl, prompt) {
  if (action === "remove_background") {
    return { image_url: imageUrl };
  }
  if (action === "crop") {
    return {
      image_url: imageUrl,
      prompt:
        "Tightly crop around the main embroidered patch artwork. Keep the full patch visible including its original background. Do not remove or change the background color. Just crop tightly around the patch edges.",
    };
  }
  return {
    image_url: imageUrl,
    prompt:
      String(prompt || "").trim() ||
      "Refine this patch design while preserving the same subject, text, and colors.",
  };
}

// ── POST /api/ai/edit ─────────────────────────────────────────────────────────
app.post("/api/ai/edit", async (req, res) => {
  if (!enforceAiRateLimit(req, res)) return;
  try {
    const { action, imageUrl, prompt } = req.body || {};

    if (!action || !EDIT_MODEL_BY_ACTION[action]) {
      return res.status(400).json({
        ok: false,
        message: "action must be one of remove_background, crop, edit",
      });
    }
    if (!imageUrl || typeof imageUrl !== "string") {
      return res
        .status(400)
        .json({ ok: false, message: "imageUrl is required" });
    }
    if (action === "edit" && (!prompt || !String(prompt).trim())) {
      return res
        .status(400)
        .json({ ok: false, message: "prompt is required for edit action" });
    }

    const resolvedImageUrl = await resolveEditImageUrl(imageUrl);
    const model = EDIT_MODEL_BY_ACTION[action];
    const input = buildEditActionInput(action, resolvedImageUrl, prompt);

    const queueResult = await Promise.race([
      fal.queue.submit(model, { input }),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Fal queue submit timed out")),
          AI_TIMEOUT_MS,
        ),
      ),
    ]);

    const compositeIdEdit = Buffer.from(
      JSON.stringify({ model, id: queueResult.request_id }),
    ).toString("base64url");
    return res.json({ requestId: compositeIdEdit, status: "processing" });
  } catch (error) {
    const isTimeout = error?.name === "AbortError";
    return res.status(isTimeout ? 504 : 500).json({
      ok: false,
      message: isTimeout
        ? "Request timed out."
        : error?.message || "Failed to start edit.",
    });
  }
});

// ── POST /api/forms/submit ────────────────────────────────────────────────────
// Proxy route to submit form data to outjackets.com and neonsigns.us.com.
app.post("/api/forms/submit", async (req, res) => {
  const requiredFields = [
    "email",
    "phoneNumber",
    "queryFrom",
    "patchType",
    "shape",
    "backing",
    "border",
    "thread",
    "colors",
    "size",
    "quantity",
    "unitPrice",
    "subTotal",
  ];

  try {
    // Validate required fields
    const missingFields = requiredFields.filter(
      (field) => req.body[field] === undefined || req.body[field] === null,
    );
    if (missingFields.length > 0) {
      return res.status(400).json({
        ok: false,
        message: `Missing required fields: ${missingFields.join(", ")}`,
      });
    }

    // Forward to outjackets and neonsigns.us.com with the same payload
    const [result] = await Promise.all([
      submitFormToStore("outjackets", req.body),
      submitFormToStore("neonsigns", req.body).catch((err) =>
        console.error("[FORM_SUBMIT] neonsigns forward failed:", err?.message),
      ),
    ]);

    if (result.ok) {
      return res.status(200).json({
        ok: true,
        message: "Form submitted successfully",
        data: result.data,
      });
    }

    // Store rejected the payload (4xx) — surface the error
    if (result.permanent) {
      return res.status(result.status).json({
        ok: false,
        message: result.data?.message || "Failed to submit form",
        error: result.data,
      });
    }

    return res.status(502).json({
      ok: false,
      message: "Store is unreachable. Please try again.",
    });
  } catch (error) {
    console.error("Form submission error:", error);
    return res.status(500).json({
      ok: false,
      message: "Internal server error while submitting form",
      error: error?.message,
    });
  }
});

// ── POST /api/forms/pins-form ─────────────────────────────────────────────────
// Proxy for the pins page quote request → dashboard pins_forms table
// (dash.fineystpatches.com/api/forms/pins-form), with the same QStash retry
// queue as /api/forms/submit.
app.post("/api/forms/pins-form", async (req, res) => {
  const requiredFields = [
    "email",
    "phoneNumber",
    "queryFrom",
    "size",
    "quantity",
    "attachment",
  ];

  try {
    const missingFields = requiredFields.filter(
      (field) => req.body[field] === undefined || req.body[field] === null || req.body[field] === "",
    );
    if (missingFields.length > 0) {
      return res.status(400).json({
        ok: false,
        message: `Missing required fields: ${missingFields.join(", ")}`,
      });
    }

    const result = await submitFormToStore("pins", req.body);

    if (result.ok) {
      // Lead tracking, keyed on the dashboard form id so retries can't double
      // count and the dashboard's own OpenAI event (same id) de-duplicates.
      try {
        const {
          email,
          phoneNumber,
          customerName,
          queryFrom,
          subTotal,
          unitPrice,
          obref,
          fbp,
          fbc,
          fbclid,
          metaEventId,
        } = req.body;
        const formId = result.data?.id ? String(result.data.id) : "";
        if (formId) {
          const amount = toOpenAiMinorUnits(subTotal || unitPrice || 0);
          const dataObj = { type: "customer_action" };
          if (amount > 0) {
            dataObj.amount = amount;
            dataObj.currency = "USD";
          }
          sendOpenAiEventAsync({
            id: `lead_created-${formId}`,
            type: "lead_created",
            sourceUrl: queryFrom || req.headers.referer || null,
            dataObj,
            user: buildOpenAiUser({
              email,
              phone: phoneNumber,
              fullName: customerName,
              ip: getClientIp(req),
              userAgent: req.headers["user-agent"] || null,
              obref,
              externalId: email || null,
            }),
          });

          const value = toMetaValue(subTotal || unitPrice || 0);
          sendMetaEventAsync({
            eventId: (metaEventId && String(metaEventId)) || `lead-${formId}`,
            eventName: "Lead",
            sourceUrl: queryFrom || req.headers.referer || null,
            customData: value > 0 ? { value, currency: "USD" } : {},
            userData: buildMetaUserData({
              email,
              phone: phoneNumber,
              fullName: customerName,
              ip: getClientIp(req),
              userAgent: req.headers["user-agent"] || null,
              fbp,
              fbc,
              fbclid,
              externalId: email || null,
            }),
          });
        }
      } catch (capiErr) {
        console.error("[PINS_FORM] lead tracking failed:", capiErr?.message);
      }

      return res.status(200).json({
        ok: true,
        message: "Form submitted successfully",
        data: result.data,
      });
    }

    if (result.permanent) {
      return res.status(result.status).json({
        ok: false,
        message: result.data?.error || result.data?.message || "Failed to submit form",
        error: result.data,
      });
    }

    return res.status(502).json({
      ok: false,
      message: "Store is unreachable. Please try again.",
    });
  } catch (error) {
    console.error("Pins form submission error:", error);
    return res.status(500).json({
      ok: false,
      message: "Internal server error while submitting form",
      error: error?.message,
    });
  }
});

// ── POST /api/upload — Shopify CDN via staged uploads ────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }, // 100 MB — R2 has no cap; Shopify CDN leg fails gracefully on oversized files
  fileFilter(_req, file, cb) {
    const allowed = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/gif",
      "image/webp",
      "image/svg+xml",
      "application/pdf",
      "application/illustrator",
      "application/postscript",
      "image/ai",
      "image/eps",
    ];
    allowed.includes(file.mimetype)
      ? cb(null, true)
      : cb(
          new Error(
            "File type not supported. Please upload an image (JPEG, PNG, GIF, WebP, SVG) or document (PDF, AI, EPS)",
          ),
        );
  },
});

function buildStoredFileName(originalName) {
  const lastDot = originalName.lastIndexOf(".");
  const hasExt = lastDot > 0;
  const base = hasExt ? originalName.slice(0, lastDot) : originalName;
  const ext = hasExt ? originalName.slice(lastDot).toLowerCase() : "";
  const safeName =
    base
      .replace(/[^\w\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 80) || "upload";
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  return `${safeName}-${suffix}${ext}`;
}

app.options("/api/upload", (_req, res) => {
  res
    .set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Requested-With",
      "Access-Control-Max-Age": "86400",
    })
    .sendStatus(200);
});

app.get("/api/upload", (_req, res) => {
  res.json({ message: "File upload endpoint — Shopify CDN" });
});

app.options("/api/dashboardimage-upload", (_req, res) => {
  res
    .set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Requested-With",
      "Access-Control-Max-Age": "86400",
    })
    .sendStatus(200);
});

app.get("/api/dashboardimage-upload", (_req, res) => {
  res.json({ message: "Dashboard image upload proxy endpoint" });
});

app.post(
  "/api/dashboardimage-upload",
  upload.single("file"),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: "No file uploaded. Send a multipart field named 'file'.",
      });
    }

    if (!r2Client) {
      console.error("[R2_UPLOAD] r2Client is null — R2_ACCOUNT_ID env var missing");
      return res.status(503).json({
        success: false,
        error: "Image storage is not configured. Set R2_ACCOUNT_ID on the server.",
      });
    }

    try {
      const ext = (req.file.originalname.split(".").pop() || "bin").toLowerCase();
      const key = `uploads/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
      await r2Client.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: key,
          Body: req.file.buffer,
          ContentType: req.file.mimetype,
        }),
      );
      const fileUrl = `${R2_PUBLIC_URL}/${key}`;
      console.log("[R2_UPLOAD] Uploaded artwork:", fileUrl);
      return res.json({ success: true, url: fileUrl, fileUrl });
    } catch (error) {
      console.error("[R2_UPLOAD] Failed:", error?.message);
      return res.status(502).json({
        success: false,
        error: error?.message || "Failed to upload image",
      });
    }
  },
);
// Uploads raw bytes to Shopify's own Files storage (stagedUploadsCreate → PUT
// → fileCreate) and returns the resulting cdn.shopify.com URL. Unlike a
// remote URL passed straight into productCreate's media field, this gives
// Shopify back exactly the bytes/content-type we send — no third-party CDN
// content negotiation in between to cause mismatches.
async function uploadBufferToShopifyFiles(buffer, mimetype, fileName) {
  const resource = mimetype.startsWith("image/") ? "IMAGE" : "FILE";

  const stagedData = await shopifyAdminGraphql(
    `mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets {
          url
          resourceUrl
          parameters { name value }
        }
        userErrors { field message }
      }
    }`,
    {
      input: [
        {
          filename: fileName,
          mimeType: mimetype,
          resource,
          fileSize: String(buffer.length),
          httpMethod: "PUT",
        },
      ],
    },
  );

  const stageErrors = stagedData.stagedUploadsCreate.userErrors;
  if (stageErrors.length) {
    const err = new Error(stageErrors[0].message);
    err.statusCode = 400;
    throw err;
  }

  const target = stagedData.stagedUploadsCreate.stagedTargets[0];

  const uploadRes = await fetch(target.url, {
    method: "PUT",
    headers: {
      "Content-Type": mimetype,
      "Content-Length": String(buffer.length),
    },
    body: buffer,
  });

  if (!uploadRes.ok) {
    const text = await uploadRes.text().catch(() => "");
    const err = new Error(`Shopify staged upload failed (${uploadRes.status})`);
    err.statusCode = 502;
    err.detail = text;
    throw err;
  }

  const fileData = await shopifyAdminGraphql(
    `mutation fileCreate($files: [FileCreateInput!]!) {
      fileCreate(files: $files) {
        files {
          id
          ... on MediaImage  { image { url } }
          ... on GenericFile { url }
        }
        userErrors { field message }
      }
    }`,
    {
      files: [
        {
          contentType: resource,
          originalSource: target.resourceUrl,
          filename: fileName,
        },
      ],
    },
  );

  const fileErrors = fileData.fileCreate.userErrors;
  if (fileErrors.length) {
    const err = new Error(fileErrors[0].message);
    err.statusCode = 400;
    throw err;
  }

  const createdFile = fileData.fileCreate.files[0];
  let url = createdFile?.image?.url ?? createdFile?.url ?? null;

  // fileCreate is async — Shopify may not have the permanent CDN URL yet.
  // Poll until the file is READY (up to ~15 s) so we never return a staged URL.
  if (!url && createdFile?.id) {
    const FILE_STATUS_QUERY = `query fileById($id: ID!) {
      node(id: $id) {
        ... on MediaImage  { fileStatus, image { url } }
        ... on GenericFile { fileStatus, url }
      }
    }`;
    const MAX_POLLS = 10;
    const POLL_MS = 1500;
    for (let i = 0; i < MAX_POLLS; i++) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      const poll = await shopifyAdminGraphql(FILE_STATUS_QUERY, { id: createdFile.id });
      const node = poll.node;
      if (!node) break;
      const resolvedUrl = node.image?.url ?? node.url ?? null;
      if (resolvedUrl) { url = resolvedUrl; break; }
      if (node.fileStatus === "FAILED") break;
    }
  }

  if (!url) url = target.resourceUrl;
  return { url, resourceUrl: target.resourceUrl };
}

app.post("/api/upload", upload.single("file"), async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file provided" });
    }

    const { originalname, mimetype, size, buffer } = req.file;
    const fileName = buildStoredFileName(originalname);
    const { url: cdnUrl, resourceUrl } = await uploadBufferToShopifyFiles(
      buffer,
      mimetype,
      fileName,
    );

    return res.json({
      success: true,
      url: cdnUrl,
      resourceUrl,
      fileName: originalname,
      fileSize: size,
      fileType: mimetype,
    });
  } catch (error) {
    return res.status(error?.statusCode || 500).json({
      error: error?.message || "Failed to upload file",
      detail: error?.detail,
    });
  }
});

// ── POST /api/shopify/draft-orders ───────────────────────────────────────────
// Creates a Shopify draft order via the GraphQL draftOrderCreate mutation.
// Body: { input: DraftOrderInput } — pass the full input object as per Shopify docs.
app.post("/api/shopify/draft-orders", async (req, res) => {
  const { input } = req.body || {};
  if (!input || typeof input !== "object") {
    return res
      .status(400)
      .json({ ok: false, message: "input object is required." });
  }

  try {
    const mutation = `
      mutation draftOrderCreate($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            status
            totalPrice
            createdAt
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(mutation, { input });

    const result = data?.draftOrderCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: userErrors[0]?.message || "Shopify returned user errors.",
        userErrors,
      });
    }

    return res.json({
      ok: true,
      draftOrder: result?.draftOrder,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to create draft order.",
    });
  }
});

// ── POST /api/shopify/orders ─────────────────────────────────────────────────
// Creates a real Shopify order directly via the GraphQL orderCreate mutation
// (no draft/invoice step — the order exists immediately). Note: orderCreate is
// a restricted mutation gated by Shopify on the write_orders scope; if the
// access token's app hasn't been granted it, Shopify returns a userError here.
// Body: { order: OrderCreateOrderInput, options?: OrderCreateOptionsInput }
app.post("/api/shopify/orders", async (req, res) => {
  const { order, options } = req.body || {};
  if (!order || typeof order !== "object") {
    return res
      .status(400)
      .json({ ok: false, message: "order object is required." });
  }

  try {
    const mutation = `
      mutation orderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput) {
        orderCreate(order: $order, options: $options) {
          order {
            id
            name
            displayFinancialStatus
            displayFulfillmentStatus
            totalPriceSet {
              shopMoney {
                amount
                currencyCode
              }
            }
            createdAt
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(mutation, { order, options });

    const result = data?.orderCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: userErrors[0]?.message || "Shopify returned user errors.",
        userErrors,
      });
    }

    return res.json({
      ok: true,
      order: result?.order,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to create order.",
    });
  }
});

// Best-effort cleanup of hidden checkout products if a later step in the
// multi-item checkout flow fails partway through.
async function cleanupCheckoutProducts(productIds) {
  await Promise.all(
    productIds.map((id) =>
      shopifyAdminGraphql(
        `
      mutation DeleteCheckoutProduct($input: ProductDeleteInput!) {
        productDelete(input: $input) {
          userErrors { field message }
        }
      }
    `,
        { input: { id } },
      ).catch((err) => {
        console.error("[CHECKOUT] Cleanup error:", err.message);
      }),
    ),
  );
}

// Creates a hidden (DRAFT-priced) Shopify product + variant for a single
// checkout line item. Throws an Error with .statusCode/.userErrors on failure.
async function createCheckoutProductForItem(item) {
  const {
    productName = "",
    quantity,
    unitPrice: rawUnitPrice,
    imageUrl = "",
    width = 2,
    height = 2.19,
    options = {},
  } = item || {};

  const qty = Math.max(10, Number(quantity) || 10);
  const parsedHeight = Math.max(1, Number(height) || 1);
  const parsedWidth = Math.max(1, Number(width) || 1);

  const unitPrice = Number(Number(rawUnitPrice || 0).toFixed(2));
  if (!unitPrice || unitPrice <= 0) {
    const err = new Error(
      "unitPrice is required and must be greater than 0 for every line item.",
    );
    err.statusCode = 400;
    throw err;
  }
  const total = Number((unitPrice * qty).toFixed(2));

  const quotePayload = {
    productName,
    width: parsedWidth,
    height: parsedHeight,
    qty,
    unitPrice,
    total,
    ts: Date.now(),
    options,
  };
  const quoteToken = signQuote(quotePayload, QUOTE_SECRET);

  const patchType = options.patchType || productName || "Custom Patch";
  const size = options.size || `${parsedWidth}" x ${parsedHeight}"`;
  const shape = options.shape || "";
  const backing = options.backing || "";
  const border = options.border || "";
  const colors = options.colors || "";
  // Usage is an optional, cosmetic "what it's for" category (e.g. "Military
  // Vest Patches") picked before the patch type/material — not every store
  // sends it, so it's never required downstream.
  const usage = options.usage || "";
  // Shopify rejects attribute values over 255 chars, and one over-long note
  // would fail the whole draft order rather than just dropping the note.
  const designNotes = String(options.designNotes || options.notes || "")
    .trim()
    .slice(0, 255);

  const productTitle = `${patchType} — ${qty} pcs, ${size}${shape ? `, ${shape}` : ""}`;

  // Normalise imageUrl — protocol-relative CDN URLs (e.g. from Shopify's
  // `image_url` filter or cart.items[].image, which return "//cdn..." with
  // no protocol) just need "https:" prepended; other relative paths get the
  // store domain prepended.
  const resolvedImageUrl = imageUrl
    ? imageUrl.startsWith("http")
      ? imageUrl
      : imageUrl.startsWith("//")
        ? `https:${imageUrl}`
        : `https://${SHOP_DOMAIN}${imageUrl.startsWith("/") ? "" : "/"}${imageUrl}`
    : "";

  let mediaInput = [];
  if (resolvedImageUrl) {
    try {
      const imgRes = await fetch(resolvedImageUrl, {
        headers: {
          Accept: "image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5",
        },
      });
      if (!imgRes.ok) throw new Error(`Image fetch failed (${imgRes.status})`);
      const rawBuffer = Buffer.from(await imgRes.arrayBuffer());
      const resizedBuffer = await sharp(rawBuffer)
        .resize({ width: 2500, height: 2500, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
      const fileName = `checkout-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
      const { url: cdnUrl } = await uploadBufferToShopifyFiles(
        resizedBuffer,
        "image/jpeg",
        fileName,
      );
      if (cdnUrl) {
        mediaInput = [
          {
            originalSource: cdnUrl,
            alt: productTitle,
            mediaContentType: "IMAGE",
          },
        ];
      }
    } catch (err) {
      console.error(
        "[CHECKOUT] Image resize/upload failed, creating product without image:",
        err.message,
      );
    }
  }

  const productData = await shopifyAdminGraphql(
    `
    mutation CreateCheckoutProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
      productCreate(product: $product, media: $media) {
        product {
          id
          variants(first: 1) {
            nodes { id }
          }
        }
        userErrors { field message }
      }
    }
  `,
    {
      product: {
        title: productTitle,
        status: "DRAFT",
        tags: [
          "custom-patch-checkout",
          `qty-${qty}`,
          patchType.toLowerCase().replace(/\s+/g, "-"),
        ],
        metafields: [
          {
            namespace: "custom",
            key: "seo_robots",
            value: "noindex, nofollow",
            type: "single_line_text_field",
          },
        ],
      },
      media: mediaInput,
    },
  );
  const productResult = productData?.productCreate;
  const productErrors = productResult?.userErrors || [];

  if (productErrors.length) {
    const err = new Error(
      productErrors[0]?.message || "Failed to create product.",
    );
    err.statusCode = 400;
    err.userErrors = productErrors;
    throw err;
  }

  const createdProduct = productResult?.product;
  const createdVariant = createdProduct?.variants?.nodes?.[0];

  if (!createdVariant?.id) {
    const err = new Error("Product created but variant ID not returned.");
    err.statusCode = 502;
    err.createdProductId = createdProduct?.id;
    throw err;
  }

  // Set exact price on the default variant
  const variantData = await shopifyAdminGraphql(
    `
    mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants { id price sku }
        userErrors { field message }
      }
    }
  `,
    {
      productId: createdProduct.id,
      variants: [
        {
          id: createdVariant.id,
          price: unitPrice.toFixed(2),
        },
      ],
    },
  );
  const variantErrors =
    variantData?.productVariantsBulkUpdate?.userErrors || [];

  if (variantErrors.length) {
    const err = new Error(
      variantErrors[0]?.message || "Failed to set variant price.",
    );
    err.statusCode = 400;
    err.userErrors = variantErrors;
    err.createdProductId = createdProduct.id;
    throw err;
  }

  return {
    productId: createdProduct.id,
    variantId: createdVariant.id,
    qty,
    unitPrice,
    total,
    quoteToken,
    productTitle,
    customAttributes: [
      { key: "_quote_token", value: quoteToken },
      { key: "Patch Type", value: patchType },
      { key: "Size", value: size },
      ...(usage ? [{ key: "Usage", value: usage }] : []),
      ...(shape ? [{ key: "Shape", value: shape }] : []),
      ...(backing ? [{ key: "Backing", value: backing }] : []),
      ...(border ? [{ key: "Border", value: border }] : []),
      ...(colors ? [{ key: "Colors", value: colors }] : []),
      { key: "Quantity", value: String(qty) },
      { key: "Unit Price", value: `$${unitPrice.toFixed(2)}` },
      ...(designNotes ? [{ key: "Design Notes", value: designNotes }] : []),
      ...(resolvedImageUrl ? [{ key: "Artwork", value: resolvedImageUrl }] : []),
    ],
  };
}

// ── POST /api/shopify/checkout ────────────────────────────────────────────────
// Creates one hidden (DRAFT-priced) Shopify product per line item with the
// exact quote price and patch configuration baked into the variant, then
// creates a single draft order across all of them and returns its invoice
// URL for immediate customer redirect to the normal Shopify checkout.
//
// Body (single product, backward compatible):
// {
//   productName:  "Embroidered Patch",   // for quote pricing lookup
//   quantity:     50,
//   width:        3,
//   height:       3,
//   options: {
//     patchType:    "Embroidered",
//     shape:        "Circle",
//     backing:      "Heat Applied",
//     backingPrice: 0.50,
//     border:       "Merrow",
//     colors:       "5"
//   }
// }
//
// Body (multiple products):
// {
//   lineItems: [
//     { productName: "...", quantity: 50, unitPrice: 4.5, width: 3, height: 3, options: {...} },
//     { productName: "...", quantity: 20, unitPrice: 6.0, width: 2, height: 2, options: {...} }
//   ]
// }
app.post("/api/shopify/checkout", async (req, res) => {
  const body = req.body || {};
  const rawItems =
    Array.isArray(body.lineItems) && body.lineItems.length > 0
      ? body.lineItems
      : [body];

  const createdProductIds = [];

  try {
    const builtItems = [];
    for (const rawItem of rawItems) {
      const item = await createCheckoutProductForItem(rawItem);
      createdProductIds.push(item.productId);
      builtItems.push(item);
    }

    // ── Create a single draft order across all line items ────────────────────
    // DRAFT products can't be added via cart permalink, but draft order invoiceUrl
    // works regardless of product status. Since variant price = custom quote price,
    // Shopify uses it directly — no discount override needed.
    const totalQty = builtItems.reduce((sum, i) => sum + i.qty, 0);

    const draftData = await shopifyAdminGraphql(
      `
      mutation draftOrderCreate($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            totalPrice
            invoiceUrl
          }
          userErrors { field message }
        }
      }
    `,
      {
        input: {
          lineItems: builtItems.map((i) => ({
            variantId: i.variantId,
            quantity: i.qty,
            customAttributes: i.customAttributes,
          })),
          shippingLine:
            totalQty < 100
              ? { title: "Standard Shipping", price: "30.00" }
              : { title: "Free Shipping", price: "0.00" },
          note: builtItems.map((i) => i.productTitle).join(" + "),
          tags: ["custom-patch-checkout"],
        },
      },
    );

    const draftErrors = draftData?.draftOrderCreate?.userErrors || [];
    if (draftErrors.length) {
      await cleanupCheckoutProducts(createdProductIds);
      return res.status(400).json({
        ok: false,
        message: draftErrors[0]?.message || "Failed to create draft order.",
        userErrors: draftErrors,
      });
    }

    const draftOrder = draftData?.draftOrderCreate?.draftOrder;
    if (!draftOrder?.invoiceUrl) {
      await cleanupCheckoutProducts(createdProductIds);
      return res.status(502).json({
        ok: false,
        message: "Draft order created but invoiceUrl not returned.",
        draftOrder,
      });
    }

    // Fire-and-forget ERP forwarding so checkout orders show artwork images.
    {
      const artworkUrls = rawItems.map((i) => i.imageUrl).filter(Boolean);
      if (!artworkUrls.length) {
        console.warn("[CHECKOUT] No artwork URLs in rawItems:", JSON.stringify(rawItems.map((i) => ({ imageUrl: i.imageUrl, productName: i.productName }))));
      }
      const erpPayload = {
        patchType: rawItems[0]?.options?.patchType || rawItems[0]?.productName || "Custom Patch",
        usage: rawItems[0]?.options?.usage || "",
        shape: rawItems[0]?.options?.shape || "",
        backing: rawItems[0]?.options?.backing || "",
        border: rawItems[0]?.options?.border || "",
        colors: rawItems[0]?.options?.colors || "",
        size: rawItems[0]?.options?.size || "",
        quantity: builtItems.reduce((s, i) => s + i.qty, 0),
        unitPrice: builtItems[0]?.unitPrice || 0,
        subTotal: builtItems.reduce((s, i) => s + i.total, 0),
        uploadedFiles: artworkUrls.map((url) => ({ fileUrl: url })),
        image: artworkUrls[0] || "",
        notes: rawItems[0]?.options?.designNotes || rawItems[0]?.notes || "",
        shopifyOrderId: draftOrder.id,
        invoiceUrl: draftOrder.invoiceUrl,
        storeType: "shopify",
        customerIp: getClientIp(req),
      };
      Promise.all([
        submitFormToStore("outjackets", erpPayload),
        submitFormToStore("neonsigns", erpPayload),
      ]).catch((err) => console.error("[CHECKOUT→ERP] forward failed:", err?.message));
    }

    return res.json({
      ok: true,
      invoiceUrl: appendCheckoutParams(draftOrder.invoiceUrl),
      draftOrder: {
        id: draftOrder.id,
        name: draftOrder.name,
        totalPrice: draftOrder.totalPrice,
      },
      quotes: builtItems.map((i) => ({
        unitPrice: i.unitPrice,
        total: i.total,
        qty: i.qty,
        quoteToken: i.quoteToken,
      })),
    });
  } catch (error) {
    if (error?.createdProductId) createdProductIds.push(error.createdProductId);
    await cleanupCheckoutProducts(createdProductIds);
    return res.status(error?.statusCode || 500).json({
      ok: false,
      message: error?.message || "Failed to create checkout.",
      ...(error?.userErrors ? { userErrors: error.userErrors } : {}),
    });
  }
});

// ── POST /api/shopify/checkout/shoppay ───────────────────────────────────────
// Same as /api/shopify/checkout but returns an invoiceUrl that redirects
// directly into the ShopPay payment screen instead of the standard checkout page.
app.post("/api/shopify/checkout/shoppay", async (req, res) => {
  const body = req.body || {};
  const rawItems =
    Array.isArray(body.lineItems) && body.lineItems.length > 0
      ? body.lineItems
      : [body];

  const createdProductIds = [];

  try {
    const builtItems = [];
    for (const rawItem of rawItems) {
      const item = await createCheckoutProductForItem(rawItem);
      createdProductIds.push(item.productId);
      builtItems.push(item);
    }

    const totalQty = builtItems.reduce((sum, i) => sum + i.qty, 0);

    const draftData = await shopifyAdminGraphql(
      `
      mutation draftOrderCreate($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            totalPrice
            invoiceUrl
          }
          userErrors { field message }
        }
      }
    `,
      {
        input: {
          lineItems: builtItems.map((i) => ({
            variantId: i.variantId,
            quantity: i.qty,
            customAttributes: i.customAttributes,
          })),
          shippingLine:
            totalQty < 100
              ? { title: "Standard Shipping", price: "30.00" }
              : { title: "Free Shipping", price: "0.00" },
          note: builtItems.map((i) => i.productTitle).join(" + "),
          tags: ["custom-patch-checkout", "shoppay"],
        },
      },
    );

    const draftErrors = draftData?.draftOrderCreate?.userErrors || [];
    if (draftErrors.length) {
      await cleanupCheckoutProducts(createdProductIds);
      return res.status(400).json({
        ok: false,
        message: draftErrors[0]?.message || "Failed to create draft order.",
        userErrors: draftErrors,
      });
    }

    const draftOrder = draftData?.draftOrderCreate?.draftOrder;
    if (!draftOrder?.invoiceUrl) {
      await cleanupCheckoutProducts(createdProductIds);
      return res.status(502).json({
        ok: false,
        message: "Draft order created but invoiceUrl not returned.",
        draftOrder,
      });
    }

    // Fire-and-forget ERP forwarding (same as /checkout above).
    {
      const artworkUrls = rawItems.map((i) => i.imageUrl).filter(Boolean);
      const erpPayload = {
        patchType: rawItems[0]?.options?.patchType || rawItems[0]?.productName || "Custom Patch",
        usage: rawItems[0]?.options?.usage || "",
        shape: rawItems[0]?.options?.shape || "",
        backing: rawItems[0]?.options?.backing || "",
        border: rawItems[0]?.options?.border || "",
        colors: rawItems[0]?.options?.colors || "",
        size: rawItems[0]?.options?.size || "",
        quantity: builtItems.reduce((s, i) => s + i.qty, 0),
        unitPrice: builtItems[0]?.unitPrice || 0,
        subTotal: builtItems.reduce((s, i) => s + i.total, 0),
        uploadedFiles: artworkUrls.map((url) => ({ fileUrl: url })),
        image: artworkUrls[0] || "",
        notes: rawItems[0]?.options?.designNotes || rawItems[0]?.notes || "",
        shopifyOrderId: draftOrder.id,
        invoiceUrl: draftOrder.invoiceUrl,
        storeType: "shopify",
        customerIp: getClientIp(req),
      };
      Promise.all([
        submitFormToStore("outjackets", erpPayload),
        submitFormToStore("neonsigns", erpPayload),
      ]).catch((err) => console.error("[SHOPPAY→ERP] forward failed:", err?.message));
    }

    // Return invoiceUrl with ?payment=shop_pay — no skip_shop_pay param
    const rawUrl = draftOrder.invoiceUrl;
    const sep = rawUrl.includes("?") ? "&" : "?";
    const shopPayUrl = `${rawUrl}${sep}payment=shop_pay`;

    return res.json({
      ok: true,
      invoiceUrl: shopPayUrl,
      draftOrder: {
        id: draftOrder.id,
        name: draftOrder.name,
        totalPrice: draftOrder.totalPrice,
      },
      quotes: builtItems.map((i) => ({
        unitPrice: i.unitPrice,
        total: i.total,
        qty: i.qty,
        quoteToken: i.quoteToken,
      })),
    });
  } catch (error) {
    if (error?.createdProductId) createdProductIds.push(error.createdProductId);
    await cleanupCheckoutProducts(createdProductIds);
    return res.status(error?.statusCode || 500).json({
      ok: false,
      message: error?.message || "Failed to create ShopPay checkout.",
      ...(error?.userErrors ? { userErrors: error.userErrors } : {}),
    });
  }
});

// ── PUT /api/shopify/draft-orders/:draftOrderId ──────────────────────────────
// Updates an existing Shopify draft order via the GraphQL draftOrderUpdate mutation.
// draftOrderId can be a numeric ID or full GID. Body: { input: DraftOrderInput }
app.patch("/api/shopify/draft-orders/:draftOrderId", async (req, res) => {
  const { draftOrderId } = req.params;
  const { input } = req.body || {};

  if (!draftOrderId) {
    return res
      .status(400)
      .json({ ok: false, message: "draftOrderId is required." });
  }
  if (!input || typeof input !== "object") {
    return res
      .status(400)
      .json({ ok: false, message: "input object is required." });
  }

  const gid = draftOrderId.startsWith("gid://")
    ? draftOrderId
    : `gid://shopify/DraftOrder/${draftOrderId}`;

  // Coerce lineItems numeric fields so string values from clients don't break Shopify
  // Also default requiresShipping to true so shippingLine is accepted by Shopify
  if (Array.isArray(input.lineItems)) {
    input.lineItems = input.lineItems.map((item) => ({
      ...item,
      ...(item.quantity != null && { quantity: parseInt(item.quantity, 10) }),
      ...(item.originalUnitPrice != null && {
        originalUnitPrice: parseFloat(item.originalUnitPrice),
      }),
      requiresShipping: item.requiresShipping !== false,
    }));
  }

  console.log(
    "[DRAFT_ORDER_UPDATE] input being sent to Shopify:",
    JSON.stringify(input, null, 2),
  );

  try {
    const mutation = `
      mutation updateDraftOrder($input: DraftOrderInput!, $ownerId: ID!) {
        draftOrderUpdate(input: $input, id: $ownerId) {
          draftOrder {
            id
            name
            status
            totalPrice
            invoiceUrl
            updatedAt
            shippingLine {
              title
              discountedPriceSet {
                shopMoney {
                  amount
                  currencyCode
                }
              }
            }
            metafields(first: 10) {
              edges {
                node {
                  id
                  namespace
                  key
                  value
                }
              }
            }
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(mutation, { ownerId: gid, input });

    const result = data?.draftOrderUpdate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: userErrors[0]?.message || "Shopify returned user errors.",
        userErrors,
      });
    }

    const draftOrder = result?.draftOrder;
    const metafields =
      draftOrder?.metafields?.edges?.map(({ node }) => node) || [];

    return res.json({
      ok: true,
      draftOrder: {
        id: draftOrder?.id,
        name: draftOrder?.name,
        status: draftOrder?.status,
        totalPrice: draftOrder?.totalPrice,
        invoiceUrl: appendCheckoutParams(draftOrder?.invoiceUrl),
        updatedAt: draftOrder?.updatedAt,
        shippingLine: draftOrder?.shippingLine ?? null,
        metafields,
      },
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to update draft order.",
    });
  }
});

// ── POST /api/shopify/draft-orders/from-form ─────────────────────────────────
// Creates a Shopify draft order from the patch quote form submission payload.
app.post("/api/shopify/draft-orders/from-form", async (req, res) => {
  const {
    email,
    phoneNumber,
    patchType,
    usage,
    shape,
    backing,
    border,
    thread,
    colors,
    size,
    quantity,
    unitPrice,
    subTotal,
    uploadedFiles,
    queryFrom,
    notes,
    customerName,
    firstCampaign,
    firstMedium,
    firstSource,
    isFine,
    lastCampaign,
    lastMedium,
    lastSource,
    obref,
    fbp,
    fbc,
    fbclid,
    metaEventId,
    sessionAttributesEncoded,
  } = req.body || {};

  const required = { email, patchType, quantity, unitPrice, subTotal };
  const missing = Object.entries(required)
    .filter(([, v]) => v == null || v === "")
    .map(([k]) => k);
  if (missing.length) {
    return res.status(400).json({
      ok: false,
      message: `Missing required fields: ${missing.join(", ")}`,
    });
  }

  const customAttributes = [
    usage && { key: "Usage", value: String(usage) },
    shape && { key: "Shape", value: String(shape) },
    backing && { key: "Backing", value: String(backing) },
    border && { key: "Border", value: String(border) },
    colors && { key: "Colors", value: String(colors) },
    size && { key: "Size", value: String(size) },
    thread && { key: "Thread / Notes", value: String(thread) },
    phoneNumber && { key: "Phone", value: String(phoneNumber) },
    queryFrom && { key: "Source URL", value: String(queryFrom) },
    ...(Array.isArray(uploadedFiles)
      ? uploadedFiles.map((file, i) => ({
          key: `Artwork File ${i + 1}`,
          value: String(file?.fileUrl ?? file),
        }))
      : []),
  ].filter(Boolean);

  const input = {
    email: String(email),
    note: [
      `Patch Type: ${patchType}`,
      size ? `Size: ${size}` : null,
      phoneNumber ? `Phone: ${phoneNumber}` : null,
      thread ? `Thread / Notes: ${thread}` : null,
      queryFrom ? `Source: ${queryFrom}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
    lineItems: [
      {
        title: String(patchType),
        originalUnitPrice: parseFloat(unitPrice),
        quantity: parseInt(quantity, 10),
        customAttributes,
      },
    ],
    customAttributes: [
      queryFrom && { key: "Source URL", value: String(queryFrom) },
    ].filter(Boolean),
  };

  try {
    console.log("[DRAFT_ORDER] final input:", JSON.stringify(input, null, 2));

    const mutation = `
      mutation draftOrderCreate($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            status
            totalPrice
            invoiceUrl
            createdAt
          }
          userErrors {
            field
            message
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(mutation, { input });

    console.log(
      "[DRAFT_ORDER] mutation response:",
      JSON.stringify(data, null, 2),
    );
    const result = data?.draftOrderCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      console.error("[DRAFT_ORDER] userErrors:", userErrors);
      return res.status(400).json({
        ok: false,
        message: userErrors[0]?.message || "Shopify returned user errors.",
        userErrors,
      });
    }

    const draftOrder = result?.draftOrder;

    // ── Forward to form submission API ────────────────────────────────────────
    const artworkUrl =
      Array.isArray(uploadedFiles) && uploadedFiles.length > 0
        ? uploadedFiles[0]?.fileUrl || uploadedFiles[0]?.url || ""
        : "";

    if (!artworkUrl) {
      console.warn(
        "[FROM-FORM] No artwork URL — uploadedFiles:",
        JSON.stringify(uploadedFiles),
        "| email:", email,
        "| patchType:", patchType,
      );
    }

    const formPayload = {
      email,
      phoneNumber,
      queryFrom,
      patchType,
      usage,
      shape,
      backing,
      border,
      thread,
      colors,
      size,
      quantity,
      unitPrice,
      subTotal,
      uploadedFiles,
      image: artworkUrl,
      notes,
      customerName,
      firstCampaign,
      firstMedium,
      firstSource,
      isFine,
      lastCampaign,
      lastMedium,
      lastSource,
      sessionAttributesEncoded,
      shopifyOrderId: draftOrder?.id,
      invoiceUrl: draftOrder?.invoiceUrl,
      storeType: "shopify",
      customerIp: getClientIp(req),
      userAgent: req.headers["user-agent"] || null,
    };
    // Forward to both stores
    await Promise.all([
      submitFormToStore("outjackets", formPayload).catch((formErr) =>
        console.error(
          "[FORM_SUBMIT] outjackets forward failed:",
          formErr?.message,
        ),
      ),
      submitFormToStore("neonsigns", formPayload).catch((formErr) =>
        console.error(
          "[FORM_SUBMIT] neonsigns forward failed:",
          formErr?.message,
        ),
      ),
    ]);

    // ── OpenAI Conversions API: lead_created ──────────────────────────────────
    // Server-only; the theme no longer fires this via the browser pixel, so
    // there is nothing to de-duplicate against. The id is keyed on the draft
    // order so a retry of this endpoint for the same lead can't double-count.
    try {
      const draftOrderNumericId = draftOrder?.id
        ? String(draftOrder.id).split("/").pop()
        : "";
      if (draftOrderNumericId) {
        const amount = toOpenAiMinorUnits(subTotal || unitPrice || 0);
        const dataObj = { type: "customer_action" };
        if (amount > 0) {
          dataObj.amount = amount;
          dataObj.currency = "USD";
        }
        sendOpenAiEventAsync({
          id: `lead_created-${draftOrderNumericId}`,
          type: "lead_created",
          sourceUrl: queryFrom || req.headers.referer || null,
          dataObj,
          user: buildOpenAiUser({
            email,
            phone: phoneNumber,
            fullName: customerName,
            ip: getClientIp(req),
            userAgent: req.headers["user-agent"] || null,
            obref,
            externalId: email || null,
          }),
        });
      }
    } catch (capiErr) {
      console.error("[OPENAI_CAPI] lead_created wiring failed:", capiErr?.message);
    }

    // ── Meta Conversions API: Lead ────────────────────────────────────────────
    // If the theme also fires fbq('track','Lead',{}, {eventID}) it should send
    // that same id as `metaEventId` so Meta de-duplicates the two. Otherwise we
    // fall back to an id keyed on the draft order (replay-safe).
    try {
      const draftOrderNumericId = draftOrder?.id
        ? String(draftOrder.id).split("/").pop()
        : "";
      const eventId =
        (metaEventId && String(metaEventId)) ||
        (draftOrderNumericId ? `lead-${draftOrderNumericId}` : "");
      if (eventId) {
        const value = toMetaValue(subTotal || unitPrice || 0);
        sendMetaEventAsync({
          eventId,
          eventName: "Lead",
          sourceUrl: queryFrom || req.headers.referer || null,
          customData: value > 0 ? { value, currency: "USD" } : {},
          userData: buildMetaUserData({
            email,
            phone: phoneNumber,
            fullName: customerName,
            ip: getClientIp(req),
            userAgent: req.headers["user-agent"] || null,
            fbp,
            fbc,
            fbclid,
            externalId: email || null,
          }),
        });
      }
    } catch (capiErr) {
      console.error("[META_CAPI] Lead wiring failed:", capiErr?.message);
    }

    return res.json({
      ok: true,
      draftOrder: {
        ...draftOrder,
        invoiceUrl: appendCheckoutParams(draftOrder?.invoiceUrl),
      },
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to create draft order.",
    });
  }
});

// ── POST /api/shopify/draft-orders/manual ────────────────────────────────────
// Creates DRAFT products from manual order fields, then creates a single draft order.
// Supports both single-item (legacy flat fields) and multi-item (lineItems array) bodies.
// Single-item body: { shipping, quantity, backing, border, productImage, price, email, customerName, size, patchType }
// Multi-item body:  { shipping, email, customerName, lineItems: [{ quantity, price, size, patchType, backing, border, productImage }] }
app.post("/api/shopify/draft-orders/manual", async (req, res) => {
  const {
    shipping,
    email,
    customerName,
    lineItems: rawLineItems,
    // legacy single-item fields
    quantity: singleQty,
    backing: singleBacking,
    broder: singleBroder,
    border: singleBorder,
    productImage: singleProductImage,
    price: singlePrice,
    size: singleSize,
    productTitle: singleProductTitle,
    patchType: singlePatchType,
  } = req.body || {};

  const items =
    Array.isArray(rawLineItems) && rawLineItems.length > 0
      ? rawLineItems
      : [
          {
            quantity: singleQty,
            backing: singleBacking,
            broder: singleBroder,
            border: singleBorder,
            productImage: singleProductImage,
            price: singlePrice,
            size: singleSize,
            productTitle: singleProductTitle,
            patchType: singlePatchType,
          },
        ];

  for (const item of items) {
    const qty = parseInt(item.quantity, 10);
    if (!qty || qty < 1) {
      return res
        .status(400)
        .json({ ok: false, message: "Each item must have a positive quantity." });
    }
  }

  const createdProductIds = [];

  try {
    const builtLineItems = [];

    for (const item of items) {
      const {
        productType,
        quantity,
        backing,
        broder,
        border,
        productImage,
        price,
        size,
        productTitle: customProductTitle,
        patchType,
        capType,
        panel,
        closureType,
      } = item;

      const qty = parseInt(quantity, 10);
      const isCap = productType === "cap";
      const borderValue = border || broder || "";

      const productTitle =
        customProductTitle ||
        (isCap
          ? [
              "Cap Order",
              `Qty: ${qty}`,
              capType ? `Type: ${capType}` : null,
              panel ? `Panel: ${panel}` : null,
            ]
              .filter(Boolean)
              .join(" | ")
          : [
              "Manual Order",
              `Qty: ${qty}`,
              backing ? `Backing: ${backing}` : null,
              borderValue ? `Border: ${borderValue}` : null,
            ]
              .filter(Boolean)
              .join(" | "));

      const descriptionLines = isCap
        ? [
            `Quantity: ${qty}`,
            capType ? `Cap Type: ${capType}` : null,
            panel ? `Panel: ${panel}` : null,
            closureType ? `Closure Type: ${closureType}` : null,
          ]
            .filter(Boolean)
            .join("\n")
        : [
            `Quantity: ${qty}`,
            patchType ? `Patch Type: ${patchType}` : null,
            size ? `Size: ${size}` : null,
            backing ? `Backing: ${backing}` : null,
            borderValue ? `Border: ${borderValue}` : null,
          ]
            .filter(Boolean)
            .join("\n");

      const resolvedImageUrl = productImage
        ? productImage.startsWith("http")
          ? productImage
          : `https://${SHOP_DOMAIN}${productImage.startsWith("/") ? "" : "/"}${productImage}`
        : null;

      const mediaInput = resolvedImageUrl
        ? [{ originalSource: resolvedImageUrl, alt: productTitle, mediaContentType: "IMAGE" }]
        : [];

      const productData = await shopifyAdminGraphql(
        `
        mutation CreateManualProduct($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
          productCreate(product: $product, media: $media) {
            product {
              id
              variants(first: 1) { nodes { id } }
            }
            userErrors { field message }
          }
        }
      `,
        {
          product: {
            title: productTitle,
            descriptionHtml: descriptionLines.replace(/\n/g, "<br>"),
            status: "DRAFT",
            tags: [
              "manual-order",
              isCap ? "cap-order" : "patch-order",
              `qty-${qty}`,
              ...(size ? [`size-${size}`] : []),
            ],
            metafields: [
              {
                namespace: "custom",
                key: "seo_robots",
                value: "noindex, nofollow",
                type: "single_line_text_field",
              },
            ],
          },
          media: mediaInput,
        },
      );

      const productErrors = productData?.productCreate?.userErrors || [];
      if (productErrors.length) {
        return res.status(400).json({
          ok: false,
          message: productErrors[0]?.message || "Failed to create product.",
          userErrors: productErrors,
        });
      }

      const createdProduct = productData?.productCreate?.product;
      const createdVariant = createdProduct?.variants?.nodes?.[0];
      if (!createdVariant?.id) {
        return res.status(502).json({ ok: false, message: "Product created but variant ID not returned." });
      }

      createdProductIds.push(createdProduct.id);

      const unitPrice = parseFloat(price) || 0;
      const variantData = await shopifyAdminGraphql(
        `
        mutation SetVariantPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants { id price }
            userErrors { field message }
          }
        }
      `,
        {
          productId: createdProduct.id,
          variants: [{ id: createdVariant.id, price: unitPrice.toFixed(2) }],
        },
      );

      const variantErrors = variantData?.productVariantsBulkUpdate?.userErrors || [];
      if (variantErrors.length) {
        return res.status(400).json({
          ok: false,
          message: variantErrors[0]?.message || "Failed to set variant price.",
          userErrors: variantErrors,
        });
      }

      builtLineItems.push({
        variantId: createdVariant.id,
        qty,
        productTitle,
        productImage: resolvedImageUrl || "",
        customAttributes: [
          { key: "Product Type", value: isCap ? "Cap" : "Patch" },
          { key: "Quantity", value: String(qty) },
          ...(isCap
            ? [
                capType ? { key: "Cap Type", value: capType } : null,
                panel ? { key: "Panel", value: panel } : null,
                closureType ? { key: "Closure Type", value: closureType } : null,
              ]
            : [
                patchType ? { key: "Patch Type", value: patchType } : null,
                size ? { key: "Size", value: String(size) } : null,
                backing ? { key: "Backing", value: backing } : null,
                borderValue ? { key: "Border", value: borderValue } : null,
              ]),
          resolvedImageUrl ? { key: "Artwork File 1", value: resolvedImageUrl } : null,
        ].filter(Boolean),
      });
    }

    const shippingLine = {
      title: "Shipping",
      price: shipping != null ? String(shipping) : "0.00",
    };

    const draftData = await shopifyAdminGraphql(
      `
      mutation draftOrderCreate($input: DraftOrderInput!) {
        draftOrderCreate(input: $input) {
          draftOrder {
            id
            name
            status
            totalPrice
            invoiceUrl
          }
          userErrors { field message }
        }
      }
    `,
      {
        input: {
          lineItems: builtLineItems.map((i) => ({
            variantId: i.variantId,
            quantity: i.qty,
            customAttributes: i.customAttributes,
          })),
          shippingLine,
          note: builtLineItems.map((i) => i.productTitle).join(" + "),
          tags: ["manual-order"],
          ...(email && { email }),
          ...(customerName && {
            shippingAddress: { firstName: customerName },
            billingAddress: { firstName: customerName },
          }),
        },
      },
    );

    const draftErrors = draftData?.draftOrderCreate?.userErrors || [];
    if (draftErrors.length) {
      await cleanupCheckoutProducts(createdProductIds).catch(() => {});
      return res.status(400).json({
        ok: false,
        message: draftErrors[0]?.message || "Failed to create draft order.",
        userErrors: draftErrors,
      });
    }

    const draftOrder = draftData?.draftOrderCreate?.draftOrder;

    // Forward manual orders to ERP so they show up with artwork images.
    {
      const firstItem = items[0] || {};
      const firstBuilt = builtLineItems[0] || {};
      const imgUrl = firstBuilt.productImage || "";
      const erpPayload = {
        patchType: firstItem.patchType || firstBuilt.productTitle || "Manual Order",
        shape: "",
        backing: firstItem.backing || "",
        border: firstItem.border || firstItem.broder || "",
        colors: "",
        size: firstItem.size || "",
        quantity: builtLineItems.reduce((s, i) => s + i.qty, 0),
        unitPrice: parseFloat(firstItem.price) || 0,
        subTotal: items.reduce((s, it) => s + (parseInt(it.qty) || 1) * (parseFloat(it.price) || 0), 0),
        uploadedFiles: imgUrl ? [{ fileUrl: imgUrl }] : [],
        image: imgUrl,
        notes: "",
        email: email || "",
        customerName: customerName || "",
        shopifyOrderId: draftOrder?.id,
        invoiceUrl: draftOrder?.invoiceUrl,
        storeType: "shopify",
        customerIp: getClientIp(req),
      };
      Promise.all([
        submitFormToStore("outjackets", erpPayload),
        submitFormToStore("neonsigns", erpPayload),
      ]).catch((err) => console.error("[MANUAL→ERP] forward failed:", err?.message));
    }

    return res.json({
      ok: true,
      productId: createdProductIds[0],
      draftOrder: {
        id: draftOrder?.id,
        name: draftOrder?.name,
        status: draftOrder?.status,
        totalPrice: draftOrder?.totalPrice,
        invoiceUrl: appendCheckoutParams(draftOrder?.invoiceUrl),
      },
    });
  } catch (error) {
    await cleanupCheckoutProducts(createdProductIds).catch(() => {});
    console.error("[MANUAL_DRAFT_ORDER]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to create manual draft order.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/send-invoice ───────────────────────────
// Sends an invoice email for a Shopify draft order via draftOrderInvoiceSend mutation.
// orderId can be a numeric ID or full GID (gid://shopify/DraftOrder/123).
app.post("/api/shopify/orders/:orderId/send-invoice", async (req, res) => {
  const { orderId } = req.params;
  const { customMessage, to } = req.body || {};

  if (!orderId) {
    return res.status(400).json({ ok: false, message: "orderId is required." });
  }

  const gid = orderId.startsWith("gid://")
    ? orderId
    : `gid://shopify/DraftOrder/${orderId}`;

  try {
    const mutation = `
      mutation draftOrderInvoiceSend($id: ID!, $email: EmailInput) {
        draftOrderInvoiceSend(id: $id, email: $email) {
          draftOrder {
            id
          }
          userErrors {
            message
          }
        }
      }
    `;

    const variables = {
      id: gid,
      email: {
        ...(to && { to: String(to) }),
        ...(customMessage && { customMessage: String(customMessage) }),
      },
    };

    const data = await shopifyAdminGraphql(mutation, variables);

    const result = data?.draftOrderInvoiceSend;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(400).json({
        ok: false,
        message: userErrors[0]?.message || "Shopify returned user errors.",
        userErrors,
      });
    }

    return res.json({
      ok: true,
      draftOrderId: result?.draftOrder?.id || gid,
    });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to send draft order invoice.",
    });
  }
});

// ── GET /api/pins-pricing/by-title ───────────────────────────────────────────
// Proxies the dashboard's Pins Pricing tables (size x quantity, same pivoted
// shape as /api/pricing/by-page-title) for the pins product page.
app.get("/api/pins-pricing/by-title", async (req, res) => {
  const title = req.query.title;

  if (!title) {
    return res.status(400).json({ error: "Title parameter is required" });
  }

  try {
    const response = await fetch(
      `https://dash.fineystpatches.com/api/pins-pricing/by-title?title=${encodeURIComponent(title)}`,
    );
    if (!response.ok) {
      return res
        .status(response.status)
        .json({ error: "Failed to fetch pins pricing data" });
    }

    return res.json(await response.json());
  } catch (_error) {
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ── GET /api/pricing/by-page-title ───────────────────────────────────────────
// Fetches and transforms pricing data from the external API by page title
app.get("/api/pricing/by-page-title", async (req, res) => {
  const title = req.query.title;

  if (!title) {
    return res.status(400).json({ error: "Title parameter is required" });
  }

  try {
    // const API_BASE_URL =
    //   "https://outjackets.com/api/b79df6da-543e-48eb-a4d1-04ed0abbb97d";
    // const response = await fetch(
    //   `${API_BASE_URL}/pricing/by-page-title?title=${encodeURIComponent(title)}`,
    // );
    const API_BASE_URL = "https://dash.fineystpatches.com/api/pricing";
    const response = await fetch(
      `${API_BASE_URL}/by-page-title?title=${encodeURIComponent(title)}`,
    );
    if (!response.ok) {
      return res
        .status(response.status)
        .json({ error: "Failed to fetch pricing data" });
    }

    const backendData = await response.json();

    return res.json(backendData);
  } catch (error) {
    return res.status(500).json({ error: "Internal server error" });
  }
});

// ── Product helpers ───────────────────────────────────────────────────────────
let cachedProductPublicationInputs = null;
let cachedProductLocationId = null;

async function getProductPublicationInputs() {
  if (cachedProductPublicationInputs) return cachedProductPublicationInputs;
  const data = await shopifyAdminGraphql(`
    query { publications(first: 50) { nodes { id } } }
  `);
  cachedProductPublicationInputs = data.publications.nodes.map((n) => ({
    publicationId: n.id,
  }));
  return cachedProductPublicationInputs;
}

async function getProductLocationId() {
  if (cachedProductLocationId) return cachedProductLocationId;
  const data = await shopifyAdminGraphql(`
    query { locations(first: 1) { nodes { id name } } }
  `);
  cachedProductLocationId = data.locations.nodes[0]?.id ?? null;
  return cachedProductLocationId;
}

// ── POST /api/shopify/products ────────────────────────────────────────────────
// Body: { title, templateSuffix, variants: [{ price }], images: [{ url, altText }] }
app.post("/api/shopify/products", async (req, res) => {
  const {
    title,
    templateSuffix = "invoice",
    vendor,
    productType,
    tags,
    options,
    variants,
    images,
    quantity = 100,
    backing,
    shape,
    background,
    border,
    color,
    product_quantity,
    shipping,
    // Hidden, order-only products (e.g. an invoice line item) pass
    // status: "DRAFT", publish: false so they never show up in the storefront
    // or other sales channels. Defaults keep existing callers unchanged.
    status = "ACTIVE",
    publish = true,
  } = req.body || {};

  if (!title) {
    return res.status(400).json({ ok: false, message: "title is required" });
  }

  // Step 1: Create product + attach media in one mutation
  const mediaInput =
    Array.isArray(images) && images.length > 0
      ? images.map((img) => ({
          originalSource: img.url,
          alt: img.altText ?? title,
          mediaContentType: "IMAGE",
        }))
      : [];

  const customMetafields = [
    backing && {
      namespace: "custom",
      key: "backing",
      value: String(backing),
      type: "single_line_text_field",
    },
    shape && {
      namespace: "custom",
      key: "shape",
      value: String(shape),
      type: "single_line_text_field",
    },
    background && {
      namespace: "custom",
      key: "background",
      value: String(background),
      type: "single_line_text_field",
    },
    border && {
      namespace: "custom",
      key: "border",
      value: String(border),
      type: "single_line_text_field",
    },
    color && {
      namespace: "custom",
      key: "color",
      value: String(color),
      type: "single_line_text_field",
    },
    product_quantity && {
      namespace: "custom",
      key: "product_quantity",
      value: String(parseInt(product_quantity, 10)),
      type: "number_integer",
    },
    shipping && {
      namespace: "custom",
      key: "shipping",
      value: String(parseInt(shipping, 10)),
      type: "number_integer",
    },
    {
      namespace: "custom",
      key: "seo_robots",
      value: "noindex, nofollow",
      type: "single_line_text_field",
    },
  ].filter(Boolean);

  const productInput = {
    title,
    status,
    ...(templateSuffix && { templateSuffix }),
    ...(vendor && { vendor }),
    ...(productType && { productType }),
    ...(tags && { tags }),
    ...(options && { productOptions: options }),
    ...(customMetafields.length && { metafields: customMetafields }),
  };

  let createdProduct;
  try {
    const data = await shopifyAdminGraphql(
      `
      mutation CreateProductWithMedia($product: ProductCreateInput!, $media: [CreateMediaInput!]) {
        productCreate(product: $product, media: $media) {
          product {
            id title handle status templateSuffix vendor productType tags onlineStoreUrl createdAt
            options {
              id name position
              optionValues { id name hasVariants }
            }
            variants(first: 10) {
              nodes {
                id
                inventoryItem { id tracked }
              }
            }
          }
          userErrors { field message }
        }
      }
    `,
      { product: productInput, media: mediaInput },
    );

    if (data.productCreate.userErrors.length > 0) {
      return res.status(422).json({
        ok: false,
        message: "Product creation failed",
        detail: data.productCreate.userErrors,
      });
    }

    createdProduct = data.productCreate.product;
  } catch (err) {
    console.error("Product creation error:", err.message);
    return res.status(500).json({
      ok: false,
      message: "Failed to create product",
      detail: err.message,
    });
  }

  // Step 2: Update default variant price
  let updatedVariants = [];
  if (Array.isArray(variants) && variants.length > 0) {
    const defaultVariantId = createdProduct.variants?.nodes?.[0]?.id;

    const variantsInput = variants.map((v, i) => ({
      ...(i === 0 && defaultVariantId ? { id: defaultVariantId } : {}),
      price: String(v.price ?? "0.00"),
      ...(v.compareAtPrice && { compareAtPrice: String(v.compareAtPrice) }),
      ...(v.sku && { sku: v.sku }),
      inventoryItem: { tracked: true },
    }));

    try {
      const data = await shopifyAdminGraphql(
        `
        mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
          productVariantsBulkUpdate(productId: $productId, variants: $variants) {
            productVariants {
              id title price compareAtPrice sku inventoryQuantity
              selectedOptions { name value }
            }
            userErrors { field message }
          }
        }
      `,
        { productId: createdProduct.id, variants: variantsInput },
      );

      if (data.productVariantsBulkUpdate.userErrors.length > 0) {
        return res.status(422).json({
          ok: false,
          message: "Variant update failed",
          detail: data.productVariantsBulkUpdate.userErrors,
          product: createdProduct,
        });
      }

      updatedVariants = data.productVariantsBulkUpdate.productVariants;
    } catch (err) {
      console.error("Variant update error:", err.message);
      return res.status(500).json({
        ok: false,
        message: "Product created but variant update failed",
        detail: err.message,
      });
    }
  }

  // Step 3: Set inventory to 10 units
  const inventoryItemId =
    createdProduct.variants?.nodes?.[0]?.inventoryItem?.id;
  const locationId = await getProductLocationId();

  if (inventoryItemId && locationId) {
    try {
      const invData = await shopifyAdminGraphql(
        `
        mutation SetVariantInventory($inventoryItemId: ID!, $locationId: ID!, $quantity: Int!, $idempotencyKey: String!) {
          inventorySetQuantities(
            input: {
              name: "available"
              reason: "correction"
              referenceDocumentUri: "gid://your-app/InitialStock/1"
              quantities: [{
                inventoryItemId: $inventoryItemId
                locationId: $locationId
                quantity: $quantity
                changeFromQuantity: null
              }]
            }
          ) @idempotent(key: $idempotencyKey) {
            inventoryAdjustmentGroup { id reason changes { name delta quantityAfterChange } }
            userErrors { code field message }
          }
        }
      `,
        {
          inventoryItemId,
          locationId,
          quantity: parseInt(quantity, 10),
          idempotencyKey: `set-inventory-${inventoryItemId}-${Date.now()}`,
        },
      );

      if (invData.inventorySetQuantities.userErrors?.length > 0) {
        console.warn(
          "Inventory set warnings:",
          invData.inventorySetQuantities.userErrors,
        );
      }
    } catch (err) {
      console.error("Inventory set error:", err.message);
    }
  }

  // Step 4: Publish to all channels (skipped for hidden, order-only products)
  let onlineStoreUrl = createdProduct.onlineStoreUrl ?? null;
  if (publish) {
    try {
      const publicationInputs = await getProductPublicationInputs();
      if (publicationInputs.length > 0) {
        const pubData = await shopifyAdminGraphql(
          `
          mutation PublishProductToAllPublications($productId: ID!, $inputs: [PublicationInput!]!) {
            publishablePublish(id: $productId, input: $inputs) {
              publishable {
                ... on Product { id onlineStoreUrl }
              }
              userErrors { field message }
            }
          }
        `,
          { productId: createdProduct.id, inputs: publicationInputs },
        );

        const published = pubData.publishablePublish;
        if (published.userErrors?.length > 0) {
          console.warn("Publish warnings:", published.userErrors);
        } else {
          onlineStoreUrl =
            published.publishable?.onlineStoreUrl ?? onlineStoreUrl;
        }
      }
    } catch (err) {
      console.error("Publish error:", err.message);
    }
  }

  const { variants: _v, ...productData } = createdProduct;
  return res.status(201).json({
    ok: true,
    product: { ...productData, onlineStoreUrl },
    variants: updatedVariants,
  });
});

// ── DELETE /api/shopify/products/:id ─────────────────────────────────────────
app.delete("/api/shopify/products/:id", async (req, res) => {
  const id = req.params.id.startsWith("gid://")
    ? req.params.id
    : `gid://shopify/Product/${req.params.id}`;

  try {
    const data = await shopifyAdminGraphql(
      `
      mutation productDelete($id: ID!) {
        productDelete(input: { id: $id }) {
          deletedProductId
          userErrors { field message }
        }
      }
    `,
      { id },
    );

    if (data.productDelete.userErrors.length > 0) {
      return res.status(422).json({
        ok: false,
        message: "Failed to delete product",
        detail: data.productDelete.userErrors,
      });
    }

    return res.json({
      ok: true,
      deletedProductId: data.productDelete.deletedProductId,
    });
  } catch (err) {
    console.error("Product delete error:", err.message);
    return res.status(500).json({
      ok: false,
      message: "Failed to delete product",
      detail: err.message,
    });
  }
});

// ── GET /api/shopify/orders/fees ─────────────────────────────────────────────
// Fetches every order from the store along with its Shopify Payments
// transaction fees, and returns the total/fee/net breakdown per order.
// Query params:
//   limit  — max number of orders to return (default: all)
//   format — "csv" to get a downloadable CSV instead of JSON
const ORDERS_WITH_FEES_QUERY = `
  query OrdersWithFees($first: Int!, $after: String) {
    orders(first: $first, after: $after, sortKey: CREATED_AT, reverse: true) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          createdAt
          displayFinancialStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          transactions {
            id
            kind
            status
            amountSet { shopMoney { amount currencyCode } }
            fees {
              amount { amount currencyCode }
              type
              flatFeeName
              rateName
            }
          }
        }
      }
    }
  }
`;

function csvEscape(value) {
  const str = String(value ?? "");
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// Fetch fee data from the Shopify Payments REST balance transactions API.
// GraphQL transaction.fees[] is empty for most Shopify Payments orders;
// the REST endpoint is the authoritative source.
// Returns { fee, net } or null if not found / not a Shopify Payments order.
async function fetchRestBalanceFee(numericOrderId, orderDate) {
  if (!SHOP_DOMAIN || !SHOPIFY_ADMIN_ACCESS_TOKEN) return null;
  try {
    const d = new Date(orderDate);
    const dateMin = new Date(d.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const dateMax = new Date(d.getTime() + 24 * 60 * 60 * 1000).toISOString();
    const url =
      `https://${SHOP_DOMAIN}/admin/api/${SHOPIFY_API_VERSION}` +
      `/shopify_payments/balance/transactions.json` +
      `?source_type=charge&date_min=${encodeURIComponent(dateMin)}&date_max=${encodeURIComponent(dateMax)}&limit=250`;
    const resp = await fetch(url, {
      headers: { "X-Shopify-Access-Token": SHOPIFY_ADMIN_ACCESS_TOKEN },
    });
    if (!resp.ok) return null;
    const { transactions = [] } = await resp.json();
    const match = transactions.find(
      (t) => String(t.source_order_id) === String(numericOrderId),
    );
    return match
      ? { fee: parseFloat(match.fee), net: parseFloat(match.net) }
      : null;
  } catch {
    return null;
  }
}

function summarizeOrderFees(order, restFee = null) {
  let totalFees = 0;
  const feeNames = [];
  for (const tx of order.transactions || []) {
    // Only count fees on successful sale/capture transactions
    if (
      tx.status !== "SUCCESS" ||
      (tx.kind !== "SALE" && tx.kind !== "CAPTURE")
    ) {
      continue;
    }
    for (const fee of tx.fees || []) {
      totalFees += parseFloat(fee.amount.amount);
      feeNames.push(fee.flatFeeName || fee.rateName || fee.type);
    }
  }

  // Fall back to REST balance transaction fee when GraphQL returns nothing
  const feeSource =
    totalFees === 0 && restFee ? "shopify_payments_rest" : "graphql";
  if (totalFees === 0 && restFee) {
    totalFees = restFee.fee;
  }

  const orderTotal = parseFloat(order.totalPriceSet.shopMoney.amount);
  return {
    orderName: order.name,
    orderId: order.id,
    createdAt: order.createdAt,
    financialStatus: order.displayFinancialStatus,
    orderTotal,
    totalFees: Number(totalFees.toFixed(2)),
    netAmount: Number((orderTotal - totalFees).toFixed(2)),
    currency: order.totalPriceSet.shopMoney.currencyCode,
    feeBreakdown: feeNames.join(" | ") || (restFee ? "Shopify Payments" : ""),
    feeSource,
  };
}

// ── GET /api/shopify/orders/fees (bulk) ──────────────────────────────────────
// Registered BEFORE /:orderId/fees so Express doesn't swallow "fees" as a param.
app.get("/api/shopify/orders/fees", async (req, res) => {
  try {
    const limit = Number(req.query.limit) || Infinity;
    const format = String(req.query.format || "json").toLowerCase();

    let after = null;
    let hasNextPage = true;
    const orders = [];

    while (hasNextPage && orders.length < limit) {
      const pageSize = Math.min(50, limit - orders.length) || 50;
      const data = await shopifyAdminGraphql(ORDERS_WITH_FEES_QUERY, {
        first: pageSize,
        after,
      });
      const { edges, pageInfo } = data.orders;
      for (const { node } of edges) orders.push(node);
      hasNextPage = pageInfo.hasNextPage;
      after = pageInfo.endCursor;
    }

    // For orders where GraphQL returned no fees, fall back to REST in parallel
    const rows = await Promise.all(
      orders.map(async (order) => {
        const graphqlRow = summarizeOrderFees(order);
        if (graphqlRow.totalFees === 0) {
          const numericId = order.id.split("/").pop();
          const restFee = await fetchRestBalanceFee(numericId, order.createdAt);
          if (restFee) return summarizeOrderFees(order, restFee);
        }
        return graphqlRow;
      }),
    );
    const summary = {
      orderCount: rows.length,
      totalSales: Number(
        rows.reduce((sum, r) => sum + r.orderTotal, 0).toFixed(2),
      ),
      totalFees: Number(
        rows.reduce((sum, r) => sum + r.totalFees, 0).toFixed(2),
      ),
      totalNet: Number(
        rows.reduce((sum, r) => sum + r.netAmount, 0).toFixed(2),
      ),
    };

    if (format === "csv") {
      const header = [
        "Order",
        "Order ID",
        "Created At",
        "Financial Status",
        "Order Total",
        "Shopify Fee",
        "Net Amount",
        "Currency",
        "Fee Breakdown",
      ];
      const lines = [header.join(",")];
      for (const r of rows) {
        lines.push(
          [
            r.orderName,
            r.orderId,
            r.createdAt,
            r.financialStatus,
            r.orderTotal,
            r.totalFees,
            r.netAmount,
            r.currency,
            r.feeBreakdown,
          ]
            .map(csvEscape)
            .join(","),
        );
      }
      res.set("Content-Type", "text/csv");
      res.set(
        "Content-Disposition",
        "attachment; filename=orders-with-fees.csv",
      );
      return res.send(lines.join("\n"));
    }

    return res.json({ ok: true, summary, orders: rows });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to fetch orders and fees.",
    });
  }
});

// ── GET /api/shopify/orders/:orderId/fees ────────────────────────────────────
// Returns the transaction fee breakdown for a single order.
// orderId can be a numeric ID or full GID (gid://shopify/Order/123).
app.get("/api/shopify/orders/:orderId/fees", async (req, res) => {
  const { orderId } = req.params;

  const gid = orderId.startsWith("gid://")
    ? orderId
    : `gid://shopify/Order/${orderId}`;

  try {
    const query = `
      query OrderFees($id: ID!) {
        order(id: $id) {
          id
          name
          createdAt
          displayFinancialStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          transactions {
            id
            kind
            status
            amountSet { shopMoney { amount currencyCode } }
            fees {
              amount { amount currencyCode }
              type
              flatFeeName
              rateName
            }
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(query, { id: gid });

    if (!data.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${orderId} not found.` });
    }

    const graphqlRow = summarizeOrderFees(data.order);

    // If GraphQL returned no fees, fall back to Shopify Payments REST API
    if (graphqlRow.totalFees === 0) {
      const numericId = data.order.id.split("/").pop();
      const restFee = await fetchRestBalanceFee(
        numericId,
        data.order.createdAt,
      );
      if (restFee) {
        return res.json({
          ok: true,
          order: summarizeOrderFees(data.order, restFee),
        });
      }
    }

    return res.json({ ok: true, order: graphqlRow });
  } catch (error) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to fetch order fees.",
    });
  }
});

// ── Refunds ──────────────────────────────────────────────────────────────────
// The REST refund endpoints are legacy, so these routes accept the classic
// REST-shaped `refund` body (refund_line_items, refund_shipping_lines,
// refund_duties, transactions, restock, note) and translate it to the GraphQL
// refundCreate mutation. camelCase keys are accepted as well.

const REFUND_RESTOCK_TYPES = new Set([
  "NO_RESTOCK",
  "CANCEL",
  "RETURN",
  "LEGACY_RESTOCK",
]);
const REFUND_DUTY_TYPES = new Set(["FULL", "PROPORTIONAL"]);

function toGid(type, value) {
  const str = String(value ?? "").trim();
  if (!str) return null;
  if (str.startsWith("gid://")) return str;
  return `gid://shopify/${type}/${str.split("/").pop()}`;
}

// REST sends restock_type as "return"/"no_restock"/…; the top-level `restock`
// flag is the fallback for line items that don't specify one.
function normalizeRestockType(value, restockFallback) {
  if (value == null || value === "") {
    return restockFallback ? "RETURN" : "NO_RESTOCK";
  }
  const upper = String(value).toUpperCase();
  return REFUND_RESTOCK_TYPES.has(upper) ? upper : "NO_RESTOCK";
}

function buildRefundLineItems(body) {
  const raw = body.refund_line_items || body.refundLineItems || [];
  if (!Array.isArray(raw)) return [];
  const restockFallback = body.restock === true;

  return raw
    .map((item) => {
      const lineItemId = toGid(
        "LineItem",
        item.line_item_id ?? item.lineItemId ?? item.line_item?.id,
      );
      if (!lineItemId) return null;

      const quantity = Number(item.quantity);
      const entry = {
        lineItemId,
        quantity: Number.isFinite(quantity) && quantity > 0 ? quantity : 1,
        restockType: normalizeRestockType(
          item.restock_type ?? item.restockType,
          restockFallback,
        ),
      };

      const locationId = toGid(
        "Location",
        item.location_id ?? item.locationId,
      );
      // Shopify rejects a locationId unless the line is actually restocked.
      if (locationId && entry.restockType !== "NO_RESTOCK") {
        entry.locationId = locationId;
      }
      return entry;
    })
    .filter(Boolean);
}

function buildRefundDuties(body) {
  const raw = body.refund_duties || body.refundDuties || [];
  if (!Array.isArray(raw)) return [];

  return raw
    .map((duty) => {
      const dutyId = toGid("Duty", duty.duty_id ?? duty.dutyId);
      if (!dutyId) return null;
      const type = String(
        duty.refund_type ?? duty.refundType ?? "FULL",
      ).toUpperCase();
      return {
        dutyId,
        refundType: REFUND_DUTY_TYPES.has(type) ? type : "FULL",
      };
    })
    .filter(Boolean);
}

// GraphQL takes a single shipping amount (or fullRefund), whereas REST sends a
// refund_shipping_lines array — sum it when no explicit amount is given.
function buildShippingRefund(body) {
  const shipping = body.shipping || {};
  if (shipping.full_refund === true || shipping.fullRefund === true) {
    return { fullRefund: true };
  }

  const explicit = shipping.amount ?? body.shipping_amount ?? null;
  if (explicit != null && explicit !== "") {
    const amount = Number(explicit);
    if (Number.isFinite(amount)) return { amount: amount.toFixed(2) };
  }

  const lines = body.refund_shipping_lines || body.refundShippingLines || [];
  if (!Array.isArray(lines) || lines.length === 0) return null;

  const total = lines.reduce((sum, line) => {
    const set = line.subtotal_amount_set || line.subtotalAmountSet || {};
    const money = set.presentment_money || set.presentmentMoney || {};
    const value = Number(money.amount ?? line.subtotal_amount ?? 0);
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);

  return total > 0 ? { amount: total.toFixed(2) } : null;
}

const SUGGESTED_REFUND_QUERY = `
  query SuggestedRefund(
    $id: ID!
    $refundLineItems: [RefundLineItemInput!]
    $refundDuties: [RefundDutyInput!]
    $refundShipping: Boolean
    $shippingAmount: Money
  ) {
    order(id: $id) {
      id
      name
      currencyCode
      suggestedRefund(
        refundLineItems: $refundLineItems
        refundDuties: $refundDuties
        refundShipping: $refundShipping
        shippingAmount: $shippingAmount
      ) {
        amountSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        maximumRefundableSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        subtotalSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        totalTaxSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        totalDutiesSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        shipping {
          amountSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          maximumRefundableSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          taxSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        }
        refundLineItems {
          quantity
          restockType
          lineItem { id name }
          subtotalSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          totalTaxSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
        }
        suggestedTransactions {
          gateway
          accountNumber
          amountSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          maximumRefundableSet { presentmentMoney { amount currencyCode } }
          parentTransaction { id }
        }
      }
    }
  }
`;

const REFUND_FIELDS = `
  id
  createdAt
  note
  totalRefundedSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
  refundLineItems(first: 100) {
    nodes {
      quantity
      restockType
      lineItem { id name }
      subtotalSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
      totalTaxSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
    }
  }
  transactions(first: 50) {
    nodes {
      id
      kind
      status
      gateway
      amountSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
    }
  }
`;

// Resolves the transactions to refund against. When the caller supplies none we
// fall back to Shopify's suggested transactions so the money actually moves.
function buildRefundTransactions(body, orderGid, suggested) {
  const raw = body.transactions || [];
  if (Array.isArray(raw) && raw.length > 0) {
    return raw
      .map((tx) => {
        const amount = Number(tx.amount);
        if (!Number.isFinite(amount) || amount <= 0) return null;
        const entry = {
          orderId: orderGid,
          gateway: String(tx.gateway || "").trim(),
          kind: "REFUND",
          amount: amount.toFixed(2),
        };
        const parentId = toGid(
          "OrderTransaction",
          tx.parent_id ?? tx.parentId ?? tx.parent_transaction_id,
        );
        if (parentId) entry.parentId = parentId;
        return entry.gateway ? entry : null;
      })
      .filter(Boolean);
  }

  const suggestedTransactions = suggested?.suggestedTransactions || [];
  return suggestedTransactions
    .map((tx) => {
      const amount = Number(tx.amountSet?.presentmentMoney?.amount ?? 0);
      if (!Number.isFinite(amount) || amount <= 0) return null;
      const entry = {
        orderId: orderGid,
        gateway: tx.gateway,
        kind: "REFUND",
        amount: amount.toFixed(2),
      };
      if (tx.parentTransaction?.id) entry.parentId = tx.parentTransaction.id;
      return entry;
    })
    .filter(Boolean);
}

// ── POST /api/shopify/orders/:orderId/refunds/calculate ──────────────────────
// Dry run: returns Shopify's suggested refund (amounts, taxes, shipping and the
// transactions it would use) without creating anything.
app.post("/api/shopify/orders/:orderId/refunds/calculate", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  try {
    const body = req.body || {};
    const shipping = buildShippingRefund(body);
    const data = await shopifyAdminGraphql(SUGGESTED_REFUND_QUERY, {
      id: orderGid,
      refundLineItems: buildRefundLineItems(body),
      refundDuties: buildRefundDuties(body),
      refundShipping: shipping?.fullRefund === true ? true : null,
      shippingAmount: shipping?.amount ?? null,
    });

    if (!data.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${req.params.orderId} not found.` });
    }

    return res.json({
      ok: true,
      order: {
        id: data.order.id,
        name: data.order.name,
        currency: data.order.currencyCode,
      },
      suggestedRefund: data.order.suggestedRefund,
    });
  } catch (error) {
    console.error("[REFUND_CALCULATE]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to calculate refund.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/refunds ────────────────────────────────
// Creates a refund. Accepts the REST refund body shape; `transactions` is
// optional — omit it to refund the suggested amount to the original payment.
app.post("/api/shopify/orders/:orderId/refunds", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  const body = req.body || {};
  const refundLineItems = buildRefundLineItems(body);
  const refundDuties = buildRefundDuties(body);
  const shipping = buildShippingRefund(body);
  const hasTransactions =
    Array.isArray(body.transactions) && body.transactions.length > 0;

  if (
    refundLineItems.length === 0 &&
    refundDuties.length === 0 &&
    !shipping &&
    !hasTransactions
  ) {
    return res.status(400).json({
      ok: false,
      message:
        "Nothing to refund. Provide refund_line_items, refund_shipping_lines/shipping, refund_duties or transactions.",
    });
  }

  try {
    // Always ask Shopify what it suggests: it gives us the parent transactions
    // when the caller didn't supply any, and lets us reject over-refunds early.
    const suggestedData = await shopifyAdminGraphql(SUGGESTED_REFUND_QUERY, {
      id: orderGid,
      refundLineItems,
      refundDuties,
      refundShipping: shipping?.fullRefund === true ? true : null,
      shippingAmount: shipping?.amount ?? null,
    });

    if (!suggestedData.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${req.params.orderId} not found.` });
    }

    const suggested = suggestedData.order.suggestedRefund;
    const transactions = buildRefundTransactions(body, orderGid, suggested);

    if (transactions.length === 0) {
      return res.status(400).json({
        ok: false,
        message:
          "No refundable transactions found for this order. Pass `transactions` explicitly if the order was paid outside Shopify.",
      });
    }

    const maximumRefundable = Number(
      suggested?.maximumRefundableSet?.presentmentMoney?.amount ?? 0,
    );
    const requested = transactions.reduce(
      (sum, tx) => sum + Number(tx.amount),
      0,
    );
    if (maximumRefundable > 0 && requested > maximumRefundable + 0.001) {
      return res.status(400).json({
        ok: false,
        message: `Requested refund ${requested.toFixed(2)} exceeds the maximum refundable ${maximumRefundable.toFixed(2)}.`,
      });
    }

    const input = {
      orderId: orderGid,
      transactions,
      notify: body.notify === true,
    };
    if (body.note) input.note = String(body.note);
    if (refundLineItems.length) input.refundLineItems = refundLineItems;
    if (refundDuties.length) input.refundDuties = refundDuties;
    if (shipping) input.shipping = shipping;

    const currency =
      body.currency ||
      suggested?.amountSet?.presentmentMoney?.currencyCode ||
      null;
    if (currency) input.currency = String(currency).toUpperCase();

    const mutation = `
      mutation RefundCreate($input: RefundInput!) {
        refundCreate(input: $input) {
          refund { ${REFUND_FIELDS} }
          order {
            id
            name
            displayFinancialStatus
            totalRefundedSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          }
          userErrors { field message }
        }
      }
    `;

    const data = await shopifyAdminGraphql(mutation, { input });
    const result = data.refundCreate;
    const userErrors = result?.userErrors || [];

    if (userErrors.length) {
      return res.status(422).json({
        ok: false,
        message: userErrors.map((e) => e.message).join(" | "),
        userErrors,
      });
    }

    return res.status(201).json({
      ok: true,
      refund: result.refund,
      order: result.order,
    });
  } catch (error) {
    console.error("[REFUND_CREATE]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to create refund.",
    });
  }
});

// ── GET /api/shopify/orders/:orderId/refunds ─────────────────────────────────
app.get("/api/shopify/orders/:orderId/refunds", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  try {
    const first = Math.min(Number(req.query.limit) || 50, 250);
    const query = `
      query OrderRefunds($id: ID!, $first: Int!) {
        order(id: $id) {
          id
          name
          displayFinancialStatus
          totalRefundedSet { shopMoney { amount currencyCode } presentmentMoney { amount currencyCode } }
          refunds(first: $first) { ${REFUND_FIELDS} }
        }
      }
    `;

    const data = await shopifyAdminGraphql(query, { id: orderGid, first });
    if (!data.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${req.params.orderId} not found.` });
    }

    return res.json({
      ok: true,
      order: {
        id: data.order.id,
        name: data.order.name,
        financialStatus: data.order.displayFinancialStatus,
        totalRefunded: data.order.totalRefundedSet,
      },
      refunds: data.order.refunds || [],
    });
  } catch (error) {
    console.error("[REFUND_LIST]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to fetch refunds.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/tracking ───────────────────────────────
// Adds tracking to an order's fulfillment. Body: { trackingNumber, carrier,
// trackingUrl?, notifyCustomer? (default false), fulfillmentId? }. Without fulfillmentId the
// order's latest fulfillment is used; if the order has none yet, its open
// fulfillment orders are fulfilled with the tracking attached.
app.post("/api/shopify/orders/:orderId/tracking", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  const body = req.body || {};
  const trackingNumber = String(
    body.trackingNumber ?? body.tracking_number ?? "",
  ).trim();
  const carrier = String(body.carrier ?? body.company ?? "").trim();
  const trackingUrl =
    String(body.trackingUrl ?? body.tracking_url ?? "").trim() || null;
  // Caller decides per request; anything other than an explicit true/"true"
  // means no email, so customers are never notified by accident.
  const notifyRaw = body.notifyCustomer ?? body.notify_customer;
  const notifyCustomer = notifyRaw === true || notifyRaw === "true";

  if (!trackingNumber || !carrier) {
    return res.status(400).json({
      ok: false,
      message: "trackingNumber and carrier are required.",
    });
  }

  const TRACKING_FIELDS = `
    id
    status
    trackingInfo { number company url }
  `;

  try {
    let fulfillmentGid = body.fulfillmentId
      ? toGid("Fulfillment", body.fulfillmentId)
      : null;

    const orderData = await shopifyAdminGraphql(
      `
      query OrderFulfillments($id: ID!) {
        order(id: $id) {
          id
          name
          fulfillments(first: 10) { id status }
          fulfillmentOrders(first: 25) {
            nodes { id status }
          }
        }
      }
    `,
      { id: orderGid },
    );

    if (!orderData.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${req.params.orderId} not found.` });
    }

    if (!fulfillmentGid) {
      const active = (orderData.order.fulfillments || []).filter(
        (f) => f.status !== "CANCELLED",
      );
      fulfillmentGid = active.length ? active[active.length - 1].id : null;
    }

    const trackingInfoInput = {
      number: trackingNumber,
      company: carrier,
      ...(trackingUrl ? { url: trackingUrl } : {}),
    };

    // Existing fulfillment → update its tracking.
    if (fulfillmentGid) {
      const data = await shopifyAdminGraphql(
        `
        mutation FulfillmentAddTracking(
          $fulfillmentId: ID!
          $trackingInfoInput: FulfillmentTrackingInput!
          $notifyCustomer: Boolean
        ) {
          fulfillmentTrackingInfoUpdate(
            fulfillmentId: $fulfillmentId
            trackingInfoInput: $trackingInfoInput
            notifyCustomer: $notifyCustomer
          ) {
            fulfillment { ${TRACKING_FIELDS} }
            userErrors { field message }
          }
        }
      `,
        { fulfillmentId: fulfillmentGid, trackingInfoInput, notifyCustomer },
      );
      const result = data.fulfillmentTrackingInfoUpdate;
      const userErrors = result?.userErrors || [];
      if (userErrors.length) {
        return res.status(422).json({
          ok: false,
          message: userErrors.map((e) => e.message).join(" | "),
          userErrors,
        });
      }
      return res.json({ ok: true, fulfillment: result.fulfillment });
    }

    // No fulfillment yet → fulfill the open fulfillment orders with tracking.
    const openFulfillmentOrders = (
      orderData.order.fulfillmentOrders?.nodes || []
    ).filter((fo) => fo.status === "OPEN" || fo.status === "IN_PROGRESS");

    if (!openFulfillmentOrders.length) {
      return res.status(409).json({
        ok: false,
        message: "Order has no fulfillment or open fulfillment order to attach tracking to.",
      });
    }

    const data = await shopifyAdminGraphql(
      `
      mutation FulfillmentCreateWithTracking($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { ${TRACKING_FIELDS} }
          userErrors { field message }
        }
      }
    `,
      {
        fulfillment: {
          notifyCustomer,
          trackingInfo: trackingInfoInput,
          lineItemsByFulfillmentOrder: openFulfillmentOrders.map((fo) => ({
            fulfillmentOrderId: fo.id,
          })),
        },
      },
    );
    const result = data.fulfillmentCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(422).json({
        ok: false,
        message: userErrors.map((e) => e.message).join(" | "),
        userErrors,
      });
    }
    return res.status(201).json({ ok: true, fulfillment: result.fulfillment });
  } catch (error) {
    console.error("[ORDER_TRACKING]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to add tracking.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/fulfill ────────────────────────────────
// Marks an order as fulfilled. Body: { notifyCustomer? (default false),
// fulfillmentOrderId? }. Without fulfillmentOrderId every open fulfillment
// order is fulfilled. Shopify requires one fulfillmentCreate per location, so
// fulfillment orders are grouped by their assigned location.
app.post("/api/shopify/orders/:orderId/fulfill", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  const body = req.body || {};
  const notifyRaw = body.notifyCustomer ?? body.notify_customer;
  const notifyCustomer = notifyRaw === true || notifyRaw === "true";
  const onlyFulfillmentOrderGid = body.fulfillmentOrderId
    ? toGid("FulfillmentOrder", body.fulfillmentOrderId)
    : null;

  try {
    const orderData = await shopifyAdminGraphql(
      `
      query OrderFulfillmentOrders($id: ID!) {
        order(id: $id) {
          id
          name
          displayFulfillmentStatus
          fulfillmentOrders(first: 25) {
            nodes {
              id
              status
              assignedLocation { location { id } }
            }
          }
        }
      }
    `,
      { id: orderGid },
    );

    if (!orderData.order) {
      return res
        .status(404)
        .json({ ok: false, message: `Order ${req.params.orderId} not found.` });
    }

    let targets = (orderData.order.fulfillmentOrders?.nodes || []).filter(
      (fo) => fo.status === "OPEN" || fo.status === "IN_PROGRESS",
    );
    if (onlyFulfillmentOrderGid) {
      targets = targets.filter((fo) => fo.id === onlyFulfillmentOrderGid);
    }

    if (!targets.length) {
      return res.status(409).json({
        ok: false,
        message: onlyFulfillmentOrderGid
          ? "That fulfillment order is not open."
          : "Order has no open fulfillment orders (it may already be fulfilled).",
        fulfillmentStatus: orderData.order.displayFulfillmentStatus,
      });
    }

    const byLocation = new Map();
    for (const fo of targets) {
      const key = fo.assignedLocation?.location?.id || "none";
      if (!byLocation.has(key)) byLocation.set(key, []);
      byLocation.get(key).push(fo.id);
    }

    const mutation = `
      mutation FulfillOrder($fulfillment: FulfillmentInput!) {
        fulfillmentCreate(fulfillment: $fulfillment) {
          fulfillment { id status }
          userErrors { field message }
        }
      }
    `;

    const fulfillments = [];
    for (const ids of byLocation.values()) {
      const data = await shopifyAdminGraphql(mutation, {
        fulfillment: {
          notifyCustomer,
          lineItemsByFulfillmentOrder: ids.map((fulfillmentOrderId) => ({
            fulfillmentOrderId,
          })),
        },
      });
      const result = data.fulfillmentCreate;
      const userErrors = result?.userErrors || [];
      if (userErrors.length) {
        return res.status(422).json({
          ok: false,
          message: userErrors.map((e) => e.message).join(" | "),
          userErrors,
          fulfillments,
        });
      }
      fulfillments.push(result.fulfillment);
    }

    return res.status(201).json({ ok: true, fulfillments });
  } catch (error) {
    console.error("[ORDER_FULFILL]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to mark order as fulfilled.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/delivered ──────────────────────────────
// Marks an order's fulfillment as delivered by adding a DELIVERED fulfillment
// event. Body: { fulfillmentId? } — defaults to the latest non-cancelled
// fulfillment. Shopify sends its own "delivered" email for this event based on
// the shop's notification settings, so there is no notify flag here.
app.post("/api/shopify/orders/:orderId/delivered", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  try {
    let fulfillmentGid = req.body?.fulfillmentId
      ? toGid("Fulfillment", req.body.fulfillmentId)
      : null;

    if (!fulfillmentGid) {
      const orderData = await shopifyAdminGraphql(
        `
        query OrderFulfillmentsForDelivery($id: ID!) {
          order(id: $id) {
            id
            fulfillments(first: 10) { id status }
          }
        }
      `,
        { id: orderGid },
      );

      if (!orderData.order) {
        return res.status(404).json({
          ok: false,
          message: `Order ${req.params.orderId} not found.`,
        });
      }

      const active = (orderData.order.fulfillments || []).filter(
        (f) => f.status !== "CANCELLED",
      );
      fulfillmentGid = active.length ? active[active.length - 1].id : null;
    }

    if (!fulfillmentGid) {
      return res.status(409).json({
        ok: false,
        message: "Order has no fulfillment to mark as delivered.",
      });
    }

    const data = await shopifyAdminGraphql(
      `
      mutation FulfillmentMarkDelivered($fulfillmentEvent: FulfillmentEventInput!) {
        fulfillmentEventCreate(fulfillmentEvent: $fulfillmentEvent) {
          fulfillmentEvent { id status happenedAt }
          userErrors { field message }
        }
      }
    `,
      {
        fulfillmentEvent: {
          fulfillmentId: fulfillmentGid,
          status: "DELIVERED",
          message: "Shipment delivered",
        },
      },
    );

    const result = data.fulfillmentEventCreate;
    const userErrors = result?.userErrors || [];
    if (userErrors.length) {
      return res.status(422).json({
        ok: false,
        message: userErrors.map((e) => e.message).join(" | "),
        userErrors,
      });
    }

    return res.status(201).json({
      ok: true,
      fulfillmentId: fulfillmentGid,
      event: result.fulfillmentEvent,
    });
  } catch (error) {
    console.error("[ORDER_DELIVERED]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to mark order as delivered.",
    });
  }
});

// ── POST /api/shopify/orders/:orderId/cancel-fulfillment ─────────────────────
// Unfulfills an order by cancelling its fulfillments, which reopens the
// fulfillment orders. Body: { fulfillmentId? } — without it every
// non-cancelled fulfillment on the order is cancelled.
app.post("/api/shopify/orders/:orderId/cancel-fulfillment", async (req, res) => {
  const orderGid = toGid("Order", req.params.orderId);
  if (!orderGid) {
    return res
      .status(400)
      .json({ ok: false, message: "orderId is required." });
  }

  try {
    let targets = [];
    if (req.body?.fulfillmentId) {
      targets = [toGid("Fulfillment", req.body.fulfillmentId)];
    } else {
      const orderData = await shopifyAdminGraphql(
        `
        query OrderFulfillmentsForCancel($id: ID!) {
          order(id: $id) {
            id
            fulfillments(first: 25) { id status }
          }
        }
      `,
        { id: orderGid },
      );

      if (!orderData.order) {
        return res.status(404).json({
          ok: false,
          message: `Order ${req.params.orderId} not found.`,
        });
      }

      targets = (orderData.order.fulfillments || [])
        .filter((f) => f.status !== "CANCELLED")
        .map((f) => f.id);
    }

    if (!targets.length) {
      return res.status(409).json({
        ok: false,
        message: "Order has no active fulfillment to cancel.",
      });
    }

    const mutation = `
      mutation CancelFulfillment($id: ID!) {
        fulfillmentCancel(id: $id) {
          fulfillment { id status }
          userErrors { field message }
        }
      }
    `;

    const cancelled = [];
    for (const id of targets) {
      const data = await shopifyAdminGraphql(mutation, { id });
      const result = data.fulfillmentCancel;
      const userErrors = result?.userErrors || [];
      if (userErrors.length) {
        return res.status(422).json({
          ok: false,
          message: userErrors.map((e) => e.message).join(" | "),
          userErrors,
          cancelled,
        });
      }
      cancelled.push(result.fulfillment);
    }

    return res.json({ ok: true, cancelled });
  } catch (error) {
    console.error("[ORDER_CANCEL_FULFILLMENT]", error?.message);
    return res.status(500).json({
      ok: false,
      message: error?.message || "Failed to cancel fulfillment.",
    });
  }
});

// ── POST /api/queue/deliver ───────────────────────────────────────────────────
// QStash calls this endpoint to retry a failed form submission.
// We verify the QStash signature, attempt delivery, and re-publish to QStash
// on failure with a longer delay (our own backoff chain). Always returns 200
// so QStash does not retry on its own — we control the full retry schedule.
app.post(
  "/api/queue/deliver",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["upstash-signature"];
    const rawBody =
      req.body instanceof Buffer
        ? req.body.toString()
        : JSON.stringify(req.body);

    try {
      await getQStashReceiver().verify({ signature, body: rawBody });
    } catch (_err) {
      return res
        .status(401)
        .json({ ok: false, message: "Invalid QStash signature." });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (_err) {
      return res.status(400).json({ ok: false, message: "Invalid JSON body." });
    }

    const { store, payload, submissionId, attempt } = parsed;
    if (!store || !payload || !submissionId || !attempt) {
      return res
        .status(400)
        .json({ ok: false, message: "Missing required fields." });
    }

    try {
      const result = await handleDelivery({
        store,
        payload,
        submissionId,
        attempt,
      });
      return res.json({ ok: true, ...result });
    } catch (error) {
      console.error("[QUEUE_DELIVER] Unexpected error:", error?.message);
      return res.status(200).json({ ok: false, message: error?.message });
    }
  },
);

app.use((error, _req, res, next) => {
  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    return res.status(400).json({
      ok: false,
      message:
        "Invalid JSON body. Please send valid JSON with Content-Type: application/json.",
    });
  }
  return next(error);
});

// ── GET /api/shopify/products/images ─────────────────────────────────────────
// Fetch featured images for a list of numeric Shopify product IDs.
// Query param: productIds=123,456,789
// Returns: { images: { "123": "https://cdn...", "456": null, ... } }
app.get("/api/shopify/products/images", async (req, res) => {
  try {
    const raw = String(req.query.productIds || "").trim();
    if (!raw) {
      return res.status(400).json({ ok: false, message: "productIds query param is required." });
    }

    const numericIds = raw
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^\d+$/.test(id));

    if (numericIds.length === 0) {
      return res.status(400).json({ ok: false, message: "No valid numeric product IDs provided." });
    }

    const gids = numericIds.map((id) => `gid://shopify/Product/${id}`);

    const query = `
      query GetProductImages($ids: [ID!]!) {
        nodes(ids: $ids) {
          ... on Product {
            id
            featuredImage { url }
            variants(first: 1) {
              nodes { id image { url } }
            }
          }
        }
      }
    `;

    const data = await shopifyAdminGraphql(query, { ids: gids });
    const nodes = data?.nodes || [];

    const images = {};
    for (const node of nodes) {
      if (!node?.id) continue;
      const numericId = node.id.split("/").pop();
      const url =
        node.featuredImage?.url ||
        node.variants?.nodes?.[0]?.image?.url ||
        null;
      images[numericId] = url;
    }

    // Fill nulls for any IDs that weren't returned
    for (const id of numericIds) {
      if (!(id in images)) images[id] = null;
    }

    return res.json({ ok: true, images });
  } catch (error) {
    console.error("[PRODUCT_IMAGES]", error?.message);
    return res.status(500).json({ ok: false, message: error?.message || "Failed to fetch product images." });
  }
});

app.listen(PORT, () => {
  console.log(`Quote API running on http://localhost:${PORT}`);
});
