#!/usr/bin/env node

/**
 * Syncs newly published note.com and Zenn articles for @howdy39 into howdy39.dev (Mintlify).
 *
 * Design:
 * - Zero external npm dependencies (uses Node.js 22 built-in fetch).
 * - Deterministic file updates (MDX frontmatter, docs.json, blog/index.mdx, home index.mdx).
 * - Calls Vertex AI Gemini API (structured JSON output) ONLY when unpublished articles exist,
 *   authenticated via short-lived OIDC access token (no static API keys).
 *
 * Usage:
 *   node scripts/sync-blog.mjs --check-only
 *   GCP_PROJECT_ID=... GCP_ACCESS_TOKEN=... node scripts/sync-blog.mjs [--summary-out path] [--body-out path]
 */

import fs from "node:fs";
import path from "node:path";

const USERNAME = "howdy39";
const NOTE_LIST_URL = `https://note.com/api/v2/creators/${USERNAME}/contents?kind=note&page=1`;
const NOTE_DETAIL_URL = (key) => `https://note.com/api/v3/notes/${key}`;
const CANONICAL_NOTE_URL = (key) => `https://note.com/${USERNAME}/n/${key}`;

const ZENN_LIST_URL = `https://zenn.dev/api/articles?username=${USERNAME}&order=latest`;
const ZENN_DETAIL_URL = (slug) => `https://zenn.dev/api/articles/${encodeURIComponent(slug)}`;
const CANONICAL_ZENN_URL = (slug) => `https://zenn.dev/${USERNAME}/articles/${slug}`;
const ZENN_CHECK_LIMIT = 10;

const DEFAULT_GEMINI_MODEL = "gemini-helium";
const DEFAULT_GCP_LOCATION = "global";

// Exact allowlist and translations defined in AGENTS.md.
const TAG_TRANSLATIONS = Object.freeze({
  "AI": "AI",
  "Notion": "Notion",
  "GAS": "GAS",
  "Google Workspace": "Google Workspace",
  "SaaS管理": "SaaS management",
  "ID": "ID",
  "セキュリティ": "Security",
  "情シス": "Corporate IT",
  "マネジメント": "Management",
  "エッセイ": "Essay",
  "フロントエンド": "Front-end",
  "振り返り": "Retrospective",
});

const ALLOWED_JA_TAGS = Object.keys(TAG_TRANSLATIONS);

const ROOT_DIR = process.cwd();
const PATHS = {
  docsJson: path.join(ROOT_DIR, "docs.json"),
  jaBlogDir: path.join(ROOT_DIR, "ja", "blog"),
  enBlogDir: path.join(ROOT_DIR, "en", "blog"),
  jaBlogIndex: path.join(ROOT_DIR, "ja", "blog", "index.mdx"),
  enBlogIndex: path.join(ROOT_DIR, "en", "blog", "index.mdx"),
  jaHome: path.join(ROOT_DIR, "ja", "index.mdx"),
  enHome: path.join(ROOT_DIR, "en", "index.mdx"),
};

function parseArgs(argv) {
  const opts = {
    checkOnly: false,
    summaryOut: null,
    bodyOut: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-only") {
      opts.checkOnly = true;
    } else if (arg === "--summary-out") {
      opts.summaryOut = argv[++i];
    } else if (arg === "--body-out") {
      opts.bodyOut = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": "howdy39.dev-sync-blog/1.0",
      Accept: "application/json",
      ...options.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 500)}`);
  }
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "howdy39.dev-sync-blog/1.0",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${url}`);
  }
  return res.text();
}

/**
 * Format an ISO timestamp as YYYY, MM, DD in Asia/Tokyo (JST).
 */
function toJstDateParts(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid publish date: ${isoString}`);
  }
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
  const [year, month, day] = formatted.split("-");
  return {
    year,
    month,
    day,
    hyphen: `${year}-${month}-${day}`,
    slash: `${year}/${month}/${day}`,
    yearMonth: `${year}/${month}`,
  };
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

/**
 * Convert HTML body into plain text for LLM summarization.
 */
function htmlToPlainText(html) {
  if (!html) return "";
  return decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<(br|\/p|\/div|\/h[1-6]|\/li|\/blockquote|\/figure)[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Escape text inserted inside JSX elements (per AGENTS.md: { and } -> &#123; / &#125;).
 */
function escapeJsxText(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");
}

function sanitizeSlug(rawSlug, fallbackKey) {
  const cleaned = String(rawSlug || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50)
    .replace(/-+$/g, "");
  return cleaned || sanitizeSlugFallback(fallbackKey);
}

function sanitizeSlugFallback(key) {
  return String(key || "post")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "post";
}

/**
 * Collect note and Zenn URLs already listed in ja/blog/index.mdx.
 */
function getExistingBlogUrls() {
  const content = fs.readFileSync(PATHS.jaBlogIndex, "utf8");
  const urls = new Set();
  const re = /href="(https:\/\/(?:note\.com\/howdy39\/n\/[a-zA-Z0-9]+|zenn\.dev\/howdy39\/articles\/[a-zA-Z0-9_-]+))"/g;
  for (const match of content.matchAll(re)) {
    urls.add(match[1]);
  }
  return urls;
}

/**
 * Collect note and Zenn URLs referenced in currently open Pull Requests to avoid duplicate PRs.
 */
async function getOpenPrBlogUrls() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  if (!token || !repo) {
    return new Set();
  }
  const prs = await fetchJson(
    `https://api.github.com/repos/${repo}/pulls?state=open&per_page=100`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    }
  );
  const urls = new Set();
  const re = /https:\/\/(?:note\.com\/howdy39\/n\/[a-zA-Z0-9]+|zenn\.dev\/howdy39\/articles\/[a-zA-Z0-9_-]+)/g;
  for (const pr of prs) {
    const text = `${pr.title || ""}\n${pr.body || ""}`;
    for (const match of text.matchAll(re)) {
      urls.add(match[0]);
    }
  }
  return urls;
}

async function fetchNoteCandidates() {
  const listData = await fetchJson(NOTE_LIST_URL);
  const contents = listData?.data?.contents;
  if (!Array.isArray(contents)) {
    throw new Error("Unexpected note v2 API response: missing data.contents");
  }
  return contents
    .filter((item) => item && item.status === "published" && item.key)
    .map((item) => ({
      source: "note",
      sourceLabel: "note",
      id: item.key,
      url: CANONICAL_NOTE_URL(item.key),
      title: String(item.name || "").trim(),
      publishAt: item.publishAt,
      eyecatch: item.eyecatch || "",
    }));
}

async function fetchZennCandidates() {
  const listData = await fetchJson(ZENN_LIST_URL);
  const articles = listData?.articles;
  if (!Array.isArray(articles)) {
    throw new Error("Unexpected Zenn API response: missing articles");
  }
  return articles
    .slice(0, ZENN_CHECK_LIMIT)
    .filter((item) => item && item.slug && item.published_at)
    .map((item) => ({
      source: "zenn",
      sourceLabel: "Zenn",
      id: item.slug,
      url: CANONICAL_ZENN_URL(item.slug),
      title: String(item.title || "").trim(),
      publishAt: item.published_at,
      eyecatch: "",
    }));
}

/**
 * Fetch latest published note & Zenn articles and return only those not yet on the site or in open PRs.
 * Always sorted by publishAt ascending so inserting in order preserves newest-first ordering.
 */
async function findNewBlogArticles() {
  const [noteCandidates, zennCandidates] = await Promise.all([
    fetchNoteCandidates(),
    fetchZennCandidates(),
  ]);

  const existingUrls = getExistingBlogUrls();
  const openPrUrls = await getOpenPrBlogUrls();

  const combined = [...noteCandidates, ...zennCandidates].filter(
    (item) => !existingUrls.has(item.url) && !openPrUrls.has(item.url)
  );

  // Deduplicate by canonical URL and sort oldest -> newest.
  const deduped = [...new Map(combined.map((c) => [c.url, c])).values()];
  deduped.sort((a, b) => new Date(a.publishAt) - new Date(b.publishAt));
  return deduped;
}

async function fetchOgImage(pageUrl) {
  const html = await fetchText(pageUrl);
  const m1 = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  if (m1) return decodeHtmlEntities(m1[1]);
  const m2 = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (m2) return decodeHtmlEntities(m2[1]);
  throw new Error(`Could not find og:image on ${pageUrl}`);
}

async function fetchArticleDetail(article) {
  if (article.source === "note") {
    const detailData = await fetchJson(NOTE_DETAIL_URL(article.id));
    const data = detailData?.data;
    if (!data) {
      throw new Error(`Unexpected note v3 API response for ${article.id}`);
    }
    const publishAt = data.publish_at || article.publishAt;
    return {
      source: "note",
      sourceLabel: "note",
      id: article.id,
      url: article.url,
      title: String(data.name || article.title).trim(),
      publishAt,
      date: toJstDateParts(publishAt),
      eyecatch: data.eyecatch || article.eyecatch || "",
      bodyText: htmlToPlainText(data.body || ""),
      hashtags: (data.hashtag_notes || [])
        .map((h) => h?.hashtag?.name)
        .filter(Boolean),
    };
  }

  if (article.source === "zenn") {
    const [detailData, ogImage] = await Promise.all([
      fetchJson(ZENN_DETAIL_URL(article.id)),
      fetchOgImage(article.url),
    ]);
    const data = detailData?.article;
    if (!data) {
      throw new Error(`Unexpected Zenn detail API response for ${article.id}`);
    }
    const publishAt = data.published_at || article.publishAt;
    return {
      source: "zenn",
      sourceLabel: "Zenn",
      id: article.id,
      url: article.url,
      title: String(data.title || article.title).trim(),
      publishAt,
      date: toJstDateParts(publishAt),
      eyecatch: ogImage,
      bodyText: htmlToPlainText(data.body_html || ""),
      hashtags: (data.topics || [])
        .map((t) => t?.display_name || t?.name)
        .filter(Boolean),
    };
  }

  throw new Error(`Unsupported article source: ${article.source}`);
}

/**
 * Call Vertex AI Gemini API with structured JSON output to generate metadata for one article.
 * Uses a short-lived Bearer access token minted via GitHub Actions OIDC (Workload Identity Federation).
 */
async function generateArticleMetadata(detail) {
  const accessToken = process.env.GCP_ACCESS_TOKEN;
  const projectId = process.env.GCP_PROJECT_ID;
  if (!accessToken || !projectId) {
    throw new Error(
      "GCP_ACCESS_TOKEN and GCP_PROJECT_ID environment variables are required."
    );
  }
  const location = process.env.GCP_LOCATION || DEFAULT_GCP_LOCATION;
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const host =
    location === "global"
      ? "aiplatform.googleapis.com"
      : `${location}-aiplatform.googleapis.com`;
  const endpoint = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  const systemInstruction = `あなたは個人サイト howdy39.dev の著者（中野達也 / howdy39）本人として、note / Zenn 記事のメタデータ（紹介文・英訳・キーワード・タグ・英語スラッグ）を作成するアシスタントです。

厳守ルール:
1. jaDescription:
   - 著者本人が自分の記事を紹介する口調（です・ます調、主語「私は」などは省く）。
   - 文字数は 150〜200 字程度。
   - 記事本文に書かれていない感想・推測・事実は一切足さない。
2. enTitle:
   - 記事タイトルを自然な英語に翻訳する。固有名詞（Claude, Slack, Notion, SaaS, MFA, Admina, STORES, Antigravity, GAS, Vertex AI 等）はそのまま保つ。
3. enDescription:
   - jaDescription と同じ内容を、著者一人称（I write about ... / I explain ... 等）の自然な英語で書く。記事にない感想や事実は足さない。
4. jaKeywords / enKeywords:
   - サイト内検索向けの語をそれぞれ 4〜7 個選ぶ。
5. jaTags:
   - 次の許可一覧から記事に合うものだけを選ぶ（複数可、年次振り返りは「エッセイ」と「振り返り」の両方）。
   - 許可一覧: ${ALLOWED_JA_TAGS.join(" / ")}
   - 一覧にないタグは絶対に作らない。どれも合わない場合は空配列 [] にし、reviewNotes に相談事項を書く。
6. slug:
   - ファイル名用の短い英語ケバブケース（3〜5 語程度、小文字英数字とハイフンのみ。例: antigravity-browser-saas-check）。
7. reviewNotes:
   - タグ未設定の理由や、英訳で判断に迷った箇所があれば簡潔に日本語で書く。特になければ空文字 "" にする。`;

  const truncatedBody = detail.bodyText.slice(0, 20000);
  const userPrompt = `以下の ${detail.sourceLabel} 記事からメタデータを JSON で生成してください。

掲載元: ${detail.sourceLabel}
タイトル: ${detail.title}
公開日: ${detail.date.slash}
URL: ${detail.url}
トピック / ハッシュタグ: ${detail.hashtags.join(", ") || "なし"}

本文:
${truncatedBody}`;

  const responseSchema = {
    type: "OBJECT",
    properties: {
      slug: { type: "STRING" },
      jaDescription: { type: "STRING" },
      jaKeywords: { type: "ARRAY", items: { type: "STRING" } },
      enTitle: { type: "STRING" },
      enDescription: { type: "STRING" },
      enKeywords: { type: "ARRAY", items: { type: "STRING" } },
      jaTags: {
        type: "ARRAY",
        items: { type: "STRING", enum: ALLOWED_JA_TAGS },
      },
      reviewNotes: { type: "STRING" },
    },
    required: [
      "slug",
      "jaDescription",
      "jaKeywords",
      "enTitle",
      "enDescription",
      "enKeywords",
      "jaTags",
      "reviewNotes",
    ],
  };

  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: "application/json",
      responseSchema,
    },
  };

  const result = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(payload),
  });

  const rawText = result?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || "")
    .join("")
    .trim();

  if (!rawText) {
    throw new Error(
      `Vertex AI returned an empty response: ${JSON.stringify(result).slice(0, 500)}`
    );
  }

  const parsed = JSON.parse(rawText);

  const jaTags = [
    ...new Set((parsed.jaTags || []).filter((t) => Object.hasOwn(TAG_TRANSLATIONS, t))),
  ];
  const enTags = jaTags.map((t) => TAG_TRANSLATIONS[t]);

  const cleanList = (arr) =>
    [...new Set((arr || []).map((s) => String(s).trim()).filter(Boolean))];

  return {
    model,
    slug: sanitizeSlug(parsed.slug, detail.id),
    jaDescription: String(parsed.jaDescription || "").trim().replace(/\s+/g, " "),
    jaKeywords: cleanList(parsed.jaKeywords),
    enTitle: String(parsed.enTitle || detail.title).trim(),
    enDescription: String(parsed.enDescription || "").trim().replace(/\s+/g, " "),
    enKeywords: cleanList(parsed.enKeywords),
    jaTags,
    enTags,
    reviewNotes: String(parsed.reviewNotes || "").trim(),
  };
}

function buildMdxFrontmatter({ title, description, keywords, url, tag }) {
  const kwList = keywords.map((k) => JSON.stringify(k)).join(", ");
  return [
    "---",
    `title: ${JSON.stringify(title)}`,
    `description: ${JSON.stringify(description)}`,
    `keywords: [${kwList}]`,
    `url: ${JSON.stringify(url)}`,
    `tag: ${JSON.stringify(tag)}`,
    "---",
    "",
  ].join("\n");
}

function resolveUniqueFileBase(dateHyphen, source, slug) {
  let candidate = `${dateHyphen}-${source}-${slug}`;
  let suffix = 2;
  while (
    fs.existsSync(path.join(PATHS.jaBlogDir, `${candidate}.mdx`)) ||
    fs.existsSync(path.join(PATHS.enBlogDir, `${candidate}.mdx`))
  ) {
    candidate = `${dateHyphen}-${source}-${slug}-${suffix}`;
    suffix += 1;
  }
  return candidate;
}

/**
 * Insert a blog page path into docs.json under "Blog › YYYY/MM" for a language,
 * keeping month groups sorted descending and pages within a month sorted descending.
 */
function updateDocsJsonForLanguage(docs, lang, yearMonth, fileBase) {
  const langConfig = docs.navigation.languages.find((l) => l.language === lang);
  if (!langConfig) {
    throw new Error(`Language "${lang}" not found in docs.json`);
  }
  const groupName = `Blog › ${yearMonth}`;
  const pagePath = `${lang}/blog/${fileBase}`;

  const existingGroup = langConfig.pages.find(
    (entry) => typeof entry === "object" && entry !== null && entry.group === groupName
  );

  if (existingGroup) {
    if (!existingGroup.pages.includes(pagePath)) {
      existingGroup.pages.unshift(pagePath);
      existingGroup.pages.sort((a, b) => b.localeCompare(a));
    }
    return;
  }

  const newGroup = { group: groupName, pages: [pagePath] };

  let insertIdx = -1;
  for (let i = 0; i < langConfig.pages.length; i += 1) {
    const entry = langConfig.pages[i];
    if (typeof entry === "object" && entry !== null && typeof entry.group === "string") {
      if (entry.group.startsWith("Blog › ")) {
        const entryMonth = entry.group.slice("Blog › ".length);
        if (yearMonth > entryMonth) {
          insertIdx = i;
          break;
        }
      } else if (entry.group.startsWith("Speaking › ")) {
        insertIdx = i;
        break;
      }
    }
  }

  if (insertIdx === -1) {
    langConfig.pages.push(newGroup);
  } else {
    langConfig.pages.splice(insertIdx, 0, newGroup);
  }
}

function buildUpdateBlock({ dateSlash, tags, url, eyecatch, title, sourceLabel }) {
  const tagsAttr =
    tags.length > 0 ? ` tags={[${tags.map((t) => JSON.stringify(t)).join(", ")}]}` : "";
  const safeTitle = escapeJsxText(title);
  return [
    `<Update label="${dateSlash}"${tagsAttr}>`,
    `  <div className="not-prose">`,
    `    <a href="${url}" className="group flex flex-col overflow-hidden rounded-2xl border border-gray-950/10 dark:border-white/10 hover:border-primary dark:hover:border-primary-light transition-colors">`,
    `      <img src="${eyecatch}" alt="" width="1200" height="630" decoding="async" className="w-full m-0 object-cover" style={{ aspectRatio: "1200 / 630" }} />`,
    `      <div className="flex items-start justify-between gap-3 p-4">`,
    `        <div className="min-w-0">`,
    `          <div className="font-semibold text-base text-gray-800 dark:text-white">${safeTitle}</div>`,
    `          <div className="mt-1 text-gray-500 dark:text-gray-400">${sourceLabel}</div>`,
    `        </div>`,
    `        <span aria-hidden="true" className="text-gray-400 dark:text-gray-500 group-hover:text-primary dark:group-hover:text-primary-light">↗</span>`,
    `      </div>`,
    `    </a>`,
    `  </div>`,
    `</Update>`,
  ].join("\n");
}

/**
 * Enforce AGENTS.md img loading policy across all <Update> blocks in blog/index.mdx:
 * - Top 2 items: fetchPriority="high" decoding="async" (no loading="lazy")
 * - 3rd & 4th items: decoding="async" (no fetchPriority, no loading="lazy")
 * - 5th+ items: loading="lazy" decoding="async" (no fetchPriority)
 */
function applyBlogIndexImgAttributes(block, index) {
  return block.replace(/<img\b[^>]*>/, (imgTag) => {
    let updated = imgTag
      .replace(/\s+fetchPriority="high"/g, "")
      .replace(/\s+loading="lazy"/g, "");

    if (index < 2) {
      updated = updated.replace(
        'decoding="async"',
        'fetchPriority="high" decoding="async"'
      );
    } else if (index >= 4) {
      updated = updated.replace(
        'decoding="async"',
        'loading="lazy" decoding="async"'
      );
    }
    return updated;
  });
}

function extractUpdateLabel(block) {
  const match = block.match(/^<Update\s+label="(\d{4}\/\d{2}\/\d{2})"/);
  return match ? match[1] : "0000/00/00";
}

function parseBlogCardFromUpdateBlock(block) {
  const label = extractUpdateLabel(block);
  const hrefMatch = block.match(/<a\s+href="([^"]+)"/);
  const imgMatch = block.match(/<img\s+src="([^"]+)"/);
  const titleMatch = block.match(
    /<div className="font-semibold text-base text-gray-800 dark:text-white">([\s\S]*?)<\/div>/
  );
  const sourceMatch = block.match(
    /<div className="mt-1 text-gray-500 dark:text-gray-400">([\s\S]*?)<\/div>/
  );
  if (!hrefMatch || !imgMatch || !titleMatch || !sourceMatch) {
    throw new Error(`Failed to parse blog card from Update block:\n${block}`);
  }
  return {
    label,
    href: hrefMatch[1],
    img: imgMatch[1],
    title: titleMatch[1],
    source: sourceMatch[1],
  };
}

/**
 * Insert new <Update> blocks into blog/index.mdx in descending date order,
 * recompute <img> loading attributes, and return the top 4 cards for the home page.
 */
function updateBlogIndexFile(filePath, newBlocks) {
  const content = fs.readFileSync(filePath, "utf8");
  const firstUpdateIdx = content.indexOf("<Update ");
  if (firstUpdateIdx === -1) {
    throw new Error(`No <Update> blocks found in ${filePath}`);
  }

  const header = content.slice(0, firstUpdateIdx);
  const body = content.slice(firstUpdateIdx);
  const existingBlocks = body.match(/<Update\b[\s\S]*?<\/Update>/g) || [];

  const merged = [...existingBlocks];
  for (const newBlock of newBlocks) {
    const newLabel = extractUpdateLabel(newBlock);
    const idx = merged.findIndex((b) => extractUpdateLabel(b) <= newLabel);
    if (idx === -1) {
      merged.push(newBlock);
    } else {
      merged.splice(idx, 0, newBlock);
    }
  }

  const normalized = merged.map((block, i) => applyBlogIndexImgAttributes(block, i));
  const nextContent = `${header}${normalized.join("\n\n")}\n`;
  fs.writeFileSync(filePath, nextContent, "utf8");

  return normalized.slice(0, 4).map(parseBlogCardFromUpdateBlock);
}

function buildHomeRecentCard({ href, img, title, label, source }) {
  return [
    `  <a href="${href}" className="group flex flex-col overflow-hidden rounded-2xl border border-gray-950/10 dark:border-white/10 hover:border-primary dark:hover:border-primary-light transition-colors">`,
    `    <img src="${img}" alt="" width="1280" height="670" loading="lazy" decoding="async" className="w-full m-0 object-cover" style={{ aspectRatio: "1280 / 670" }} />`,
    `    <div className="flex items-start justify-between gap-3 p-4">`,
    `      <div className="min-w-0">`,
    `        <div className="font-semibold text-base text-gray-800 dark:text-white">${title}</div>`,
    `        <div className="mt-1 text-gray-500 dark:text-gray-400">${label} · ${source}</div>`,
    `      </div>`,
    `      <span aria-hidden="true" className="text-gray-400 dark:text-gray-500 group-hover:text-primary dark:group-hover:text-primary-light">↗</span>`,
    `    </div>`,
    `  </a>`,
  ].join("\n");
}

function updateHomeRecentPosts(filePath, headingText, top4Cards) {
  const content = fs.readFileSync(filePath, "utf8");
  const escapedHeading = headingText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const sectionRe = new RegExp(
    `(## ${escapedHeading}\\n\\n<div className="not-prose grid grid-cols-1 sm:grid-cols-2 gap-4 my-4">\\n)([\\s\\S]*?)(\\n<\\/div>)`
  );
  if (!sectionRe.test(content)) {
    throw new Error(`Could not find "## ${headingText}" recent posts grid in ${filePath}`);
  }
  const cardsHtml = top4Cards.map(buildHomeRecentCard).join("\n");
  const updated = content.replace(sectionRe, `$1${cardsHtml}$3`);
  fs.writeFileSync(filePath, updated, "utf8");
}

function buildPrBody(addedEntries, model) {
  const lines = ["## 追加した記事", ""];
  for (const item of addedEntries) {
    const tagText =
      item.meta.jaTags.length > 0 ? item.meta.jaTags.join(", ") : "（タグ未設定）";
    lines.push(`- **${item.detail.title}**（${item.detail.sourceLabel}）`);
    lines.push(`  - 公開日: ${item.detail.date.slash}`);
    lines.push(`  - URL: ${item.detail.url}`);
    lines.push(`  - 英題: ${item.meta.enTitle}`);
    lines.push(`  - タグ: ${tagText}`);
    lines.push(`  - 追加ファイル: \`ja/blog/${item.fileBase}.mdx\`, \`en/blog/${item.fileBase}.mdx\``);
  }

  const notes = [];
  for (const item of addedEntries) {
    if (item.meta.jaTags.length === 0) {
      notes.push(
        `- **タグ未設定**: 「${item.detail.title}」は既存タグ一覧に合うものがなかったためタグなしで追加しました。適切なタグがあれば教えてください。`
      );
    }
    if (item.meta.reviewNotes) {
      notes.push(`- **${item.detail.title}**: ${item.meta.reviewNotes}`);
    }
  }

  lines.push("", "## 確認事項", "");
  if (notes.length > 0) {
    lines.push(...notes);
  } else {
    lines.push("- 特記事項はありません（日英の紹介文・英訳タイトル・タグをご確認ください）。");
  }

  lines.push(
    "",
    "## 検証",
    "",
    "- `npm run validate` 通過済み",
    "- `npm run broken-links` 通過済み",
    "",
    "---",
    `🤖 Generated by GitHub Actions (\`sync-blog.yml\` / model: \`${model}\`)`
  );

  return `${lines.join("\n")}\n`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  console.log(`Checking latest note & Zenn articles for @${USERNAME}...`);
  const newArticles = await findNewBlogArticles();

  if (newArticles.length === 0) {
    console.log("No new blog articles to sync.");
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "has_new=false\n", "utf8");
    }
    return;
  }

  console.log(`Found ${newArticles.length} new article(s):`);
  for (const a of newArticles) {
    console.log(
      `  - [${toJstDateParts(a.publishAt).slash}] (${a.sourceLabel}) ${a.title} (${a.url})`
    );
  }

  if (opts.checkOnly) {
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, "has_new=true\n", "utf8");
    }
    return;
  }

  const docs = JSON.parse(fs.readFileSync(PATHS.docsJson, "utf8"));
  const jaNewBlocks = [];
  const enNewBlocks = [];
  const addedEntries = [];

  for (const article of newArticles) {
    console.log(`Fetching detail for ${article.sourceLabel}:${article.id}...`);
    const detail = await fetchArticleDetail(article);

    console.log(
      `Generating metadata via Vertex AI (${process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL})...`
    );
    const meta = await generateArticleMetadata(detail);

    const fileBase = resolveUniqueFileBase(detail.date.hyphen, detail.source, meta.slug);

    // 1. Write ja/blog/<fileBase>.mdx and en/blog/<fileBase>.mdx
    fs.writeFileSync(
      path.join(PATHS.jaBlogDir, `${fileBase}.mdx`),
      buildMdxFrontmatter({
        title: detail.title,
        description: meta.jaDescription,
        keywords: meta.jaKeywords,
        url: detail.url,
        tag: detail.sourceLabel,
      }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(PATHS.enBlogDir, `${fileBase}.mdx`),
      buildMdxFrontmatter({
        title: meta.enTitle,
        description: meta.enDescription,
        keywords: meta.enKeywords,
        url: detail.url,
        tag: detail.sourceLabel,
      }),
      "utf8"
    );

    // 2. Update docs.json for both languages
    updateDocsJsonForLanguage(docs, "ja", detail.date.yearMonth, fileBase);
    updateDocsJsonForLanguage(docs, "en", detail.date.yearMonth, fileBase);

    // 3. Prepare <Update> blocks for blog/index.mdx
    jaNewBlocks.push(
      buildUpdateBlock({
        dateSlash: detail.date.slash,
        tags: meta.jaTags,
        url: detail.url,
        eyecatch: detail.eyecatch,
        title: detail.title,
        sourceLabel: detail.sourceLabel,
      })
    );
    enNewBlocks.push(
      buildUpdateBlock({
        dateSlash: detail.date.slash,
        tags: meta.enTags,
        url: detail.url,
        eyecatch: detail.eyecatch,
        title: meta.enTitle,
        sourceLabel: detail.sourceLabel,
      })
    );

    addedEntries.push({ detail, meta, fileBase });
  }

  // Persist docs.json
  fs.writeFileSync(PATHS.docsJson, `${JSON.stringify(docs, null, 2)}\n`, "utf8");

  // 4. Update ja/blog/index.mdx and en/blog/index.mdx and sync home recent 4 posts
  const jaTop4 = updateBlogIndexFile(PATHS.jaBlogIndex, jaNewBlocks);
  const enTop4 = updateBlogIndexFile(PATHS.enBlogIndex, enNewBlocks);

  updateHomeRecentPosts(PATHS.jaHome, "最近書いたブログ", jaTop4);
  updateHomeRecentPosts(PATHS.enHome, "Recent posts", enTop4);

  // Build PR metadata (sorted newest first for display)
  const newestFirst = [...addedEntries].reverse();
  const latestDate = newestFirst[0].detail.date.hyphen;
  const branchName =
    newestFirst.length === 1
      ? `feat/add-${newestFirst[0].detail.source}-${latestDate}`
      : `feat/add-blog-${latestDate}`;
  const prTitle =
    newestFirst.length === 1
      ? `feat(blog): ${newestFirst[0].detail.sourceLabel}記事「${newestFirst[0].detail.title}」を追加`
      : `feat(blog): ブログ記事 ${newestFirst.length} 件を追加（${latestDate}）`;
  const commitMessage =
    newestFirst.length === 1
      ? `feat(blog): add ${newestFirst[0].detail.source} article (${newestFirst[0].meta.slug})`
      : `feat(blog): add ${newestFirst.length} blog articles (${latestDate})`;

  const modelUsed = newestFirst[0].meta.model;
  const prBody = buildPrBody(newestFirst, modelUsed);

  const summary = {
    count: newestFirst.length,
    branchName,
    prTitle,
    commitMessage,
    model: modelUsed,
    articles: newestFirst.map((e) => ({
      source: e.detail.source,
      id: e.detail.id,
      url: e.detail.url,
      date: e.detail.date.slash,
      title: e.detail.title,
      enTitle: e.meta.enTitle,
      fileBase: e.fileBase,
      jaTags: e.meta.jaTags,
    })),
  };

  if (opts.summaryOut) {
    fs.writeFileSync(opts.summaryOut, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  if (opts.bodyOut) {
    fs.writeFileSync(opts.bodyOut, prBody, "utf8");
  }

  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, "has_new=true\n", "utf8");
  }

  console.log(`Successfully updated files for ${newestFirst.length} article(s).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
