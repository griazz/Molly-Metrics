import fs from "node:fs";

const APPS_SCRIPT_URL = (process.env.APPS_SCRIPT_URL || "").trim().replace(/^["']|["']$/g, "");
const MAX_AGE_HOURS = Number(process.env.MAX_AGE_HOURS || 168);
const CUTOFF_MS = Date.now() - MAX_AGE_HOURS * 60 * 60 * 1000;

if (!APPS_SCRIPT_URL) {
  console.error("Missing APPS_SCRIPT_URL secret in GitHub repository settings.");
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync("scripts/watchlist.json", "utf8"));
const minLikes = Number(config.minLikes ?? 10);
const requiredTh = String(config.requiredTh || "TH19").toUpperCase();
const allBuilders = Array.isArray(config.builders) ? config.builders : [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9"
};

async function fetchWithRetry(url, options = {}, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        ...options,
        headers: { ...BROWSER_HEADERS, ...(options.headers || {}) }
      });
      if (res.status === 429 && attempt < retries) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      return res;
    } catch (err) {
      if (attempt === retries) throw err;
      await sleep(1500 * (attempt + 1));
    }
  }
  return null;
}

function sortIdsNewestFirst(idSet) {
  return Array.from(idSet).sort((a, b) => {
    try {
      const diff = BigInt(b) - BigInt(a);
      return diff > 0n ? 1 : diff < 0n ? -1 : 0;
    } catch {
      return b.localeCompare(a);
    }
  });
}

// 1. Discover recent tweets (< MAX_AGE_HOURS) + self-replies with 3-tier fallback & rate-limit circuit breakers
async function getRecentProfileData(handle, useDirectSyndication = true, useGasProxy = true) {
  const ids = new Set();
  const selfRepliesByParent = new Map();
  const lowerHandle = handle.toLowerCase();
  const notes = [];
  let syndicationBlocked = false;
  let gasBlocked = false;

  // Tier 1: Direct X Syndication Timeline
  if (useDirectSyndication) {
    try {
      const synRes = await fetchWithRetry(
        `https://syndication.twitter.com/srv/timeline-profile/screen-name/${encodeURIComponent(handle)}`,
        {},
        1
      );
      if (!synRes) {
        notes.push("syn:err");
      } else if (!synRes.ok) {
        notes.push(`syn:${synRes.status}`);
        if (synRes.status === 429 || synRes.status === 403) syndicationBlocked = true;
      } else {
        const html = await synRes.text();
        const nextMatch = html.match(/<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i);

        if (nextMatch) {
          const nextData = JSON.parse(nextMatch[1]);
          const entries = nextData?.props?.pageProps?.timeline?.entries || [];
          const tweets = entries
            .map((e) => e?.content?.tweet)
            .filter((tw) => tw && typeof tw === "object");

          const inThreadOf = new Map();
          for (const tw of tweets) {
            const tid = String(tw.id_str || tw.id || "");
            const author = String(tw.user?.screen_name || "").toLowerCase();
            const parent = String(tw.in_reply_to_status_id_str || tw.in_reply_to_status_id || "");

            if (!tid) continue;
            if (parent && author === lowerHandle) {
              inThreadOf.set(tid, parent);
            } else if (!tw.retweeted_status) {
              const createdMs = tw.created_at ? Date.parse(tw.created_at) : NaN;
              if (!Number.isNaN(createdMs) && createdMs < CUTOFF_MS) continue;
              ids.add(tid);
            }
          }

          for (const tw of tweets) {
            const tid = String(tw.id_str || tw.id || "");
            if (!inThreadOf.has(tid)) continue;

            let rootId = inThreadOf.get(tid);
            let guard = 0;
            while (inThreadOf.has(rootId) && guard++ < 10) {
              rootId = inThreadOf.get(rootId);
            }
            if (!selfRepliesByParent.has(rootId)) selfRepliesByParent.set(rootId, []);
            selfRepliesByParent.get(rootId).push(tw);
          }
          if (ids.size > 0) notes.push("syn:ok");
          else notes.push(`syn:empty(${tweets.length})`);
        } else {
          for (const m of html.matchAll(/(?:x\.com|twitter\.com)\/[^\/?#\s"'<>]+\/status\/(\d{15,22})/gi)) {
            ids.add(m[1]);
          }
          notes.push(ids.size > 0 ? "syn:html" : "syn:no-data");
        }
      }
    } catch {
      notes.push("syn:ex");
    }
  }

  // Tier 2: Apps Script getBuilderTimeline proxy (uses Google IP range)
  if (ids.size === 0 && useGasProxy) {
    try {
      const gasUrl = `${APPS_SCRIPT_URL}?action=getBuilderTimeline&handle=${encodeURIComponent(handle)}`;
      const gasRes = await fetchWithRetry(gasUrl, {}, 1);
      if (gasRes && gasRes.ok) {
        const gasData = await gasRes.json();
        if (gasData?.status === 429 || gasData?.status === 403) gasBlocked = true;
        if (Array.isArray(gasData?.ids)) {
          for (const id of gasData.ids) {
            if (/^\d{15,22}$/.test(String(id))) ids.add(String(id));
          }
        }
        notes.push(ids.size > 0 ? "gas:ok" : `gas:${gasData?.status || "empty"}`);
      } else {
        if (gasRes && (gasRes.status === 429 || gasRes.status === 403)) gasBlocked = true;
        notes.push(`gas:${gasRes ? gasRes.status : "err"}`);
      }
    } catch {
      notes.push("gas:ex");
    }
  }

  // Tier 3: FxTwitter profile media & RSS (sorted newest-first below)
  if (ids.size === 0) {
    try {
      const apiRes = await fetchWithRetry(
        `https://api.fxtwitter.com/2/profile/${encodeURIComponent(handle)}/media`,
        {},
        1
      );
      if (apiRes && apiRes.ok) {
        const rawStr = JSON.stringify(await apiRes.json());
        for (const m of rawStr.matchAll(/"(?:id|rest_id|status_id)"\s*:\s*"(\d{15,22})"/g)) {
          ids.add(m[1]);
        }
        for (const m of rawStr.matchAll(/\/status\/(\d{15,22})/g)) {
          ids.add(m[1]);
        }
        if (ids.size > 0) notes.push("fx-media:ok");
      }
    } catch {}
  }

  if (ids.size === 0) {
    try {
      const rssRes = await fetchWithRetry(
        `https://fxtwitter.com/${encodeURIComponent(handle)}/media.xml?count=15`,
        {},
        1
      );
      if (rssRes && rssRes.ok) {
        const xml = await rssRes.text();
        for (const m of xml.matchAll(/(?:x\.com|twitter\.com|fxtwitter\.com)\/[^\/?#\s"'<>]+\/status\/(\d{15,22})/gi)) {
          ids.add(m[1]);
        }
        if (ids.size > 0) notes.push("fx-rss:ok");
      }
    } catch {}
  }

  const sorted = sortIdsNewestFirst(ids);
  console.log(`  @${handle}: ${sorted.length} post(s) [${notes.join(", ") || "none"}]`);
  return {
    statusIds: sorted.slice(0, 12),
    selfRepliesByParent,
    syndicationBlocked,
    gasBlocked
  };
}

// 2. Fetch full post data via FxTwitter (with VxTwitter fallback)
async function fetchTweet(handle, statusId) {
  try {
    const res = await fetchWithRetry(
      `https://api.fxtwitter.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(statusId)}`
    );
    if (res && res.ok) {
      const data = await res.json();
      if (data?.tweet) return data.tweet;
    }
  } catch {}

  try {
    const vxRes = await fetchWithRetry(
      `https://api.vxtwitter.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(statusId)}`
    );
    if (vxRes && vxRes.ok) {
      const vx = await vxRes.json();
      if (vx && (vx.text !== undefined || vx.tweetID)) {
        const photos = Array.isArray(vx.media_extended)
          ? vx.media_extended.filter((m) => m.type === "image" && m.url).map((m) => ({ url: m.url }))
          : (vx.mediaURLs || []).map((url) => ({ url }));
        return {
          text: vx.text || "",
          likes: vx.likes || 0,
          url: vx.tweetURL || `https://x.com/${handle}/status/${statusId}`,
          created_timestamp: vx.date_epoch || null,
          author: { screen_name: vx.user_screen_name || handle },
          media: { photos }
        };
      }
    }
  } catch {}

  return null;
}

function extractCanonicalId(url) {
  const m = String(url).match(/[?&]id=([^&#\s]+)/i);
  if (!m) return "";
  try {
    return decodeURIComponent(m[1]).trim();
  } catch {
    return m[1].trim();
  }
}

function isMatchingThLayoutUrl(rawUrl, targetTh) {
  let decoded = String(rawUrl || "").trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {}
  if (!/link\.clashofclans\.com/i.test(decoded)) return false;
  if (!/[?&]action=OpenLayout(?:&|$)/i.test(decoded)) return false;

  const idMatch = decoded.match(/[?&]id=([^&#\s]+)/i);
  if (!idMatch) return false;
  return idMatch[1].toUpperCase().startsWith(`${targetTh}:`);
}

function extractValidLayoutLinksFromTweet(tweet, targetTh) {
  const chunks = [tweet.text || "", tweet.full_text || ""];
  for (const f of tweet.raw_text?.facets || []) {
    if (f.replacement) chunks.push(f.replacement);
    if (f.original?.startsWith("http")) chunks.push(f.original);
  }
  for (const u of tweet.entities?.urls || []) {
    if (u.expanded_url) chunks.push(u.expanded_url);
    if (u.url) chunks.push(u.url);
  }

  const rawMatches =
    chunks.join("\n").match(/https?:\/\/(?:www\.)?link\.clashofclans\.com\/[^\s<>"')\]\}]+/gi) || [];

  const seen = new Set();
  const links = [];
  for (const raw of rawMatches) {
    const clean = raw.replace(/[.,;!?]+$/, "");
    if (!isMatchingThLayoutUrl(clean, targetTh)) continue;
    const canon = extractCanonicalId(clean);
    if (canon && !seen.has(canon)) {
      seen.add(canon);
      links.push({
        id: `link_${links.length + 1}`,
        label: `Base #${links.length + 1}`,
        url: clean,
        canonicalId: canon
      });
    }
  }
  return links;
}

// 3. Extract matching Clash links from self-replies captured in the builder's timeline
function extractSelfReplyLinks(statusId, selfRepliesByParent, targetTh) {
  const replies = selfRepliesByParent.get(String(statusId)) || [];
  if (!replies.length) return { links: [], replyText: "" };

  const seen = new Set();
  const links = [];
  const texts = [];

  for (const tw of replies) {
    const found = extractValidLayoutLinksFromTweet(tw, targetTh);
    if (found.length) {
      texts.push(tw.full_text || tw.text || "");
      for (const link of found) {
        if (!seen.has(link.canonicalId)) {
          seen.add(link.canonicalId);
          links.push({
            ...link,
            id: `link_${links.length + 1}`,
            label: `Base #${links.length + 1}`
          });
        }
      }
    }
  }

  return { links, replyText: texts.join("\n") };
}

function extractCcTroops(text) {
  if (!text) return "";
  const lines = String(text).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine
      .replace(/^[\s\p{Extended_Pictographic}\uFE0F\u200D•\-–—|>]+/gu, "")
      .trim();
    if (!line) continue;

    let m = line.match(
      /^(?:cc(?:\s*(?:troops|comp(?:osition)?))?|clan\s*castle)\s*(?:[:\-–—=：]\s*|\s+)(.+)$/i
    );

    if (!m && /^🏰/.test(rawLine.trim())) {
      m = [null, line];
    }

    if (!m) {
      const paren = line.match(/\(([^()]{3,60})\)/);
      if (paren && /\b(?:ig|ice|furnace|witch|witches|hh|head\s*hunter|hound|lava|gob|goblin|arch|archer|loon|balloon|dragon|super|valk|minion|titan|yeti|druid)\b/i.test(paren[1])) {
        m = [null, paren[1]];
      }
    }

    if (m && m[1]) {
      const cleaned = m[1]
        .replace(/https?:\/\/\S+/gi, "")
        .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
        .replace(/^[:\-–—=：\s]+|[:\-–—=：\s]+$/g, "")
        .replace(/\s+/g, " ")
        .trim();

      if (cleaned && cleaned.length <= 80 && !/^link\b/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return "";
}

function extractTags(text) {
  const hay = String(text || "");
  const rules = [
    { tag: "Progress",    rx: /\bprogr?ess(?:\s+base)?\b/i },
    { tag: "L1",          rx: /\b(?:l\s*[123]|legend\s*1)\b/i },
    { tag: "Legend",      rx: /\b(?:legend|legends|ll|l\s*[123])\b/i },
    { tag: "Ranked",      rx: /\b(?:ranked|all\s+ranks|any\s+league)\b/i },
    { tag: "War",         rx: /\b(?:war|cwl)\b/i },
    { tag: "Pro / ESL",   rx: /\b(?:esl|world\s*championship|worlds|tribe\s*gaming|pod\s*gear)\b/i },
    { tag: "Tested",      rx: /\b(?:tested|unburnt|no\s+triples)\b/i },
    { tag: "Untested",    rx: /\b(?:untested|fresh\s+custom)\b/i },
    { tag: "Anti-Bowler", rx: /\banti[\s-]?bowler\b/i },
    { tag: "Anti-LaLo",   rx: /\blalo\b/i },
    { tag: "Rage/Poison", rx: /\brage[\s\/-]?poison\b/i }
  ];
  const tags = ["Auto-X"];
  for (const r of rules) {
    if (r.rx.test(hay) && !tags.includes(r.tag)) tags.push(r.tag);
  }
  return tags;
}

async function main() {
  console.log(`Running ALL ${allBuilders.length} builders (window: last ${MAX_AGE_HOURS}h / 7d).`);
  const thNumber = parseInt(requiredTh.replace(/\D/g, ""), 10) || 19;
  let saved = 0;
  let duplicates = 0;
  let skipped = 0;
  let consecutiveSynBlocks = 0;
  let consecutiveGasBlocks = 0;

  for (const rawHandle of allBuilders) {
    const handle = String(rawHandle).trim().replace(/^@/, "");
    if (!handle) continue;

    // Stop hammering endpoints that are returning 429/403 for the current runner IP
    const useDirectSyn = consecutiveSynBlocks < 3;
    const useGas = consecutiveGasBlocks < 3;
    const { statusIds, selfRepliesByParent, syndicationBlocked, gasBlocked } =
      await getRecentProfileData(handle, useDirectSyn, useGas);

    if (syndicationBlocked) consecutiveSynBlocks++;
    else if (useDirectSyn) consecutiveSynBlocks = 0;

    if (gasBlocked) consecutiveGasBlocks++;
    else if (useGas) consecutiveGasBlocks = 0;

    for (const id of statusIds) {
      const tweet = await fetchTweet(handle, id);
      if (!tweet) continue;

      const postTs = tweet.created_timestamp
        ? Number(tweet.created_timestamp) * 1000
        : (tweet.created_at ? Date.parse(tweet.created_at) : Date.now());

      if (postTs < CUTOFF_MS) break;

      const images = (tweet.media?.photos || []).map((p) => p.url).filter(Boolean);
      const likes = Number(tweet.likes || 0);
      if (!images.length || likes < minLikes) {
        skipped++;
        continue;
      }

      let baseLinks = extractValidLayoutLinksFromTweet(tweet, requiredTh);
      let replyText = "";
      if (baseLinks.length === 0) {
        const fromReplies = extractSelfReplyLinks(id, selfRepliesByParent, requiredTh);
        baseLinks = fromReplies.links;
        replyText = fromReplies.replyText;
      }

      if (!baseLinks.length) {
        skipped++;
        continue;
      }

      const combinedText = [tweet.text || "", replyText].filter(Boolean).join("\n");
      const payload = {
        action: "saveBase",
        base: {
          thLevel: thNumber,
          baseLink: baseLinks[0].url,
          canonicalId: baseLinks[0].canonicalId,
          baseLinks,
          imageUrl: images[0],
          images,
          creatorHandle: `@${tweet.author?.screen_name || handle}`,
          postUrl: tweet.url || `https://x.com/${handle}/status/${id}`,
          postTimestamp: postTs,
          likes,
          ccTroops: extractCcTroops(combinedText),
          tags: extractTags(combinedText),
          notes: (tweet.text || combinedText).slice(0, 140),
          copies: 0
        }
      };

      const saveRes = await fetch(APPS_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      });
      const rawText = await saveRes.text();
      let result;
      try {
        result = JSON.parse(rawText);
      } catch {
        console.error(`  -> @${handle}/${id}: non-JSON response (HTTP ${saveRes.status}): ${rawText.slice(0, 120)}`);
        continue;
      }
      console.log(`  -> @${handle}/${id}: ${result.status || result.error}`);

      if (result.status === "success") saved++;
      else if (result.status === "duplicate_blocked") duplicates++;
    }

    await sleep(1000);
  }

  console.log(`Run complete. Saved: ${saved}, Duplicates blocked: ${duplicates}, Skipped: ${skipped}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
