// ==================== WebRTC Audio Call Module (Perfect Negotiation) ====================
console.log('📞 AudioCall module loading...');

let audioLocalStream = null;
let audioPeerSession = null; // Managed by WebRTCCore.createPerfectPeer
let audioRemoteUserId = null;
let audioPreAcceptCandidates = [];
let isAudioCallMuted = false;
let audioCallDuration = 0;
let audioCallTimer = null;
let pendingAudioCallResolve = null;

const audioRingtone = window.WebRTCCore
    ? window.WebRTCCore.createRingtoneController(600, 800)
    : { start() {}, stop() {} };

// ==================== DOM Elements ====================
const audioCallModal = document.getElementById('incomingAudioCallModal');
const audioCallerNameEl = document.getElementById('audioCallerName');
const acceptAudioCallBtn = document.getElementById('acceptAudioCallBtn');
const rejectAudioCallBtn = document.getElementById('rejectAudioCallBtn');

// ==================== Audio Call Lifecycle ====================

async function ensureLocalAudioStream() {
    if (!audioLocalStream) {
        audioLocalStream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: true
        });
    }
    return audioLocalStream;
}

async function startAudioCall() {
    try {
        await ensureLocalAudioStream();

        isAudioCallMuted = false;
        resetAudioCallControls();

        document.getElementById('audioCallContainer').classList.add('active');
        document.getElementById('audioCallStatus').textContent = 'Menunggu jawaban...';
        document.getElementById('audioCallDuration').textContent = '00:00';

        window.Chat.sendAudioCallInvite();
        window.Chat.renderSystemMessage('Memulai panggilan suara...');
    } catch (e) {
        console.error('Mic ditolak:', e);
        alert('Gagal akses mikrofon. Pastikan kamu mengizinkannya di browser!');
    }
}

async function joinAudioCall(targetUserId, username) {
    if (audioPeerSession && audioRemoteUserId === targetUserId) return;
    if (audioPeerSession) {
        endAudioCall(true);
    }

    try {
        await ensureLocalAudioStream();
    } catch (e) {
        alert('Izinkan mikrofon dulu ya!');
        return;
    }

    audioRemoteUserId = targetUserId;
    isAudioCallMuted = false;
    resetAudioCallControls();

    document.getElementById('audioCallContainer').classList.add('active');
    document.getElementById('audioCallRemoteName').textContent = username || 'Teman';
    document.getElementById('audioCallStatus').textContent = 'Menghubungi...';

    await initAudioPeerSession(targetUserId, null, []);
}

async function initAudioPeerSession(targetUserId, initialRemoteOffer, queuedCands) {
    if (audioPeerSession) {
        audioPeerSession.close();
        audioPeerSession = null;
    }
    audioRemoteUserId = targetUserId;
    const myProfile = window.Chat.getProfile();

    audioPeerSession = await window.WebRTCCore.createPerfectPeer({
        channel: 'audio',
        localUserId: myProfile.userId,
        remoteUserId: targetUserId,
        localStream: audioLocalStream,
        initialRemoteOffer,
        preQueuedCandidates: queuedCands,
        sendSignal: sendAudioSignal,
        onTrack: (event) => {
            const stream = event.streams[0] || new MediaStream([event.track]);

            if (event.track.kind === 'audio') {
                const remoteAudio = document.getElementById('remoteAudio');
                if (remoteAudio) {
                    remoteAudio.srcObject = stream;
                    remoteAudio.play().catch((e) => console.warn('Auto-play audio blocked:', e));
                }
            } else if (event.track.kind === 'video') {
                // Mid-call screen share track received cleanly via Perfect Negotiation
                showRemoteScreenShare(stream);
                event.track.onended = () => {
                    hideRemoteScreenShare();
                };
            }
        },
        onIceStateChange: (state) => {
            const statusEl = document.getElementById('audioCallStatus');
            if (state === 'connected' || state === 'completed') {
                statusEl.textContent = 'Terhubung';
                if (!audioCallTimer) {
                    window.Chat.renderSystemMessage('Panggilan suara terhubung!');
                    startAudioCallTimer();
                }
            } else if (state === 'disconnected') {
                statusEl.textContent = 'Menyambung ulang...';
            } else if (state === 'failed') {
                statusEl.textContent = 'Memulihkan koneksi...';
            }
        }
    });
}

function sendAudioSignal(to, content) {
    const ws = window.Chat.getWebSocket();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
        JSON.stringify({
            type: 'signal',
            to,
            content: JSON.stringify({ ...content, channel: 'audio' })
        })
    );
}

// ==================== Audio Call Timer ====================

function startAudioCallTimer() {
    audioCallDuration = 0;
    if (audioCallTimer) clearInterval(audioCallTimer);

    audioCallTimer = setInterval(() => {
        audioCallDuration++;
        const minutes = Math.floor(audioCallDuration / 60)
            .toString()
            .padStart(2, '0');
        const seconds = (audioCallDuration % 60).toString().padStart(2, '0');
        document.getElementById('audioCallDuration').textContent = `${minutes}:${seconds}`;
    }, 1000);
}

function stopAudioCallTimer() {
    if (audioCallTimer) {
        clearInterval(audioCallTimer);
        audioCallTimer = null;
    }
}

// ==================== Remote Screen Share Display (During Audio Call) ====================

const AUDIO_MIC_ON_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
        <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
        <line x1="12" y1="19" x2="12" y2="23"></line>
        <line x1="8" y1="23" x2="16" y2="23"></line>
    </svg>
    <span>Mic</span>
`;

const AUDIO_MIC_OFF_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="1" y1="1" x2="23" y2="23"></line>
        <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path>
        <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path>
        <line x1="12" y1="19" x2="12" y2="23"></line>
        <line x1="8" y1="23" x2="16" y2="23"></line>
    </svg>
    <span>Muted</span>
`;

function showRemoteScreenShare(stream) {
    let modal = document.getElementById('remoteScreenShareModal');

    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'remoteScreenShareModal';
        modal.className = 'screen-share-modal';
        modal.innerHTML = `
            <div class="screen-share-header">
                <div class="screen-share-title">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect>
                        <line x1="8" y1="21" x2="16" y2="21"></line>
                        <line x1="12" y1="17" x2="12" y2="21"></line>
                    </svg>
                    <span>Layar Teman</span>
                </div>
                <div class="screen-share-actions">
                    <button class="ss-btn" id="remoteScreenShareFullscreenBtn" title="Fullscreen">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="15 3 21 3 21 9"></polyline>
                            <polyline points="9 21 3 21 3 15"></polyline>
                            <line x1="21" y1="3" x2="14" y2="10"></line>
                            <line x1="3" y1="21" x2="10" y2="14"></line>
                        </svg>
                    </button>
                    <button class="ss-btn" id="remoteScreenShareMinimizeBtn" title="Minimize">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="4 14 10 14 10 20"></polyline>
                            <polyline points="20 10 14 10 14 4"></polyline>
                            <line x1="14" y1="10" x2="21" y2="3"></line>
                            <line x1="3" y1="21" x2="10" y2="14"></line>
                        </svg>
                    </button>
                </div>
            </div>
            <div class="screen-share-content">
                <video id="remoteScreenShareVideo" autoplay playsinline></video>
            </div>
            <div class="screen-share-controls">
                <button class="ss-control-btn" id="remoteScreenShareMuteBtn" title="Mute/Unmute">
                    ${AUDIO_MIC_ON_SVG}
                </button>
                <button class="ss-control-btn hangup" id="remoteScreenShareCloseBtn">Tutup</button>
            </div>
        `;
        document.body.appendChild(modal);

        document.getElementById('remoteScreenShareFullscreenBtn').onclick = () => {
            modal.classList.toggle('fullscreen');
            modal.classList.remove('minimized');
        };
        document.getElementById('remoteScreenShareMinimizeBtn').onclick = () => {
            modal.classList.toggle('minimized');
            modal.classList.remove('fullscreen');
        };
        document.getElementById('remoteScreenShareMuteBtn').onclick = () => {
            toggleAudioCallMute();
            updateRemoteScreenShareMuteBtn();
        };
        document.getElementById('remoteScreenShareCloseBtn').onclick = () => {
            hideRemoteScreenShare();
        };
    }

    const video = document.getElementById('remoteScreenShareVideo');
    if (video) {
        video.srcObject = stream;
    }

    modal.classList.add('active');
    modal.classList.remove('minimized');
    updateRemoteScreenShareMuteBtn();
}

function hideRemoteScreenShare() {
    const modal = document.getElementById('remoteScreenShareModal');
    if (modal) {
        modal.classList.remove('active', 'fullscreen', 'minimized');
        const video = document.getElementById('remoteScreenShareVideo');
        if (video) video.srcObject = null;
    }
}

function updateRemoteScreenShareMuteBtn() {
    const btn = document.getElementById('remoteScreenShareMuteBtn');
    if (!btn) return;
    btn.classList.toggle('muted', isAudioCallMuted);
    btn.innerHTML = isAudioCallMuted ? AUDIO_MIC_OFF_SVG : AUDIO_MIC_ON_SVG;
}

// ==================== Incoming Audio Call Modal ====================

function showIncomingAudioCallModal(callerName) {
    return new Promise((resolve) => {
        audioCallerNameEl.textContent = callerName;
        audioCallModal.style.display = 'flex';
        pendingAudioCallResolve = resolve;
        audioRingtone.start();
    });
}

function hideIncomingAudioCallModal() {
    audioCallModal.style.display = 'none';
    pendingAudioCallResolve = null;
    audioRingtone.stop();
}

// ==================== Perfect Negotiation Audio Signal Handler ====================

function extractAudioSdpDescription(signal) {
    if (signal.description && signal.description.type) {
        return signal.description;
    }
    if (signal.type === 'audio-offer') {
        return { type: 'offer', sdp: signal.sdp };
    }
    if (signal.type === 'audio-answer') {
        return { type: 'answer', sdp: signal.sdp };
    }
    return null;
}

async function handleAudioSignal(data) {
    let signal;
    try {
        signal = typeof data.content === 'string' ? JSON.parse(data.content) : data.content;
    } catch {
        return;
    }
    if (!signal) return;

    const from = data.userId;
    const desc = extractAudioSdpDescription(signal);

    if (desc) {
        // Active session (including mid-call screen share renegotiation!) -> Perfect Negotiation handles it seamlessly
        if (audioPeerSession && audioRemoteUserId === from) {
            await audioPeerSession.handleDescription(desc);
            return;
        }

        if (desc.type === 'offer') {
            audioPreAcceptCandidates = [];
            const accepted = await showIncomingAudioCallModal(data.username || 'Teman');

            if (!accepted) {
                audioPreAcceptCandidates = [];
                sendAudioSignal(from, { type: 'audio-reject' });
                return;
            }

            try {
                await ensureLocalAudioStream();
            } catch (e) {
                alert('Gagal akses mikrofon. Pastikan sudah diizinkan!');
                sendAudioSignal(from, { type: 'audio-reject' });
                return;
            }

            isAudioCallMuted = false;
            resetAudioCallControls();

            document.getElementById('audioCallContainer').classList.add('active');
            document.getElementById('audioCallRemoteName').textContent = data.username || 'Teman';
            document.getElementById('audioCallStatus').textContent = 'Menghubungkan...';

            const buffered = [...audioPreAcceptCandidates];
            audioPreAcceptCandidates = [];
            await initAudioPeerSession(from, desc, buffered);
        }
        return;
    }

    if (signal.type === 'audio-candidate') {
        if (audioPeerSession && audioRemoteUserId === from) {
            await audioPeerSession.handleCandidate(signal.candidate);
        } else if (audioPreAcceptCandidates.length < 64 && signal.candidate) {
            audioPreAcceptCandidates.push(signal.candidate);
        }
    } else if (signal.type === 'audio-reject') {
        window.Chat.renderSystemMessage(`${data.username || 'Teman'} menolak panggilan suara`);
        endAudioCall(false);
    } else if (signal.type === 'audio-end') {
        hideIncomingAudioCallModal();
        window.Chat.renderSystemMessage(`${data.username || 'Teman'} mengakhiri panggilan suara`);
        endAudioCall(false);
    } else if (signal.type === 'screen-share-status') {
        if (signal.isSharing) {
            window.Chat.renderSystemMessage('Teman mulai berbagi layar');
        } else {
            hideRemoteScreenShare();
            if (window.ScreenShare && window.ScreenShare.hideReceiverScreenShareModal) {
                window.ScreenShare.hideReceiverScreenShareModal();
            }
            window.Chat.renderSystemMessage('Teman berhenti berbagi layar');
        }
    }
}

// ==================== Audio Controls ====================

function resetAudioCallControls() {
    const muteBtn = document.getElementById('toggleAudioCallMuteBtn');
    if (muteBtn) {
        muteBtn.classList.remove('muted');
        muteBtn.innerHTML = AUDIO_MIC_ON_SVG;
    }
}

function toggleAudioCallMute() {
    if (!audioLocalStream) return;
    const audioTrack = audioLocalStream.getAudioTracks()[0];
    if (!audioTrack) return;

    isAudioCallMuted = !isAudioCallMuted;
    audioTrack.enabled = !isAudioCallMuted;

    const btn = document.getElementById('toggleAudioCallMuteBtn');
    if (btn) {
        btn.classList.toggle('muted', isAudioCallMuted);
        btn.innerHTML = isAudioCallMuted ? AUDIO_MIC_OFF_SVG : AUDIO_MIC_ON_SVG;
    }

    updateRemoteScreenShareMuteBtn();
}

function endAudioCall(sendSignal = true) {
    if (window.ScreenShare && window.ScreenShare.getIsScreenSharing()) {
        window.ScreenShare.stopScreenShare();
    }

    hideRemoteScreenShare();
    hideIncomingAudioCallModal();

    if (sendSignal && audioRemoteUserId) {
        sendAudioSignal(audioRemoteUserId, { type: 'audio-end' });
    }

    if (audioPeerSession) {
        audioPeerSession.close();
        audioPeerSession = null;
    }
    if (audioLocalStream) {
        audioLocalStream.getTracks().forEach((track) => track.stop());
        audioLocalStream = null;
    }

    audioRemoteUserId = null;
    audioPreAcceptCandidates = [];
    isAudioCallMuted = false;

    stopAudioCallTimer();
    resetAudioCallControls();

    document.getElementById('audioCallContainer').classList.remove('active');
    document.getElementById('remoteAudio').srcObject = null;
    document.getElementById('audioCallDuration').textContent = '00:00';
    document.getElementById('audioCallStatus').textContent = '';
}

// ==================== Getters ====================

function getPeerConnection() {
    return audioPeerSession ? audioPeerSession.pc : null;
}

function getLocalStream() {
    return audioLocalStream;
}

function getIsAudioEnabled() {
    return !isAudioCallMuted;
}

// ==================== Event Listeners ====================

const audioBtnEl = document.getElementById('audioBtn');
const audioHangupBtnEl = document.getElementById('audioHangupBtn');
const toggleAudioCallMuteBtnEl = document.getElementById('toggleAudioCallMuteBtn');
const audioShareBtn = document.getElementById('audioShareScreenBtn');

if (audioBtnEl) audioBtnEl.addEventListener('click', startAudioCall);
if (audioHangupBtnEl) audioHangupBtnEl.addEventListener('click', () => endAudioCall(true));
if (toggleAudioCallMuteBtnEl) {
    toggleAudioCallMuteBtnEl.addEventListener('click', toggleAudioCallMute);
}
if (audioShareBtn) {
    audioShareBtn.addEventListener('click', () => {
        if (window.ScreenShare) {
            window.ScreenShare.toggleScreenShare('audio');
        }
    });
}

if (acceptAudioCallBtn) {
    acceptAudioCallBtn.addEventListener('click', () => {
        if (pendingAudioCallResolve) {
            const resolve = pendingAudioCallResolve;
            hideIncomingAudioCallModal();
            resolve(true);
        }
    });
}

if (rejectAudioCallBtn) {
    rejectAudioCallBtn.addEventListener('click', () => {
        if (pendingAudioCallResolve) {
            const resolve = pendingAudioCallResolve;
            hideIncomingAudioCallModal();
            resolve(false);
        }
    });
}

window.AudioCall = {
    handleAudioSignal,
    joinAudioCall,
    startAudioCall,
    endAudioCall,
    toggleMute: toggleAudioCallMute,
    getPeerConnection,
    getLocalStream,
    isAudioEnabled: getIsAudioEnabled,
    getRemoteUserId: () => audioRemoteUserId
};
