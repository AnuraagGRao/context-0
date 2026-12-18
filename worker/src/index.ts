export interface Env {
  DB: D1Database;
}

interface Question {
  id: number;
  category: string;
  text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  difficulty: string;
}

interface AnswerSubmission {
  questionId: number;
  selectedOption: string;
  timeSpentMs?: number;
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      "Cache-Control": "no-store, max-age=0",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Handle OPTIONS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // Health check endpoint
    if (url.pathname === "/health" || url.pathname === "/api/health") {
      try {
        const qCount = await env.DB.prepare("SELECT count(*) as count FROM questions").first<{ count: number }>();
        const catCount = await env.DB.prepare("SELECT count(*) as count FROM categories").first<{ count: number }>();
        return jsonResponse({
          status: "healthy",
          service: "context-0",
          title: "Context0 Adaptive Edge Intelligence",
          platform: "Cloudflare Workers + Cloudflare D1",
          region: "Global Edge (APAC/Singapore D1)",
          latencyTarget: "<15ms",
          totalQuestions: qCount?.count ?? 25,
          totalCategories: catCount?.count ?? 5,
          timestamp: new Date().toISOString(),
        });
      } catch (err: any) {
        return jsonResponse({ status: "degraded", error: err.message }, 500);
      }
    }

    // API: Get Categories
    if (url.pathname === "/api/categories" && request.method === "GET") {
      try {
        const { results } = await env.DB.prepare(
          `SELECT c.id, c.name, c.description, c.icon, COUNT(q.id) as question_count
           FROM categories c
           LEFT JOIN questions q ON q.category = c.name
           GROUP BY c.id, c.name, c.description, c.icon
           ORDER BY c.id ASC`
        ).all();
        return jsonResponse({ ok: true, categories: results });
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    // API: Start Quiz Session
    if (url.pathname === "/api/quiz/start" && request.method === "POST") {
      try {
        let body: { category?: string; count?: number } = {};
        try {
          body = await request.json();
        } catch {
          // default to empty
        }

        const count = Math.min(Math.max(body.count || 5, 3), 10);
        const category = body.category;

        let query = `SELECT id, category, text, option_a, option_b, option_c, option_d, difficulty FROM questions`;
        const params: any[] = [];

        if (category && category !== "All") {
          query += ` WHERE category = ?`;
          params.push(category);
        }

        query += ` ORDER BY RANDOM() LIMIT ?`;
        params.push(count);

        const { results } = await env.DB.prepare(query).bind(...params).all<Question>();

        return jsonResponse({
          ok: true,
          sessionId: crypto.randomUUID(),
          category: category || "All",
          count: results.length,
          questions: results,
        });
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    // API: Submit Quiz Answers & Grade
    if (url.pathname === "/api/quiz/submit" && request.method === "POST") {
      try {
        const body: {
          username?: string;
          category?: string;
          answers: AnswerSubmission[];
        } = await request.json();

        if (!body.answers || !Array.isArray(body.answers) || body.answers.length === 0) {
          return jsonResponse({ ok: false, error: "Answers array required" }, 400);
        }

        const ids = body.answers.map((a) => a.questionId);
        const placeholders = ids.map(() => "?").join(",");

        const { results: qRows } = await env.DB.prepare(
          `SELECT id, category, text, option_a, option_b, option_c, option_d, correct_option, explanation FROM questions WHERE id IN (${placeholders})`
        )
          .bind(...ids)
          .all<any>();

        const questionMap = new Map<number, any>();
        qRows.forEach((q) => questionMap.set(q.id, q));

        let correctCount = 0;
        let currentStreak = 0;
        let maxStreak = 0;
        let totalScore = 0;

        const results = body.answers.map((ans) => {
          const q = questionMap.get(ans.questionId);
          if (!q) {
            return {
              questionId: ans.questionId,
              isCorrect: false,
              selectedOption: ans.selectedOption,
              correctOption: "",
              explanation: "Question not found",
            };
          }

          const isCorrect = ans.selectedOption.toUpperCase() === q.correct_option.toUpperCase();
          if (isCorrect) {
            correctCount++;
            currentStreak++;
            if (currentStreak > maxStreak) maxStreak = currentStreak;
            // 100 base pts + streak bonus
            totalScore += 100 + currentStreak * 20;
          } else {
            currentStreak = 0;
          }

          return {
            questionId: q.id,
            category: q.category,
            text: q.text,
            options: {
              A: q.option_a,
              B: q.option_b,
              C: q.option_c,
              D: q.option_d,
            },
            selectedOption: ans.selectedOption.toUpperCase(),
            correctOption: q.correct_option.toUpperCase(),
            isCorrect,
            explanation: q.explanation,
          };
        });

        const totalCount = body.answers.length;
        const accuracy = Math.round((correctCount / totalCount) * 100);
        const username = (body.username || "Anonymous").trim().slice(0, 24) || "Anonymous";

        // Save to leaderboard
        await env.DB.prepare(
          `INSERT INTO leaderboard (username, score, accuracy, streak, category)
           VALUES (?, ?, ?, ?, ?)`
        )
          .bind(username, totalScore, accuracy, maxStreak, body.category || "All")
          .run();

        // Get rank
        const rankRow = await env.DB.prepare(
          `SELECT COUNT(*) + 1 as rank FROM leaderboard WHERE score > ?`
        )
          .bind(totalScore)
          .first<{ rank: number }>();

        return jsonResponse({
          ok: true,
          score: totalScore,
          accuracy,
          correctCount,
          totalCount,
          maxStreak,
          rank: rankRow?.rank ?? 1,
          results,
        });
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    // API: Leaderboard
    if (url.pathname === "/api/leaderboard" && request.method === "GET") {
      try {
        const category = url.searchParams.get("category");
        let query = `SELECT id, username, score, accuracy, streak, category, created_at FROM leaderboard`;
        const params: any[] = [];

        if (category && category !== "All") {
          query += ` WHERE category = ?`;
          params.push(category);
        }

        query += ` ORDER BY score DESC, accuracy DESC, id DESC LIMIT 15`;

        const { results } = await env.DB.prepare(query).bind(...params).all();
        return jsonResponse({ ok: true, leaderboard: results });
      } catch (err: any) {
        return jsonResponse({ ok: false, error: err.message }, 500);
      }
    }

    // Render Frontend SPA
    return new Response(renderAppHtml(), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  },
};

function renderAppHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Context0 · General knowledge quiz</title>
  <meta name="description" content="Choose a category, answer five questions, and review your score." />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Outfit:wght@300;400;500;600;700;800;900&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #0b0d10;
      --card-bg: #15181d;
      --card-hover: #1b1f25;
      --primary: #10b981;
      --primary-hover: #34d399;
      --primary-soft: rgba(16, 185, 129, 0.14);
      --accent-emerald: #10b981;
      --accent-rose: #f43f5e;
      --accent-amber: #f59e0b;
      --text: #f8fafc;
      --text-muted: #a7adb5;
      --border: #30353d;
      --border-focus: rgba(16, 185, 129, 0.65);
      --radius: 16px;
    }

    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      -webkit-tap-highlight-color: transparent;
    }

    body {
      background-color: var(--bg);
      color: var(--text);
      font-family: 'Outfit', -apple-system, BlinkMacSystemFont, sans-serif;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      overflow-x: hidden;
      position: relative;
    }

    header {
      position: relative;
      z-index: 10;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.75rem;
      padding: 1.25rem 2rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      text-decoration: none;
      color: var(--text);
    }
    .brand-logo {
      width: 36px;
      height: 36px;
      border-radius: 10px;
      background: var(--primary);
      color: #052e22;
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 900;
      font-size: 1.1rem;
    }
    .brand-name {
      font-size: 1.25rem;
      font-weight: 800;
      letter-spacing: -0.5px;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      margin-left: auto;
    }

    .icon-btn {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid var(--border);
      color: var(--text);
      min-height: 40px;
      padding: 0.55rem 0.8rem;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: all 0.2s ease;
      font-size: 0.9rem;
    }
    .icon-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      border-color: rgba(255, 255, 255, 0.25);
    }

    main {
      position: relative;
      z-index: 10;
      flex: 1;
      max-width: 960px;
      width: 100%;
      margin: 0 auto;
      padding: 2.5rem 1.5rem;
      display: flex;
      flex-direction: column;
      justify-content: center;
    }

    /* Views */
    .view {
      display: none;
    }
    .view.active {
      display: block;
    }

    /* Home View */
    .hero {
      text-align: center;
      margin-bottom: 2.5rem;
    }
    .hero-title {
      font-size: clamp(2rem, 5vw, 3.25rem);
      font-weight: 900;
      letter-spacing: -1px;
      line-height: 1.15;
      margin-bottom: 1rem;
      color: var(--text);
    }
    .hero-subtitle {
      font-size: 1.1rem;
      color: var(--text-muted);
      max-width: 600px;
      margin: 0 auto;
      line-height: 1.5;
    }

    /* Category Cards */
    .section-title {
      font-size: 1.2rem;
      font-weight: 700;
      margin-bottom: 1.25rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .categories-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 1.25rem;
      margin-bottom: 2.5rem;
    }
    .category-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 1.5rem;
      cursor: pointer;
      transition: background-color 0.2s ease, border-color 0.2s ease;
      display: flex;
      flex-direction: column;
    }
    .category-card:hover {
      background: var(--card-hover);
      border-color: var(--border-focus);
    }
    .category-card.selected {
      border-color: var(--primary);
      background: var(--primary-soft);
    }
    .category-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.75rem;
    }
    .category-count {
      font-size: 0.7rem;
      color: var(--text-muted);
      background: rgba(255, 255, 255, 0.06);
      padding: 0.2rem 0.5rem;
      border-radius: 6px;
    }
    .category-name {
      font-size: 1.2rem;
      font-weight: 700;
      margin-bottom: 0.4rem;
    }
    .category-desc {
      font-size: 0.85rem;
      color: var(--text-muted);
      line-height: 1.4;
      flex-grow: 1;
    }

    .action-panel {
      display: flex;
      flex-wrap: wrap;
      gap: 1rem;
      justify-content: center;
      align-items: center;
    }

    .btn-primary {
      background: var(--primary);
      color: #052e22;
      border: none;
      padding: 1rem 2.25rem;
      border-radius: 12px;
      font-size: 1.1rem;
      font-weight: 700;
      cursor: pointer;
      transition: background-color 0.2s ease;
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
    }
    .btn-primary:hover {
      background: var(--primary-hover);
    }
    .btn-secondary {
      background: rgba(255, 255, 255, 0.06);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 1rem 1.75rem;
      border-radius: 12px;
      font-size: 1rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.2s ease;
      display: inline-flex;
      align-items: center;
      gap: 0.5rem;
    }
    .btn-secondary:hover {
      background: rgba(255, 255, 255, 0.12);
      border-color: rgba(255, 255, 255, 0.25);
    }

    /* Quiz Stage View */
    .quiz-container {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 2.5rem;
    }

    .quiz-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 1.5rem;
    }
    .quiz-progress-text {
      font-size: 0.85rem;
      color: var(--text-muted);
    }
    .quiz-streak {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.85rem;
      font-weight: 700;
      color: var(--accent-amber);
      background: rgba(245, 158, 11, 0.15);
      border: 1px solid rgba(245, 158, 11, 0.3);
      padding: 0.25rem 0.65rem;
      border-radius: 999px;
    }

    .progress-bar-container {
      width: 100%;
      height: 6px;
      background: rgba(255, 255, 255, 0.08);
      border-radius: 999px;
      margin-bottom: 2rem;
      overflow: hidden;
    }
    .progress-bar-fill {
      height: 100%;
      width: 0%;
      background: var(--primary);
      transition: width 0.3s ease;
    }

    .question-card {
      margin-bottom: 2rem;
    }
    .question-category-tag {
      font-size: 0.75rem;
      color: var(--text-muted);
      margin-bottom: 0.5rem;
      display: block;
    }
    .question-text {
      font-size: clamp(1.25rem, 3.5vw, 1.75rem);
      font-weight: 700;
      line-height: 1.35;
    }

    .options-grid {
      display: grid;
      grid-template-columns: 1fr;
      gap: 0.9rem;
    }
    .option-btn {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.15rem 1.4rem;
      color: var(--text);
      font-size: 1.05rem;
      text-align: left;
      cursor: pointer;
      transition: background-color 0.2s ease, border-color 0.2s ease;
      display: flex;
      align-items: center;
      gap: 1rem;
    }
    .option-btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.08);
      border-color: var(--border-focus);
    }
    .option-key {
      font-size: 0.85rem;
      font-weight: 700;
      width: 32px;
      height: 32px;
      border-radius: 8px;
      background: rgba(255, 255, 255, 0.08);
      border: 1px solid rgba(255, 255, 255, 0.15);
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    /* Option States */
    .option-btn.selected {
      border-color: var(--primary);
      background: var(--primary-soft);
    }
    .option-btn.correct {
      border-color: var(--accent-emerald) !important;
      background: rgba(16, 185, 129, 0.2) !important;
      color: #a7f3d0;
    }
    .option-btn.correct .option-key {
      background: var(--accent-emerald);
      color: #064e3b;
      border-color: var(--accent-emerald);
    }
    .option-btn.wrong {
      border-color: var(--accent-rose) !important;
      background: rgba(244, 63, 94, 0.2) !important;
      color: #fecdd3;
    }
    .option-btn.wrong .option-key {
      background: var(--accent-rose);
      color: #881337;
      border-color: var(--accent-rose);
    }

    /* Explanation popup */
    .explanation-panel {
      margin-top: 1.5rem;
      padding: 1.25rem;
      border-radius: 12px;
      background: var(--card-hover);
      border: 1px solid var(--border);
      display: none;
    }
    .explanation-title {
      font-size: 0.85rem;
      font-weight: 700;
      margin-bottom: 0.35rem;
      display: flex;
      align-items: center;
      gap: 0.4rem;
    }
    .explanation-text {
      font-size: 0.95rem;
      color: var(--text-muted);
      line-height: 1.45;
    }

    /* Results Stage */
    .results-container {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 2.5rem;
      text-align: center;
    }
    .results-score-badge {
      display: inline-flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      width: 140px;
      height: 140px;
      border-radius: 50%;
      background: var(--card-bg);
      border: 2px solid var(--primary);
      margin: 0 auto 1.5rem auto;
    }
    .score-value {
      font-size: 2.75rem;
      font-weight: 900;
      line-height: 1;
      color: #fff;
    }
    .score-label {
      font-size: 0.75rem;
      color: var(--primary);
    }

    .results-stats-row {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 1rem;
      margin-bottom: 2rem;
    }
    .stat-box {
      background: rgba(255, 255, 255, 0.04);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem;
    }
    .stat-number {
      font-size: 1.5rem;
      font-weight: 800;
      color: var(--text);
    }
    .stat-label {
      font-size: 0.75rem;
      color: var(--text-muted);
      margin-top: 0.25rem;
    }

    .save-leaderboard-box {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.25rem;
      margin-bottom: 2rem;
      display: flex;
      flex-wrap: wrap;
      gap: 0.75rem;
      align-items: center;
      justify-content: center;
    }
    .username-input {
      background: rgba(0, 0, 0, 0.4);
      border: 1px solid var(--border);
      color: white;
      padding: 0.75rem 1rem;
      border-radius: 10px;
      font-family: inherit;
      font-size: 1rem;
      outline: none;
      min-width: 220px;
      transition: border-color 0.2s ease;
    }
    .username-input:focus {
      border-color: var(--primary);
    }

    .debrief-accordion {
      text-align: left;
      margin: 2rem 0;
    }
    .debrief-title {
      font-size: 1.1rem;
      font-weight: 700;
      margin-bottom: 1rem;
    }
    .debrief-item {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1rem 1.25rem;
      margin-bottom: 0.75rem;
    }
    .debrief-item-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.4rem;
    }
    .debrief-item-q {
      font-weight: 600;
      font-size: 0.95rem;
    }
    .debrief-badge {
      font-size: 0.75rem;
      padding: 0.2rem 0.5rem;
      border-radius: 6px;
    }
    .debrief-badge.correct {
      background: rgba(16, 185, 129, 0.2);
      color: var(--accent-emerald);
    }
    .debrief-badge.wrong {
      background: rgba(244, 63, 94, 0.2);
      color: var(--accent-rose);
    }
    .debrief-explanation {
      font-size: 0.85rem;
      color: var(--text-muted);
      margin-top: 0.5rem;
      line-height: 1.4;
      border-left: 2px solid var(--primary);
      padding-left: 0.75rem;
    }

    /* Leaderboard Modal / View */
    .leaderboard-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 1rem;
      text-align: left;
    }
    .leaderboard-table th {
      font-size: 0.75rem;
      font-weight: 600;
      color: var(--text-muted);
      padding: 0.75rem 1rem;
      border-bottom: 1px solid var(--border);
    }
    .leaderboard-table td {
      padding: 1rem;
      border-bottom: 1px solid rgba(255, 255, 255, 0.05);
      font-size: 0.95rem;
    }
    .rank-cell {
      font-weight: 700;
      color: var(--text-muted);
      width: 50px;
    }
    .rank-1 { color: #f59e0b; }
    .rank-2 { color: #cbd5e1; }
    .rank-3 { color: #d97706; }

    footer {
      position: relative;
      z-index: 10;
      padding: 1.5rem;
      text-align: center;
      border-top: 1px solid var(--border);
      background: var(--bg);
      color: var(--text-muted);
      font-size: 0.85rem;
    }
    footer a {
      color: var(--text);
      text-decoration: none;
      transition: color 0.2s ease;
    }
    footer a:hover {
      color: var(--primary);
    }

    @media (max-width: 640px) {
      header { padding: 1rem 1.25rem; }
      main { padding: 1.5rem 1rem; }
      .quiz-container, .results-container { padding: 1.5rem 1.25rem; }
      .results-stats-row { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <header>
    <a href="/" class="brand">
      <div class="brand-logo">C0</div>
      <div>
        <div class="brand-name">Context0</div>
      </div>
    </a>
    <div class="header-actions">
      <button class="icon-btn" id="soundToggleBtn" type="button" title="Toggle sound" aria-label="Toggle sound" aria-pressed="true">Sound on</button>
      <button class="icon-btn" id="leaderboardBtn" type="button" title="Open leaderboard">Leaderboard</button>
    </div>
  </header>

  <main>
    <!-- VIEW 1: HOME & CATEGORY SELECTOR -->
    <section id="viewHome" class="view active">
      <div class="hero">
        <h1 class="hero-title">General knowledge quiz</h1>
        <p class="hero-subtitle">
          Choose a category, answer five questions, and review your score.
        </p>
      </div>

      <div class="section-title">
        <span>Choose a category</span>
      </div>

      <div class="categories-grid" id="categoriesGrid">
        <!-- Rendered dynamically -->
      </div>

      <div class="action-panel">
        <button class="btn-primary" id="startQuizBtn">
          <span>Start quiz</span>
        </button>
      </div>
    </section>

    <!-- VIEW 2: ACTIVE QUIZ STAGE -->
    <section id="viewQuiz" class="view">
      <div class="quiz-container">
        <div class="quiz-meta">
          <span class="quiz-progress-text" id="quizProgressText">Question 1 of 5</span>
          <div class="quiz-streak" id="streakBadge" style="display: none;">
            <span id="streakCount">0 streak</span>
          </div>
        </div>

        <div class="progress-bar-container">
          <div class="progress-bar-fill" id="progressBarFill"></div>
        </div>

        <div class="question-card">
          <span class="question-category-tag" id="questionCategory">Category</span>
          <h2 class="question-text" id="questionText">Loading question...</h2>
        </div>

        <div class="options-grid" id="optionsGrid">
          <!-- Rendered dynamically -->
        </div>

        <div class="explanation-panel" id="explanationPanel">
          <div class="explanation-title">
            <span id="explanationStatus">Explanation</span>
          </div>
          <div class="explanation-text" id="explanationText"></div>
        </div>
      </div>
    </section>

    <!-- VIEW 3: RESULTS & DEBRIEF -->
    <section id="viewResults" class="view">
      <div class="results-container">
        <div class="results-score-badge">
          <div class="score-value" id="finalScoreVal">0</div>
          <div class="score-label">Points</div>
        </div>

        <h2 style="font-size: 1.8rem; font-weight: 800; margin-bottom: 0.5rem;" id="resultsTitle">Quiz complete</h2>
        <p style="color: var(--text-muted); margin-bottom: 1.5rem;" id="resultsSubtitle">Your score and answer review are below.</p>

        <div class="results-stats-row">
          <div class="stat-box">
            <div class="stat-number" id="statAccuracy">0%</div>
            <div class="stat-label">Accuracy</div>
          </div>
          <div class="stat-box">
            <div class="stat-number" id="statCorrect">0 / 5</div>
            <div class="stat-label">Correct</div>
          </div>
          <div class="stat-box">
            <div class="stat-number" id="statStreak">0</div>
            <div class="stat-label">Best streak</div>
          </div>
        </div>

        <div class="save-leaderboard-box">
          <span style="font-size: 0.95rem; font-weight: 600;">Save your score:</span>
          <input type="text" id="usernameInput" class="username-input" placeholder="Enter your name" maxlength="20" value="Radi" />
          <button class="btn-primary" id="saveLeaderboardBtn" style="padding: 0.75rem 1.5rem; font-size: 0.95rem;">Save Score</button>
        </div>

        <div class="debrief-accordion">
          <div class="debrief-title">Answer review</div>
          <div id="debriefList"></div>
        </div>

        <div class="action-panel" style="margin-top: 1.5rem;">
          <button class="btn-primary" id="playAgainBtn">Play Again</button>
          <button class="btn-secondary" id="changeCategoryBtn">Change Category</button>
        </div>
      </div>
    </section>

    <!-- VIEW 4: LEADERBOARD -->
    <section id="viewLeaderboard" class="view">
      <div class="quiz-container">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem;">
          <div>
            <h2 style="font-size: 1.75rem; font-weight: 800;">Leaderboard</h2>
            <p style="color: var(--text-muted); font-size: 0.9rem;">Quiz scores ranked by points and accuracy.</p>
          </div>
          <button class="btn-secondary" id="backFromLeaderboardBtn">← Back</button>
        </div>

        <div style="overflow-x: auto;">
          <table class="leaderboard-table">
            <thead>
              <tr>
                <th>Rank</th>
                <th>Name</th>
                <th>Score</th>
                <th>Accuracy</th>
                <th>Streak</th>
                <th>Category</th>
              </tr>
            </thead>
            <tbody id="leaderboardTbody">
              <tr>
                <td colspan="6" style="text-align: center; color: var(--text-muted); padding: 2rem;">Loading leaderboard...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  </main>

  <footer>
    <p>
      Context0 · General knowledge quiz ·
      <a href="https://anuraaggrao.com" target="_blank" rel="noopener">Anuraag G Rao</a>
    </p>
  </footer>

  <script>
    // Audio Synthesis Engine (Zero external dependencies)
    class EdgeAudioEngine {
      constructor() {
        this.ctx = null;
        this.muted = localStorage.getItem('c0_muted') === 'true';
      }

      init() {
        if (!this.ctx) {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          this.ctx = new AudioContextClass();
        }
        if (this.ctx.state === 'suspended') {
          this.ctx.resume();
        }
      }

      playTone(freq, type, duration, gainLevel = 0.15) {
        if (this.muted) return;
        this.init();
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = type;
        osc.frequency.setValueAtTime(freq, this.ctx.currentTime);
        gain.gain.setValueAtTime(gainLevel, this.ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.0001, this.ctx.currentTime + duration);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start();
        osc.stop(this.ctx.currentTime + duration);
      }

      playClick() {
        this.playTone(600, 'sine', 0.05, 0.08);
      }

      playCorrect() {
        if (this.muted) return;
        this.init();
        const now = this.ctx.currentTime;
        [523.25, 659.25, 783.99].forEach((freq, i) => {
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(freq, now + i * 0.06);
          gain.gain.setValueAtTime(0.12, now + i * 0.06);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.06 + 0.35);
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          osc.start(now + i * 0.06);
          osc.stop(now + i * 0.06 + 0.35);
        });
      }

      playWrong() {
        if (this.muted) return;
        this.init();
        const now = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const filter = this.ctx.createBiquadFilter();
        const gain = this.ctx.createGain();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(140, now);
        osc.frequency.exponentialRampToValueAtTime(90, now + 0.25);
        filter.type = 'lowpass';
        filter.frequency.setValueAtTime(400, now);
        gain.gain.setValueAtTime(0.2, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
        osc.connect(filter);
        filter.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.25);
      }

      playFanfare() {
        if (this.muted) return;
        this.init();
        const notes = [523.25, 659.25, 783.99, 1046.5];
        const now = this.ctx.currentTime;
        notes.forEach((f, idx) => {
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(f, now + idx * 0.09);
          gain.gain.setValueAtTime(0.15, now + idx * 0.09);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.09 + 0.45);
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          osc.start(now + idx * 0.09);
          osc.stop(now + idx * 0.09 + 0.45);
        });
      }
    }

    const audio = new EdgeAudioEngine();

    // App State
    let categories = [];
    let selectedCategory = 'All';
    let currentQuiz = null;
    let currentQuestionIndex = 0;
    let userAnswers = [];
    let streak = 0;
    let maxStreak = 0;
    let isAnswering = false;

    // View Management
    function showView(viewId) {
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      const target = document.getElementById(viewId);
      if (target) target.classList.add('active');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    // Sound toggle
    const soundBtn = document.getElementById('soundToggleBtn');
    const updateSoundButton = () => {
      soundBtn.textContent = audio.muted ? 'Sound off' : 'Sound on';
      soundBtn.setAttribute('aria-pressed', String(!audio.muted));
    };
    updateSoundButton();
    soundBtn.addEventListener('click', () => {
      audio.muted = !audio.muted;
      localStorage.setItem('c0_muted', audio.muted);
      updateSoundButton();
      if (!audio.muted) audio.playClick();
    });

    // Fetch Categories
    async function loadCategories() {
      try {
        const res = await fetch('/api/categories');
        const data = await res.json();
        if (data.ok) {
          categories = data.categories;
          renderCategories();
        }
      } catch (e) {
        console.error('Failed to load categories', e);
      }
    }

    function renderCategories() {
      const container = document.getElementById('categoriesGrid');
      container.innerHTML = '';

      // All categories card
      const allCard = document.createElement('div');
      allCard.className = 'category-card' + (selectedCategory === 'All' ? ' selected' : '');
      allCard.innerHTML = \`
        <div class="category-header">
          <span class="category-count">\${categories.reduce((total, category) => total + Number(category.question_count || 0), 0)} questions</span>
        </div>
        <div class="category-name">All categories</div>
        <div class="category-desc">Questions from every available category.</div>
      \`;
      allCard.onclick = () => selectCategory('All', allCard);
      container.appendChild(allCard);

      categories.forEach(cat => {
        const card = document.createElement('div');
        card.className = 'category-card' + (selectedCategory === cat.name ? ' selected' : '');
        card.innerHTML = \`
          <div class="category-header">
            <span class="category-count">\${cat.question_count} questions</span>
          </div>
          <div class="category-name">\${cat.name}</div>
          <div class="category-desc">\${cat.description}</div>
        \`;
        card.onclick = () => selectCategory(cat.name, card);
        container.appendChild(card);
      });
    }

    function selectCategory(name, cardElement) {
      audio.playClick();
      selectedCategory = name;
      document.querySelectorAll('.category-card').forEach(c => c.classList.remove('selected'));
      cardElement.classList.add('selected');
    }

    // Start Quiz
    document.getElementById('startQuizBtn').addEventListener('click', async () => {
      audio.playClick();
      const startBtn = document.getElementById('startQuizBtn');
      startBtn.disabled = true;
      startBtn.textContent = 'Loading questions…';

      try {
        const res = await fetch('/api/quiz/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category: selectedCategory, count: 5 })
        });
        const data = await res.json();

        if (data.ok && data.questions.length > 0) {
          currentQuiz = data;
          currentQuestionIndex = 0;
          userAnswers = [];
          streak = 0;
          maxStreak = 0;
          showView('viewQuiz');
          renderCurrentQuestion();
        } else {
          alert('No questions are available in this category.');
        }
      } catch (err) {
        alert('Could not load questions: ' + err.message);
      } finally {
        startBtn.disabled = false;
        startBtn.textContent = 'Start quiz';
      }
    });

    function renderCurrentQuestion() {
      isAnswering = false;
      const q = currentQuiz.questions[currentQuestionIndex];
      const total = currentQuiz.questions.length;

      // Update progress
      document.getElementById('quizProgressText').textContent = \`Question \${currentQuestionIndex + 1} of \${total}\`;
      document.getElementById('progressBarFill').style.width = \`\${((currentQuestionIndex) / total) * 100}%\`;

      // Update streak
      const streakBadge = document.getElementById('streakBadge');
      if (streak > 0) {
        streakBadge.style.display = 'inline-flex';
        document.getElementById('streakCount').textContent = \`\${streak} streak\`;
      } else {
        streakBadge.style.display = 'none';
      }

      document.getElementById('questionCategory').textContent = q.category;
      document.getElementById('questionText').textContent = q.text;

      // Hide explanation panel from previous question
      const expPanel = document.getElementById('explanationPanel');
      expPanel.style.display = 'none';

      const optionsGrid = document.getElementById('optionsGrid');
      optionsGrid.innerHTML = '';

      const choices = [
        { key: 'A', text: q.option_a },
        { key: 'B', text: q.option_b },
        { key: 'C', text: q.option_c },
        { key: 'D', text: q.option_d },
      ];

      choices.forEach(ch => {
        const btn = document.createElement('button');
        btn.className = 'option-btn';
        btn.innerHTML = \`
          <span class="option-key">\${ch.key}</span>
          <span>\${ch.text}</span>
        \`;
        btn.onclick = () => handleAnswerSelect(q.id, ch.key, btn);
        optionsGrid.appendChild(btn);
      });
    }

    async function handleAnswerSelect(questionId, selectedKey, btnElement) {
      if (isAnswering) return;
      isAnswering = true;
      audio.playClick();

      userAnswers.push({
        questionId: questionId,
        selectedOption: selectedKey
      });

      // Highlight selected
      document.querySelectorAll('.option-btn').forEach(b => {
        b.disabled = true;
        b.classList.remove('selected');
      });
      btnElement.classList.add('selected');

      // Next question or submit
      setTimeout(() => {
        currentQuestionIndex++;
        if (currentQuestionIndex < currentQuiz.questions.length) {
          renderCurrentQuestion();
        } else {
          submitQuizResults();
        }
      }, 350);
    }

    async function submitQuizResults() {
      document.getElementById('quizProgressText').textContent = 'Grading answers…';
      document.getElementById('progressBarFill').style.width = '100%';

      try {
        const username = document.getElementById('usernameInput').value.trim() || 'Radi';
        const res = await fetch('/api/quiz/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: username,
            category: currentQuiz.category,
            answers: userAnswers
          })
        });

        const data = await res.json();
        if (data.ok) {
          if (data.accuracy >= 80) {
            audio.playFanfare();
          } else {
            audio.playCorrect();
          }
          displayResults(data);
        } else {
          alert('Could not grade quiz: ' + data.error);
        }
      } catch (e) {
        alert('Could not submit quiz: ' + e.message);
      }
    }

    function displayResults(data) {
      document.getElementById('finalScoreVal').textContent = data.score;
      document.getElementById('statAccuracy').textContent = data.accuracy + '%';
      document.getElementById('statCorrect').textContent = \`\${data.correctCount} / \${data.totalCount}\`;
      document.getElementById('statStreak').textContent = data.maxStreak;

      document.getElementById('resultsTitle').textContent = 'Quiz complete';

      // Render debrief
      const debriefList = document.getElementById('debriefList');
      debriefList.innerHTML = '';

      data.results.forEach((r, idx) => {
        const item = document.createElement('div');
        item.className = 'debrief-item';
        const isRight = r.isCorrect;
        item.innerHTML = \`
          <div class="debrief-item-header">
            <span class="debrief-item-q">\${idx + 1}. \${r.text}</span>
            <span class="debrief-badge \${isRight ? 'correct' : 'wrong'}">
              \${isRight ? 'Correct' : 'Incorrect (you chose ' + r.selectedOption + ')'}
            </span>
          </div>
          <div style="font-size: 0.85rem; color: var(--primary); margin-bottom: 0.25rem;">
            Answer: Option \${r.correctOption} — \${r.options[r.correctOption]}
          </div>
          <div class="debrief-explanation">
            \${r.explanation}
          </div>
        \`;
        debriefList.appendChild(item);
      });

      showView('viewResults');
    }

    // Save Leaderboard
    document.getElementById('saveLeaderboardBtn').addEventListener('click', async () => {
      audio.playClick();
      const saveBtn = document.getElementById('saveLeaderboardBtn');
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saved!';
      setTimeout(() => {
        loadLeaderboard();
        showView('viewLeaderboard');
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Score';
      }, 400);
    });

    document.getElementById('playAgainBtn').addEventListener('click', () => {
      audio.playClick();
      document.getElementById('startQuizBtn').click();
    });

    document.getElementById('changeCategoryBtn').addEventListener('click', () => {
      audio.playClick();
      showView('viewHome');
    });

    // Leaderboard
    document.getElementById('leaderboardBtn').addEventListener('click', () => {
      audio.playClick();
      loadLeaderboard();
      showView('viewLeaderboard');
    });

    document.getElementById('backFromLeaderboardBtn').addEventListener('click', () => {
      audio.playClick();
      showView('viewHome');
    });

    async function loadLeaderboard() {
      const tbody = document.getElementById('leaderboardTbody');
      tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">Loading leaderboard...</td></tr>';

      try {
        const res = await fetch('/api/leaderboard');
        const data = await res.json();
        if (data.ok && data.leaderboard.length > 0) {
          tbody.innerHTML = '';
          data.leaderboard.forEach((row, i) => {
            const tr = document.createElement('tr');
            const rankClass = i === 0 ? 'rank-1' : i === 1 ? 'rank-2' : i === 2 ? 'rank-3' : '';
            tr.innerHTML = \`
              <td class="rank-cell \${rankClass}">#\${i + 1}</td>
              <td style="font-weight: 700;">\${escapeHtml(row.username)}</td>
              <td style="font-weight: 700; color: var(--primary);">\${row.score}</td>
              <td>\${row.accuracy}%</td>
              <td>\${row.streak}</td>
              <td style="font-size: 0.85rem; color: var(--text-muted);">\${row.category}</td>
            \`;
            tbody.appendChild(tr);
          });
        } else {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 2rem;">No scores yet. Complete a quiz to appear here.</td></tr>';
        }
      } catch (err) {
        tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; color: var(--accent-rose); padding: 2rem;">Could not load the leaderboard.</td></tr>';
      }
    }

    function escapeHtml(str) {
      return (str || '').replace(/[&<>"']/g, m => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[m]);
    }

    // Keyboard navigation (1-4, A-D)
    window.addEventListener('keydown', (e) => {
      const viewQuiz = document.getElementById('viewQuiz');
      if (viewQuiz.classList.contains('active') && !isAnswering) {
        const key = e.key.toUpperCase();
        const map = { '1': 'A', '2': 'B', '3': 'C', '4': 'D', 'A': 'A', 'B': 'B', 'C': 'C', 'D': 'D' };
        if (map[key]) {
          const btns = document.querySelectorAll('.option-btn');
          const idx = ['A', 'B', 'C', 'D'].indexOf(map[key]);
          if (btns[idx]) btns[idx].click();
        }
      }
    });

    // Initial load
    loadCategories();
  </script>
</body>
</html>`;
}
