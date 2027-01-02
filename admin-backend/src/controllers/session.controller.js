
const InterviewSession = require("../models/InterviewSession");
const { sendSuccess, sendError } = require("../utils/response");

// If SESSION_INGEST_KEY is set on the backend, the frontend server must send the same key.
const ingestKeyOk = (req) => {
    const required = process.env.SESSION_INGEST_KEY;
    if (!required) return true;
    return req.headers["x-session-key"] === required;
};

const clip = (v, n) => (typeof v === "string" ? v.slice(0, n) : v);

/**
 * POST /sessions            (called by the frontend server after each interview)
 */
const ingestSession = async (req, res) => {
    try {
        if (!ingestKeyOk(req)) return sendError(res, 401, "Invalid session key.");

        const b = req.body || {};
        if (!Array.isArray(b.chat_history)) return sendError(res, 400, "chat_history is required.");

        const chat = b.chat_history.slice(-200).map((m) => ({
            role: clip(m.role || m.sender || "ai", 20),
            content: clip(m.content || "", 4000),
        }));

        const userInfo = b.user_info || {};
        const doc = await InterviewSession.create({
            timestamp: b.timestamp ? new Date(b.timestamp) : new Date(),
            user_info: userInfo,
            session_telemetry: b.session_telemetry || {},
            chat_history: chat,
            evaluation: b.evaluation || {},
            progress: b.progress || null,
            name_lc: String(userInfo.name || "").trim().toLowerCase(),
            email_lc: String(userInfo.email || "").trim().toLowerCase(),
            interview_type: userInfo.interview_type || "Technical",
            score: Number(b.evaluation?.overall_score) || 0,
        });

        return sendSuccess(res, 201, "Session saved.", { id: doc._id });
    } catch (err) {
        console.error("ingestSession error:", err);
        return sendError(res, 500, "Could not save session.");
    }
};

/**
 * GET /sessions/attempts?name=&type=     (frontend server, for progress tracking)
 */
const getAttempts = async (req, res) => {
    try {
        if (!ingestKeyOk(req)) return sendError(res, 401, "Invalid session key.");
        const name = String(req.query.name || "").trim().toLowerCase();
        const type = String(req.query.type || "Technical");
        if (!name) return sendSuccess(res, 200, "OK", []);

        const rows = await InterviewSession.find({ name_lc: name, interview_type: type })
            .sort({ timestamp: 1 })
            .select("timestamp score evaluation.parameter_scores")
            .limit(50)
            .lean();

        return sendSuccess(
            res,
            200,
            "OK",
            rows.map((r) => ({ date: r.timestamp, score: r.score, parameters: r.evaluation?.parameter_scores || {} }))
        );
    } catch (err) {
        console.error("getAttempts error:", err);
        return sendError(res, 500, "Could not load attempts.");
    }
};

/**
 * GET /sessions            (admin) - every student's sessions, newest first, without transcripts
 */
const listSessions = async (req, res) => {
    try {
        const rows = await InterviewSession.find({})
            .sort({ timestamp: -1 })
            .select("-chat_history -progress")
            .limit(1000)
            .lean();

        const data = rows.map((r) => ({
            id: String(r._id),
            timestamp: r.timestamp,
            user_info: r.user_info,
            session_telemetry: r.session_telemetry,
            evaluation: r.evaluation,
            score: r.score,
        }));
        return sendSuccess(res, 200, "OK", data);
    } catch (err) {
        console.error("listSessions error:", err);
        return sendError(res, 500, "Could not load sessions.");
    }
};

/**
 * GET /sessions/:id        (admin) - full session with transcript
 */
const getSession = async (req, res) => {
    try {
        const r = await InterviewSession.findById(req.params.id).lean();
        if (!r) return sendError(res, 404, "Session not found.");
        return sendSuccess(res, 200, "OK", { ...r, id: String(r._id) });
    } catch (err) {
        return sendError(res, 400, "Invalid session id.");
    }
};

/**
 * DELETE /sessions/:id     (admin)
 */
const deleteSession = async (req, res) => {
    try {
        const r = await InterviewSession.findByIdAndDelete(req.params.id);
        if (!r) return sendError(res, 404, "Session not found.");
        return sendSuccess(res, 200, "Session deleted.");
    } catch (err) {
        return sendError(res, 400, "Invalid session id.");
    }
};

module.exports = { ingestSession, getAttempts, listSessions, getSession, deleteSession };