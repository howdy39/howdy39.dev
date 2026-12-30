#!/usr/bin/env node

/**
 * Independent AI PR reviewer with strict deterministic guardrails for howdy39.dev.
 *
 * Security model (designed for public repositories):
 * - Runs from trusted `main` branch code (via `workflow_run` after `CI` succeeds).
 * - NEVER checks out or executes code from the PR head branch; reads metadata & diffs
 *   strictly through the GitHub REST API.
 * - Guardrail 1 (deterministic code): Only auto-reviews PRs authored by `howdy39-dev-bot[bot]`
 *   whose changed files are 100% within the blog sync allowlist (no `.github/**`, `scripts/**`,
 *   `package.json`, `style.css`, etc.) and within safe size limits. Any bot PR touching a
 *   disallowed path is immediately escalated to human review with a label and comment.
 * - Guardrail 2 (independent AI model): Cross-checks the PR diff against the actual source
 *   note.com article body via Vertex AI (`gemini-4-neon`, keyless OIDC). Only approves when
 *   every structured check passes with zero concerns.
 */

import fs from "node:fs";

const DEFAULT_GEMINI_MODEL = "gemini-4-neon";
const DEFAULT_GCP_LOCATION = "global";
const DEFAULT_ALLOWED_AUTHOR = "howdy39-dev-bot[bot]";
const DEFAULT_OWNER_AUTHOR = "howdy39";
const HUMAN_REVIEW_LABEL = "needs-human-review";

const ALLOWED_EXACT_FILES = new Set([
  "docs.json",
  "ja/blog/index.mdx",
  "en/blog/index.mdx",
  "ja/index.mdx",
  "en/index.mdx",
]);

const ALLOWED_BLOG_POST_RE =
  /^(ja|en)\/blog\/\d{4}-\d{2}-\d{2}-(note|zenn)-[a-z0-9-]+\.mdx$/;

const ALLOWED_JA_TAGS = [
  "AI",
  "Notion",
  "GAS",
  "Google Workspace",
  "SaaS管理",
  "ID",
  "セキュリティ",
  "情シス",
  "マネジメント",
  "エッセイ",
  "フロントエンド",
  "振り返り",
];

const MAX_CHANGED_FILES = 25;
const MAX_TOTAL_DELETIONS = 80;

function parseArgs(argv) {
  const opts = {
    prNumber: null,
    checkOnly: false,
    dryRun: false,
    ignoreAuthor: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pr") {
      opts.prNumber = Number(argv[++i]);
    } else if (arg === "--check-only") {
      opts.checkOnly = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--ignore-author") {
      opts.ignoreAuthor = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!opts.prNumber || !Number.isInteger(opts.prNumber) || opts.prNumber <= 0) {
    throw new Error("--pr <positive integer> is required.");
  }
  if (opts.ignoreAuthor && !opts.dryRun) {
    throw new Error("--ignore-author can only be used together with --dry-run.");
  }
  return opts;
}

function setGitHubOutput(key, value) {
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`, "utf8");
  }
}

function appendStepSummary(markdown) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, "utf8");
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      "User-Agent": "howdy39.dev-ai-review/1.0",
      Accept: "application/json",
      ...options.headers,
    },
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 500)}`);
  }
  if (res.status === 204) return null;
  return res.json();
}

function githubHeaders() {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN environment variable is required.");
  }
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

function getRepo() {
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo) {
    throw new Error("GITHUB_REPOSITORY environment variable is required.");
  }
  return repo;
}

async function fetchPullRequest(repo, prNumber) {
  return fetchJson(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    headers: githubHeaders(),
  });
}

async function fetchPullRequestFiles(repo, prNumber) {
  const files = [];
  let page = 1;
  while (true) {
    const batch = await fetchJson(
      `https://api.github.com/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      { headers: githubHeaders() }
    );
    files.push(...batch);
    if (batch.length < 100) break;
    page += 1;
  }
  return files;
}

function isAllowedBlogPath(filename) {
  return ALLOWED_EXACT_FILES.has(filename) || ALLOWED_BLOG_POST_RE.test(filename);
}

/**
 * Guardrail 1: Deterministic policy check before any LLM call.
 *
 * Modes:
 * - "bot_automerge": PR authored by howdy39-dev-bot[bot] (strict blog allowlist; can Approve + Auto-merge).
 * - "owner_comment": PR authored by repository owner (howdy39) from the same repo (comment-only review; NEVER approves or merges).
 */
function evaluateGuardrails(pr, files, repo, opts) {
  const allowedAuthor = process.env.ALLOWED_PR_AUTHOR || DEFAULT_ALLOWED_AUTHOR;
  const ownerAuthor = process.env.OWNER_PR_AUTHOR || DEFAULT_OWNER_AUTHOR;
  const author = pr.user?.login || "";
  const isBotAuthor = author === allowedAuthor;
  const isOwnerAuthor = author === ownerAuthor;

  if (!opts.dryRun) {
    if (pr.state !== "open") {
      return { eligible: false, escalate: false, mode: "skip", reason: `PR is not open (state=${pr.state}).` };
    }
    if (pr.draft) {
      return { eligible: false, escalate: false, mode: "skip", reason: "PR is a draft." };
    }
  }

  if (pr.base?.ref !== "main") {
    return {
      eligible: false,
      escalate: isBotAuthor,
      mode: "skip",
      reason: `Base branch is "${pr.base?.ref}", not "main".`,
    };
  }

  if (pr.head?.repo?.full_name !== repo) {
    return {
      eligible: false,
      escalate: false,
      mode: "skip",
      reason: `PR originates from a fork (${pr.head?.repo?.full_name || "unknown"}). Human review required.`,
    };
  }

  // Owner PRs (same repo, not fork): comment-only review, never auto-approve/auto-merge.
  if (isOwnerAuthor && !opts.ignoreAuthor) {
    if (files.length === 0) {
      return { eligible: false, escalate: false, mode: "skip", reason: "No changed files to review." };
    }
    return {
      eligible: true,
      escalate: false,
      mode: "owner_comment",
      reason: `Owner PR by "${author}" eligible for comment-only AI review.`,
    };
  }

  if (!isBotAuthor && !opts.ignoreAuthor) {
    return {
      eligible: false,
      escalate: false,
      mode: "skip",
      reason: `PR author "${author}" is neither bot ("${allowedAuthor}") nor owner ("${ownerAuthor}"). Skipping.`,
    };
  }

  const violations = [];
  if (files.length === 0) {
    violations.push("変更ファイルが 0 件です。");
  }
  if (files.length > MAX_CHANGED_FILES) {
    violations.push(`変更ファイル数が上限を超えています（${files.length} > ${MAX_CHANGED_FILES}）。`);
  }

  let totalDeletions = 0;
  for (const file of files) {
    totalDeletions += file.deletions || 0;
    if (!isAllowedBlogPath(file.filename)) {
      violations.push(`許可リスト外のファイルが変更されています: \`${file.filename}\` (${file.status})`);
    }
    if (file.status === "removed" || file.status === "renamed") {
      violations.push(`ファイルの削除・リネームは自動承認の対象外です: \`${file.filename}\` (${file.status})`);
    }
  }

  if (totalDeletions > MAX_TOTAL_DELETIONS) {
    violations.push(`削除行数が上限を超えています（${totalDeletions} > ${MAX_TOTAL_DELETIONS}）。`);
  }

  if (violations.length > 0) {
    return {
      eligible: false,
      escalate: isBotAuthor,
      mode: "bot_automerge",
      reason: violations.join(" / "),
      violations,
    };
  }

  return {
    eligible: true,
    escalate: false,
    mode: "bot_automerge",
    reason: "All deterministic guardrails passed.",
  };
}

async function hasAlreadyReviewedCommit(repo, prNumber, commitSha) {
  const reviews = await fetchJson(
    `https://api.github.com/repos/${repo}/pulls/${prNumber}/reviews?per_page=100`,
    { headers: githubHeaders() }
  );
  return reviews.some(
    (r) =>
      r.commit_id === commitSha &&
      r.user?.login === "github-actions[bot]" &&
      typeof r.body === "string" &&
      r.body.includes("ai-review.yml")
  );
}

async function ensureHumanReviewLabel(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/labels`, {
    method: "POST",
    headers: {
      ...githubHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: HUMAN_REVIEW_LABEL,
      color: "d93f0b",
      description: "AI 自動承認の対象外または懸念ありのため人間レビューが必要",
    }),
  });
  // 201 Created or 422 Already Exists are both fine.
  if (!res.ok && res.status !== 422) {
    const text = await res.text().catch(() => "");
    console.warn(`Could not ensure label ${HUMAN_REVIEW_LABEL}: HTTP ${res.status} ${text}`);
  }
}

async function addLabel(repo, prNumber, label) {
  await ensureHumanReviewLabel(repo);
  await fetchJson(`https://api.github.com/repos/${repo}/issues/${prNumber}/labels`, {
    method: "POST",
    headers: {
      ...githubHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ labels: [label] }),
  });
}

async function postIssueComment(repo, prNumber, body) {
  await fetchJson(`https://api.github.com/repos/${repo}/issues/${prNumber}/comments`, {
    method: "POST",
    headers: {
      ...githubHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ body }),
  });
}

async function submitPrReview(repo, prNumber, commitId, event, body) {
  await fetchJson(`https://api.github.com/repos/${repo}/pulls/${prNumber}/reviews`, {
    method: "POST",
    headers: {
      ...githubHeaders(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      commit_id: commitId,
      event,
      body,
    }),
  });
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

async function fetchOgImage(pageUrl) {
  const res = await fetch(pageUrl, {
    headers: {
      "User-Agent": "howdy39.dev-ai-review/1.0",
      Accept: "text/html,application/xhtml+xml",
    },
  });
  if (!res.ok) return "";
  const html = await res.text();
  const m1 = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
  if (m1) return decodeHtmlEntities(m1[1]);
  const m2 = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  if (m2) return decodeHtmlEntities(m2[1]);
  return "";
}

/**
 * Fetch the real note.com / Zenn source articles referenced in added blog MDX files
 * so the reviewer model can verify facts and catch hallucinations.
 */
async function fetchReferencedSourceArticles(files) {
  const noteKeys = new Set();
  const zennSlugs = new Set();
  const noteRe = /https:\/\/note\.com\/howdy39\/n\/([a-zA-Z0-9]+)/g;
  const zennRe = /https:\/\/zenn\.dev\/howdy39\/articles\/([a-zA-Z0-9_-]+)/g;

  for (const file of files) {
    if (file.filename.startsWith("ja/blog/") && file.filename !== "ja/blog/index.mdx") {
      const patch = file.patch || "";
      for (const match of patch.matchAll(noteRe)) noteKeys.add(match[1]);
      for (const match of patch.matchAll(zennRe)) zennSlugs.add(match[1]);
    }
  }

  const articles = [];
  for (const key of noteKeys) {
    const url = `https://note.com/howdy39/n/${key}`;
    try {
      const detail = await fetchJson(`https://note.com/api/v3/notes/${key}`);
      const d = detail?.data;
      if (d) {
        articles.push({
          source: "note",
          url,
          title: d.name || "",
          publishAt: d.publish_at || "",
          eyecatch: d.eyecatch || "",
          bodyText: htmlToPlainText(d.body || "").slice(0, 15000),
        });
      }
    } catch (err) {
      articles.push({ source: "note", url, fetchError: String(err.message || err) });
    }
  }

  for (const slug of zennSlugs) {
    const url = `https://zenn.dev/howdy39/articles/${slug}`;
    try {
      const [detail, eyecatch] = await Promise.all([
        fetchJson(`https://zenn.dev/api/articles/${encodeURIComponent(slug)}`),
        fetchOgImage(url),
      ]);
      const a = detail?.article;
      if (a) {
        articles.push({
          source: "Zenn",
          url,
          title: a.title || "",
          publishAt: a.published_at || "",
          eyecatch,
          bodyText: htmlToPlainText(a.body_html || "").slice(0, 15000),
        });
      }
    } catch (err) {
      articles.push({ source: "Zenn", url, fetchError: String(err.message || err) });
    }
  }

  return articles;
}

/**
 * Guardrail 2: Independent review via Vertex AI (default: gemini-4-neon).
 */
async function runVertexAiReview(pr, files, sourceArticles) {
  const accessToken = process.env.GCP_ACCESS_TOKEN;
  const projectId = process.env.GCP_PROJECT_ID;
  if (!accessToken || !projectId) {
    throw new Error("GCP_ACCESS_TOKEN and GCP_PROJECT_ID environment variables are required.");
  }
  const location = process.env.GCP_LOCATION || DEFAULT_GCP_LOCATION;
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const host =
    location === "global"
      ? "aiplatform.googleapis.com"
      : `${location}-aiplatform.googleapis.com`;
  const endpoint = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  const systemInstruction = `あなたは個人サイト howdy39.dev（Mintlify 製）の厳格かつ公正な PR レビュアーです。
自動生成された note / Zenn 記事追加 PR の差分と、実際の元記事本文を突き合わせ、自動承認（Approve & Auto-merge）して問題ないかを審査します。

審査基準（すべて問題ない場合のみ approve: true にする）:
1. 事実整合性: 日英の description に、元記事本文に書いていない感想・推測・誇張・事実の捏造が混ざっていないこと。
2. 日本語 description: 著者自身の紹介口調（です・ます調、主語省略）で、おおよそ 150〜200 字（許容幅 120〜240 字）に収まっていること。
3. 英語翻訳の品質: 英題と英語 description が自然で明確な誤訳・意味の取り違えがなく、一人称文体になっていること。
4. タグ妥当性: 許可一覧（${ALLOWED_JA_TAGS.join(" / ")}）のタグだけが使われており、記事内容と合っていること。もし「タグ未設定で人間判断が必要」または「明らかに不適切なタグ」がある場合は approve: false にすること。
5. メタデータ・構造整合性: 掲載元（note / Zenn）、URL・公開日（JST）・OGP 画像 URL が元記事と一致し、日英の個別 .mdx / docs.json / blog/index.mdx（先頭 2 件 fetchPriority="high"、先頭 4 件 loading="lazy" なし、5 件目以降 loading="lazy"）/ ホーム 4 件が整合していること。

注意:
- スタイル上の些細な好み（「こう表現するともっと良いかも」程度）だけで approve: false にしないこと。明確な誤り・捏造・ルール違反・人間判断が必要な曖昧さがある場合のみ approve: false にする。
- approve: true のとき、concerns は必ず空配列 [] にすること。`;

  const diffSummary = files
    .map(
      (f) =>
        `### ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n\`\`\`diff\n${(f.patch || "").slice(0, 8000)}\n\`\`\``
    )
    .join("\n\n");

  const sourcesText =
    sourceArticles.length > 0
      ? sourceArticles
          .map((a) =>
            a.fetchError
              ? `- 掲載元: ${a.source}\n- URL: ${a.url} (取得失敗: ${a.fetchError})`
              : `- 掲載元: ${a.source}\n- URL: ${a.url}\n- タイトル: ${a.title}\n- 公開日: ${a.publishAt}\n- OGP画像: ${a.eyecatch}\n- 本文:\n${a.bodyText}`
          )
          .join("\n\n---\n\n")
      : "（参照された元記事が見つかりませんでした）";

  const userPrompt = `以下の PR を審査し、JSON で結果を返してください。

## PR 情報
- 番号: #${pr.number}
- タイトル: ${pr.title}
- 本文:
${pr.body || "(なし)"}

## 元記事（note / Zenn API から実取得）
${sourcesText}

## PR の変更差分
${diffSummary}`;

  const responseSchema = {
    type: "OBJECT",
    properties: {
      approve: { type: "BOOLEAN" },
      summary: { type: "STRING" },
      checks: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            item: { type: "STRING" },
            passed: { type: "BOOLEAN" },
            detail: { type: "STRING" },
          },
          required: ["item", "passed", "detail"],
        },
      },
      concerns: {
        type: "ARRAY",
        items: { type: "STRING" },
      },
    },
    required: ["approve", "summary", "checks", "concerns"],
  };

  const result = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: "application/json",
        responseSchema,
      },
    }),
  });

  const rawText = result?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || "")
    .join("")
    .trim();

  if (!rawText) {
    throw new Error(
      `Vertex AI returned an empty review response: ${JSON.stringify(result).slice(0, 500)}`
    );
  }

  const parsed = JSON.parse(rawText);
  const checks = Array.isArray(parsed.checks) ? parsed.checks : [];
  const concerns = (Array.isArray(parsed.concerns) ? parsed.concerns : [])
    .map((c) => String(c).trim())
    .filter(Boolean);

  const isApproved =
    parsed.approve === true &&
    concerns.length === 0 &&
    checks.length > 0 &&
    checks.every((c) => c.passed === true);

  return {
    model,
    isApproved,
    summary: String(parsed.summary || "").trim(),
    checks,
    concerns,
  };
}

function formatReviewMarkdown(review, opts) {
  const verdictLine = review.isApproved
    ? "✅ **AI 自動レビュー通過（自動承認・Auto-merge 対象）**"
    : "⚠️ **人間レビューへエスカレーション（自動承認をスキップ）**";

  const lines = [
    `## ${verdictLine}${opts.dryRun ? " [DRY RUN]" : ""}`,
    "",
    review.summary,
    "",
    "| チェック項目 | 結果 | 詳細 |",
    "| --- | :---: | --- |",
  ];

  for (const c of review.checks) {
    const icon = c.passed ? "✅" : "❌";
    const safeItem = String(c.item || "").replace(/\|/g, "\\|");
    const safeDetail = String(c.detail || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
    lines.push(`| ${safeItem} | ${icon} | ${safeDetail} |`);
  }

  if (review.concerns.length > 0) {
    lines.push("", "### 確認・修正が必要な点", "");
    for (const concern of review.concerns) {
      lines.push(`- ${concern}`);
    }
  }

  lines.push(
    "",
    "---",
    `🤖 Reviewed by GitHub Actions (\`ai-review.yml\` / model: \`${review.model}\`)`
  );
  return lines.join("\n");
}

/**
 * Comment-only AI code & content review for owner PRs via Vertex AI (default: gemini-4-neon).
 * NEVER approves or merges — provides actionable feedback grounded in AGENTS.md and security best practices.
 */
async function runOwnerPrReview(pr, files) {
  const accessToken = process.env.GCP_ACCESS_TOKEN;
  const projectId = process.env.GCP_PROJECT_ID;
  if (!accessToken || !projectId) {
    throw new Error("GCP_ACCESS_TOKEN and GCP_PROJECT_ID environment variables are required.");
  }
  const location = process.env.GCP_LOCATION || DEFAULT_GCP_LOCATION;
  const model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL;
  const host =
    location === "global"
      ? "aiplatform.googleapis.com"
      : `${location}-aiplatform.googleapis.com`;
  const endpoint = `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodeURIComponent(model)}:generateContent`;

  let agentsGuide = "";
  try {
    agentsGuide = fs.readFileSync("AGENTS.md", "utf8").slice(0, 12000);
  } catch {
    agentsGuide = "";
  }

  const systemInstruction = `あなたは個人サイト howdy39.dev（Mintlify 製・Public リポジトリ）のシニアエンジニア兼レビュアーです。
リポジトリオーナー（howdy39）が作成した PR の差分をレビューし、コメント専用の簡潔で実用的なフィードバックを日本語で返します。

レビュー観点:
1. バグ・エッジケース・壊れた構文（JSON/YAML/MDX/JS）
2. セキュリティ（Public リポジトリ前提: 秘密情報漏洩、最小権限、GitHub Actions インジェクション・Pwn Request リスク等）
3. AGENTS.md の規約との整合性（日英ページの対応漏れ、docs.json 整合性、OGP・画像属性 width/height/loading/fetchPriority、タグ表記ゆれ等）
4. 保守性・読みやすさ

方針:
- 細かい好みの押し付けや過剰な指摘は避け、本当に価値のある指摘だけを挙げる。
- 問題が見当たらなければ findings は空配列 [] にして、簡潔に LGTM 相当の所感を summary に書く。`;

  let budget = 60000;
  const diffParts = [];
  for (const f of files.slice(0, 40)) {
    const patch = (f.patch || "(binary or patch omitted)").slice(0, 10000);
    const section = `### ${f.filename} (${f.status}, +${f.additions}/-${f.deletions})\n\`\`\`diff\n${patch}\n\`\`\``;
    if (budget - section.length < 0 && diffParts.length > 0) {
      diffParts.push("（差分が大きいため残りのファイルは省略しました）");
      break;
    }
    diffParts.push(section);
    budget -= section.length;
  }

  const userPrompt = `以下の PR をレビューし、JSON で結果を返してください。

## PR 情報
- 番号: #${pr.number}
- タイトル: ${pr.title}
- 本文:
${pr.body || "(なし)"}

## リポジトリ規約（AGENTS.md 抜粋）
${agentsGuide || "(なし)"}

## PR の変更差分（計 ${files.length} ファイル）
${diffParts.join("\n\n")}`;

  const responseSchema = {
    type: "OBJECT",
    properties: {
      summary: { type: "STRING" },
      findings: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            severity: { type: "STRING", enum: ["high", "medium", "low", "nit"] },
            file: { type: "STRING" },
            detail: { type: "STRING" },
            suggestion: { type: "STRING" },
          },
          required: ["severity", "file", "detail", "suggestion"],
        },
      },
      goodPoints: {
        type: "ARRAY",
        items: { type: "STRING" },
      },
    },
    required: ["summary", "findings", "goodPoints"],
  };

  const result = await fetchJson(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        temperature: 0.2,
        responseMimeType: "application/json",
        responseSchema,
      },
    }),
  });

  const rawText = result?.candidates?.[0]?.content?.parts
    ?.map((p) => p.text || "")
    .join("")
    .trim();

  if (!rawText) {
    throw new Error(
      `Vertex AI returned an empty owner review response: ${JSON.stringify(result).slice(0, 500)}`
    );
  }

  const parsed = JSON.parse(rawText);
  return {
    model,
    summary: String(parsed.summary || "").trim(),
    findings: Array.isArray(parsed.findings) ? parsed.findings : [],
    goodPoints: (Array.isArray(parsed.goodPoints) ? parsed.goodPoints : [])
      .map((s) => String(s).trim())
      .filter(Boolean),
  };
}

function formatOwnerReviewMarkdown(review, opts) {
  const severityBadge = {
    high: "🔴 High",
    medium: "🟠 Medium",
    low: "🟡 Low",
    nit: "⚪ Nit",
  };

  const lines = [
    `## 🔍 AI コードレビュー（コメント専用・自動マージなし）${opts.dryRun ? " [DRY RUN]" : ""}`,
    "",
    review.summary,
  ];

  if (review.findings.length > 0) {
    lines.push(
      "",
      "### 指摘・確認ポイント",
      "",
      "| 重要度 | 対象ファイル | 内容 | 改善案 |",
      "| --- | --- | --- | --- |"
    );
    for (const f of review.findings) {
      const sev = severityBadge[f.severity] || f.severity;
      const safeFile = String(f.file || "").replace(/\|/g, "\\|");
      const safeDetail = String(f.detail || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      const safeSuggestion = String(f.suggestion || "").replace(/\|/g, "\\|").replace(/\n/g, " ");
      lines.push(`| ${sev} | \`${safeFile}\` | ${safeDetail} | ${safeSuggestion} |`);
    }
  } else {
    lines.push("", "✅ 特に懸念点や修正必須の指摘はありませんでした。");
  }

  if (review.goodPoints.length > 0) {
    lines.push("", "### 良い点", "");
    for (const g of review.goodPoints) {
      lines.push(`- ${g}`);
    }
  }

  lines.push(
    "",
    "---",
    `🤖 Reviewed by GitHub Actions (\`ai-review.yml\` / mode: \`owner-comment\` / model: \`${review.model}\`)`
  );
  return lines.join("\n");
}

function formatEscalationMarkdown(violations) {
  return [
    "## 🛡️ 自動承認ガードレール発動（人間レビュー必須）",
    "",
    "この PR は自動マージの安全基準（許可ファイルリスト・変更規模制限）を満たさないため、AI による自動承認・マージを行わず人間レビューへ回しました。",
    "",
    "### 検知した理由",
    ...violations.map((v) => `- ${v}`),
    "",
    "---",
    "🤖 Checked by GitHub Actions (`ai-review.yml` / deterministic guardrail)",
  ].join("\n");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repo = getRepo();

  console.log(`Inspecting PR #${opts.prNumber} on ${repo}...`);
  const pr = await fetchPullRequest(repo, opts.prNumber);
  const files = await fetchPullRequestFiles(repo, opts.prNumber);

  const guardrail = evaluateGuardrails(pr, files, repo, opts);
  console.log(
    `Guardrail result: eligible=${guardrail.eligible}, mode=${guardrail.mode}, escalate=${guardrail.escalate} (${guardrail.reason})`
  );

  if (!guardrail.eligible) {
    setGitHubOutput("eligible", "false");
    setGitHubOutput("mode", guardrail.mode);
    setGitHubOutput("decision", "skip");

    if (guardrail.escalate && !opts.dryRun) {
      const msg = formatEscalationMarkdown(guardrail.violations || [guardrail.reason]);
      await postIssueComment(repo, opts.prNumber, msg);
      await addLabel(repo, opts.prNumber, HUMAN_REVIEW_LABEL);
      console.log(`Escalated PR #${opts.prNumber} to human review.`);
    } else if (guardrail.violations?.length) {
      const msg = formatEscalationMarkdown(guardrail.violations);
      console.log(msg);
      appendStepSummary(msg);
    }
    return;
  }

  // Avoid duplicate reviews on the exact same head commit SHA (unless --dry-run).
  if (!opts.dryRun) {
    const alreadyReviewed = await hasAlreadyReviewedCommit(repo, opts.prNumber, pr.head.sha);
    if (alreadyReviewed) {
      console.log(`PR #${opts.prNumber} commit ${pr.head.sha} was already reviewed. Skipping.`);
      setGitHubOutput("eligible", "false");
      setGitHubOutput("mode", guardrail.mode);
      setGitHubOutput("decision", "skip");
      return;
    }
  }

  setGitHubOutput("eligible", "true");
  setGitHubOutput("mode", guardrail.mode);

  if (opts.checkOnly) {
    console.log(`Pre-check passed; eligible for Vertex AI review (mode=${guardrail.mode}).`);
    return;
  }

  if (guardrail.mode === "owner_comment") {
    console.log(
      `Running comment-only owner PR review via Vertex AI (${process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL})...`
    );
    const review = await runOwnerPrReview(pr, files);
    const reviewMarkdown = formatOwnerReviewMarkdown(review, opts);

    console.log("\n" + reviewMarkdown + "\n");
    appendStepSummary(reviewMarkdown);

    if (opts.dryRun) {
      setGitHubOutput("decision", "comment_dry_run");
      return;
    }

    await submitPrReview(repo, opts.prNumber, pr.head.sha, "COMMENT", reviewMarkdown);
    setGitHubOutput("decision", "comment");
    console.log(`Posted comment-only review on owner PR #${opts.prNumber}.`);
    return;
  }

  console.log("Fetching referenced source note / Zenn articles...");
  const sourceArticles = await fetchReferencedSourceArticles(files);
  console.log(`Loaded ${sourceArticles.length} source article(s).`);

  console.log(`Running independent review via Vertex AI (${process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL})...`);
  const review = await runVertexAiReview(pr, files, sourceArticles);
  const reviewMarkdown = formatReviewMarkdown(review, opts);

  console.log("\n" + reviewMarkdown + "\n");
  appendStepSummary(reviewMarkdown);

  if (opts.dryRun) {
    setGitHubOutput("decision", review.isApproved ? "approve_dry_run" : "escalate_dry_run");
    return;
  }

  if (review.isApproved) {
    await submitPrReview(repo, opts.prNumber, pr.head.sha, "APPROVE", reviewMarkdown);
    setGitHubOutput("decision", "approve");
    console.log(`Approved PR #${opts.prNumber}.`);
  } else {
    await submitPrReview(repo, opts.prNumber, pr.head.sha, "COMMENT", reviewMarkdown);
    await addLabel(repo, opts.prNumber, HUMAN_REVIEW_LABEL);
    setGitHubOutput("decision", "escalate");
    console.log(`Escalated PR #${opts.prNumber} to human review with label "${HUMAN_REVIEW_LABEL}".`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
