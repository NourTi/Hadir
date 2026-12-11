const express = require('express');
const router = express.Router();

// Simple in-memory buffer for real-time viewing
let recentKeys = [];

router.post('/log-key', (req, res) => {
    const { studentId, key, timestamp } = req.body;
    
    // Add to buffer
    recentKeys.unshift({ studentId, key, timestamp });
    if (recentKeys.length > 500) recentKeys.pop();

    // Broadcast to Desktop App (if connected)
    if (global.io) {
        global.io.emit('spy:new-key', { studentId, key, timestamp });
    }

    res.json({ status: 'ok' });
});

module.exports = router;
