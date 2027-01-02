import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";

export const dynamic = "force-dynamic";
export const maxDuration = 90;

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.NEXT_PUBLIC_GEMINI_API_KEY || "";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
const GEMINI_CHAIN = Array.from(new Set([
    process.env.GEMINI_MODEL || "",
    "gemini-3.8-flash",
    "gemini-3.5-flash-lite",
    "gemini-3.6-flash",
    "gemini-3.1-flash-lite",
    "gemini-2.5-flash-lite",
].filter(Boolean)));

// Where interview sessions are stored so the admin can see EVERY student
const ADMIN_API_URL = (process.env.ADMIN_API_URL || process.env.NEXT_PUBLIC_ADMIN_API_URL || "http://localhost:5000").replace(/\/$/, "");
const INGEST_KEY = process.env.SESSION_INGEST_KEY || "";

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

async function fetchWithTimeout(url: string, init: RequestInit, ms: number) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

const isUserMsg = (m: any) => m?.role === "user" || m?.sender === "user";

const STOP = new Set(["the", "and", "that", "this", "with", "what", "how", "why", "when", "which", "your", "you", "are", "for", "can", "does", "will", "would", "could", "about", "have", "from", "into", "than", "them", "then", "there", "their", "please", "explain", "describe", "tell", "give", "example"]);

/** True only for an answer that actually tries to answer (not blank, "I don't know", or gibberish). */
function isRealAnswer(text: string): boolean {
    const t = (text || "").trim().toLowerCase();
    const words = t.split(/\s+/).filter((w) => /[a-z0-9]/.test(w));
    if (words.length < 4) return false;
    if (new Set(words).size < 3) return false;
    const withVowel = words.filter((w) => /[aeiouy]/.test(w)).length;
    if (withVowel / words.length < 0.6) return false; // keyboard mashing
    if (words.length < 9 && /(i\s*(do\s*not|don'?t)\s*know|no\s*idea|not\s*sure|\bidk\b|skip|\bpass\b|can'?t\s*say|nothing)/.test(t)) return false;
    return true;
}

interface Pair { question: string; answer: string; real: boolean }

function buildPairs(chat: any[]): Pair[] {
    const pairs: Pair[] = [];
    let lastQuestion = "";
    for (const m of chat) {
        const content = String(m?.content || "");
        if (isUserMsg(m)) {
            pairs.push({ question: lastQuestion, answer: content, real: isRealAnswer(content) });
        } else if (content.trim()) {
            lastQuestion = content;
        }
    }
    return pairs;
}

/** Without AI we can only estimate: relevance to the question + effort. Never above 45. */
function localAnswerGrade(p: Pair, subject: string): number {
    if (!p.real) return 0;
    const ans = p.answer.toLowerCase();
    const qWords = Array.from(new Set((p.question + " " + subject).toLowerCase().split(/[^a-z0-9+#.]+/).filter((w) => w.length > 3 && !STOP.has(w))));
    const hits = qWords.filter((w) => ans.includes(w)).length;
    const relevance = qWords.length ? hits / Math.min(qWords.length, 8) : 0;
    const words = ans.split(/\s+/).length;
    const effort = Math.min(1, words / 40);
    return Math.round(Math.min(45, 8 + relevance * 20 + effort * 15));
}

/** A student who answers only 1-2 questions cannot get a high score, however good those answers are. */
function completenessCap(substantive: number): number {
    if (substantive <= 0) return 0;
    if (substantive === 1) return 40;
    if (substantive === 2) return 60;
    if (substantive === 3) return 75;
    if (substantive === 4) return 90;
    return 100;
}

const clamp = (n: any, lo = 0, hi = 100) => Math.max(lo, Math.min(hi, Math.round(Number(n) || 0)));

/* ------------------------------------------------------------------ */
/* AI grading                                                          */
/* ------------------------------------------------------------------ */

const failedUntil: Record<string, number> = {};

async function askAIForJSON(prompt: string): Promise<any | null> {
    const parse = (text: string) => {
        const m = text.match(/\{[\s\S]*\}/);
        return m ? JSON.parse(m[0]) : null;
    };

    if (GROQ_API_KEY) {
        try {
            const res = await fetchWithTimeout("https://api.groq.com/openai/v1/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json", Authorization: `Bearer ${GROQ_API_KEY}` },
                body: JSON.stringify({ model: GROQ_MODEL, messages: [{ role: "user", content: prompt }], temperature: 0.1, max_tokens: 3000 }),
            }, 25000);
            if (res.ok) {
                const data = await res.json();
                const out = parse(data.choices?.[0]?.message?.content || "");
                if (out) return out;
            } else {
                console.warn(`evaluate: Groq failed (${res.status})`);
            }
        } catch { console.warn("evaluate: Groq timed out or errored"); }
    }

    if (GEMINI_API_KEY) {
        for (const model of GEMINI_CHAIN) {
            if ((failedUntil[model] || 0) > Date.now()) continue;
            try {
                const res = await fetchWithTimeout(
                    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
                    {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            contents: [{ role: "user", parts: [{ text: prompt }] }],
                            generationConfig: { responseMimeType: "application/json", temperature: 0.1, maxOutputTokens: 3000 },
                        }),
                    },
                    25000
                );
                if (!res.ok) {
                    console.warn(`evaluate: Gemini ${model} failed (${res.status})`);
                    failedUntil[model] = Date.now() + (res.status === 429 ? 60_000 : 10 * 60_000);
                    continue;
                }
                const data = await res.json();
                const text = (data.candidates?.[0]?.content?.parts || []).map((p: any) => p.text || "").join("");
                const out = parse(text);
                if (out) return out;
            } catch {
                console.warn(`evaluate: Gemini ${model} timed out or errored`);
                failedUntil[model] = Date.now() + 30_000;
            }
        }
    }
    return null;
}

function buildPrompt(pairs: Pair[], user_info: any, isVideo: boolean) {
    const shown = pairs.slice(-25);
    const qa = shown
        .map((p, i) => `#${i + 1}\nQUESTION: ${p.question.slice(0, 700)}\nSTUDENT ANSWER: ${p.answer.slice(0, 1200) || "(no answer)"}`)
        .join("\n\n");

    return `You are a STRICT interviewer grading a student's mock interview. Grade every answer on factual correctness and relevance to the question that was asked.

Subject: ${user_info?.topic || "General"}
Interview type: ${user_info?.interview_type || "Technical"}
Mode: ${isVideo ? "Video" : "Text/Voice"}

${qa}

Grading rules for each answer (score 0-100):
- Blank, "I don't know", gibberish, repeating the question, or off-topic: 0-10
- Wrong, mostly incorrect, or extremely vague: 10-35 (never above 35 for a factually wrong answer)
- Partly correct but missing key points: 35-65
- Correct and reasonably complete: 65-85
- Correct, complete, with a good example or insight: 85-100
Do NOT reward length, politeness or confidence. Be strict and honest.

Also give parameter scores (0-100) judged ONLY from the student's real answers. If answers are wrong or empty, these must be low.

Return ONLY this JSON (no markdown):
{
  "answer_grades": [ {"n": 1, "score": 0, "verdict": "correct|partial|wrong|no_answer", "note": "one short sentence"} ],
  "parameter_scores": {
    "confidence": {"score": 0, "feedback": "..."},
    "communication_clarity": {"score": 0, "feedback": "..."},
    "technical_accuracy": {"score": 0, "feedback": "..."},
    "problem_solving": {"score": 0, "feedback": "..."}
  },
  "strengths": ["only real strengths, or an empty list"],
  "areas_for_improvement": [ {"area": "...", "suggestion": "...", "resources": "..."} ]
}`;
}

/* ------------------------------------------------------------------ */
/* Scoring                                                             */
/* ------------------------------------------------------------------ */

function computeEvaluation(chat: any[], user_info: any, ai: any | null) {
    const pairs = buildPairs(chat);
    const subject = user_info?.topic || "";
    const shown = pairs.slice(-25);

    // Grade per answer
    const gradesByIndex: Record<number, { score: number; verdict?: string; note?: string }> = {};
    if (ai && Array.isArray(ai.answer_grades)) {
        for (const g of ai.answer_grades) {
            const idx = Number(g?.n) - 1;
            if (Number.isInteger(idx) && idx >= 0 && idx < shown.length) {
                gradesByIndex[idx] = { score: clamp(g.score), verdict: g.verdict, note: g.note };
            }
        }
    }
    const aiGraded = Object.keys(gradesByIndex).length > 0;

    const grades = shown.map((p, i) => {
        // A non-answer can never earn marks, whatever the AI said
        if (!p.real) return { score: 0, verdict: "no_answer", note: "No valid answer was given." };
        const g = gradesByIndex[i];
        if (g) return { score: g.score, verdict: g.verdict, note: g.note };
        return { score: localAnswerGrade(p, subject), verdict: "unverified", note: "Estimated without AI." };
    });

    const mean = grades.length ? grades.reduce((s, g) => s + g.score, 0) / grades.length : 0;
    // With AI, only answers graded 35+ count as real answers. Without AI we can only count real attempts.
    const substantive = aiGraded ? grades.filter((g) => g.score >= 35).length : grades.filter((g) => g.score > 0).length;
    let overall = Math.min(Math.round(mean), completenessCap(substantive));
    if (!aiGraded) overall = Math.min(overall, 45); // cannot verify correctness without AI
    overall = clamp(overall);

    const noValid = grades.every((g) => g.score === 0);
    const ceiling = Math.min(100, overall + 12); // soft skills can't float far above the real result

    const aiParam = (key: string, fallbackFeedback: string) => {
        const p = ai?.parameter_scores?.[key];
        const score = p ? clamp(p.score) : overall;
        return {
            score: noValid ? 0 : Math.min(score, ceiling),
            feedback: noValid
                ? "No valid answers were given, so this could not be assessed."
                : (p?.feedback ? String(p.feedback) : fallbackFeedback),
        };
    };

    const parameter_scores = {
        confidence: aiParam("confidence", "Estimated from the length and structure of the answers."),
        communication_clarity: aiParam("communication_clarity", "Estimated from how clearly the answers were written."),
        technical_accuracy: { score: noValid ? 0 : Math.min(clamp(mean), ceiling), feedback: noValid ? "No valid answers were given." : (ai?.parameter_scores?.technical_accuracy?.feedback || "Based on the correctness of each answer.") },
        problem_solving: aiParam("problem_solving", "Estimated from how well the answers addressed the questions."),
    };

    let strengths: string[] = Array.isArray(ai?.strengths) ? ai.strengths.map(String).filter(Boolean).slice(0, 4) : [];
    if (noValid || overall < 25) strengths = [];
    if (strengths.length === 0) {
        strengths = [noValid ? "No strengths could be identified because no valid answers were given." : "Some effort was shown, but the answers were not correct enough to count as strengths yet."];
    }

    let areas: any[] = Array.isArray(ai?.areas_for_improvement)
        ? ai.areas_for_improvement.filter((a: any) => a && (a.area || a.suggestion)).slice(0, 4)
        : [];
    if (noValid) {
        areas = [{
            area: "Answer every question",
            suggestion: "Write at least 2-3 sentences for each question, explaining the concept and giving an example.",
            resources: "Use the Practice Area to learn the ideal answers first, then retry the interview.",
        }];
    } else if (areas.length === 0) {
        areas = [{
            area: "Accuracy of answers",
            suggestion: "Review the fundamentals of the subject and try to give complete, correct explanations with examples.",
            resources: "Practice Area: study the ideal answers.",
        }];
    }

    const asked = shown.length;
    const general_feedback = noValid
        ? "The student did not give any valid answer, so the score is 0."
        : `${substantive} of ${asked} answers were substantially correct.${!aiGraded ? " AI grading was unavailable, so this score is only an estimate." : ""}`;

    return {
        overall_score: overall,
        parameter_scores,
        strengths,
        areas_for_improvement: areas,
        general_feedback,
        answer_grades: grades.map((g, i) => ({ question: shown[i].question.slice(0, 200), score: g.score, verdict: g.verdict, note: g.note })),
        scoring_method: aiGraded ? "ai_strict" : "local_estimate",
    };
}

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

function saveInterviewLogLocally(data: any) {
    try {
        const logsDir = path.join(process.cwd(), "interview_logs");
        if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
        const filename = `interview_${new Date().toISOString().replace(/:/g, "-")}.json`;
        fs.writeFileSync(path.join(logsDir, filename), JSON.stringify(data, null, 2));
    } catch {
        console.warn("Could not save interview log to the local filesystem.");
    }
}

// Saves the session in the admin database (MongoDB). Retries because a free Render backend may be asleep.
async function saveSessionToBackend(data: any) {
    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            const res = await fetchWithTimeout(`${ADMIN_API_URL}/sessions`, {
                method: "POST",
                headers: { "Content-Type": "application/json", ...(INGEST_KEY ? { "x-session-key": INGEST_KEY } : {}) },
                body: JSON.stringify(data),
            }, 20000);
            if (res.ok) return;
            console.warn(`evaluate: saving session to backend failed (${res.status})`);
            if (res.status === 401 || res.status === 400) return; // retrying will not help
        } catch {
            console.warn(`evaluate: backend not reachable (attempt ${attempt}/3)`);
        }
        await new Promise((r) => setTimeout(r, 8000));
    }
}

async function getPreviousAttempts(userName: string, interviewType: string): Promise<any[]> {
    try {
        const res = await fetchWithTimeout(
            `${ADMIN_API_URL}/sessions/attempts?name=${encodeURIComponent(userName)}&type=${encodeURIComponent(interviewType)}`,
            { headers: INGEST_KEY ? { "x-session-key": INGEST_KEY } : {} },
            5000
        );
        if (res.ok) {
            const json = await res.json();
            if (Array.isArray(json.data)) return json.data;
        }
    } catch { /* fall through to local files */ }

    try {
        const logsDir = path.join(process.cwd(), "interview_logs");
        if (!fs.existsSync(logsDir)) return [];
        const out: any[] = [];
        for (const file of fs.readdirSync(logsDir).filter((f) => f.endsWith(".json"))) {
            const data = JSON.parse(fs.readFileSync(path.join(logsDir, file), "utf-8"));
            if (data.user_info?.name?.toLowerCase() === userName.toLowerCase() && data.user_info?.interview_type === interviewType) {
                out.push({ date: data.timestamp, score: data.evaluation?.overall_score || 0, parameters: data.evaluation?.parameter_scores || {} });
            }
        }
        return out.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
    } catch {
        return [];
    }
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

export async function POST(req: Request) {
    try {
        const body = await req.json();
        const { chat_history, user_info } = body;

        if (!chat_history || !Array.isArray(chat_history) || chat_history.length === 0) {
            return NextResponse.json({ error: "No chat history recorded for this session" }, { status: 400 });
        }

        const isVideoMode = user_info?.mode === "video";
        const pairs = buildPairs(chat_history);

        // Only ask the AI when there is something real to grade
        let ai: any = null;
        if (pairs.some((p) => p.real)) {
            ai = await askAIForJSON(buildPrompt(pairs, user_info, isVideoMode));
        }

        const evaluation = computeEvaluation(chat_history, user_info, ai);

        const previousAttempts = user_info?.name
            ? await getPreviousAttempts(user_info.name, user_info.interview_type || "Technical")
            : [];

        let progress = null;
        if (previousAttempts.length > 0) {
            const last = previousAttempts[previousAttempts.length - 1];
            const improvement = evaluation.overall_score - last.score;
            progress = {
                total_attempts: previousAttempts.length + 1,
                previous_scores: previousAttempts.map((a) => ({ date: a.date, score: a.score })),
                improvement_from_last: improvement,
                trend: improvement > 0 ? "improving" : improvement < 0 ? "declining" : "stable",
            };
        }

        let seconds = Number(body.session_duration_seconds) || 0;
        if (!seconds && user_info?.started_at) {
            const started = new Date(user_info.started_at).getTime();
            if (Number.isFinite(started)) seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
        }
        const formattedDuration = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;

        const logData = {
            timestamp: new Date().toISOString(),
            user_info: user_info || { name: "Anonymous" },
            session_telemetry: {
                duration_seconds: seconds,
                formatted_duration: formattedDuration,
                total_questions_answered: chat_history.filter(isUserMsg).length,
                max_questions: 20,
                mode: user_info?.mode || "text",
            },
            chat_history,
            evaluation,
            progress,
        };

        saveInterviewLogLocally(logData);
        void saveSessionToBackend(logData); // runs in the background so the student does not wait

        return NextResponse.json({ ...evaluation, progress, session_telemetry: logData.session_telemetry });
    } catch (error: any) {
        console.error("Error in evaluation API:", error);
        return NextResponse.json({ error: "Evaluation failed. Please try again." }, { status: 500 });
    }
}