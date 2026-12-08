// ==================== WebRTC Video Call Module (Perfect Negotiation) ====================
console.log('📹 VideoCall module loading...');

let localStream = null;
let peerSession = null; // Managed by WebRTCCore.createPerfectPeer
let remoteUserId = null;
let preAcceptCandidates = []; // Buffers Trickle ICE arriving while incoming call modal is ringing
let isAudioEnabled = true;
let isVideoEnabled = true;
let isRemoteVideoFullscreen = false;
let pendingCallResolve = null;

const videoRingtone = window.WebRTCCore
    ? window.WebRTCCore.createRingtoneController(700, 900)
    : { start() {}, stop() {} };

// ==================== DOM Elements ====================
const incomingCallModal = document.getElementById('incomingCallModal');
const callerNameEl = document.getElementById('callerName');
const acceptCallBtn = document.getElementById('acceptCallBtn');
const rejectCallBtn = document.getElementById('rejectCallBtn');

// ==================== Video Call Lifecycle ====================

async function ensureLocalVideoStream() {
    if (!localStream) {
        localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        const localVideoEl = document.getElementById('localVideo');
        if (localVideoEl) {
            localVideoEl.srcObject = localStream;
        }
    }
    return localStream;
}

async function startVideoCall() {
    try {
        await ensureLocalVideoStream();

        isAudioEnabled = true;
        isVideoEnabled = true;
        resetVideoControls();

        document.getElementById('videoCallContainer').classList.add('active');
        window.Chat.sendVideoCallInvite();
        window.Chat.renderSystemMessage('Menunggu teman bergabung ke video call...');
    } catch (e) {
        console.error('Mic/Kamera ditolak:', e);
        alert('Gagal akses kamera/mic. Pastikan kamu mengizinkannya di browser ya!');
    }
}

async function joinVideoCall(targetUserId, username) {
    if (peerSession && remoteUserId === targetUserId) return;
    if (peerSession) {
        endCall(true);
    }

    try {
        await ensureLocalVideoStream();
    } catch (e) {
        alert('Izinkan kamera & mikrofon dulu ya!');
        return;
    }

    remoteUserId = targetUserId;
    isAudioEnabled = true;
    isVideoEnabled = true;
    resetVideoControls();

    document.getElementById('videoCallContainer').classList.add('active');
    document.getElementById('remoteLabel').textContent = username || 'Teman';

    await initVideoPeerSession(targetUserId, null, []);
}

async function initVideoPeerSession(targetUserId, initialRemoteOffer, queuedCands) {
    if (peerSession) {
        peerSession.close();
        peerSession = null;
    }
    remoteUserId = targetUserId;
    const myProfile = window.Chat.getProfile();

    peerSession = await window.WebRTCCore.createPerfectPeer({
        channel: 'video',
        localUserId: myProfile.userId,
        remoteUserId: targetUserId,
        localStream,
        initialRemoteOffer,
        preQueuedCandidates: queuedCands,
        sendSignal,
        onTrack: (event) => {
            const remoteVid = document.getElementById('remoteVideo');
            const stream = event.streams[0] || new MediaStream([event.track]);

            if (stream && remoteVid) {
                remoteVid.srcObject = stream;
                if (isRemoteVideoFullscreen) {
                    const fsVid = document.getElementById('remoteVideoFullscreen');
                    if (fsVid) fsVid.srcObject = stream;
                }
                remoteVid.play().catch(() => {});
            }
        },
        onIceStateChange: (state) => {
            if (state === 'connected' || state === 'completed') {
                window.Chat.renderSystemMessage('Video call terhubung!');
            } else if (state === 'disconnected') {
                window.Chat.renderSystemMessage('Jaringan video call tidak stabil, menyambung ulang...');
            } else if (state === 'failed') {
                window.Chat.renderSystemMessage('Mencoba memulihkan koneksi video call (ICE Restart)...');
            }
        }
    });
}

function sendSignal(to, content) {
    const ws = window.Chat.getWebSocket();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
        JSON.stringify({
            type: 'signal',
            to,
            content: JSON.stringify(content)
        })
    );
}

// ==================== Incoming Call Modal ====================

function showIncomingCallModal(callerName) {
    return new Promise((resolve) => {
        callerNameEl.textContent = callerName;
        incomingCallModal.style.display = 'flex';
        pendingCallResolve = resolve;
        videoRingtone.start();
    });
}

function hideIncomingCallModal() {
    incomingCallModal.style.display = 'none';
    pendingCallResolve = null;
    videoRingtone.stop();
}

// ==================== Perfect Negotiation Signal Handler ====================

function extractSdpDescription(signal) {
    if (signal.description && signal.description.type) {
        return signal.description;
    }
    if (signal.type === 'offer' || signal.type === 'answer') {
        return { type: signal.type, sdp: signal.sdp };
    }
    return null;
}

async function handleVideoSignal(data) {
    let signal;
    try {
        signal = typeof data.content === 'string' ? JSON.parse(data.content) : data.content;
    } catch {
        return;
    }
    if (!signal) return;

    const from = data.userId;
    const desc = extractSdpDescription(signal);

    if (desc) {
        // Active session with this peer -> delegate directly to W3C Perfect Negotiation
        if (peerSession && remoteUserId === from) {
            await peerSession.handleDescription(desc);
            return;
        }

        // Initial incoming offer -> prompt user unless already waiting with camera open for them
        if (desc.type === 'offer') {
            preAcceptCandidates = [];
            const accepted = await showIncomingCallModal(data.username || 'Teman');

            if (!accepted) {
                preAcceptCandidates = [];
                sendSignal(from, { channel: 'video', type: 'reject' });
                return;
            }

            try {
                await ensureLocalVideoStream();
            } catch (e) {
                alert('Gagal akses kamera/mic. Pastikan sudah diizinkan!');
                sendSignal(from, { channel: 'video', type: 'reject' });
                return;
            }

            isAudioEnabled = true;
            isVideoEnabled = true;
            resetVideoControls();

            document.getElementById('videoCallContainer').classList.add('active');
            document.getElementById('remoteLabel').textContent = data.username || 'Teman';

            const remoteVideoBox = document.getElementById('remoteVideoBox');
            if (remoteVideoBox) remoteVideoBox.classList.remove('video-off');

            const buffered = [...preAcceptCandidates];
            preAcceptCandidates = [];
            await initVideoPeerSession(from, desc, buffered);
        }
        return;
    }

    if (signal.type === 'candidate') {
        if (peerSession && remoteUserId === from) {
            await peerSession.handleCandidate(signal.candidate);
        } else if (preAcceptCandidates.length < 64 && signal.candidate) {
            preAcceptCandidates.push(signal.candidate);
        }
    } else if (signal.type === 'reject') {
        window.Chat.renderSystemMessage(`${data.username || 'Teman'} menolak video call`);
        endCall(false);
    } else if (signal.type === 'screen-share-status') {
        if (window.ScreenShare && window.ScreenShare.handleScreenShareSignal) {
            window.ScreenShare.handleScreenShareSignal(signal);
        }
    } else if (signal.type === 'video-end') {
        hideIncomingCallModal();
        window.Chat.renderSystemMessage(`${data.username || 'Teman'} mengakhiri panggilan`);
        endCall(false);
    }
}

// ==================== Video Controls ====================

const MIC_ON_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
        <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
        <line x1="12" y1="19" x2="12" y2="23"></line>
        <line x1="8" y1="23" x2="16" y2="23"></line>
    </svg>
    <span>Mic</span>
`;

const MIC_OFF_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="1" y1="1" x2="23" y2="23"></line>
        <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6"></path>
        <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2a7 7 0 0 1-.11 1.23"></path>
        <line x1="12" y1="19" x2="12" y2="23"></line>
        <line x1="8" y1="23" x2="16" y2="23"></line>
    </svg>
    <span>Muted</span>
`;

const CAM_ON_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <polygon points="23 7 16 12 23 17 23 7"></polygon>
        <rect x="1" y="5" width="15" height="14" rx="2" ry="2"></rect>
    </svg>
    <span>Kamera</span>
`;

const CAM_OFF_SVG = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="1" y1="1" x2="23" y2="23"></line>
        <path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10"></path>
    </svg>
    <span>Kamera Off</span>
`;

function resetVideoControls() {
    const audioBtn = document.getElementById('toggleAudioBtn');
    const videoBtn = document.getElementById('toggleVideoBtn');
    const localVideoBox = document.getElementById('localVideoBox');

    if (audioBtn) {
        audioBtn.classList.remove('muted');
        audioBtn.innerHTML = MIC_ON_SVG;
    }
    if (videoBtn) {
        videoBtn.classList.remove('muted');
        if (localVideoBox) localVideoBox.classList.remove('video-off');
        videoBtn.innerHTML = CAM_ON_SVG;
    }
}

function toggleAudio() {
    if (!localStream) return;
    const audioTrack = localStream.getAudioTracks()[0];
    if (!audioTrack) return;

    isAudioEnabled = !isAudioEnabled;
    audioTrack.enabled = isAudioEnabled;

    const btn = document.getElementById('toggleAudioBtn');
    if (btn) {
        btn.classList.toggle('muted', !isAudioEnabled);
        btn.innerHTML = isAudioEnabled ? MIC_ON_SVG : MIC_OFF_SVG;
    }
}

function toggleVideo() {
    if (!localStream) return;
    const videoTrack = localStream.getVideoTracks()[0];
    if (!videoTrack) return;

    isVideoEnabled = !isVideoEnabled;
    videoTrack.enabled = isVideoEnabled;

    const btn = document.getElementById('toggleVideoBtn');
    const localVideoBox = document.getElementById('localVideoBox');

    if (btn) {
        btn.classList.toggle('muted', !isVideoEnabled);
        btn.innerHTML = isVideoEnabled ? CAM_ON_SVG : CAM_OFF_SVG;
    }
    if (localVideoBox) {
        localVideoBox.classList.toggle('video-off', !isVideoEnabled);
    }
}

function endCall(sendSignalToRemote = true) {
    if (window.ScreenShare && window.ScreenShare.getIsScreenSharing()) {
        window.ScreenShare.stopScreenShare();
    }

    hideRemoteVideoFullscreen();
    hideIncomingCallModal();

    if (sendSignalToRemote && remoteUserId) {
        sendSignal(remoteUserId, { channel: 'video', type: 'video-end' });
    }

    if (peerSession) {
        peerSession.close();
        peerSession = null;
    }
    if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
        localStream = null;
    }

    remoteUserId = null;
    preAcceptCandidates = [];
    isAudioEnabled = true;
    isVideoEnabled = true;

    resetVideoControls();

    document.getElementById('videoCallContainer').classList.remove('active');
    document.getElementById('remoteVideo').srcObject = null;
    document.getElementById('localVideo').srcObject = null;
}

// ==================== Getters for ScreenShare module ====================

function getPeerConnection() {
    return peerSession ? peerSession.pc : null;
}

function getLocalStream() {
    return localStream;
}

function getIsAudioEnabled() {
    return isAudioEnabled;
}

function getIsVideoEnabled() {
    return isVideoEnabled;
}

// ==================== Event Listeners ====================

const videoBtnEl = document.getElementById('videoBtn');
const hangupBtnEl = document.getElementById('hangupBtn');
const toggleAudioBtnEl = document.getElementById('toggleAudioBtn');
const toggleVideoBtnEl = document.getElementById('toggleVideoBtn');
const shareScreenBtnEl = document.getElementById('shareScreenBtn');

if (videoBtnEl) videoBtnEl.addEventListener('click', startVideoCall);
if (hangupBtnEl) hangupBtnEl.addEventListener('click', () => endCall(true));
if (toggleAudioBtnEl) toggleAudioBtnEl.addEventListener('click', toggleAudio);
if (toggleVideoBtnEl) toggleVideoBtnEl.addEventListener('click', toggleVideo);
if (shareScreenBtnEl) {
    shareScreenBtnEl.addEventListener('click', () => {
        if (window.ScreenShare) {
            window.ScreenShare.toggleScreenShare('video');
        }
    });
}

// ==================== Remote Video Fullscreen ====================

const remoteFullscreenBtnEl = document.getElementById('remoteFullscreenBtn');
const rvfMinimizeBtnEl = document.getElementById('rvfMinimizeBtn');
const rvfToggleFullscreenBtnEl = document.getElementById('rvfToggleFullscreenBtn');
const rvfToggleAudioBtnEl = document.getElementById('rvfToggleAudioBtn');
const rvfToggleVideoBtnEl = document.getElementById('rvfToggleVideoBtn');
const rvfShareScreenBtnEl = document.getElementById('rvfShareScreenBtn');
const rvfHangupBtnEl = document.getElementById('rvfHangupBtn');

if (remoteFullscreenBtnEl) remoteFullscreenBtnEl.addEventListener('click', showRemoteVideoFullscreen);
if (rvfMinimizeBtnEl) rvfMinimizeBtnEl.addEventListener('click', hideRemoteVideoFullscreen);
if (rvfToggleFullscreenBtnEl) {
    rvfToggleFullscreenBtnEl.addEventListener('click', toggleRemoteVideoModalFullscreen);
}
if (rvfToggleAudioBtnEl) {
    rvfToggleAudioBtnEl.addEventListener('click', () => {
        toggleAudio();
        updateRemoteVideoFullscreenControls();
    });
}
if (rvfToggleVideoBtnEl) {
    rvfToggleVideoBtnEl.addEventListener('click', () => {
        toggleVideo();
        updateRemoteVideoFullscreenControls();
    });
}
if (rvfShareScreenBtnEl) {
    rvfShareScreenBtnEl.addEventListener('click', () => {
        if (window.ScreenShare) {
            window.ScreenShare.toggleScreenShare('video');
        }
    });
}
if (rvfHangupBtnEl) {
    rvfHangupBtnEl.addEventListener('click', () => {
        hideRemoteVideoFullscreen();
        endCall(true);
    });
}

function showRemoteVideoFullscreen() {
    const modal = document.getElementById('remoteVideoFullscreenModal');
    const remoteVideo = document.getElementById('remoteVideo');
    const remoteVideoFS = document.getElementById('remoteVideoFullscreen');
    const localVideoFS = document.getElementById('rvfLocalVideo');
    const remoteLabelFS = document.getElementById('remoteVideoFullscreenLabel');
    const remoteLabel = document.getElementById('remoteLabel');

    if (remoteVideo.srcObject) {
        remoteVideoFS.srcObject = remoteVideo.srcObject;
    }
    if (localStream) {
        localVideoFS.srcObject = localStream;
    }

    remoteLabelFS.textContent = remoteLabel.textContent + ' - Video Call';

    modal.classList.add('active');
    modal.classList.remove('minimized');
    isRemoteVideoFullscreen = true;

    updateRemoteVideoFullscreenControls();
}

function hideRemoteVideoFullscreen() {
    const modal = document.getElementById('remoteVideoFullscreenModal');
    if (modal) {
        modal.classList.remove('active', 'fullscreen', 'minimized');
    }
    isRemoteVideoFullscreen = false;
}

function toggleRemoteVideoModalFullscreen() {
    const modal = document.getElementById('remoteVideoFullscreenModal');
    if (modal) {
        modal.classList.toggle('fullscreen');
        modal.classList.remove('minimized');
    }
}

function updateRemoteVideoFullscreenControls() {
    const audioBtn = document.getElementById('rvfToggleAudioBtn');
    const videoBtn = document.getElementById('rvfToggleVideoBtn');

    if (audioBtn) audioBtn.classList.toggle('muted', !isAudioEnabled);
    if (videoBtn) videoBtn.classList.toggle('muted', !isVideoEnabled);
}

if (acceptCallBtn) {
    acceptCallBtn.addEventListener('click', () => {
        if (pendingCallResolve) {
            const resolve = pendingCallResolve;
            hideIncomingCallModal();
            resolve(true);
        }
    });
}

if (rejectCallBtn) {
    rejectCallBtn.addEventListener('click', () => {
        if (pendingCallResolve) {
            const resolve = pendingCallResolve;
            hideIncomingCallModal();
            resolve(false);
        }
    });
}

window.VideoCall = {
    handleVideoSignal,
    joinVideoCall,
    startVideoCall,
    endCall,
    toggleAudio,
    toggleVideo,
    getPeerConnection,
    getLocalStream,
    getRemoteUserId: () => remoteUserId,
    isAudioEnabled: getIsAudioEnabled,
    isVideoEnabled: getIsVideoEnabled
};
