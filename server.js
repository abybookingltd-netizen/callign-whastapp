const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

// Store connected users
const users = new Map();
// Store active group calls: callId -> { participants: Set<socketId>, hostId }
const calls = new Map();

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

app.get('/', (req, res) => {
    res.render('index');
});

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

    // ── Start a new group call ──────────────────────────────────────────────
    socket.on('start-call', (data) => {
        const { targetUserIds, callerName } = data;
        const callId = uuidv4();

        // Start with an EMPTY participants set — the host joins via answer-call
        // just like everyone else, so they never appear in their own existingParticipants list
        const participants = new Set();
        calls.set(callId, { participants, hostId: socket.id });

        // Send incoming-call to each invited user
        targetUserIds.forEach(targetId => {
            io.to(targetId).emit('incoming-call', {
                callId,
                callerId: socket.id,
                callerName: callerName || users.get(socket.id)?.name,
                participantCount: targetUserIds.length + 1
            });
        });

        // Tell caller the callId — client will then emit answer-call to join
        socket.emit('call-initiated', { callId });

        console.log(`Group call started: ${callId} by ${socket.id}`);
    });

    // ── Invite someone into an existing call ───────────────────────────────
    socket.on('invite-to-call', (data) => {
        const { callId, targetUserId } = data;
        const call = calls.get(callId);
        if (!call) return;

        const callerUser = users.get(socket.id);
        io.to(targetUserId).emit('incoming-call', {
            callId,
            callerId: socket.id,
            callerName: callerUser?.name,
            participantCount: call.participants.size + 1
        });
    });

    // ── Accept a call ──────────────────────────────────────────────────────
    socket.on('answer-call', (data) => {
        const { callId } = data;
        const call = calls.get(callId);
        if (!call) return;

        // Guard: never include the joining user in their own existingParticipants
        const existingParticipants = Array.from(call.participants).filter(id => id !== socket.id);

        // Add new participant
        call.participants.add(socket.id);
        if (users.has(socket.id)) users.get(socket.id).inCall = true;

        // Tell the new joiner who is already in the call
        socket.emit('call-joined', {
            callId,
            existingParticipants: existingParticipants.map(id => ({
                id,
                name: users.get(id)?.name || 'Unknown'
            }))
        });

        // Tell everyone already in the call that someone new joined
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

    // ── Decline a call ─────────────────────────────────────────────────────
    socket.on('decline-call', (data) => {
        const { callId } = data;
        const call = calls.get(callId);
        if (!call) return;

        // Notify host that this user declined
        io.to(call.hostId).emit('call-declined', {
            callId,
            userId: socket.id,
            userName: users.get(socket.id)?.name
        });
        console.log(`${socket.id} declined call ${callId}`);
    });

    // ── Leave / end call ───────────────────────────────────────────────────
    socket.on('leave-call', (data) => {
        const { callId } = data;
        handleLeaveCall(socket.id, callId);
    });

    // ── WebRTC mesh signaling ──────────────────────────────────────────────
    socket.on('webrtc-offer', (data) => {
        const { targetUserId, offer, callId } = data;
        io.to(targetUserId).emit('webrtc-offer', {
            callId,
            offer,
            callerId: socket.id,
            callerName: users.get(socket.id)?.name
        });
    });

    socket.on('webrtc-answer', (data) => {
        const { targetUserId, answer, callId } = data;
        io.to(targetUserId).emit('webrtc-answer', {
            callId,
            answer,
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

    // ── Disconnect ─────────────────────────────────────────────────────────
    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);

        // Leave any active calls
        calls.forEach((call, callId) => {
            if (call.participants.has(socket.id)) {
                handleLeaveCall(socket.id, callId);
            }
        });

        users.delete(socket.id);
        io.emit('users-update', Array.from(users.values()));
    });

    // ── Helper ─────────────────────────────────────────────────────────────
    function handleLeaveCall(socketId, callId) {
        const call = calls.get(callId);
        if (!call) return;

        call.participants.delete(socketId);
        if (users.has(socketId)) users.get(socketId).inCall = false;

        // Notify remaining participants
        call.participants.forEach(participantId => {
            io.to(participantId).emit('participant-left', {
                callId,
                participantId: socketId,
                participantName: users.get(socketId)?.name || 'Unknown'
            });
        });

        // Clean up empty calls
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
