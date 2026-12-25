export default {
  // =========================================================================
  // 1. HTTP HANDLER (Web UI + JSON API)
  // =========================================================================
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response(renderUI(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Get full dashboard state
    if (request.method === "GET" && url.pathname === "/api/state") {
      const [orders, config, menu, siteStatus] = await Promise.all([
        env.ORDERS_KV.get("scheduled_orders", { type: "json" }),
        env.ORDERS_KV.get("site_config", { type: "json" }),
        env.ORDERS_KV.get("cached_menu", { type: "json" }),
        env.ORDERS_KV.get("site_status", { type: "json" }),
      ]);

      let savedUsername = "";
      if (config?.encryptedCreds) {
        try {
          const creds = await decryptJson(config.encryptedCreds, env.ENCRYPTION_KEY);
          savedUsername = creds.username || "";
        } catch {
          // Ignore if ENCRYPTION_KEY changed
        }
      }

      let savedWebhookUrl = "";
      const hasWebhook = Boolean(config?.encryptedWebhook || config?.webhookUrl);
      if (hasWebhook) {
        try {
          savedWebhookUrl = await getSavedWebhookUrl(config, env.ENCRYPTION_KEY);
        } catch {
          // Ignore if ENCRYPTION_KEY changed
        }
      }

      return Response.json({
        orders: orders || [],
        hasCredentials: Boolean(config?.encryptedCreds),
        savedUsername,
        hasWebhook,
        maskedWebhookUrl: maskWebhookUrl(savedWebhookUrl),
        menu: normalizeMenu(menu),
        siteStatus: siteStatus || null,
      });
    }

    // Save encrypted credentials & webhook URL
    if (request.method === "POST" && url.pathname === "/api/settings") {
      try {
        const body = await request.json();
        const existing = (await env.ORDERS_KV.get("site_config", { type: "json" })) || {};

        if (body.username && body.password) {
          existing.encryptedCreds = await encryptJson(
            { username: body.username.trim(), password: body.password },
            env.ENCRYPTION_KEY
          );
        }
        if (body.clearWebhook === true) {
          delete existing.encryptedWebhook;
          delete existing.webhookUrl;
        } else if (typeof body.webhookUrl === "string" && body.webhookUrl.trim()) {
          const trimmedUrl = body.webhookUrl.trim();
          if (!/^https?:\/\//i.test(trimmedUrl)) {
            return Response.json(
              { ok: false, error: "Webhook URL must start with https:// or http://" },
              { status: 400 }
            );
          }
          existing.encryptedWebhook = await encryptJson({ url: trimmedUrl }, env.ENCRYPTION_KEY);
          delete existing.webhookUrl;
        }

        await env.ORDERS_KV.put("site_config", JSON.stringify(existing));
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // Test webhook (uses typed URL or falls back to saved URL)
    if (request.method === "POST" && url.pathname === "/api/webhook/test") {
      try {
        const body = await request.json().catch(() => ({}));
        await notify(
          env,
          "🔔 Test message from Tambeur Auto Orderer — your webhook is working!",
          body.webhookUrl?.trim(),
          true
        );
        return Response.json({ ok: true });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 400 });
      }
    }

    // Check Tambeur Service live status & vacation announcements
    if (request.method === "POST" && url.pathname === "/api/status/check") {
      try {
        const creds = await getDecryptedCreds(env);
        const siteStatus = await checkSiteStatus(creds);
        await env.ORDERS_KV.put("site_status", JSON.stringify(siteStatus));
        return Response.json({ ok: true, siteStatus });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 500 });
      }
    }

    // Scrape live menu from tambeurservice.be
    if (request.method === "POST" && url.pathname === "/api/menu/refresh") {
      try {
        const creds = await getDecryptedCreds(env);
        const { menu, siteStatus } = await fetchLiveMenu(creds);
        await Promise.all([
          env.ORDERS_KV.put("cached_menu", JSON.stringify(menu)),
          env.ORDERS_KV.put("site_status", JSON.stringify(siteStatus)),
        ]);
        return Response.json({ ok: true, menu, siteStatus });
      } catch (err) {
        if (err.siteStatus) {
          await env.ORDERS_KV.put("site_status", JSON.stringify(err.siteStatus));
        }
        return Response.json(
          { ok: false, error: err.message, siteStatus: err.siteStatus || null },
          { status: err.httpStatus || 500 }
        );
      }
    }

    // Add a new scheduled order (supports multiple items across sections)
    if (request.method === "POST" && url.pathname === "/api/orders") {
      try {
        const body = await request.json();
        if (!Array.isArray(body.items) || body.items.length === 0) {
          return Response.json({ ok: false, error: "Order must contain at least one item." }, { status: 400 });
        }

        const orders = (await env.ORDERS_KV.get("scheduled_orders", { type: "json" })) || [];
        const newOrder = {
          id: crypto.randomUUID(),
          targetDate: body.targetDate, // YYYY-MM-DD in Europe/Brussels
          targetTime: body.targetTime || "10:45", // HH:MM in Europe/Brussels
          items: body.items,
          status: "pending",
          createdAt: new Date().toISOString(),
          resultMessage: "",
        };

        orders.push(newOrder);
        orders.sort((a, b) => `${a.targetDate} ${a.targetTime}`.localeCompare(`${b.targetDate} ${b.targetTime}`));
        await env.ORDERS_KV.put("scheduled_orders", JSON.stringify(orders));
        return Response.json({ ok: true, order: newOrder });
      } catch (err) {
        return Response.json({ ok: false, error: err.message }, { status: 400 });
      }
    }

    // Revoke a pending order (or delete a completed/failed history entry)
    if (request.method === "DELETE" && url.pathname.startsWith("/api/orders/")) {
      const id = url.pathname.split("/").pop();
      const orders = (await env.ORDERS_KV.get("scheduled_orders", { type: "json" })) || [];
      const filtered = orders.filter((o) => o.id !== id);
      await env.ORDERS_KV.put("scheduled_orders", JSON.stringify(filtered));
      return Response.json({ ok: true });
    }

    return new Response("Not Found", { status: 404 });
  },

  // =========================================================================
  // 2. CRON TRIGGER (Schedule: */5 6-11 * * 1-5)
  // =========================================================================
  async scheduled(event, env, ctx) {
    const [ordersRaw, existingStatus, config] = await Promise.all([
      env.ORDERS_KV.get("scheduled_orders", { type: "json" }),
      env.ORDERS_KV.get("site_status", { type: "json" }),
      env.ORDERS_KV.get("site_config", { type: "json" }),
    ]);
    const orders = ordersRaw || [];

    const now = new Date();
    const { dateStr: todayBrussels, timeStr: timeBrussels } = getBrusselsDateParts(now);

    let creds = null;

    // Automatically refresh Tambeur Service status & vacation notices once per weekday morning
    if (
      config?.encryptedCreds &&
      timeBrussels < "11:20" &&
      existingStatus?.checkedDateBrussels !== todayBrussels
    ) {
      try {
        creds = await decryptJson(config.encryptedCreds, env.ENCRYPTION_KEY);
        const siteStatus = await checkSiteStatus(creds);
        await env.ORDERS_KV.put("site_status", JSON.stringify(siteStatus));
      } catch {
        // Non-fatal: don't block scheduled orders if status pre-check fails
      }
    }

    if (!orders.length) return;

    let changed = false;

    for (const order of orders) {
      if (order.status !== "pending") continue;
      if (order.targetDate !== todayBrussels) continue;
      if (timeBrussels < order.targetTime) continue;

      changed = true;
      try {
        if (!creds) creds = await getDecryptedCreds(env);
        await placeOrder(order, creds);
        order.status = "completed";
        order.triggeredAt = new Date().toISOString();
        const summary = order.items.map((i) => `${i.qty || 1}x ${i.name}`).join(", ");
        order.resultMessage = `✅ Ordered (${summary}) at ${timeBrussels} Brussels time.`;
        await notify(env, order.resultMessage);
      } catch (err) {
        if (err.siteStatus) {
          await env.ORDERS_KV.put("site_status", JSON.stringify(err.siteStatus));
        }
        order.status = "failed";
        order.triggeredAt = new Date().toISOString();
        order.resultMessage = `❌ Failed at ${timeBrussels}: ${err.message}`;
        await notify(env, order.resultMessage);
      }
    }

    if (changed) {
      // Keep pending orders + last 15 completed/failed orders
      const pending = orders.filter((o) => o.status === "pending");
      const history = orders.filter((o) => o.status !== "pending").slice(-15);
      await env.ORDERS_KV.put("scheduled_orders", JSON.stringify([...pending, ...history]));
    }
  },
};

// ===========================================================================
// 3. TAMBEURSERVICE.BE AUTOMATION
// ===========================================================================
const BASE_URL = "https://www.tambeurservice.be";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const NOT_LOGGED_IN_MARKER = "om deze pagina te bezoeken moet je aangemeld zijn";
const ORDERING_CLOSED_ERROR =
  "Ordering is currently closed on tambeurservice.be (11:25–13:00 Brussels time). You can place orders or refresh the live menu again from 13:00.";

function getBrusselsDateParts(now = new Date()) {
  const dateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Brussels",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now); // YYYY-MM-DD
  const timeStr = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Brussels",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(now); // HH:MM
  const [year, month, day] = dateStr.split("-").map(Number);
  return { dateStr, timeStr, year, month, day };
}

function isOrderingWindowClosed(res, html = "") {
  const finalUrl = (res?.url || "").toLowerCase();
  const body = (html || "").toLowerCase();
  return (
    finalUrl.includes("late.php") ||
    /<h1[^>]*>\s*te laat!\s*<\/h1>/i.test(body) ||
    /(?:url\s*=|location(?:\.href)?\s*=)\s*["']?[^"'>]*late\.php/i.test(body)
  );
}

function isShopClosed(res, html = "") {
  const finalUrl = (res?.url || "").toLowerCase();
  const body = (html || "").toLowerCase();
  return (
    finalUrl.includes("closed.php") ||
    /<h1[^>]*>\s*we zijn gesloten\s*<\/h1>/i.test(body) ||
    /(?:url\s*=|location(?:\.href)?\s*=)\s*["']?[^"'>]*closed\.php/i.test(body)
  );
}

function stripHtmlTags(html) {
  return cleanHtmlText(
    String(html ?? "")
      .replace(/<(?:br|\/p|\/div|\/li)\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  );
}

function extractAnnouncement(html = "") {
  const match = String(html).match(
    /<div[^>]*class=["'][^"']*alert-warning[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  return match ? stripHtmlTags(match[1]) : "";
}

function extractClosedMessage(html = "") {
  const match = String(html).match(/<section[^>]*>([\s\S]*?)<\/section>/i);
  if (!match) return "";
  const text = stripHtmlTags(match[1]);
  if (!text || text.toLowerCase().includes(NOT_LOGGED_IN_MARKER)) return "";
  return text;
}

const MONTH_NAME_MAP = {
  januari: 1, jan: 1, january: 1,
  februari: 2, feb: 2, february: 2,
  maart: 3, mrt: 3, march: 3, mar: 3,
  april: 4, apr: 4,
  mei: 5, may: 5,
  juni: 6, jun: 6, june: 6,
  juli: 7, jul: 7, july: 7,
  augustus: 8, aug: 8, august: 8,
  september: 9, sept: 9, sep: 9,
  oktober: 10, okt: 10, october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

function formatIsoDate(year, month, day) {
  if (!year || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function resolveDateRange(startDay, startMonth, startYearRaw, endDay, endMonth, endYearRaw, now) {
  const { year: curYear, month: curMonth } = getBrusselsDateParts(now);
  let startYear = startYearRaw ? Number(startYearRaw) : null;
  let endYear = endYearRaw ? Number(endYearRaw) : null;

  if (startYear && !endYear) {
    endYear = endMonth < startMonth ? startYear + 1 : startYear;
  } else if (!startYear && endYear) {
    startYear = endMonth < startMonth ? endYear - 1 : endYear;
  } else if (!startYear && !endYear) {
    if (endMonth < startMonth) {
      // Cross-year range (e.g. Dec 24 -> Jan 3)
      if (curMonth <= endMonth) {
        startYear = curYear - 1;
        endYear = curYear;
      } else {
        startYear = curYear;
        endYear = curYear + 1;
      }
    } else {
      startYear = startMonth + 2 < curMonth ? curYear + 1 : curYear;
      endYear = startYear;
    }
  }

  const start = formatIsoDate(startYear, startMonth, startDay);
  const end = formatIsoDate(endYear, endMonth, endDay);
  if (!start || !end || end < start) return null;
  return { start, end };
}

function parseVacationRange(text, now = new Date()) {
  if (!text || !/\b(gesloten|verlof|vakantie|closed|holiday)\b/i.test(text)) {
    return null;
  }

  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  const monthNames = Object.keys(MONTH_NAME_MAP).join("|");
  const weekday =
    "(?:(?:maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\\s+)?";
  const sep = "(?:tot\\s+en\\s+met|t\\.?e\\.?m\\.?|t\\/m|tot|till|until|to|-|–|—)";

  // Pattern 1: "24 december (2026) tot 3 januari (2027)" or "10 tot 18 augustus"
  const namedRe = new RegExp(
    `${weekday}(\\d{1,2})(?:\\s+(${monthNames})(?:\\s+(20\\d{2}))?)?\\s+${sep}\\s+${weekday}(\\d{1,2})\\s+(${monthNames})(?:\\s+(20\\d{2}))?`,
    "i"
  );
  const namedMatch = normalized.match(namedRe);
  if (namedMatch) {
    const startDay = Number(namedMatch[1]);
    const endMonth = MONTH_NAME_MAP[namedMatch[5]];
    const startMonth = namedMatch[2] ? MONTH_NAME_MAP[namedMatch[2]] : endMonth;
    const endDay = Number(namedMatch[4]);
    const range = resolveDateRange(
      startDay,
      startMonth,
      namedMatch[3],
      endDay,
      endMonth,
      namedMatch[6],
      now
    );
    if (range) return range;
  }

  // Pattern 2: "December 24 (2026) to January 3 (2027)"
  const engRe = new RegExp(
    `${weekday}(${monthNames})\\s+(\\d{1,2})(?:,?\\s+(20\\d{2}))?\\s+${sep}\\s+${weekday}(${monthNames})\\s+(\\d{1,2})(?:,?\\s+(20\\d{2}))?`,
    "i"
  );
  const engMatch = normalized.match(engRe);
  if (engMatch) {
    const range = resolveDateRange(
      Number(engMatch[2]),
      MONTH_NAME_MAP[engMatch[1]],
      engMatch[3],
      Number(engMatch[5]),
      MONTH_NAME_MAP[engMatch[4]],
      engMatch[6],
      now
    );
    if (range) return range;
  }

  // Pattern 3: "24/12(/2026) tot 03/01(/2027)" or "24-12 - 03-01"
  const numRe = new RegExp(
    `(\\d{1,2})[\\/.\\-](\\d{1,2})(?:[\\/.\\-](20\\d{2}))?\\s+${sep}\\s+(\\d{1,2})[\\/.\\-](\\d{1,2})(?:[\\/.\\-](20\\d{2}))?`,
    "i"
  );
  const numMatch = normalized.match(numRe);
  if (numMatch) {
    const range = resolveDateRange(
      Number(numMatch[1]),
      Number(numMatch[2]),
      numMatch[3],
      Number(numMatch[4]),
      Number(numMatch[5]),
      numMatch[6],
      now
    );
    if (range) return range;
  }

  return null;
}

function buildSiteStatus(state, html = "", now = new Date()) {
  const announcement = extractAnnouncement(html);
  const closedMessage = state === "vacation_closed" ? extractClosedMessage(html) : "";
  const combined = [announcement, closedMessage].filter(Boolean).join(" — ");
  return {
    state, // "open" | "closed_window" | "vacation_closed"
    announcement,
    closedMessage,
    vacationRange: parseVacationRange(combined, now),
    checkedAt: now.toISOString(),
    checkedDateBrussels: getBrusselsDateParts(now).dateStr,
  };
}

function formatClosedError(status) {
  const detail = status?.announcement || status?.closedMessage;
  if (detail) {
    return `Tambeur Service is currently closed / on vacation: ${detail}`;
  }
  return "Tambeur Service is currently closed / on vacation (closed.php).";
}

function createStatusError(message, siteStatus, httpStatus = 503) {
  const err = new Error(message);
  err.siteStatus = siteStatus;
  err.httpStatus = httpStatus;
  return err;
}

const HTML_ENTITIES = {
  euro: "€",
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  eacute: "é", Eacute: "É",
  egrave: "è", Egrave: "È",
  euml: "ë", Euml: "Ë",
  ecirc: "ê", Ecirc: "Ê",
  aacute: "á", Aacute: "Á",
  agrave: "à", Agrave: "À",
  auml: "ä", Auml: "Ä",
  acirc: "â", Acirc: "Â",
  iacute: "í", Iacute: "Í",
  igrave: "ì", Igrave: "Ì",
  iuml: "ï", Iuml: "Ï",
  icirc: "î", Icirc: "Î",
  oacute: "ó", Oacute: "Ó",
  ograve: "ò", Ograve: "Ò",
  ouml: "ö", Ouml: "Ö",
  ocirc: "ô", Ocirc: "Ô",
  uacute: "ú", Uacute: "Ú",
  ugrave: "ù", Ugrave: "Ù",
  uuml: "ü", Uuml: "Ü",
  ucirc: "û", Ucirc: "Û",
  ccedil: "ç", Ccedil: "Ç",
  ntilde: "ñ", Ntilde: "Ñ",
  deg: "°",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
};

function decodeHtmlEntities(str) {
  return String(str ?? "").replace(
    /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi,
    (match, hex, dec, named) => {
      if (hex) {
        const code = parseInt(hex, 16);
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      if (dec) {
        const code = parseInt(dec, 10);
        return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      return HTML_ENTITIES[named] ?? HTML_ENTITIES[named.toLowerCase()] ?? match;
    }
  );
}

function cleanHtmlText(str) {
  return decodeHtmlEntities(str).replace(/\s+/g, " ").trim();
}

function normalizeMenu(menu) {
  if (!menu) return { items: [], categories: [], updatedAt: null };
  const items = (menu.items || []).map((i) => ({
    ...i,
    name: cleanHtmlText(i.name),
    ingredients: cleanHtmlText(i.ingredients),
    price: cleanHtmlText(i.price),
    category: cleanHtmlText(i.category),
  }));
  const categories = [...new Set((menu.categories || []).map((c) => cleanHtmlText(c)).filter(Boolean))];
  return { ...menu, items, categories };
}

async function loginAndGetCookies(creds) {
  const cookies = new Map();
  const saveCookies = (res) => {
    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const c of setCookies) {
      const [pair] = c.split(";");
      const idx = pair.indexOf("=");
      if (idx > 0) cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  };

  const initRes = await fetch(`${BASE_URL}/index.php`, {
    headers: { "User-Agent": USER_AGENT },
  });
  saveCookies(initRes);

  const cookieStr = () =>
    Array.from(cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");

  const loginRes = await fetch(`${BASE_URL}/index.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": USER_AGENT,
      Origin: BASE_URL,
      Referer: `${BASE_URL}/index.php`,
      ...(cookies.size ? { Cookie: cookieStr() } : {}),
    },
    body: new URLSearchParams({
      gebruikersnaam: creds.username,
      wachtwoord: creds.password,
      aanmelden: "Go",
    }),
    redirect: "manual",
  });
  saveCookies(loginRes);

  if (loginRes.status >= 400) {
    throw new Error(`Login request failed (HTTP ${loginRes.status}).`);
  }

  if (cookies.size === 0) {
    throw new Error(`Login failed (HTTP ${loginRes.status}, no session cookie).`);
  }
  return cookieStr();
}

function getSectionType(category) {
  const c = (category || "").toLowerCase();
  if (c.includes("burger")) return "burger";
  if (c.includes("meeting")) return "meeting";
  if (c.includes("brood") || c.includes("nieuw")) return "broodje";
  return "standard"; // Triangles, Sandwino's, Wraps, Warme/Koude schotels, Dessert
}

async function checkSiteStatus(creds) {
  const cookieHeader = await loginAndGetCookies(creds);
  const res = await fetch(`${BASE_URL}/stap1.php`, {
    headers: { Cookie: cookieHeader, "User-Agent": USER_AGENT },
  });
  if (!res.ok) throw new Error(`Could not fetch stap1.php (HTTP ${res.status})`);

  const html = await res.text();
  if (html.toLowerCase().includes(NOT_LOGGED_IN_MARKER)) {
    throw new Error("Login failed — check your tambeurservice.be username and password.");
  }
  if (isShopClosed(res, html)) {
    return buildSiteStatus("vacation_closed", html);
  }
  if (isOrderingWindowClosed(res, html)) {
    return buildSiteStatus("closed_window", html);
  }
  return buildSiteStatus("open", html);
}

async function fetchLiveMenu(creds) {
  const cookieHeader = await loginAndGetCookies(creds);
  const res = await fetch(`${BASE_URL}/stap1.php`, {
    headers: { Cookie: cookieHeader, "User-Agent": USER_AGENT },
  });
  if (!res.ok) throw new Error(`Could not fetch stap1.php (HTTP ${res.status})`);

  const items = [];
  let currentCategory = "Broodjes";
  let currentItem = null;

  const rewriter = new HTMLRewriter()
    .on("form h2.mb-4", {
      element() {
        currentCategory = "";
      },
      text(t) {
        currentCategory += t.text;
      },
    })
    .on("div.product", {
      element() {
        const cat = currentCategory.replace(/\s+/g, " ").trim() || "Overige";
        currentItem = {
          id: "",
          name: "",
          ingredients: "",
          price: "",
          category: cat,
          type: getSectionType(cat),
        };
        items.push(currentItem);
      },
    })
    .on("div.product h3", {
      text(t) {
        if (currentItem) currentItem.name += t.text;
      },
    })
    .on("div.product p.productHeight", {
      text(t) {
        if (currentItem) currentItem.ingredients += t.text;
      },
    })
    .on("div.product .price-sale", {
      text(t) {
        if (currentItem) currentItem.price += t.text;
      },
    })
    .on("div.product select", {
      element(el) {
        const name = el.getAttribute("name");
        if (currentItem && name && name.endsWith("-aantal")) {
          currentItem.id = name;
        }
      },
    });

  const stap1Html = await rewriter.transform(res).text();

  if (stap1Html.toLowerCase().includes(NOT_LOGGED_IN_MARKER)) {
    throw new Error("Login failed — check your tambeurservice.be username and password.");
  }

  if (isShopClosed(res, stap1Html)) {
    const siteStatus = buildSiteStatus("vacation_closed", stap1Html);
    throw createStatusError(formatClosedError(siteStatus), siteStatus, 503);
  }

  if (isOrderingWindowClosed(res, stap1Html)) {
    const siteStatus = buildSiteStatus("closed_window", stap1Html);
    throw createStatusError(ORDERING_CLOSED_ERROR, siteStatus, 503);
  }

  const cleaned = items
    .map((s) => ({
      id: s.id.trim(),
      name: cleanHtmlText(s.name),
      ingredients: cleanHtmlText(s.ingredients),
      price: cleanHtmlText(s.price),
      category: cleanHtmlText(s.category),
      type: s.type,
    }))
    .filter((s) => s.id && s.name);

  if (cleaned.length === 0) {
    throw new Error("Logged in, but no menu items were found. Check your credentials.");
  }

  const categories = [...new Set(cleaned.map((i) => i.category))];
  const siteStatus = buildSiteStatus("open", stap1Html);
  return {
    menu: { items: cleaned, categories, updatedAt: new Date().toISOString() },
    siteStatus,
  };
}

async function placeOrder(order, creds) {
  const cookieHeader = await loginAndGetCookies(creds);

  // 1. Aggregate total quantity per productId for stap1.php -> stap2.php
  const stap1Body = new URLSearchParams();
  const grouped = new Map(); // productId -> array of item option objects

  for (const item of order.items) {
    const qty = Math.max(1, parseInt(item.qty || 1, 10));
    if (!grouped.has(item.productId)) grouped.set(item.productId, []);
    if (item.type === "meeting") {
      grouped.get(item.productId).push({ ...item, qty });
    } else {
      for (let i = 0; i < qty; i++) grouped.get(item.productId).push(item);
    }
  }

  for (const [productId, list] of grouped.entries()) {
    const totalQty = list[0].type === "meeting" ? list[0].qty : list.length;
    stap1Body.set(productId, String(totalQty));
  }
  stap1Body.set("bestellen", "Naar stap 2");

  const stap2Res = await fetch(`${BASE_URL}/stap2.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
      "User-Agent": USER_AGENT,
      Origin: BASE_URL,
      Referer: `${BASE_URL}/stap1.php`,
    },
    body: stap1Body,
  });
  if (!stap2Res.ok) throw new Error(`stap2.php failed (HTTP ${stap2Res.status})`);

  // 2. Collect all hidden fields from stap2.php
  const stap3Body = new URLSearchParams();
  const rewriter = new HTMLRewriter().on('form input[type="hidden"]', {
    element(el) {
      const name = el.getAttribute("name");
      const val = el.getAttribute("value") ?? "";
      if (name) stap3Body.set(name, val);
    },
  });
  const stap2Html = await rewriter.transform(stap2Res).text();
  if (stap2Html.toLowerCase().includes(NOT_LOGGED_IN_MARKER)) {
    throw new Error("Login failed — check your tambeurservice.be username and password.");
  }
  if (isShopClosed(stap2Res, stap2Html)) {
    const siteStatus = buildSiteStatus("vacation_closed", stap2Html);
    throw createStatusError(formatClosedError(siteStatus), siteStatus, 503);
  }
  if (isOrderingWindowClosed(stap2Res, stap2Html)) {
    const siteStatus = buildSiteStatus("closed_window", stap2Html);
    throw createStatusError(ORDERING_CLOSED_ERROR, siteStatus, 503);
  }
  if (!stap2Html.toLowerCase().includes("stap3.php")) {
    throw new Error("Order step 2 did not load (ordering cutoff may have passed or items unavailable).");
  }

  // 3. Populate section-specific options for each item
  const cleanText = (str) =>
    (str || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[&<>]/g, "");

  for (const [productId, list] of grouped.entries()) {
    const baseId = productId.replace(/-aantal$/, "");

    if (list[0].type === "meeting") {
      const m = list[0];
      const [yyyy = "", mm = "", dd = ""] = (m.meetingDate || order.targetDate || "").split("-");
      const [hh = "", min = ""] = (m.meetingTime || "12:00").split(":");
      stap3Body.set(`${baseId}-extra`, cleanText(m.extra));
      stap3Body.set(`${baseId}-dag`, dd);
      stap3Body.set(`${baseId}-maand`, mm);
      stap3Body.set(`${baseId}-jaar`, yyyy);
      stap3Body.set(`${baseId}-uur`, hh);
      stap3Body.set(`${baseId}-min`, min);
      stap3Body.set(`${baseId}-referentienr`, cleanText(m.reference));
      continue;
    }

    list.forEach((item, idx) => {
      if (item.type === "broodje") {
        stap3Body.set(`${baseId}-soortbrood${idx}`, item.bread || "wit");
        stap3Body.set(`${baseId}-club${idx}`, item.club || "nee");
      } else if (item.type === "burger") {
        stap3Body.set(`${baseId}-saus${idx}`, cleanText(item.saus));
      }
      stap3Body.set(`${baseId}-extra${idx}`, cleanText(item.extra));
      stap3Body.set(`${baseId}-niet${idx}`, cleanText(item.niet));
      stap3Body.set(`${baseId}-aan${idx}`, cleanText(item.reference));
    });
  }

  stap3Body.set("bestellen", "Bestellen");

  // 4. Submit stap2.php -> stap3.php
  const stap3Res = await fetch(`${BASE_URL}/stap3.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: cookieHeader,
      "User-Agent": USER_AGENT,
      Origin: BASE_URL,
      Referer: `${BASE_URL}/stap2.php`,
    },
    body: stap3Body,
  });
  if (!stap3Res.ok) throw new Error(`stap3.php failed (HTTP ${stap3Res.status})`);
  const stap3Url = (stap3Res.url || "").toLowerCase();
  const stap3Html = await stap3Res.text();
  if (stap3Html.toLowerCase().includes(NOT_LOGGED_IN_MARKER)) {
    throw new Error("Order failed: session was not logged in at stap3.php.");
  }
  if (isShopClosed(stap3Res, stap3Html)) {
    const siteStatus = buildSiteStatus("vacation_closed", stap3Html);
    throw createStatusError(formatClosedError(siteStatus), siteStatus, 503);
  }
  if (isOrderingWindowClosed(stap3Res, stap3Html)) {
    const siteStatus = buildSiteStatus("closed_window", stap3Html);
    throw createStatusError(ORDERING_CLOSED_ERROR, siteStatus, 503);
  }
  if (stap3Url.includes("stap1.php") || stap3Url.includes("stap2.php")) {
    throw new Error("Order was not confirmed (redirected back to an earlier step; check ordering cutoff or required fields).");
  }
}

// ===========================================================================
// 4. ENCRYPTION (AES-GCM) & NOTIFICATIONS
// ===========================================================================
async function getCryptoKey(secret) {
  if (!secret) throw new Error("ENCRYPTION_KEY secret is not set in Cloudflare Dashboard.");
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptJson(obj, secret) {
  const key = await getCryptoKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(obj));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
  return {
    iv: btoa(String.fromCharCode(...iv)),
    data: btoa(String.fromCharCode(...new Uint8Array(cipher))),
  };
}

async function decryptJson(payload, secret) {
  const key = await getCryptoKey(secret);
  const iv = Uint8Array.from(atob(payload.iv), (c) => c.charCodeAt(0));
  const data = Uint8Array.from(atob(payload.data), (c) => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return JSON.parse(new TextDecoder().decode(plain));
}

async function getDecryptedCreds(env) {
  const config = await env.ORDERS_KV.get("site_config", { type: "json" });
  if (!config?.encryptedCreds) throw new Error("Save your tambeurservice.be credentials in Settings first.");
  return decryptJson(config.encryptedCreds, env.ENCRYPTION_KEY);
}

async function getSavedWebhookUrl(config, secret) {
  if (config?.encryptedWebhook) {
    const decoded = await decryptJson(config.encryptedWebhook, secret);
    return decoded?.url || "";
  }
  return config?.webhookUrl || "";
}

function maskWebhookUrl(rawUrl) {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    const rest = `${u.pathname}${u.search}`;
    if (rest === "/" || !rest) return u.origin;
    const tail = rest.length >= 8 ? rest.slice(-4) : "";
    return tail ? `${u.origin}/•••/••••${tail}` : `${u.origin}/•••`;
  } catch {
    return rawUrl.length >= 8 ? `••••${rawUrl.slice(-4)}` : "••••";
  }
}

async function notify(env, message, overrideUrl = "", throwOnError = false) {
  const config = await env.ORDERS_KV.get("site_config", { type: "json" });
  let url = overrideUrl;
  if (!url && (config?.encryptedWebhook || config?.webhookUrl)) {
    url = await getSavedWebhookUrl(config, env.ENCRYPTION_KEY);
  }
  if (!url) {
    if (throwOnError) throw new Error("No webhook URL entered or saved.");
    return;
  }

  const isTeams = url.includes("logic.azure.com") || url.includes("powerplatform.com");

  const payload = isTeams
    ? {
        type: "message",
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: {
              $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
              type: "AdaptiveCard",
              version: "1.4",
              body: [
                {
                  type: "TextBlock",
                  text: "🥪 Tambeur Auto Orderer",
                  weight: "Bolder",
                  size: "Medium",
                },
                {
                  type: "TextBlock",
                  text: message,
                  wrap: true,
                },
              ],
            },
          },
        ],
      }
    : { content: message, text: message }; // Discord / Slack

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok && throwOnError) {
    throw new Error(`Webhook returned HTTP ${res.status}`);
  }
}

// ===========================================================================
// 5. INTERACTIVE WEB UI
// ===========================================================================
function renderUI() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Tambeur Auto Orderer</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 620px; margin: 1.5rem auto; padding: 0 1rem; color: #1f2328; background: #f6f8fa; }
    .card { border: 1px solid #d0d7de; border-radius: 10px; padding: 16px; margin-bottom: 16px; background: #fff; }
    label { display: block; margin-top: 10px; font-weight: 600; font-size: 0.86rem; }
    input, select, button { width: 100%; padding: 8px 10px; margin-top: 4px; box-sizing: border-box; border-radius: 6px; border: 1px solid #d0d7de; font-size: 0.92rem; }
    button { cursor: pointer; background: #0969da; color: #fff; border: none; font-weight: 600; margin-top: 12px; }
    button.secondary { background: #f6f8fa; color: #24292f; border: 1px solid #d0d7de; }
    button.danger { background: #cf222e; }
    button.sm { width: auto; margin: 0; padding: 5px 10px; font-size: 0.82rem; }
    .row { display: flex; gap: 8px; align-items: center; justify-content: space-between; }
    .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    .muted { color: #656d76; font-size: 0.82rem; margin: 4px 0 0; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 0.75rem; font-weight: 600; }
    .pill.pending { background: #fff8c5; color: #9a6700; }
    .pill.completed { background: #dafbe1; color: #1a7f37; }
    .pill.failed { background: #ffebe9; color: #cf222e; }
    .pill.neutral { background: #eaeef2; color: #57606a; }
    .notice-box { margin-top: 10px; padding: 10px 12px; border-radius: 8px; border: 1px solid #d4a72c; background: #fff8c5; color: #4d2d00; font-size: 0.86rem; line-height: 1.4; }
    .notice-box.closed { border-color: #ff8182; background: #ffebe9; color: #82071e; }
    .item-row { border: 1px solid #eaeef2; border-radius: 8px; padding: 10px; margin-top: 8px; background: #fafbfc; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <h2>🥪 Tambeur Auto Orderer</h2>

  <!-- SITE STATUS & VACATION BANNER -->
  <div class="card">
    <div class="row">
      <div>
        <strong style="font-size:0.95rem;">🏪 Tambeur Service Status</strong>
        <span id="siteStatusPill" class="pill neutral" style="margin-left:6px;">Not checked</span>
      </div>
      <button type="button" class="secondary sm" onclick="checkSiteStatusUI()">↻ Check Status</button>
    </div>
    <p id="siteStatusMeta" class="muted">Click "Check Status" or "Refresh Live Menu" to check availability.</p>
    <div id="siteNoticeBox" class="notice-box hidden"></div>
  </div>

  <!-- SCHEDULED ORDERS LIST -->
  <div class="card">
    <h3 style="margin-top:0;">📅 Scheduled Orders</h3>
    <div id="ordersList" class="muted">Loading...</div>
  </div>

  <!-- BUILD NEW ORDER -->
  <div class="card">
    <div class="row">
      <h3 style="margin:0;">➕ Build New Order</h3>
      <button type="button" class="secondary sm" onclick="refreshMenu()">↻ Refresh Live Menu</button>
    </div>
    <p id="menuMeta" class="muted"></p>

    <div class="grid2">
      <div>
        <label>Section</label>
        <select id="categorySelect" onchange="filterMenu()"></select>
      </div>
      <div>
        <label>Search</label>
        <input type="text" id="searchInput" placeholder="Filter items..." oninput="filterMenu()" />
      </div>
    </div>

    <label>Product</label>
    <select id="productSelect" onchange="onProductChange()">
      <option value="">Click "Refresh Live Menu" first...</option>
    </select>
    <p id="ingredientsText" class="muted"></p>

    <!-- Dynamic Options: Broodjes -->
    <div id="optBroodje" class="grid2 hidden">
      <div>
        <label>Bread</label>
        <select id="breadSelect">
          <option value="wit">Wit brood</option>
          <option value="bruin">Bruin brood (+€0,40)</option>
          <option value="wit XXL">Wit XXL (+€1,00)</option>
          <option value="bruin XXL">Bruin XXL (+€1,40)</option>
          <option value="falouche">Falouche (+€0,40)</option>
          <option value="fitness">Fitness (+€0,60)</option>
        </select>
      </div>
      <div>
        <label>Club</label>
        <select id="clubSelect">
          <option value="nee">Geen club</option>
          <option value="ja">Een club (+€1,00)</option>
        </select>
      </div>
    </div>

    <!-- Dynamic Options: Burgers -->
    <div id="optBurger" class="hidden">
      <label>Saus (max 20 chars)</label>
      <input type="text" id="sausInput" list="saucesList" maxlength="20" placeholder="e.g. andalouse, mayonaise, tartaar" />
      <datalist id="saucesList">
        <option value="mayonaise"><option value="ketchup"><option value="curry ketchup">
        <option value="andalouse"><option value="curry"><option value="cocktail"><option value="mosterd">
      </datalist>
    </div>

    <!-- Dynamic Options: Meetingschotels -->
    <div id="optMeeting" class="grid2 hidden">
      <div>
        <label>Meeting Date</label>
        <input type="date" id="meetingDate" />
      </div>
      <div>
        <label>Meeting Time</label>
        <input type="time" id="meetingTime" value="12:00" />
      </div>
    </div>

    <!-- Common Options -->
    <div class="grid2">
      <div>
        <label id="qtyLabel">Quantity</label>
        <input type="number" id="qtyInput" min="1" max="9" value="1" />
      </div>
      <div>
        <label>Referentie / Bestemmeling</label>
        <input type="text" id="refInput" placeholder="Optional name / ref" />
      </div>
    </div>

    <div class="grid2">
      <div>
        <label>Extra</label>
        <input type="text" id="extraInput" placeholder="e.g. tomaat, saus" />
      </div>
      <div id="nietWrap">
        <label>Niet (remove)</label>
        <input type="text" id="nietInput" placeholder="e.g. geen ui" />
      </div>
    </div>

    <button type="button" class="secondary" onclick="addToDraft()">+ Add Item to Draft Order</button>

    <!-- Draft Cart -->
    <div id="draftSection" class="hidden" style="margin-top:16px; border-top:1px solid #d0d7de; padding-top:12px;">
      <strong>Draft Order Items:</strong>
      <div id="draftList"></div>

      <div class="grid2" style="margin-top:8px;">
        <div>
          <label>Trigger Date (Brussels)</label>
          <input type="date" id="scheduleDate" onchange="updateVacationWarning()" />
        </div>
        <div>
          <label>Trigger Time (cutoff 11:25)</label>
          <input type="time" id="scheduleTime" value="10:45" max="11:20" />
        </div>
      </div>
      <p id="vacationWarn" class="muted hidden" style="color:#9a6700; font-weight:600;"></p>
      <button onclick="submitScheduledOrder()">✅ Schedule This Order</button>
    </div>
  </div>

  <!-- SETTINGS -->
  <div class="card">
    <h3 style="margin-top:0;">⚙️ Credentials &amp; Alerts</h3>
    <p id="credStatus" class="muted"></p>
    <label>tambeurservice.be Username</label>
    <input type="text" id="siteUser" autocomplete="username" />
    <label>tambeurservice.be Password</label>
    <input type="password" id="sitePass" autocomplete="current-password" placeholder="Leave blank to keep existing" />
    <div class="row" style="margin-top:10px;">
      <label style="margin-top:0;">Microsoft Teams / Discord / Slack Webhook URL (Optional)</label>
      <button type="button" id="clearWebhookBtn" class="secondary sm hidden" onclick="clearWebhook()">Clear</button>
    </div>
    <p id="webhookStatus" class="muted"></p>
    <input type="url" id="webhookUrl" autocomplete="off" placeholder="https://prod-xx.westeurope.logic.azure.com:443/workflows/..." />
    <div class="grid2">
      <button class="secondary" onclick="saveSettings()">Save Settings</button>
      <button type="button" class="secondary" onclick="testWebhook()">🔔 Test Webhook</button>
    </div>
  </div>

  <script>
    let allItems = [];
    let draftItems = [];
    let currentSiteStatus = null;

    function escapeHtml(str) {
      return String(str ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    }

    function defaultNextWeekday() {
      const d = new Date();
      if (d.getDay() === 6) d.setDate(d.getDate() + 2);
      else if (d.getDay() === 0) d.setDate(d.getDate() + 1);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return \`\${y}-\${m}-\${day}\`;
    }

    async function loadState() {
      const res = await fetch("/api/state");
      const data = await res.json();

      renderOrders(data.orders || []);
      renderSiteStatus(data.siteStatus || null);

      if (data.menu?.items?.length) {
        allItems = data.menu.items;
        populateCategories(data.menu.categories || []);
        document.getElementById("menuMeta").textContent =
          \`\${allItems.length} items loaded (\${new Date(data.menu.updatedAt).toLocaleString()})\`;
      }

      document.getElementById("credStatus").textContent = data.hasCredentials
        ? \`✅ Encrypted credentials saved for: \${data.savedUsername}\`
        : "⚠️ Save your login below, then click Refresh Live Menu.";
      if (data.savedUsername) {
        document.getElementById("siteUser").value = data.savedUsername;
      }

      const webhookInput = document.getElementById("webhookUrl");
      const webhookStatus = document.getElementById("webhookStatus");
      const clearBtn = document.getElementById("clearWebhookBtn");
      if (data.hasWebhook) {
        webhookStatus.textContent = data.maskedWebhookUrl
          ? \`✅ Webhook saved: \${data.maskedWebhookUrl}\`
          : "✅ Webhook saved";
        webhookInput.placeholder = "Leave blank to keep existing";
        clearBtn.classList.remove("hidden");
      } else {
        webhookStatus.textContent = "No webhook configured.";
        webhookInput.placeholder = "https://prod-xx.westeurope.logic.azure.com:443/workflows/...";
        clearBtn.classList.add("hidden");
      }
      webhookInput.value = "";

      if (!document.getElementById("scheduleDate").value) {
        const defDate = defaultNextWeekday();
        document.getElementById("scheduleDate").value = defDate;
        document.getElementById("meetingDate").value = defDate;
      }
      updateVacationWarning();
    }

    function renderSiteStatus(status) {
      currentSiteStatus = status;
      const pill = document.getElementById("siteStatusPill");
      const meta = document.getElementById("siteStatusMeta");
      const box = document.getElementById("siteNoticeBox");

      if (!status) {
        pill.className = "pill neutral";
        pill.textContent = "Not checked";
        meta.textContent = 'Click "Check Status" or "Refresh Live Menu" to check availability.';
        box.classList.add("hidden");
        updateVacationWarning();
        return;
      }

      if (status.state === "open") {
        pill.className = "pill completed";
        pill.textContent = "Open";
      } else if (status.state === "closed_window") {
        pill.className = "pill pending";
        pill.textContent = "Daily Cutoff (11:25–13:00)";
      } else {
        pill.className = "pill failed";
        pill.textContent = "Closed / Vacation";
      }

      const checkedStr = status.checkedAt ? new Date(status.checkedAt).toLocaleString() : "";
      const rangeStr = status.vacationRange
        ? \` · Detected closure dates: \${status.vacationRange.start} to \${status.vacationRange.end}\`
        : "";
      meta.textContent = \`Last checked: \${checkedStr}\${rangeStr}\`;

      const noticeText = status.announcement || status.closedMessage || "";
      if (noticeText || status.state === "vacation_closed") {
        box.className = status.state === "vacation_closed" ? "notice-box closed" : "notice-box";
        box.textContent = noticeText
          ? \`📢 \${noticeText}\`
          : "🏖️ Tambeur Service is currently closed / on vacation.";
      } else {
        box.classList.add("hidden");
      }

      updateVacationWarning();
    }

    function updateVacationWarning() {
      const warn = document.getElementById("vacationWarn");
      const dateVal = document.getElementById("scheduleDate").value;
      const range = currentSiteStatus?.vacationRange;
      if (range && dateVal && dateVal >= range.start && dateVal <= range.end) {
        warn.textContent = \`⚠️ \${dateVal} falls within Tambeur Service's detected closure period (\${range.start} to \${range.end}).\`;
        warn.classList.remove("hidden");
      } else {
        warn.textContent = "";
        warn.classList.add("hidden");
      }
    }

    async function checkSiteStatusUI() {
      document.getElementById("siteStatusMeta").textContent = "Checking Tambeur Service status...";
      const res = await fetch("/api/status/check", { method: "POST" });
      const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
      if (!res.ok || !data.ok) {
        document.getElementById("siteStatusMeta").textContent = "Error: " + (data.error || \`HTTP \${res.status}\`);
        return alert("Failed to check status: " + (data.error || \`HTTP \${res.status}\`));
      }
      renderSiteStatus(data.siteStatus);
    }

    function renderOrders(orders) {
      const el = document.getElementById("ordersList");
      if (!orders.length) {
        el.innerHTML = '<p class="muted">No scheduled orders yet.</p>';
        return;
      }

      el.innerHTML = orders.map(o => {
        const itemsHtml = o.items.map(i => {
          const opts = [];
          if (i.type === "broodje") opts.push(\`\${i.bread}, club: \${i.club}\`);
          if (i.type === "burger" && i.saus) opts.push(\`saus: \${i.saus}\`);
          if (i.type === "meeting") opts.push(\`\${i.meetingDate} \${i.meetingTime}\`);
          if (i.extra) opts.push(\`extra: \${i.extra}\`);
          if (i.niet) opts.push(\`niet: \${i.niet}\`);
          if (i.reference) opts.push(\`ref: \${i.reference}\`);
          return \`<li><strong>\${escapeHtml(i.qty)}x \${escapeHtml(i.name)}</strong> <span class="muted">[\${escapeHtml(i.category)}] \${escapeHtml(opts.join(" | "))}</span></li>\`;
        }).join("");

        const statusClass = ["pending", "completed", "failed"].includes(o.status) ? o.status : "pending";
        const btnLabel = o.status === "pending" ? "Revoke" : "Remove";
        const btnClass = o.status === "pending" ? "danger sm" : "secondary sm";
        return \`<div class="item-row">
          <div class="row">
            <div>
              <strong>\${escapeHtml(o.targetDate)} at \${escapeHtml(o.targetTime)}</strong>
              <span class="pill \${statusClass}">\${escapeHtml(o.status)}</span>
            </div>
            <button class="\${btnClass}" data-order-id="\${escapeHtml(o.id)}" onclick="revokeOrder(this.dataset.orderId)">\${btnLabel}</button>
          </div>
          <ul style="margin:6px 0 0; padding-left:18px;">\${itemsHtml}</ul>
          \${o.resultMessage ? \`<p class="muted">\${escapeHtml(o.resultMessage)}</p>\` : ""}
        </div>\`;
      }).join("");
    }

    function populateCategories(categories) {
      const sel = document.getElementById("categorySelect");
      sel.innerHTML = '<option value="ALL">All Sections</option>' +
        categories.map(c => \`<option value="\${escapeHtml(c)}">\${escapeHtml(c)}</option>\`).join("");
      filterMenu();
    }

    function filterMenu() {
      const cat = document.getElementById("categorySelect").value;
      const q = document.getElementById("searchInput").value.toLowerCase();
      const filtered = allItems.filter(i =>
        (cat === "ALL" || i.category === cat) &&
        (i.name.toLowerCase().includes(q) || i.ingredients.toLowerCase().includes(q))
      );

      const sel = document.getElementById("productSelect");
      if (!filtered.length) {
        sel.innerHTML = '<option value="">No matching items</option>';
        onProductChange();
        return;
      }
      sel.innerHTML = filtered
        .map(i => \`<option value="\${escapeHtml(i.id)}">[\${escapeHtml(i.category)}] \${escapeHtml(i.name)} (\${escapeHtml(i.price)})</option>\`)
        .join("");
      onProductChange();
    }

    function onProductChange() {
      const id = document.getElementById("productSelect").value;
      const item = allItems.find(i => i.id === id);
      document.getElementById("ingredientsText").textContent = item?.ingredients || "";

      const type = item?.type || "standard";
      document.getElementById("optBroodje").classList.toggle("hidden", type !== "broodje");
      document.getElementById("optBurger").classList.toggle("hidden", type !== "burger");
      document.getElementById("optMeeting").classList.toggle("hidden", type !== "meeting");
      document.getElementById("nietWrap").classList.toggle("hidden", type === "meeting");
      document.getElementById("qtyLabel").textContent = type === "meeting" ? "Number of Persons" : "Quantity";
    }

    function addToDraft() {
      const id = document.getElementById("productSelect").value;
      const item = allItems.find(i => i.id === id);
      if (!item) return alert("Select a product first.");

      draftItems.push({
        productId: item.id,
        name: item.name,
        category: item.category,
        type: item.type,
        qty: parseInt(document.getElementById("qtyInput").value || "1", 10),
        bread: document.getElementById("breadSelect").value,
        club: document.getElementById("clubSelect").value,
        saus: document.getElementById("sausInput").value.trim(),
        meetingDate: document.getElementById("meetingDate").value,
        meetingTime: document.getElementById("meetingTime").value,
        extra: document.getElementById("extraInput").value.trim(),
        niet: document.getElementById("nietInput").value.trim(),
        reference: document.getElementById("refInput").value.trim(),
      });

      document.getElementById("extraInput").value = "";
      document.getElementById("nietInput").value = "";
      document.getElementById("sausInput").value = "";
      document.getElementById("qtyInput").value = "1";
      renderDraft();
    }

    function removeFromDraft(idx) {
      draftItems.splice(idx, 1);
      renderDraft();
    }

    function renderDraft() {
      const sec = document.getElementById("draftSection");
      const list = document.getElementById("draftList");
      sec.classList.toggle("hidden", draftItems.length === 0);

      list.innerHTML = draftItems.map((i, idx) => \`
        <div class="item-row row">
          <div>
            <strong>\${escapeHtml(i.qty)}x \${escapeHtml(i.name)}</strong> <span class="muted">[\${escapeHtml(i.category)}]</span>
            <div class="muted">
              \${i.type === "broodje" ? escapeHtml(\`\${i.bread}, club: \${i.club}\`) : ""}
              \${i.type === "burger" && i.saus ? escapeHtml(\`saus: \${i.saus}\`) : ""}
              \${i.type === "meeting" ? escapeHtml(\`\${i.meetingDate} \${i.meetingTime}\`) : ""}
              \${i.extra ? escapeHtml(\` | extra: \${i.extra}\`) : ""}
              \${i.niet ? escapeHtml(\` | niet: \${i.niet}\`) : ""}
              \${i.reference ? escapeHtml(\` | ref: \${i.reference}\`) : ""}
            </div>
          </div>
          <button type="button" class="secondary sm" onclick="removeFromDraft(\${idx})">✕</button>
        </div>
      \`).join("");
    }

    async function submitScheduledOrder() {
      if (!draftItems.length) return;
      const targetDate = document.getElementById("scheduleDate").value;
      const range = currentSiteStatus?.vacationRange;
      if (range && targetDate && targetDate >= range.start && targetDate <= range.end) {
        const ok = confirm(
          \`\${targetDate} falls within Tambeur Service's detected closure period (\${range.start} to \${range.end}). Schedule anyway?\`
        );
        if (!ok) return;
      }
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetDate,
          targetTime: document.getElementById("scheduleTime").value,
          items: draftItems,
        }),
      });
      const data = await res.json();
      if (!data.ok) return alert("Error: " + data.error);
      draftItems = [];
      renderDraft();
      loadState();
    }

    async function revokeOrder(id) {
      const res = await fetch(\`/api/orders/\${encodeURIComponent(id)}\`, { method: "DELETE" });
      if (!res.ok) {
        return alert(\`❌ Failed to update order (HTTP \${res.status})\`);
      }
      loadState();
    }

    async function refreshMenu() {
      document.getElementById("menuMeta").textContent = "Logging in and fetching live menu...";
      const res = await fetch("/api/menu/refresh", { method: "POST" });
      const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
      if (data.siteStatus) {
        renderSiteStatus(data.siteStatus);
      }
      if (!res.ok || !data.ok) {
        document.getElementById("menuMeta").textContent = "Error: " + data.error;
        return alert("Failed to load menu: " + data.error);
      }
      allItems = data.menu.items;
      populateCategories(data.menu.categories);
      document.getElementById("menuMeta").textContent =
        \`\${allItems.length} items loaded (\${new Date(data.menu.updatedAt).toLocaleString()})\`;
    }

    async function saveSettings() {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          username: document.getElementById("siteUser").value,
          password: document.getElementById("sitePass").value,
          webhookUrl: document.getElementById("webhookUrl").value,
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
      if (!res.ok || !data.ok) {
        return alert("❌ Failed to save settings: " + (data.error || \`HTTP \${res.status}\`));
      }
      document.getElementById("sitePass").value = "";
      document.getElementById("webhookUrl").value = "";
      alert("✅ Settings saved!");
      loadState();
    }

    async function clearWebhook() {
      if (!confirm("Remove the saved webhook URL?")) return;
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearWebhook: true }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
      if (!res.ok || !data.ok) {
        return alert("❌ Failed to clear webhook: " + (data.error || \`HTTP \${res.status}\`));
      }
      document.getElementById("webhookUrl").value = "";
      loadState();
    }

    async function testWebhook() {
      const res = await fetch("/api/webhook/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          webhookUrl: document.getElementById("webhookUrl").value,
        }),
      });
      const data = await res.json().catch(() => ({ ok: false, error: \`HTTP \${res.status}\` }));
      if (res.ok && data.ok) {
        alert("✅ Test message sent! Check your Teams / Discord / Slack.");
      } else {
        alert("❌ Webhook test failed: " + (data.error || \`HTTP \${res.status}\`));
      }
    }

    loadState();
  </script>
</body>
</html>`;
}
