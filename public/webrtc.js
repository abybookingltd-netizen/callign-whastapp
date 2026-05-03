// ─── Group Call Manager ────────────────────────────────────────────────────────
class CallManager {
    constructor() {
        this.socket = io();
        this.localStream = null;
        this.currentCallId = null;
        this.isMuted = false;
        this.isSpeakerOn = false;
        this.callStartTime = null;
        this.callTimer = null;
        this.vibrationInterval = null;
        this.ringtoneContext = null;
        this.myName = '';

        // Mesh: peerId -> RTCPeerConnection
        this.peers = new Map();
        // peerId -> { name, audioEl, analyser }
        this.participants = new Map();

        // Users selected to call (from the user list)
        this.selectedUsers = new Set();

        this.remoteAudioContainer = document.getElementById('remote-audios');

        // Shared AudioContext for speaking detection (separate from ringtone)
        this.audioCtx = null;
        // 'self' -> analyser, peerId -> analyser
        this.analysers = new Map();
        this.speakingRafId = null;
        // Threshold: 0–255, tune higher to reduce false triggers
        this.SPEAKING_THRESHOLD = 18;

        this.iceServers = {
            iceServers: [
                { urls: 'stun:stun.l.google.com:19302' },
                { urls: 'stun:stun1.l.google.com:19302' }
            ]
        };

        this.init();
    }

    // ── Init ──────────────────────────────────────────────────────────────────
    init() {
        this.myName = prompt('Enter your name:') || 'Anonymous';
        this.socket.emit('register', { name: this.myName });
        document.getElementById('your-name').textContent = this.myName;

        this.setupSocketListeners();
        this.setupUIListeners();
        this.registerServiceWorker();
    }

    // ── Socket events ─────────────────────────────────────────────────────────
    setupSocketListeners() {
        this.socket.on('users-update', (users) => this.updateUsersList(users));

        // Server confirmed call started — we are the host
        this.socket.on('call-initiated', (data) => {
            this.currentCallId = data.callId;
            console.log('Call initiated, id:', data.callId);
            // Host joins their own call
            this.socket.emit('answer-call', { callId: this.currentCallId });
        });

        // Someone invited us
        this.socket.on('incoming-call', (data) => this.handleIncomingCall(data));

        // We joined — here are the people already inside
        this.socket.on('call-joined', async (data) => {
            this.currentCallId = data.callId;
            console.log('Joined call, existing participants:', data.existingParticipants);

            // Always stop ringtone when we're confirmed in the call
            this.stopRingtone();
            this.stopVibration();

            this.showActiveCallScreen();

            // Create an offer to each existing participant
            for (const p of data.existingParticipants) {
                await this.createOfferTo(p.id, p.name);
            }
        });

        // A new person joined while we're already in the call
        this.socket.on('participant-joined', async (data) => {
            console.log('Participant joined:', data.participantName);
            this.addParticipantTile(data.participantId, data.participantName);
            // They will send us an offer; nothing to do here yet
        });

        // Someone left
        this.socket.on('participant-left', (data) => {
            console.log('Participant left:', data.participantName);
            this.removeParticipant(data.participantId);
        });

        // Incoming WebRTC offer from a peer
        this.socket.on('webrtc-offer', async (data) => {
            console.log('Received offer from', data.callerName);
            await this.handleOffer(data);
        });

        // Incoming WebRTC answer
        this.socket.on('webrtc-answer', async (data) => {
            const pc = this.peers.get(data.answererId);
            if (pc) {
                await pc.setRemoteDescription(new RTCSessionDescription(data.answer));
            }
        });

        // ICE candidate
        this.socket.on('ice-candidate', async (data) => {
            const pc = this.peers.get(data.senderId);
            if (pc && data.candidate) {
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
                } catch (e) {
                    console.error('ICE error:', e);
                }
            }
        });

        // Our invite was declined
        this.socket.on('call-declined', (data) => {
            this.showToast(`${data.userName || 'User'} declined the call`);
        });
    }

    // ── Service Worker & Push Notifications ───────────────────────────────────
    async registerServiceWorker() {
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
            console.warn('Push notifications not supported in this browser');
            return;
        }

        try {
            const reg = await navigator.serviceWorker.register('/sw.js');
            console.log('Service worker registered');

            // Listen for messages from the SW (accept/decline from notification)
            navigator.serviceWorker.addEventListener('message', (e) => {
                this.handleSwMessage(e.data);
            });

            // Ask for notification permission then subscribe
            await this.subscribeToPush(reg);
        } catch (err) {
            console.error('SW registration failed:', err);
        }
    }

    async subscribeToPush(registration) {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
            console.warn('Notification permission denied');
            return;
        }

        try {
            // Fetch VAPID public key from server
            const res = await fetch('/vapid-public-key');
            const { publicKey } = await res.json();

            // Convert base64 VAPID key to Uint8Array
            const appServerKey = this.urlBase64ToUint8Array(publicKey);

            const subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: appServerKey
            });

            // Send subscription + our socket ID to server
            await fetch('/subscribe', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    socketId: this.socket.id,
                    subscription
                })
            });

            console.log('Push subscription active');

            // Clean up on page unload
            window.addEventListener('beforeunload', () => {
                navigator.sendBeacon('/unsubscribe', JSON.stringify({ socketId: this.socket.id }));
            });

        } catch (err) {
            console.error('Push subscription failed:', err);
        }
    }

    // Handle messages posted from the service worker
    handleSwMessage(data) {
        if (!data || !data.type) return;

        if (data.type === 'ACCEPT_CALL') {
            // If we already have an incoming call queued, answer it
            if (this.currentCallId === data.callId) {
                this.answerCall();
            } else {
                // Page may have just opened — store it and answer once socket is ready
                this.pendingSwAccept = data;
            }
        }

        if (data.type === 'DECLINE_CALL') {
            if (this.currentCallId === data.callId) {
                this.declineCall();
            }
        }
    }

    // Base64 → Uint8Array (required by pushManager.subscribe)
    urlBase64ToUint8Array(base64String) {
        const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
        const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
        const rawData = atob(base64);
        return Uint8Array.from([...rawData].map(c => c.charCodeAt(0)));
    }

    // ── UI events ─────────────────────────────────────────────────────────────
    setupUIListeners() {
        document.getElementById('answer-btn').addEventListener('click', () => this.answerCall());
        document.getElementById('decline-btn').addEventListener('click', () => this.declineCall());
        document.getElementById('end-call-btn').addEventListener('click', () => this.leaveCall());
        document.getElementById('mute-btn').addEventListener('click', () => this.toggleMute());
        document.getElementById('speaker-btn').addEventListener('click', () => this.toggleSpeaker());
        document.getElementById('add-participant-btn').addEventListener('click', () => this.openAddParticipantPanel());
        document.getElementById('close-add-panel-btn').addEventListener('click', () => this.closeAddParticipantPanel());
        document.getElementById('start-call-btn').addEventListener('click', () => this.startGroupCall());
    }

    // ── Users list ────────────────────────────────────────────────────────────
    updateUsersList(users) {
        const usersList = document.getElementById('users-list');
        const otherUsers = users.filter(u => u.id !== this.socket.id);

        if (otherUsers.length === 0) {
            usersList.innerHTML = '<p class="empty-state">No users online</p>';
            document.getElementById('start-call-btn').disabled = true;
            return;
        }

        usersList.innerHTML = otherUsers.map(user => `
            <div class="user-item ${user.inCall ? 'in-call' : ''}" data-id="${user.id}">
                <label class="user-item-label">
                    <input type="checkbox" class="user-checkbox" value="${user.id}"
                        data-name="${user.name}"
                        onchange="callManager.toggleUserSelection('${user.id}', '${user.name}', this.checked)"
                        ${user.inCall ? 'disabled' : ''}>
                    <div class="user-item-info">
                        <div class="user-avatar">${user.name.charAt(0).toUpperCase()}</div>
                        <div class="user-details">
                            <span class="user-name">${user.name}</span>
                            ${user.inCall ? '<span class="in-call-badge">In a call</span>' : ''}
                        </div>
                    </div>
                </label>
            </div>
        `).join('');

        this.updateStartCallBtn();

        // Also refresh the add-participant panel if it's open
        this.refreshAddParticipantPanel(users);
    }

    toggleUserSelection(userId, userName, checked) {
        if (checked) {
            this.selectedUsers.add({ id: userId, name: userName });
        } else {
            this.selectedUsers.forEach(u => {
                if (u.id === userId) this.selectedUsers.delete(u);
            });
        }
        this.updateStartCallBtn();
    }

    updateStartCallBtn() {
        const btn = document.getElementById('start-call-btn');
        const count = this.selectedUsers.size;
        btn.disabled = count === 0;
        btn.textContent = count > 0 ? `Call (${count} selected)` : 'Select users to call';
    }

    // ── Start a group call ────────────────────────────────────────────────────
    async startGroupCall() {
        if (this.selectedUsers.size === 0) return;

        try {
            this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

            const targetUserIds = Array.from(this.selectedUsers).map(u => u.id);

            this.socket.emit('start-call', {
                targetUserIds,
                callerName: this.myName
            });

            this.playRingtone();

        } catch (err) {
            console.error('Mic error:', err);
            alert('Could not access microphone. Please grant permission.');
        }
    }

    // ── Incoming call ─────────────────────────────────────────────────────────
    handleIncomingCall(data) {
        this.currentCallId = data.callId;

        document.getElementById('caller-name').textContent = data.callerName;
        document.getElementById('caller-initial').textContent = data.callerName.charAt(0).toUpperCase();
        document.getElementById('participant-count-label').textContent =
            data.participantCount > 2 ? `Group call · ${data.participantCount} people` : 'Voice call';

        document.getElementById('incoming-call-screen').classList.remove('hidden');
        this.startVibration();
        this.playRingtone();

        // If the user already tapped Accept on the push notification, auto-answer
        if (this.pendingSwAccept && this.pendingSwAccept.callId === data.callId) {
            this.pendingSwAccept = null;
            setTimeout(() => this.answerCall(), 300);
        }
    }

    async answerCall() {
        this.stopVibration();
        this.stopRingtone();
        document.getElementById('incoming-call-screen').classList.add('hidden');

        try {
            this.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            this.socket.emit('answer-call', { callId: this.currentCallId });
        } catch (err) {
            console.error('Mic error:', err);
            alert('Could not access microphone');
        }
    }

    declineCall() {
        this.stopVibration();
        this.stopRingtone();
        this.socket.emit('decline-call', { callId: this.currentCallId });
        document.getElementById('incoming-call-screen').classList.add('hidden');
        this.currentCallId = null;
    }

    // ── Leave call ────────────────────────────────────────────────────────────
    leaveCall() {
        if (this.currentCallId) {
            this.socket.emit('leave-call', { callId: this.currentCallId });
        }
        this.cleanup();
    }

    cleanup() {
        this.stopVibration();
        this.stopRingtone();
        this.stopCallTimer();
        this.stopSpeakingDetection();

        // Close all peer connections
        this.peers.forEach(pc => pc.close());
        this.peers.clear();

        // Remove all audio elements
        this.participants.forEach(p => {
            if (p.audioEl) p.audioEl.remove();
        });
        this.participants.clear();

        // Stop local stream
        if (this.localStream) {
            this.localStream.getTracks().forEach(t => t.stop());
            this.localStream = null;
        }

        this.currentCallId = null;
        this.isMuted = false;
        this.selectedUsers.clear();

        // Reset checkboxes
        document.querySelectorAll('.user-checkbox').forEach(cb => cb.checked = false);
        this.updateStartCallBtn();

        document.getElementById('incoming-call-screen').classList.add('hidden');
        document.getElementById('active-call-screen').classList.add('hidden');
        document.getElementById('participants-grid').innerHTML = '';
    }

    // ── WebRTC mesh ───────────────────────────────────────────────────────────
    createPeerConnection(peerId) {
        const pc = new RTCPeerConnection(this.iceServers);

        // Send our audio to this peer
        if (this.localStream) {
            this.localStream.getTracks().forEach(track => pc.addTrack(track, this.localStream));
        }

        // ICE
        pc.onicecandidate = (e) => {
            if (e.candidate) {
                this.socket.emit('ice-candidate', {
                    targetUserId: peerId,
                    candidate: e.candidate,
                    callId: this.currentCallId
                });
            }
        };

        // Remote audio + speaking detection
        pc.ontrack = (e) => {
            let p = this.participants.get(peerId);
            if (!p) return;
            if (!p.audioEl) {
                const audio = document.createElement('audio');
                audio.autoplay = true;
                this.remoteAudioContainer.appendChild(audio);
                p.audioEl = audio;
            }
            p.audioEl.srcObject = e.streams[0];
            // Attach analyser for this remote peer's stream
            this.attachAnalyser(peerId, e.streams[0]);
        };

        pc.onconnectionstatechange = () => {
            console.log(`Peer ${peerId} state:`, pc.connectionState);
            if (pc.connectionState === 'connected') {
                this.startCallTimer();
                this.updateParticipantStatus(peerId, 'connected');
            } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                this.removeParticipant(peerId);
            }
        };

        this.peers.set(peerId, pc);
        return pc;
    }

    // ── Speaking detection ────────────────────────────────────────────────────
    ensureAudioContext() {
        if (!this.audioCtx || this.audioCtx.state === 'closed') {
            this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (this.audioCtx.state === 'suspended') this.audioCtx.resume();
        return this.audioCtx;
    }

    // Attach an AnalyserNode to a MediaStream (used for both self and remote peers)
    attachAnalyser(id, stream) {
        const ctx = this.ensureAudioContext();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        analyser.smoothingTimeConstant = 0.3;
        source.connect(analyser);
        // Do NOT connect to destination — avoids echo/double-play
        this.analysers.set(id, analyser);
    }

    startSpeakingDetection() {
        if (this.speakingRafId) return;
        const data = new Uint8Array(512);

        const tick = () => {
            this.speakingRafId = requestAnimationFrame(tick);
            this.analysers.forEach((analyser, id) => {
                analyser.getByteFrequencyData(data);
                // Average the lower quarter of bins — that's the voice frequency range
                let sum = 0;
                const bins = Math.floor(analyser.frequencyBinCount / 4);
                for (let i = 0; i < bins; i++) sum += data[i];
                const avg = sum / bins;

                const tileId = id === 'self' ? 'tile-self' : `tile-${id}`;
                const tile = document.getElementById(tileId);
                if (!tile) return;
                tile.classList.toggle('speaking', avg > this.SPEAKING_THRESHOLD);
            });
        };
        tick();
    }

    stopSpeakingDetection() {
        if (this.speakingRafId) {
            cancelAnimationFrame(this.speakingRafId);
            this.speakingRafId = null;
        }
        this.analysers.clear();
        if (this.audioCtx && this.audioCtx.state !== 'closed') {
            this.audioCtx.close();
            this.audioCtx = null;
        }
        document.querySelectorAll('.participant-tile').forEach(t => t.classList.remove('speaking'));
    }

    async createOfferTo(peerId, peerName) {
        this.addParticipantTile(peerId, peerName);
        const pc = this.createPeerConnection(peerId);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        this.socket.emit('webrtc-offer', {
            targetUserId: peerId,
            offer,
            callId: this.currentCallId
        });
    }

    async handleOffer(data) {
        const { callerId, callerName, offer } = data;

        this.addParticipantTile(callerId, callerName);
        const pc = this.createPeerConnection(callerId);

        await pc.setRemoteDescription(new RTCSessionDescription(offer));
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);

        this.socket.emit('webrtc-answer', {
            targetUserId: callerId,
            answer,
            callId: this.currentCallId
        });
    }

    // ── Participant tiles ─────────────────────────────────────────────────────
    addParticipantTile(peerId, peerName) {
        if (this.participants.has(peerId)) return;

        this.participants.set(peerId, { name: peerName, audioEl: null });

        const grid = document.getElementById('participants-grid');
        const tile = document.createElement('div');
        tile.className = 'participant-tile';
        tile.id = `tile-${peerId}`;
        tile.innerHTML = `
            <div class="participant-avatar">${peerName.charAt(0).toUpperCase()}</div>
            <span class="participant-name">${peerName}</span>
            <span class="participant-status" id="status-${peerId}">Connecting...</span>
        `;
        grid.appendChild(tile);

        this.updateParticipantCount();
    }

    updateParticipantStatus(peerId, status) {
        const el = document.getElementById(`status-${peerId}`);
        if (el) el.textContent = status === 'connected' ? 'Connected' : status;
    }

    removeParticipant(peerId) {
        const pc = this.peers.get(peerId);
        if (pc) { pc.close(); this.peers.delete(peerId); }

        const p = this.participants.get(peerId);
        if (p?.audioEl) p.audioEl.remove();
        this.participants.delete(peerId);

        // Remove their analyser
        this.analysers.delete(peerId);

        const tile = document.getElementById(`tile-${peerId}`);
        if (tile) tile.remove();

        this.updateParticipantCount();

        // If no one left, leave
        if (this.participants.size === 0 && this.currentCallId) {
            this.leaveCall();
        }
    }

    updateParticipantCount() {
        const count = this.participants.size + 1; // +1 for self
        document.getElementById('participant-count').textContent =
            `${count} participant${count !== 1 ? 's' : ''}`;
    }

    // ── Active call screen ────────────────────────────────────────────────────
    showActiveCallScreen() {
        // Add self tile
        const grid = document.getElementById('participants-grid');
        if (!document.getElementById('tile-self')) {
            const selfTile = document.createElement('div');
            selfTile.className = 'participant-tile self-tile';
            selfTile.id = 'tile-self';
            selfTile.innerHTML = `
                <div class="participant-avatar self-avatar">${this.myName.charAt(0).toUpperCase()}</div>
                <span class="participant-name">${this.myName} (You)</span>
                <span class="participant-status">You</span>
            `;
            grid.prepend(selfTile);
        }

        // Attach analyser to local mic stream so self-tile highlights too
        if (this.localStream) {
            this.attachAnalyser('self', this.localStream);
        }
        this.startSpeakingDetection();

        this.updateParticipantCount();
        document.getElementById('active-call-screen').classList.remove('hidden');
        this.startCallTimer();
    }

    // ── Add participant panel (while in call) ─────────────────────────────────
    openAddParticipantPanel() {
        document.getElementById('add-participant-panel').classList.remove('hidden');
    }

    closeAddParticipantPanel() {
        document.getElementById('add-participant-panel').classList.add('hidden');
    }

    refreshAddParticipantPanel(users) {
        const list = document.getElementById('add-participant-list');
        if (!list) return;

        const available = users.filter(u =>
            u.id !== this.socket.id &&
            !this.participants.has(u.id) &&
            !u.inCall
        );

        if (available.length === 0) {
            list.innerHTML = '<p class="empty-state">No available users to add</p>';
            return;
        }

        list.innerHTML = available.map(u => `
            <div class="user-item">
                <div class="user-item-info">
                    <div class="user-avatar">${u.name.charAt(0).toUpperCase()}</div>
                    <span class="user-name">${u.name}</span>
                </div>
                <button class="call-btn" onclick="callManager.inviteToCall('${u.id}')">
                    <svg viewBox="0 0 24 24" fill="currentColor">
                        <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-2 10h-4v4h-2v-4H7v-2h4V7h2v4h4v2z"/>
                    </svg>
                </button>
            </div>
        `).join('');
    }

    inviteToCall(userId) {
        if (!this.currentCallId) return;
        this.socket.emit('invite-to-call', {
            callId: this.currentCallId,
            targetUserId: userId
        });
        this.closeAddParticipantPanel();
        this.showToast('Invite sent');
    }

    // ── Controls ──────────────────────────────────────────────────────────────
    toggleMute() {
        if (!this.localStream) return;
        const track = this.localStream.getAudioTracks()[0];
        if (!track) return;
        track.enabled = !track.enabled;
        this.isMuted = !track.enabled;
        document.getElementById('mute-btn').classList.toggle('active', this.isMuted);

        // Update self tile label
        const selfStatus = document.querySelector('#tile-self .participant-status');
        if (selfStatus) selfStatus.textContent = this.isMuted ? '🔇 Muted' : 'You';
    }

    toggleSpeaker() {
        this.isSpeakerOn = !this.isSpeakerOn;
        document.getElementById('speaker-btn').classList.toggle('active', this.isSpeakerOn);
        if (this.remoteAudioContainer.setSinkId) {
            this.remoteAudioContainer.setSinkId(this.isSpeakerOn ? 'default' : '');
        }
    }

    // ── Timer ─────────────────────────────────────────────────────────────────
    startCallTimer() {
        if (this.callTimer) return; // already running
        this.callStartTime = Date.now();
        this.callTimer = setInterval(() => {
            const elapsed = Math.floor((Date.now() - this.callStartTime) / 1000);
            const m = Math.floor(elapsed / 60).toString().padStart(2, '0');
            const s = (elapsed % 60).toString().padStart(2, '0');
            document.getElementById('call-timer').textContent = `${m}:${s}`;
        }, 1000);
    }

    stopCallTimer() {
        if (this.callTimer) { clearInterval(this.callTimer); this.callTimer = null; }
        document.getElementById('call-timer').textContent = '00:00';
    }

    // ── Vibration ─────────────────────────────────────────────────────────────
    startVibration() {
        if (!('vibrate' in navigator)) return;
        navigator.vibrate([500, 500]);
        this.vibrationInterval = setInterval(() => navigator.vibrate([500, 500]), 1000);
    }

    stopVibration() {
        if (this.vibrationInterval) { clearInterval(this.vibrationInterval); this.vibrationInterval = null; }
        if ('vibrate' in navigator) navigator.vibrate(0);
    }

    // ── Ringtone ──────────────────────────────────────────────────────────────
    playRingtone() {
        this.stopRingtone();
        this.ringtoneContext = new (window.AudioContext || window.webkitAudioContext)();
        const osc = this.ringtoneContext.createOscillator();
        const gain = this.ringtoneContext.createGain();
        osc.connect(gain);
        gain.connect(this.ringtoneContext.destination);
        osc.frequency.value = 800;
        osc.type = 'sine';
        gain.gain.value = 0.3;
        osc.start();

        let on = true;
        const interval = setInterval(() => {
            if (!this.ringtoneContext) { clearInterval(interval); return; }
            if (on) {
                gain.gain.setValueAtTime(0.3, this.ringtoneContext.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.01, this.ringtoneContext.currentTime + 0.5);
            }
            on = !on;
        }, 1000);
        this.ringtoneContext.beepInterval = interval;
    }

    stopRingtone() {
        if (this.ringtoneContext) {
            if (this.ringtoneContext.beepInterval) clearInterval(this.ringtoneContext.beepInterval);
            try { this.ringtoneContext.close(); } catch (e) {}
            this.ringtoneContext = null;
        }
    }

    // ── Toast ─────────────────────────────────────────────────────────────────
    showToast(msg) {
        const t = document.getElementById('toast');
        t.textContent = msg;
        t.classList.remove('hidden');
        t.classList.add('show');
        setTimeout(() => { t.classList.remove('show'); t.classList.add('hidden'); }, 3000);
    }
}

let callManager;
window.addEventListener('DOMContentLoaded', () => {
    callManager = new CallManager();
});
