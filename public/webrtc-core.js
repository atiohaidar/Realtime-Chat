// ==================== Shared WebRTC Core (W3C Perfect Negotiation + TURN) ====================
// Menggabungkan ephemeral ICE/TURN fetching, W3C Perfect Negotiation (anti-glare),
// automatic ICE restart, dan reusable WebAudio ringtone manager.

(function () {
    const DEFAULT_ICE_SERVERS = [
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ];

    let cachedIceConfig = null;
    let cachedAt = 0;
    const ICE_CACHE_TTL_MS = 4 * 60 * 1000;

    async function getRtcConfiguration() {
        const now = Date.now();
        if (cachedIceConfig && now - cachedAt < ICE_CACHE_TTL_MS) {
            return cachedIceConfig;
        }

        try {
            const res = await fetch('/api/ice-servers');
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
                    cachedIceConfig = {
                        iceServers: data.iceServers,
                        iceCandidatePoolSize: 10
                    };
                    cachedAt = now;
                    return cachedIceConfig;
                }
            }
        } catch (err) {
            console.warn('Failed to fetch /api/ice-servers, using fallback STUN:', err);
        }

        return {
            iceServers: DEFAULT_ICE_SERVERS,
            iceCandidatePoolSize: 10
        };
    }

    /**
     * Reusable ringtone controller using shared AudioContext from client.js (zero AudioContext leaks).
     */
    function createRingtoneController(lowFreq = 660, highFreq = 880) {
        let timer = null;

        function beepOnce() {
            if (typeof window.createBeepSound === 'function') {
                window.createBeepSound(lowFreq, 180, 0.3);
                setTimeout(() => window.createBeepSound(highFreq, 180, 0.3), 210);
            }
        }

        return {
            start() {
                this.stop();
                beepOnce();
                timer = setInterval(beepOnce, 1500);
            },
            stop() {
                if (timer) {
                    clearInterval(timer);
                    timer = null;
                }
            }
        };
    }

    /**
     * Creates an RTCPeerConnection managed by the W3C / MDN Perfect Negotiation Pattern.
     * Supports fast 1-RTT initial offer answering (`initialRemoteOffer` + `preQueuedCandidates`)
     * as well as collision-free mid-call track renegotiation (`onnegotiationneeded`) and ICE restart.
     */
    async function createPerfectPeer(options) {
        const {
            channel, // 'video' | 'audio'
            localUserId,
            remoteUserId,
            localStream,
            initialRemoteOffer = null,
            preQueuedCandidates = [],
            sendSignal,
            onTrack,
            onIceStateChange
        } = options;

        const rtcConfig = await getRtcConfiguration();
        const pc = new RTCPeerConnection(rtcConfig);

        // Deterministic lexicographical tie-breaker: one peer is polite, the other impolite
        const polite = String(localUserId) < String(remoteUserId);

        let makingOffer = false;
        let ignoreOffer = false;
        let isSettingRemoteAnswerPending = false;
        let closed = false;
        const earlyCandidates = Array.isArray(preQueuedCandidates)
            ? [...preQueuedCandidates]
            : [];
        const MAX_EARLY_CANDIDATES = 64;

        const sdpSignalType = channel === 'audio' ? 'audio-sdp' : 'video-sdp';
        const candidateSignalType = channel === 'audio' ? 'audio-candidate' : 'candidate';

        pc.ontrack = (event) => {
            if (onTrack) onTrack(event);
        };

        pc.onicecandidate = ({ candidate }) => {
            if (closed || !candidate) return;
            sendSignal(remoteUserId, {
                channel,
                type: candidateSignalType,
                candidate
            });
        };

        pc.oniceconnectionstatechange = () => {
            if (closed) return;
            const state = pc.iceConnectionState;
            if (state === 'failed' && typeof pc.restartIce === 'function') {
                console.warn(`[WebRTCCore:${channel}] ICE failed — triggering automatic restartIce()`);
                try {
                    pc.restartIce();
                } catch (e) {
                    console.error('restartIce failed:', e);
                }
            }
            if (onIceStateChange) {
                onIceStateChange(state);
            }
        };

        const handleNegotiationNeeded = async () => {
            if (closed) return;
            try {
                makingOffer = true;
                await pc.setLocalDescription();
                if (!closed && pc.localDescription) {
                    sendSignal(remoteUserId, {
                        channel,
                        type: sdpSignalType,
                        description: pc.localDescription
                    });
                }
            } catch (err) {
                console.error(`[WebRTCCore:${channel}] negotiationneeded error:`, err);
            } finally {
                makingOffer = false;
            }
        };

        async function flushEarlyCandidates() {
            while (earlyCandidates.length > 0 && pc.remoteDescription) {
                const cand = earlyCandidates.shift();
                try {
                    await pc.addIceCandidate(new RTCIceCandidate(cand));
                } catch (err) {
                    if (!ignoreOffer) {
                        console.warn(`[WebRTCCore:${channel}] Queued ICE candidate error:`, err);
                    }
                }
            }
        }

        async function handleDescription(rawDesc) {
            if (closed || !rawDesc) return;
            const description = new RTCSessionDescription(rawDesc);

            const readyForOffer =
                !makingOffer &&
                (pc.signalingState === 'stable' || isSettingRemoteAnswerPending);
            const offerCollision = description.type === 'offer' && !readyForOffer;

            ignoreOffer = !polite && offerCollision;
            if (ignoreOffer) {
                console.log(
                    `[WebRTCCore:${channel}] Impolite peer ignoring colliding offer (glare resolved)`
                );
                return;
            }

            isSettingRemoteAnswerPending = description.type === 'answer';
            try {
                if (offerCollision) {
                    await pc.setLocalDescription({ type: 'rollback' });
                }
                await pc.setRemoteDescription(description);
            } finally {
                isSettingRemoteAnswerPending = false;
            }

            await flushEarlyCandidates();

            if (description.type === 'offer' && !closed) {
                await pc.setLocalDescription();
                if (pc.localDescription) {
                    sendSignal(remoteUserId, {
                        channel,
                        type: sdpSignalType,
                        description: pc.localDescription
                    });
                }
            }
        }

        async function handleCandidate(candidate) {
            if (closed || !candidate) return;
            if (!pc.remoteDescription || !pc.remoteDescription.type) {
                if (earlyCandidates.length >= MAX_EARLY_CANDIDATES) {
                    earlyCandidates.shift();
                }
                earlyCandidates.push(candidate);
                return;
            }

            try {
                await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (err) {
                if (!ignoreOffer) {
                    console.warn(`[WebRTCCore:${channel}] addIceCandidate error:`, err);
                }
            }
        }

        // Attach initial local tracks
        if (localStream) {
            localStream.getTracks().forEach((track) => {
                pc.addTrack(track, localStream);
            });
        }

        if (initialRemoteOffer) {
            // 1-RTT direct answer when accepting an incoming call modal, then enable Perfect Negotiation
            await handleDescription(initialRemoteOffer);
            pc.onnegotiationneeded = handleNegotiationNeeded;
        } else {
            // Caller path: let Perfect Negotiation generate & send the initial offer automatically
            pc.onnegotiationneeded = handleNegotiationNeeded;
        }

        function close() {
            closed = true;
            earlyCandidates.length = 0;
            try {
                pc.onnegotiationneeded = null;
                pc.onicecandidate = null;
                pc.ontrack = null;
                pc.oniceconnectionstatechange = null;
                pc.close();
            } catch {}
        }

        return {
            pc,
            polite,
            handleDescription,
            handleCandidate,
            close
        };
    }

    setTimeout(() => {
        getRtcConfiguration().catch(() => {});
    }, 1500);

    window.WebRTCCore = {
        getRtcConfiguration,
        createRingtoneController,
        createPerfectPeer
    };
})();
