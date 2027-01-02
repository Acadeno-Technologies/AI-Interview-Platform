
const express = require("express");
const router = express.Router();
const { authenticate } = require("../middleware/auth");
const {
    ingestSession,
    getAttempts,
    listSessions,
    getSession,
    deleteSession,
} = require("../controllers/session.controller");

// Frontend server (protected by SESSION_INGEST_KEY if you set one)
router.post("/", ingestSession);
router.get("/attempts", getAttempts);

// Admin only
router.get("/", authenticate, listSessions);
router.get("/:id", authenticate, getSession);
router.delete("/:id", authenticate, deleteSession);

module.exports = router;