require('dotenv').config();

const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const webpush = require('web-push');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// ── VAPID setup (keys come from .env) ─────────────────────────────────────────
webpush.setVapidDetails(
    process.env.VAPID_EMAIL,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
);

// Store connected users
const users = new Map();
// Store active group calls: callId -> { participants: Set<socketId>, hostId }
const calls = new Map();
// Store push subscriptions: socketId -> PushSubscription
const pushSubscriptions = new Map();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ── Routes ────────────────────────────────────────────────────────────────────
app.get('/', (req, res) => {
    res.render('index');
});

// Send VAPID public key to client so it can subscribe
app.get('/vapid-public-key', (req, res) => {
    res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
});

// Client saves its push subscription here
app.post('/subscribe', (req, res) => {
    const { socketId, subscription } = req.body;
    if (!socketId || !subscription) return res.status(400).json({ error: 'Missing fields' });
    pushSubscriptions.set(socketId, subscription);
    console.log('Push subscription saved for', socketId);
    res.json({ ok: true });
});

// Client removes its subscription on clean unload
app.post('/unsubscribe', (req, res) => {
    const { socketId } = req.body;
    if (socketId) pushSubscriptions.delete(socketId);
    res.json({ ok: true });
});

// ── Helper: send a push notification to a user ────────────────────────────────
async function sendPushNotification(targetSocketId, payload) {
    const sub = pushSubscriptions.get(targetSocketId);
    if (!sub) return; // user hasn't granted permission or isn't subscribed
    try {
        await webpush.sendNotification(sub, JSON.stringify(payload));
    } catch (err) {
        console.error('Push failed for', targetSocketId, err.statusCode || err.message);
        // 410 Gone = subscription expired, clean it up
        if (err.statusCode === 410) pushSubscriptions.delete(targetSocketId);
    }
}

// ── Socket.io ─────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    // User registration
    socket.on('register', (userData) => {
        users.set(socket.id, {
            id: socket.id,
            name: userData.name || `User ${socket.id.substring(0, 4)}`,
            status: 'online',
            inCall: false
        });
        io.emit('users-update', Array.from(users.values()));
        console.log('User registered:', users.get(socket.id).name);
    });

    // ── Start a new group call ────────────────────────────────────────────────
    socket.on('start-call', async (data) => {
        const { targetUserIds, callerName } = data;
        const callId = uuidv4();

        // Start with empty set — host joins via answer-call
        const participants = new Set();
        calls.set(callId, { participants, hostId: socket.id });

        const notifPayload = {
            callId,
            callerId: socket.id,
            callerName: callerName || users.get(socket.id)?.name,
            participantCount: targetUserIds.length + 1
        };

        // Notify each invited user — socket event + push notification
        for (const targetId of targetUserIds) {
            io.to(targetId).emit('incoming-call', notifPayload);
            // Push fires even if their tab is closed
            await sendPushNotification(targetId, notifPayload);
        }

        socket.emit('call-initiated', { callId });
        console.log(`Group call started: ${callId} by ${socket.id}`);
    });

    // ── Invite someone into an existing call ──────────────────────────────────
    socket.on('invite-to-call', async (data) => {
        const { callId, targetUserId } = data;
        const call = calls.get(callId);
        if (!call) return;

        const callerUser = users.get(socket.id);
        const notifPayload = {
            callId,
            callerId: socket.id,
            callerName: callerUser?.name,
            participantCount: call.participants.size + 1
        };

        io.to(targetUserId).emit('incoming-call', notifPayload);
        await sendPushNotification(targetUserId, notifPayload);
    });

    // ── Accept a call ─────────────────────────────────────────────────────────
    socket.on('answer-call', (data) => {
        const { callId } = data;
        const call = calls.get(callId);
        if (!call) return;

        // Guard: never include the joining user in their own existingParticipants
        const existingParticipants = Array.from(call.participants).filter(id => id !== socket.id);

        call.participants.add(socket.id);
        if (users.has(socket.id)) users.get(socket.id).inCall = true;

        socket.emit('call-joined', {
            callId,
            existingParticipants: existingParticipants.map(id => ({
                id,
                name: users.get(id)?.name || 'Unknown'
            }))
        });

        existingParticipants.forEach(participantId => {
            io.to(participantId).emit('participant-joined', {
                callId,
                participantId: socket.id,
                participantName: users.get(socket.id)?.name || 'Unknown'
            });
        });

        io.emit('users-update', Array.from(users.values()));
        console.log(`${socket.id} joined call ${callId}`);
    });

    // ── Decline a call ────────────────────────────────────────────────────────
    socket.on('decline-call', (data) => {
        const { callId } = data;
        const call = calls.get(callId);
        if (!call) return;

        io.to(call.hostId).emit('call-declined', {
            callId,
            userId: socket.id,
            userName: users.get(socket.id)?.name
        });
        console.log(`${socket.id} declined call ${callId}`);
    });

    // ── Leave / end call ──────────────────────────────────────────────────────
    socket.on('leave-call', (data) => {
        const { callId } = data;
        handleLeaveCall(socket.id, callId);
    });

    // ── WebRTC mesh signaling ─────────────────────────────────────────────────
    socket.on('webrtc-offer', (data) => {
        const { targetUserId, offer, callId } = data;
        io.to(targetUserId).emit('webrtc-offer', {
            callId, offer,
            callerId: socket.id,
            callerName: users.get(socket.id)?.name
        });
    });

    socket.on('webrtc-answer', (data) => {
        const { targetUserId, answer, callId } = data;
        io.to(targetUserId).emit('webrtc-answer', {
            callId, answer,
            answererId: socket.id
        });
    });

    socket.on('ice-candidate', (data) => {
        const { targetUserId, candidate, callId } = data;
        io.to(targetUserId).emit('ice-candidate', {
            candidate,
            senderId: socket.id,
            callId
        });
    });

    // ── Disconnect ────────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
        calls.forEach((call, callId) => {
            if (call.participants.has(socket.id)) {
                handleLeaveCall(socket.id, callId);
            }
        });
        users.delete(socket.id);
        pushSubscriptions.delete(socket.id);
        io.emit('users-update', Array.from(users.values()));
    });

    // ── Helper ────────────────────────────────────────────────────────────────
    function handleLeaveCall(socketId, callId) {
        const call = calls.get(callId);
        if (!call) return;

        call.participants.delete(socketId);
        if (users.has(socketId)) users.get(socketId).inCall = false;

        call.participants.forEach(participantId => {
            io.to(participantId).emit('participant-left', {
                callId,
                participantId: socketId,
                participantName: users.get(socketId)?.name || 'Unknown'
            });
        });

        if (call.participants.size === 0) {
            calls.delete(callId);
            console.log(`Call ${callId} ended (no participants)`);
        }

        io.emit('users-update', Array.from(users.values()));
        console.log(`${socketId} left call ${callId}`);
    }
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
});
