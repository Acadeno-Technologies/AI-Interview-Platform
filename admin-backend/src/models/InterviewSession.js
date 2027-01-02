
const mongoose = require("mongoose");

// One finished interview (text / voice / video) with its transcript and AI evaluation.
const interviewSessionSchema = new mongoose.Schema(
    {
        timestamp: { type: Date, default: Date.now, index: true },
        user_info: { type: mongoose.Schema.Types.Mixed, default: {} },
        session_telemetry: { type: mongoose.Schema.Types.Mixed, default: {} },
        chat_history: { type: [mongoose.Schema.Types.Mixed], default: [] },
        evaluation: { type: mongoose.Schema.Types.Mixed, default: {} },
        progress: { type: mongoose.Schema.Types.Mixed, default: null },

        // Flat copies used for searching / progress tracking
        name_lc: { type: String, default: "", index: true },
        email_lc: { type: String, default: "" },
        interview_type: { type: String, default: "Technical", index: true },
        score: { type: Number, default: 0 },
    },
    { timestamps: true, minimize: false }
);

module.exports = mongoose.model("InterviewSession", interviewSessionSchema);