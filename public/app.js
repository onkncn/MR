const socket = io();

let localStream;
let audioTrack;
let screenStream;
let userName;
let currentChannel = null;
let audioEnabled = false;
let denoiseEnabled = true;
let screenSharing = false;
let videoEnabled = true; // 扬声器状态
let ttsEnabled = true; // 聊天消息 TTS 播放状态
const pendingTtsMessages = [];
let ttsPromptEl = null;

// 自定义音频播放器状态
let customAudioBuffer = null;       // 解码后的 AudioBuffer
let customAudioSource = null;       // 当前播放的 AudioBufferSourceNode
let customAudioGainNode = null;     // 自定义音频增益节点
let customAudioStartTime = 0;       // 播放开始时间（用于暂停/恢复）
let customAudioPausedAt = 0;        // 暂停时的偏移量（秒）
let customAudioPlaying = false;
let customAudioDuration = 0;        // 音频总时长（秒）
let customAudioTimeInterval = null;  // 时间更新定时器

// Web Audio API — 麦克风音量增益 + AI 神经网络降噪管线 + 音频混合
let audioContext = null;
let micSourceNode = null;
let micHighpassNode = null;
let rnnoiseWorkletNode = null;
let micLimiterNode = null;
let micGainNode = null;
let micGainDest = null;
let audioMixDest = null;  // 最终混合输出（麦克风 + 屏幕音频）

// v3.10.0: RNNoise 神经网络 AI 降噪状态（支持 ai / standard / off 三档 + balanced / strong 强度 + 持久化）
const DENOISE_STORAGE_KEY = 'mr_denoise_settings_v1';
let denoiseMode = 'ai';           // 'ai' | 'standard' | 'off'
let denoiseStrength = 'balanced'; // 'balanced' | 'strong'
let rnnoiseWasmBytesPromise = null;
let rnnoiseWorkletLoadedCtx = null;
let rnnoiseEngineReady = false;
let rnnoiseTelemetry = { vad: 0, gateActive: false, reductionDb: 0 };
let denoisePopoverEl = null;
let denoisePopoverOpen = false;

(function loadSavedDenoiseSettings() {
    try {
        const raw = JSON.parse(localStorage.getItem(DENOISE_STORAGE_KEY) || '{}');
        if (raw && typeof raw === 'object') {
            if (raw.mode === 'ai' || raw.mode === 'standard' || raw.mode === 'off') {
                denoiseMode = raw.mode;
            }
            if (raw.strength === 'balanced' || raw.strength === 'strong') {
                denoiseStrength = raw.strength;
            }
        }
    } catch (e) {}
    denoiseEnabled = denoiseMode !== 'off';
})();

function persistDenoiseSettings() {
    try {
        localStorage.setItem(DENOISE_STORAGE_KEY, JSON.stringify({
            mode: denoiseMode,
            strength: denoiseStrength
        }));
    } catch (e) {}
}

function supportsRnnoiseWorklet() {
    return Boolean(
        typeof window !== 'undefined' &&
        typeof WebAssembly === 'object' &&
        typeof AudioWorkletNode === 'function' &&
        typeof (window.AudioContext || window.webkitAudioContext) === 'function'
    );
}

function loadRnnoiseWasmBytes() {
    if (!rnnoiseWasmBytesPromise) {
        rnnoiseWasmBytesPromise = fetch('vendor/rnnoise.wasm', { cache: 'force-cache' })
            .then((res) => {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.arrayBuffer();
            })
            .catch((err) => {
                rnnoiseWasmBytesPromise = null;
                throw err;
            });
    }
    return rnnoiseWasmBytesPromise;
}

function destroyMicProcessingNodes() {
    if (rnnoiseWorkletNode) {
        try { rnnoiseWorkletNode.port.postMessage({ type: 'destroy' }); } catch (_) {}
        try { rnnoiseWorkletNode.disconnect(); } catch (_) {}
        rnnoiseWorkletNode = null;
    }
    rnnoiseEngineReady = false;
    if (micHighpassNode) { try { micHighpassNode.disconnect(); } catch (_) {} micHighpassNode = null; }
    if (micLimiterNode) { try { micLimiterNode.disconnect(); } catch (_) {} micLimiterNode = null; }
    if (micSourceNode) { try { micSourceNode.disconnect(); } catch (_) {} micSourceNode = null; }
    if (micGainNode) { try { micGainNode.disconnect(); } catch (_) {} micGainNode = null; }
    if (micGainDest) { try { micGainDest.disconnect(); } catch (_) {} micGainDest = null; }
    if (audioMixDest) { try { audioMixDest.disconnect(); } catch (_) {} audioMixDest = null; }
}

async function ensureMicProcessingChain(micStream) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!audioContext || audioContext.state === 'closed') {
        try {
            audioContext = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
        } catch (_) {
            audioContext = new AudioCtx();
        }
        rnnoiseWorkletLoadedCtx = null;
    }
    if (audioContext.state === 'suspended') {
        await audioContext.resume();
    }
    if (!audioMixDest) {
        audioMixDest = audioContext.createMediaStreamDestination();
    }
    if (!micGainNode) {
        micGainNode = audioContext.createGain();
        micGainNode.gain.value = micVolume;
        micGainDest = audioContext.createMediaStreamDestination();
        micGainNode.connect(micGainDest);
        micGainNode.connect(audioMixDest);
    }

    // 85Hz 高通滤波器（消除空调嗡鸣、桌面低频震动与喷麦噗声；关闭降噪时设为 20Hz 平直直通）
    if (!micHighpassNode) {
        micHighpassNode = audioContext.createBiquadFilter();
        micHighpassNode.type = 'highpass';
        micHighpassNode.Q.value = 0.707;
    }
    micHighpassNode.frequency.value = denoiseMode === 'off' ? 20 : 85;

    // 柔和防破音限幅器（防止大声说话或高增益爆音）
    if (!micLimiterNode) {
        micLimiterNode = audioContext.createDynamicsCompressor();
        micLimiterNode.threshold.value = -6;
        micLimiterNode.knee.value = 12;
        micLimiterNode.ratio.value = 4;
        micLimiterNode.attack.value = 0.003;
        micLimiterNode.release.value = 0.15;
    }

    // 尝试加载并实例化本地 RNNoise WASM AudioWorklet（失败时无缝回退至高通+系统降噪）
    if (!rnnoiseWorkletNode && supportsRnnoiseWorklet() && audioContext.audioWorklet) {
        try {
            const wasmBytes = await loadRnnoiseWasmBytes();
            if (rnnoiseWorkletLoadedCtx !== audioContext) {
                await audioContext.audioWorklet.addModule('rnnoise-worklet.js?v=3100');
                rnnoiseWorkletLoadedCtx = audioContext;
            }
            const node = new AudioWorkletNode(audioContext, 'rnnoise-processor', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                outputChannelCount: [1],
                processorOptions: {
                    mode: denoiseMode,
                    strength: denoiseStrength,
                    wasmBytes: wasmBytes.slice(0)
                }
            });
            node.port.onmessage = (ev) => {
                const d = ev && ev.data;
                if (!d) return;
                if (d.type === 'ready') {
                    rnnoiseEngineReady = Boolean(d.ok);
                    console.log('[RNNoise] 神经网络引擎就绪:', rnnoiseEngineReady, 'sampleRate:', d.sampleRate);
                    updateDenoiseButton();
                    if (denoisePopoverOpen) renderDenoisePopoverContent();
                } else if (d.type === 'telemetry') {
                    rnnoiseTelemetry = d;
                    updateDenoiseMeterLive();
                } else if (d.type === 'error') {
                    rnnoiseEngineReady = false;
                    console.warn('[RNNoise] Worklet 初始化失败，回退标准降噪:', d.message);
                    if (audioTrack && denoiseMode === 'ai' && typeof audioTrack.applyConstraints === 'function') {
                        audioTrack.applyConstraints({ noiseSuppression: true }).catch(() => {});
                    }
                    if (denoisePopoverOpen) renderDenoisePopoverContent();
                }
            };
            rnnoiseWorkletNode = node;
            // 乐观标记就绪（待 ready 消息二次确认）
            rnnoiseEngineReady = true;
        } catch (err) {
            console.warn('[RNNoise] 加载 AudioWorklet 失败，自动回退标准降噪:', err && err.message ? err.message : err);
            rnnoiseWorkletNode = null;
            rnnoiseEngineReady = false;
            if (audioTrack && denoiseMode === 'ai' && typeof audioTrack.applyConstraints === 'function') {
                audioTrack.applyConstraints({ noiseSuppression: true }).catch(() => {});
            }
        }
    } else if (rnnoiseWorkletNode) {
        rnnoiseWorkletNode.port.postMessage({ type: 'config', mode: denoiseMode, strength: denoiseStrength });
    }

    // 重新挂载输入源到管线首端（彻底断开旧 source，避免双麦叠加）
    if (micSourceNode) {
        try { micSourceNode.disconnect(); } catch (_) {}
    }
    try { micHighpassNode.disconnect(); } catch (_) {}
    if (rnnoiseWorkletNode) { try { rnnoiseWorkletNode.disconnect(); } catch (_) {} }
    try { micLimiterNode.disconnect(); } catch (_) {}

    micSourceNode = audioContext.createMediaStreamSource(micStream);
    micSourceNode.connect(micHighpassNode);
    if (rnnoiseWorkletNode) {
        micHighpassNode.connect(rnnoiseWorkletNode);
        rnnoiseWorkletNode.connect(micLimiterNode);
    } else {
        micHighpassNode.connect(micLimiterNode);
    }
    micLimiterNode.connect(micGainNode);

    audioContext.onstatechange = () => {
        // v3.11.0: 移动端/触控 PWA 切后台时若系统挂起 AudioContext，自动切换回原生麦克风轨保活，防止对方听不到声音
        if (isMobileOrTouchDevice() && audioTrack && audioTrack.readyState === 'live' && audioEnabled) {
            if (document.hidden && audioContext && audioContext.state !== 'running' && !bgMicBypassedToNative) {
                bgMicBypassedToNative = true;
                replaceAudioTrackAcrossPeers(audioTrack);
                console.log('[BG] 后台 AudioContext 挂起，已无缝切换原生麦克风轨保活');
            } else if (!document.hidden && audioContext && audioContext.state === 'running' && bgMicBypassedToNative && audioMixDest) {
                const processedTrack = audioMixDest.stream.getAudioTracks()[0];
                if (processedTrack && processedTrack.readyState === 'live') {
                    bgMicBypassedToNative = false;
                    replaceAudioTrackAcrossPeers(processedTrack);
                    console.log('[BG] 回到前台，已恢复 RNNoise AI 降噪音轨');
                }
            }
        }
    };
    return audioMixDest.stream.getAudioTracks()[0] || null;
}

// ====== v3.11.0: PWA 后台语音与共享画面保活（静音保活轨 + MediaSession + WakeLock + 后台原声无缝接管） ======
function isMobileOrTouchDevice() {
    if (isMobileDevice()) return true;
    try {
        if (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 1) return true;
        if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (_) {}
    return false;
}
let bgKeepAliveAudioEl = null;
let bgKeepAliveActive = false;
let bgMicBypassedToNative = false;
let screenWakeLockSentinel = null;
let silentWavDataUrlCache = null;

function getSilentWavDataUrl() {
    if (silentWavDataUrlCache) return silentWavDataUrlCache;
    // 生成极轻量的 0.5 秒 8kHz 8-bit 单声道静音 WAV（约 4KB PCM），向 iOS/Android 声明活跃媒体通话会话
    const sampleRate = 8000;
    const numSamples = 4000;
    const buf = new ArrayBuffer(44 + numSamples);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + numSamples, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM
    view.setUint16(22, 1, true); // mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true); // 8-bit unsigned
    writeStr(36, 'data');
    view.setUint32(40, numSamples, true);
    new Uint8Array(buf, 44).fill(128); // 8-bit PCM silence = 128
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    silentWavDataUrlCache = 'data:audio/wav;base64,' + btoa(bin);
    return silentWavDataUrlCache;
}

function updateBackgroundMediaSession(channelName) {
    if (!('mediaSession' in navigator)) return;
    try {
        if (!channelName) {
            navigator.mediaSession.playbackState = 'none';
            navigator.mediaSession.metadata = null;
            return;
        }
        if (typeof MediaMetadata === 'function') {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: String(channelName),
                artist: audioEnabled ? '语音通话中（麦克风已开）' : '语音通话中（收听模式）',
                album: '语音频道',
                artwork: [
                    { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
                    { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' }
                ]
            });
        }
        navigator.mediaSession.playbackState = 'playing';
        const safeSet = (action, fn) => { try { navigator.mediaSession.setActionHandler(action, fn); } catch (_) {} };
        safeSet('play', () => {
            if (bgKeepAliveAudioEl && bgKeepAliveAudioEl.paused) bgKeepAliveAudioEl.play().catch(() => {});
            resumeRemotePlaybackContext();
            if (audioContext && audioContext.state === 'suspended') audioContext.resume().catch(() => {});
        });
        safeSet('pause', () => {
            // 锁屏点暂停不中断语音保活，改为保持播放态并同步提示
            if (bgKeepAliveAudioEl && bgKeepAliveActive) bgKeepAliveAudioEl.play().catch(() => {});
        });
        safeSet('stop', () => {
            if (currentChannel) leaveChannel({ notify: true });
        });
        safeSet('togglemicrophone', () => {
            if (currentChannel) toggleAudio();
        });
    } catch (e) {
        console.warn('[BG] MediaSession 注册失败:', e && e.message ? e.message : e);
    }
}

async function requestScreenWakeLock() {
    if (!currentChannel || document.hidden) return;
    if (!('wakeLock' in navigator) || typeof navigator.wakeLock.request !== 'function') return;
    if (screenWakeLockSentinel) return;
    try {
        screenWakeLockSentinel = await navigator.wakeLock.request('screen');
        screenWakeLockSentinel.addEventListener('release', () => {
            screenWakeLockSentinel = null;
        });
    } catch (_) {}
}

function releaseScreenWakeLock() {
    if (screenWakeLockSentinel) {
        try { screenWakeLockSentinel.release(); } catch (_) {}
        screenWakeLockSentinel = null;
    }
}

function startBackgroundKeepAlive(channelName) {
    bgKeepAliveActive = true;
    try {
        if (!bgKeepAliveAudioEl) {
            bgKeepAliveAudioEl = document.createElement('audio');
            bgKeepAliveAudioEl.id = 'bgAudioKeepAlive';
            bgKeepAliveAudioEl.loop = true;
            bgKeepAliveAudioEl.muted = false;
            bgKeepAliveAudioEl.volume = 0.01;
            bgKeepAliveAudioEl.setAttribute('playsinline', '');
            bgKeepAliveAudioEl.setAttribute('webkit-playsinline', '');
            bgKeepAliveAudioEl.style.display = 'none';
            bgKeepAliveAudioEl.src = getSilentWavDataUrl();
            document.body.appendChild(bgKeepAliveAudioEl);
        }
        if (bgKeepAliveAudioEl.paused) {
            bgKeepAliveAudioEl.play().catch(() => {});
        }
    } catch (_) {}
    updateBackgroundMediaSession(channelName || (currentChannel && currentChannel.name) || '语音频道');
    requestScreenWakeLock();
}

function stopBackgroundKeepAlive() {
    bgKeepAliveActive = false;
    bgMicBypassedToNative = false;
    if (bgKeepAliveAudioEl) {
        try { bgKeepAliveAudioEl.pause(); } catch (_) {}
    }
    updateBackgroundMediaSession(null);
    releaseScreenWakeLock();
}

// 在频道内的任意交互顺带解锁静音保活音轨（兼容 iOS 自动播放策略）
['pointerdown', 'touchend', 'click'].forEach((evName) => {
    document.addEventListener(evName, () => {
        if (bgKeepAliveActive && bgKeepAliveAudioEl && bgKeepAliveAudioEl.paused) {
            bgKeepAliveAudioEl.play().catch(() => {});
        }
    }, { passive: true });
});

// 注册 Service Worker（仅 HTTPS，完整支持 PWA 离线壳与推送）
if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
}
const remoteAudioElements = new Set(); // 追踪远程音频元素
const remoteAudioByUser = new Map(); // BUGFIX: M11 按用户名索引 Audio 元素
// v3.7.0: 统一 Web Audio 远端播放总线（修复扬声器滑块未命中脱离 DOM 的 Audio + 突破 iOS audio.volume 只读与 100% 上限）
let remotePlaybackCtx = null;
let masterSpeakerGainNode = null;
const remoteAudioNodesByUser = new Map(); // userName -> { source, gainNode, stream }
const USER_VOLUMES_STORAGE_KEY = 'mr_user_volumes_v1';
const userVolumePcts = new Map(); // userName -> 0..300 (默认 100)
const userLastNonZeroVolPcts = new Map(); // userName -> 静音前倍率

function loadSavedUserVolumes() {
    try {
        const raw = JSON.parse(localStorage.getItem(USER_VOLUMES_STORAGE_KEY) || '{}');
        if (raw && typeof raw === 'object') {
            Object.entries(raw).forEach(([name, val]) => {
                const n = Number(val);
                if (name && Number.isFinite(n)) {
                    const clamped = Math.max(0, Math.min(300, Math.round(n)));
                    userVolumePcts.set(name, clamped);
                    if (clamped > 0) userLastNonZeroVolPcts.set(name, clamped);
                }
            });
        }
    } catch (e) {}
}
loadSavedUserVolumes();

function persistUserVolumes() {
    try {
        const obj = {};
        userVolumePcts.forEach((val, name) => {
            if (val !== 100) obj[name] = val;
        });
        localStorage.setItem(USER_VOLUMES_STORAGE_KEY, JSON.stringify(obj));
    } catch (e) {}
}

function getUserVolumePct(name) {
    if (!name) return 100;
    return userVolumePcts.has(name) ? userVolumePcts.get(name) : 100;
}

function getUserVolumeMultiplier(name) {
    return getUserVolumePct(name) / 100;
}

function ensureRemotePlaybackContext() {
    if (remotePlaybackCtx && masterSpeakerGainNode) return remotePlaybackCtx;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    try {
        remotePlaybackCtx = new AudioCtx();
        masterSpeakerGainNode = remotePlaybackCtx.createGain();
        masterSpeakerGainNode.gain.value = videoEnabled ? speakerVolume : 0;
        masterSpeakerGainNode.connect(remotePlaybackCtx.destination);
        remotePlaybackCtx.onstatechange = () => {
            syncAllRemoteAudioOutput();
        };
        if (selectedSpeakerDeviceId) {
            applySpeakerDeviceToTarget(remotePlaybackCtx, selectedSpeakerDeviceId).catch(() => {});
        }
    } catch (e) {
        console.warn('[Audio] 创建远端播放 AudioContext 失败:', e);
        remotePlaybackCtx = null;
        masterSpeakerGainNode = null;
    }
    return remotePlaybackCtx;
}

function resumeRemotePlaybackContext() {
    const ctx = ensureRemotePlaybackContext();
    if (!ctx) return;
    if (ctx.state === 'suspended') {
        ctx.resume().then(() => {
            syncAllRemoteAudioOutput();
        }).catch(() => {});
    }
}

function attachRemoteUserAudioGraph(remoteUserName, stream) {
    if (!remoteUserName || !stream) return;
    const ctx = ensureRemotePlaybackContext();
    if (!ctx || !masterSpeakerGainNode) return;
    const existing = remoteAudioNodesByUser.get(remoteUserName);
    if (existing && existing.stream === stream) {
        existing.gainNode.gain.value = getUserVolumeMultiplier(remoteUserName);
        return;
    }
    detachRemoteUserAudioGraph(remoteUserName);
    try {
        const source = ctx.createMediaStreamSource(stream);
        const gainNode = ctx.createGain();
        gainNode.gain.value = getUserVolumeMultiplier(remoteUserName);
        source.connect(gainNode);
        gainNode.connect(masterSpeakerGainNode);
        remoteAudioNodesByUser.set(remoteUserName, { source, gainNode, stream });
    } catch (e) {
        console.warn('[Audio] 挂载单人远端混音节点失败:', remoteUserName, e);
    }
}

function detachRemoteUserAudioGraph(remoteUserName) {
    const entry = remoteAudioNodesByUser.get(remoteUserName);
    if (!entry) return;
    try { entry.source.disconnect(); } catch (e) {}
    try { entry.gainNode.disconnect(); } catch (e) {}
    remoteAudioNodesByUser.delete(remoteUserName);
}

function syncAllRemoteAudioOutput() {
    // v3.11.0: 移动端/触控 PWA（含 Duo 桌面版 UA）切入后台时强制由原生 <audio> 接管远端出声（防 iOS 冻结 AudioContext 断音）
    const forceNativeBgAudio = Boolean(isMobileOrTouchDevice() && document.hidden);
    const ctxRunning = Boolean(!forceNativeBgAudio && remotePlaybackCtx && remotePlaybackCtx.state === 'running');
    const masterGain = (videoEnabled && !forceNativeBgAudio) ? Math.max(0, speakerVolume) : 0;

    if (masterSpeakerGainNode) {
        masterSpeakerGainNode.gain.value = masterGain;
    }

    // 同步每位远端成员的单人倍率 GainNode
    remoteAudioNodesByUser.forEach((entry, name) => {
        entry.gainNode.gain.value = getUserVolumeMultiplier(name);
    });

    // 同步底层 <audio> 元素：
    // - Web Audio 已 running 且已挂载节点时：保持 <audio> muted=true 静默泵送 Chrome WebRTC 解码管线，100% 走 GainNode（防双声回音 + 突破 iOS volume 只读与 300% 增益）
    // - AudioContext 尚未解锁前：临时走 <audio> 兜底发声，避免冷启动静音
    remoteAudioByUser.forEach((audio, name) => {
        if (!audio) return;
        const hasGraph = remoteAudioNodesByUser.has(name);
        if (ctxRunning && hasGraph) {
            audio.muted = true;
            if (audio.paused && audio.srcObject) {
                audio.play().catch(() => {});
            }
        } else {
            const effVol = videoEnabled ? Math.min(1, Math.max(0, speakerVolume * getUserVolumeMultiplier(name))) : 0;
            audio.muted = !videoEnabled || effVol <= 0.001;
            try { audio.volume = effVol; } catch (e) {}
            if (!audio.muted && audio.paused && audio.srcObject) {
                audio.play().catch(() => {});
            }
        }
    });

    // 同步共享屏幕视频元素（非自己屏幕时受扬声器开关与总音量约束）
    if (typeof remoteScreenVideo !== 'undefined' && remoteScreenVideo && remoteScreenVideo.srcObject) {
        const isSelfScreen = Boolean(typeof viewingScreenOf !== 'undefined' && viewingScreenOf === userName);
        if (isSelfScreen) {
            remoteScreenVideo.muted = true;
        } else {
            const sv = videoEnabled ? Math.min(1, Math.max(0, speakerVolume)) : 0;
            remoteScreenVideo.muted = !videoEnabled || sv <= 0.001;
            try { remoteScreenVideo.volume = sv; } catch (e) {}
        }
    }
}

function formatVolumeMultiplierText(pct) {
    if (pct <= 0) return '静音';
    return (pct / 100).toFixed(1) + 'x';
}

function syncUserVolumeUIElements(targetUser) {
    const pct = getUserVolumePct(targetUser);
    const fillPct = (pct / 300) * 100;
    const isMuted = pct <= 0;
    const isBoosted = pct > 100;
    const speakerIcon = isMuted
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>';
    document.querySelectorAll('.user-vol-control').forEach((wrap) => {
        if (wrap.dataset.user !== targetUser) return;
        const slider = wrap.querySelector('.user-vol-slider');
        const badge = wrap.querySelector('.user-vol-badge');
        const muteBtn = wrap.querySelector('.user-vol-mute-btn');
        if (slider) {
            if (Number(slider.value) !== pct) slider.value = String(pct);
            slider.style.setProperty('--uvol-pct', fillPct.toFixed(2) + '%');
            slider.classList.toggle('is-boosted', isBoosted);
        }
        if (badge) {
            badge.textContent = formatVolumeMultiplierText(pct);
            badge.classList.toggle('is-boosted', isBoosted);
            badge.classList.toggle('is-muted', isMuted);
        }
        if (muteBtn) {
            muteBtn.classList.toggle('muted', isMuted);
            muteBtn.innerHTML = speakerIcon;
            muteBtn.title = isMuted ? `取消静音 ${targetUser}` : `静音 ${targetUser}`;
        }
    });
    // v3.7.1: 同步浮层内预设按钮高亮
    if (userVolumePopoverEl && userVolumePopoverTarget === targetUser) {
        userVolumePopoverEl.querySelectorAll('.user-vol-preset-btn').forEach((btn) => {
            btn.classList.toggle('active', Number(btn.dataset.pct) === pct);
        });
    }
    // v3.7.1 + v3.8.1: 同步左侧频道成员行上的音量图标与非 1.0x 倍率徽标（拖动滑块时不重建列表）
    document.querySelectorAll('.channel-participant-item').forEach((row) => {
        if (row.dataset.user !== targetUser || targetUser === userName) return;
        let pill = row.querySelector('.channel-participant-vol-pill');
        const volIconBtn = row.querySelector('.channel-participant-vol-btn');
        if (pct === 100) {
            if (pill) pill.remove();
            if (volIconBtn) volIconBtn.classList.remove('hidden');
            return;
        }
        if (volIconBtn) volIconBtn.classList.add('hidden');
        if (!pill) {
            pill = document.createElement('span');
            pill.className = 'channel-participant-vol-pill';
            pill.title = `点击调整 ${targetUser} 的音量倍率`;
            pill.addEventListener('click', (e) => {
                e.stopPropagation();
                openUserVolumePopover(targetUser, row.querySelector('.channel-participant-avatar') || row);
            });
            const shareBadge = row.querySelector('.channel-participant-badge');
            if (shareBadge) row.insertBefore(pill, shareBadge);
            else row.appendChild(pill);
        }
        pill.textContent = formatVolumeMultiplierText(pct);
        pill.classList.toggle('is-boosted', isBoosted);
        pill.classList.toggle('is-muted', isMuted);
    });
}

function setUserVolumePct(targetUser, rawPct, options = {}) {
    if (!targetUser) return;
    let pct = Math.max(0, Math.min(300, Math.round(Number(rawPct) || 0)));
    if (options.snap && pct >= 94 && pct <= 106) pct = 100;
    if (pct > 0) userLastNonZeroVolPcts.set(targetUser, pct);
    userVolumePcts.set(targetUser, pct);
    persistUserVolumes();
    resumeRemotePlaybackContext();
    const audio = remoteAudioByUser.get(targetUser);
    if (audio && audio.srcObject && !remoteAudioNodesByUser.has(targetUser)) {
        attachRemoteUserAudioGraph(targetUser, audio.srcObject);
    }
    syncAllRemoteAudioOutput();
    syncUserVolumeUIElements(targetUser);
}

function createUserVolumeControlEl(targetUser) {
    const pct = getUserVolumePct(targetUser);
    const wrap = document.createElement('div');
    wrap.className = 'user-vol-control';
    wrap.dataset.user = targetUser;
    wrap.addEventListener('click', (e) => e.stopPropagation());

    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'user-vol-mute-btn';
    muteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cur = getUserVolumePct(targetUser);
        if (cur > 0) {
            userLastNonZeroVolPcts.set(targetUser, cur);
            setUserVolumePct(targetUser, 0);
        } else {
            const restore = userLastNonZeroVolPcts.get(targetUser) || 100;
            setUserVolumePct(targetUser, restore);
        }
    });

    const sliderWrap = document.createElement('div');
    sliderWrap.className = 'user-vol-slider-wrap';

    const tick = document.createElement('span');
    tick.className = 'user-vol-tick-100';
    tick.setAttribute('aria-hidden', 'true');

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.min = '0';
    slider.max = '300';
    slider.step = '5';
    slider.value = String(pct);
    slider.className = 'user-vol-slider';
    slider.setAttribute('aria-label', `${targetUser} 音量倍率`);
    slider.addEventListener('input', (e) => {
        e.stopPropagation();
        setUserVolumePct(targetUser, e.target.value, { snap: true });
    });

    sliderWrap.appendChild(slider);
    sliderWrap.appendChild(tick);

    const badge = document.createElement('button');
    badge.type = 'button';
    badge.className = 'user-vol-badge';
    badge.title = '点击重置为 1.0x (100%)';
    badge.addEventListener('click', (e) => {
        e.stopPropagation();
        setUserVolumePct(targetUser, 100);
    });

    wrap.appendChild(muteBtn);
    wrap.appendChild(sliderWrap);
    wrap.appendChild(badge);

    const fillPct = (pct / 300) * 100;
    slider.style.setProperty('--uvol-pct', fillPct.toFixed(2) + '%');
    slider.classList.toggle('is-boosted', pct > 100);
    badge.textContent = formatVolumeMultiplierText(pct);
    badge.classList.toggle('is-boosted', pct > 100);
    badge.classList.toggle('is-muted', pct <= 0);
    muteBtn.classList.toggle('muted', pct <= 0);
    muteBtn.title = pct <= 0 ? `取消静音 ${targetUser}` : `静音 ${targetUser}`;
    muteBtn.innerHTML = pct <= 0
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>';
    return wrap;
}

// ====== v3.7.1: 左侧频道成员头像点击弹出单人音量浮层 ======
let userVolumePopoverEl = null;
let userVolumePopoverTarget = null;

function closeUserVolumePopover() {
    if (userVolumePopoverEl) {
        userVolumePopoverEl.classList.add('hidden');
        delete userVolumePopoverEl.dataset.user;
    }
    userVolumePopoverTarget = null;
    document.querySelectorAll('.channel-participant-item.vol-popover-open').forEach((el) => {
        el.classList.remove('vol-popover-open');
    });
}

function positionUserVolumePopover(anchorEl) {
    if (!userVolumePopoverEl || !anchorEl) return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 390;
    const vh = window.innerHeight || document.documentElement.clientHeight || 844;
    const rect = anchorEl.getBoundingClientRect();
    const popW = userVolumePopoverEl.offsetWidth || 268;
    const popH = userVolumePopoverEl.offsetHeight || 136;
    const margin = 12;

    let left;
    let top;
    const sidebarEl = anchorEl.closest('.sidebar-left');
    const sidebarRight = sidebarEl ? sidebarEl.getBoundingClientRect().right : rect.right;

    // 宽屏或抽屉右侧空间足够时，贴在侧边栏右侧弹出，不遮挡成员列表
    if (vw > 768 && sidebarRight + 10 + popW + margin <= vw) {
        left = sidebarRight + 10;
        top = Math.max(margin, Math.min(vh - popH - margin, rect.top - 12));
    } else {
        // 窄屏 / 手机 / iPhone Duo 竖屏：在头像正下方（或上方）弹出并水平钳位到视口内
        left = Math.max(margin, Math.min(vw - popW - margin, rect.left));
        if (rect.bottom + 8 + popH <= vh - margin) {
            top = rect.bottom + 8;
        } else {
            top = Math.max(margin, rect.top - popH - 8);
        }
    }
    userVolumePopoverEl.style.left = Math.round(left) + 'px';
    userVolumePopoverEl.style.top = Math.round(top) + 'px';
}

function openUserVolumePopover(targetUser, anchorEl) {
    if (!targetUser || targetUser === userName) return;
    if (
        userVolumePopoverTarget === targetUser &&
        userVolumePopoverEl &&
        !userVolumePopoverEl.classList.contains('hidden')
    ) {
        closeUserVolumePopover();
        return;
    }

    if (!userVolumePopoverEl) {
        userVolumePopoverEl = document.createElement('div');
        userVolumePopoverEl.id = 'userVolumePopover';
        userVolumePopoverEl.className = 'user-volume-popover hidden';
        userVolumePopoverEl.setAttribute('role', 'dialog');
        userVolumePopoverEl.setAttribute('aria-label', '单人音量控制');
        userVolumePopoverEl.addEventListener('click', (e) => e.stopPropagation());
        userVolumePopoverEl.addEventListener('pointerdown', (e) => e.stopPropagation());
        document.body.appendChild(userVolumePopoverEl);
    }

    userVolumePopoverTarget = targetUser;
    userVolumePopoverEl.dataset.user = targetUser;
    userVolumePopoverEl.innerHTML = '';

    // 头部：头像 + 用户名 + 关闭按钮
    const header = document.createElement('div');
    header.className = 'user-vol-pop-header';

    const av = document.createElement('div');
    av.className = 'user-vol-pop-avatar';
    av.textContent = targetUser.charAt(0).toUpperCase();

    const title = document.createElement('div');
    title.className = 'user-vol-pop-title';
    title.textContent = `${targetUser} 音量倍率`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'user-vol-pop-close';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeUserVolumePopover();
    });

    header.appendChild(av);
    header.appendChild(title);
    header.appendChild(closeBtn);
    userVolumePopoverEl.appendChild(header);

    // 滑块 + 静音按钮 + 重置徽标
    userVolumePopoverEl.appendChild(createUserVolumeControlEl(targetUser));

    // 快捷倍率预设（0.5x ~ 3.0x）
    const presetsRow = document.createElement('div');
    presetsRow.className = 'user-vol-pop-presets';
    const curPct = getUserVolumePct(targetUser);
    [50, 100, 150, 200, 300].forEach((p) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'user-vol-preset-btn' + (curPct === p ? ' active' : '');
        btn.dataset.pct = String(p);
        btn.textContent = (p / 100).toFixed(1) + 'x';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            setUserVolumePct(targetUser, p);
        });
        presetsRow.appendChild(btn);
    });
    userVolumePopoverEl.appendChild(presetsRow);

    // 高亮当前左侧成员行
    document.querySelectorAll('.channel-participant-item').forEach((row) => {
        row.classList.toggle('vol-popover-open', row.dataset.user === targetUser);
    });

    userVolumePopoverEl.classList.remove('hidden');
    positionUserVolumePopover(anchorEl);
}

// 点击浮层外部 / 按 ESC / 窗口尺寸变化时自动关闭单人音量浮层
document.addEventListener('pointerdown', (e) => {
    if (!userVolumePopoverTarget) return;
    if (
        e.target.closest('#userVolumePopover') ||
        e.target.closest('.channel-participant-avatar.vol-clickable') ||
        e.target.closest('.channel-participant-vol-pill') ||
        e.target.closest('.channel-participant-vol-btn') ||
        e.target.closest('.channel-participant-item.vol-clickable-row')
    ) {
        return;
    }
    closeUserVolumePopover();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && userVolumePopoverTarget) {
        closeUserVolumePopover();
    }
});
window.addEventListener('resize', () => {
    if (userVolumePopoverTarget) closeUserVolumePopover();
    if (audioDevicePopoverOpen) closeAudioDevicePopover();
    if (denoisePopoverOpen) closeDenoisePopover();
});

// ====== v3.9.0: 麦克风与扬声器设备选择（实时热切换 + 持久化 + 热插拔监听） ======
const AUDIO_DEVICES_STORAGE_KEY = 'mr_audio_devices_v1';
let selectedMicDeviceId = '';
let selectedSpeakerDeviceId = '';
let availableAudioInputs = [];
let availableAudioOutputs = [];
let audioDevicePopoverEl = null;
let audioDevicePopoverOpen = false;
let audioDevicePopoverTab = 'mic'; // 'mic' | 'speaker'
let audioDeviceAnchorEl = null;

function loadSavedAudioDevices() {
    try {
        const raw = JSON.parse(localStorage.getItem(AUDIO_DEVICES_STORAGE_KEY) || '{}');
        if (raw && typeof raw === 'object') {
            if (typeof raw.micId === 'string') selectedMicDeviceId = raw.micId;
            if (typeof raw.speakerId === 'string') selectedSpeakerDeviceId = raw.speakerId;
        }
    } catch (e) {}
}
loadSavedAudioDevices();

function persistAudioDevices() {
    try {
        localStorage.setItem(AUDIO_DEVICES_STORAGE_KEY, JSON.stringify({
            micId: selectedMicDeviceId || '',
            speakerId: selectedSpeakerDeviceId || ''
        }));
    } catch (e) {}
}

function supportsAudioOutputSelection() {
    const ctxSink = typeof AudioContext !== 'undefined' && typeof AudioContext.prototype.setSinkId === 'function';
    const elSink = typeof HTMLMediaElement !== 'undefined' && typeof HTMLMediaElement.prototype.setSinkId === 'function';
    return Boolean(ctxSink || elSink);
}

function buildMicAudioConstraints(deviceId = selectedMicDeviceId) {
    const mobile = isMobileDevice();
    // AI 深度降噪由本地 RNNoise WASM 承担时关闭浏览器原生 NS（避免双重 DSP 损伤人声清晰度）；
    // 仅在标准降噪模式或不支持 AudioWorklet 兜底时开启浏览器原生 NS
    const useBrowserNS = denoiseMode === 'standard' || (denoiseMode === 'ai' && !supportsRnnoiseWorklet());
    const audioConstraints = {
        echoCancellation: true,
        noiseSuppression: useBrowserNS,
        autoGainControl: true
    };
    if (!mobile) {
        audioConstraints.sampleRate = 48000;
        audioConstraints.sampleSize = 16;
        audioConstraints.channelCount = 1;
    }
    if (deviceId && typeof deviceId === 'string' && deviceId !== 'default') {
        audioConstraints.deviceId = { ideal: deviceId };
    }
    return audioConstraints;
}

function getDeviceDisplayName(kind, deviceId) {
    if (!deviceId) return '系统默认';
    const list = kind === 'mic' ? availableAudioInputs : availableAudioOutputs;
    const found = list.find((d) => d.deviceId === deviceId);
    if (found && found.label) return found.label;
    return kind === 'mic' ? '自定义麦克风' : '自定义扬声器';
}

function updateDeviceTriggerButtonsUI() {
    const micBtn = document.getElementById('micDeviceTriggerBtn');
    const spkBtn = document.getElementById('speakerDeviceTriggerBtn');
    if (micBtn) {
        const custom = Boolean(selectedMicDeviceId);
        micBtn.classList.toggle('has-custom', custom);
        micBtn.title = `当前麦克风：${getDeviceDisplayName('mic', selectedMicDeviceId)}（点击切换）`;
    }
    if (spkBtn) {
        const custom = Boolean(selectedSpeakerDeviceId);
        spkBtn.classList.toggle('has-custom', custom);
        spkBtn.title = `当前扬声器：${getDeviceDisplayName('speaker', selectedSpeakerDeviceId)}（点击切换）`;
    }
}

async function enumerateAudioDevices() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        availableAudioInputs = [];
        availableAudioOutputs = [];
        return { inputs: [], outputs: [] };
    }
    try {
        const all = await navigator.mediaDevices.enumerateDevices();
        const dedup = (arr) => {
            const seen = new Set();
            return arr.filter((d) => {
                if (!d || !d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') return false;
                if (seen.has(d.deviceId)) return false;
                seen.add(d.deviceId);
                return true;
            });
        };
        availableAudioInputs = dedup(all.filter((d) => d.kind === 'audioinput'));
        availableAudioOutputs = dedup(all.filter((d) => d.kind === 'audiooutput'));
        updateDeviceTriggerButtonsUI();
    } catch (e) {
        console.warn('[AudioDevice] 枚举设备失败:', e);
    }
    return { inputs: availableAudioInputs, outputs: availableAudioOutputs };
}

async function applySpeakerDeviceToTarget(target, deviceId) {
    if (!target || typeof target.setSinkId !== 'function') return false;
    try {
        await target.setSinkId(deviceId || '');
        return true;
    } catch (err) {
        if (err && (err.name === 'NotFoundError' || err.name === 'OverconstrainedError') && deviceId) {
            try { await target.setSinkId(''); } catch (_) {}
            return false;
        }
        console.warn('[AudioDevice] setSinkId 失败:', err && err.message ? err.message : err);
        return false;
    }
}

async function applySpeakerDevice(deviceId, opts = {}) {
    const nextId = (typeof deviceId === 'string' && deviceId !== 'default') ? deviceId : '';
    selectedSpeakerDeviceId = nextId;
    persistAudioDevices();
    updateDeviceTriggerButtonsUI();

    if (!supportsAudioOutputSelection()) {
        if (!opts.silent) {
            showChatToast('当前浏览器由系统控制输出设备，请在系统控制中心切换', 'warn', 3200);
        }
        return false;
    }

    const targets = [];
    if (remotePlaybackCtx && typeof remotePlaybackCtx.setSinkId === 'function') {
        targets.push(remotePlaybackCtx);
    }
    remoteAudioElements.forEach((a) => {
        if (a && typeof a.setSinkId === 'function') targets.push(a);
    });
    if (typeof remoteScreenVideo !== 'undefined' && remoteScreenVideo && typeof remoteScreenVideo.setSinkId === 'function') {
        targets.push(remoteScreenVideo);
    }

    let anyFailedNotFound = false;
    for (const t of targets) {
        try {
            await t.setSinkId(nextId);
        } catch (err) {
            if (err && (err.name === 'NotFoundError' || err.name === 'OverconstrainedError')) {
                anyFailedNotFound = true;
            }
            console.warn('[AudioDevice] 切换扬声器失败:', err && err.message ? err.message : err);
        }
    }

    if (anyFailedNotFound && nextId) {
        selectedSpeakerDeviceId = '';
        persistAudioDevices();
        updateDeviceTriggerButtonsUI();
        if (!opts.silent) showChatToast('目标扬声器不可用，已回退系统默认', 'warn', 2800);
        return false;
    }

    if (!opts.silent) {
        showChatToast(`扬声器已切换为：${getDeviceDisplayName('speaker', nextId)}`, 'ok', 2200);
    }
    return true;
}

async function switchMicDevice(deviceId, opts = {}) {
    const nextId = (typeof deviceId === 'string' && deviceId !== 'default') ? deviceId : '';
    const prevId = selectedMicDeviceId;
    selectedMicDeviceId = nextId;
    persistAudioDevices();
    updateDeviceTriggerButtonsUI();

    // 尚未开麦：保存偏好，下次开麦自动生效
    if (!audioTrack || !localStream) {
        if (!opts.silent) {
            showChatToast(`已选择麦克风：${getDeviceDisplayName('mic', nextId)}`, 'ok', 2200);
        }
        return true;
    }

    const mobile = isMobileDevice();
    try {
        const newStream = await navigator.mediaDevices.getUserMedia({
            audio: buildMicAudioConstraints(nextId),
            video: false
        });
        const newTrack = newStream.getAudioTracks()[0];
        if (!newTrack) throw new Error('未获取到麦克风音轨');
        newTrack.enabled = audioEnabled;

        const oldTrack = audioTrack;
        audioTrack = newTrack;

        if (mobile) {
            const oldSendTrack = localStream.getAudioTracks()[0];
            if (oldSendTrack) localStream.removeTrack(oldSendTrack);
            localStream.addTrack(newTrack);
            peerConnections.forEach((pc) => {
                const audioTransceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
                const audioSender = audioTransceiver ? audioTransceiver.sender : null;
                const fallbackSender = !audioSender ? pc.getSenders().find((s) => s.track?.kind === 'audio') || null : null;
                const nullTrackSender = (!audioSender && !fallbackSender) ? pc.getSenders().find((s) => s.track === null) || null : null;
                const finalSender = audioSender || fallbackSender || nullTrackSender;
                if (finalSender) {
                    finalSender.replaceTrack(newTrack).catch((e) => console.warn('[AudioDevice] replaceTrack 失败:', e));
                }
            });
        } else {
            // 桌面端（或已启用 Web Audio AI 降噪管线）：无缝替换输入源到管线首端（保留 RNNoise + 高通 + 增益，零断流）
            if ((micHighpassNode || micGainNode) && audioContext) {
                if (micSourceNode) {
                    try { micSourceNode.disconnect(); } catch (_) {}
                }
                micSourceNode = audioContext.createMediaStreamSource(newStream);
                micSourceNode.connect(micHighpassNode || micGainNode);
            } else {
                const oldSendTrack = localStream.getAudioTracks()[0];
                if (oldSendTrack) localStream.removeTrack(oldSendTrack);
                localStream.addTrack(newTrack);
                peerConnections.forEach((pc) => {
                    const sender = pc.getSenders().find((s) => s.track?.kind === 'audio');
                    if (sender) sender.replaceTrack(newTrack).catch(() => {});
                });
            }
        }

        if (oldTrack && oldTrack !== newTrack) {
            try { oldTrack.stop(); } catch (_) {}
        }
        if (audioEnabled) {
            startSpeakingDetection();
        }
        await enumerateAudioDevices();
        if (!opts.silent) {
            showChatToast(`麦克风已切换为：${getDeviceDisplayName('mic', nextId)}`, 'ok', 2200);
        }
        return true;
    } catch (err) {
        console.error('[AudioDevice] 切换麦克风失败:', err);
        selectedMicDeviceId = prevId;
        persistAudioDevices();
        updateDeviceTriggerButtonsUI();
        if (!opts.silent) {
            showAlert('切换麦克风失败：' + (err && (err.message || err.name) ? (err.message || err.name) : '设备不可用'));
        }
        return false;
    }
}

function closeAudioDevicePopover() {
    audioDevicePopoverOpen = false;
    audioDeviceAnchorEl = null;
    if (audioDevicePopoverEl) {
        audioDevicePopoverEl.classList.add('hidden');
    }
}

function positionAudioDevicePopover(anchorEl) {
    if (!audioDevicePopoverEl) return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 390;
    const vh = window.innerHeight || document.documentElement.clientHeight || 844;
    const popW = audioDevicePopoverEl.offsetWidth || 308;
    const popH = audioDevicePopoverEl.offsetHeight || 220;
    const margin = 12;

    const fallbackAnchor = document.querySelector('.main-controls') || document.body;
    const rect = (anchorEl || fallbackAnchor).getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const left = Math.max(margin, Math.min(vw - popW - margin, centerX - popW / 2));

    let top = rect.top - popH - 12;
    if (top < margin) {
        top = Math.min(vh - popH - margin, rect.bottom + 12);
    }
    top = Math.max(margin, top);

    audioDevicePopoverEl.style.left = Math.round(left) + 'px';
    audioDevicePopoverEl.style.top = Math.round(top) + 'px';
}

function renderAudioDevicePopoverContent() {
    if (!audioDevicePopoverEl) return;
    audioDevicePopoverEl.innerHTML = '';

    // 顶部：麦克风 / 扬声器切换 Tab + 刷新 + 关闭
    const topBar = document.createElement('div');
    topBar.className = 'audio-device-pop-top';

    const tabs = document.createElement('div');
    tabs.className = 'audio-device-tabs';
    [
        { key: 'mic', label: '麦克风' },
        { key: 'speaker', label: '扬声器' }
    ].forEach((t) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'audio-device-tab' + (audioDevicePopoverTab === t.key ? ' active' : '');
        btn.dataset.tab = t.key;
        btn.textContent = t.label;
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (audioDevicePopoverTab === t.key) return;
            audioDevicePopoverTab = t.key;
            await enumerateAudioDevices();
            renderAudioDevicePopoverContent();
            positionAudioDevicePopover(audioDeviceAnchorEl);
        });
        tabs.appendChild(btn);
    });

    const actions = document.createElement('div');
    actions.className = 'audio-device-top-actions';

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'audio-device-icon-btn';
    refreshBtn.title = '刷新设备列表';
    refreshBtn.setAttribute('aria-label', '刷新设备列表');
    refreshBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>';
    refreshBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await enumerateAudioDevices();
        renderAudioDevicePopoverContent();
        positionAudioDevicePopover(audioDeviceAnchorEl);
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'audio-device-icon-btn';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeAudioDevicePopover();
    });

    actions.appendChild(refreshBtn);
    actions.appendChild(closeBtn);
    topBar.appendChild(tabs);
    topBar.appendChild(actions);
    audioDevicePopoverEl.appendChild(topBar);

    const isMicTab = audioDevicePopoverTab === 'mic';
    const devices = isMicTab ? availableAudioInputs : availableAudioOutputs;
    const activeId = isMicTab ? selectedMicDeviceId : selectedSpeakerDeviceId;

    // 扬声器选择不支持时的清晰提示（如 iOS Safari / Firefox）
    if (!isMicTab && !supportsAudioOutputSelection()) {
        const note = document.createElement('div');
        note.className = 'audio-device-note';
        note.textContent = '当前浏览器（如 iOS Safari）由系统统一管理音频输出设备，请在系统「控制中心 / 隔空播放」中切换耳机或扬声器。';
        audioDevicePopoverEl.appendChild(note);
        return;
    }

    // 未授权麦克风前浏览器会隐藏设备名，提供一键授权解锁真实名称
    const hasHiddenLabels = devices.length > 0 && devices.every((d) => !d.label);
    if (hasHiddenLabels && navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function') {
        const permBar = document.createElement('div');
        permBar.className = 'audio-device-perm-bar';
        const txt = document.createElement('span');
        txt.textContent = '授权麦克风后可显示完整设备名称';
        const grantBtn = document.createElement('button');
        grantBtn.type = 'button';
        grantBtn.className = 'audio-device-perm-btn';
        grantBtn.textContent = '授权显示';
        grantBtn.addEventListener('click', async (e) => {
            e.stopPropagation();
            try {
                const tmp = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
                tmp.getTracks().forEach((t) => t.stop());
                await enumerateAudioDevices();
                renderAudioDevicePopoverContent();
                positionAudioDevicePopover(audioDeviceAnchorEl);
            } catch (err) {
                showAlert('未能获取麦克风权限，无法读取设备名称');
            }
        });
        permBar.appendChild(txt);
        permBar.appendChild(grantBtn);
        audioDevicePopoverEl.appendChild(permBar);
    }

    const listEl = document.createElement('div');
    listEl.className = 'audio-device-list';

    const items = [
        { deviceId: '', label: '系统默认' },
        ...devices.map((d, idx) => ({
            deviceId: d.deviceId,
            label: d.label || `${isMicTab ? '麦克风' : '扬声器'} ${idx + 1}`
        }))
    ];

    items.forEach((dev) => {
        const isActive = (activeId || '') === dev.deviceId;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'audio-device-item' + (isActive ? ' active' : '');
        btn.dataset.deviceId = dev.deviceId;
        btn.dataset.kind = isMicTab ? 'mic' : 'speaker';

        const nameSpan = document.createElement('span');
        nameSpan.className = 'audio-device-item-name';
        nameSpan.textContent = dev.label;
        btn.appendChild(nameSpan);

        if (isActive) {
            const check = document.createElement('span');
            check.className = 'audio-device-check';
            check.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="15" height="15" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
            btn.appendChild(check);
        }

        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            if (isMicTab) {
                await switchMicDevice(dev.deviceId);
            } else {
                await applySpeakerDevice(dev.deviceId);
            }
            renderAudioDevicePopoverContent();
        });
        listEl.appendChild(btn);
    });

    audioDevicePopoverEl.appendChild(listEl);
}

async function openAudioDevicePopover(tab = 'mic', anchorEl = null) {
    if (audioDevicePopoverOpen && audioDevicePopoverTab === tab) {
        closeAudioDevicePopover();
        return;
    }
    closeUserVolumePopover();
    closeDenoisePopover();
    if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
    document.querySelectorAll('.control-btn-wrapper.active').forEach((w) => w.classList.remove('active'));

    if (!audioDevicePopoverEl) {
        audioDevicePopoverEl = document.createElement('div');
        audioDevicePopoverEl.id = 'audioDevicePopover';
        audioDevicePopoverEl.className = 'audio-device-popover hidden';
        audioDevicePopoverEl.setAttribute('role', 'dialog');
        audioDevicePopoverEl.setAttribute('aria-label', '音频设备选择');
        audioDevicePopoverEl.addEventListener('click', (e) => e.stopPropagation());
        audioDevicePopoverEl.addEventListener('pointerdown', (e) => e.stopPropagation());
        document.body.appendChild(audioDevicePopoverEl);
    }

    audioDevicePopoverTab = tab === 'speaker' ? 'speaker' : 'mic';
    audioDeviceAnchorEl = anchorEl || document.getElementById(tab === 'speaker' ? 'speakerControlWrapper' : 'micControlWrapper') || document.querySelector('.main-controls');
    audioDevicePopoverOpen = true;

    await enumerateAudioDevices();
    renderAudioDevicePopoverContent();
    audioDevicePopoverEl.classList.remove('hidden');
    positionAudioDevicePopover(audioDeviceAnchorEl);
}

// 绑定麦克风 / 扬声器音量浮层底部的「设备」切换按钮
(function bindAudioDeviceTriggers() {
    const micTrigger = document.getElementById('micDeviceTriggerBtn');
    const spkTrigger = document.getElementById('speakerDeviceTriggerBtn');
    if (micTrigger) {
        micTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            openAudioDevicePopover('mic', document.getElementById('micControlWrapper'));
        });
    }
    if (spkTrigger) {
        spkTrigger.addEventListener('click', (e) => {
            e.stopPropagation();
            openAudioDevicePopover('speaker', document.getElementById('speakerControlWrapper'));
        });
    }
    document.addEventListener('pointerdown', (e) => {
        if (!audioDevicePopoverOpen) return;
        if (
            e.target.closest('#audioDevicePopover') ||
            e.target.closest('#micDeviceTriggerBtn') ||
            e.target.closest('#speakerDeviceTriggerBtn')
        ) {
            return;
        }
        closeAudioDevicePopover();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && audioDevicePopoverOpen) {
            closeAudioDevicePopover();
        }
    });
    // 热插拔监听：设备接入或断开时自动刷新列表，当前选中设备拔出则自动回退系统默认
    if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
        navigator.mediaDevices.addEventListener('devicechange', async () => {
            const { inputs, outputs } = await enumerateAudioDevices();
            if (selectedMicDeviceId && !inputs.some((d) => d.deviceId === selectedMicDeviceId)) {
                await switchMicDevice('', { silent: true });
                showChatToast('原麦克风已断开，已自动切换回系统默认', 'warn', 2800);
            }
            if (selectedSpeakerDeviceId && !outputs.some((d) => d.deviceId === selectedSpeakerDeviceId)) {
                await applySpeakerDevice('', { silent: true });
                showChatToast('原扬声器已断开，已自动切换回系统默认', 'warn', 2800);
            }
            if (audioDevicePopoverOpen) {
                renderAudioDevicePopoverContent();
                positionAudioDevicePopover(audioDeviceAnchorEl);
            }
        });
    }
    updateDeviceTriggerButtonsUI();
})();

// 任意用户交互自动唤醒远端 Web Audio 播放上下文（兼容 iOS Safari / Chrome 自动播放策略）
['pointerdown', 'touchend', 'click', 'keydown'].forEach((evName) => {
    document.addEventListener(evName, () => {
        if (remotePlaybackCtx && remotePlaybackCtx.state === 'suspended') {
            resumeRemotePlaybackContext();
        }
    }, { passive: true });
});

// ====== M39: 语音检测（speaking-status）======
let speakingAnalyser = null;      // AnalyserNode 检测麦克风音量
let speakingDetectTimer = null;   // 轮询定时器
let speakingPrevState = false;    // 上次本地说话状态（防抖/去重 emit）
const speakingUsers = new Set();  // 当前正在说话的用户名（含自己）
let speakingHoldCount = 0;        // 说话状态保持计数（防抖）
const SPEAKING_RMS_THRESHOLD = 0.018;   // 音量阈值（RMS 归一化）
const SPEAKING_HOLD_FRAMES = 3;         // 连续 N 帧超阈值才判定说话（防误触发）
const SPEAKING_RELEASE_FRAMES = 8;      // 连续 N 帧低于阈值才判定停止（防闪烁）
let speakingBelowCount = 0;             // 低于阈值连续计数

// ====== C4: 常量定义 ======
const DEBOUNCE_SAVE_MS = 1000;
const MAX_TEXT_MESSAGE_LENGTH = 5000;
const MAX_DATA_MESSAGE_LENGTH = 100000;
const MAX_DOM_MESSAGES = 200;
const CHAT_HISTORY_MAX = 500;
const CHAT_IMAGE_MAX_SIDE = 1280;
const CHAT_IMAGE_MIN_QUALITY = 0.45;
const TTS_MAX_CHARS = 180;
const TTS_PENDING_MAX = 5;

// ====== C1: TODO — 全局变量封装到 AppState ======
// 当前主要状态变量为全局作用域（~行3-50），后续可封装到 window.appState，
// 使用 getter/setter 保持向后兼容。风险较高，暂不实施。
// 涉及变量：localStream, audioTrack, screenStream, userName, currentChannel,
// audioEnabled, denoiseEnabled, screenSharing, videoEnabled, currentScreenSharer,
// participants, peerConnections, pendingCandidates, screenStreams, viewingScreenOf 等

// ====== localStorage 持久化 ======
function loadSavedState() {
    try {
        const saved = JSON.parse(localStorage.getItem('mr_state') || '{}');
        if (saved.username) {
            const input = document.getElementById('userName');
            if (input) input.value = saved.username;
        }
        if (typeof saved.audioEnabled === 'boolean') audioEnabled = saved.audioEnabled;
        if (typeof saved.videoEnabled === 'boolean') videoEnabled = saved.videoEnabled;
        if (typeof saved.ttsEnabled === 'boolean') ttsEnabled = saved.ttsEnabled;
    } catch (e) {}
}

function saveState(key, value) {
    try {
        const saved = JSON.parse(localStorage.getItem('mr_state') || '{}');
        saved[key] = value;
        localStorage.setItem('mr_state', JSON.stringify(saved));
    } catch (e) {}
}

loadSavedState();
// v3.8.0: 统一使用中性灰毛玻璃非阻塞 Toast 替代所有原生 window.alert()
function showAlert(msg, title) {
    const text = title ? `${title}：${msg}` : String(msg || '');
    showChatToast(text, 'warn', 3200);
}

// v3.8.0: 统一毛玻璃确认弹窗（替代原生 window.confirm()）
let confirmDialogResolver = null;
function closeConfirmDialog(result) {
    const modal = document.getElementById('confirmModal');
    if (modal) modal.classList.add('hidden');
    if (confirmDialogResolver) {
        const resolve = confirmDialogResolver;
        confirmDialogResolver = null;
        resolve(Boolean(result));
    }
}
function showConfirmDialog({ title = '确认操作', message = '', confirmText = '确定', cancelText = '取消', danger = false } = {}) {
    const modal = document.getElementById('confirmModal');
    if (!modal) return Promise.resolve(false);
    if (confirmDialogResolver) closeConfirmDialog(false);
    const titleEl = document.getElementById('confirmModalTitle');
    const msgEl = document.getElementById('confirmModalMessage');
    const okBtn = document.getElementById('confirmModalOkBtn');
    const cancelBtn = document.getElementById('confirmModalCancelBtn');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (okBtn) {
        okBtn.textContent = confirmText;
        okBtn.className = danger ? 'btn-danger' : 'btn-primary';
    }
    if (cancelBtn) cancelBtn.textContent = cancelText;
    modal.classList.remove('hidden');
    return new Promise((resolve) => {
        confirmDialogResolver = resolve;
    });
}
(function bindConfirmModalEvents() {
    const modal = document.getElementById('confirmModal');
    const okBtn = document.getElementById('confirmModalOkBtn');
    const cancelBtn = document.getElementById('confirmModalCancelBtn');
    const closeBtn = document.getElementById('closeConfirmModal');
    if (okBtn) okBtn.addEventListener('click', () => closeConfirmDialog(true));
    if (cancelBtn) cancelBtn.addEventListener('click', () => closeConfirmDialog(false));
    if (closeBtn) closeBtn.addEventListener('click', () => closeConfirmDialog(false));
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === modal) closeConfirmDialog(false);
        });
    }
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && confirmDialogResolver) closeConfirmDialog(false);
    });
})();

// M71: 被@通知提醒（v2.66）— 检测消息是否提到我（精确匹配 @用户名 + 边界）
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function isMentioningMe(text) {
    if (!text || typeof text !== 'string' || !userName) return false;
    try {
        return new RegExp('@' + escapeRegExp(userName) + '(?=[\\s,.;:!?，。；：！？]|$)', 'i').test(text);
    } catch (e) { return false; }
}
// v3.1.0: 统一毛玻璃非阻塞轻提示 Toast（替代聊天场景中的原生 alert/confirm）
function showChatToast(text, kind = 'info', duration = 2600) {
    let toast = document.getElementById('__chatToast');
    if (!toast) {
        toast = document.createElement('div');
        toast.id = '__chatToast';
        toast.className = 'chat-toast';
        document.body.appendChild(toast);
    }
    toast.className = 'chat-toast' + (kind === 'mention' ? ' toast-mention' : kind === 'error' ? ' toast-error' : kind === 'ok' ? ' toast-ok' : kind === 'warn' ? ' toast-warn' : '');
    toast.textContent = text;
    requestAnimationFrame(() => toast.classList.add('visible'));
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => {
        toast.classList.remove('visible');
    }, duration);
}
// M71: 被@提醒专用 Toast（复用统一毛玻璃样式）
function showMentionToast(text) {
    showChatToast(text, 'mention', 3800);
}
// M71: 浏览器通知 + 标签页标题提醒（未聚焦时）
function notifyMentioned(sender, text) {
    try {
        if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('🔔 ' + sender + ' 提到了你', {
                body: text.length > 60 ? text.slice(0, 60) + '…' : text,
                tag: 'mr-mention'
            });
        }
    } catch (e) {}
    if (document.hidden) {
        const orig = window.__mrOrigTitle || (window.__mrOrigTitle = document.title);
        document.title = '🔔 ' + sender + ' 提到了你';
        clearTimeout(window.__titleTimer);
        window.__titleTimer = setTimeout(() => { document.title = orig; }, 5000);
    }
}
// M71: 在用户手势中请求通知权限（工具栏 @ 按钮点击时）
function requestMentionPermission() {
    try {
        if ('Notification' in window && Notification.permission === 'default') {
            Notification.requestPermission();
        }
    } catch (e) {}
}
// v3.1.0: 分层未读角标（普通未读计数 + 被@优先红标）
let unreadChatCount = 0;
let unreadMentionCount = 0;
function isChatCurrentlyVisible() {
    if (document.hidden) return false;
    if (room && room.classList.contains('chat-only')) return true;
    const drawerOrMobile = typeof isDrawerOrMobile === 'function' ? isDrawerOrMobile() : window.innerWidth <= 1024;
    if (!drawerOrMobile) return true;
    return !!(chatPanel && chatPanel.classList.contains('mobile-expanded'));
}
function updateUnreadChatBadge() {
    if (!mentionBadgeEl) return;
    const total = unreadChatCount;
    if (total <= 0 && unreadMentionCount <= 0) {
        mentionBadgeEl.dataset.count = '0';
        mentionBadgeEl.textContent = '';
        mentionBadgeEl.classList.remove('has-mention');
        mentionBadgeEl.classList.add('hidden');
        return;
    }
    const displayCount = Math.max(total, unreadMentionCount);
    mentionBadgeEl.dataset.count = String(displayCount);
    mentionBadgeEl.textContent = unreadMentionCount > 0
        ? (displayCount > 99 ? '@99+' : '@' + displayCount)
        : (displayCount > 99 ? '99+' : String(displayCount));
    mentionBadgeEl.classList.toggle('has-mention', unreadMentionCount > 0);
    mentionBadgeEl.classList.remove('hidden');
}
function bumpUnreadBadge(isMention = false) {
    unreadChatCount += 1;
    if (isMention) unreadMentionCount += 1;
    updateUnreadChatBadge();
}
function bumpMentionBadge() {
    bumpUnreadBadge(true);
}
function clearMentionBadge() {
    unreadChatCount = 0;
    unreadMentionCount = 0;
    updateUnreadChatBadge();
}

let currentScreenSharer = null;
let participants = new Map();
let globalOnlineUsers = new Map(); // 全局在线用户 (name → { ip })
const peerConnections = new Map();
const pendingCandidates = new Map(); // BUGFIX: H3 ICE候选队列
const screenStreams = new Map(); // 存储每个用户的屏幕共享流
let viewingScreenOf = null; // 当前正在观看谁的屏幕
let selfScreenPreviewEnabled = false; // 默认不渲染自己的屏幕共享，降低本机资源占用
const channelList = [];

// 从服务端获取 ICE 配置
// BUGFIX: R1 初始化默认 ICE 服务器，防止 fetch 未完成时 PeerConnection 无 STUN/TURN
// W2: TURN 服务器占位 — 如需 NAT 穿透支持，部署 coturn 后在 config.json 的 iceServers 中添加：
//   { urls: 'turn:你的域名:3478', username: '用户名', credential: '密码' }
// BUGFIX: A1 移除 iceCandidatePoolSize，避免预收集候选时排除 TURN 中继候选
let configuration = {
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceTransportPolicy: 'all',
    sdpSemantics: 'unified-plan',
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' }
    ]
};

fetch('/api/config')
    .then(res => res.json())
    .then(cfg => {
        configuration.iceServers = cfg.iceServers;
        console.log('ICE 配置已加载:', cfg.iceServers.length, '个服务器');
    })
    .catch(err => {
        console.warn('加载 ICE 配置失败，使用默认 STUN:', err);
        configuration.iceServers = [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' }
        ];
    });

const lobby = document.getElementById('lobby');
const room = document.getElementById('room');
const userNameInput = document.getElementById('userName');
const loginBtn = document.getElementById('loginBtn');
const logoutBtn = document.getElementById('logoutBtn');
const localAvatar = document.getElementById('localAvatar');
const localUserDisplay = document.getElementById('localUserDisplay');
const userMailLink = document.getElementById('userMailLink');
const userMailText = document.getElementById('userMailText');
let currentUserMailState = null;

function emitSocketLogin(name) {
    if (!name) return;
    // 自动化无头测试默认跳过真实 Mailcow 建号，避免污染邮箱库；真机/桌面浏览器或显式开启时完整触发
    const skipMailProvision = Boolean((window.__MR_SKIP_MAIL_PROVISION__ || navigator.webdriver) && !window.__MR_FORCE_MAIL_PROVISION__);
    if (skipMailProvision) {
        socket.emit('login', name, { skipMailProvision: true });
    } else {
        socket.emit('login', name);
    }
}

function updateUserMailUI(state) {
    currentUserMailState = state || null;
    if (!userMailLink || !userMailText) return;
    if (!state || state.status === 'skipped' || !state.email) {
        userMailLink.classList.add('hidden');
        userMailLink.classList.remove('is-provisioning', 'is-error');
        userMailLink.setAttribute('href', '#');
        userMailText.textContent = '';
        return;
    }
    userMailLink.classList.remove('hidden', 'is-provisioning', 'is-error');
    if (state.status === 'provisioning') {
        userMailLink.classList.add('is-provisioning');
        userMailLink.setAttribute('href', state.webUrl || '#');
        userMailLink.title = `正在开通 ${state.email}…`;
        userMailText.textContent = `${state.email} · 开通中`;
    } else if (state.status === 'ready') {
        userMailLink.setAttribute('href', state.webUrl || '#');
        userMailLink.title = `点击免密打开邮箱 ${state.email}`;
        userMailText.textContent = state.email;
    } else if (state.status === 'error') {
        userMailLink.classList.add('is-error');
        userMailLink.setAttribute('href', state.webUrl || '#');
        userMailLink.title = `邮箱开通失败（${state.error || '请重试'}），点击重试`;
        userMailText.textContent = '邮箱开通失败 · 点击重试';
    }
}

if (userMailLink) {
    userMailLink.addEventListener('click', (e) => {
        if (currentUserMailState && currentUserMailState.status === 'error') {
            e.preventDefault();
            socket.emit('mail-retry');
        }
    });
}
const toggleAudioBtn = document.getElementById('toggleAudioBtn');
const toggleVideoBtn = document.getElementById('toggleVideoBtn');
const toggleScreenShareBtn = document.getElementById('toggleScreenShareBtn');
const toggleDenoiseBtn = document.getElementById('toggleDenoiseBtn');
const toggleTtsBtn = document.getElementById('toggleTtsBtn');
const toggleCustomAudioBtn = document.getElementById('toggleCustomAudioBtn');
const customAudioPlayer = document.getElementById('customAudioPlayer');
const customAudioFileInput = document.getElementById('customAudioFileInput');
const customAudioName = document.getElementById('customAudioName');
const customAudioTime = document.getElementById('customAudioTime');
const customAudioPlayBtn = document.getElementById('customAudioPlayBtn');
const customAudioStopBtn = document.getElementById('customAudioStopBtn');
const customAudioVolume = document.getElementById('customAudioVolume');
const customAudioCloseBtn = document.getElementById('customAudioCloseBtn');
const toggleChatExpandBtn = document.getElementById('toggleChatExpandBtn');
const placeholderCreateBtn = document.getElementById('placeholderCreateBtn');
const placeholderSelectBtn = document.getElementById('placeholderSelectBtn');
const addChannelBtn = document.getElementById('addChannelBtn');
const channelListEl = document.getElementById('channelList');
const currentChannelName = document.getElementById('currentChannelName');
const renameBtn = document.getElementById('renameBtn');
// M42: 邀请链接（v2.37）
const inviteBtn = document.getElementById('inviteBtn');
const inviteModal = document.getElementById('inviteModal');
const closeInviteModalBtn = document.getElementById('closeInviteModal');
const cancelInviteBtn = document.getElementById('cancelInviteBtn');
const generateInviteBtn = document.getElementById('generateInviteBtn');
const inviteLinkInput = document.getElementById('inviteLinkInput');
const inviteCopyBtn = document.getElementById('inviteCopyBtn');
const inviteChannelName = document.getElementById('inviteChannelName');
const inviteMaxUses = document.getElementById('inviteMaxUses');
const inviteExpiresIn = document.getElementById('inviteExpiresIn');
let pendingInviteToken = null; // 当前频道最新生成的邀请 token
const channelPlaceholder = document.getElementById('channelPlaceholder');
const participantsContainer = document.getElementById('participantsContainer');
const screenShareContainer = document.getElementById('screenShareContainer');
const remoteScreenVideo = document.getElementById('remoteScreenVideo');
const screenSharingUser = document.getElementById('screenSharingUser');
const screenQualityStatsEl = document.getElementById('screenQualityStats');
const screenQualityBtn = document.getElementById('screenQualityBtn');
const screenFullscreenBtn = document.getElementById('screenFullscreenBtn');
const screenPipBtn = document.getElementById('screenPipBtn');
const screenPipPlaceholder = document.getElementById('screenPipPlaceholder');
const screenPipRestoreBtn = document.getElementById('screenPipRestoreBtn');
const screenOrientationBtn = document.getElementById('screenOrientationBtn');
const screenRotateBtn = document.getElementById('screenRotateBtn');
const screenStopViewBtn = document.getElementById('screenStopViewBtn');
const screenResumeBar = document.getElementById('screenResumeBar');
const screenResumeBarList = document.getElementById('screenResumeBarList');
const toggleOrientationBtn = document.getElementById('toggleOrientationBtn');
const sidebar = document.getElementById('sidebar');
const sidebarToggle = document.getElementById('sidebarToggle');

let sidebarOpen = false; // 必须在 initSidebar() 之前声明（let TDZ）

// BUGFIX: L4 初始化侧边栏状态
initSidebar();

const createModal = document.getElementById('createModal');
const closeCreateModal = document.getElementById('closeCreateModal');
const cancelCreateBtn = document.getElementById('cancelCreateBtn');
const confirmCreateBtn = document.getElementById('confirmCreateBtn');
const newChannelNameInput = document.getElementById('newChannelName');

const renameModal = document.getElementById('renameModal');
const closeRenameModal = document.getElementById('closeRenameModal');
const cancelRenameBtn = document.getElementById('cancelRenameBtn');
const confirmRenameBtn = document.getElementById('confirmRenameBtn');
const renameChannelInput = document.getElementById('renameChannelInput');

const chatPanel = document.getElementById('chatPanel');
const chatMessages = document.getElementById('chatMessages');
const chatInput = document.getElementById('chatInput');
const chatSendBtn = document.getElementById('chatSendBtn');
const wxComposerBar = document.getElementById('wxComposerBar');
const wxBottomDock = document.getElementById('wxBottomDock');
const wxMoreBtn = document.getElementById('wxMoreBtn');
// M43: 输入框工具栏（v2.38）— 仿飞书输入框
const chatToolbar = document.getElementById('chatToolbar');
const toolbarFormatBtn = document.getElementById('toolbarFormatBtn');
const toolbarEmojiBtn = document.getElementById('toolbarEmojiBtn');
const toolbarAtBtn = document.getElementById('toolbarAtBtn');
// M71: 被@未读角标（v2.66）— 挂在移动端聊天按钮上
const mentionBadgeEl = document.getElementById('mentionBadge');
const toolbarClearBtn = document.getElementById('toolbarClearBtn');
const toolbarScheduleBtn = document.getElementById('toolbarScheduleBtn');
const toolbarExpandBtn = document.getElementById('toolbarExpandBtn');
const chatEmojiPanel = document.getElementById('chatEmojiPanel');
const chatAtPanel = document.getElementById('chatAtPanel');
const chatSchedulePanel = document.getElementById('chatSchedulePanel');
const scheduleCustomMin = document.getElementById('scheduleCustomMin');
const scheduleCustomBtn = document.getElementById('scheduleCustomBtn');
// M43: 文字格式面板（动态创建）
let formatPanelEl = null;
// M43 + v3.4.0: 微信式高频表情集（含常用表情、情绪、手势、开黑/办公符号）
const CHAT_EMOJIS = [
    '😀','😄','😁','😆','😂','🤣','😊','😇',
    '🙂','😉','😍','🥰','😘','😋','😛','😜',
    '🤪','😎','🤩','🥳','😏','😒','🙄','🤔',
    '🤭','🤫','🤥','😶','😐','😑','😬','😮‍💨',
    '😅','😓','😥','😢','😭','😱','😖','😣',
    '😤','😡','🤬','🤯','😳','🥵','🥶','😴',
    '🤤','🤮','🤧','🤒','🤕','🤠','🤡','👻',
    '👍','👎','👌','✌️','🤞','🤟','👏','🙌',
    '🙏','🤝','💪','👋','🔥','🎉','❤️','💯',
    '✨','🎵','☕','🍺','🚀','✅','❌','💤'
];
const RECENT_EMOJIS_KEY = 'mr_recent_emojis_v1';
const WX_KB_HEIGHT_KEY = 'mr_wx_kb_height_v2';
let chatInputMode = 'idle'; // 'idle' | 'keyboard' | 'emoji' | 'more' | 'panel'
let savedChatSelection = { start: 0, end: 0 };
function getWxKbWidthBucket() {
    const w = Math.round(window.innerWidth || 390);
    return w >= 540 ? 'duo_inner' : (w >= 430 ? 'duo_outer_lg' : 'phone');
}
function loadPersistedKeyboardHeight() {
    const fallback = (window.innerWidth || 390) >= 540 ? 316 : 292;
    try {
        const map = JSON.parse(localStorage.getItem(WX_KB_HEIGHT_KEY) || '{}');
        const v = Number(map && map[getWxKbWidthBucket()]);
        if (Number.isFinite(v) && v >= 220 && v <= 460) return Math.round(v);
    } catch (e) {}
    return fallback;
}
function persistKeyboardHeight(h) {
    try {
        const map = JSON.parse(localStorage.getItem(WX_KB_HEIGHT_KEY) || '{}');
        map[getWxKbWidthBucket()] = Math.round(h);
        localStorage.setItem(WX_KB_HEIGHT_KEY, JSON.stringify(map));
    } catch (e) {}
}
let lastWxKbBucket = getWxKbWidthBucket();
let lastKnownKeyboardHeight = loadPersistedKeyboardHeight();
let stableFullViewportHeight = Math.round((window.visualViewport && window.visualViewport.height) || window.innerHeight || 867);
let wxNearBottomAnchor = true;
let wxTransitionUntil = 0;
let wxTransitionTimer = null;
let wxBehindKbTimer = null;
let lastManualShrinkAt = 0;
const chatFileBtn = document.getElementById('chatFileBtn');
const chatPreviewArea = document.getElementById('chatPreviewArea');
const chatCollapseBtn = document.getElementById('chatCollapseBtn');
const chatFullscreenToggleBtn = document.getElementById('chatFullscreenToggleBtn');
// M44: 移动端全屏聊天页成员面板（v2.39）— 仿飞书
const mobileMembersBtn = document.getElementById('mobileMembersBtn');
const mobileMembersBadge = document.getElementById('mobileMembersBadge');
const mobileMembersOverlay = document.getElementById('mobileMembersOverlay');
const mobileMembersSheet = document.getElementById('mobileMembersSheet');
const mobileMembersCloseBtn = document.getElementById('mobileMembersCloseBtn');
const mobileMembersList = document.getElementById('mobileMembersList');

const onlineUsersSection = document.getElementById('onlineUsersSection');
const onlineUsersList = document.getElementById('onlineUsersList');
const onlineUsersCount = document.getElementById('onlineUsersCount');
const sidebarOverlay = document.getElementById('sidebarOverlay');
const mobileAvatar = document.getElementById('mobileAvatar');
const mobileUserName = document.getElementById('mobileUserName');
const mobileLogoutBtn = document.getElementById('mobileLogoutBtn');
const micVolumeSlider = document.getElementById('micVolume');
const speakerVolumeSlider = document.getElementById('speakerVolume');
const channelContextMenu = document.getElementById('channelContextMenu');
const ctxRename = document.getElementById('ctxRename');
const ctxJoin = document.getElementById('ctxJoin');
const ctxDelete = document.getElementById('ctxDelete');
const ctxCancelDelete = document.getElementById('ctxCancelDelete'); // M40

let micVolume = 1;
let speakerVolume = 1;
let imageIdCounter = 0; // BUGFIX: L7 自增计数器防碰撞
let pendingImages = [];
let chatMessagesList = [];
let contextMenuChannel = null;
let pendingJoinChannel = null; // BUGFIX: C2 存储待加入频道名
let createToken = null; // BUGFIX: B6 创建频道令牌，用于确认是自己创建的频道
let renameTargetChannel = null; // BUGFIX: C5 重命名目标频道（null=当前频道，对象=其他频道）
// BUGFIX: C5 密码模态框相关
const joinPasswordModal = document.getElementById('joinPasswordModal');
const joinPasswordInput = document.getElementById('joinPasswordInput');
const joinPasswordTitle = document.getElementById('joinPasswordTitle');
const closeJoinPasswordModal = document.getElementById('closeJoinPasswordModal');
const cancelJoinPasswordBtn = document.getElementById('cancelJoinPasswordBtn');
const confirmJoinPasswordBtn = document.getElementById('confirmJoinPasswordBtn');
let joinPasswordResolver = null; // Promise resolver for password modal

// BUGFIX: B5 页面关闭时释放 AudioContext
window.addEventListener('beforeunload', () => {
    if (audioContext && audioContext.state !== 'closed') {
        audioContext.close();
    }
});

// BUGFIX: M9 + v3.11.0 移动端 PWA 前后台切换保活与自动恢复
document.addEventListener('visibilitychange', async () => {
    if (!currentChannel) return; // 未在频道中，无需处理

    // 切入后台：立即触发移动端原声保活接管，防止 iOS 冻结 Web Audio 导致语音中断
    if (document.visibilityState === 'hidden') {
        console.log('[BG] 页面切入后台，启用原生音频保活接管');
        syncAllRemoteAudioOutput();
        if (bgKeepAliveActive && bgKeepAliveAudioEl && bgKeepAliveAudioEl.paused) {
            bgKeepAliveAudioEl.play().catch(() => {});
        }
        if (isMobileOrTouchDevice() && audioEnabled && audioTrack && audioTrack.readyState === 'live' && rnnoiseWorkletNode && !bgMicBypassedToNative) {
            // 移动端/Duo 进入后台时主动切原生 WebRTC 麦克风轨（由 iOS AVAudioSession 原生保活，锁屏不中断）
            bgMicBypassedToNative = true;
            replaceAudioTrackAcrossPeers(audioTrack);
        }
        return;
    }

    if (document.visibilityState !== 'visible') return;
    console.log('[M9] 页面恢复可见，恢复音频、共享画面与连接状态');

    // 1. 恢复本地 AudioContext 与远端播放 AudioContext
    if (audioContext && audioContext.state !== 'running') {
        try {
            await audioContext.resume();
            console.log('[M9] 本地 AudioContext 已恢复');
        } catch (e) {
            console.warn('[M9] 本地 AudioContext 恢复失败:', e.message || e);
        }
    }
    if (remotePlaybackCtx && remotePlaybackCtx.state !== 'running') {
        try {
            await remotePlaybackCtx.resume();
            console.log('[M9] 远端播放 AudioContext 已恢复');
        } catch (e) {}
    }

    // 1.5 若切后台时麦克风临时降级为原生轨，回到前台自动切回 RNNoise AI 降噪轨
    if (bgMicBypassedToNative && audioContext && audioContext.state === 'running' && audioMixDest) {
        const processedTrack = audioMixDest.stream.getAudioTracks()[0];
        if (processedTrack && processedTrack.readyState === 'live') {
            bgMicBypassedToNative = false;
            replaceAudioTrackAcrossPeers(processedTrack);
        }
    }

    // 1.6 同步恢复远端混音总线、共享屏幕视频续播与屏幕常亮锁
    syncAllRemoteAudioOutput();
    if (typeof remoteScreenVideo !== 'undefined' && remoteScreenVideo && remoteScreenVideo.srcObject && remoteScreenVideo.paused) {
        remoteScreenVideo.play().catch(() => {});
    }
    requestScreenWakeLock();

    // 2. 检查本地音轨状态
    if (audioEnabled && audioTrack) {
        if (audioTrack.readyState === 'ended') {
            console.warn('[M9] 本地麦克风音轨已结束，尝试重新获取');
            try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: buildMicAudioConstraints(), video: false });
                const newTrack = stream.getAudioTracks()[0];
                // 替换所有 PeerConnection 中的音轨
                peerConnections.forEach((pc) => {
                    const sender = pc.getSenders().find(s => s.track && s.track.kind === 'audio');
                    if (sender) {
                        sender.replaceTrack(newTrack).catch(e =>
                            console.warn('[M9] replaceTrack 失败:', e.message || e));
                    }
                });
                audioTrack = newTrack;
                if (localStream) {
                    const oldTracks = localStream.getAudioTracks();
                    oldTracks.forEach(t => localStream.removeTrack(t));
                    localStream.addTrack(newTrack);
                }
                console.log('[M9] 麦克风音轨已重新获取');
            } catch (e) {
                console.error('[M9] 重新获取麦克风失败:', e.message || e);
            }
        }
    }

    // 3. 检查 PeerConnection 状态，尝试 ICE 重启
    peerConnections.forEach((pc, peerId) => {
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            console.log(`[M9] ${peerId} 连接状态: ${pc.connectionState}，尝试 ICE 重启`);
            if (pc.connectionState === 'failed') {
                // failed 状态需要完全重建连接
                pc.close();
                peerConnections.delete(peerId);
                participants.delete(peerId);
                // 创建新的 PeerConnection 并发送 offer
                console.log(`[M9] 重建与 ${peerId} 的连接`);
                const newPc = createPeerConnection(peerId);
                createOfferAndSend(newPc, peerId).catch(e =>
                    console.warn('[M9] 重建连接 offer 失败:', e.message || e));
            } else {
                // disconnected 状态尝试 ICE 重启
                pc.restartIce();
                createOfferAndSend(pc, peerId).catch(e =>
                    console.warn('[M9] ICE 重启 offer 失败:', e.message || e));
            }
        }
    });

    // 4. 检查 Socket.io 连接
    if (!socket.connected) {
        console.log('[M9] Socket.io 已断开，等待自动重连');
        socket.connect();
    }

    // 5. 恢复远程音频播放与 Web Audio 总线（iOS Safari 后台/锁屏会暂停）
    resumeRemotePlaybackContext();
    syncAllRemoteAudioOutput();
    remoteAudioElements.forEach(audio => {
        if (audio.paused && audio.srcObject) {
            audio.play().catch(e =>
                console.warn('[M9] 远程音频播放恢复失败:', e.message || e));
        }
    });
});

if ('speechSynthesis' in window) {
    window.speechSynthesis.addEventListener('voiceschanged', () => {});
}

// 有缓存用户名时自动登录
if (userNameInput && userNameInput.value.trim()) {
    login();
}

// 初始化侧边栏状态
// ====== C2: iOS 检测提取函数 ======
function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
           (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
if (isIOS()) {
    document.documentElement.classList.add('ios-device');
}

function isAndroid() {
    return /Android/i.test(navigator.userAgent);
}

function isMobileDevice() {
    return isIOS() || isAndroid();
}

function isDrawerLandscape() {
    return window.innerWidth <= 1024 && window.matchMedia('(orientation: landscape)').matches;
}

function isDrawerOrMobile() {
    return window.innerWidth <= 768 || isDrawerLandscape();
}

function initSidebar() {
    if (isDrawerOrMobile()) {
        sidebarOpen = false;
        sidebar.classList.add('closed');
        sidebar.classList.remove('open');
    } else {
        sidebarOpen = true;
        sidebar.classList.remove('closed');
        sidebar.classList.add('open');
    }
}

// 窗口大小改变时更新侧边栏状态
window.addEventListener('resize', () => {
    if (!room.classList.contains('hidden')) {
        // M55: 键盘弹出时跳过布局重算（v2.50）— iOS/WebView 键盘弹出触发 resize，
        // 且 matchMedia('(orientation: landscape)') 在键盘弹出时可能误报 true →
        // isDrawerMode 误判 → remove('mobile-expanded') 把聊天面板收起 →
        // 用户看到主界面（共享视频）+ 键盘，聊天面板/输入框消失。
        const vv = window.visualViewport;
        const kbActive = (vv && vv.height < (window.innerHeight - 40))
            || (typeof isChatInputActive === 'function' && isChatInputActive() && chatPanel && chatPanel.classList.contains('mobile-expanded'));
        if (kbActive) return;
        const isMobile = window.innerWidth <= 768;
        const isLandscape = window.matchMedia('(orientation: landscape)').matches && isMobile;
        // BUGFIX: M20 横屏抽屉模式（v2.9）— 1024px 内横屏手机用抽屉布局
        const isDrawerMode = window.innerWidth <= 1024
            && window.matchMedia('(orientation: landscape)').matches;
        
        if (!isMobile && !isDrawerMode) {
            // 桌面端：始终显示侧边栏和聊天面板
            sidebarOpen = true;
            sidebar.classList.remove('closed');
            sidebar.classList.add('open');
            sidebarOverlay.classList.remove('active');
            chatPanelOpen = true;
            const chatPanel = document.getElementById('chatPanel');
            if (chatPanel) chatPanel.classList.remove('hidden');
        } else if (isDrawerMode) {
            // 横屏抽屉模式：默认收起抽屉，同时清理残留遮罩/隐藏态，保证按钮立即可点
            sidebarOpen = false;
            sidebar.classList.add('closed');
            sidebar.classList.remove('open');
            sidebarOverlay.classList.remove('active');
            const chatPanel = document.getElementById('chatPanel');
            if (chatPanel) {
                chatPanel.classList.remove('mobile-expanded', 'mobile-fullscreen');
                chatPanel.style.cssText = '';
            }
            const mc = document.querySelector('.main-controls');
            if (mc) {
                mc.classList.remove('auto-hidden', 'menu-open', 'drawer-open');
                mc.style.display = '';
                mc.style.opacity = '';
                mc.style.pointerEvents = '';
                mc.style.transform = '';
            }
            const curCh = document.querySelector('.current-channel');
            if (curCh) curCh.style.display = '';
            document.querySelectorAll('.control-btn-wrapper.active, .control-btn-wrapper.dragging').forEach(w => w.classList.remove('active', 'dragging'));
            document.querySelectorAll('.more-menu-backdrop').forEach(el => el.remove());
            const mm = document.getElementById('moreMenu');
            if (mm) mm.classList.remove('open');
            room.classList.remove('hud-hidden');
        } else if (!isLandscape && sidebarOpen) {
            // 竖屏移动端：关闭侧边栏（横屏切竖屏时）
            sidebarOpen = false;
            sidebar.classList.add('closed');
            sidebar.classList.remove('open');
            sidebarOverlay.classList.remove('active');
            // 清除横屏拖拽设置的内联样式，让移动端CSS生效
            sidebar.style.width = '';
            sidebar.style.minWidth = '';
            sidebar.style.opacity = '';
            sidebar.style.overflow = '';
            // 竖屏时聊天面板由移动端样式控制，重置状态
            chatPanelOpen = true;
            const chatPanel = document.getElementById('chatPanel');
            if (chatPanel) {
                chatPanel.classList.remove('hidden');
                // 清除横屏拖拽设置的内联样式，让移动端CSS生效
                chatPanel.style.width = '';
                chatPanel.style.minWidth = '';
                chatPanel.style.opacity = '';
                chatPanel.style.overflow = '';
            }
        }
        updateLandscapePanels();
    }
});
window.addEventListener('orientationchange', () => {
    // BUGFIX: C5 iOS 锁屏解锁后三重 dispatch + requestAnimationFrame 防抖
    let frameId;
    const fireResize = () => {
        cancelAnimationFrame(frameId);
        frameId = requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));
    };
    fireResize();
    setTimeout(fireResize, 300);
    setTimeout(fireResize, 600);
});

// ====== iPhone Duo 全形态感知 + 折叠双屏姿态适配（替代已下线的旧版上滑手柄） ======
let lastStablePortrait = window.innerHeight >= window.innerWidth;
let lastStableDuoScreen = '';
let lastChatKbActiveAt = 0;

function isChatKbGuardActive() {
    const activeEl = document.activeElement;
    const inputFocused = !!(activeEl && activeEl.closest && activeEl.closest('.chat-input-area'));
    const chatOpen = !!(typeof chatPanel !== 'undefined' && chatPanel && chatPanel.classList.contains('mobile-expanded'));
    const vv = window.visualViewport;
    const vvShrunk = !!(vv && vv.height < (window.innerHeight - 60));
    if (chatOpen && (inputFocused || vvShrunk)) {
        lastChatKbActiveAt = Date.now();
        return true;
    }
    if (chatOpen && lastStablePortrait && window.innerHeight <= window.innerWidth && (Date.now() - lastChatKbActiveAt < 450)) {
        return true;
    }
    return false;
}

function isSoftKeyboardLikelyOpen(vvObj) {
    // 用户刚点「缩小/恢复分屏」且输入框已失焦时，550ms 内忽略软键盘下滑残余帧，绝不把分屏再拉回全屏
    if (!isChatInputActive() && (Date.now() - lastManualShrinkAt) < 550) return false;
    const vv = vvObj || window.visualViewport;
    if (vv && vv.height < (window.innerHeight - 60)) return true;
    if (isChatInputActive()) {
        if (lastStablePortrait && window.innerHeight <= window.innerWidth) return true;
        if (isIOS()) return true;
    }
    return false;
}

function clearChatPanelInlineGeometry() {
    if (!chatPanel) return;
    ['width', 'min-width', 'max-width', 'left', 'right', 'height', 'min-height', 'max-height', 'top', 'bottom', 'transform', 'z-index'].forEach((prop) => {
        chatPanel.style.removeProperty(prop);
    });
}

function isTruePortrait() {
    // 软键盘弹出导致 Duo 竖屏（669×867 / 466×678 / 382×580）可视高 < 宽时，绝不误判为横屏！
    if (isChatKbGuardActive()) {
        if (lastStablePortrait) return true;
        if (screen.orientation && typeof screen.orientation.type === 'string' && screen.orientation.type.startsWith('portrait')) {
            return true;
        }
    }
    return window.innerHeight > window.innerWidth;
}

const duoPostureController = (function initDuoPosture() {
    let autoOpenedChat = false;

    function detectDuoScreen() {
        // 聊天软键盘激活期间冻结屏幕形态，防止 Duo 竖屏被键盘压扁后误切 duo-outer-landscape（width:280px）
        if (isChatKbGuardActive() && lastStableDuoScreen) {
            return lastStableDuoScreen;
        }
        const w = window.innerWidth;
        const h = window.innerHeight;
        if (h > w) {
            lastStablePortrait = true;
            if (w <= 700 && (w / Math.max(h, 1)) >= 0.6) {
                lastStableDuoScreen = w >= 540 ? 'duo-inner-portrait' : 'duo-outer-portrait';
                return lastStableDuoScreen;
            }
            lastStableDuoScreen = w <= 768 ? 'phone-portrait' : 'desktop';
            return lastStableDuoScreen;
        }
        lastStablePortrait = false;
        if (w <= 1024) {
            if (w <= 700 && h <= 490) {
                lastStableDuoScreen = 'duo-outer-landscape';
                return lastStableDuoScreen;
            }
            if (w >= 880 && h >= 520) {
                lastStableDuoScreen = 'duo-inner-landscape';
                return lastStableDuoScreen;
            }
            lastStableDuoScreen = 'phone-landscape';
            return lastStableDuoScreen;
        }
        lastStableDuoScreen = 'desktop';
        return lastStableDuoScreen;
    }

    function detectSegments() {
        try {
            if (window.matchMedia('(horizontal-viewport-segments: 2)').matches) return 'horizontal';
            if (window.matchMedia('(vertical-viewport-segments: 2)').matches) return 'vertical';
        } catch (e) {}
        return 'single';
    }

    function sync() {
        const screenType = detectDuoScreen();
        const segments = detectSegments();
        const dp = navigator.devicePosture;
        const posture = (dp && dp.type) || 'continuous';

        document.documentElement.dataset.duoScreen = screenType;
        document.documentElement.dataset.posture = posture;
        document.documentElement.dataset.segments = segments;
        if (room) {
            room.dataset.duoScreen = screenType;
            room.dataset.posture = posture;
            room.dataset.segments = segments;
        }

        // Device Posture 折叠双屏自动联动：折起进双屏自动展开聊天，展平仅收回自动展开的聊天
        if (dp && typeof currentChannel !== 'undefined' && currentChannel && typeof chatPanel !== 'undefined' && chatPanel) {
            const folded = posture === 'folded';
            if (folded && !chatPanel.classList.contains('mobile-expanded') && typeof expandMobileChat === 'function') {
                expandMobileChat();
                autoOpenedChat = true;
            } else if (!folded && autoOpenedChat) {
                if (chatPanel.classList.contains('mobile-expanded') && typeof collapseMobileChat === 'function') {
                    collapseMobileChat();
                }
                autoOpenedChat = false;
            }
        }
        return { screenType, posture, segments, autoOpenedChat };
    }

    window.addEventListener('resize', sync, { passive: true });
    window.addEventListener('orientationchange', () => {
        sync();
        setTimeout(sync, 250);
    }, { passive: true });
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', sync, { passive: true });
    }
    if (navigator.devicePosture && navigator.devicePosture.addEventListener) {
        navigator.devicePosture.addEventListener('change', sync);
    }
    try {
        ['(horizontal-viewport-segments: 2)', '(vertical-viewport-segments: 2)'].forEach((q) => {
            const mql = window.matchMedia(q);
            if (mql && mql.addEventListener) mql.addEventListener('change', sync);
        });
    } catch (e) {}

    sync();
    window.__duoPostureInfo = sync;
    return { sync };
})();

// BUGFIX: M20 横屏抽屉模式 — header 隐藏/显示时同步主内容 padding
function syncHeaderHiddenState() {
    const currentChannelEl = document.querySelector('.current-channel');
    if (!currentChannelEl) return;
    if (channelHeader.classList.contains('header-hidden')) {
        currentChannelEl.classList.add('header-hidden-active');
    } else {
        currentChannelEl.classList.remove('header-hidden-active');
    }
}

loginBtn.addEventListener('click', login);
// BUGFIX: M35 登录框支持 Enter 键（v2.29）— 移动端虚拟键盘"前往/Go"应能直接登录，
// 否则用户按回车无反应，必须点「进入」按钮（E8 模式）。
userNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        e.preventDefault();
        login();
    }
});
logoutBtn.addEventListener('click', logout);
mobileLogoutBtn.addEventListener('click', logout);
sidebarOverlay.addEventListener('click', closeSidebar);
['pointerdown', 'touchend', 'keydown'].forEach(eventName => {
    document.addEventListener(eventName, () => {
        if (ttsEnabled && !isIOS()) window.speechSynthesis?.resume?.();
    }, { passive: true });
});
toggleAudioBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleAudio();
});
toggleVideoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleVideo();
});
toggleScreenShareBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleScreenShare();
});
toggleDenoiseBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDenoisePopover(toggleDenoiseBtn);
});
if (toggleTtsBtn) {
    toggleTtsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleTts();
    });
}
toggleChatExpandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentChannel) return; // BUGFIX: C6 不在频道中不可切换到仅聊天模式
    room.classList.add('chat-only');
    toggleChatExpandBtn.classList.add('active');
});
// v3.5.3: iOS Safari 真机键盘弹出期防吞 click 通用瞬时轻点绑定器
// 根因：iOS 软键盘弹出时轻点外部按钮，touchend 后系统先触发 blur/focusout 与视口变动，
// 极易吞掉延迟到达的合成 click；在未拖拽（<14px）的 touchend 内同步执行并 preventDefault 去重，
// 既属于受信任用户手势（100% 允许 focus() 唤起键盘），又彻底杜绝真机首点失效。
function bindInstantTap(el, handler, options = {}) {
    if (!el) return;
    let sx = 0;
    let sy = 0;
    let moved = false;
    let touchActive = false;
    let lastTouchTapAt = 0;

    el.addEventListener('touchstart', (e) => {
        if (!e.touches || !e.touches[0]) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        moved = false;
        touchActive = true;
        if (typeof options.onTouchStart === 'function') options.onTouchStart(e);
    }, { passive: true });

    el.addEventListener('touchmove', (e) => {
        if (!touchActive || !e.touches || !e.touches[0]) return;
        if (Math.hypot(e.touches[0].clientX - sx, e.touches[0].clientY - sy) > 14) {
            moved = true;
        }
    }, { passive: true });

    el.addEventListener('touchcancel', () => {
        touchActive = false;
        moved = false;
    }, { passive: true });

    el.addEventListener('touchend', (e) => {
        if (!touchActive) return;
        touchActive = false;
        if (moved) return;
        e.preventDefault();
        e.stopPropagation();
        lastTouchTapAt = Date.now();
        handler(e);
    }, { passive: false });

    el.addEventListener('click', (e) => {
        if (Date.now() - lastTouchTapAt < 500) {
            e.stopPropagation();
            return;
        }
        e.stopPropagation();
        handler(e);
    });
}

bindInstantTap(chatCollapseBtn, () => {
    room.classList.remove('chat-only');
    toggleChatExpandBtn.classList.remove('active');
    // 移动端 bottom sheet / 全屏聊天：点击返回按钮立即收起聊天面板
    if (chatPanel.classList.contains('mobile-expanded')) {
        collapseMobileChat();
    }
});

// ====== 移动端聊天 bottom sheet ======
// 竖屏：聊天面板默认收起（底部露出手柄条），点击展开/收起
// 横屏：聊天面板为侧栏，此逻辑不生效
const mobileChatBtn = document.getElementById('mobileChatBtn');
const chatSheetHandle = document.getElementById('chatSheetHandle');
const chatSheetHint = document.getElementById('chatSheetHint');

// v3.1.1: iPhone Duo 展开竖屏（669×867~951）支持「上下分屏协同 / 全屏聊天」双态切换
let duoChatUserFullscreen = false;

function isDuoInnerPortrait() {
    const ds = document.documentElement.dataset.duoScreen || '';
    if (ds === 'duo-inner-portrait') return true;
    const w = window.innerWidth;
    const h = window.innerHeight;
    return h > w && w >= 540 && w <= 700 && (w / Math.max(h, 1)) >= 0.6;
}

function updateDuoFullscreenBtnUI(isFull) {
    if (!chatFullscreenToggleBtn) return;
    const mode = isFull ? 'full' : 'split';
    if (chatFullscreenToggleBtn.dataset.mode === mode) return;
    chatFullscreenToggleBtn.dataset.mode = mode;
    chatFullscreenToggleBtn.title = isFull ? '恢复分屏' : '全屏聊天';
    chatFullscreenToggleBtn.innerHTML = isFull
        ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>'
        : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="15 3 21 3 21 9"></polyline><polyline points="9 21 3 21 3 15"></polyline><line x1="21" y1="3" x2="14" y2="10"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>';
}

function syncDuoPortraitChatMode() {
    if (!room || !chatPanel) return;
    const expanded = chatPanel.classList.contains('mobile-expanded');
    const duoInner = isDuoInnerPortrait();
    const dockOpen = (chatInputMode === 'emoji' || chatInputMode === 'more' || chatInputMode === 'panel');
    if (expanded && duoInner) {
        const vv = window.visualViewport;
        const kbOpen = isSoftKeyboardLikelyOpen(vv) || (chatInputMode === 'keyboard' && Date.now() < wxTransitionUntil);
        const wantFull = duoChatUserFullscreen || kbOpen || dockOpen;
        const lockWidth = kbOpen || dockOpen;
        chatPanel.classList.toggle('mobile-fullscreen', wantFull);
        chatPanel.classList.toggle('kb-portrait-lock', lockWidth);
        room.classList.toggle('duo-portrait-chat-split', !wantFull);
        if (chatFullscreenToggleBtn) chatFullscreenToggleBtn.classList.remove('hidden');
        updateDuoFullscreenBtnUI(wantFull);
        if (!wantFull) {
            clearChatPanelInlineGeometry();
            document.documentElement.style.setProperty('--wx-dock-h', 'env(safe-area-inset-bottom, 0px)');
            showMainContentOnKbClose();
        }
    } else {
        room.classList.remove('duo-portrait-chat-split');
        if (chatFullscreenToggleBtn) chatFullscreenToggleBtn.classList.add('hidden');
        if (!expanded) {
            duoChatUserFullscreen = false;
            chatPanel.classList.remove('kb-portrait-lock');
        }
    }
    if (typeof syncWxChatStateClasses === 'function') syncWxChatStateClasses();
}

if (chatFullscreenToggleBtn) {
    bindInstantTap(chatFullscreenToggleBtn, () => {
        if (!isDuoInnerPortrait() || !chatPanel.classList.contains('mobile-expanded')) return;
        const isCurrentlyFull = chatPanel.classList.contains('mobile-fullscreen');
        if (isCurrentlyFull) {
            // v3.5.2 + v3.5.3: 无论因手动全屏、弹键盘还是开表情进入全屏，点「缩小」均立即退回上下分屏
            duoChatUserFullscreen = false;
            lastManualShrinkAt = Date.now();
            wxTransitionUntil = 0;
            clearTimeout(wxTransitionTimer);
            clearTimeout(wxBehindKbTimer);
            chatInputMode = 'idle';
            if (typeof closeChatPanels === 'function') closeChatPanels();
            if (isChatInputActive()) {
                try { document.activeElement.blur(); } catch (err) {}
            }
            chatPanel.classList.remove('mobile-fullscreen', 'kb-portrait-lock', 'wx-dock-locked', 'wx-emoji-open', 'wx-more-open', 'wx-kb-open');
            clearChatPanelInlineGeometry();
            document.documentElement.style.setProperty('--wx-dock-h', 'env(safe-area-inset-bottom, 0px)');
            stopKbCompensateLoop();
            unlockBodyScroll();
            showMainContentOnKbClose();
            syncDuoPortraitChatMode();
        } else {
            lastManualShrinkAt = 0;
            duoChatUserFullscreen = true;
            syncDuoPortraitChatMode();
            if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
        }
        setTimeout(() => {
            if (chatMessages) chatMessages.scrollTop = chatMessages.scrollHeight;
        }, 120);
    });
}

function isPortraitMobile() {
    // M47: 用宽高比判断更可靠（v2.42）— 部分安卓 WebView 的 orientation media query 不可靠
    return window.innerWidth <= 768
        && window.innerHeight > window.innerWidth;
}

function isMobileChatSheetActive() {
    // BUGFIX: M20 竖屏用 bottom sheet，横屏（抽屉模式）用右抽屉，均支持 mobile-expanded
    const isLandscapeMobile = window.innerWidth <= 1024
        && window.matchMedia('(orientation: landscape)').matches;
    return (isPortraitMobile() || isLandscapeMobile) && !room.classList.contains('chat-only');
}

function expandMobileChat() {
    if (!isMobileChatSheetActive()) return;
    // BUGFIX: M37 清理残留状态（v2.33）— 防止被宽度 swipe 逻辑（旧代码）
    // 或任何路径留下 width:0/opacity:0/hidden 后无法重新打开：
    // 1) 移除 hidden class（CSS `.chat-panel.hidden` 的 transform 会盖过 mobile-expanded）
    // 2) 清空内联 width/minWidth/opacity/overflow（swipe 缩到 0 宽残留）
    // 3) 清空 transform（避免残留 translateX(100%)）
    chatPanel.classList.remove('hidden');
    chatPanel.style.width = '';
    chatPanel.style.minWidth = '';
    chatPanel.style.opacity = '';
    chatPanel.style.overflow = '';
    chatPanel.style.transform = '';
    // M47: 清理键盘避让残留的内联高度（v2.42）— 旋转/收起键盘后防面板卡在部分高度
    chatPanel.style.height = '';
    chatPanel.style.minHeight = '';
    chatPanel.style.maxHeight = '';
    chatPanel.classList.add('mobile-expanded');
    clearMentionBadge(); // M71: 打开聊天时清除被@未读角标（v2.66）
    // 窄横屏（如 Duo 外屏横 594×368 且非双屏分段）：抽屉互斥，打开聊天时自动收起左侧栏防重叠
    const segMode = document.documentElement.dataset.segments || 'single';
    if (isDrawerLandscape() && window.innerWidth < 760 && segMode === 'single' && sidebar.classList.contains('open')) {
        closeSidebar();
    }
    // 展开聊天时自动关闭更多菜单与音量浮层，防止浮层堆叠
    if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
    document.querySelectorAll('.control-btn-wrapper.active').forEach(w => w.classList.remove('active'));
    // M44 + v3.1.1: 竖屏窄屏全屏聊天；Duo 展开竖屏（669×867~951）默认上下分屏保留视频与控制胶囊；横屏右抽屉
    const isPortrait = window.innerWidth <= 768 && isTruePortrait();
    duoChatUserFullscreen = false;
    if (isPortrait && !isDuoInnerPortrait()) {
        chatPanel.classList.add('mobile-fullscreen');
        room.classList.remove('duo-portrait-chat-split');
    } else if (isDuoInnerPortrait()) {
        syncDuoPortraitChatMode();
    } else {
        chatPanel.classList.remove('mobile-fullscreen');
        room.classList.remove('duo-portrait-chat-split');
    }
    onlineUsersSection.classList.add('hidden');
    if (mobileMembersBtn) mobileMembersBtn.classList.remove('hidden');
    buildMobileMembersList();
    // BUGFIX: M21 抽屉打开时控制栏保持显示（v2.10）
    const mainControls = document.querySelector('.main-controls');
    if (mainControls) mainControls.classList.add('drawer-open');
    if (typeof resetChatNewMsgPill === 'function') resetChatNewMsgPill();
    // 展开后聚焦输入框（延迟等待动画；iOS 与 Duo 展开竖屏分屏态不自动聚焦，避免误弹键盘破坏分屏）
    setTimeout(() => {
        const input = document.getElementById('chatInput');
        if (input && !isIOS() && !isDuoInnerPortrait()) input.focus();
    }, 350);
    // 滚动到最新消息
    setTimeout(() => {
        const messages = document.getElementById('chatMessages');
        if (messages) messages.scrollTop = messages.scrollHeight;
    }, 400);
    // M48: 展开后立即同步面板高度到可视视口（v2.43）— 不等 resize 事件
    if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
}

function collapseMobileChat() {
    if (!chatPanel.classList.contains('mobile-expanded')) return;
    duoChatUserFullscreen = false;
    lastChatKbActiveAt = 0;
    lastManualShrinkAt = Date.now();
    wxTransitionUntil = 0;
    clearTimeout(wxTransitionTimer);
    clearTimeout(wxBehindKbTimer);
    chatInputMode = 'idle';
    if (typeof closeChatPanels === 'function') closeChatPanels();
    if (typeof updateEmojiToggleIcon === 'function') updateEmojiToggleIcon(false);
    document.documentElement.style.setProperty('--wx-dock-h', 'env(safe-area-inset-bottom, 0px)');
    stopKbCompensateLoop();
    unlockBodyScroll();
    chatPanel.classList.remove('mobile-expanded');
    chatPanel.classList.remove('mobile-fullscreen');
    chatPanel.classList.remove('kb-portrait-lock');
    chatPanel.classList.remove('wx-emoji-open', 'wx-more-open', 'wx-kb-open', 'wx-dock-locked');
    room.classList.remove('duo-portrait-chat-split');
    if (chatFullscreenToggleBtn) chatFullscreenToggleBtn.classList.add('hidden');
    // M47 + v3.3.1: 收起时彻底清理键盘避让与宽/位残留内联样式
    clearChatPanelInlineGeometry();
    // M50: 收起面板时关闭键盘（v2.45）— 防止面板收起但键盘残留，
    // 主界面 + 键盘状态露出共享视频/主内容区
    const activeEl = document.activeElement;
    if (activeEl && activeEl.closest && activeEl.closest('.chat-input-area')) {
        activeEl.blur();
    }
    // M44: 全屏聊天页关闭时同时收起成员面板 + 还原在线用户区
    closeMobileMembersPanel();
    onlineUsersSection.classList.remove('hidden');
    if (mobileMembersBtn) mobileMembersBtn.classList.add('hidden');
    // BUGFIX: M21 抽屉关闭后恢复自动隐藏（v2.10）
    const mainControls = document.querySelector('.main-controls');
    if (mainControls) mainControls.classList.remove('drawer-open');
    if (chatSheetHint) chatSheetHint.textContent = '上滑查看更多';
    // M59: 收起面板时恢复主内容区（v2.54）— M58 键盘弹出时隐藏了主内容区，
    // 若收起面板不恢复，返回后看不到共享屏幕/主界面
    // M60: 延迟恢复避免键盘收起动画期间布局跳变（v2.55）
    scheduleShowMainContent();
}

// ====== M45: 移动端键盘避让（v2.40）— 竖屏全屏聊天时输入栏不被键盘遮挡 ======
// 移动端软键盘弹出时布局视口（innerHeight）不变，但可视视口（visualViewport）收缩。
// 竖屏全屏聊天面板是 position:fixed + height:100%，锚定布局视口，底部输入栏会被键盘盖住。
// 解决办法：输入框聚焦（键盘弹出）时按 visualViewport.height 收缩面板高度。
function isChatInputActive() {
    const el = document.activeElement;
    return !!(el && el.closest && el.closest('.chat-input-area'));
}
let kbSettleTimer = null; // M52: 键盘动画延迟重同步定时器（v2.47）
let kbRestoreTimer = null; // M60: 键盘收起后延迟恢复主内容区定时器（v2.55）
let scrollToBottomTimer = null; // M69: 点开键盘滚到底部延迟定时器（v2.64）

// M60: 延迟恢复主内容区（v2.55）— 键盘收起动画中 vv 多次 resize（500→600→…→844），
// 若在中间态立即恢复主内容区（display:block 在收缩视口布局），后续视口变化会导致
// 布局跳变（主内容区"往上移动再瞬间归位"）。等最后一次 resize（键盘完全收起、
// kbActive=false）再立即恢复，过渡平滑。
function scheduleShowMainContent() {
    const vv = window.visualViewport;
    const kbActive = vv && vv.height < (window.innerHeight - 40);
    if (!kbActive) {
        // 键盘没弹出/已完全收起 → 立即恢复
        clearTimeout(kbRestoreTimer);
        showMainContentOnKbClose();
    } else {
        // 键盘收起中 → 延迟，等最后一次 resize 再恢复
        clearTimeout(kbRestoreTimer);
        kbRestoreTimer = setTimeout(showMainContentOnKbClose, 400);
    }
}

// M54: 键盘弹出时防滚动（v2.49；v2.51 改为 html overflow + 滚动复位）
// M70: 最终方案（v2.65）— offsetTop 补偿 + rAF 循环，但去掉 scrollTo。
// 关键认知（MDN）：iOS 键盘弹出时滚动的是 VISUAL viewport（offsetTop 变化），
// scrollTo(0,0) 控制的是 layout viewport scrollY，对 offsetTop 无效！
// 所以：面板 top = vv.offsetTop 补偿（抵消滚动偏移）+ rAF 每帧同步（消除事件间隙），
// 不再用 scrollTo（它和补偿打架，正是 M64/M66 失败的根源）。
function lockBodyScroll() {
    document.documentElement.style.overflow = 'hidden';
    document.body.style.overflow = 'hidden';
}
function unlockBodyScroll() {
    document.documentElement.style.overflow = '';
    document.body.style.overflow = '';
}

// v3.5.4: 统一底部槽位与面板几何同步 — 锚定稳态全屏高度（免疫 Safari SVH/LVH 抖动）+ GPU translate3d 零重排偏移
function getWxPanelTargetHeight() {
    const h = stableFullViewportHeight || window.innerHeight || 867;
    const w = window.innerWidth || 669;
    const isLand = !isTruePortrait() && w > h;
    if (isLand) {
        if (h <= 490) return Math.min(148, Math.round(h * 0.40));
        return Math.min(210, Math.round(h * 0.42));
    }
    const maxPortraitH = Math.min(460, Math.round(h * 0.54));
    return Math.max(230, Math.min(maxPortraitH, lastKnownKeyboardHeight));
}

function applyWxChatGeometry(vvObj, lockPortraitWidth) {
    if (!chatPanel || !vvObj) return;
    const innerH = window.innerHeight || Math.round(vvObj.height);
    const vvH = Math.round(vvObj.height);
    const baseH = (stableFullViewportHeight && stableFullViewportHeight >= vvH) ? stableFullViewportHeight : innerH;
    const kbOverlayH = Math.max(0, innerH - vvH);
    const inTransition = Date.now() < wxTransitionUntil;
    const dockPanelMode = (chatInputMode === 'emoji' || chatInputMode === 'more' || chatInputMode === 'panel');

    let panelH = vvH;
    let dockH = 'env(safe-area-inset-bottom, 0px)';
    let lockTransition = false;

    if (dockPanelMode) {
        // 表情 / ⊕ 更多 / 定时与格式面板：面板锁定稳态全屏高度，槽位严格齐平键盘高度 → 0px 冗余位移
        panelH = baseH;
        dockH = getWxPanelTargetHeight() + 'px';
        lockTransition = inTransition;
    } else if (chatInputMode === 'keyboard' || isSoftKeyboardLikelyOpen(vvObj)) {
        if (inTransition) {
            // 过渡期内无论 Safari SVH/LVH 或键盘半路帧如何变化，保持 panelH=baseH 且 dockH 不回落 → 0px 跳动
            const lockedDock = Math.max(getWxPanelTargetHeight(), Math.max(0, baseH - vvH));
            panelH = baseH;
            dockH = lockedDock + 'px';
            lockTransition = true;
            if (kbOverlayH >= getWxPanelTargetHeight() - 24) {
                clearTimeout(wxBehindKbTimer);
                if (chatEmojiPanel && !chatEmojiPanel.classList.contains('hidden')) {
                    chatEmojiPanel.classList.add('hidden');
                }
                chatPanel.classList.remove('wx-more-open', 'wx-emoji-open');
            }
        } else if (kbOverlayH >= 60) {
            // 稳态真机 iOS 键盘：dockH 锚定 baseH - vvH，panelH = vvH + dockH
            // 保证输入栏底边恒等于 vvH，不受 window.innerHeight SVH↔LVH 伸缩影响！
            const trueDock = Math.max(0, baseH - vvH) || kbOverlayH;
            panelH = vvH + trueDock;
            dockH = trueDock + 'px';
            lockTransition = true;
        } else {
            // 布局视口本身已收缩（如 669×480 / 466×340）：直接贴满可视高度，底部槽位 0px
            panelH = vvH;
            dockH = '0px';
            lockTransition = true;
        }
    } else {
        panelH = vvH;
        dockH = 'env(safe-area-inset-bottom, 0px)';
    }

    chatPanel.classList.toggle('wx-dock-locked', lockTransition);
    if (document.documentElement.style.getPropertyValue('--wx-dock-h') !== dockH) {
        document.documentElement.style.setProperty('--wx-dock-h', dockH);
    }

    const hPx = Math.round(panelH) + 'px';
    const vvTop = Math.round(vvObj.offsetTop || 0);
    const tfVal = vvTop !== 0 ? `translate3d(0, ${vvTop}px, 0)` : 'none';
    if (chatPanel.style.getPropertyValue('height') !== hPx) {
        chatPanel.style.setProperty('height', hPx, 'important');
        chatPanel.style.setProperty('min-height', hPx, 'important');
        chatPanel.style.setProperty('max-height', hPx, 'important');
    }
    if (chatPanel.style.getPropertyValue('top') !== '0px') {
        chatPanel.style.setProperty('top', '0px', 'important');
    }
    if (chatPanel.style.getPropertyValue('transform') !== tfVal) {
        chatPanel.style.setProperty('transform', tfVal, 'important');
    }
    if (chatPanel.style.getPropertyValue('bottom') !== 'auto') {
        chatPanel.style.setProperty('bottom', 'auto', 'important');
    }
    if (lockPortraitWidth) {
        const wPx = Math.round(vvObj.width || window.innerWidth) + 'px';
        const leftPx = Math.round(vvObj.offsetLeft || 0) + 'px';
        if (chatPanel.style.getPropertyValue('width') !== wPx) {
            chatPanel.style.setProperty('width', wPx, 'important');
            chatPanel.style.setProperty('min-width', wPx, 'important');
            chatPanel.style.setProperty('max-width', wPx, 'important');
        }
        if (chatPanel.style.getPropertyValue('left') !== leftPx) {
            chatPanel.style.setProperty('left', leftPx, 'important');
            chatPanel.style.setProperty('right', 'auto', 'important');
        }
    }
}

// M66: rAF 持续补偿循环 — 统一调用 applyWxChatGeometry，消除与键盘/表情切换的竞态
let kbCompensateRAF = null;
function startKbCompensateLoop() {
    if (kbCompensateRAF) return;
    const tick = () => {
        if (chatPanel && chatPanel.classList.contains('mobile-expanded') && window.innerWidth <= 1024) {
            const vv = window.visualViewport;
            if (vv) {
                applyWxChatGeometry(vv, chatPanel.classList.contains('kb-portrait-lock'));
            }
            kbCompensateRAF = requestAnimationFrame(tick);
        } else {
            kbCompensateRAF = null; // 面板收起/非移动端 → 停止循环
        }
    };
    kbCompensateRAF = requestAnimationFrame(tick);
}
function stopKbCompensateLoop() {
    if (kbCompensateRAF) { cancelAnimationFrame(kbCompensateRAF); kbCompensateRAF = null; }
}

// M69: 点开键盘/聚焦输入框时默认把聊天记录翻到底部（v2.64）
// 立即滚一次 + 键盘弹出动画结束后（400ms）再滚一次：动画会改变消息区高度，
// 只滚一次可能在布局稳定前就停在半路。复用 scrollToBottomTimer 防重复调度。
function scrollChatToBottom() {
    const messages = document.getElementById('chatMessages');
    if (!messages) return;
    messages.scrollTop = messages.scrollHeight;
    clearTimeout(scrollToBottomTimer);
    scrollToBottomTimer = setTimeout(() => {
        messages.scrollTop = messages.scrollHeight;
    }, 400);
}

// M56: 输入框聚焦时强制展开面板（v2.51）— 终极保险
// 键盘弹出（输入框聚焦）时，如果面板被任何机制意外收起（如 resize 误判、
// 键盘动画中间态、WebView 滚动等），强制恢复展开 + 全屏覆盖，保证
// 输入框上方一定是聊天消息区而不是主内容区（共享视频）。
function forceChatPanelOpenOnFocus() {
    if (!chatPanel) return;
    const activeEl = document.activeElement;
    if (!(activeEl && activeEl.closest && activeEl.closest('.chat-input-area'))) return;
    const isMobile = window.innerWidth <= 1024;
    if (!isMobile) return;
    if (!chatPanel.classList.contains('mobile-expanded')) {
        chatPanel.classList.add('mobile-expanded');
    }
    ensureChatPanelFullscreen();
    if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
    // v3.5.4: 仅当原本在底部附近且尚未贴底时滚底，避免切换期间 400ms 后冗余二次拉扯
    if (wxNearBottomAnchor && chatMessages && !isChatNearBottom(12)) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }
}

// M58: 键盘弹出时隐藏主内容区（v2.53）— iOS 输入法工具条（↑↓√）半透明，
// 会透出键盘上方 app 内容；聊天面板只覆盖到 vv（键盘顶），工具条位置（vv 下方
// 一小段）后面是主内容区（共享视频），半透明工具条会透出视频画面 →
// "工具栏下方衔接的不是聊天记录"。隐藏主内容区后，工具条透出的是空背景。
// M70: 同时隐藏 .main-controls（v2.65）— 控制栏是 fixed bottom z-60 独立元素，
// 键盘弹出后它露在透明键盘后面（用户看到"共享屏幕的几个按钮"），一并隐藏。
function hideMainContentOnKb() {
    const mc = document.querySelector('.current-channel');
    if (mc) mc.style.display = 'none';
    const mctrl = document.querySelector('.main-controls');
    if (mctrl) mctrl.style.display = 'none';
}
function showMainContentOnKbClose() {
    const mc = document.querySelector('.current-channel');
    if (mc) mc.style.display = '';
    const mctrl = document.querySelector('.main-controls');
    if (mctrl) mctrl.style.display = '';
    // M59: 恢复共享视频播放（v2.54）— display:none 期间 remoteScreenVideo 会暂停，
    // 恢复显示后需手动 play()，否则返回主界面看到黑屏/静止画面
    const sv = document.getElementById('remoteScreenVideo');
    if (sv && sv.paused && !sv.ended && sv.readyState > 0) {
        sv.play().catch(() => {});
    }
}

function syncChatKeyboardViewport() {
    const vv = window.visualViewport;
    if (!vv || !chatPanel) return;
    // v3.5.4: 形态切换（外屏⇄内屏/旋转）时同步对应宽度的持久键盘高度与稳态屏高
    const curBucket = getWxKbWidthBucket();
    if (curBucket !== lastWxKbBucket) {
        lastWxKbBucket = curBucket;
        lastKnownKeyboardHeight = loadPersistedKeyboardHeight();
        stableFullViewportHeight = Math.round(vv.height || window.innerHeight || 867);
    }
    const inTransition = Date.now() < wxTransitionUntil;
    const innerH = window.innerHeight || Math.round(vv.height);
    const vvH = Math.round(vv.height);
    if (!isChatInputActive() && vvH >= innerH - 40 && !inTransition) {
        stableFullViewportHeight = vvH;
    }
    const baseH = (stableFullViewportHeight && stableFullViewportHeight >= vvH) ? stableFullViewportHeight : innerH;
    const rawKbH = Math.round(baseH - vvH);
    const maxMeasureH = Math.min(460, Math.round(baseH * 0.54));
    if (rawKbH >= 160 && rawKbH <= maxMeasureH && chatPanel.classList.contains('mobile-expanded') && isChatInputActive()) {
        const clampedKbH = Math.max(230, Math.min(maxMeasureH, rawKbH));
        if ((!inTransition || clampedKbH >= lastKnownKeyboardHeight) && Math.abs(clampedKbH - lastKnownKeyboardHeight) >= 2) {
            lastKnownKeyboardHeight = clampedKbH;
            document.documentElement.style.setProperty('--wx-panel-h', clampedKbH + 'px');
            persistKeyboardHeight(clampedKbH);
        }
    }
    if (isSoftKeyboardLikelyOpen(vv) && chatInputMode !== 'keyboard' && isChatInputActive() && !inTransition) {
        chatInputMode = 'keyboard';
        if (typeof closeChatPanels === 'function') closeChatPanels();
        if (typeof updateEmojiToggleIcon === 'function') updateEmojiToggleIcon(false);
    } else if (!isSoftKeyboardLikelyOpen(vv) && !isChatInputActive() && chatInputMode === 'keyboard' && !inTransition) {
        chatInputMode = 'idle';
    }
    const isDockPanelMode = () => (chatInputMode === 'emoji' || chatInputMode === 'more' || chatInputMode === 'panel');
    // Duo 展开竖屏分屏态且未弹键盘/未开底部面板时：严禁接管高度和隐藏主内容/控制胶囊
    const shouldTakeoverViewport = (vvObj) => {
        if (!chatPanel.classList.contains('mobile-expanded') || window.innerWidth > 1024) return false;
        const portrait = isTruePortrait();
        const kbOpen = isSoftKeyboardLikelyOpen(vvObj) || (chatInputMode === 'keyboard' && Date.now() < wxTransitionUntil);
        const dockOpen = isDockPanelMode();
        if (isDuoInnerPortrait()) {
            return duoChatUserFullscreen || kbOpen || dockOpen;
        }
        return portrait || kbOpen || dockOpen;
    };
    const applyTakeover = (vvObj) => {
        const portrait = isTruePortrait();
        const kbOpen = isSoftKeyboardLikelyOpen(vvObj) || (chatInputMode === 'keyboard' && Date.now() < wxTransitionUntil);
        const dockOpen = isDockPanelMode();
        const lockPortraitWidth = portrait && (kbOpen || dockOpen || chatPanel.classList.contains('mobile-fullscreen'));
        chatPanel.classList.toggle('kb-portrait-lock', lockPortraitWidth);
        applyWxChatGeometry(vvObj, lockPortraitWidth);
        chatPanel.style.setProperty('z-index', '520', 'important');
        lockBodyScroll();
        if (portrait) hideMainContentOnKb();
        startKbCompensateLoop();
        if ((kbOpen || dockOpen) && wxNearBottomAnchor && chatMessages) {
            chatMessages.scrollTop = chatMessages.scrollHeight;
        }
    };
    clearTimeout(kbSettleTimer);
    kbSettleTimer = setTimeout(() => {
        const vv2 = window.visualViewport;
        if (!vv2 || !chatPanel) return;
        syncDuoPortraitChatMode();
        if (shouldTakeoverViewport(vv2)) {
            applyTakeover(vv2);
        }
        if (typeof syncWxChatStateClasses === 'function') syncWxChatStateClasses();
    }, 360);
    ensureChatPanelFullscreen();
    syncDuoPortraitChatMode();
    if (shouldTakeoverViewport(vv)) {
        applyTakeover(vv);
    } else {
        chatPanel.classList.remove('kb-portrait-lock', 'wx-dock-locked');
        clearChatPanelInlineGeometry();
        document.documentElement.style.setProperty('--wx-dock-h', 'env(safe-area-inset-bottom, 0px)');
        unlockBodyScroll();
        stopKbCompensateLoop();
        scheduleShowMainContent();
    }
    if (typeof syncWxChatStateClasses === 'function') syncWxChatStateClasses();
}

// M50 + v3.3.1: 窄竖屏展开态强制全屏；Duo 展开竖屏仅在用户全屏或软键盘弹出时进入全屏，且使用真实方向防键盘误判横屏
function ensureChatPanelFullscreen() {
    if (!chatPanel) return;
    if (!chatPanel.classList.contains('mobile-expanded')) return;
    if (window.innerWidth > 1024) return;
    const portrait = isTruePortrait();
    if (isDuoInnerPortrait()) {
        syncDuoPortraitChatMode();
        return;
    }
    if (portrait && !chatPanel.classList.contains('mobile-fullscreen')) {
        chatPanel.classList.add('mobile-fullscreen');
        if (onlineUsersSection) onlineUsersSection.classList.add('hidden');
        if (mobileMembersBtn) mobileMembersBtn.classList.remove('hidden');
    }
}
if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncChatKeyboardViewport);
    // M64: 监听 vv scroll（v2.59）— iOS 键盘弹出/收起时浏览器滚动 visual viewport
    // （offsetTop 变化），只监听 resize 不够，scroll 事件实时同步面板 top 补偿
    window.visualViewport.addEventListener('scroll', syncChatKeyboardViewport);
}
['focusin', 'focusout'].forEach(ev => document.addEventListener(ev, syncChatKeyboardViewport));
// M50: 独立绑定 ensure（v2.45）— 即使 visualViewport 不存在（老 WebView），
// 输入框聚焦/窗口变化时也强制竖屏展开态面板全屏，防止键盘弹出露出共享视频
document.addEventListener('focusin', ensureChatPanelFullscreen);
// M56: 输入框聚焦时强制展开面板（v2.51）— 终极保险，任何机制误收起都恢复
document.addEventListener('focusin', forceChatPanelOpenOnFocus);
window.addEventListener('resize', ensureChatPanelFullscreen);

// ====== M46: 底部安全区兜底（v2.41）— 安卓/微信 WebView 的 env(safe-area-inset-bottom) 常返回 0 ======
// 现象：竖屏聊天输入栏沉到屏幕底部，发送按钮被全面屏手势条/圆角裁切。
// 原因：CSS env(safe-area-inset-bottom) 在 iOS Safari 可靠，但在安卓 Chrome / 微信 WebView
//       手势条区域透明，env() 返回 0 → 原 margin-bottom 兜底失效。
// 修复：CSS 已改用 padding-bottom: calc(6px + env(...))；这里检测 env 未生效时手动补间距。
const SAFE_AREA_THRESHOLD = 20; // padding-bottom 明显不足则视为 env() 未生效
function applySafeAreaBottom() {
    const area = document.querySelector('.chat-input-area');
    if (!area) return;
    // iOS 与 Duo 展开竖屏原生支持 env(safe-area-inset-bottom)，不硬写 30px 内联值
    if (isIOS() || isDuoInnerPortrait() || window.innerWidth > 768 || !('ontouchstart' in window)) {
        if (area.style.paddingBottom && area.style.paddingBottom.indexOf('env') === -1) {
            area.style.paddingBottom = '';
        }
        return;
    }
    const cs = getComputedStyle(area);
    const pb = parseFloat(cs.paddingBottom) || 0;
    const mb = parseFloat(cs.marginBottom) || 0;
    if (pb + mb >= SAFE_AREA_THRESHOLD) {
        // env() 已生效（iOS），确保不残留上一次的 JS 兜底
        if (area.style.paddingBottom && area.style.paddingBottom.indexOf('env') === -1) {
            area.style.paddingBottom = '';
        }
        return;
    }
    // 安卓全面屏手势条 ~24px，加上原有 6px padding
    area.style.paddingBottom = '30px';
}
applySafeAreaBottom();
window.addEventListener('resize', applySafeAreaBottom);
window.addEventListener('orientationchange', () => setTimeout(applySafeAreaBottom, 300));

// ====== M44: 移动端成员面板（v2.39）— 仿飞书 ======
function buildMobileMembersList() {
    mobileMembersList.innerHTML = '';
    if (!currentChannel) return;
    const names = new Set();
    if (currentChannel.users) currentChannel.users.forEach(u => names.add(u));
    names.add(userName);
    names.forEach(name => {
        const isSelf = name === userName;
        const item = document.createElement('div');
        item.className = 'mobile-member-item' + (!isSelf ? ' has-user-volume' : '');
        item.dataset.user = name;
        const avatar = document.createElement('span');
        avatar.className = 'mobile-member-avatar';
        avatar.textContent = name.charAt(0).toUpperCase();
        const label = document.createElement('span');
        label.className = 'mobile-member-name';
        label.textContent = name + (isSelf ? '（你）' : '');
        item.appendChild(avatar);
        item.appendChild(label);
        mobileMembersList.appendChild(item);
    });
    mobileMembersBadge.textContent = names.size;
    // v3.5.1: 微信群聊风格顶栏标题：显示「频道名 (人数)」
    const chatTitleEl = chatPanel ? chatPanel.querySelector('.chat-title') : null;
    if (chatTitleEl) {
        chatTitleEl.textContent = currentChannel && currentChannel.name
            ? `${currentChannel.name} (${names.size})`
            : '聊天';
    }
}

function openMobileMembersPanel() {
    if (mobileMembersOverlay && mobileMembersOverlay.parentNode !== document.body) {
        document.body.appendChild(mobileMembersOverlay);
    }
    buildMobileMembersList();
    mobileMembersOverlay.classList.remove('hidden');
    requestAnimationFrame(() => mobileMembersSheet.classList.add('open'));
}

function closeMobileMembersPanel() {
    mobileMembersOverlay.classList.add('hidden');
    mobileMembersSheet.classList.remove('open');
}

if (mobileMembersBtn) {
    mobileMembersBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (mobileMembersOverlay.classList.contains('hidden')) {
            openMobileMembersPanel();
        } else {
            closeMobileMembersPanel();
        }
    });
}
if (mobileMembersCloseBtn) {
    mobileMembersCloseBtn.addEventListener('click', closeMobileMembersPanel);
}
if (mobileMembersOverlay) {
    mobileMembersOverlay.addEventListener('click', (e) => {
        if (e.target === mobileMembersOverlay) closeMobileMembersPanel();
    });
}

// 控制栏聊天按钮：展开聊天面板
if (mobileChatBtn) {
    mobileChatBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!currentChannel) {
            showAlert('请先加入频道');
            return;
        }
        if (chatPanel.classList.contains('mobile-expanded')) {
            collapseMobileChat();
        } else {
            expandMobileChat();
        }
    });
}

// 手柄：点击展开/收起
if (chatSheetHandle) {
    chatSheetHandle.addEventListener('click', (e) => {
        e.stopPropagation();
        if (chatPanel.classList.contains('mobile-expanded')) {
            collapseMobileChat();
        } else {
            expandMobileChat();
        }
    });

    // 手柄拖拽展开/收起
    let sheetStartY = 0;
    let sheetDragging = false;
    chatSheetHandle.addEventListener('touchstart', (e) => {
        sheetStartY = e.touches[0].clientY;
        sheetDragging = true;
        chatPanel.style.transition = 'none';
    }, { passive: true });
    document.addEventListener('touchmove', (e) => {
        if (!sheetDragging) return;
        const deltaY = e.touches[0].clientY - sheetStartY;
        // 下拉超过 60px 则收起
        if (deltaY > 60 && chatPanel.classList.contains('mobile-expanded')) {
            collapseMobileChat();
            sheetDragging = false;
        }
    }, { passive: true });
    document.addEventListener('touchend', () => {
        if (sheetDragging) {
            sheetDragging = false;
            chatPanel.style.transition = '';
        }
    }, { passive: true });
}

// 点击聊天面板 header 也可展开（收起时）
document.querySelector('.chat-header')?.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    if (!chatPanel.classList.contains('mobile-expanded') && isMobileChatSheetActive()) {
        expandMobileChat();
    }
});

// ====== 更多菜单（v2.10）======
// 横屏精简按钮栏：低频操作收进「⋯」菜单
(function initMoreMenu() {
    const moreMenuBtn = document.getElementById('moreMenuBtn');
    const moreMenu = document.getElementById('moreMenu');
    if (!moreMenuBtn || !moreMenu) return;
    
    let backdrop = null;
    
    function closeMoreMenu() {
        moreMenu.classList.remove('open');
        if (backdrop) {
            backdrop.remove();
            backdrop = null;
        }
        // 菜单关闭后允许控制栏自动隐藏
        const mainControls = document.querySelector('.main-controls');
        if (mainControls) mainControls.classList.remove('menu-open');
    }
    
    function openMoreMenu() {
        // 打开更多菜单前先收起已展开的音量浮层，避免横屏矮屏浮层重叠
        document.querySelectorAll('.control-btn-wrapper.active').forEach(w => w.classList.remove('active'));
        // M31: 菜单右缘/底缘严格锚定底部胶囊上方（适配 Duo 外横 594×368 / 内横 951×585 / 双屏）
        const mainControls = document.querySelector('.main-controls');
        if (mainControls) {
            const cr = mainControls.getBoundingClientRect();
            const gap = 6;
            moreMenu.style.right = Math.max(8, Math.round(window.innerWidth - cr.right + gap)) + 'px';
            moreMenu.style.bottom = Math.max(72, Math.round(window.innerHeight - cr.top + 10)) + 'px';
        }
        moreMenu.classList.add('open');
        if (!backdrop) {
            backdrop = document.createElement('button');
            backdrop.className = 'more-menu-backdrop';
            backdrop.addEventListener('click', closeMoreMenu);
            document.body.appendChild(backdrop);
        }
        // 菜单打开时禁止控制栏自动隐藏
        if (mainControls) mainControls.classList.add('menu-open');
    }
    
    moreMenuBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (moreMenu.classList.contains('open')) {
            closeMoreMenu();
        } else {
            openMoreMenu();
        }
    });
    
    // 菜单项：触发对应原按钮的 click（复用现有逻辑）
    moreMenu.addEventListener('click', (e) => {
        const item = e.target.closest('.more-menu-item');
        if (!item) return;
        const targetId = item.dataset.target;
        if (targetId) {
            const targetBtn = document.getElementById(targetId);
            if (targetBtn) {
                targetBtn.click();
                // 同步菜单状态标记
                updateMoreMenuStatus();
            }
        }
        closeMoreMenu();
    });
    
    // M29: 点击菜单/按钮之外的任何区域关闭菜单（v2.22）
    // 根因: 此前只有点 backdrop 或菜单项才关闭菜单。用户习惯"点外面关闭"，
    //       点主内容区时菜单不关 → backdrop（透明全屏 z-index:315）残留 →
    //       后续所有按钮点击被 backdrop 拦截（透明看不见）→ "横屏更多不可用"。
    document.addEventListener('click', (e) => {
        if (!moreMenu.classList.contains('open')) return;
        if (e.target.closest('#moreMenu') || e.target.closest('#moreMenuBtn')) return;
        closeMoreMenu();
    });
    
    // M29: 横竖屏切换时强制关闭菜单（避免旋转后 backdrop 残留拦截按钮）
    window.addEventListener('orientationchange', () => {
        closeMoreMenu();
    });
    
    // 同步菜单状态标记（降噪/TTS 开关状态）
    // BUGFIX: M35 状态显示反了（v2.29）— 原逻辑 `!classList.contains('active')` 反转了状态：
    //   active 类恰恰表示"开启"（updateDenoiseButton/updateTtsButton 里 enabled → add active），
    //   导致降噪/TTS 开启时菜单却显示"关"。去掉 ! 反转。
    function updateMoreMenuStatus() {
        const denoiseBtn = document.getElementById('toggleDenoiseBtn');
        const denoiseStatus = document.getElementById('moreMenuDenoiseStatus');
        if (denoiseBtn && denoiseStatus) {
            const on = denoiseMode !== 'off';
            denoiseStatus.textContent = denoiseMode === 'ai' ? 'AI' : (denoiseMode === 'standard' ? '标准' : '关');
            denoiseStatus.classList.toggle('off', !on);
        }
        const ttsBtn = document.getElementById('toggleTtsBtn');
        const ttsStatus = document.getElementById('moreMenuTtsStatus');
        if (ttsBtn && ttsStatus) {
            const on = ttsBtn.classList.contains('active');
            ttsStatus.textContent = on ? '开' : '关';
            ttsStatus.classList.toggle('off', !on);
        }
    }
    
    // 每次打开菜单时刷新状态
    moreMenuBtn.addEventListener('click', () => {
        if (moreMenu.classList.contains('open')) updateMoreMenuStatus();
    });
    
    // 状态变化时同步（降噪/TTS 切换）
    document.addEventListener('click', (e) => {
        if (e.target.closest('#toggleDenoiseBtn') || e.target.closest('#toggleTtsBtn')) {
            setTimeout(updateMoreMenuStatus, 50);
        }
    });
    
    // 初始状态
    updateMoreMenuStatus();
    
    // 暴露给自动隐藏逻辑
    window.__closeMoreMenu = closeMoreMenu;
})();

// BUGFIX: M20 横屏抽屉模式 — 点击主内容区关闭已展开的抽屉
document.querySelector('.main-content')?.addEventListener('click', (e) => {
    const isDrawerMode = window.innerWidth <= 1024
        && window.matchMedia('(orientation: landscape)').matches;
    if (!isDrawerMode) return;
    if (e.target.closest('.sidebar-left') || e.target.closest('.chat-panel')) return;
    if (e.target.closest('button')) return;
    // 关闭侧边栏抽屉
    if (sidebar.classList.contains('open')) {
        sidebar.classList.remove('open');
        sidebar.classList.add('closed');
        sidebarOpen = false;
        // BUGFIX: M21 侧边栏关闭后恢复控制栏自动隐藏（v2.10）
        const mainControls = document.querySelector('.main-controls');
        if (mainControls && !chatPanel.classList.contains('mobile-expanded')) {
            mainControls.classList.remove('drawer-open');
        }
        updateLandscapePanels();
    }
    // 关闭聊天抽屉
    if (chatPanel.classList.contains('mobile-expanded')) {
        collapseMobileChat();
    }
});

// 横竖屏切换 / 窗口 resize 时重置聊天面板状态
const originalResizeHandler = window.onresize;
window.addEventListener('resize', () => {
    // BUGFIX: M21 横屏抽屉模式（v2.10）不重置 mobile-expanded（右抽屉由用户手势开关）
    const isDrawerMode = window.innerWidth <= 1024
        && window.matchMedia('(orientation: landscape)').matches;
    if (!isPortraitMobile() && !isDrawerMode) {
        // 横屏（桌面式）或桌面：移除移动端展开态
        chatPanel.classList.remove('mobile-expanded');
        chatPanel.classList.remove('mobile-fullscreen');
        // M47: 同步清理键盘避让残留（v2.42）— 防半状态（面板收起但 inline 高度残留）
        chatPanel.style.height = '';
        chatPanel.style.minHeight = '';
        chatPanel.style.maxHeight = '';
        chatPanel.style.top = '';
        chatPanel.style.bottom = '';
        if (chatSheetHint) chatSheetHint.textContent = '上滑查看更多';
    }
});
addChannelBtn.addEventListener('click', () => openModal(createModal));
placeholderCreateBtn.addEventListener('click', () => openModal(createModal));
placeholderSelectBtn.addEventListener('click', () => {
    sidebarOpen = true;
    sidebar.classList.add('open');
    sidebar.classList.remove('closed');
    sidebarOverlay.classList.add('active');
    // BUGFIX: M21 侧边栏打开时控制栏保持显示（v2.10）
    const mainControls = document.querySelector('.main-controls');
    if (mainControls) mainControls.classList.add('drawer-open');
});

// ====== 重写：自定义音量滑块（Pointer Events + 磁吸 100% + 滚轮 + 持久化 + 双滑块完整修复） ======
function setupVolumeSlider(rangeInput, opts) {
    if (!rangeInput) return;
    const { onUpdate, storageKey, defaultVal = 100, snapAt100 = false } = opts;
    const sliderBox = rangeInput.closest('.volume-slider-wrapper');
    const popover = rangeInput.closest('.volume-control');
    const ctrlWrapper = rangeInput.closest('.control-btn-wrapper');
    if (!sliderBox || !popover) return;
    const track = sliderBox.querySelector('.volume-slider-track');
    const fill = sliderBox.querySelector('.volume-slider-fill');
    const thumb = sliderBox.querySelector('.volume-slider-thumb');
    const label = popover.querySelector('.volume-label');
    if (!track || !fill || !thumb) return;

    const MIN = parseInt(rangeInput.min, 10) || 0;
    const MAX = parseInt(rangeInput.max, 10) || 100;

    let currentVal = parseInt(rangeInput.value, 10);
    if (Number.isNaN(currentVal)) currentVal = defaultVal;
    if (storageKey) {
        try {
            const saved = JSON.parse(localStorage.getItem('mr_state') || '{}');
            if (typeof saved[storageKey] === 'number' && !Number.isNaN(saved[storageKey])) {
                currentVal = Math.max(MIN, Math.min(MAX, Math.round(saved[storageKey])));
            }
        } catch (e) {}
    }

    function applyValue(val, persist) {
        val = Math.max(MIN, Math.min(MAX, Math.round(val)));
        currentVal = val;
        const pct = (val - MIN) / (MAX - MIN);
        const pctStr = (pct * 100).toFixed(2) + '%';
        fill.style.height = pctStr;
        // 指示柄安全钳制在滑道内缘 [6%, 94%]，不越出圆角边界
        const thumbPct = Math.max(6, Math.min(94, pct * 100));
        thumb.style.bottom = thumbPct.toFixed(2) + '%';
        if (label) label.textContent = val + '%';
        rangeInput.value = String(val);
        rangeInput.setAttribute('aria-valuenow', String(val));
        popover.classList.toggle('is-muted', val === 0);
        popover.classList.toggle('is-boost', val > 100);
        onUpdate(val);
        if (persist && storageKey) saveState(storageKey, val);
    }

    function calcValue(clientY) {
        const rect = track.getBoundingClientRect();
        if (!rect.height) return currentVal;
        // 顶部/底部留 6px 端点缓冲，轻松拖到精确 0% 与 100%/300%
        const pad = 6;
        let ratio = 1 - (clientY - (rect.top + pad)) / Math.max(1, rect.height - pad * 2);
        ratio = Math.max(0, Math.min(1, ratio));
        let val = Math.round(ratio * (MAX - MIN) + MIN);
        // 麦克风 0~300% 在 100% 原始增益附近做轻度磁吸（±3%）
        if (snapAt100 && Math.abs(val - 100) <= 3) val = 100;
        return val;
    }

    let activePointerId = null;

    function onPointerDown(e) {
        if (e.button && e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        activePointerId = e.pointerId;
        if (ctrlWrapper) ctrlWrapper.classList.add('dragging', 'active');
        try { sliderBox.setPointerCapture(e.pointerId); } catch (err) {}
        applyValue(calcValue(e.clientY), false);
    }

    function onPointerMove(e) {
        if (activePointerId === null || e.pointerId !== activePointerId) return;
        e.preventDefault();
        applyValue(calcValue(e.clientY), false);
    }

    function onPointerUp(e) {
        if (activePointerId === null || e.pointerId !== activePointerId) return;
        activePointerId = null;
        if (ctrlWrapper) ctrlWrapper.classList.remove('dragging');
        try { sliderBox.releasePointerCapture(e.pointerId); } catch (err) {}
        applyValue(currentVal, true);
    }

    sliderBox.addEventListener('pointerdown', onPointerDown);
    sliderBox.addEventListener('pointermove', onPointerMove);
    sliderBox.addEventListener('pointerup', onPointerUp);
    sliderBox.addEventListener('pointercancel', onPointerUp);

    // 滚轮微调（每格 5%）
    popover.addEventListener('wheel', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const step = e.deltaY < 0 ? 5 : -5;
        applyValue(currentVal + step, true);
    }, { passive: false });

    // 点击百分比徽标快速重置为 100%
    if (label) {
        label.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            applyValue(defaultVal, true);
        });
    }

    // 键盘无障碍同步
    rangeInput.addEventListener('input', () => {
        applyValue(parseInt(rangeInput.value, 10) || 0, true);
    });

    // 初始化显示并同步增益
    applyValue(currentVal, false);
}

// 麦克风音量（0~300%，100% 磁吸）
setupVolumeSlider(micVolumeSlider, {
    storageKey: 'micVolumePct',
    defaultVal: 100,
    snapAt100: true,
    onUpdate: (val) => {
        micVolume = val / 100;
        if (micGainNode) {
            micGainNode.gain.value = micVolume;
        }
        if (audioTrack) {
            audioTrack.enabled = audioEnabled && micVolume > 0;
        }
    }
});

// 扬声器总音量（0~200%，Web Audio 主增益总线，全端含 iOS 生效，100% 磁吸）
setupVolumeSlider(speakerVolumeSlider, {
    storageKey: 'speakerVolumePct',
    defaultVal: 100,
    snapAt100: true,
    onUpdate: (val) => {
        speakerVolume = val / 100;
        resumeRemotePlaybackContext();
        syncAllRemoteAudioOutput();
        // 同时兼容页面内 DOM 媒体元素（如自定义预览/聊天视频）
        document.querySelectorAll('video, audio').forEach(el => {
            if (el === remoteScreenVideo && viewingScreenOf === userName) return;
            try { el.volume = Math.min(speakerVolume, 1); } catch (e) {}
        });
    }
});

// 统一管理麦克风 / 扬声器两个浮层的展开与收起（修复原先扬声器缺 id 被跳过的问题）
const allVolumeWrappers = Array.from(document.querySelectorAll('.control-btn-wrapper'));
allVolumeWrappers.forEach((wrapper) => {
    const popover = wrapper.querySelector('.volume-control');
    const btn = wrapper.querySelector('.control-btn');
    if (!popover || !btn) return;

    let hideTimer = null;
    let longPressTimer = null;
    let suppressNextClick = false;

    function showSlider() {
        clearTimeout(hideTimer);
        allVolumeWrappers.forEach((w) => {
            if (w !== wrapper && !w.classList.contains('dragging')) w.classList.remove('active');
        });
        if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
        wrapper.classList.add('active');
    }

    function scheduleHide(delay = 340) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (!wrapper.classList.contains('dragging') && !wrapper.matches(':hover') && !popover.matches(':hover')) {
                wrapper.classList.remove('active');
            }
        }, delay);
    }

    // 桌面鼠标/触控板：pointerType === 'mouse' 悬停按钮或浮层打开，拖拽及鼠标在浮层内绝不自动关闭
    wrapper.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse') showSlider();
    });
    wrapper.addEventListener('pointerleave', (e) => {
        if (e.pointerType === 'mouse') scheduleHide(340);
    });
    popover.addEventListener('pointerenter', (e) => {
        if (e.pointerType === 'mouse') showSlider();
    });
    popover.addEventListener('pointermove', (e) => {
        if (e.pointerType === 'mouse') clearTimeout(hideTimer);
    });

    // 移动端触摸：轻点不做 DOM 显隐变更（防止 iOS WebKit tap-to-hover 吞掉 click），
    // 直接触发原生 click 切换静音；长按 ≥320ms 弹出毛玻璃音量条且不误切静音
    let touchStartX = 0;
    let touchStartY = 0;
    btn.addEventListener('touchstart', (e) => {
        suppressNextClick = false;
        const t = e.touches && e.touches[0];
        touchStartX = t ? t.clientX : 0;
        touchStartY = t ? t.clientY : 0;
        clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => {
            suppressNextClick = true;
            wrapper.classList.add('long-press-pop');
            setTimeout(() => wrapper.classList.remove('long-press-pop'), 180);
            try { if (navigator.vibrate) navigator.vibrate(12); } catch (err) {}
            showSlider();
        }, 320);
    }, { passive: true });
    btn.addEventListener('touchmove', (e) => {
        const t = e.touches && e.touches[0];
        if (!t) return;
        if (Math.hypot(t.clientX - touchStartX, t.clientY - touchStartY) > 10) {
            clearTimeout(longPressTimer);
        }
    }, { passive: true });
    btn.addEventListener('touchend', () => { clearTimeout(longPressTimer); }, { passive: true });
    btn.addEventListener('touchcancel', () => { clearTimeout(longPressTimer); }, { passive: true });
    btn.addEventListener('click', (e) => {
        if (suppressNextClick) {
            suppressNextClick = false;
            e.preventDefault();
            e.stopImmediatePropagation();
        }
    }, true);

    popover.addEventListener('click', (e) => {
        e.stopPropagation();
    });
});

document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.control-btn-wrapper')) {
        allVolumeWrappers.forEach((w) => {
            if (!w.classList.contains('dragging')) w.classList.remove('active');
        });
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        allVolumeWrappers.forEach((w) => w.classList.remove('active', 'dragging'));
    }
});
// ====== 自定义音量滑块 end ======
sidebarToggle.addEventListener('click', toggleSidebar);

// 控制栏自动隐藏：横屏常态保持胶囊可见可点，避免与 iOS 触摸 click / 共享 HUD 冲突；
// 共享画面下的悬浮 HUD 淡入/淡出由下方 mobileShareHud 统一管理。
(function initControlsAutoHide() {
    const mainControls = document.querySelector('.main-controls');
    if (!mainControls) return;
    mainControls.classList.remove('auto-hidden');
    window.addEventListener('orientationchange', () => {
        setTimeout(() => mainControls.classList.remove('auto-hidden'), 120);
    });
})();

screenFullscreenBtn.addEventListener('click', toggleScreenFullscreen);
if (screenStopViewBtn) {
    screenStopViewBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        stopWatchingScreen();
    });
}

// 缩小/恢复屏幕共享浮窗（独立元素挂在body，兼容iOS）
const screenMinimizeBtn = document.getElementById('screenMinimizeBtn');
let minimizedThumb = null;
let inlinePipEl = null;
let hadScreenVisibleBeforePip = false;

// ====== v3.6.0 共享屏幕双引擎画中画（iOS WebKit 原生系统 PiP + 标准 PiP + 页面内可拖拽吸附小窗兜底） ======
function isNativeScreenPipActive() {
    if (!remoteScreenVideo) return false;
    if (document.pictureInPictureElement === remoteScreenVideo) return true;
    if (remoteScreenVideo.webkitPresentationMode === 'picture-in-picture') return true;
    return false;
}

function isAnyScreenPipActive() {
    return isNativeScreenPipActive() || Boolean(inlinePipEl);
}

function syncScreenPipUI() {
    const nativeActive = isNativeScreenPipActive();
    const anyActive = nativeActive || Boolean(inlinePipEl);
    if (screenPipBtn) {
        screenPipBtn.classList.toggle('active', anyActive);
        screenPipBtn.title = anyActive ? '退出画中画' : '画中画';
        screenPipBtn.setAttribute('aria-label', anyActive ? '退出画中画' : '画中画');
    }
    if (screenPipPlaceholder) {
        screenPipPlaceholder.classList.toggle('hidden', !nativeActive);
    }
}

function syncInlinePipStream(displayName) {
    if (!inlinePipEl) return;
    const v = inlinePipEl.querySelector('video');
    if (v && remoteScreenVideo && v.srcObject !== remoteScreenVideo.srcObject) {
        v.srcObject = remoteScreenVideo.srcObject;
        v.play().catch(() => {});
    }
    const lbl = inlinePipEl.querySelector('.screen-inline-pip-label');
    if (lbl) {
        const name = displayName || (screenSharingUser ? screenSharingUser.textContent : '共享画面');
        lbl.textContent = `${name} 的屏幕`;
    }
    if (typeof applyScreenVideoRotation === 'function') applyScreenVideoRotation();
}

function openInlineScreenPip() {
    if (inlinePipEl) {
        syncInlinePipStream();
        syncScreenPipUI();
        return;
    }
    if (minimizedThumb) restoreScreenShare();
    hadScreenVisibleBeforePip = !screenShareContainer.classList.contains('hidden');
    screenShareContainer.classList.add('hidden');

    const pip = document.createElement('div');
    pip.id = 'screenInlinePip';
    pip.className = 'screen-inline-pip';
    const sharerName = (screenSharingUser && screenSharingUser.textContent) || '共享画面';
    pip.innerHTML = `
        <video autoplay playsinline webkit-playsinline muted></video>
        <div class="screen-inline-pip-bar">
            <span class="screen-inline-pip-label"></span>
            <button type="button" class="screen-inline-pip-btn restore" title="恢复大窗" aria-label="恢复大窗">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                    <polyline points="15 3 21 3 21 9"></polyline>
                    <polyline points="9 21 3 21 3 15"></polyline>
                    <line x1="21" y1="3" x2="14" y2="10"></line>
                    <line x1="3" y1="21" x2="10" y2="14"></line>
                </svg>
            </button>
            <button type="button" class="screen-inline-pip-btn close" title="退出画中画" aria-label="退出画中画">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
            </button>
        </div>
    `;
    pip.querySelector('.screen-inline-pip-label').textContent = `${sharerName} 的屏幕`;
    const pipVideo = pip.querySelector('video');
    if (remoteScreenVideo && remoteScreenVideo.srcObject) {
        pipVideo.srcObject = remoteScreenVideo.srcObject;
        pipVideo.play().catch(() => {});
    }

    // 自由拖拽 + 松手磁吸至最近四角（避开底部控制胶囊）
    let dragging = false;
    let moved = false;
    let startX = 0;
    let startY = 0;
    let origLeft = 0;
    let origTop = 0;
    let curLeft = 0;
    let curTop = 0;

    const snapToCorner = () => {
        const w = pip.offsetWidth || 260;
        const h = pip.offsetHeight || 146;
        const pad = 12;
        const bottomPad = 86;
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const snapLeft = (curLeft + w / 2) < vw / 2
            ? pad
            : Math.max(pad, vw - w - pad);
        const snapTop = (curTop + h / 2) < vh / 2
            ? Math.max(pad + 44, pad)
            : Math.max(pad, vh - h - bottomPad);
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.left = Math.round(snapLeft) + 'px';
        pip.style.top = Math.round(snapTop) + 'px';
    };

    pip.addEventListener('pointerdown', (e) => {
        if (e.target.closest('button')) return;
        dragging = true;
        moved = false;
        const rect = pip.getBoundingClientRect();
        origLeft = curLeft = rect.left;
        origTop = curTop = rect.top;
        startX = e.clientX;
        startY = e.clientY;
        pip.style.right = 'auto';
        pip.style.bottom = 'auto';
        pip.style.left = Math.round(origLeft) + 'px';
        pip.style.top = Math.round(origTop) + 'px';
        pip.classList.add('dragging');
        try { pip.setPointerCapture(e.pointerId); } catch (err) {}
    });

    pip.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (Math.hypot(dx, dy) > 6) moved = true;
        const w = pip.offsetWidth || 260;
        const h = pip.offsetHeight || 146;
        curLeft = Math.max(8, Math.min(window.innerWidth - w - 8, origLeft + dx));
        curTop = Math.max(8, Math.min(window.innerHeight - h - 8, origTop + dy));
        pip.style.left = Math.round(curLeft) + 'px';
        pip.style.top = Math.round(curTop) + 'px';
    });

    const endDrag = () => {
        if (!dragging) return;
        dragging = false;
        pip.classList.remove('dragging');
        if (moved) {
            snapToCorner();
        } else {
            exitScreenPip();
        }
    };
    pip.addEventListener('pointerup', endDrag);
    pip.addEventListener('pointercancel', endDrag);

    pip.querySelector('.screen-inline-pip-btn.restore').addEventListener('click', (e) => {
        e.stopPropagation();
        exitScreenPip();
    });
    pip.querySelector('.screen-inline-pip-btn.close').addEventListener('click', (e) => {
        e.stopPropagation();
        exitScreenPip();
    });

    document.body.appendChild(pip);
    inlinePipEl = pip;
    syncScreenPipUI();
}

function exitScreenPip(options = {}) {
    if (document.pictureInPictureElement && document.pictureInPictureElement === remoteScreenVideo) {
        document.exitPictureInPicture().catch(() => {});
    }
    if (remoteScreenVideo && remoteScreenVideo.webkitPresentationMode === 'picture-in-picture' && typeof remoteScreenVideo.webkitSetPresentationMode === 'function') {
        try { remoteScreenVideo.webkitSetPresentationMode('inline'); } catch (e) {}
    }
    if (inlinePipEl) {
        const v = inlinePipEl.querySelector('video');
        if (v) v.srcObject = null;
        inlinePipEl.remove();
        inlinePipEl = null;
        const shouldRestore = !options.keepHidden && (hadScreenVisibleBeforePip || viewingScreenOf || (remoteScreenVideo && remoteScreenVideo.srcObject));
        hadScreenVisibleBeforePip = false;
        if (shouldRestore) {
            screenShareContainer.classList.remove('hidden');
            if (remoteScreenVideo && remoteScreenVideo.paused && remoteScreenVideo.srcObject) {
                remoteScreenVideo.play().catch(() => {});
            }
        }
    }
    syncScreenPipUI();
}

function toggleScreenPip() {
    if (isAnyScreenPipActive()) {
        exitScreenPip();
        return;
    }
    const hasActiveShare = Boolean(
        (remoteScreenVideo && remoteScreenVideo.srcObject) ||
        (screenShareContainer && !screenShareContainer.classList.contains('hidden'))
    );
    if (!hasActiveShare) {
        if (typeof showChatToast === 'function') showChatToast('当前暂无共享画面可开启画中画', 'info', 2000);
        return;
    }

    // 若当前处于全屏，先退出全屏再切画中画
    if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
    }

    // 引擎 1（iOS / iPhone Duo Safari）：在用户手势内同步调用原生系统画中画
    if (remoteScreenVideo &&
        typeof remoteScreenVideo.webkitSupportsPresentationMode === 'function' &&
        remoteScreenVideo.webkitSupportsPresentationMode('picture-in-picture') &&
        typeof remoteScreenVideo.webkitSetPresentationMode === 'function') {
        if (remoteScreenVideo.paused && remoteScreenVideo.srcObject) {
            remoteScreenVideo.play().catch(() => {});
        }
        try {
            remoteScreenVideo.webkitSetPresentationMode('picture-in-picture');
            syncScreenPipUI();
            return;
        } catch (err) {
            console.warn('[PiP] iOS webkitSetPresentationMode 失败，降级页面内浮窗:', err);
            openInlineScreenPip();
            return;
        }
    }

    // 引擎 2（桌面 Chrome / Edge / Safari）：标准 Picture-in-Picture API
    if (remoteScreenVideo &&
        remoteScreenVideo.srcObject &&
        typeof remoteScreenVideo.requestPictureInPicture === 'function' &&
        document.pictureInPictureEnabled &&
        !remoteScreenVideo.disablePictureInPicture) {
        if (remoteScreenVideo.paused) {
            remoteScreenVideo.play().catch(() => {});
        }
        Promise.resolve(remoteScreenVideo.requestPictureInPicture())
            .then(() => {
                syncScreenPipUI();
            })
            .catch((err) => {
                console.warn('[PiP] 原生 requestPictureInPicture 失败，降级页面内浮窗:', err);
                openInlineScreenPip();
            });
        return;
    }

    // 引擎 3（兜底）：页面内可拖拽毛玻璃吸附画中画浮窗
    openInlineScreenPip();
}

if (screenPipBtn) {
    bindInstantTap(screenPipBtn, () => {
        toggleScreenPip();
    });
}
if (screenPipRestoreBtn) {
    bindInstantTap(screenPipRestoreBtn, () => {
        exitScreenPip();
    });
}
if (remoteScreenVideo) {
    remoteScreenVideo.addEventListener('enterpictureinpicture', syncScreenPipUI);
    remoteScreenVideo.addEventListener('leavepictureinpicture', syncScreenPipUI);
    remoteScreenVideo.addEventListener('webkitpresentationmodechanged', syncScreenPipUI);
}

function minimizeScreenShare() {
    if (isAnyScreenPipActive()) exitScreenPip({ keepHidden: true });
    screenShareContainer.classList.add('hidden');
    
    minimizedThumb = document.createElement('div');
    minimizedThumb.className = 'screen-minimized-thumb';
    minimizedThumb.innerHTML = '<video autoplay playsinline muted></video><div class="minimized-indicator"></div>';
    document.body.appendChild(minimizedThumb);
    
    const thumbVideo = minimizedThumb.querySelector('video');
    thumbVideo.srcObject = remoteScreenVideo.srcObject;
    
    minimizedThumb.addEventListener('click', restoreScreenShare);
}

function restoreScreenShare() {
    if (minimizedThumb) {
        minimizedThumb.querySelector('video').srcObject = null;
        minimizedThumb.remove();
        minimizedThumb = null;
    }
    screenShareContainer.classList.remove('hidden');
    if (remoteScreenVideo.paused && remoteScreenVideo.srcObject) {
        remoteScreenVideo.play().catch(e => console.warn('[Media] play:', e.message || e));
        if (typeof showPlayOverlay === 'function') showPlayOverlay();
    }
}

if (screenMinimizeBtn) {
    screenMinimizeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        minimizeScreenShare();
    });
}

// 移动端共享屏幕播放控制
const screenPlayOverlay = document.getElementById('screenPlayOverlay');
const screenShareVideoEl = document.getElementById('screenShareVideo');
let screenPlayTimer = null;

function showPlayOverlay() {
    if (!screenPlayOverlay) return;
    screenPlayOverlay.classList.add('visible');
    clearTimeout(screenPlayTimer);
}

function hidePlayOverlay() {
    if (!screenPlayOverlay) return;
    clearTimeout(screenPlayTimer);
    screenPlayOverlay.classList.remove('visible');
}

function showPlayOverlayTemporary() {
    showPlayOverlay();
    screenPlayTimer = setTimeout(hidePlayOverlay, 1000);
}

// 点击播放按钮 → 播放视频并隐藏
if (screenPlayOverlay) {
    screenPlayOverlay.addEventListener('click', () => {
        remoteScreenVideo.play().then(() => {
            hidePlayOverlay();
        }).catch(() => {});
    });
}

// ====== 移动端共享默认沉浸舞台 + 单击切换悬浮 HUD（替代旧版拖拽手柄） ======
const channelHeader = document.querySelector('.channel-header');
const mobileShareHud = (() => {
    const roomEl = document.getElementById('room');
    let timer = null;
    let wokeAt = 0;
    const isMobileViewport = () => window.innerWidth <= 1024;
    const isShareVisible = () => !!screenShareContainer && !screenShareContainer.classList.contains('hidden');
    const isInteractiveOpen = () => {
        const mc = document.querySelector('.main-controls');
        const sb = document.getElementById('sidebar');
        const cp = document.getElementById('chatPanel');
        const mm = document.getElementById('moreMenu');
        return Boolean(
            (mc && (mc.classList.contains('menu-open') || mc.classList.contains('drawer-open') || mc.querySelector('.control-btn-wrapper.active, .control-btn-wrapper.dragging'))) ||
            (sb && sb.classList.contains('open')) ||
            (cp && cp.classList.contains('mobile-expanded')) ||
            (mm && mm.classList.contains('open'))
        );
    };

    function clearTimer() {
        if (timer) { clearTimeout(timer); timer = null; }
    }

    function scheduleAutoHide(delay = 3200) {
        clearTimer();
        if (!roomEl || !roomEl.classList.contains('mobile-share-stage')) return;
        timer = setTimeout(() => {
            if (roomEl.classList.contains('mobile-share-stage') && !isInteractiveOpen()) {
                roomEl.classList.add('hud-hidden');
            }
        }, delay);
    }

    function show(autoHideDelay = 3200) {
        if (!roomEl) return;
        roomEl.classList.remove('hud-hidden');
        if (autoHideDelay > 0) scheduleAutoHide(autoHideDelay);
        else clearTimer();
    }

    function hide() {
        if (!roomEl || !roomEl.classList.contains('mobile-share-stage')) return;
        if (isInteractiveOpen()) return;
        clearTimer();
        roomEl.classList.add('hud-hidden');
    }

    function toggle() {
        if (!roomEl || !roomEl.classList.contains('mobile-share-stage')) return;
        if (Date.now() - wokeAt < 350) return;
        if (roomEl.classList.contains('hud-hidden')) show(3500);
        else hide();
    }

    function syncStage() {
        if (!roomEl) return;
        const active = isMobileViewport() && isShareVisible();
        const wasActive = roomEl.classList.contains('mobile-share-stage');
        roomEl.classList.toggle('mobile-share-stage', active);
        if (active && !wasActive) {
            // 刚进入共享画面：默认全屏铺满，悬浮 HUD 短暂提示 2.5s 后自动淡出进入纯净观看态
            if (channelHeader) channelHeader.classList.remove('header-hidden');
            show(2500);
        } else if (!active && wasActive) {
            clearTimer();
            roomEl.classList.remove('hud-hidden');
        }
    }

    if (screenShareContainer && typeof MutationObserver !== 'undefined') {
        new MutationObserver(syncStage).observe(screenShareContainer, { attributes: true, attributeFilter: ['class'] });
    }
    window.addEventListener('resize', syncStage, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(syncStage, 120), { passive: true });

    // 操作顶栏/底部胶囊时延长 HUD 显示，绝不中途误关
    const keepAlive = () => {
        if (roomEl && roomEl.classList.contains('mobile-share-stage') && !roomEl.classList.contains('hud-hidden')) {
            scheduleAutoHide(3500);
        }
    };
    const mc = document.querySelector('.main-controls');
    if (mc) {
        mc.addEventListener('pointerdown', keepAlive, { passive: true });
    }
    if (channelHeader) {
        channelHeader.addEventListener('pointerdown', keepAlive, { passive: true });
    }

    // 兜底防锁死：若 HUD 处于隐藏态，触摸/点击任意位置（包括原按钮位置或暂停遮罩）都可立刻唤回 HUD
    if (roomEl) {
        roomEl.addEventListener('pointerdown', (e) => {
            if (rcState === 'controlling') return;
            if (roomEl.classList.contains('mobile-share-stage') && roomEl.classList.contains('hud-hidden')) {
                wokeAt = Date.now();
                show(3500);
            }
        }, { capture: true, passive: true });
    }

    // 初始同步一次
    syncStage();
    return { syncStage, show, hide, toggle };
})();

if (screenShareVideoEl) {
    screenShareVideoEl.addEventListener('click', (e) => {
        if (rcState === 'controlling') return; // RC (v2.67): 控制模式下点击转发给远端，不触发本地浮层
        if (e.target.closest('button')) return;
        if (e.target.closest('.screen-play-overlay')) return;

        // 视频真正暂停时提示播放按钮，但绝不阻断移动端 HUD 切换
        if (remoteScreenVideo.paused && remoteScreenVideo.srcObject) {
            showPlayOverlay();
        }

        // 移动端共享舞台：若侧边栏或聊天抽屉正处于展开态，单击共享画面优先关闭抽屉，不误隐藏 HUD
        if (window.innerWidth <= 1024) {
            const sbOpen = sidebar && sidebar.classList.contains('open');
            const cpOpen = chatPanel && chatPanel.classList.contains('mobile-expanded');
            if (sbOpen || cpOpen) {
                if (sbOpen) closeSidebar();
                if (cpOpen) collapseMobileChat();
                mobileShareHud.show(3500);
                return;
            }
            mobileShareHud.toggle();
        }
    });
}

// 视频暂停时显示播放按钮，播放时隐藏
if (remoteScreenVideo) {
    remoteScreenVideo.addEventListener('pause', () => {
        if (remoteScreenVideo.srcObject) showPlayOverlay();
    });
    remoteScreenVideo.addEventListener('play', hidePlayOverlay);
}

// 退出全屏后恢复播放（带延迟重试，兼容移动端浏览器）
function onFullscreenExit() {
    if (remoteScreenVideo.srcObject) {
        // 延迟一下等浏览器完成全屏退出
        setTimeout(() => {
            remoteScreenVideo.play().catch(() => {
                // 如果失败再试一次
                setTimeout(() => remoteScreenVideo.play().catch(() => {}), 200);
            });
        }, 100);
    }
}
document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) onFullscreenExit();
});
document.addEventListener('webkitfullscreenchange', () => {
    if (!document.webkitFullscreenElement) onFullscreenExit();
});

closeCreateModal.addEventListener('click', () => closeModal(createModal));
cancelCreateBtn.addEventListener('click', () => closeModal(createModal));
confirmCreateBtn.addEventListener('click', createChannel);

closeRenameModal.addEventListener('click', () => closeModal(renameModal));
cancelRenameBtn.addEventListener('click', () => closeModal(renameModal));

renameBtn.addEventListener('click', () => {
    if (currentChannel) {
        renameChannelInput.value = currentChannel.name;
        renameTargetChannel = null; // null 表示重命名当前频道
        openModal(renameModal);
    }
});

// M42: 邀请链接（v2.37）
inviteBtn.addEventListener('click', () => {
    if (!currentChannel) {
        showAlert('请先加入频道');
        return;
    }
    inviteChannelName.textContent = currentChannel.name;
    inviteLinkInput.value = '';
    // 若本频道已有生成的链接，直接展示
    if (pendingInviteToken) {
        inviteLinkInput.value = buildInviteUrl(pendingInviteToken);
    }
    openModal(inviteModal);
});
closeInviteModalBtn.addEventListener('click', () => closeModal(inviteModal));
cancelInviteBtn.addEventListener('click', () => closeModal(inviteModal));

generateInviteBtn.addEventListener('click', () => {
    if (!currentChannel) return;
    socket.emit('create-invite', {
        channelId: currentChannel.id,
        maxUses: parseInt(inviteMaxUses.value, 10) || 0,
        expiresIn: parseInt(inviteExpiresIn.value, 10) || 86400000
    });
});

inviteCopyBtn.addEventListener('click', () => {
    const url = inviteLinkInput.value;
    if (!url) return;
    // 复制到剪贴板（兼容 iOS）
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => {
            inviteCopyBtn.textContent = '已复制 ✓';
            setTimeout(() => { inviteCopyBtn.textContent = '复制'; }, 1500);
        }).catch(() => fallbackCopyInvite(url));
    } else {
        fallbackCopyInvite(url);
    }
});

function fallbackCopyInvite(url) {
    inviteLinkInput.select();
    inviteLinkInput.setSelectionRange(0, 99999);
    try {
        document.execCommand('copy');
        inviteCopyBtn.textContent = '已复制 ✓';
        setTimeout(() => { inviteCopyBtn.textContent = '复制'; }, 1500);
    } catch (e) {
        showAlert('复制失败，请手动复制链接');
    }
}

function buildInviteUrl(token) {
    const base = location.origin;
    return `${base}${location.pathname}?invite=${token}`;
}

socket.on('invite-created', (data) => {
    // M42: 服务端返回邀请 token → 组装链接展示
    if (!data || !data.token) return;
    pendingInviteToken = data.token;
    inviteLinkInput.value = buildInviteUrl(data.token);
});

const chatNewMsgBtn = document.getElementById('chatNewMsgBtn');
const chatNewMsgText = document.getElementById('chatNewMsgText');
const chatScheduledBar = document.getElementById('chatScheduledBar');
let pendingNewMsgCount = 0;
let activeScheduledItems = [];
let liveAtRange = null; // { start, end } 记录输入框内正在键入的 @关键词 区间

function isChatNearBottom(threshold = 80) {
    if (!chatMessages) return true;
    return (chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight) <= threshold;
}

function resetChatNewMsgPill() {
    pendingNewMsgCount = 0;
    if (chatNewMsgBtn) chatNewMsgBtn.classList.add('hidden');
}

function showChatNewMsgPill() {
    if (!chatNewMsgBtn || !chatNewMsgText) return;
    chatNewMsgText.textContent = pendingNewMsgCount > 99 ? '99+ 条新消息' : `${pendingNewMsgCount} 条新消息`;
    chatNewMsgBtn.classList.remove('hidden');
}

if (chatMessages) {
    chatMessages.addEventListener('scroll', () => {
        if (pendingNewMsgCount > 0 && isChatNearBottom(60)) {
            resetChatNewMsgPill();
        }
    }, { passive: true });
}

if (chatNewMsgBtn) {
    chatNewMsgBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (chatMessages) {
            chatMessages.scrollTo({ top: chatMessages.scrollHeight, behavior: 'smooth' });
        }
        resetChatNewMsgPill();
    });
}

function updateSendBtnState() {
    const hasText = Boolean(chatInput && chatInput.value.length > 0);
    const hasContent = Boolean((chatInput && chatInput.value.trim()) || pendingImages.length > 0);
    if (chatSendBtn) chatSendBtn.classList.toggle('is-empty', !hasContent);
    if (wxComposerBar) wxComposerBar.classList.toggle('has-content', hasContent);
    const emojiSendBtn = document.getElementById('emojiSendBtn');
    if (emojiSendBtn) emojiSendBtn.classList.toggle('is-empty', !hasContent);
    const emojiBackspaceBtn = document.getElementById('emojiBackspaceBtn');
    if (emojiBackspaceBtn) emojiBackspaceBtn.classList.toggle('is-empty', !hasText);
}

function renderScheduledBar() {
    if (!chatScheduledBar) return;
    const now = Date.now();
    activeScheduledItems = activeScheduledItems.filter(it => it.at > now);
    if (activeScheduledItems.length === 0) {
        chatScheduledBar.innerHTML = '';
        chatScheduledBar.classList.add('hidden');
        return;
    }
    chatScheduledBar.innerHTML = '';
    activeScheduledItems.forEach((it) => {
        const chip = document.createElement('div');
        chip.className = 'chat-scheduled-chip';
        const timeStr = new Date(it.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
        const textSpan = document.createElement('span');
        textSpan.className = 'chat-scheduled-chip-text';
        textSpan.textContent = `⏱ ${timeStr} · ${it.preview}`;
        chip.appendChild(textSpan);
        chatScheduledBar.appendChild(chip);
    });
    chatScheduledBar.classList.remove('hidden');
}

// 微信连发手感：键盘态点击发送不抢占输入框焦点，touchend 瞬时发送防 iOS 首点被吞
chatSendBtn.addEventListener('mousedown', (e) => {
    if (document.activeElement === chatInput) {
        e.preventDefault();
    }
});
bindInstantTap(chatSendBtn, () => {
    sendChatMessage();
});
chatInput.addEventListener('keydown', (e) => {
    // Esc 关闭联想或已展开的聊天浮层
    if (e.key === 'Escape') {
        setChatInputMode('idle', { blurInput: false });
        liveAtRange = null;
        return;
    }
    // v3.1.0: 移动端软键盘回车自然换行（点发送按钮发送）；桌面细指针端 Enter 发送 / Shift+Enter 换行
    const isTouchMobile = window.innerWidth <= 1024 || (window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouchMobile) {
        e.preventDefault();
        sendChatMessage();
    }
});
chatInput.addEventListener('paste', handleChatPaste);

// ─────────────────────────────────────
// M43 + v3.4.0: 微信同款四态互斥输入状态机（idle / keyboard / emoji / panel）+ 工具栏与联想
// ─────────────────────────────────────
const WX_EMOJI_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M8 14s1.5 2 4 2 4-2 4-2"></path><line x1="9" y1="9" x2="9.01" y2="9"></line><line x1="15" y1="9" x2="15.01" y2="9"></line></svg>';
const WX_KEYBOARD_ICON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2.5"></rect><line x1="6" y1="9" x2="6.01" y2="9"></line><line x1="10" y1="9" x2="10.01" y2="9"></line><line x1="14" y1="9" x2="14.01" y2="9"></line><line x1="18" y1="9" x2="18.01" y2="9"></line><line x1="6" y1="13" x2="6.01" y2="13"></line><line x1="10" y1="13" x2="10.01" y2="13"></line><line x1="14" y1="13" x2="14.01" y2="13"></line><line x1="18" y1="13" x2="18.01" y2="13"></line><line x1="8" y1="17" x2="16" y2="17"></line></svg>';

function saveChatCursor() {
    if (!chatInput) return;
    const len = chatInput.value.length;
    const s = typeof chatInput.selectionStart === 'number' ? chatInput.selectionStart : len;
    const e = typeof chatInput.selectionEnd === 'number' ? chatInput.selectionEnd : len;
    savedChatSelection = { start: Math.min(s, len), end: Math.min(e, len) };
}

function updateEmojiToggleIcon(isEmojiOpen) {
    if (!toolbarEmojiBtn) return;
    const mode = isEmojiOpen ? 'keyboard' : 'emoji';
    if (toolbarEmojiBtn.dataset.wxMode === mode) return;
    toolbarEmojiBtn.dataset.wxMode = mode;
    toolbarEmojiBtn.title = isEmojiOpen ? '切换键盘' : '表情';
    toolbarEmojiBtn.setAttribute('aria-label', isEmojiOpen ? '切换键盘' : '表情');
    toolbarEmojiBtn.innerHTML = isEmojiOpen ? WX_KEYBOARD_ICON_SVG : WX_EMOJI_ICON_SVG;
}

function syncWxChatStateClasses() {
    if (!chatPanel) return;
    const isEmoji = chatInputMode === 'emoji' && chatEmojiPanel && !chatEmojiPanel.classList.contains('hidden');
    const isMore = chatInputMode === 'more';
    const isPanel = chatInputMode === 'panel';
    const isKb = !isEmoji && !isMore && !isPanel && (chatInputMode === 'keyboard' || isSoftKeyboardLikelyOpen());
    chatPanel.classList.toggle('wx-emoji-open', isEmoji);
    chatPanel.classList.toggle('wx-more-open', isMore);
    chatPanel.classList.toggle('wx-kb-open', isKb);
    if (wxMoreBtn) wxMoreBtn.classList.toggle('active', isMore);
    updateEmojiToggleIcon(isEmoji);
}

// 面板互斥：打开一个面板时关闭其他
function closeChatPanels(except) {
    if (except !== 'emoji') {
        chatEmojiPanel.classList.add('hidden');
        if (chatInputMode === 'emoji') chatInputMode = isChatInputActive() ? 'keyboard' : 'idle';
        updateEmojiToggleIcon(false);
    }
    if (except !== 'more' && chatInputMode === 'more') {
        chatInputMode = isChatInputActive() ? 'keyboard' : 'idle';
    }
    if (except !== 'at') {
        chatAtPanel.classList.add('hidden');
        liveAtRange = null;
    }
    if (except !== 'schedule') chatSchedulePanel.classList.add('hidden');
    if (except !== 'format' && formatPanelEl) formatPanelEl.classList.add('hidden');
    syncWxChatStateClasses();
}

function armWxDockTransition(durationMs = 450) {
    wxTransitionUntil = Date.now() + durationMs;
    clearTimeout(wxTransitionTimer);
    wxTransitionTimer = setTimeout(() => {
        wxTransitionUntil = 0;
        if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
    }, durationMs + 20);
}

function setChatInputMode(nextMode, options = {}) {
    const isMobileLayout = window.innerWidth <= 1024;
    const prevMode = chatInputMode;
    const wasDockActive = (prevMode === 'keyboard' || prevMode === 'emoji' || prevMode === 'more' || prevMode === 'panel' || isSoftKeyboardLikelyOpen());

    if (nextMode === 'emoji') {
        wxNearBottomAnchor = isChatNearBottom(120);
        lastManualShrinkAt = 0;
        clearTimeout(wxBehindKbTimer);
        saveChatCursor();
        if (isMobileLayout && wasDockActive) armWxDockTransition(480);
        chatInputMode = 'emoji';
        closeChatPanels('emoji');
        chatEmojiPanel.classList.remove('hidden');
        updateEmojiToggleIcon(true);
        updateSendBtnState();
        // 先锁定统一底部槽位并渲染表情，再 blur 收起软键盘 → 输入栏 0px 跳动！
        syncDuoPortraitChatMode();
        if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
        if (isMobileLayout && document.activeElement === chatInput) {
            chatInput.blur();
        }
        if (wxNearBottomAnchor && chatMessages) {
            chatMessages.scrollTop = chatMessages.scrollHeight;
            requestAnimationFrame(() => {
                if (chatMessages) chatMessages.scrollTop = chatMessages.scrollHeight;
            });
        }
        return;
    }
    if (nextMode === 'more') {
        wxNearBottomAnchor = isChatNearBottom(120);
        lastManualShrinkAt = 0;
        clearTimeout(wxBehindKbTimer);
        saveChatCursor();
        if (isMobileLayout && wasDockActive) armWxDockTransition(480);
        chatInputMode = 'more';
        closeChatPanels('more');
        if (chatToolbar) chatToolbar.classList.remove('hidden');
        syncDuoPortraitChatMode();
        if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
        if (isMobileLayout && document.activeElement === chatInput) {
            chatInput.blur();
        }
        if (wxNearBottomAnchor && chatMessages) {
            chatMessages.scrollTop = chatMessages.scrollHeight;
        }
        return;
    }
    if (nextMode === 'keyboard') {
        wxNearBottomAnchor = isChatNearBottom(120);
        lastManualShrinkAt = 0;
        const fromDock = isMobileLayout && (prevMode === 'emoji' || prevMode === 'more' || prevMode === 'panel');
        if (isMobileLayout && wasDockActive) armWxDockTransition(480);
        chatInputMode = 'keyboard';
        clearTimeout(wxBehindKbTimer);
        if (fromDock && isIOS()) {
            // 真机 iOS：表情/⊕ → 键盘过渡期间先保留底部面板绘制在上升键盘背后，彻底消除黑屏闪烁！
            updateEmojiToggleIcon(false);
            if (wxMoreBtn) wxMoreBtn.classList.remove('active');
            wxBehindKbTimer = setTimeout(() => {
                if (chatInputMode === 'keyboard') {
                    closeChatPanels();
                }
            }, 340);
        } else {
            closeChatPanels();
        }
        // 关键：必须在用户点击手势内同步调用 focus({ preventScroll: true })，iOS Safari 才会 100% 弹出系统软键盘！
        if (options.focusInput && chatInput) {
            try { chatInput.focus({ preventScroll: true }); } catch (e) { chatInput.focus(); }
            const len = chatInput.value.length;
            const pos = Math.min(savedChatSelection.end ?? len, len);
            try { chatInput.setSelectionRange(pos, pos); } catch (e) {}
        }
        syncDuoPortraitChatMode();
        if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
        return;
    }
    if (nextMode === 'panel') {
        const target = options.panelName || '';
        if (isMobileLayout && wasDockActive) armWxDockTransition(450);
        chatInputMode = 'panel';
        closeChatPanels(target);
        if (isMobileLayout && target !== 'at' && document.activeElement === chatInput) {
            chatInput.blur();
        }
        syncDuoPortraitChatMode();
        if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
        return;
    }
    // idle：收起软键盘与所有底部面板，槽位平滑缩回安全区
    wxTransitionUntil = 0;
    clearTimeout(wxTransitionTimer);
    chatInputMode = 'idle';
    closeChatPanels();
    if (options.blurInput !== false && isChatInputActive()) {
        document.activeElement.blur();
    }
    syncDuoPortraitChatMode();
    if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
}

// 光标处插入文本（textarea 通用；微信表情态 keepBlur=true 严禁重新唤起系统软键盘）
function insertAtCursor(text, replaceRange = null, options = {}) {
    const keepBlur = Boolean(options && options.keepBlur);
    const len = chatInput.value.length;
    let start;
    let end;
    if (replaceRange) {
        start = replaceRange.start;
        end = replaceRange.end;
    } else if (keepBlur) {
        start = Math.min(savedChatSelection.start, len);
        end = Math.min(savedChatSelection.end, len);
    } else {
        start = typeof chatInput.selectionStart === 'number' ? chatInput.selectionStart : len;
        end = typeof chatInput.selectionEnd === 'number' ? chatInput.selectionEnd : len;
    }
    const val = chatInput.value;
    chatInput.value = val.slice(0, start) + text + val.slice(end);
    const newPos = start + text.length;
    savedChatSelection = { start: newPos, end: newPos };
    if (!keepBlur) {
        chatInput.focus();
        try { chatInput.setSelectionRange(newPos, newPos); } catch (e) {}
    } else {
        try { chatInput.setSelectionRange(newPos, newPos); } catch (e) {}
    }
    autoResizeChatInput();
}

// 微信退格删除：按字素簇（Grapheme）准确删掉光标前一个完整 Emoji 或字符
function deleteEmojiBeforeCursor() {
    if (!chatInput || !chatInput.value) return;
    const val = chatInput.value;
    const len = val.length;
    const isFocused = document.activeElement === chatInput;
    let start = isFocused ? chatInput.selectionStart : Math.min(savedChatSelection.start, len);
    let end = isFocused ? chatInput.selectionEnd : Math.min(savedChatSelection.end, len);
    if (start !== end) {
        chatInput.value = val.slice(0, start) + val.slice(end);
        savedChatSelection = { start, end: start };
    } else if (start > 0) {
        const before = val.slice(0, start);
        let prevLen = 1;
        if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
            const segs = Array.from(new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }).segment(before));
            if (segs.length > 0) prevLen = segs[segs.length - 1].segment.length;
        } else {
            const chars = Array.from(before);
            if (chars.length > 0) prevLen = chars[chars.length - 1].length;
        }
        const newPos = Math.max(0, start - prevLen);
        chatInput.value = val.slice(0, newPos) + val.slice(end);
        savedChatSelection = { start: newPos, end: newPos };
    }
    try { chatInput.setSelectionRange(savedChatSelection.start, savedChatSelection.end); } catch (e) {}
    autoResizeChatInput();
}

// textarea 自动伸缩（尊重手动展开态 .expanded，并同步清空按钮与发送按钮空态）
function autoResizeChatInput() {
    if (chatInput.classList.contains('expanded')) {
        chatInput.style.height = '120px';
    } else {
        chatInput.style.height = 'auto';
        chatInput.style.height = Math.min(chatInput.scrollHeight, 140) + 'px';
    }
    if (toolbarClearBtn) toolbarClearBtn.style.display = chatInput.value.trim() ? '' : 'none';
    updateSendBtnState();
}

// v3.1.0: 键入 @ 时自动弹出并实时过滤频道成员（排除自己）
function detectLiveAtQuery() {
    if (!currentChannel || !chatInput) return;
    const pos = chatInput.selectionStart;
    if (pos !== chatInput.selectionEnd) return;
    const before = chatInput.value.slice(0, pos);
    const m = before.match(/(^|\s)@([^\s@]{0,20})$/);
    if (m) {
        const keyword = m[2] || '';
        const atStart = pos - keyword.length - 1;
        liveAtRange = { start: atStart, end: pos };
        const count = buildAtPanel(keyword);
        if (count > 0) {
            closeChatPanels('at');
            chatAtPanel.classList.remove('hidden');
        } else {
            chatAtPanel.classList.add('hidden');
        }
    } else if (liveAtRange) {
        liveAtRange = null;
        chatAtPanel.classList.add('hidden');
    }
}

chatInput.addEventListener('input', () => {
    saveChatCursor();
    autoResizeChatInput();
    detectLiveAtQuery();
});
['keyup', 'select', 'blur'].forEach((ev) => chatInput.addEventListener(ev, saveChatCursor));
chatInput.addEventListener('click', () => {
    saveChatCursor();
    detectLiveAtQuery();
});
// 微信核心：表情 / ⊕ 更多面板打开时点输入框，锁定统一槽位高度无缝切回系统键盘（仅在非 keyboard 态触发，避免重复关闭背后过渡面板）
chatInput.addEventListener('focus', () => {
    wxNearBottomAnchor = isChatNearBottom(120);
    lastManualShrinkAt = 0;
    if (chatInputMode === 'emoji' || chatInputMode === 'more' || chatInputMode === 'panel') {
        setChatInputMode('keyboard', { focusInput: false });
    } else if (chatInputMode !== 'keyboard') {
        chatInputMode = 'keyboard';
        syncWxChatStateClasses();
    }
});

// ① 微信同款表情面板（最近使用记忆 + 高频表情宫格 + 右下角悬浮退格/发送双键）
function loadRecentEmojis() {
    try {
        const arr = JSON.parse(localStorage.getItem(RECENT_EMOJIS_KEY) || '[]');
        return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x.length > 0).slice(0, 16) : [];
    } catch (e) {
        return [];
    }
}

function recordRecentEmoji(emoji) {
    try {
        const prev = loadRecentEmojis().filter((x) => x !== emoji);
        prev.unshift(emoji);
        localStorage.setItem(RECENT_EMOJIS_KEY, JSON.stringify(prev.slice(0, 16)));
    } catch (e) {}
}

function createEmojiCellButton(emoji) {
    const btn = document.createElement('button');
    btn.className = 'emoji-cell';
    btn.type = 'button';
    btn.textContent = emoji;
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const mobileWx = window.innerWidth <= 1024;
        insertAtCursor(emoji, null, { keepBlur: mobileWx });
        recordRecentEmoji(emoji);
        renderRecentEmojiSection();
    });
    return btn;
}

function renderRecentEmojiSection() {
    const sec = document.getElementById('wxRecentEmojiSection');
    const grid = document.getElementById('wxRecentEmojiGrid');
    if (!sec || !grid) return;
    const recent = loadRecentEmojis();
    if (recent.length === 0) {
        sec.style.display = 'none';
        grid.innerHTML = '';
        return;
    }
    sec.style.display = '';
    grid.innerHTML = '';
    recent.forEach((emoji) => grid.appendChild(createEmojiCellButton(emoji)));
}

function buildEmojiPanel() {
    chatEmojiPanel.innerHTML = '';

    const scrollWrap = document.createElement('div');
    scrollWrap.className = 'wx-emoji-scroll';

    // 最近使用分区
    const recentSec = document.createElement('div');
    recentSec.className = 'wx-emoji-section';
    recentSec.id = 'wxRecentEmojiSection';
    const recentTitle = document.createElement('div');
    recentTitle.className = 'wx-emoji-section-title';
    recentTitle.textContent = '最近使用';
    const recentGrid = document.createElement('div');
    recentGrid.className = 'wx-emoji-grid';
    recentGrid.id = 'wxRecentEmojiGrid';
    recentSec.appendChild(recentTitle);
    recentSec.appendChild(recentGrid);
    scrollWrap.appendChild(recentSec);

    // 所有表情分区
    const allSec = document.createElement('div');
    allSec.className = 'wx-emoji-section';
    const allTitle = document.createElement('div');
    allTitle.className = 'wx-emoji-section-title';
    allTitle.textContent = '所有表情';
    const allGrid = document.createElement('div');
    allGrid.className = 'wx-emoji-grid';
    CHAT_EMOJIS.forEach((emoji) => allGrid.appendChild(createEmojiCellButton(emoji)));
    allSec.appendChild(allTitle);
    allSec.appendChild(allGrid);
    scrollWrap.appendChild(allSec);

    chatEmojiPanel.appendChild(scrollWrap);

    // 右下角微信悬浮「退格 + 发送」双键
    const floatBar = document.createElement('div');
    floatBar.className = 'wx-emoji-floating-actions';

    const bsBtn = document.createElement('button');
    bsBtn.id = 'emojiBackspaceBtn';
    bsBtn.className = 'wx-emoji-backspace-btn is-empty';
    bsBtn.type = 'button';
    bsBtn.title = '删除';
    bsBtn.setAttribute('aria-label', '删除');
    bsBtn.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 4H8l-7 8 7 8h13a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2z"></path><line x1="18" y1="9" x2="12" y2="15"></line><line x1="12" y1="9" x2="18" y2="15"></line></svg>';

    let bsHoldTimer = null;
    let bsRepeatTimer = null;
    let bsDidRepeat = false;
    const stopBsHold = () => {
        clearTimeout(bsHoldTimer);
        clearInterval(bsRepeatTimer);
        bsHoldTimer = null;
        bsRepeatTimer = null;
    };
    bsBtn.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        bsDidRepeat = false;
        stopBsHold();
        bsHoldTimer = setTimeout(() => {
            bsDidRepeat = true;
            deleteEmojiBeforeCursor();
            bsRepeatTimer = setInterval(deleteEmojiBeforeCursor, 80);
        }, 380);
    });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => bsBtn.addEventListener(ev, stopBsHold));
    bsBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (bsDidRepeat) {
            bsDidRepeat = false;
            return;
        }
        deleteEmojiBeforeCursor();
    });

    const sendBtn = document.createElement('button');
    sendBtn.id = 'emojiSendBtn';
    sendBtn.className = 'wx-emoji-send-btn is-empty';
    sendBtn.type = 'button';
    sendBtn.textContent = '发送';
    sendBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        sendChatMessage();
    });

    floatBar.appendChild(bsBtn);
    floatBar.appendChild(sendBtn);
    chatEmojiPanel.appendChild(floatBar);

    renderRecentEmojiSection();
    updateSendBtnState();
}
buildEmojiPanel();

// 微信同款「笑脸 ⇄ 键盘」双态切换：
// touchstart 瞬间即锁高底部槽位，touchend 同步完成切换（免疫 iOS 键盘弹出态首点吞 click）
toolbarEmojiBtn.addEventListener('mousedown', (e) => {
    e.preventDefault();
    saveChatCursor();
});
bindInstantTap(toolbarEmojiBtn, () => {
    const isCurrentlyEmoji = (chatInputMode === 'emoji' && !chatEmojiPanel.classList.contains('hidden'));
    if (isCurrentlyEmoji) {
        if (window.innerWidth <= 1024) {
            setChatInputMode('keyboard', { focusInput: true });
        } else {
            setChatInputMode('idle', { blurInput: false });
        }
    } else {
        setChatInputMode('emoji');
    }
}, {
    onTouchStart: () => {
        saveChatCursor();
        if (window.innerWidth <= 1024 && (chatInputMode === 'keyboard' || chatInputMode === 'emoji' || chatInputMode === 'more' || isSoftKeyboardLikelyOpen())) {
            armWxDockTransition(520);
        }
    }
});

// 微信同款「⊕ 更多九宫格」按钮（touchstart 锁槽位 + touchend 瞬时触发，与键盘、表情 0px 跳动切换）
if (wxMoreBtn) {
    wxMoreBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        saveChatCursor();
    });
    bindInstantTap(wxMoreBtn, () => {
        if (chatInputMode === 'more') {
            setChatInputMode('keyboard', { focusInput: true });
        } else {
            setChatInputMode('more');
        }
    }, {
        onTouchStart: () => {
            saveChatCursor();
            if (window.innerWidth <= 1024 && (chatInputMode === 'keyboard' || chatInputMode === 'emoji' || chatInputMode === 'more' || isSoftKeyboardLikelyOpen())) {
                armWxDockTransition(520);
            }
        }
    });
}

// ② @ 提及联想（排除自己 + 支持按输入关键词实时过滤）
function buildAtPanel(filterKeyword = '') {
    chatAtPanel.innerHTML = '';
    const kw = (filterKeyword || '').trim().toLowerCase();
    const names = new Set();
    if (currentChannel && currentChannel.users) {
        currentChannel.users.forEach(u => {
            if (u && u !== userName) names.add(u);
        });
    }
    const matched = Array.from(names).filter(name => !kw || name.toLowerCase().includes(kw));
    if (matched.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'at-empty';
        empty.textContent = kw ? '没有匹配的频道成员' : '频道内暂无其他成员可 @';
        chatAtPanel.appendChild(empty);
        return 0;
    }
    matched.forEach(name => {
        const item = document.createElement('div');
        item.className = 'at-item';
        const avatar = document.createElement('span');
        avatar.className = 'at-avatar';
        avatar.textContent = name.charAt(0).toUpperCase();
        const label = document.createElement('span');
        label.textContent = name;
        item.appendChild(avatar);
        item.appendChild(label);
        item.addEventListener('click', () => {
            const range = liveAtRange;
            liveAtRange = null;
            insertAtCursor('@' + name + ' ', range);
            chatAtPanel.classList.add('hidden');
        });
        chatAtPanel.appendChild(item);
    });
    return matched.length;
}
toolbarAtBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    liveAtRange = null;
    buildAtPanel('');
    const willOpen = chatAtPanel.classList.contains('hidden');
    closeChatPanels();
    if (willOpen) chatAtPanel.classList.remove('hidden');
    requestMentionPermission(); // M71: 用户手势中请求通知权限（v2.66）
});

// ③ 文字格式面板（粗体/斜体/删除线/行内代码 — 发送后已支持真实 Markdown 渲染）
function buildFormatPanel() {
    if (formatPanelEl) { formatPanelEl.remove(); }
    formatPanelEl = document.createElement('div');
    formatPanelEl.className = 'chat-format-panel hidden';
    const formats = [
        { label: '粗体', sym: '**' },
        { label: '斜体', sym: '*' },
        { label: '删除线', sym: '~~' },
        { label: '行内代码', sym: '`' }
    ];
    formats.forEach(f => {
        const btn = document.createElement('button');
        btn.className = 'format-btn';
        btn.type = 'button';
        btn.textContent = f.label;
        btn.addEventListener('click', () => {
            const start = chatInput.selectionStart;
            const end = chatInput.selectionEnd;
            const selected = chatInput.value.slice(start, end) || '文字';
            let wrapped = f.sym + selected + f.sym;
            if (selected.startsWith(f.sym) && selected.endsWith(f.sym) && selected.length > f.sym.length * 2) {
                wrapped = selected.slice(f.sym.length, -f.sym.length);
            }
            chatInput.value = chatInput.value.slice(0, start) + wrapped + chatInput.value.slice(end);
            chatInput.selectionStart = chatInput.selectionEnd = start + wrapped.length;
            chatInput.focus();
            autoResizeChatInput();
            formatPanelEl.classList.add('hidden');
        });
        formatPanelEl.appendChild(btn);
    });
    if (wxBottomDock) {
        wxBottomDock.appendChild(formatPanelEl);
    } else {
        chatToolbar.parentNode.insertBefore(formatPanelEl, chatToolbar.nextSibling);
    }
}
buildFormatPanel();
toolbarFormatBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = formatPanelEl.classList.contains('hidden');
    if (willOpen) {
        setChatInputMode('panel', { panelName: 'format' });
        formatPanelEl.classList.remove('hidden');
    } else {
        setChatInputMode('idle', { blurInput: false });
    }
});

// ④ 清空输入（一键清空 + 轻提示，不再弹原生 confirm）
toolbarClearBtn.addEventListener('click', () => {
    if (chatInput.value.trim()) {
        chatInput.value = '';
        chatInput.classList.remove('expanded');
        if (toolbarExpandBtn) toolbarExpandBtn.classList.remove('active');
        autoResizeChatInput();
        chatInput.focus();
        showChatToast('已清空输入', 'info', 1600);
    } else {
        chatInput.focus();
    }
});

// ⑤ 定时发送面板（去原生 confirm/alert，增加可见定时胶囊条）
toolbarScheduleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const willOpen = chatSchedulePanel.classList.contains('hidden');
    if (willOpen) {
        setChatInputMode('panel', { panelName: 'schedule' });
        chatSchedulePanel.classList.remove('hidden');
    } else {
        setChatInputMode('idle', { blurInput: false });
    }
});
chatSchedulePanel.querySelectorAll('.schedule-preset').forEach(el => {
    el.addEventListener('click', () => {
        const min = parseInt(el.dataset.min, 10);
        scheduleChatSend(min * 60 * 1000);
    });
});
scheduleCustomBtn.addEventListener('click', () => {
    const min = parseInt(scheduleCustomMin.value, 10);
    if (min && min > 0) {
        scheduleChatSend(min * 60 * 1000);
    } else {
        showChatToast('请输入大于 0 的分钟数', 'error', 2000);
    }
});

// 定时发送：交给服务端延迟投递（页面关闭/断开也存活）
let scheduledMessage = null;
function scheduleChatSend(delayMs) {
    const message = chatInput.value.trim();
    if (!currentChannel) { showChatToast('请先加入频道', 'error'); return; }
    if (!message && pendingImages.length === 0) { showChatToast('请先输入要定时发送的内容', 'error'); return; }
    const targetAt = Date.now() + delayMs;
    const timeStr = new Date(targetAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    scheduledMessage = {
        text: message,
        images: pendingImages.slice(),
        channelId: currentChannel.id
    };
    if (message) {
        socket.emit('schedule-message', {
            message: message,
            type: 'text',
            delayMs: delayMs
        });
    }
    scheduledMessage.images.forEach(img => {
        socket.emit('schedule-message', {
            message: img.dataUrl,
            type: img.type || 'image',
            fileName: img.fileName,
            delayMs: delayMs
        });
    });
    const preview = message || `[附件 ×${scheduledMessage.images.length}]`;
    activeScheduledItems.push({ at: targetAt, preview });
    renderScheduledBar();
    setTimeout(renderScheduledBar, delayMs + 1200);
    showChatToast(`已登记定时发送（${timeStr}）`, 'ok', 2600);

    chatInput.value = '';
    chatInput.classList.remove('expanded');
    if (toolbarExpandBtn) toolbarExpandBtn.classList.remove('active');
    pendingImages = [];
    clearImagePreview();
    autoResizeChatInput();
    chatSchedulePanel.classList.add('hidden');
    scheduledMessage = null;
}

socket.on('schedule-confirmed', (data) => {
    if (!data || !data.at) return;
    const minLeft = Math.max(1, Math.round((data.at - Date.now()) / 60000));
    showChatToast(`消息将在约 ${minLeft} 分钟后自动发送`, 'ok', 2600);
});

// ⑥ 展开输入框（与 autoResizeChatInput 协同，使用中性灰激活态）
toolbarExpandBtn.addEventListener('click', () => {
    const expanded = chatInput.classList.toggle('expanded');
    toolbarExpandBtn.classList.toggle('active', expanded);
    toolbarExpandBtn.style.color = '';
    autoResizeChatInput();
    chatInput.focus();
});

// 点击空白处关闭所有面板（排除单行输入栏与底部槽位，保证连发与无缝切换不意外收起）
document.addEventListener('click', (e) => {
    if (!e.target.closest('.chat-toolbar') && !e.target.closest('.chat-emoji-panel') &&
        !e.target.closest('.chat-at-panel') && !e.target.closest('.chat-schedule-panel') &&
        !e.target.closest('.chat-format-panel') && !e.target.closest('#chatInput') &&
        !e.target.closest('#wxComposerBar') && !e.target.closest('#chatSendBtn') &&
        !e.target.closest('#wxMoreBtn') && !e.target.closest('#toolbarEmojiBtn') &&
        !e.target.closest('#wxBottomDock')) {
        if (chatInputMode === 'emoji' || chatInputMode === 'more' || chatInputMode === 'panel') {
            setChatInputMode('idle', { blurInput: false });
        } else {
            closeChatPanels();
        }
    }
});

// ─────────────────────────────────────
// v3.5.1: 微信同款画面滚动、滑动收键盘/表情/更多 & Safari 防漂移守护
// ─────────────────────────────────────
(function initWeChatChatScrollAndGestures() {
    if (!chatMessages || !chatPanel) return;
    let touchStartX = 0;
    let touchStartY = 0;
    let dismissedInSwipe = false;

    const isInputOrDockOpen = () => {
        return chatInputMode === 'emoji'
            || chatInputMode === 'more'
            || chatInputMode === 'panel'
            || chatInputMode === 'keyboard'
            || isChatInputActive()
            || (chatEmojiPanel && !chatEmojiPanel.classList.contains('hidden'))
            || isSoftKeyboardLikelyOpen();
    };

    // 1. 滑动历史聊天记录（>12px）自动收起键盘 / 微信表情 / ⊕ 更多面板
    chatMessages.addEventListener('touchstart', (e) => {
        if (!e.touches || !e.touches[0]) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        dismissedInSwipe = false;
    }, { passive: true });

    chatMessages.addEventListener('touchmove', (e) => {
        if (dismissedInSwipe || !e.touches || !e.touches[0]) return;
        if (window.innerWidth > 1024) return;
        const dy = Math.abs(e.touches[0].clientY - touchStartY);
        const dx = Math.abs(e.touches[0].clientX - touchStartX);
        if (dy > 12 && dy >= dx && isInputOrDockOpen()) {
            dismissedInSwipe = true;
            setChatInputMode('idle', { blurInput: true });
        }
    }, { passive: true });

    // 2. 轻点聊天记录空白处收起键盘 / 表情 / ⊕ 更多面板
    chatMessages.addEventListener('click', (e) => {
        if (window.innerWidth > 1024) return;
        if (e.target.closest('a, button, img, video, .chat-msg-actions')) return;
        const sel = window.getSelection ? window.getSelection().toString() : '';
        if (sel) return;
        if (isInputOrDockOpen()) {
            setChatInputMode('idle', { blurInput: true });
        }
    });

    // 3. 拦截顶栏/输入栏空白处的明显拖拽（>10px），严禁拦截任何按钮的微颤轻点（防止 iOS 取消 click）
    let chromeStartX = 0;
    let chromeStartY = 0;
    const onChromeTouchStart = (e) => {
        if (!e.touches || !e.touches[0]) return;
        chromeStartX = e.touches[0].clientX;
        chromeStartY = e.touches[0].clientY;
    };
    const blockChromeViewportDrift = (e) => {
        if (window.innerWidth > 1024 || !chatPanel.classList.contains('mobile-expanded')) return;
        if (e.target.closest('button, a, input, textarea, [role="button"], #chatInput, .wx-emoji-scroll, .chat-toolbar, .chat-at-panel, .chat-schedule-panel, .chat-preview-area')) {
            return;
        }
        if (e.touches && e.touches[0]) {
            const dist = Math.hypot(e.touches[0].clientX - chromeStartX, e.touches[0].clientY - chromeStartY);
            if (dist < 10) return;
        }
        e.preventDefault();
    };
    const headerEl = chatPanel.querySelector('.chat-header');
    const inputAreaEl = chatPanel.querySelector('.chat-input-area');
    if (headerEl) {
        headerEl.addEventListener('touchstart', onChromeTouchStart, { passive: true });
        headerEl.addEventListener('touchmove', blockChromeViewportDrift, { passive: false });
    }
    if (inputAreaEl) {
        inputAreaEl.addEventListener('touchstart', onChromeTouchStart, { passive: true });
        inputAreaEl.addEventListener('touchmove', blockChromeViewportDrift, { passive: false });
    }
})();

// 初始化发送按钮状态
updateSendBtnState();

// iOS 兼容的文件选择：使用视觉隐藏而非 display:none，避免移动端拦截 click()
function createFileInput() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*,video/*';
    input.className = 'chat-file-input-native';
    input.addEventListener('change', handleChatFile);
    return input;
}

let currentFileInput = null;
let lastFilePickerAt = 0;

function openChatFilePicker(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    if (!currentChannel) {
        showAlert('请先加入频道');
        return;
    }

    // touchend 后部分移动浏览器还会补发 click，短时间内忽略重复触发
    const now = Date.now();
    if (now - lastFilePickerAt < 700) return;
    lastFilePickerAt = now;

    if (!currentFileInput || !document.body.contains(currentFileInput)) {
        currentFileInput = createFileInput();
        document.body.appendChild(currentFileInput);
    }
    currentFileInput.value = '';
    currentFileInput.click();
}

chatFileBtn.addEventListener('click', openChatFilePicker);
chatFileBtn.addEventListener('touchend', openChatFilePicker, { passive: false });

function initResizeHandles() {
    const sidebarHandle = document.getElementById('sidebarResizeHandle');
    const chatHandle = document.getElementById('chatResizeHandle');
    let isResizing = false;
    let currentHandle = null;
    let startX = 0;
    let startWidth = 0;
    
    // 隐藏阈值：拖到这个宽度以下就隐藏面板
    const HIDE_THRESHOLD = 80;
    // 边缘滑动检测区域宽度
    const EDGE_SWIPE_ZONE = 20;
    
    const startResize = (handle, e) => {
        isResizing = true;
        currentHandle = handle;
        startX = e.clientX || (e.touches && e.touches[0].clientX) || 0;
        
        if (handle === sidebarHandle) {
            startWidth = sidebar.offsetWidth;
        } else if (handle === chatHandle) {
            startWidth = chatPanel.offsetWidth;
        }
        
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
        e.preventDefault();
    };
    
    const stopResize = () => {
        if (!isResizing) return;
        
        // 检查是否需要隐藏面板
        if (currentHandle === sidebarHandle && sidebar.offsetWidth < HIDE_THRESHOLD) {
            sidebar.style.width = '0px';
            sidebar.style.minWidth = '0px';
            sidebar.style.opacity = '0';
            sidebar.style.overflow = 'hidden';
            sidebar.classList.add('closed');
            sidebar.classList.remove('open');
        } else if (currentHandle === chatHandle && chatPanel.offsetWidth < HIDE_THRESHOLD) {
            chatPanel.style.width = '0px';
            chatPanel.style.minWidth = '0px';
            chatPanel.style.opacity = '0';
            chatPanel.style.overflow = 'hidden';
            chatPanel.classList.add('hidden');
        }
        updateLandscapePanels();
        
        isResizing = false;
        currentHandle = null;
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
    };
    
    const doResize = (e) => {
        if (!isResizing || !currentHandle) return;
        
        const clientX = e.clientX || (e.touches && e.touches[0].clientX) || 0;
        
        if (currentHandle === sidebarHandle) {
            const newWidth = clientX;
            if (newWidth >= 0 && newWidth <= 400) {
                sidebar.style.width = newWidth + 'px';
                sidebar.style.minWidth = newWidth > 0 ? newWidth + 'px' : '0px';
                sidebar.style.opacity = newWidth > 0 ? '1' : '0';
                sidebar.style.overflow = newWidth > 0 ? 'visible' : 'hidden';
                if (newWidth > 0) sidebar.classList.remove('closed');
            }
        } else if (currentHandle === chatHandle) {
            const newWidth = window.innerWidth - clientX;
            if (newWidth >= 0 && newWidth <= 500) {
                chatPanel.style.width = newWidth + 'px';
                chatPanel.style.minWidth = newWidth > 0 ? newWidth + 'px' : '0px';
                chatPanel.style.opacity = newWidth > 0 ? '1' : '0';
                chatPanel.style.overflow = newWidth > 0 ? 'visible' : 'hidden';
                if (newWidth > 0) chatPanel.classList.remove('hidden');
            }
        }
    };
    
    // 鼠标事件
    if (sidebarHandle) {
        sidebarHandle.addEventListener('mousedown', (e) => startResize(sidebarHandle, e));
    }
    if (chatHandle) {
        chatHandle.addEventListener('mousedown', (e) => startResize(chatHandle, e));
    }
    document.addEventListener('mousemove', doResize);
    document.addEventListener('mouseup', stopResize);
    
    // 触摸事件（移动端）
    if (sidebarHandle) {
        sidebarHandle.addEventListener('touchstart', (e) => startResize(sidebarHandle, e), { passive: false });
    }
    if (chatHandle) {
        chatHandle.addEventListener('touchstart', (e) => startResize(chatHandle, e), { passive: false });
    }
    document.addEventListener('touchmove', doResize, { passive: false });
    document.addEventListener('touchend', stopResize);
    
    // 边缘滑动拉出面板
    let edgeSwipeStartX = 0;
    let edgeSwipeStartY = 0;
    let edgeSwipeLastX = 0;
    let edgeSwipeLastY = 0;
    let edgeSwipeActive = false;
    let edgeSwipeSide = null; // 'left' or 'right'
    const EDGE_SWIPE_MIN_DIST = 36;
    
    // BUGFIX: M20 横屏抽屉模式检测（v2.9）—
    // 抽屉模式下边缘滑动改为直接开关抽屉（transform class），不再调宽度
    const isDrawerMode = () => isDrawerLandscape();
    
    // 抽屉模式下侧边栏是否展开
    const isSidebarOpen = () => sidebar.classList.contains('open');
    // 抽屉模式下聊天面板是否展开
    const isChatOpen = () => chatPanel.classList.contains('mobile-expanded');
    
    document.addEventListener('touchstart', (e) => {
        const touch = e.touches[0];
        const isLandscape = window.matchMedia('(orientation: landscape)').matches;
        if (!isLandscape || !touch) return;
        // 严禁拦截按钮、底部胶囊、音量条、弹窗的触摸点击
        if (e.target && e.target.closest && e.target.closest('button, input, textarea, .main-controls, .more-menu, .modal, .volume-control')) return;
        
        if (isDrawerMode()) {
            // 抽屉模式：从左边缘滑动打开侧边栏（已关闭时）
            if (touch.clientX < EDGE_SWIPE_ZONE && !isSidebarOpen()) {
                edgeSwipeStartX = edgeSwipeLastX = touch.clientX;
                edgeSwipeStartY = edgeSwipeLastY = touch.clientY;
                edgeSwipeActive = true;
                edgeSwipeSide = 'left';
            }
            // 从右边缘滑动打开聊天（已关闭且已加入频道时）
            else if (touch.clientX > window.innerWidth - EDGE_SWIPE_ZONE && !isChatOpen() && currentChannel) {
                edgeSwipeStartX = edgeSwipeLastX = touch.clientX;
                edgeSwipeStartY = edgeSwipeLastY = touch.clientY;
                edgeSwipeActive = true;
                edgeSwipeSide = 'right';
            }
            return;
        }
        
        // 非抽屉模式：原有宽度逻辑
        if (touch.clientX < EDGE_SWIPE_ZONE && sidebar.offsetWidth === 0) {
            edgeSwipeStartX = edgeSwipeLastX = touch.clientX;
            edgeSwipeStartY = edgeSwipeLastY = touch.clientY;
            edgeSwipeActive = true;
            edgeSwipeSide = 'left';
        } else if (touch.clientX > window.innerWidth - EDGE_SWIPE_ZONE && chatPanel.offsetWidth === 0) {
            edgeSwipeStartX = edgeSwipeLastX = touch.clientX;
            edgeSwipeStartY = edgeSwipeLastY = touch.clientY;
            edgeSwipeActive = true;
            edgeSwipeSide = 'right';
        }
    }, { passive: true });
    
    document.addEventListener('touchmove', (e) => {
        if (!edgeSwipeActive) return;
        
        const touch = e.touches[0];
        if (!touch) return;
        edgeSwipeLastX = touch.clientX;
        edgeSwipeLastY = touch.clientY;
        const deltaX = touch.clientX - edgeSwipeStartX;
        const deltaY = touch.clientY - edgeSwipeStartY;
        
        if (isDrawerMode()) {
            // 只有明确向内侧横向滑动时才阻断默认行为，绝不干扰垂直滚动或轻点
            const validHorizontal = Math.abs(deltaX) > Math.abs(deltaY) && (
                (edgeSwipeSide === 'left' && deltaX > 12) ||
                (edgeSwipeSide === 'right' && deltaX < -12)
            );
            if (validHorizontal) e.preventDefault();
            return;
        }
        
        if (edgeSwipeSide === 'left' && deltaX > 0) {
            const newWidth = Math.min(deltaX, 400);
            sidebar.style.width = newWidth + 'px';
            sidebar.style.minWidth = newWidth + 'px';
            sidebar.style.opacity = '1';
            sidebar.style.overflow = 'visible';
            sidebar.classList.remove('closed');
            e.preventDefault();
        } else if (edgeSwipeSide === 'right' && deltaX < 0) {
            const newWidth = Math.min(-deltaX, 500);
            chatPanel.style.width = newWidth + 'px';
            chatPanel.style.minWidth = newWidth + 'px';
            chatPanel.style.opacity = '1';
            chatPanel.style.overflow = 'visible';
            chatPanel.classList.remove('hidden');
            e.preventDefault();
        }
    }, { passive: false });
    
    document.addEventListener('touchend', () => {
        if (!edgeSwipeActive) { edgeSwipeSide = null; return; }
        
        if (isDrawerMode()) {
            const deltaX = edgeSwipeLastX - edgeSwipeStartX;
            const deltaY = edgeSwipeLastY - edgeSwipeStartY;
            const isHorizontal = Math.abs(deltaX) > Math.abs(deltaY);
            if (isHorizontal && edgeSwipeSide === 'left' && deltaX >= EDGE_SWIPE_MIN_DIST && !isSidebarOpen()) {
                toggleSidebar();
            } else if (isHorizontal && edgeSwipeSide === 'right' && deltaX <= -EDGE_SWIPE_MIN_DIST && !isChatOpen() && currentChannel) {
                expandMobileChat();
            }
            edgeSwipeActive = false;
            edgeSwipeSide = null;
            return;
        }
        
        // 非抽屉模式：原有阈值逻辑
        // 边缘滑动结束后：超过阈值则展开，否则收回
        if (edgeSwipeSide === 'left') {
            if (sidebar.offsetWidth < 80) {
                sidebar.style.width = '0px';
                sidebar.style.minWidth = '0px';
                sidebar.style.opacity = '0';
                sidebar.style.overflow = 'hidden';
                sidebar.classList.add('closed');
            } else {
                sidebar.classList.remove('closed');
            }
        } else if (edgeSwipeSide === 'right') {
            if (chatPanel.offsetWidth < 80) {
                chatPanel.style.width = '0px';
                chatPanel.style.minWidth = '0px';
                chatPanel.style.opacity = '0';
                chatPanel.style.overflow = 'hidden';
                chatPanel.classList.add('hidden');
            } else {
                chatPanel.classList.remove('hidden');
            }
        }
        
        edgeSwipeActive = false;
        edgeSwipeSide = null;
    });
}

initResizeHandles();

// 频道名拖拽手柄已下线，由上方 mobileShareHud 统一接管共享舞台与悬浮 HUD 显隐

// 旧版全屏 1s 自动隐藏 UI（initAutoHideUI）已下线：
// 避免其内联 controls.style.pointerEvents = 'none' 覆盖 CSS 并导致横屏/Duo 底部按钮失效。
// 共享画面下的悬浮 HUD 淡入/淡出由 mobileShareHud 统一管理。
(function ensureControlsInteractive() {
    const controls = document.querySelector('.main-controls');
    if (controls) {
        controls.style.opacity = '';
        controls.style.pointerEvents = '';
    }
})();

// 面板直接滑动缩放（在侧边栏/聊天面板上滑动）
function initPanelSwipeResize() {
    const isLandscape = () => window.matchMedia('(orientation: landscape)').matches;
    
    // BUGFIX: M20 横屏抽屉模式（v2.9）下禁用宽度滑动 —
    // 侧边栏/聊天面板改为 fixed 覆盖式抽屉，宽度固定，滑动改宽度会破坏布局。
    // BUGFIX: M37 原守卫只在初始化时判断一次（v2.33）—
    // 竖屏打开页面时 isLandscape()=false 不 return，事件照常绑定；
    // 之后旋转横屏进入抽屉模式，swipe 仍活跃 → 聊天面板往右拉被缩到 0 宽
    // + hidden class，且 expandMobileChat 不清 hidden → 聊天再也打不开。
    // 改为运行时检查：isDrawerMode 时 swipe 完全失效。
    const isDrawerMode = () => window.innerWidth <= 1024 && isLandscape();
    // M38: 抽屉模式下聊天面板允许拉动调整宽度，但限制最小宽度（v2.34）
    // 用户反馈 v2.33 禁得太彻底：横屏聊天框还是要能拉动（拉窄/拉宽）。
    // 方案: 抽屉模式下恢复 swipe，但宽度下限 150px —
    //   · 拉不到 <80 → 永不触发 touchend 的 hidden 逻辑（不再卡死）
    //   · expandMobileChat 清理兜底仍保留（M37）
    //   · 宽度由 CSS min-width(280px)/inline 控制，收起再展开时 expand 清空
    //     inline style → 回到默认 300px
    const DRAWER_CHAT_MIN_WIDTH = 150;
    
    // M38: 不再整体 return（v2.34）— 横屏抽屉模式也允许绑定 swipe，
    // 聊天面板可拉动（宽度下限保护），侧边栏抽屉模式由 touchstart 内禁用。
    // 原 M20/M37 的 `if (isDrawerMode()) return;` 会阻止横屏直接加载时的绑定。
    
    let swipeActive = false;
    let swipeTarget = null; // 'sidebar' or 'chat'
    let startX = 0;
    let startY = 0;
    let lastDeltaX = 0;
    let startWidth = 0;
    let directionLocked = false;
    let isHorizontal = false;
    const DIRECTION_THRESHOLD = 10; // 滑动多少像素后判断方向
    
    // 侧边栏左滑缩小
    sidebar.addEventListener('touchstart', (e) => {
        if (!isLandscape()) return;
        // M37: 运行时检查抽屉模式（旋转后进入抽屉模式时禁用 swipe）
        if (isDrawerMode()) return;
        if (sidebar.offsetWidth === 0) return;
        
        swipeActive = true;
        swipeTarget = 'sidebar';
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        startWidth = sidebar.offsetWidth;
        directionLocked = false;
        isHorizontal = false;
    }, { passive: true });
    
    // 聊天面板右滑缩小
    chatPanel.addEventListener('touchstart', (e) => {
        if (!isLandscape()) return;
        // M38: 抽屉模式下允许拉动（v2.34）— 用户要求保留聊天框拖动能力。
        // 不 return，宽度下限由 doResize 的 DRAWER_CHAT_MIN_WIDTH 保证。
        if (chatPanel.offsetWidth === 0) return;
        
        swipeActive = true;
        swipeTarget = 'chat';
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        lastDeltaX = 0;
        startWidth = chatPanel.offsetWidth;
        directionLocked = false;
        isHorizontal = false;
    }, { passive: true });
    
    document.addEventListener('touchmove', (e) => {
        if (!swipeActive || !swipeTarget) return;
        
        const currentX = e.touches[0].clientX;
        const currentY = e.touches[0].clientY;
        const deltaX = currentX - startX;
        const deltaY = currentY - startY;
        
        // 方向锁定：滑动超过阈值后判断方向
        if (!directionLocked) {
            if (Math.abs(deltaX) > DIRECTION_THRESHOLD || Math.abs(deltaY) > DIRECTION_THRESHOLD) {
                directionLocked = true;
                isHorizontal = Math.abs(deltaX) > Math.abs(deltaY);
            }
            return; // 等待方向确定
        }
        
        // 如果是垂直滑动，不处理（让浏览器处理滚动）
        if (!isHorizontal) return;
        
        if (swipeTarget === 'sidebar') {
            // 侧边栏：左滑缩小（deltaX < 0）
            const newWidth = Math.max(0, startWidth + deltaX);
            if (newWidth <= 400) {
                sidebar.style.width = newWidth + 'px';
                sidebar.style.minWidth = newWidth > 0 ? newWidth + 'px' : '0px';
                sidebar.style.opacity = newWidth > 0 ? '1' : '0';
                sidebar.style.overflow = newWidth > 0 ? 'visible' : 'hidden';
                if (newWidth > 0) sidebar.classList.remove('closed');
                e.preventDefault();
            }
        } else if (swipeTarget === 'chat') {
            if (isDrawerMode()) {
                // v3.1.0: 横屏右抽屉向右滑动不再把抽屉缩成 150px 细条，而是松手自然关闭抽屉
                lastDeltaX = deltaX;
                if (deltaX > 16) e.preventDefault();
            } else {
                const newWidth = Math.max(0, startWidth - deltaX);
                if (newWidth <= 500) {
                    chatPanel.style.width = newWidth + 'px';
                    chatPanel.style.minWidth = newWidth > 0 ? newWidth + 'px' : '0px';
                    chatPanel.style.opacity = newWidth > 0 ? '1' : '0';
                    chatPanel.style.overflow = newWidth > 0 ? 'visible' : 'hidden';
                    if (newWidth > 0) chatPanel.classList.remove('hidden');
                    e.preventDefault();
                }
            }
        }
    }, { passive: false });
    
    document.addEventListener('touchend', () => {
        if (!swipeActive) return;
        
        // 只有水平滑动时才检查是否需要完全隐藏/关闭
        if (isHorizontal) {
            if (swipeTarget === 'sidebar' && sidebar.offsetWidth < 80) {
                sidebar.style.width = '0px';
                sidebar.style.minWidth = '0px';
                sidebar.style.opacity = '0';
                sidebar.style.overflow = 'hidden';
                sidebar.classList.add('closed');
                sidebar.classList.remove('open');
            } else if (swipeTarget === 'chat') {
                if (isDrawerMode()) {
                    if (lastDeltaX >= 56 && chatPanel.classList.contains('mobile-expanded')) {
                        collapseMobileChat();
                    }
                } else if (chatPanel.offsetWidth < 80) {
                    chatPanel.style.width = '0px';
                    chatPanel.style.minWidth = '0px';
                    chatPanel.style.opacity = '0';
                    chatPanel.style.overflow = 'hidden';
                    chatPanel.classList.add('hidden');
                }
            }
        }
        updateLandscapePanels();
        
        swipeActive = false;
        swipeTarget = null;
        directionLocked = false;
        isHorizontal = false;
    });
}

initPanelSwipeResize();

function toggleSidebar() {
    sidebarOpen = !sidebarOpen;
    const isMobile = window.innerWidth <= 768;
    const isDrawerMode = isDrawerLandscape();
    // BUGFIX: M21 抽屉状态同步到控制栏（v2.10）
    const mainControls = document.querySelector('.main-controls');
    
    if (isMobile && !isDrawerMode) {
        if (sidebarOpen) {
            sidebar.classList.add('open');
            sidebar.classList.remove('closed');
            sidebarOverlay.classList.add('active');
        } else {
            sidebar.classList.remove('open');
            sidebar.classList.add('closed');
            sidebarOverlay.classList.remove('active');
        }
    } else {
        if (sidebarOpen) {
            sidebar.classList.remove('closed');
            sidebar.classList.add('open');
            // 窄横屏（Duo 外屏横 594×368 等，非双屏分段）：开左侧栏时自动收起右聊天抽屉避免互撞
            const segMode = document.documentElement.dataset.segments || 'single';
            if (isDrawerMode && window.innerWidth < 760 && segMode === 'single' && chatPanel.classList.contains('mobile-expanded')) {
                collapseMobileChat();
            }
            if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
        } else {
            sidebar.classList.remove('open');
            sidebar.classList.add('closed');
        }
        sidebarOverlay.classList.remove('active');
    }
    // 横屏抽屉模式：同步控制栏显隐状态
    if (isDrawerMode && mainControls) {
        if (sidebarOpen) {
            mainControls.classList.add('drawer-open');
        } else if (!chatPanel.classList.contains('mobile-expanded')) {
            mainControls.classList.remove('drawer-open');
        }
    }
    updateLandscapePanels();
}

function closeSidebar() {
    closeUserVolumePopover();
    if (isDrawerOrMobile() && (sidebarOpen || sidebar.classList.contains('open'))) {
        sidebarOpen = false;
        sidebar.classList.remove('open');
        sidebar.classList.add('closed');
        sidebarOverlay.classList.remove('active');
        const mainControls = document.querySelector('.main-controls');
        if (mainControls && !chatPanel.classList.contains('mobile-expanded')) {
            mainControls.classList.remove('drawer-open');
        }
        updateLandscapePanels();
    }
}

// BUGFIX: 横屏时侧边栏和聊天栏都完全隐藏则隐藏占位按钮区
function updateLandscapePanels() {
    const isLandscape = window.matchMedia('(orientation: landscape)').matches;
    if (!isDrawerOrMobile() || !isLandscape) {
        room.classList.remove('panels-hidden');
        return;
    }
    const isDrawerMode = isDrawerLandscape();
    let sidebarHidden, chatHidden;
    if (isDrawerMode) {
        sidebarHidden = !sidebar.classList.contains('open') || sidebar.classList.contains('closed');
        chatHidden = !chatPanel.classList.contains('mobile-expanded');
    } else {
        // 必须同时满足：class 标记 + 实际宽度为 0
        sidebarHidden = sidebar.classList.contains('closed') && sidebar.offsetWidth === 0;
        chatHidden = chatPanel.classList.contains('hidden') && chatPanel.offsetWidth === 0;
    }
    if (sidebarHidden && chatHidden) {
        room.classList.add('panels-hidden');
    } else {
        room.classList.remove('panels-hidden');
    }
}

function openModal(modal) {
    modal.classList.remove('hidden');
    const input = modal.querySelector('input');
    if (input) {
        setTimeout(() => input.focus(), 100);
    }
}

function closeModal(modal) {
    modal.classList.add('hidden');
    modal.querySelectorAll('input').forEach(input => { input.value = ''; });
}

function login() {
    const name = userNameInput.value.trim();
    if (!name) {
        showAlert('请输入用户名');
        return;
    }
    
    userName = name;
    saveState('username', name);
    updateUserMailUI(null);
    emitSocketLogin(userName);
    lobby.classList.add('hidden');
    room.classList.remove('hidden');
    room.classList.add('no-channel');
    syncSavedControlButtons();
    
    localAvatar.textContent = name.charAt(0).toUpperCase();
    localUserDisplay.textContent = name;
    
    if (mobileAvatar) {
        mobileAvatar.textContent = name.charAt(0).toUpperCase();
    }
    if (mobileUserName) {
        mobileUserName.textContent = name;
    }
    
    // M42: 邀请链接自动加入（v2.37）— URL 带 ?invite=TOKEN 时登录后验证并加入
    const inviteToken = new URLSearchParams(location.search).get('invite');
    if (inviteToken) {
        socket.emit('join-by-invite', inviteToken);
    }
    
    if (isDrawerOrMobile()) {
        sidebarOpen = false;
        sidebar.classList.add('closed');
        sidebar.classList.remove('open');
    } else {
        sidebarOpen = true;
        sidebar.classList.remove('closed');
        sidebar.classList.add('open');
    }
}

function logout() {
    leaveChannel();
    if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
    }
    
    // 清理 Web Audio API 资源（含 RNNoise WASM 内存释放）
    destroyMicProcessingNodes();
    if (audioContext && audioContext.state !== 'closed') { audioContext.close().catch(e => console.warn('[Audio] close:', e.message || e)); audioContext = null; rnnoiseWorkletLoadedCtx = null; }
    
    // 清理媒体状态
    audioTrack = null;
    localStream = null;
    screenStream = null;
    screenSharing = false;
    selfScreenPreviewEnabled = false;
    audioEnabled = false;
    denoiseEnabled = true;
    viewingScreenOf = null;
    currentScreenSharer = null;
    userName = null;
    updateUserMailUI(null);
    
    // 清理聊天状态
    clearChatMessages();
    
    // 重置按钮
    toggleScreenShareBtn.classList.remove('screen-active');
    if (toggleDenoiseBtn) toggleDenoiseBtn.classList.add('active');
    updateAudioButtons();
    updateVideoButton();
    
    // 切换到登录页
    room.classList.add('hidden');
    lobby.classList.remove('hidden');
    userNameInput.value = '';
    // BUGFIX: B6 清除 localStorage 缓存的用户名，防止刷新页面后自动登录绕过 lobby
    saveState('username', '');
    
    if (isDrawerOrMobile()) {
        sidebarOpen = false;
        sidebar.classList.add('closed');
        sidebar.classList.remove('open');
    } else {
        sidebarOpen = true;
        sidebar.classList.remove('closed');
        sidebar.classList.add('open');
    }
}

function updateChannelList() {
    channelListEl.innerHTML = '';

    if (channelList.length === 0) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding: 16px; text-align: center; color: #8e9297; font-size: 14px;';
        empty.textContent = '暂无频道';
        channelListEl.appendChild(empty);
        return;
    }

    const fragment = document.createDocumentFragment();
    channelList.forEach(channel => {
        const isActive = currentChannel && currentChannel.id === channel.id;
        const item = document.createElement('div');
        item.className = 'channel-item' + (isActive ? ' active' : '');
        
        const nameRow = document.createElement('div');
        nameRow.className = 'channel-item-row';
        nameRow.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <circle cx="12" cy="12" r="10"></circle>
                <polygon points="10 8 16 12 10 16 10 8"></polygon>
            </svg>
            <span class="channel-item-name"></span>
            <span class="user-count"></span>
        `;
        nameRow.querySelector('.channel-item-name').textContent = channel.name;
        nameRow.querySelector('.user-count').textContent = channel.users ? channel.users.length : 0;
        // M40: 频道即将自动删除标记（v2.36）
        if (channel.pendingDelete) {
            const delTag = document.createElement('span');
            delTag.className = 'channel-delete-tag';
            delTag.textContent = '即将删除';
            nameRow.appendChild(delTag);
            item.classList.add('pending-delete');
            // 倒计时显示
            if (channel.deleteAt) {
                const countdown = document.createElement('span');
                countdown.className = 'channel-delete-countdown';
                countdown.textContent = '';
                nameRow.appendChild(countdown);
                scheduleDeleteCountdown(channel.id, channel.deleteAt, countdown);
            }
        }
        item.appendChild(nameRow);
        
        // 活跃频道下显示参与者列表
        if (isActive && channel.users && channel.users.length > 0) {
            const participantsRow = document.createElement('div');
            participantsRow.className = 'channel-participants';
            channel.users.forEach(u => {
                const isSelf = u === userName;
                const pData = participants.get(u);
                const isSharing = isSelf ? screenSharing : (pData && pData.screenSharing);
                const isViewing = viewingScreenOf === u;
                
                const row = document.createElement('div');
                row.className = 'channel-participant-item';
                // M39: dataset.user 供语音检测高亮匹配
                row.dataset.user = u;
                if (isSharing) row.classList.add('screen-sharing');
                if (isViewing) row.classList.add('viewing-screen');
                if (speakingUsers.has(u)) row.classList.add('speaking');
                
                // 头像
                const avatar = document.createElement('div');
                avatar.className = 'channel-participant-avatar';
                avatar.textContent = u.charAt(0).toUpperCase();
                
                // 在线状态点
                const statusDot = document.createElement('div');
                statusDot.className = 'channel-participant-status';
                avatar.appendChild(statusDot);
                
                // 名字
                const name = document.createElement('div');
                name.className = 'channel-participant-name';
                name.textContent = isSelf ? u + ' (你)' : u;
                
                row.appendChild(avatar);
                row.appendChild(name);

                // v3.7.1: 左侧频道内其他成员头像点击弹出单人音量倍率浮层
                if (!isSelf) {
                    avatar.classList.add('vol-clickable');
                    avatar.title = `点击调整 ${u} 的音量倍率`;
                    avatar.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openUserVolumePopover(u, avatar);
                    });
                    if (userVolumePopoverTarget === u) {
                        row.classList.add('vol-popover-open');
                    }
                    const uPct = getUserVolumePct(u);
                    const volBtn = document.createElement('button');
                    volBtn.type = 'button';
                    volBtn.className = 'channel-participant-vol-btn' + (uPct !== 100 ? ' hidden' : '');
                    volBtn.title = `调整 ${u} 的音量倍率`;
                    volBtn.setAttribute('aria-label', `调整 ${u} 的音量倍率`);
                    volBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>';
                    volBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openUserVolumePopover(u, avatar);
                    });
                    row.appendChild(volBtn);
                    if (uPct !== 100) {
                        const volPill = document.createElement('span');
                        volPill.className = 'channel-participant-vol-pill' + (uPct > 100 ? ' is-boosted' : (uPct <= 0 ? ' is-muted' : ''));
                        volPill.textContent = formatVolumeMultiplierText(uPct);
                        volPill.title = `点击调整 ${u} 的音量倍率`;
                        volPill.addEventListener('click', (e) => {
                            e.stopPropagation();
                            openUserVolumePopover(u, avatar);
                        });
                        row.appendChild(volPill);
                    }
                }
                
                // 共享/观看标记
                if (isViewing) {
                    const badge = document.createElement('span');
                    badge.className = 'channel-participant-badge badge-viewing';
                    badge.textContent = '观看中';
                    row.appendChild(badge);
                } else if (isSharing) {
                    const badge = document.createElement('span');
                    badge.className = 'channel-participant-badge badge-sharing';
                    badge.textContent = '共享';
                    row.appendChild(badge);
                }
                
                // 点击切换观看（共享中）；否则非自己成员点击整行也可打开单人音量浮层
                if (isSharing && screenStreams.has(u)) {
                    row.addEventListener('click', (e) => {
                        e.stopPropagation();
                        switchScreenView(u);
                    });
                } else if (!isSelf) {
                    row.classList.add('vol-clickable-row');
                    row.title = `点击调整 ${u} 的音量倍率`;
                    row.addEventListener('click', (e) => {
                        e.stopPropagation();
                        openUserVolumePopover(u, avatar);
                    });
                }
                
                participantsRow.appendChild(row);
            });
            item.appendChild(participantsRow);
            if (userVolumePopoverTarget && !channel.users.includes(userVolumePopoverTarget)) {
                closeUserVolumePopover();
            }
        }
        
        item.addEventListener('click', () => {
            if (!currentChannel || currentChannel.id !== channel.id) {
                joinChannel(channel);
            }
            if (isDrawerOrMobile()) {
                closeSidebar();
            }
        });
        
        // 右键菜单（桌面端）
        item.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(channel, e.clientX, e.clientY);
        });
        
        // 长按菜单（移动端）
        let longPressTimer = null;
        item.addEventListener('touchstart', (e) => {
            if (e.target.closest('.channel-participant-item')) return;
            longPressTimer = setTimeout(() => {
                e.preventDefault();
                const touch = e.touches[0];
                showContextMenu(channel, touch.clientX, touch.clientY);
            }, 600);
        });
        item.addEventListener('touchend', () => clearTimeout(longPressTimer));
        item.addEventListener('touchmove', () => clearTimeout(longPressTimer));
        
        fragment.appendChild(item);
    });
    channelListEl.appendChild(fragment);
}

// M40: 频道删除倒计时（v2.36）— 每秒刷新剩余时间
const deleteCountdownTimers = new Map(); // channelId -> { interval, el }
function scheduleDeleteCountdown(channelId, deleteAt, el) {
    // 清理旧定时器（同一频道重新渲染时）
    const old = deleteCountdownTimers.get(channelId);
    if (old) {
        clearInterval(old.interval);
        deleteCountdownTimers.delete(channelId);
    }
    const update = () => {
        const remain = Math.max(0, deleteAt - Date.now());
        const mins = Math.floor(remain / 60000);
        const secs = Math.floor((remain % 60000) / 1000);
        el.textContent = `${mins}分${secs.toString().padStart(2, '0')}秒`;
        if (remain <= 0) {
            clearInterval(oldInterval);
            deleteCountdownTimers.delete(channelId);
        }
    };
    const oldInterval = setInterval(update, 1000);
    deleteCountdownTimers.set(channelId, { interval: oldInterval, el });
    update();
}

// 右键菜单相关函数
function showContextMenu(channel, x, y) {
    contextMenuChannel = channel;
    channelContextMenu.style.left = Math.min(x, window.innerWidth - 160) + 'px';
    channelContextMenu.style.top = Math.min(y, window.innerHeight - 140) + 'px';
    channelContextMenu.classList.add('show');

    // 如果是当前频道，高亮加入按钮
    ctxJoin.style.display = (!currentChannel || currentChannel.id !== channel.id) ? '' : 'none';
    // 房主或当前在频道内的成员可重命名
    const canRename = channel.owner === userName || Boolean(currentChannel && currentChannel.id === channel.id);
    if (ctxRename) ctxRename.style.display = canRename ? '' : 'none';
    // BUGFIX: L1 非房主隐藏删除按钮
    ctxDelete.style.display = (channel.owner === userName) ? '' : 'none';
    // M40: 取消自动删除 — 仅房主 + 频道处于待删除状态（pendingDelete）时显示
    ctxCancelDelete.style.display =
        (channel.owner === userName && channel.pendingDelete) ? '' : 'none';
}

function hideContextMenu() {
    channelContextMenu.classList.remove('show');
    contextMenuChannel = null;
}

ctxRename.addEventListener('click', () => {
    if (contextMenuChannel) {
        renameChannelInput.value = contextMenuChannel.name;
        renameTargetChannel = contextMenuChannel; // BUGFIX: C5 闭包变量存储目标频道
        openModal(renameModal);
    }
    hideContextMenu();
});

ctxJoin.addEventListener('click', () => {
    if (contextMenuChannel) {
        joinChannel(contextMenuChannel);
    }
    hideContextMenu();
});

ctxDelete.addEventListener('click', async () => {
    const ch = contextMenuChannel;
    hideContextMenu();
    if (!ch) return;
    const confirmed = await showConfirmDialog({
        title: '删除频道',
        message: `确定删除频道「${ch.name}」？删除后所有成员将被移出。`,
        confirmText: '删除频道',
        danger: true
    });
    if (confirmed) {
        socket.emit('delete-channel', ch.id);
    }
});

// M40: 取消自动删除（v2.36）
ctxCancelDelete.addEventListener('click', () => {
    if (contextMenuChannel) {
        socket.emit('cancel-channel-delete', contextMenuChannel.id);
    }
    hideContextMenu();
});

// 点击空白处关闭菜单
document.addEventListener('click', (e) => {
    if (!e.target.closest('.channel-context-menu')) {
        hideContextMenu();
    }
});

document.addEventListener('scroll', hideContextMenu, true);

// 重命名支持跨频道（从右键菜单触发时）；以服务端广播为准并支持回车提交与错误反馈
function submitChannelRename() {
    const target = renameTargetChannel; // BUGFIX: C5 改用闭包变量
    const name = renameChannelInput.value.trim();
    if (!name) {
        showAlert('请输入新频道名称');
        return;
    }
    if (name.length > 30) {
        showAlert('频道名称不能超过 30 个字符');
        return;
    }
    const targetId = target ? target.id : (currentChannel ? currentChannel.id : null);
    if (!targetId) {
        showAlert('请先加入频道');
        closeModal(renameModal);
        return;
    }
    socket.emit('rename-channel', targetId, name);
    renameTargetChannel = null;
    closeModal(renameModal);
}
confirmRenameBtn.addEventListener('click', submitChannelRename);
if (renameChannelInput) {
    renameChannelInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            submitChannelRename();
        }
    });
}

// BUGFIX: C5 密码模态框事件
function showPasswordModal(channelName) {
    return new Promise((resolve) => {
        joinPasswordTitle.textContent = `输入频道「${channelName}」的密码`;
        joinPasswordInput.value = '';
        joinPasswordResolver = resolve;
        openModal(joinPasswordModal);
        setTimeout(() => joinPasswordInput.focus(), 100);
    });
}

closeJoinPasswordModal.addEventListener('click', () => {
    joinPasswordInput.value = '';
    closeModal(joinPasswordModal);
    if (joinPasswordResolver) { joinPasswordResolver(null); joinPasswordResolver = null; }
});
cancelJoinPasswordBtn.addEventListener('click', () => {
    closeModal(joinPasswordModal);
    if (joinPasswordResolver) { joinPasswordResolver(null); joinPasswordResolver = null; }
});
confirmJoinPasswordBtn.addEventListener('click', () => {
    const pwd = joinPasswordInput.value;
    closeModal(joinPasswordModal);
    if (joinPasswordResolver) { joinPasswordResolver(pwd || ''); joinPasswordResolver = null; }
});
joinPasswordInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') confirmJoinPasswordBtn.click();
});

// ====== v3.8.0: 语音舞台（进频道无人共享屏幕时展示成员头像、说话光环与快捷操作） ======
const voiceStageEl = document.getElementById('voiceStage');
const voiceStageGridEl = document.getElementById('voiceStageGrid');
const voiceStageSubtitleEl = document.getElementById('voiceStageSubtitle');
const voiceStageShareBtn = document.getElementById('voiceStageShareBtn');
const voiceStagePullBtn = document.getElementById('voiceStagePullBtn');

// v3.11.1: 使用 bindInstantTap 免疫 iOS 轻点吞 click，并直调 toggleScreenShare() 保留用户手势令牌
if (voiceStageShareBtn) {
    bindInstantTap(voiceStageShareBtn, () => {
        toggleScreenShare();
    });
}
if (voiceStagePullBtn) {
    bindInstantTap(voiceStagePullBtn, () => {
        openPullUserModal();
    });
}

function renderVoiceStage() {
    if (!voiceStageEl || !voiceStageGridEl) return;
    if (!currentChannel) {
        voiceStageEl.classList.add('hidden');
        return;
    }
    const screenVisible = screenShareContainer && !screenShareContainer.classList.contains('hidden');
    voiceStageEl.classList.toggle('hidden', screenVisible);

    const names = new Set();
    if (userName) names.add(userName);
    participants.forEach((_, name) => names.add(name));
    if (Array.isArray(currentChannel.users)) {
        currentChannel.users.forEach((u) => names.add(u));
    }

    const sorted = Array.from(names).sort((a, b) => {
        if (a === userName) return -1;
        if (b === userName) return 1;
        return a.localeCompare(b);
    });

    if (voiceStageSubtitleEl) {
        voiceStageSubtitleEl.textContent = `语音通话中 · ${sorted.length} 人在线`;
    }

    const frag = document.createDocumentFragment();
    sorted.forEach((u) => {
        const isSelf = u === userName;
        const card = document.createElement('div');
        card.className = 'voice-stage-card' + (speakingUsers.has(u) ? ' speaking' : '');
        card.dataset.user = u;

        const av = document.createElement('div');
        av.className = 'voice-stage-avatar';
        av.textContent = u.charAt(0).toUpperCase();

        const nm = document.createElement('div');
        nm.className = 'voice-stage-name';
        nm.textContent = isSelf ? `${u} (你)` : u;

        card.appendChild(av);
        card.appendChild(nm);
        frag.appendChild(card);
    });

    voiceStageGridEl.innerHTML = '';
    voiceStageGridEl.appendChild(frag);
}

function updateParticipantsDisplay() {
    if (!currentChannel) {
        channelPlaceholder.classList.remove('hidden');
        participantsContainer.classList.add('hidden');
        room.classList.add('no-channel');
        renderVoiceStage();
        updateOnlineUserList();
        return;
    }
    
    room.classList.remove('no-channel');
    channelPlaceholder.classList.add('hidden');
    participantsContainer.classList.remove('hidden');
    
    // 刷新语音舞台、侧边栏参与者列表与右侧在线区
    renderVoiceStage();
    updateChannelList();
    updateOnlineUserList();
}

// v3.8.0: 右侧在线用户区进频道后支持折叠，避免与左侧频道成员重复并释放聊天空间
let onlineUsersManualExpanded = false;
const onlineUsersSectionEl = document.getElementById('onlineUsersSection');
const onlineUsersHeaderEl = document.getElementById('onlineUsersHeader');
if (onlineUsersHeaderEl && onlineUsersSectionEl) {
    onlineUsersHeaderEl.addEventListener('click', () => {
        if (!onlineUsersSectionEl.classList.contains('in-channel-compact')) return;
        onlineUsersManualExpanded = !onlineUsersManualExpanded;
        onlineUsersSectionEl.classList.toggle('collapsed', !onlineUsersManualExpanded);
    });
}

// 更新右侧面板的在线用户列表
// - 未进频道: 展开显示全部在线用户（支持直接语音拉TA）
// - 进频道后: 默认折叠为紧凑栏，展开仅显示「不在当前频道的可拉入在线好友」，不与左侧成员列表重复
function updateOnlineUserList() {
    if (!onlineUsersList || !onlineUsersCount) return;
    
    const titleEl = document.getElementById('onlineUsersTitle');
    const entries = [];

    if (currentChannel) {
        if (titleEl) titleEl.textContent = '可拉入在线好友';
        if (onlineUsersSectionEl) {
            onlineUsersSectionEl.classList.add('in-channel-compact');
            onlineUsersSectionEl.classList.toggle('collapsed', !onlineUsersManualExpanded);
        }
        globalOnlineUsers.forEach((data, name) => {
            if (name === userName) return;
            if (participants.has(name)) return;
            if (Array.isArray(currentChannel.users) && currentChannel.users.includes(name)) return;
            entries.push({ name, ip: data.ip || '', isSelf: false, otherCh: getUserChannel(name) });
        });
    } else {
        onlineUsersManualExpanded = false;
        if (titleEl) titleEl.textContent = '在线用户';
        if (onlineUsersSectionEl) {
            onlineUsersSectionEl.classList.remove('in-channel-compact', 'collapsed');
        }
        globalOnlineUsers.forEach((data, name) => {
            entries.push({ name, ip: data.ip || '', isSelf: name === userName, otherCh: getUserChannel(name) });
        });
    }
    
    // 按自己排最前，其次字母序
    entries.sort((a, b) => {
        if (a.isSelf) return -1;
        if (b.isSelf) return 1;
        return a.name.localeCompare(b.name);
    });
    
    onlineUsersCount.textContent = entries.length;
    
    if (entries.length === 0) {
        onlineUsersList.innerHTML = currentChannel
            ? '<div class="online-users-empty">暂无其他可拉入好友</div>'
            : '<div class="online-users-empty">暂无在线用户</div>';
        renderIdleOnlineUsers();
        if (typeof renderPullUserList === 'function') renderPullUserList();
        return;
    }
    
    const fragment = document.createDocumentFragment();
    entries.forEach(({ name, ip, isSelf, otherCh }) => {
        const item = document.createElement('div');
        item.className = 'online-user-item' + (isSelf ? ' is-self' : '');
        // M39: dataset.user 供语音检测高亮匹配
        item.dataset.user = name;
        if (speakingUsers.has(name)) item.classList.add('speaking');
        
        const avatar = document.createElement('div');
        avatar.className = 'online-user-avatar';
        avatar.textContent = name.charAt(0).toUpperCase();
        
        const info = document.createElement('div');
        info.className = 'online-user-info';
        
        const nameSpan = document.createElement('span');
        nameSpan.className = 'online-user-name';
        nameSpan.textContent = name;
        
        if (isSelf) {
            const tag = document.createElement('span');
            tag.className = 'online-user-self-tag';
            tag.textContent = '(你)';
            nameSpan.appendChild(document.createTextNode(' '));
            nameSpan.appendChild(tag);
        }
        info.appendChild(nameSpan);
        
        if (currentChannel) {
            const subSpan = document.createElement('span');
            subSpan.className = 'online-user-ip';
            subSpan.textContent = otherCh ? `在「${otherCh.name}」中` : '空闲在线';
            info.appendChild(subSpan);
        } else if (ip) {
            const ipSpan = document.createElement('span');
            ipSpan.className = 'online-user-ip';
            ipSpan.textContent = ip;
            info.appendChild(ipSpan);
        }
        
        item.appendChild(avatar);
        item.appendChild(info);
        // v3.8.0: 频道内一键拉入好友
        if (currentChannel && !isSelf) {
            const pullBtn = document.createElement('button');
            pullBtn.type = 'button';
            pullBtn.className = 'online-user-call-btn';
            pullBtn.title = `拉 ${name} 进入当前频道`;
            pullBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg><span>拉入</span>';
            pullBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                pullUserToChannel(name);
            });
            item.appendChild(pullBtn);
        }
        // v3.2.0: 双方均不在频道中时，在桌面右侧在线用户列表也提供一键「语音拉TA」按钮
        if (!currentChannel && !isSelf && !otherCh) {
            const callBtn = document.createElement('button');
            callBtn.type = 'button';
            callBtn.className = 'online-user-call-btn';
            callBtn.title = `直接语音拉 ${name} 建频道通话`;
            callBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg><span>拉语音</span>';
            callBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                startDirectVoiceCall(name);
            });
            item.appendChild(callBtn);
        }
        fragment.appendChild(item);
    });
    
    onlineUsersList.innerHTML = '';
    onlineUsersList.appendChild(fragment);
    renderIdleOnlineUsers();
    if (typeof renderPullUserList === 'function') renderPullUserList();
}

// ====== v3.2.0: 均不在频道中时的「直接语音拉对方」 ======
function getUserChannel(name) {
    if (!name) return null;
    for (const ch of channelList) {
        if (ch && Array.isArray(ch.users) && ch.users.includes(name)) return ch;
    }
    return null;
}

function renderIdleOnlineUsers() {
    const section = document.getElementById('idleOnlineSection');
    const listEl = document.getElementById('idleOnlineList');
    const countEl = document.getElementById('idleOnlineCount');
    if (!section || !listEl || !countEl) return;

    if (currentChannel || !userName) {
        section.classList.add('hidden');
        listEl.innerHTML = '';
        return;
    }

    const idlePeers = [];
    globalOnlineUsers.forEach((data, name) => {
        if (!name || name === userName) return;
        if (!getUserChannel(name)) {
            idlePeers.push({ name, ip: data.ip || '' });
        }
    });
    idlePeers.sort((a, b) => a.name.localeCompare(b.name));

    countEl.textContent = String(idlePeers.length);
    if (idlePeers.length === 0) {
        section.classList.add('hidden');
        listEl.innerHTML = '';
        return;
    }

    const frag = document.createDocumentFragment();
    idlePeers.forEach(({ name }) => {
        const row = document.createElement('div');
        row.className = 'idle-online-item';
        row.dataset.idleUser = name;

        const av = document.createElement('div');
        av.className = 'idle-online-avatar';
        av.textContent = name.charAt(0).toUpperCase();

        const nm = document.createElement('span');
        nm.className = 'idle-online-name';
        nm.textContent = name;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'idle-call-btn';
        btn.dataset.callTarget = name;
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg><span>语音拉TA</span>';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            startDirectVoiceCall(name);
        });

        row.appendChild(av);
        row.appendChild(nm);
        row.appendChild(btn);
        frag.appendChild(row);
    });

    listEl.innerHTML = '';
    listEl.appendChild(frag);
    section.classList.remove('hidden');
}

const directCallModal = document.getElementById('directCallModal');
const directCallAvatar = document.getElementById('directCallAvatar');
const directCallTitle = document.getElementById('directCallTitle');
const directCallSub = document.getElementById('directCallSub');
const directCallAcceptBtn = document.getElementById('directCallAcceptBtn');
const directCallRejectBtn = document.getElementById('directCallRejectBtn');
const directCallCancelBtn = document.getElementById('directCallCancelBtn');

let activeDirectCall = null; // { callId, role: 'caller'|'callee', peerName }
let directCallRingTimer = null;
let directCallRingCtx = null;

function playRingChimeOnce() {
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!directCallRingCtx || directCallRingCtx.state === 'closed') {
            directCallRingCtx = new AudioCtx();
        }
        if (directCallRingCtx.state === 'suspended') {
            directCallRingCtx.resume().catch(() => {});
        }
        const now = directCallRingCtx.currentTime;
        [[523.25, 0, 0.22], [659.25, 0.24, 0.30]].forEach(([freq, offset, dur]) => {
            const osc = directCallRingCtx.createOscillator();
            const gain = directCallRingCtx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + offset);
            gain.gain.setValueAtTime(0.001, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.10, now + offset + 0.03);
            gain.gain.exponentialRampToValueAtTime(0.001, now + offset + dur);
            osc.connect(gain);
            gain.connect(directCallRingCtx.destination);
            osc.start(now + offset);
            osc.stop(now + offset + dur + 0.02);
        });
    } catch (e) {}
}

function startDirectCallRingtone() {
    stopDirectCallRingtone();
    playRingChimeOnce();
    directCallRingTimer = setInterval(playRingChimeOnce, 2200);
}

function stopDirectCallRingtone() {
    if (directCallRingTimer) {
        clearInterval(directCallRingTimer);
        directCallRingTimer = null;
    }
}

function openDirectCallModal(role, peerName, callId, meta = {}) {
    const mode = meta.mode || 'create';
    const channelName = meta.channelName || '';
    activeDirectCall = { callId, role, peerName, mode, channelId: meta.channelId || null, channelName };
    if (!directCallModal) return;
    if (directCallAvatar) directCallAvatar.textContent = (peerName || 'U').charAt(0).toUpperCase();
    const acceptLabel = directCallAcceptBtn?.querySelector('span');
    const cancelLabel = directCallCancelBtn?.querySelector('span');
    if (role === 'caller') {
        if (directCallTitle) directCallTitle.textContent = mode === 'pull' ? `正在拉 ${peerName} 加入…` : `正在呼叫 ${peerName}…`;
        if (directCallSub) directCallSub.textContent = mode === 'pull'
            ? `等待对方接受邀请进入「${channelName}」`
            : '等待对方接听，接通后自动创建频道进入语音';
        if (cancelLabel) cancelLabel.textContent = mode === 'pull' ? '取消邀请' : '取消呼叫';
        if (directCallCancelBtn) directCallCancelBtn.classList.remove('hidden');
        if (directCallAcceptBtn) directCallAcceptBtn.classList.add('hidden');
        if (directCallRejectBtn) directCallRejectBtn.classList.add('hidden');
    } else {
        if (directCallTitle) directCallTitle.textContent = mode === 'pull'
            ? `${peerName} 拉你加入频道`
            : `${peerName} 邀请你语音通话`;
        if (directCallSub) directCallSub.textContent = mode === 'pull'
            ? `频道「${channelName}」· 接受后自动加入并开启语音`
            : '接听后将自动新建语音频道并进入通话';
        if (acceptLabel) acceptLabel.textContent = mode === 'pull' ? '加入频道' : '接听';
        if (directCallAcceptBtn) directCallAcceptBtn.classList.remove('hidden');
        if (directCallRejectBtn) directCallRejectBtn.classList.remove('hidden');
        if (directCallCancelBtn) directCallCancelBtn.classList.add('hidden');
        startDirectCallRingtone();
    }
    directCallModal.classList.remove('hidden');
}

function closeDirectCallModal() {
    stopDirectCallRingtone();
    activeDirectCall = null;
    if (directCallModal) directCallModal.classList.add('hidden');
}

function startDirectVoiceCall(targetUser) {
    if (!userName) return;
    if (currentChannel) {
        showChatToast('你当前已在频道中，请点击顶栏「拉人」邀请对方加入当前频道', 'info');
        return;
    }
    if (!targetUser || targetUser === userName) return;
    socket.emit('direct-call-request', { targetUser });
}

// ====== v3.3.0: 在频道里拉人进当前频道 + 退出频道入口 ======
const pullUserBtn = document.getElementById('pullUserBtn');
const leaveChannelBtn = document.getElementById('leaveChannelBtn');
const leaveChannelCtrlBtn = document.getElementById('leaveChannelCtrlBtn');
const mobileMembersPullBtn = document.getElementById('mobileMembersPullBtn');
const pullUserModal = document.getElementById('pullUserModal');
const pullUserChannelNameEl = document.getElementById('pullUserChannelName');
const pullUserListEl = document.getElementById('pullUserList');
const closePullUserModalBtn = document.getElementById('closePullUserModal');
const cancelPullUserBtn = document.getElementById('cancelPullUserBtn');
const pullCopyInviteBtn = document.getElementById('pullCopyInviteBtn');

function closePullUserModal() {
    if (pullUserModal) pullUserModal.classList.add('hidden');
}

function renderPullUserList() {
    if (!pullUserModal || pullUserModal.classList.contains('hidden') || !pullUserListEl) return;
    if (!currentChannel) {
        closePullUserModal();
        return;
    }
    if (pullUserChannelNameEl) pullUserChannelNameEl.textContent = currentChannel.name;

    const candidates = [];
    const curUsers = new Set(Array.isArray(currentChannel.users) ? currentChannel.users : []);
    curUsers.add(userName);
    participants.forEach((_, n) => curUsers.add(n));

    globalOnlineUsers.forEach((data, name) => {
        if (!name || curUsers.has(name)) return;
        const otherCh = getUserChannel(name);
        candidates.push({
            name,
            idle: !otherCh,
            otherChannelName: otherCh ? otherCh.name : ''
        });
    });

    candidates.sort((a, b) => {
        if (a.idle !== b.idle) return a.idle ? -1 : 1;
        return a.name.localeCompare(b.name);
    });

    if (candidates.length === 0) {
        pullUserListEl.innerHTML = '<div class="pull-user-empty">当前没有其他在线用户可拉入<br>你也可以点左下角「生成邀请链接」发给朋友</div>';
        return;
    }

    const frag = document.createDocumentFragment();
    candidates.forEach(({ name, idle, otherChannelName }) => {
        const row = document.createElement('div');
        row.className = 'pull-user-item';
        row.dataset.pullUser = name;

        const av = document.createElement('div');
        av.className = 'idle-online-avatar';
        av.textContent = name.charAt(0).toUpperCase();

        const info = document.createElement('div');
        info.className = 'pull-user-info';
        const nm = document.createElement('span');
        nm.className = 'pull-user-name';
        nm.textContent = name;
        const st = document.createElement('span');
        st.className = 'pull-user-status' + (idle ? ' idle' : '');
        st.textContent = idle ? '空闲在线' : `在「${otherChannelName}」中`;
        info.appendChild(nm);
        info.appendChild(st);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'idle-call-btn';
        btn.dataset.pullTarget = name;
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"></path></svg><span>拉进频道</span>';
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            pullUserToChannel(name);
        });

        row.appendChild(av);
        row.appendChild(info);
        row.appendChild(btn);
        frag.appendChild(row);
    });

    pullUserListEl.innerHTML = '';
    pullUserListEl.appendChild(frag);
}

function openPullUserModal() {
    if (!currentChannel) {
        showChatToast('请先加入频道后再拉人', 'error');
        return;
    }
    if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
    closeMobileMembersPanel();
    if (pullUserModal) {
        pullUserModal.classList.remove('hidden');
        renderPullUserList();
    }
}

function pullUserToChannel(targetUser) {
    if (!currentChannel || !targetUser || targetUser === userName) return;
    closePullUserModal();
    socket.emit('channel-pull-request', { targetUser, channelId: currentChannel.id });
}

if (pullUserBtn) {
    pullUserBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPullUserModal();
    });
}
if (mobileMembersPullBtn) {
    mobileMembersPullBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPullUserModal();
    });
}
if (closePullUserModalBtn) closePullUserModalBtn.addEventListener('click', closePullUserModal);
if (cancelPullUserBtn) cancelPullUserBtn.addEventListener('click', closePullUserModal);
if (pullUserModal) {
    pullUserModal.addEventListener('click', (e) => {
        if (e.target === pullUserModal) closePullUserModal();
    });
}
if (pullCopyInviteBtn) {
    pullCopyInviteBtn.addEventListener('click', () => {
        closePullUserModal();
        if (inviteBtn) inviteBtn.click();
    });
}

function handleUserLeaveChannel(e) {
    if (e) e.stopPropagation();
    if (!currentChannel) return;
    leaveChannel({ notify: true });
}
if (leaveChannelBtn) leaveChannelBtn.addEventListener('click', handleUserLeaveChannel);
if (leaveChannelCtrlBtn) leaveChannelCtrlBtn.addEventListener('click', handleUserLeaveChannel);

if (directCallCancelBtn) {
    directCallCancelBtn.addEventListener('click', () => {
        if (activeDirectCall && activeDirectCall.role === 'caller') {
            socket.emit('direct-call-cancel', { callId: activeDirectCall.callId });
        }
        closeDirectCallModal();
    });
}
if (directCallRejectBtn) {
    directCallRejectBtn.addEventListener('click', () => {
        if (activeDirectCall && activeDirectCall.role === 'callee') {
            socket.emit('direct-call-reject', { callId: activeDirectCall.callId });
        }
        closeDirectCallModal();
    });
}
if (directCallAcceptBtn) {
    directCallAcceptBtn.addEventListener('click', () => {
        if (!activeDirectCall || activeDirectCall.role !== 'callee') return;
        const callId = activeDirectCall.callId;
        stopDirectCallRingtone();
        socket.emit('direct-call-accept', { callId });
    });
}

socket.on('direct-call-outgoing', (data) => {
    if (!data || !data.callId) return;
    openDirectCallModal('caller', data.targetUser, data.callId, {
        mode: data.mode || 'create',
        channelId: data.channelId,
        channelName: data.channelName || ''
    });
});

socket.on('direct-call-incoming', (data) => {
    if (!data || !data.callId) return;
    openDirectCallModal('callee', data.fromUser, data.callId, {
        mode: data.mode || 'create',
        channelId: data.channelId,
        channelName: data.channelName || ''
    });
    notifyMentioned(data.fromUser, data.mode === 'pull' ? `拉你加入频道「${data.channelName || ''}」` : '邀请你语音通话');
});

socket.on('direct-call-ended', (data) => {
    closeDirectCallModal();
    if (data && data.message) {
        const kind = data.reason === 'accepted' ? 'ok' : (data.reason === 'rejected' || data.reason === 'timeout' ? 'error' : 'info');
        showChatToast(data.message, kind, 2800);
    }
});

socket.on('direct-call-error', (msg) => {
    closeDirectCallModal();
    if (msg) showChatToast(msg, 'error', 2800);
});

socket.on('direct-call-accepted', async (data) => {
    closeDirectCallModal();
    if (!data || !data.channel) return;
    const ch = data.channel;
    if (!channelList.some(c => c.id === ch.id)) {
        channelList.push(ch);
        updateChannelList();
    }
    showChatToast(data.mode === 'pull' ? `正在加入频道「${ch.name}」` : `已接通语音，自动进入「${ch.name}」`, 'ok', 2800);
    await joinChannel(ch, {
        autoEnableMic: data.autoOpenMic !== false,
        bypassPassword: Boolean(data.bypassPassword)
    });
});

// ====== v3.12.0: 共享屏幕方向同步、iOS/Duo 横屏自动校正与手动旋转 ======
const screenShareMetaByUser = new Map();       // userId -> { orientation, angle, isIOS, isMobile, vw, vh, trackW, trackH }
const manualScreenRotationByUser = new Map();  // userId -> 0 | 90 | 180 | 270
const autoRotateNotifiedUsers = new Set();     // 每个共享会话仅提示一次自动校正
let screenOrientationSyncTimer = null;

function getLocalScreenShareOrientationMeta() {
    const vw = window.innerWidth || (window.screen && window.screen.width) || 0;
    const vh = window.innerHeight || (window.screen && window.screen.height) || 0;
    const isLandscape = vw > vh;
    let angle = 0;
    try {
        if (window.screen && window.screen.orientation && typeof window.screen.orientation.angle === 'number') {
            angle = ((window.screen.orientation.angle % 360) + 360) % 360;
        } else if (typeof window.orientation === 'number') {
            angle = ((window.orientation % 360) + 360) % 360;
        }
    } catch (e) {}
    let trackW = 0;
    let trackH = 0;
    try {
        const vt = screenStream && screenStream.getVideoTracks ? screenStream.getVideoTracks()[0] : null;
        const st = vt && typeof vt.getSettings === 'function' ? vt.getSettings() : null;
        if (st) {
            trackW = Math.round(st.width || 0);
            trackH = Math.round(st.height || 0);
        }
    } catch (e) {}
    return {
        orientation: isLandscape ? 'landscape' : 'portrait',
        angle,
        isIOS: isIOS(),
        isMobile: isMobileOrTouchDevice(),
        vw: Math.round(vw),
        vh: Math.round(vh),
        trackW,
        trackH
    };
}

function emitLocalScreenShareOrientation() {
    if (!screenSharing || !currentChannel || !userName) return;
    const orientationMeta = getLocalScreenShareOrientationMeta();
    screenShareMetaByUser.set(userName, orientationMeta);
    try {
        socket.emit('screen-share-orientation', { orientationMeta });
    } catch (e) {}
    if (viewingScreenOf === userName) {
        applyScreenVideoRotation();
    }
}

function scheduleLocalScreenShareOrientationSync() {
    if (!screenSharing) return;
    clearTimeout(screenOrientationSyncTimer);
    screenOrientationSyncTimer = setTimeout(() => {
        emitLocalScreenShareOrientation();
    }, 250);
}

function computeEffectiveScreenRotation(targetUser, videoEl) {
    if (!targetUser) return 0;
    if (manualScreenRotationByUser.has(targetUser)) {
        return manualScreenRotationByUser.get(targetUser) || 0;
    }
    const meta = screenShareMetaByUser.get(targetUser);
    if (!meta) return 0;
    const vw = (videoEl && videoEl.videoWidth) || meta.trackW || 0;
    const vh = (videoEl && videoEl.videoHeight) || meta.trackH || 0;
    // iOS / iPhone Duo 横屏共享时，ReplayKit 缓冲帧常以竖屏尺寸（vw < vh）侧放输出
    if ((meta.isIOS || meta.isMobile) && meta.orientation === 'landscape' && vw > 0 && vh > 0 && vw < vh) {
        return meta.angle === 270 ? 90 : 270;
    }
    return 0;
}

function applyVideoElementRotation(videoEl, containerEl, deg) {
    if (!videoEl) return;
    if (deg === 90 || deg === 270) {
        videoEl.classList.remove('screen-video-rotated-half');
        // 先脱离文档流（position: absolute），再测量容器真实宽高，避免未旋转视频的固有高度撑大 flex 容器
        videoEl.classList.add('screen-video-rotated-quarter');
        const cw = (containerEl && containerEl.clientWidth) || window.innerWidth || 0;
        const ch = (containerEl && containerEl.clientHeight) || window.innerHeight || 0;
        if (cw > 0 && ch > 0) {
            videoEl.style.setProperty('--rot-w', `${ch}px`);
            videoEl.style.setProperty('--rot-h', `${cw}px`);
            videoEl.style.setProperty('--rot-deg', `${deg}deg`);
        }
        return;
    }
    videoEl.classList.remove('screen-video-rotated-quarter', 'screen-video-rotated-half');
    videoEl.style.removeProperty('--rot-w');
    videoEl.style.removeProperty('--rot-h');
    videoEl.style.removeProperty('--rot-deg');
    if (deg === 180) {
        videoEl.classList.add('screen-video-rotated-half');
    }
}

function applyScreenVideoRotation() {
    const targetUser = viewingScreenOf;
    const deg = targetUser ? computeEffectiveScreenRotation(targetUser, remoteScreenVideo) : 0;
    const wrapper = document.getElementById('screenShareVideo');
    applyVideoElementRotation(remoteScreenVideo, wrapper, deg);
    if (inlinePipEl) {
        const pipVideo = inlinePipEl.querySelector('video');
        applyVideoElementRotation(pipVideo, inlinePipEl, deg);
    }
    if (screenRotateBtn) {
        screenRotateBtn.classList.toggle('active', deg !== 0);
        screenRotateBtn.title = deg ? `旋转画面（当前 ${deg}°）` : '旋转画面';
        screenRotateBtn.setAttribute('aria-label', screenRotateBtn.title);
    }
    if (targetUser && deg !== 0 && !manualScreenRotationByUser.has(targetUser) && !autoRotateNotifiedUsers.has(targetUser)) {
        autoRotateNotifiedUsers.add(targetUser);
        if (typeof showChatToast === 'function') {
            showChatToast('已自动横屏校正，如方向有偏可点右上角旋转', 'info', 2800);
        }
    }
}

if (screenRotateBtn) {
    bindInstantTap(screenRotateBtn, () => {
        if (!viewingScreenOf) return;
        const currentDeg = computeEffectiveScreenRotation(viewingScreenOf, remoteScreenVideo);
        const nextDeg = (currentDeg + 90) % 360;
        manualScreenRotationByUser.set(viewingScreenOf, nextDeg);
        applyScreenVideoRotation();
        if (typeof showChatToast === 'function') {
            showChatToast(nextDeg === 0 ? '已恢复画面原始方向' : `画面已旋转 ${nextDeg}°`, 'info', 1600);
        }
    });
}
if (remoteScreenVideo) {
    remoteScreenVideo.addEventListener('loadedmetadata', () => applyScreenVideoRotation());
    remoteScreenVideo.addEventListener('resize', () => applyScreenVideoRotation());
}
(function bindScreenRotationLayoutObservers() {
    const wrapper = document.getElementById('screenShareVideo');
    if (wrapper && typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(() => {
            if (viewingScreenOf) applyScreenVideoRotation();
        }).observe(wrapper);
    }
    window.addEventListener('resize', () => {
        if (viewingScreenOf) applyScreenVideoRotation();
        scheduleLocalScreenShareOrientationSync();
    }, { passive: true });
    window.addEventListener('orientationchange', () => {
        setTimeout(() => {
            if (viewingScreenOf) applyScreenVideoRotation();
            scheduleLocalScreenShareOrientationSync();
        }, 180);
    }, { passive: true });
})();

function showScreenShare(userId) {
    hideSelfScreenPreviewPrompt();
    hideSelfScreenPreviewPauseBtn();
    if (!userId) {
        // 清理缩小浮窗与画中画
        exitScreenPip({ keepHidden: true });
        if (minimizedThumb) {
            minimizedThumb.querySelector('video').srcObject = null;
            minimizedThumb.remove();
            minimizedThumb = null;
        }
        screenShareContainer.classList.add('hidden');
        screenShareContainer.classList.remove('self-preview-paused');
        applyScreenVideoRotation();
        if (typeof syncScreenQualityControls === 'function') syncScreenQualityControls();
        renderVoiceStage();
        return;
    }
    
    if (!inlinePipEl) {
        screenShareContainer.classList.remove('hidden');
    }
    screenShareContainer.classList.remove('self-preview-paused');
    screenSharingUser.textContent = userId;
    syncInlinePipStream(userId);
    applyScreenVideoRotation();
    if (typeof syncScreenQualityControls === 'function') syncScreenQualityControls();
    renderVoiceStage();
}

function ensureSelfScreenPreviewPrompt() {
    let prompt = document.getElementById('selfScreenPreviewPrompt');
    if (prompt) return prompt;

    prompt = document.createElement('button');
    prompt.id = 'selfScreenPreviewPrompt';
    prompt.type = 'button';
    prompt.className = 'self-screen-preview-prompt';
    prompt.innerHTML = `
        <span class="self-screen-preview-title">你正在共享屏幕</span>
        <span class="self-screen-preview-text">本地预览已暂停以降低资源占用</span>
        <span class="self-screen-preview-action">查看共享内容</span>
    `;
    // v3.12.0: 改用 bindInstantTap 免疫 iOS 触控吞 click，确保点击「查看共享内容」瞬时生效
    bindInstantTap(prompt, () => {
        selfScreenPreviewEnabled = true;
        switchScreenView(userName);
    });

    const wrapper = document.getElementById('screenShareVideo');
    if (wrapper) wrapper.appendChild(prompt);
    return prompt;
}

function hideSelfScreenPreviewPrompt() {
    const prompt = document.getElementById('selfScreenPreviewPrompt');
    if (prompt) prompt.classList.add('hidden');
}

function ensureSelfScreenPreviewPauseBtn() {
    let btn = document.getElementById('selfScreenPreviewPauseBtn');
    if (btn) return btn;

    btn = document.createElement('button');
    btn.id = 'selfScreenPreviewPauseBtn';
    btn.type = 'button';
    btn.className = 'self-screen-preview-pause hidden';
    btn.textContent = '暂停本地预览';
    bindInstantTap(btn, () => {
        showOwnScreenShareStatus();
    });

    const wrapper = document.getElementById('screenShareVideo');
    if (wrapper) wrapper.appendChild(btn);
    return btn;
}

function hideSelfScreenPreviewPauseBtn() {
    const btn = document.getElementById('selfScreenPreviewPauseBtn');
    if (btn) btn.classList.add('hidden');
}

// BUGFIX: V1 停止观看屏幕共享（释放视频资源，降低占用，共享保持连接）
function stopWatchingScreen() {
    // RC (v2.67): 停止观看 → 若正在控制该共享者则释放控制
    rcStopIfViewingChanged(null);
    // 清理浮窗
    if (minimizedThumb) {
        minimizedThumb.querySelector('video').srcObject = null;
        minimizedThumb.remove();
        minimizedThumb = null;
    }
    // 释放视频资源
    if (remoteScreenVideo.srcObject) {
        remoteScreenVideo.pause();
        remoteScreenVideo.srcObject = null;
        remoteScreenVideo.removeAttribute('src');
        remoteScreenVideo.load();
    }
    if (viewingScreenOf === userName) {
        selfScreenPreviewEnabled = false;
    }
    viewingScreenOf = null;
    hideSelfScreenPreviewPrompt();
    hideSelfScreenPreviewPauseBtn();
    screenShareContainer.classList.add('hidden');
    screenShareContainer.classList.remove('self-preview-paused');
    // RC (v2.67) BUGFIX(回归发现): 停止观看后刷新 RC UI（隐藏申请按钮/工具条/远端状态）
    rcSyncUI();
    // 更新恢复条和参与者显示
    updateScreenShareBar();
    updateParticipantsDisplay();
    console.log('[Screen] 已停止观看，资源已释放，共享仍在进行中');
}

// 恢复观看：点击恢复条中的头像
function resumeWatchingScreen(targetUser) {
    if (!targetUser) return;
    switchScreenView(targetUser);
}

function showOwnScreenShareStatus() {
    if (!screenSharing || !screenStream) return;
    viewingScreenOf = null;
    selfScreenPreviewEnabled = false;
    if (remoteScreenVideo.srcObject === screenStream) {
        remoteScreenVideo.pause();
    }
    remoteScreenVideo.srcObject = null;
    remoteScreenVideo.removeAttribute('src');
    remoteScreenVideo.load();
    screenShareContainer.classList.remove('hidden');
    screenShareContainer.classList.add('self-preview-paused');
    screenSharingUser.textContent = userName + ' (你，正在共享)';
    const prompt = ensureSelfScreenPreviewPrompt();
    prompt.classList.remove('hidden');
    hideSelfScreenPreviewPauseBtn();
    updateParticipantsDisplay();
    updateChannelList();
    updateScreenShareBar();
    if (typeof syncScreenQualityControls === 'function') syncScreenQualityControls();
}

// 切换观看某人的屏幕共享
function switchScreenView(targetUser) {
    if (!targetUser) return;

    // RC (v2.67): 切换到观看其他人 → 结束对原共享者的控制/申请
    rcStopIfViewingChanged(targetUser);
    // BUGFIX(回归发现): 观看状态变化后刷新 RC UI —— 否则 idle 观看他人共享时
    // #remoteControlBtn 永远 hidden（rcSyncUI 原本只在 RC socket 事件里被调用）
    rcSyncUI();
    
    const stream = screenStreams.get(targetUser);
    if (!stream) {
        console.warn('没有找到', targetUser, '的屏幕流');
        return;
    }
    
    viewingScreenOf = targetUser;
    if (targetUser === userName) {
        selfScreenPreviewEnabled = true;
    }
    hideSelfScreenPreviewPrompt();
    screenShareContainer.classList.remove('self-preview-paused');
    remoteScreenVideo.srcObject = stream;
    remoteScreenVideo.autoplay = true;
    remoteScreenVideo.playsInline = true;
    
    // 如果是自己的屏幕，muted 防止回声
    if (targetUser === userName) {
        remoteScreenVideo.muted = true;
    } else {
        remoteScreenVideo.muted = false;
    }
    
    const displayName = targetUser === userName ? targetUser + ' (你)' : targetUser;
    showScreenShare(displayName);
    // v3.12.0: 必须在 showScreenShare() 之后显示「暂停本地预览」按钮，否则会被 showScreenShare 内立即隐藏
    if (targetUser === userName) {
        ensureSelfScreenPreviewPauseBtn().classList.remove('hidden');
    } else {
        hideSelfScreenPreviewPauseBtn();
    }
    screenSharingUser.textContent = displayName;
    applyScreenVideoRotation();
    
    // 尝试播放
    remoteScreenVideo.play().catch(() => {
        setTimeout(() => remoteScreenVideo.play().catch(() => {}), 200);
    });
    
    // 更新参与者头像高亮
    updateParticipantsDisplay();
    updateChannelList(); // 刷新侧边栏参与者头像高亮
    updateScreenShareBar(); // 刷新头像条和指示器
    
    console.log('切换观看:', targetUser, '的屏幕');
}

// ====== 多人共享头像条 + 滑动指示器 ======
function updateScreenShareBar() {
    const bar = document.getElementById('screenShareBar');
    const barList = document.getElementById('screenShareBarList');
    const indicator = document.getElementById('screenSwipeIndicator');
    if (!bar || !barList || !indicator) return;
    
    // 收集所有正在共享的用户（含自己）
    const sharers = [];
    if (screenSharing) sharers.push(userName);
    screenStreams.forEach((_, name) => {
        if (name !== userName && !sharers.includes(name)) sharers.push(name);
    });
    
    // 单人或无人共享时隐藏
    if (sharers.length < 2) {
        bar.classList.add('hidden');
        indicator.classList.add('hidden');
        return;
    }
    
    // 渲染头像条
    bar.classList.remove('hidden');
    barList.innerHTML = '';
    sharers.forEach(name => {
        const isSelf = name === userName;
        const isActive = viewingScreenOf === name;
        
        const item = document.createElement('div');
        item.className = 'screen-share-bar-item' + (isActive ? ' active' : '');
        
        const avatar = document.createElement('div');
        avatar.className = 'screen-share-bar-avatar';
        avatar.textContent = name.charAt(0).toUpperCase();
        
        const nameEl = document.createElement('span');
        nameEl.className = 'screen-share-bar-name';
        nameEl.textContent = isSelf ? name + ' (你)' : name;
        
        item.appendChild(avatar);
        item.appendChild(nameEl);
        
        item.addEventListener('click', () => {
            switchScreenView(name);
        });
        
        barList.appendChild(item);
    });
    
    // 滚动到当前活跃项
    const activeItem = barList.querySelector('.screen-share-bar-item.active');
    if (activeItem) {
        activeItem.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
    
    // 渲染滑动指示器
    indicator.classList.remove('hidden');
    indicator.innerHTML = '';
    const currentIdx = sharers.indexOf(viewingScreenOf);
    sharers.forEach((_, i) => {
        const dot = document.createElement('div');
        dot.className = 'screen-swipe-dot' + (i === currentIdx ? ' active' : '');
        dot.addEventListener('click', () => switchScreenView(sharers[i]));
        indicator.appendChild(dot);
    });
    
    // BUGFIX: V1 当用户停止观看但仍有共享者时，显示恢复观看条
    if (!screenResumeBar || !screenResumeBarList) return;
    // 收集所有共享者
    const allSharers = [];
    if (screenSharing) allSharers.push(userName);
    screenStreams.forEach((_, name) => {
        if (name !== userName && !allSharers.includes(name)) allSharers.push(name);
    });
    // viewingScreenOf === null 且仍有共享者 → 显示恢复条
    if (viewingScreenOf === null && allSharers.length > 0) {
        screenResumeBar.classList.remove('hidden');
        screenResumeBarList.innerHTML = '';
        allSharers.forEach(name => {
            const isSelf = name === userName;
            const item = document.createElement('div');
            item.className = 'screen-resume-bar-item';
            const avatar = document.createElement('div');
            avatar.className = 'screen-resume-bar-avatar';
            avatar.textContent = name.charAt(0).toUpperCase();
            const nameEl = document.createElement('span');
            nameEl.className = 'screen-resume-bar-name';
            nameEl.textContent = isSelf ? name + ' (你)' : name;
            item.appendChild(avatar);
            item.appendChild(nameEl);
            item.addEventListener('click', () => {
                resumeWatchingScreen(name);
            });
            screenResumeBarList.appendChild(item);
        });
    } else {
        screenResumeBar.classList.add('hidden');
    }
}

// 屏幕共享区域左右滑动手势
(function initScreenSwipe() {
    let touchStartX = 0;
    let touchStartY = 0;
    let swiping = false;
    
    const screenWrapper = document.getElementById('screenShareVideo');
    if (!screenWrapper) return;
    
    screenWrapper.addEventListener('touchstart', (e) => {
        const sharers = getScreenSharers();
        if (sharers.length < 2) return;
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
        swiping = true;
    }, { passive: true });
    
    screenWrapper.addEventListener('touchmove', (e) => {
        if (!swiping) return;
        // 判断是否为横向滑动
        const dx = Math.abs(e.touches[0].clientX - touchStartX);
        const dy = Math.abs(e.touches[0].clientY - touchStartY);
        if (dy > dx) {
            swiping = false; // 纵向滑动，放弃
        }
    }, { passive: true });
    
    screenWrapper.addEventListener('touchend', (e) => {
        if (!swiping) return;
        swiping = false;
        
        const dx = e.changedTouches[0].clientX - touchStartX;
        if (Math.abs(dx) < 50) return; // 滑动距离不够
        
        const sharers = getScreenSharers();
        if (sharers.length < 2) return;
        
        const currentIdx = sharers.indexOf(viewingScreenOf);
        let nextIdx;
        if (dx < 0) {
            // 左滑 → 下一个
            nextIdx = (currentIdx + 1) % sharers.length;
        } else {
            // 右滑 → 上一个
            nextIdx = (currentIdx - 1 + sharers.length) % sharers.length;
        }
        
        switchScreenView(sharers[nextIdx]);
    }, { passive: true });
    
    function getScreenSharers() {
        const sharers = [];
        if (screenSharing) sharers.push(userName);
        screenStreams.forEach((_, name) => {
            if (name !== userName && !sharers.includes(name)) sharers.push(name);
        });
        return sharers;
    }
})();

async function joinChannel(channel, opts = {}) {
    // BUGFIX: R7 防止重复加入（快速双击）
    if (joiningChannel) return;
    joiningChannel = true;
    closeDirectCallModal();
    closePullUserModal();

    // BUGFIX: C2/M6 手动加入频道时清除 pendingJoinChannel
    pendingJoinChannel = null;
    if (currentChannel) {
        await leaveChannel();
    }

    document.body.style.cursor = 'wait';

    try {
        // 加入频道时默认关闭麦克风，如果上次是开的或直接语音拉起则自动尝试开启
        localStream = new MediaStream();
        const savedMicState = (() => {
            try { return JSON.parse(localStorage.getItem('mr_state') || '{}').audioEnabled === true; } catch(e) { return false; }
        })();
        const shouldAutoMic = Boolean(savedMicState || opts.autoEnableMic);
        audioEnabled = shouldAutoMic;
        audioTrack = null;

        // BUGFIX: L5/C5 密码保护频道用模态框替代 prompt()（受频道内拉人邀请 bypassPassword 时免输密码）
        let password = '';
        if (channel.hasPassword && !opts.bypassPassword) {
            password = await showPasswordModal(channel.name);
            if (password === null) {
                document.body.style.cursor = '';
                joiningChannel = false; // BUGFIX: R7
                return; // 用户取消
            }
        }

        currentChannel = channel;
        // BUGFIX: M14 缓存频道密码，供断线重连（R2）重新加入时使用
        currentChannel._password = password || '';

        socket.emit('join-channel', { channelId: channel.id, password: password });
        updateAudioButtons();
        updateParticipantsDisplay();
        // v3.11.0: 加入频道即启动 PWA 后台语音保活（静音保活轨 + MediaSession + WakeLock）
        startBackgroundKeepAlive(channel.name);
        // M43: 加入频道后显示输入框工具栏（v2.38）
        chatToolbar.classList.remove('hidden');
        
        // 自动尝试开麦（直接语音拉起或上次开麦态）
        if (shouldAutoMic) {
            await toggleAudio();
        }
    } catch (err) {
        console.error('加入频道失败:', err);
        showAlert('加入频道失败');
    } finally {
        document.body.style.cursor = '';
        joiningChannel = false; // BUGFIX: R7
    }
}

// BUGFIX: C3 提取公共媒体清理函数，供 leaveChannel、kicked、channel-removed 复用
function cleanupAllMedia() {
    // v3.11.0: 离房立即停止 PWA 后台保活与 WakeLock，不额外耗电
    stopBackgroundKeepAlive();
    // 停止本地流
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
        localStream = null;
    }
    // 停止屏幕流
    if (screenStream) {
        if (screenStream._audioSource) {
            try { screenStream._audioSource.disconnect(audioMixDest); } catch(e) {}
            screenStream._audioSource = null;
        }
        screenStream.getTracks().forEach(track => track.stop());
        screenStream = null;
    }
    // 关闭所有 PeerConnection
    peerConnections.forEach(pc => pc.close());
    peerConnections.clear();
    participants.clear();
    // 清理远程音频元素
    remoteAudioElements.forEach(audio => {
        audio.srcObject = null;
        audio.pause();
    });
    remoteAudioElements.clear();
    remoteAudioByUser.clear(); // BUGFIX: M11 同步清理
    Array.from(remoteAudioNodesByUser.keys()).forEach((u) => detachRemoteUserAudioGraph(u));
    // 断开 Web Audio 节点并释放 RNNoise WASM 实例（不关闭 audioContext 以便重用）
    destroyMicProcessingNodes();
    // 清理自定义音频
    stopCustomAudio();
    customAudioBuffer = null;
    customAudioDuration = 0;
    if (customAudioPlayer) customAudioPlayer.classList.add('hidden');
    if (toggleCustomAudioBtn) toggleCustomAudioBtn.classList.remove('active');
    // 清理其他状态
    pendingCandidates.clear();
    screenStreams.clear();
    screenShareMetaByUser.clear();
    manualScreenRotationByUser.clear();
    autoRotateNotifiedUsers.clear();
    clearTimeout(screenOrientationSyncTimer);
    audioTrack = null;
    audioEnabled = false;
    screenSharing = false;
    selfScreenPreviewEnabled = false;
    viewingScreenOf = null;
    currentScreenSharer = null;
    // M39: 离开频道清理语音检测（停止广播 + 清空说话人集合）
    stopSpeakingDetection();
    speakingUsers.clear();
    // v2.4 聊天记录按频道隔离：离开/被踢/清空时清空聊天面板，
    // 防止切换频道后上一个频道的消息混入当前频道
    clearChatMessages();
}

// v2.4 + v3.1.0 清空聊天记录（同步清零未读角标、新消息胶囊与定时条）
function clearChatMessages() {
    chatMessagesList = [];
    pendingImages = [];
    activeScheduledItems = [];
    clearImagePreview();
    clearMentionBadge();
    if (typeof resetChatNewMsgPill === 'function') resetChatNewMsgPill();
    if (typeof renderScheduledBar === 'function') renderScheduledBar();
    if (typeof updateSendBtnState === 'function') updateSendBtnState();
    if (chatMessages) {
        chatMessages.innerHTML = '';
        const empty = document.createElement('div');
        empty.className = 'chat-empty';
        empty.textContent = '开始聊天吧...';
        chatMessages.appendChild(empty);
    }
}

async function leaveChannel(opts = {}) {
    if (!currentChannel) return;
    const prevChannelName = currentChannel.name;

    // RC (v2.67): 离开频道前重置远程控制与画中画状态（服务端会在 leave 时清理会话）
    closeUserVolumePopover();
    exitScreenPip({ keepHidden: true });
    rcResetAll();
    closePullUserModal();
    closeDirectCallModal();
    if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
    collapseMobileChat();
    closeMobileMembersPanel();

    if (screenSharing) {
        await stopScreenShare();
    }

    cleanupAllMedia();
    audioEnabled = false;
    audioTrack = null;

    socket.emit('leave-channel');

    currentChannel = null;
    updateScreenShareBar();
    remoteScreenVideo.srcObject = null;
    showScreenShare(null);

    // 退出聊天全屏 / 共享舞台 / Duo 分屏模式
    room.classList.remove('chat-only', 'mobile-share-stage', 'hud-hidden', 'duo-portrait-chat-split');
    if (toggleChatExpandBtn) toggleChatExpandBtn.classList.remove('active');

    // M43: 离开频道后隐藏工具栏并清理面板状态与频道消息（v2.38 + v3.3.0）
    chatToolbar.classList.add('hidden');
    closeChatPanels();
    scheduledMessage = null;
    clearChatMessages();

    // 重置按钮状态
    updateAudioButtons();
    updateVideoButton();
    toggleScreenShareBtn.classList.remove('screen-active');

    currentChannelName.textContent = '选择一个频道';
    updateParticipantsDisplay();
    updateChannelList();

    if (opts && opts.notify) {
        showChatToast(`已退出频道「${prevChannelName}」`, 'info', 2200);
    }
}

function createChannel() {
    const name = newChannelNameInput.value.trim();
    if (!name) {
        showAlert('请输入频道名称');
        return;
    }
    // BUGFIX: L5 传递密码
    const password = document.getElementById('newChannelPassword')?.value?.trim() || '';

    socket.emit('create-channel', { name: name, password: password });
    // BUGFIX: C2/B6 存储频道名和创建令牌，5秒超时自动清除
    pendingJoinChannel = name;
    createToken = Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    const thisToken = createToken;
    setTimeout(() => {
        if (createToken === thisToken) createToken = null;
        if (pendingJoinChannel === name) pendingJoinChannel = null;
    }, 5000);
    closeModal(createModal);
}

async function toggleAudio() {
    if (!currentChannel) {
        showAlert('请先加入频道');
        return;
    }
    
    const mobile = isMobileDevice();
    
    if (!audioTrack) {
        // 首次开麦，请求麦克风权限
        try {
            const audioConstraints = buildMicAudioConstraints();
            const micStream = await navigator.mediaDevices.getUserMedia({
                audio: audioConstraints,
                video: false
            });
            
            audioTrack = micStream.getAudioTracks()[0];
            enumerateAudioDevices().catch(() => {});
            
            let sendTrack; // 实际发送给 PeerConnection 的音轨
            
            if (mobile && denoiseMode !== 'ai') {
                // 移动端非 AI 模式: 跳过 Web Audio API 管线，直接使用原生音轨（最低功耗）
                sendTrack = audioTrack;
                console.log('[Mobile] 直接使用原生麦克风音轨');
            } else {
                // 桌面端（及移动端 AI 深度降噪模式）: 建立 高通 → RNNoise WASM → 限幅 → GainNode → 混合输出
                try {
                    sendTrack = await ensureMicProcessingChain(micStream);
                } catch (chainErr) {
                    console.warn('[Audio] 建立 AI 降噪管线失败，降级原生音轨:', chainErr);
                    sendTrack = null;
                }
                if (!sendTrack) {
                    sendTrack = audioTrack;
                }
            }
            
            localStream.addTrack(sendTrack);
            console.log('[Audio] sendTrack added to localStream, localStream tracks:', localStream.getTracks().map(t => t.kind + ':' + t.id));
            
            // 填充所有已有的 PeerConnection 的音频
            peerConnections.forEach((pc, peerId) => {
                // BUGFIX: M10 用 getTransceivers() 查找音轨 sender，RTCRtpSender 没有 .receiver 属性
                const transceivers = pc.getTransceivers().map(t => ({
                    mid: t.mid, dir: t.direction,
                    recvKind: t.receiver?.track?.kind || 'none',
                    sendTrackKind: t.sender?.track?.kind || 'none'
                }));
                console.log('[Audio] peer:', peerId, 'transceivers:', JSON.stringify(transceivers));
                const audioTransceiver = pc.getTransceivers().find(t => t.receiver?.track?.kind === 'audio');
                const audioSender = audioTransceiver ? audioTransceiver.sender : null;
                // 备选：从 senders 中按 track.kind 查找（addTrack 创建的 sender）
                const fallbackSender = !audioSender ? pc.getSenders().find(s => s.track?.kind === 'audio') || null : null;
                // BUGFIX: M13 兜底：找 track===null 的 sender（addTransceiver 创建的 sender）
                const nullTrackSender = (!audioSender && !fallbackSender) ? pc.getSenders().find(s => s.track === null) || null : null;
                const finalSender = audioSender || fallbackSender || nullTrackSender;
                console.log('[Audio] peer:', peerId, 'audioSender:', !!finalSender, 'track:', finalSender?.track?.kind || 'null', 'fallback:', !!fallbackSender, 'nullTrack:', !!nullTrackSender);
                
                if (finalSender) {
                    finalSender.replaceTrack(sendTrack).then(() => {
                        console.log('[Audio] replaceTrack 成功');
                        // BUGFIX: B1 renegotiate 错误处理
                        renegotiate(pc, peerId).catch(e => console.warn('[WebRTC] renegotiate:', e.message || e));
                    }).catch(err => {
                        console.error('[Audio] replaceTrack 失败:', err);
                    });
                } else {
                    try {
                        pc.addTrack(sendTrack, localStream);
                        console.log('[Audio] addTrack 成功');
                        // BUGFIX: B1 renegotiate 错误处理
                        renegotiate(pc, peerId).catch(e => console.warn('[WebRTC] renegotiate:', e.message || e));
                    } catch (err) {
                        console.error('[Audio] addTrack 失败:', err);
                    }
                }
            });
            
            audioEnabled = true;
            // M39: 开麦后启动语音检测
            startSpeakingDetection();
        } catch (err) {
            console.error('获取麦克风失败:', err);
            showAlert('无法访问麦克风，请允许权限: ' + (err.name || err.message || err));
            return;
        }
    } else {
        audioEnabled = !audioEnabled;
        audioTrack.enabled = audioEnabled;
        // M39: 关麦停止语音检测（停止广播说话状态）
        if (!audioEnabled) {
            stopSpeakingDetection();
            speakingUsers.delete(userName);
            updateSpeakingIndicators();
        } else {
            startSpeakingDetection();
        }
    }
    
    updateAudioButtons();
    if (currentChannel) updateBackgroundMediaSession(currentChannel.name);
    updateParticipantsDisplay();
    socket.emit('audio-status', { user: userName, enabled: audioEnabled });
    saveState('audioEnabled', audioEnabled);
}

function updateAudioButtons() {
    const btn = toggleAudioBtn.querySelector('svg');
    
    if (audioEnabled) {
        btn.innerHTML = `
            <path d="M12 1a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
            <path d="M19 10v1a7 7 0 0 1-14 0v-1"></path>
            <line x1="12" y1="19" x2="12" y2="23"></line>
        `;
        toggleAudioBtn.classList.add('mic-active');
    } else {
        btn.innerHTML = `
            <path d="M12 1a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"></path>
            <path d="M19 10v1a7 7 0 0 1-14 0v-1"></path>
            <line x1="12" y1="19" x2="12" y2="23"></line>
            <line x1="1" y1="1" x2="23" y2="23"></line>
        `;
        toggleAudioBtn.classList.remove('mic-active');
    }
}

// ====== M39: 语音检测（v2.35）======
// 本地麦克风音量检测 → 状态变化时 emit speaking-status → 服务端广播给同频道
// 其他用户 → 前端监听 speaking-status → 在线用户列表/参与者头像高亮绿圈。
// 检测来源：
//   - 桌面端: Web Audio 管线中 micGainNode 输出分支（不影响主链路）
//   - 移动端: 原生音轨（iOS 跳过 Web Audio）→ 额外 MediaStreamSource → AnalyserNode
function startSpeakingDetection() {
    stopSpeakingDetection();
    if (!audioTrack) return;
    try {
        const mobile = isMobileDevice();
        let source;
        if (!mobile && micGainNode && audioContext) {
            // 桌面端：从麦克风增益节点分出一路（analyser 不连接输出，只读）
            speakingAnalyser = audioContext.createAnalyser();
            speakingAnalyser.fftSize = 512;
            speakingAnalyser.smoothingTimeConstant = 0.4;
            micGainNode.connect(speakingAnalyser);
        } else {
            // 移动端 / 降级：原生音轨创建独立分析链路（不发送）
            const ctx = audioContext || new (window.AudioContext || window.webkitAudioContext)();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            source = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
            speakingAnalyser = ctx.createAnalyser();
            speakingAnalyser.fftSize = 512;
            speakingAnalyser.smoothingTimeConstant = 0.4;
            source.connect(speakingAnalyser);
        }
        speakingPrevState = false;
        speakingHoldCount = 0;
        speakingBelowCount = 0;
        speakingDetectTimer = setInterval(updateSpeakingDetection, 120);
        console.log('[Speaking] 语音检测已启动');
    } catch (err) {
        console.warn('[Speaking] 启动失败（不影响通话）:', err.message || err);
        speakingAnalyser = null;
    }
}

function stopSpeakingDetection() {
    if (speakingDetectTimer) {
        clearInterval(speakingDetectTimer);
        speakingDetectTimer = null;
    }
    speakingAnalyser = null;
    // 离开时若还在说话状态，广播停止（让其他人清掉自己的高亮）
    if (speakingPrevState) {
        socket.emit('speaking-status', { speaking: false });
        speakingPrevState = false;
    }
    speakingHoldCount = 0;
    speakingBelowCount = 0;
}

function updateSpeakingDetection() {
    if (!speakingAnalyser) return;
    try {
        const buf = new Uint8Array(speakingAnalyser.fftSize);
        speakingAnalyser.getByteTimeDomainData(buf);
        // RMS 音量（0~1 归一化）
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
            const v = (buf[i] - 128) / 128;
            sum += v * v;
        }
        const rms = Math.sqrt(sum / buf.length);
        const loud = rms > SPEAKING_RMS_THRESHOLD;
        
        let newState = speakingPrevState;
        if (loud) {
            speakingHoldCount++;
            speakingBelowCount = 0;
            if (speakingHoldCount >= SPEAKING_HOLD_FRAMES) newState = true;
        } else {
            speakingBelowCount++;
            speakingHoldCount = 0;
            if (speakingBelowCount >= SPEAKING_RELEASE_FRAMES) newState = false;
        }
        
        if (newState !== speakingPrevState) {
            speakingPrevState = newState;
            socket.emit('speaking-status', { speaking: newState });
            // 本地 UI 同步（自己的高亮由本地直接更新，不等服务端回包）
            if (newState) speakingUsers.add(userName);
            else speakingUsers.delete(userName);
            updateSpeakingIndicators();
        }
    } catch (err) {
        console.warn('[Speaking] 检测异常:', err.message || err);
    }
}

// 更新所有说话高亮指示（在线用户列表 + 频道参与者列表）
function updateSpeakingIndicators() {
    if (onlineUsersList) {
        onlineUsersList.querySelectorAll('.online-user-item').forEach(item => {
            const name = item.dataset.user;
            if (!name) return;
            item.classList.toggle('speaking', speakingUsers.has(name));
        });
    }
    // 频道参与者列表（左侧栏）+ 语音舞台卡片
    document.querySelectorAll('.channel-participant-item, .voice-stage-card').forEach(row => {
        const name = row.dataset.user;
        if (!name) return;
        row.classList.toggle('speaking', speakingUsers.has(name));
    });
}

// ====== v3.10.0: AI 深度降噪三档无感热切换（零断流、无需重调 getUserMedia） ======
function replaceAudioTrackAcrossPeers(nextTrack) {
    if (!nextTrack || !localStream) return;
    const oldSendTrack = localStream.getAudioTracks()[0];
    if (oldSendTrack === nextTrack) return;
    if (oldSendTrack) localStream.removeTrack(oldSendTrack);
    localStream.addTrack(nextTrack);
    peerConnections.forEach((pc) => {
        const audioTransceiver = pc.getTransceivers().find((t) => t.receiver?.track?.kind === 'audio');
        const audioSender = audioTransceiver ? audioTransceiver.sender : null;
        const fallbackSender = !audioSender ? pc.getSenders().find((s) => s.track?.kind === 'audio') || null : null;
        const nullTrackSender = (!audioSender && !fallbackSender) ? pc.getSenders().find((s) => s.track === null) || null : null;
        const finalSender = audioSender || fallbackSender || nullTrackSender;
        if (finalSender) {
            finalSender.replaceTrack(nextTrack).catch((e) => console.warn('[Denoise] replaceTrack 失败:', e));
        }
    });
}

async function setDenoiseMode(nextMode, nextStrength = denoiseStrength, opts = {}) {
    if (nextMode !== 'ai' && nextMode !== 'standard' && nextMode !== 'off') return;
    if (nextStrength !== 'balanced' && nextStrength !== 'strong') nextStrength = 'balanced';

    denoiseMode = nextMode;
    denoiseStrength = nextStrength;
    denoiseEnabled = denoiseMode !== 'off';
    persistDenoiseSettings();
    updateDenoiseButton();

    if (audioTrack && localStream) {
        try {
            // 若当前在移动端原声直通态切换到 AI 模式，动态接入 RNNoise AudioWorklet 管线
            if (denoiseMode === 'ai' && !rnnoiseWorkletNode && supportsRnnoiseWorklet()) {
                const processedTrack = await ensureMicProcessingChain(new MediaStream([audioTrack]));
                if (processedTrack) {
                    replaceAudioTrackAcrossPeers(processedTrack);
                }
            }

            // 实时更新高通滤波器与 RNNoise Worklet 参数（0ms 无感切换，绝不中断通话）
            if (micHighpassNode) {
                micHighpassNode.frequency.value = denoiseMode === 'off' ? 20 : 85;
            }
            if (rnnoiseWorkletNode) {
                rnnoiseWorkletNode.port.postMessage({
                    type: 'config',
                    mode: denoiseMode,
                    strength: denoiseStrength
                });
            }

            // 原位切换浏览器原生 noiseSuppression（AI 模式由 RNNoise 接管则关掉原生 NS 避免人声发闷）
            const wantBrowserNS = denoiseMode === 'standard' || (denoiseMode === 'ai' && !rnnoiseEngineReady);
            if (typeof audioTrack.applyConstraints === 'function') {
                await audioTrack.applyConstraints({ noiseSuppression: wantBrowserNS }).catch(() => {});
            }
        } catch (err) {
            console.warn('[Denoise] 切换降噪模式异常:', err);
        }
    }

    if (denoisePopoverOpen) {
        renderDenoisePopoverContent();
        positionDenoisePopover();
    }

    if (!opts.silent) {
        const label = denoiseMode === 'ai'
            ? `AI 深度降噪（${denoiseStrength === 'strong' ? '强力净化' : '均衡自然'}）`
            : (denoiseMode === 'standard' ? '标准降噪（系统 + 高通滤波）' : '已关闭降噪（原声直通）');
        showChatToast(label, denoiseMode === 'off' ? 'info' : 'ok', 2000);
    }
}

async function toggleDenoise() {
    const next = denoiseMode === 'off' ? 'ai' : 'off';
    await setDenoiseMode(next, denoiseStrength);
}

function updateDenoiseButton() {
    if (!toggleDenoiseBtn) return;
    const isOn = denoiseMode !== 'off';
    const isAi = denoiseMode === 'ai';
    toggleDenoiseBtn.classList.toggle('active', isOn);
    toggleDenoiseBtn.classList.toggle('denoise-ai', isAi);
    if (isAi) {
        toggleDenoiseBtn.title = `AI 深度降噪（${denoiseStrength === 'strong' ? '强力' : '均衡'} · RNNoise）`;
    } else if (denoiseMode === 'standard') {
        toggleDenoiseBtn.title = '标准降噪（系统降噪 + 85Hz 高通）';
    } else {
        toggleDenoiseBtn.title = '降噪已关闭（点击选择模式）';
    }
    const moreStatus = document.getElementById('moreMenuDenoiseStatus');
    if (moreStatus) {
        moreStatus.textContent = isAi ? 'AI' : (denoiseMode === 'standard' ? '标准' : '关');
        moreStatus.classList.toggle('off', !isOn);
    }
}
updateDenoiseButton();

function closeDenoisePopover() {
    denoisePopoverOpen = false;
    if (denoisePopoverEl) denoisePopoverEl.classList.add('hidden');
}

function positionDenoisePopover() {
    if (!denoisePopoverEl) return;
    const vw = window.innerWidth || document.documentElement.clientWidth || 390;
    const vh = window.innerHeight || document.documentElement.clientHeight || 844;
    const popW = denoisePopoverEl.offsetWidth || 316;
    const popH = denoisePopoverEl.offsetHeight || 280;
    const margin = 12;

    const btn = document.getElementById('toggleDenoiseBtn');
    const btnRect = btn ? btn.getBoundingClientRect() : null;
    const anchorRect = (btnRect && btnRect.width > 0)
        ? btnRect
        : (document.querySelector('.main-controls') || document.body).getBoundingClientRect();

    const centerX = anchorRect.left + anchorRect.width / 2;
    const left = Math.max(margin, Math.min(vw - popW - margin, centerX - popW / 2));
    let top = anchorRect.top - popH - 12;
    if (top < margin) top = Math.min(vh - popH - margin, anchorRect.bottom + 12);
    top = Math.max(margin, top);

    denoisePopoverEl.style.left = Math.round(left) + 'px';
    denoisePopoverEl.style.top = Math.round(top) + 'px';
}

function updateDenoiseMeterLive() {
    if (!denoisePopoverOpen || !denoisePopoverEl) return;
    const statusEl = denoisePopoverEl.querySelector('.denoise-meter-status');
    const dbEl = denoisePopoverEl.querySelector('.denoise-meter-db');
    const fillEl = denoisePopoverEl.querySelector('.denoise-meter-fill');
    if (!statusEl || !fillEl) return;
    const vadPct = Math.round(Math.max(0, Math.min(1, rnnoiseTelemetry.vad || 0)) * 100);
    const isVoice = !rnnoiseTelemetry.gateActive && vadPct >= 30;
    statusEl.textContent = isVoice ? `人声保留中 · VAD ${vadPct}%` : `环境降噪中 · VAD ${vadPct}%`;
    statusEl.classList.toggle('is-voice', isVoice);
    if (dbEl) {
        const db = Number(rnnoiseTelemetry.reductionDb || 0);
        dbEl.textContent = db < -0.5 ? `${db.toFixed(1)} dB` : '0.0 dB';
    }
    fillEl.style.width = `${vadPct}%`;
}

function renderDenoisePopoverContent() {
    if (!denoisePopoverEl) return;
    denoisePopoverEl.innerHTML = '';

    const header = document.createElement('div');
    header.className = 'denoise-pop-header';

    const titleGroup = document.createElement('div');
    titleGroup.className = 'denoise-pop-title-group';
    const title = document.createElement('span');
    title.className = 'denoise-pop-title';
    title.textContent = 'AI 降噪引擎';

    const badge = document.createElement('span');
    const activeRunning = Boolean(audioTrack && rnnoiseEngineReady && denoiseMode === 'ai');
    badge.className = 'denoise-engine-badge' + (activeRunning ? ' is-ready' : '');
    badge.textContent = activeRunning
        ? 'RNNoise 运行中'
        : (supportsRnnoiseWorklet() ? 'RNNoise WASM 就绪' : '浏览器降噪');

    titleGroup.appendChild(title);
    titleGroup.appendChild(badge);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'audio-device-icon-btn';
    closeBtn.title = '关闭';
    closeBtn.setAttribute('aria-label', '关闭');
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>';
    closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeDenoisePopover();
    });

    header.appendChild(titleGroup);
    header.appendChild(closeBtn);
    denoisePopoverEl.appendChild(header);

    const list = document.createElement('div');
    list.className = 'denoise-mode-list';
    const modes = [
        { key: 'ai', name: 'AI 深度降噪', tag: '推荐', desc: 'RNNoise 神经网络 + 神经 VAD 柔门 · 强力消除键盘/风扇/背景杂音' },
        { key: 'standard', name: '标准降噪', tag: '', desc: '系统原生降噪 + 85Hz 高通滤波 · 低功耗防喷麦' },
        { key: 'off', name: '关闭降噪', tag: '', desc: '原声直通 · 适合播放乐器或安静室内环境' }
    ];

    modes.forEach((m) => {
        const isActive = denoiseMode === m.key;
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'denoise-mode-card' + (isActive ? ' active' : '');
        card.dataset.mode = m.key;

        const info = document.createElement('div');
        info.className = 'denoise-mode-info';
        const nm = document.createElement('div');
        nm.className = 'denoise-mode-name';
        nm.textContent = m.name;
        if (m.tag) {
            const tag = document.createElement('span');
            tag.className = 'denoise-mode-tag';
            tag.textContent = m.tag;
            nm.appendChild(tag);
        }
        const desc = document.createElement('div');
        desc.className = 'denoise-mode-desc';
        desc.textContent = m.desc;
        info.appendChild(nm);
        info.appendChild(desc);
        card.appendChild(info);

        if (isActive) {
            const chk = document.createElement('span');
            chk.className = 'audio-device-check';
            chk.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="15" height="15" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
            card.appendChild(chk);
        }

        card.addEventListener('click', (e) => {
            e.stopPropagation();
            setDenoiseMode(m.key, denoiseStrength);
        });
        list.appendChild(card);
    });
    denoisePopoverEl.appendChild(list);

    // AI 深度降噪强度子选项（均衡自然 vs 强力净化）
    const strengthRow = document.createElement('div');
    strengthRow.className = 'denoise-strength-row' + (denoiseMode !== 'ai' ? ' hidden' : '');
    const sLabel = document.createElement('span');
    sLabel.className = 'denoise-strength-label';
    sLabel.textContent = 'AI 净化强度';
    const pills = document.createElement('div');
    pills.className = 'denoise-strength-pills';
    [
        { key: 'balanced', label: '均衡自然' },
        { key: 'strong', label: '强力净化' }
    ].forEach((p) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'denoise-strength-btn' + (denoiseStrength === p.key ? ' active' : '');
        b.dataset.strength = p.key;
        b.textContent = p.label;
        b.addEventListener('click', (e) => {
            e.stopPropagation();
            setDenoiseMode('ai', p.key);
        });
        pills.appendChild(b);
    });
    strengthRow.appendChild(sLabel);
    strengthRow.appendChild(pills);
    denoisePopoverEl.appendChild(strengthRow);

    // 实时神经 VAD 与降噪衰减遥测条（开麦且处于 AI 模式时显示）
    const meter = document.createElement('div');
    meter.className = 'denoise-meter-box' + (denoiseMode !== 'ai' || !audioTrack ? ' hidden' : '');
    meter.innerHTML = `
        <div class="denoise-meter-top">
            <span class="denoise-meter-status">环境监测中...</span>
            <span class="denoise-meter-db">0.0 dB</span>
        </div>
        <div class="denoise-meter-bar"><div class="denoise-meter-fill"></div></div>
    `;
    denoisePopoverEl.appendChild(meter);
    if (denoiseMode === 'ai' && audioTrack) {
        updateDenoiseMeterLive();
    }
}

function openDenoisePopover() {
    if (denoisePopoverOpen) {
        closeDenoisePopover();
        return;
    }
    closeUserVolumePopover();
    closeAudioDevicePopover();
    if (typeof window.__closeMoreMenu === 'function') window.__closeMoreMenu();
    document.querySelectorAll('.control-btn-wrapper.active').forEach((w) => w.classList.remove('active'));

    if (!denoisePopoverEl) {
        denoisePopoverEl = document.createElement('div');
        denoisePopoverEl.id = 'denoisePopover';
        denoisePopoverEl.className = 'denoise-popover hidden';
        denoisePopoverEl.setAttribute('role', 'dialog');
        denoisePopoverEl.setAttribute('aria-label', 'AI 降噪设置');
        denoisePopoverEl.addEventListener('click', (e) => e.stopPropagation());
        denoisePopoverEl.addEventListener('pointerdown', (e) => e.stopPropagation());
        document.body.appendChild(denoisePopoverEl);
    }

    denoisePopoverOpen = true;
    renderDenoisePopoverContent();
    denoisePopoverEl.classList.remove('hidden');
    positionDenoisePopover();
}

document.addEventListener('pointerdown', (e) => {
    if (!denoisePopoverOpen) return;
    if (e.target.closest('#denoisePopover') || e.target.closest('#toggleDenoiseBtn')) return;
    closeDenoisePopover();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && denoisePopoverOpen) closeDenoisePopover();
});

// ====== 自定义音频播放器 ======

// 点击按钮打开文件选择器
if (toggleCustomAudioBtn) {
    toggleCustomAudioBtn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!currentChannel) {
            showAlert('请先加入频道');
            return;
        }
        // 动态创建文件输入以兼容 iOS Safari
        if (customAudioFileInput) customAudioFileInput.remove();
        const input = document.createElement('input');
        input.type = 'file';
        input.id = 'customAudioFileInput';
        input.accept = 'audio/*';
        input.style.display = 'none';
        input.addEventListener('change', handleCustomAudioFile);
        document.body.appendChild(input);
        // 重新获取引用
        window._customAudioInput = input;
        input.click();
    });
}

// 处理音频文件选择
function handleCustomAudioFile(e) {
    const file = e.target.files[0];
    if (!file) return;

    // 检查文件类型
    const supportedTypes = ['audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/webm',
        'audio/mp4', 'audio/aac', 'audio/flac', 'audio/x-wav', 'audio/mp3'];
    const ext = file.name.split('.').pop().toLowerCase();
    const supportedExts = ['mp3', 'wav', 'ogg', 'webm', 'm4a', 'aac', 'flac', 'opus'];
    if (!supportedTypes.includes(file.type) && !supportedExts.includes(ext)) {
        showAlert('不支持的音频格式。支持的格式：MP3、WAV、OGG、WebM、M4A、AAC、FLAC、Opus');
        return;
    }

    // 检查文件大小（限制 30MB）
    if (file.size > 30 * 1024 * 1024) {
        showAlert('文件太大，请选择 30MB 以内的音频文件');
        return;
    }

    // 停止当前播放
    stopCustomAudio();

    // 读取并解码音频文件
    const reader = new FileReader();
    reader.onload = async (ev) => {
        try {
            const arrayBuffer = ev.target.result;

            // 确保 AudioContext 存在且运行
            if (!audioContext) {
                audioContext = new (window.AudioContext || window.webkitAudioContext)();
            }
            if (audioContext.state === 'suspended') {
                await audioContext.resume();
            }

            // 解码音频数据
            const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
            customAudioBuffer = audioBuffer;
            customAudioDuration = audioBuffer.duration;
            customAudioPausedAt = 0;

            // 显示播放器
            customAudioName.textContent = file.name;
            updateCustomAudioTime(0);
            customAudioPlayer.classList.remove('hidden');
            toggleCustomAudioBtn.classList.add('active');

            console.log('[CustomAudio] 已加载:', file.name,
                '时长:', audioBuffer.duration.toFixed(1) + 's',
                '采样率:', audioBuffer.sampleRate + 'Hz',
                '声道:', audioBuffer.numberOfChannels);
        } catch (err) {
            console.error('[CustomAudio] 解码失败:', err);
            showAlert('音频解码失败: ' + (err.message || err));
            cleanupCustomAudio();
        }
    };
    reader.onerror = () => {
        showAlert('文件读取失败');
        cleanupCustomAudio();
    };
    reader.readAsArrayBuffer(file);

    // 清理临时 input
    setTimeout(() => { if (e.target) e.target.remove(); }, 100);
}

// 播放/暂停
if (customAudioPlayBtn) {
    customAudioPlayBtn.addEventListener('click', () => {
        if (customAudioPlaying) {
            pauseCustomAudio();
        } else {
            playCustomAudio();
        }
    });
}

// 播放自定义音频
function playCustomAudio() {
    if (!customAudioBuffer || !audioContext) return;

    // 确保 AudioContext 运行
    if (audioContext.state === 'suspended') {
        audioContext.resume();
    }

    // 创建新的 AudioBufferSourceNode（一次性的）
    customAudioSource = audioContext.createBufferSource();
    customAudioSource.buffer = customAudioBuffer;

    // 创建增益节点（音量控制）
    customAudioGainNode = audioContext.createGain();
    customAudioGainNode.gain.value = (customAudioVolume ? customAudioVolume.value / 100 : 0.8);

    // 连接到输出
    customAudioSource.connect(customAudioGainNode);

    // 路由到 audioMixDest（混入频道语音）
    if (audioMixDest) {
        customAudioGainNode.connect(audioMixDest);
        console.log('[CustomAudio] 路由到 audioMixDest → WebRTC');
    } else {
        // 没有 audioMixDest 时，直接输出到扬声器（仅本地听到）
        customAudioGainNode.connect(audioContext.destination);
        console.log('[CustomAudio] audioMixDest 不可用，仅本地播放');
    }

    // 从暂停位置开始播放
    const offset = customAudioPausedAt;
    customAudioSource.start(0, offset);
    customAudioStartTime = audioContext.currentTime - offset;
    customAudioPlaying = true;

    // 播放结束时
    customAudioSource.onended = () => {
        if (customAudioPlaying) {
            // 自然播放完毕
            customAudioPlaying = false;
            customAudioPausedAt = 0;
            updateCustomAudioTime(0);
            updateCustomAudioPlayButton();
            stopCustomAudioTimeUpdate();
            console.log('[CustomAudio] 播放完毕');
        }
    };

    // 更新 UI
    updateCustomAudioPlayButton();
    startCustomAudioTimeUpdate();
    console.log('[CustomAudio] 开始播放，偏移:', offset.toFixed(1) + 's');
}

// 暂停
function pauseCustomAudio() {
    if (!customAudioPlaying || !customAudioSource) return;

    // 记录当前位置
    customAudioPausedAt = audioContext.currentTime - customAudioStartTime;
    if (customAudioPausedAt >= customAudioDuration) {
        customAudioPausedAt = 0;
    }

    // 停止并断开当前 source
    try { customAudioSource.stop(); } catch (e) { /* 可能已停止 */ }
    customAudioSource.disconnect();
    customAudioSource = null;

    if (customAudioGainNode) {
        customAudioGainNode.disconnect();
        customAudioGainNode = null;
    }

    customAudioPlaying = false;
    updateCustomAudioPlayButton();
    stopCustomAudioTimeUpdate();
    updateCustomAudioTime(customAudioPausedAt);
    console.log('[CustomAudio] 暂停于:', customAudioPausedAt.toFixed(1) + 's');
}

// 停止
if (customAudioStopBtn) {
    customAudioStopBtn.addEventListener('click', stopCustomAudio);
}

function stopCustomAudio() {
    if (customAudioSource) {
        try { customAudioSource.stop(); } catch (e) { }
        customAudioSource.disconnect();
        customAudioSource = null;
    }
    if (customAudioGainNode) {
        customAudioGainNode.disconnect();
        customAudioGainNode = null;
    }
    customAudioPlaying = false;
    customAudioPausedAt = 0;
    updateCustomAudioPlayButton();
    stopCustomAudioTimeUpdate();
    updateCustomAudioTime(0);
}

// 关闭播放器
if (customAudioCloseBtn) {
    customAudioCloseBtn.addEventListener('click', () => {
        stopCustomAudio();
        customAudioBuffer = null;
        customAudioDuration = 0;
        customAudioPlayer.classList.add('hidden');
        toggleCustomAudioBtn.classList.remove('active');
    });
}

// 音量控制
if (customAudioVolume) {
    customAudioVolume.addEventListener('input', () => {
        if (customAudioGainNode) {
            customAudioGainNode.gain.value = customAudioVolume.value / 100;
        }
    });
}

// 更新时间显示
function updateCustomAudioTime(seconds) {
    if (!customAudioTime) return;
    const s = Math.max(0, Math.min(seconds, customAudioDuration || 0));
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    customAudioTime.textContent = String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

function startCustomAudioTimeUpdate() {
    stopCustomAudioTimeUpdate();
    customAudioTimeInterval = setInterval(() => {
        if (!customAudioPlaying || !audioContext) return;
        const elapsed = audioContext.currentTime - customAudioStartTime;
        updateCustomAudioTime(elapsed);
        if (elapsed >= customAudioDuration) {
            stopCustomAudioTimeUpdate();
        }
    }, 200);
}

function stopCustomAudioTimeUpdate() {
    if (customAudioTimeInterval) {
        clearInterval(customAudioTimeInterval);
        customAudioTimeInterval = null;
    }
}

function updateCustomAudioPlayButton() {
    if (!customAudioPlayBtn) return;
    if (customAudioPlaying) {
        customAudioPlayBtn.classList.add('playing');
        customAudioPlayBtn.title = '暂停';
    } else {
        customAudioPlayBtn.classList.remove('playing');
        customAudioPlayBtn.title = '播放';
    }
}

// 清理自定义音频资源
function cleanupCustomAudio() {
    stopCustomAudio();
    customAudioBuffer = null;
    customAudioDuration = 0;
    customAudioPlayer.classList.add('hidden');
    toggleCustomAudioBtn.classList.remove('active');
}

function toggleTts() {
    ttsEnabled = !ttsEnabled;
    updateTtsButton();
    saveState('ttsEnabled', ttsEnabled);
    if (ttsEnabled) {
        if (isIOS() && pendingTtsMessages.length > 0) {
            showTtsPrompt();
        } else if ('speechSynthesis' in window) {
            window.speechSynthesis.resume();
        }
    } else {
        pendingTtsMessages.length = 0;
        hideTtsPrompt();
        if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    }
}

function updateTtsButton() {
    if (!toggleTtsBtn) return;
    if (ttsEnabled) {
        toggleTtsBtn.classList.add('active');
        toggleTtsBtn.title = '聊天TTS（已开启）';
    } else {
        toggleTtsBtn.classList.remove('active');
        toggleTtsBtn.title = '聊天TTS（已关闭）';
    }
}

function getTtsText(data) {
    if (!data || data.type !== 'text' || !data.message) return '';
    return String(data.message)
        .replace(/https?:\/\/\S+/gi, '链接')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, TTS_MAX_CHARS);
}

function getPreferredTtsVoice() {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices();
    return voices.find(v => /^zh[-_]?CN/i.test(v.lang)) ||
           voices.find(v => /^zh/i.test(v.lang)) ||
           voices.find(v => /Chinese|Mandarin|中文|普通话/i.test(v.name)) ||
           voices[0] ||
           null;
}

function createTtsUtterance(text) {
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = getPreferredTtsVoice();
    if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang || 'zh-CN';
    } else {
        utterance.lang = 'zh-CN';
    }
    utterance.rate = 1;
    utterance.pitch = 1;
    utterance.volume = 1;
    return utterance;
}

function enqueueTtsMessage(data) {
    pendingTtsMessages.push(data);
    while (pendingTtsMessages.length > TTS_PENDING_MAX) {
        pendingTtsMessages.shift();
    }
}

function showTtsPrompt() {
    if (!isIOS() || !ttsEnabled || !videoEnabled || pendingTtsMessages.length === 0) return;
    if (!ttsPromptEl) {
        ttsPromptEl = document.createElement('button');
        ttsPromptEl.className = 'tts-play-prompt';
        ttsPromptEl.type = 'button';
        ttsPromptEl.addEventListener('click', (e) => {
            e.stopPropagation();
            flushPendingTtsMessages();
        });
        document.body.appendChild(ttsPromptEl);
    }
    ttsPromptEl.textContent = `播放 ${pendingTtsMessages.length} 条TTS`;
    ttsPromptEl.classList.remove('hidden');
}

function hideTtsPrompt() {
    if (ttsPromptEl) ttsPromptEl.classList.add('hidden');
}

function flushPendingTtsMessages() {
    if (!ttsEnabled || !videoEnabled) return;
    const queue = pendingTtsMessages.splice(0, pendingTtsMessages.length);
    hideTtsPrompt();
    queue.forEach(data => speakChatMessage(data, { fromUserGesture: true }));
}

function speakChatMessage(data, options = {}) {
    if (!ttsEnabled || !videoEnabled) return;
    if (data.user === userName) return;
    if (!data.tts) return;
    if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') {
        console.warn('[TTS] 当前浏览器不支持 SpeechSynthesis');
        return;
    }

    const text = getTtsText(data);
    if (!text) return;

    if (isIOS() && !options.fromUserGesture) {
        enqueueTtsMessage(data);
        showTtsPrompt();
        return;
    }

    window.speechSynthesis.resume();
    const utterance = createTtsUtterance(`${data.user}说：${text}`);
    window.speechSynthesis.speak(utterance);
}

function toggleVideo() {
    videoEnabled = !videoEnabled;
    updateVideoButton();
    saveState('videoEnabled', videoEnabled);
    if (!videoEnabled && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
        pendingTtsMessages.length = 0;
        hideTtsPrompt();
    } else if (videoEnabled && ttsEnabled) {
        if (isIOS()) {
            showTtsPrompt();
        } else {
            flushPendingTtsMessages();
        }
    }
    
    // v3.7.0: 统一通过 Web Audio 主增益总线 + 底层 <audio> 兜底控制全部远程音频与共享视频
    if (videoEnabled) {
        resumeRemotePlaybackContext();
    }
    syncAllRemoteAudioOutput();
}

function updateVideoButton() {
    const btn = toggleVideoBtn.querySelector('svg');
    
    if (videoEnabled) {
        btn.innerHTML = `
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
            <path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>
            <path d="M19.07 4.93a10 10 0 0 1 0 14.14"></path>
        `;
        toggleVideoBtn.classList.add('speaker-active');
    } else {
        btn.innerHTML = `
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon>
            <line x1="23" y1="9" x2="17" y2="15"></line>
            <line x1="17" y1="9" x2="23" y2="15"></line>
        `;
        toggleVideoBtn.classList.remove('speaker-active');
    }
}

function syncSavedControlButtons() {
    updateAudioButtons();
    updateVideoButton();
    updateTtsButton();
}

syncSavedControlButtons();

// ====== v3.14.0: 借鉴 RemoteDesk 的共享屏幕高分辨率/高刷新率优化引擎 ======
// 1) 4 档画质/帧率预设（流畅 720p60 / 高清 1080p60·8M / 电竞 1080p60·14M / 原画 4K60·20M）
// 2) SDP 视频段 b=AS / b=TIAS / x-google-min/start/max-bitrate 注入（突破 WebRTC 初期 300kbps 压糊）
// 3) H.264 GPU 硬编硬解优先（AV1/VP9 次之，VP8 兜底）
// 4) RTCRtpSender 锁定 scaleResolutionDownBy=1.0 + degradationPreference + high priority + 晚加入成员同步
// 5) 共享中无感热切档位 + getStats() 实时分辨率/FPS/码率/RTT 状态条
const SCREEN_SHARE_PRESET_KEY = 'mr_screen_share_preset_v1';
const SCREEN_SHARE_PRESETS = {
    smooth: {
        key: 'smooth',
        shortLabel: '720p60',
        title: '流畅高帧',
        desc: '720p · 60fps · 4 Mbps（优先帧率）',
        maxWidth: 1280,
        maxHeight: 720,
        fps: 60,
        bitrateKbps: 4000,
        degradationPreference: 'maintain-framerate',
        contentHint: 'motion'
    },
    balanced: {
        key: 'balanced',
        shortLabel: '1080p60',
        title: '高清高帧',
        desc: '1080p · 60fps · 8 Mbps（清晰均衡）',
        maxWidth: 1920,
        maxHeight: 1080,
        fps: 60,
        bitrateKbps: 8000,
        degradationPreference: 'maintain-resolution',
        contentHint: 'detail'
    },
    gaming: {
        key: 'gaming',
        shortLabel: '1080p60·14M',
        title: '电竞高码',
        desc: '1080p · 60fps · 14 Mbps（丝滑低拖影）',
        maxWidth: 1920,
        maxHeight: 1080,
        fps: 60,
        bitrateKbps: 14000,
        degradationPreference: 'maintain-framerate',
        contentHint: 'motion'
    },
    ultra: {
        key: 'ultra',
        shortLabel: '原画4K60',
        title: '原画超清',
        desc: '原生/4K · 60fps · 20 Mbps（极致文字锐度）',
        maxWidth: 3840,
        maxHeight: 2160,
        fps: 60,
        bitrateKbps: 20000,
        degradationPreference: 'maintain-resolution',
        contentHint: 'detail'
    }
};

let activeScreenPresetKey = (() => {
    try {
        const saved = localStorage.getItem(SCREEN_SHARE_PRESET_KEY);
        if (saved && SCREEN_SHARE_PRESETS[saved]) return saved;
    } catch (e) {}
    return 'balanced';
})();

let screenQualityPopoverEl = null;
let screenQualityStatsTimer = null;
let screenStatsLastBytes = 0;
let screenStatsLastTs = 0;
let screenStatsLastPeer = null;
let activeVideoCodecLabel = '';

function getActiveScreenSharePreset() {
    return SCREEN_SHARE_PRESETS[activeScreenPresetKey] || SCREEN_SHARE_PRESETS.balanced;
}

// 仅修改 m=video 段码率（绝不触碰 m=audio 的 Opus fmtp），防止浏览器按 300~500kbps 起步压糊画面
function boostVideoSdpBitrate(sdp, maxKbps) {
    if (!sdp || typeof sdp !== 'string') return sdp;
    const clampedMax = Math.max(2000, Math.min(30000, Math.round(Number(maxKbps) || 8000)));
    const startKbps = Math.max(2000, Math.round(clampedMax * 0.85));
    const minKbps = Math.max(1500, Math.round(clampedMax * 0.5));
    const lines = sdp.split(/\r?\n/);
    const out = [];
    let inVideo = false;
    let addedBandwidth = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('m=video')) {
            inVideo = true;
            addedBandwidth = false;
            out.push(line);
            continue;
        }
        if (line.startsWith('m=')) {
            inVideo = false;
            out.push(line);
            continue;
        }
        if (inVideo && (line.startsWith('b=AS:') || line.startsWith('b=TIAS:'))) {
            continue; // 替换旧带宽行，防止重复叠加
        }
        if (inVideo && line.startsWith('c=IN ') && !addedBandwidth) {
            out.push(line);
            out.push(`b=AS:${clampedMax}`);
            out.push(`b=TIAS:${clampedMax * 1000}`);
            addedBandwidth = true;
            continue;
        }
        if (inVideo && line.startsWith('a=fmtp:')) {
            const cleaned = line
                .replace(/;?\s*x-google-(?:min|start|max)-bitrate=\d+/g, '')
                .replace(/;+$/, '');
            const sep = cleaned.includes(' ') ? ';' : ' ';
            out.push(`${cleaned}${sep}x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${clampedMax}`);
            continue;
        }
        out.push(line);
    }
    return out.join('\r\n');
}

// 优先选择 H.264 硬件编解码（优先 High Profile），其次 AV1/VP9，兜底 VP8
function preferHardwareVideoCodecs(pc) {
    if (!pc || typeof pc.getTransceivers !== 'function') return;
    try {
        const caps = (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities)
            ? RTCRtpSender.getCapabilities('video')
            : null;
        if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

        const scoreCodec = (c) => {
            const mime = String(c.mimeType || '').toLowerCase();
            const fmtp = String(c.sdpFmtpLine || '').toLowerCase();
            if (mime === 'video/h264') {
                if (fmtp.includes('profile-level-id=6400')) return 100; // H.264 High Profile
                if (fmtp.includes('profile-level-id=42e0')) return 95;  // Constrained Baseline
                return 90;
            }
            if (mime === 'video/av1') return 80;
            if (mime === 'video/vp9') return 75;
            if (mime === 'video/vp8') return 60;
            return 10; // rtx / red / ulpfec 保留在后
        };

        const sorted = [...caps.codecs].sort((a, b) => scoreCodec(b) - scoreCodec(a));
        pc.getTransceivers().forEach((tr) => {
            const isVideo = tr.sender?.track?.kind === 'video' || tr.receiver?.track?.kind === 'video';
            if (isVideo && typeof tr.setCodecPreferences === 'function') {
                try { tr.setCodecPreferences(sorted); } catch (e) {}
            }
        });
    } catch (e) {}
}

// 对指定 PeerConnection 的视频 Sender 下发完整高画质/高帧率编码参数
async function applyVideoSenderEncodingParams(pc, preset = getActiveScreenSharePreset()) {
    if (!pc || typeof pc.getSenders !== 'function') return false;
    const vSender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (!vSender || typeof vSender.getParameters !== 'function' || typeof vSender.setParameters !== 'function') {
        return false;
    }
    try {
        const params = vSender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
        }
        params.degradationPreference = preset.degradationPreference || 'maintain-resolution';
        const enc = params.encodings[0];
        enc.maxBitrate = (preset.bitrateKbps || 8000) * 1000;
        enc.maxFramerate = preset.fps || 60;
        enc.scaleResolutionDownBy = 1.0;
        enc.priority = 'high';
        enc.networkPriority = 'high';
        try {
            await vSender.setParameters(params);
            return true;
        } catch (extErr) {
            // 部分浏览器不支持 priority / networkPriority 或 degradationPreference，回退核心参数
            delete enc.priority;
            delete enc.networkPriority;
            try {
                await vSender.setParameters(params);
                return true;
            } catch (_) {
                delete params.degradationPreference;
                await vSender.setParameters(params);
                return true;
            }
        }
    } catch (err) {
        console.warn('[ScreenQuality] setParameters 失败:', err && err.message ? err.message : err);
        return false;
    }
}

function closeScreenQualityPopover() {
    if (screenQualityPopoverEl) {
        screenQualityPopoverEl.classList.add('hidden');
    }
}

function renderScreenQualityPopover() {
    if (!screenQualityPopoverEl) return;
    const cur = getActiveScreenSharePreset();
    screenQualityPopoverEl.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'screen-quality-popover-head';
    head.innerHTML = `<span>共享画质与刷新率</span><span class="screen-quality-popover-codec">${activeVideoCodecLabel || 'H.264 优先'}</span>`;
    screenQualityPopoverEl.appendChild(head);

    Object.values(SCREEN_SHARE_PRESETS).forEach((p) => {
        const opt = document.createElement('button');
        opt.type = 'button';
        opt.className = 'screen-quality-opt' + (p.key === cur.key ? ' active' : '');
        opt.dataset.preset = p.key;
        opt.innerHTML = `
            <div class="screen-quality-opt-top">
                <span>${p.title}</span>
                <span>${p.key === cur.key ? '✓ ' : ''}${p.shortLabel}</span>
            </div>
            <div class="screen-quality-opt-sub">${p.desc}</div>
        `;
        opt.addEventListener('click', (e) => {
            e.stopPropagation();
            setScreenSharePreset(p.key);
            closeScreenQualityPopover();
        });
        screenQualityPopoverEl.appendChild(opt);
    });
}

function openScreenQualityPopover(anchorEl) {
    if (!screenQualityPopoverEl) {
        screenQualityPopoverEl = document.createElement('div');
        screenQualityPopoverEl.id = 'screenQualityPopover';
        screenQualityPopoverEl.className = 'screen-quality-popover hidden';
        screenQualityPopoverEl.setAttribute('role', 'dialog');
        screenQualityPopoverEl.setAttribute('aria-label', '共享画质与帧率');
        screenQualityPopoverEl.addEventListener('click', (e) => e.stopPropagation());
        screenQualityPopoverEl.addEventListener('pointerdown', (e) => e.stopPropagation());
        document.body.appendChild(screenQualityPopoverEl);
    }
    const isOpen = !screenQualityPopoverEl.classList.contains('hidden');
    if (isOpen) {
        closeScreenQualityPopover();
        return;
    }
    renderScreenQualityPopover();
    screenQualityPopoverEl.classList.remove('hidden');

    const anchor = anchorEl || screenQualityBtn;
    if (anchor) {
        const r = anchor.getBoundingClientRect();
        const pw = 248;
        const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.left));
        const top = Math.min(window.innerHeight - 260, r.bottom + 8);
        screenQualityPopoverEl.style.left = `${Math.round(left)}px`;
        screenQualityPopoverEl.style.top = `${Math.round(Math.max(12, top))}px`;
    }
}

document.addEventListener('pointerdown', (e) => {
    if (screenQualityPopoverEl && !screenQualityPopoverEl.classList.contains('hidden')) {
        if (!e.target.closest('#screenQualityPopover') && !e.target.closest('#screenQualityBtn')) {
            closeScreenQualityPopover();
        }
    }
});

async function setScreenSharePreset(presetKey, opts = {}) {
    if (!SCREEN_SHARE_PRESETS[presetKey]) return;
    const prev = getActiveScreenSharePreset();
    activeScreenPresetKey = presetKey;
    try { localStorage.setItem(SCREEN_SHARE_PRESET_KEY, presetKey); } catch (e) {}
    const preset = getActiveScreenSharePreset();
    syncScreenQualityControls();

    if (screenSharing && screenStream) {
        const vt = screenStream.getVideoTracks()[0];
        if (vt) {
            try { vt.contentHint = preset.contentHint || 'detail'; } catch (e) {}
            if (!isIOS() && typeof vt.applyConstraints === 'function') {
                try {
                    await vt.applyConstraints({
                        width: { ideal: preset.maxWidth },
                        height: { ideal: preset.maxHeight },
                        frameRate: { ideal: preset.fps, max: preset.fps }
                    });
                } catch (e) {
                    console.warn('[ScreenQuality] applyConstraints 回退:', e && e.message ? e.message : e);
                }
            }
        }
        const needRenegotiate = opts.renegotiate || preset.bitrateKbps > prev.bitrateKbps;
        for (const [peerId, pc] of peerConnections.entries()) {
            preferHardwareVideoCodecs(pc);
            await applyVideoSenderEncodingParams(pc, preset);
            if (needRenegotiate) {
                renegotiate(pc, peerId).catch((e) => console.warn('[ScreenQuality] renegotiate:', e && e.message ? e.message : e));
            }
        }
        if (!opts.silent && typeof showChatToast === 'function') {
            showChatToast(`已切换共享画质：${preset.title}（${preset.shortLabel}）`, 'ok', 2200);
        }
    } else if (!opts.silent && typeof showChatToast === 'function') {
        showChatToast(`默认共享画质已设为：${preset.title}（${preset.shortLabel}）`, 'info', 2000);
    }
}

function stopScreenQualityStatsLoop() {
    if (screenQualityStatsTimer) {
        clearInterval(screenQualityStatsTimer);
        screenQualityStatsTimer = null;
    }
    screenStatsLastBytes = 0;
    screenStatsLastTs = 0;
    screenStatsLastPeer = null;
    if (screenQualityStatsEl) {
        screenQualityStatsEl.textContent = '';
        screenQualityStatsEl.classList.add('hidden');
    }
}

async function sampleScreenQualityStatsOnce() {
    if (!screenQualityStatsEl) return;
    const containerVisible = screenShareContainer && !screenShareContainer.classList.contains('hidden');
    if (!containerVisible && !screenSharing) {
        stopScreenQualityStatsLoop();
        return;
    }

    let w = 0;
    let h = 0;
    let fps = 0;
    let kbps = 0;
    let rtt = null;
    let codecName = '';

    // 确定目标 PeerConnection（观看他人读 inbound-rtp；自己共享读 outbound-rtp）
    const isViewingRemote = Boolean(viewingScreenOf && viewingScreenOf !== userName);
    let targetPeer = null;
    let pc = null;
    if (isViewingRemote) {
        targetPeer = viewingScreenOf;
        pc = peerConnections.get(viewingScreenOf) || null;
    } else if (screenSharing) {
        for (const [pid, p] of peerConnections.entries()) {
            if (p && p.connectionState !== 'closed') {
                targetPeer = pid;
                pc = p;
                break;
            }
        }
    }

    if (targetPeer !== screenStatsLastPeer) {
        screenStatsLastPeer = targetPeer;
        screenStatsLastBytes = 0;
        screenStatsLastTs = 0;
    }

    if (pc && typeof pc.getStats === 'function') {
        try {
            const stats = await pc.getStats();
            const codecs = new Map();
            let activeRtp = null;
            let activePair = null;
            stats.forEach((r) => {
                if (r.type === 'codec') codecs.set(r.id, r);
                if (r.type === 'candidate-pair' && (r.nominated || r.state === 'succeeded')) {
                    if (!activePair || r.nominated) activePair = r;
                }
                if (isViewingRemote && r.type === 'inbound-rtp' && r.kind === 'video') {
                    activeRtp = r;
                } else if (!isViewingRemote && r.type === 'outbound-rtp' && r.kind === 'video') {
                    activeRtp = r;
                }
            });
            if (activeRtp) {
                w = activeRtp.frameWidth || 0;
                h = activeRtp.frameHeight || 0;
                fps = Math.round(activeRtp.framesPerSecond || 0);
                const bytes = isViewingRemote ? (activeRtp.bytesReceived || 0) : (activeRtp.bytesSent || 0);
                const now = activeRtp.timestamp || Date.now();
                if (screenStatsLastTs > 0 && now > screenStatsLastTs && bytes >= screenStatsLastBytes) {
                    kbps = Math.round(((bytes - screenStatsLastBytes) * 8) / (now - screenStatsLastTs));
                }
                screenStatsLastBytes = bytes;
                screenStatsLastTs = now;
                if (activeRtp.codecId && codecs.has(activeRtp.codecId)) {
                    const mime = String(codecs.get(activeRtp.codecId).mimeType || '');
                    codecName = mime.replace(/^video\//i, '').toUpperCase();
                }
            }
            if (activePair && typeof activePair.currentRoundTripTime === 'number') {
                rtt = Math.max(1, Math.round(activePair.currentRoundTripTime * 1000));
            }
        } catch (e) {}
    }

    // 兜底：从本地 video 元素或本地屏幕轨道读取分辨率与帧率
    if ((!w || !h) && remoteScreenVideo && remoteScreenVideo.videoWidth > 0) {
        w = remoteScreenVideo.videoWidth;
        h = remoteScreenVideo.videoHeight;
    }
    if ((!w || !h || !fps) && !isViewingRemote && screenSharing && screenStream) {
        const vt = screenStream.getVideoTracks()[0];
        const st = vt && typeof vt.getSettings === 'function' ? vt.getSettings() : null;
        if (st) {
            if (!w && st.width) w = Math.round(st.width);
            if (!h && st.height) h = Math.round(st.height);
            if (!fps && st.frameRate) fps = Math.round(st.frameRate);
        }
    }

    if (codecName) activeVideoCodecLabel = codecName;
    const parts = [];
    if (w && h) parts.push(`${w}×${h}`);
    if (fps > 0) parts.push(`${fps} fps`);
    if (kbps > 0) {
        parts.push(kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbps` : `${kbps} kbps`);
    }
    if (rtt !== null) parts.push(`${rtt} ms`);
    if (codecName) parts.push(codecName);

    if (parts.length > 0) {
        screenQualityStatsEl.textContent = parts.join(' · ');
        screenQualityStatsEl.classList.remove('hidden');
    } else {
        screenQualityStatsEl.classList.add('hidden');
    }
}

function startScreenQualityStatsLoop() {
    if (screenQualityStatsTimer) return;
    sampleScreenQualityStatsOnce();
    screenQualityStatsTimer = setInterval(sampleScreenQualityStatsOnce, 1000);
}

function syncScreenQualityControls() {
    const preset = getActiveScreenSharePreset();
    if (screenQualityBtn) {
        screenQualityBtn.textContent = preset.shortLabel;
        screenQualityBtn.title = `共享画质：${preset.title}（${preset.desc}），点击切换`;
        screenQualityBtn.classList.toggle('hidden', !screenSharing);
    }
    if (!screenSharing) {
        closeScreenQualityPopover();
        activeVideoCodecLabel = '';
    }
    const containerVisible = screenShareContainer && !screenShareContainer.classList.contains('hidden');
    if (containerVisible && (viewingScreenOf || screenSharing)) {
        startScreenQualityStatsLoop();
    } else {
        stopScreenQualityStatsLoop();
    }
}

if (screenQualityBtn) {
    bindInstantTap(screenQualityBtn, () => {
        openScreenQualityPopover(screenQualityBtn);
    });
}

function updateScreenShareButton() {
    const btn = toggleScreenShareBtn.querySelector('svg');
    
    if (screenSharing) {
        btn.innerHTML = `
            <rect x="2" y="3" width="20" height="14" rx="2"></rect>
            <rect x="9" y="7" width="6" height="6" fill="currentColor" stroke="none"></rect>
            <line x1="8" y1="21" x2="16" y2="21"></line>
            <line x1="12" y1="17" x2="12" y2="21"></line>
        `;
        toggleScreenShareBtn.classList.add('screen-active');
    } else {
        btn.innerHTML = `
            <rect x="2" y="3" width="20" height="14" rx="2"></rect>
            <line x1="8" y1="21" x2="16" y2="21"></line>
            <line x1="12" y1="17" x2="12" y2="21"></line>
        `;
        toggleScreenShareBtn.classList.remove('screen-active');
    }
}

async function toggleScreenShare() {
    if (!currentChannel) {
        showAlert('请先加入频道');
        return;
    }
    
    if (screenSharing) {
        await stopScreenShare();
    } else {
        await startScreenShare();
    }
}

async function startScreenShare() {
    try {
        const iOS = isIOS();
        // 对齐测试环境(v2.69)：零弹窗直接进系统选择器
        // （移除原 iOS 提示/确认 ×3 与 M18 共享范围 confirm 弹窗链）
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            showAlert(iOS ? '当前 iOS 浏览器暂不支持发起屏幕共享，可观看他人共享画面' : '此浏览器不支持屏幕共享');
            return;
        }

        const preset = getActiveScreenSharePreset();
        let constraints = {
            video: true,
            audio: true  // 请求屏幕音频（需要选择"标签页"共享才能捕获声音）
        };
        
        if (!iOS) {
            constraints.video = {
                cursor: 'always',
                // 按用户指令：优先整个屏幕共享；分辨率与帧率按 RemoteDesk 风格画质预设动态申请（支持至 4K/60fps）
                displaySurface: 'monitor',
                monitorTypeSurfaces: 'include',  // 明确提供"整个屏幕"选项（不支持的浏览器忽略此键）
                width: { ideal: preset.maxWidth },
                height: { ideal: preset.maxHeight },
                frameRate: { ideal: preset.fps, max: preset.fps }
            };
        }
        
        console.log('请求屏幕共享，约束:', constraints);
        
        if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
            showAlert('您的浏览器不支持屏幕共享');
            return;
        }
        
        try {
            screenStream = await navigator.mediaDevices.getDisplayMedia(constraints);
            console.log('获取到屏幕流:', screenStream);
        } catch (firstError) {
            console.log('第一次尝试失败:', firstError);
            console.log('尝试使用基本参数...');
            try {
                screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
                console.log('第二次尝试成功:', screenStream);
            } catch (secondError) {
                console.log('第二次尝试也失败:', secondError);
                throw firstError;
            }
        }
        
        if (!screenStream) {
            showAlert('未获取到屏幕流');
            return;
        }
        
        const videoTracks = screenStream.getVideoTracks();
        const audioTracks = screenStream.getAudioTracks();
        console.log('视频轨道数量:', videoTracks.length, '音频轨道数量:', audioTracks.length);
        
        if (videoTracks.length === 0) {
            showAlert('未找到视频轨道');
            return;
        }
        
        console.log('视频轨道:', videoTracks[0]);
        try { videoTracks[0].contentHint = preset.contentHint || 'detail'; } catch (e) {}
        
        screenSharing = true;
        updateScreenShareButton();
        updateParticipantsDisplay();
        
        peerConnections.forEach((pc, peerId) => {
            // 发送屏幕视频 + H.264 硬件编解码优先 + 高码率/高帧率编码参数
            const videoSender = pc.getSenders().find(s => s.track?.kind === 'video');
            if (videoSender) {
                console.log('替换已有的视频轨道');
                videoSender.replaceTrack(videoTracks[0]).then(() => {
                    preferHardwareVideoCodecs(pc);
                    applyVideoSenderEncodingParams(pc, preset);
                    // BUGFIX: B1 renegotiate 错误处理
                    renegotiate(pc, peerId).catch(e => console.warn('[WebRTC] renegotiate:', e.message || e));
                }).catch(e => console.warn('[WebRTC] replaceTrack:', e.message || e));
            } else {
                console.log('添加新的视频轨道');
                pc.addTrack(videoTracks[0], screenStream);
                preferHardwareVideoCodecs(pc);
                applyVideoSenderEncodingParams(pc, preset);
                // BUGFIX: B1 renegotiate 错误处理
                renegotiate(pc, peerId).catch(e => console.warn('[WebRTC] renegotiate:', e.message || e));
            }
        });
        
        // 屏幕音频接入混合器（与麦克风混合成单条音轨）
        if (audioTracks.length > 0 && audioContext && audioMixDest) {
            const screenAudioSource = audioContext.createMediaStreamSource(screenStream);
            screenAudioSource.connect(audioMixDest);
            // 保存引用，停止共享时断开
            screenStream._audioSource = screenAudioSource;
            console.log('屏幕音频已接入混合器');
            
            // 更新所有 PeerConnection 的音频 sender 为新的混合音轨
            const newMixedTrack = audioMixDest.stream.getAudioTracks()[0];
            peerConnections.forEach((pc) => {
                const audioSender = pc.getSenders().find(s => s.track?.kind === 'audio');
                if (audioSender) {
                    audioSender.replaceTrack(newMixedTrack);
                }
            });
        }
        
        const orientationMeta = getLocalScreenShareOrientationMeta();
        screenShareMetaByUser.set(userName, orientationMeta);
        socket.emit('screen-share-status', { user: userName, sharing: true, surface: rcShareSurfaceNow(), orientationMeta });
        setTimeout(() => emitLocalScreenShareOrientation(), 600);
        
        videoTracks[0].onended = () => {
            console.log('屏幕共享轨道结束');
            stopScreenShare();
        };
        
        // BUGFIX: P2 默认不渲染自己的屏幕预览，避免本机长时间解码/绘制导致掉帧
        screenStreams.set(userName, screenStream);
        showOwnScreenShareStatus();
        
        console.log('屏幕共享已启动');
        
    } catch (err) {
        console.error('屏幕共享完全失败:', err);
        console.error('错误名称:', err.name);
        console.error('错误信息:', err.message);
        
        if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
            // 用户取消选择器 → 静默（与测试环境一致）
        } else if (err && err.name === 'NotFoundError') {
            showAlert('未找到可共享的屏幕');
        } else if (err && err.name === 'NotReadableError') {
            showAlert('无法访问屏幕，请检查是否被其他应用占用');
        } else {
            showAlert('无法共享屏幕' + (err && err.name ? '（' + err.name + '）' : ''));
        }
    }
}

async function stopScreenShare() {
    const oldScreenStream = screenStream;
    // 断开屏幕音频混合器，恢复纯麦克风混合音轨
    if (oldScreenStream && oldScreenStream._audioSource) {
        try { oldScreenStream._audioSource.disconnect(audioMixDest); } catch(e) {}
        oldScreenStream._audioSource = null;
    }
    if (screenStream) {
        screenStream.getTracks().forEach(track => track.stop());
        screenStream = null;
    }
    
    // 从 screenStreams 中移除自己的屏幕
    screenStreams.delete(userName);
    screenShareMetaByUser.delete(userName);
    manualScreenRotationByUser.delete(userName);
    autoRotateNotifiedUsers.delete(userName);
    clearTimeout(screenOrientationSyncTimer);
    
    // 清除本地屏幕预览（仅当显示的是自己的屏幕时）
    if (remoteScreenVideo.srcObject === oldScreenStream) {
        remoteScreenVideo.srcObject = null;
        // 尝试切换到其他人的屏幕
        const otherSharers = Array.from(screenStreams.keys());
        if (otherSharers.length > 0) {
            switchScreenView(otherSharers[0]);
        } else {
            viewingScreenOf = null;
            showScreenShare(null);
        }
    }
    
    screenSharing = false;
    selfScreenPreviewEnabled = false;
    closeScreenQualityPopover();
    syncScreenQualityControls();
    updateScreenShareButton();
    updateParticipantsDisplay();
    updateScreenShareBar();
    
    peerConnections.forEach((pc, peerId) => {
        // 移除屏幕视频 sender
        const videoSender = pc.getSenders().find(s => s.track?.kind === 'video');
        if (videoSender) {
            pc.removeTrack(videoSender);
        }
        // 更新音频 sender 为纯麦克风混合音轨（屏幕音频已从混合器断开）
        if (audioMixDest) {
            const micOnlyTrack = audioMixDest.stream.getAudioTracks()[0];
            const audioSender = pc.getSenders().find(s => s.track?.kind === 'audio');
            if (audioSender && micOnlyTrack) {
                audioSender.replaceTrack(micOnlyTrack);
            }
        }
    });
    
    socket.emit('screen-share-status', { user: userName, sharing: false });
}

function createPeerConnection(remoteUserName) {
    // BUGFIX: B2 创建新 PC 前先清理同名用户的旧音频元素与 Web Audio 节点
    detachRemoteUserAudioGraph(remoteUserName);
    remoteAudioElements.forEach(audio => {
        if (audio.id.startsWith('remote-audio-' + remoteUserName)) {
            audio.srcObject = null;
            audio.pause();
            remoteAudioElements.delete(audio);
        }
    });
    const pc = new RTCPeerConnection(configuration);
    peerConnections.set(remoteUserName, pc);
    
    // BUGFIX: W3 统一音频收发器管理策略
    // - addTrack: 已有麦克风/混合音轨时使用，创建 sender + transceiver，后续 replaceTrack 不产生新 m-line
    // - addTransceiver: 未开麦时预创建 sendrecv transceiver，确保 SDP 中始终有音频 m-line
    //   后续开麦时通过 replaceTrack 填充，避免 addTrack 产生重复 m-line（unified-plan 限制）
    const mixedTrack = audioMixDest ? audioMixDest.stream.getAudioTracks()[0] : null;
    if (mixedTrack && localStream) {
        pc.addTrack(mixedTrack, localStream);
    } else if (audioTrack && localStream) {
        pc.addTrack(audioTrack, localStream);
    } else {
        pc.addTransceiver('audio', { direction: 'sendrecv' });
    }
    
    if (screenSharing && screenStream) {
        const vt = screenStream.getVideoTracks()[0];
        if (vt) {
            pc.addTrack(vt, screenStream);
            preferHardwareVideoCodecs(pc);
            applyVideoSenderEncodingParams(pc, getActiveScreenSharePreset());
        }
        // 屏幕音频已通过 audioMixDest 混合到单条音轨中，无需单独发送
    }
    
    pc.onicecandidate = (event) => {
        if (event.candidate) {
            socket.emit('ice-candidate', {
                candidate: event.candidate,
                from: userName,
                to: remoteUserName,
            });
        }
    };
    
    pc.ontrack = (event) => {
        const stream = event.streams[0];
        
        if (event.track.kind === 'video') {
            console.log('收到视频轨道:', remoteUserName);
            // 存储该用户的屏幕流
            screenStreams.set(remoteUserName, stream);
            currentScreenSharer = remoteUserName;
            // 如果当前没有在看其他人的屏幕，自动切换到新共享者
            if (!viewingScreenOf || viewingScreenOf === remoteUserName) {
                switchScreenView(remoteUserName);
            }
            updateParticipantsDisplay();
            updateScreenShareBar();
            
            // 视频轨道结束时清理
            event.track.onended = () => {
                console.log(remoteUserName, '的屏幕共享轨道结束');
                screenStreams.delete(remoteUserName);
                screenShareMetaByUser.delete(remoteUserName);
                manualScreenRotationByUser.delete(remoteUserName);
                autoRotateNotifiedUsers.delete(remoteUserName);
                updateScreenShareBar();
                if (viewingScreenOf === remoteUserName) {
                    const otherSharers = Array.from(screenStreams.keys());
                    if (otherSharers.length > 0) {
                        switchScreenView(otherSharers[0]);
                    } else {
                        viewingScreenOf = null;
                        currentScreenSharer = null;
                        showScreenShare(null);
                    }
                }
                updateParticipantsDisplay();
            };
        } else if (event.track.kind === 'audio') {
            // BUGFIX: A2 双防御：复用 Audio 元素 + 共享 MediaStream（不覆盖已有有效音轨）
            // 如果远端有双 m=audio bug，两个 ontrack 都会把 track 加入同一个共享流，
            // 死 track 贡献静音，活 track 贡献真实音频 → 用户始终能听到声音
            let audio = remoteAudioByUser.get(remoteUserName);
            if (!audio) {
                audio = new Audio();
                audio.id = 'remote-audio-' + remoteUserName;
                audio.srcObject = new MediaStream(); // 初始化为空共享流
                remoteAudioByUser.set(remoteUserName, audio);
                remoteAudioElements.add(audio);
                if (selectedSpeakerDeviceId) {
                    applySpeakerDeviceToTarget(audio, selectedSpeakerDeviceId).catch(() => {});
                }
            }
            // 向共享流中添加 track（重复 add 是 no-op）
            if (audio.srcObject && !audio.srcObject.getAudioTracks().includes(event.track)) {
                audio.srcObject.addTrack(event.track);
            }
            // v3.7.0: 接入 Web Audio 远端混音总线（单人倍率 GainNode → 扬声器主 GainNode）
            attachRemoteUserAudioGraph(remoteUserName, audio.srcObject);
            syncAllRemoteAudioOutput();
            // iOS Safari / Chrome 需要显式 play() 泵送 WebRTC 音频管线
            audio.play().catch(err => {
                // BUGFIX: A2 renegotiate 期间 play() 被 pause()/AbortError 打断是正常行为
                if (err.name !== 'AbortError') {
                    console.warn('远程音频自动播放被阻止:', err.name, err.message);
                }
            });
            // track 结束时从共享流中移除；只有所有 track 都结束才清空 srcObject
            event.track.onended = () => {
                if (audio.srcObject) {
                    try { audio.srcObject.removeTrack(event.track); } catch(e) {}
                    if (audio.srcObject.getAudioTracks().length === 0) {
                        audio.srcObject = null;
                    }
                }
            };
        }
    };
    
    pc.onconnectionstatechange = () => {
        console.log(`与 ${remoteUserName} 的连接状态:`, pc.connectionState);
        // BUGFIX: W1 短暂断开时等待5秒后尝试 ICE 重启，而非直接放弃
        if (pc.connectionState === 'disconnected') {
            pc._disconnectTimer = setTimeout(() => {
                if (pc.connectionState === 'disconnected' && peerConnections.has(remoteUserName)) {
                    console.log(`[W1] ${remoteUserName} 持续断开，尝试 ICE 重启`);
                    // BUGFIX: C6 仅在 signalingState=stable 时调用 restartIce
                    if (pc.signalingState === 'stable') {
                        pc.restartIce();
                    }
                    createOfferAndSend(pc, remoteUserName).catch(e =>
                        console.warn('[W1] ICE 重启后 offer 失败:', e.message || e));
                }
                pc._disconnectTimer = null;
            }, 5000);
        } else {
            // BUGFIX: C6 清除断开定时器，避免 stale timer 在状态变化后仍触发
            if (pc._disconnectTimer) { clearTimeout(pc._disconnectTimer); pc._disconnectTimer = null; }
        }
        // BUGFIX: M8 failed 状态清理 PC 和相关资源
        if (pc.connectionState === 'failed') {
            console.log(`[M8] ${remoteUserName} 连接失败，清理PC`);
            if (peerConnections.has(remoteUserName)) {
                peerConnections.get(remoteUserName).close();
                peerConnections.delete(remoteUserName);
            }
            // BUGFIX: M14 不再删除 participants —— PC failed 不代表对方离线，
            // 对方可能仍在频道正常说话，只是这条连接死了。
            // 删除会导致 UI 上对方消失，且无法触发自动重建。
            pendingCandidates.delete(remoteUserName);
            remoteAudioElements.forEach(audio => {
                if (audio.id.startsWith('remote-audio-' + remoteUserName)) {
                    audio.srcObject = null;
                    audio.pause();
                    remoteAudioElements.delete(audio);
                }
            });
            remoteAudioByUser.delete(remoteUserName); // BUGFIX: C6 同步清理索引
            detachRemoteUserAudioGraph(remoteUserName);
            screenStreams.delete(remoteUserName);
            updateScreenShareBar();
            if (viewingScreenOf === remoteUserName) {
                const otherSharers = Array.from(screenStreams.keys());
                if (otherSharers.length > 0) {
                    switchScreenView(otherSharers[0]);
                } else {
                    viewingScreenOf = null;
                    currentScreenSharer = null;
                    showScreenShare(null);
                }
            }
            updateParticipantsDisplay();
            // BUGFIX: M14 failed 后自动重建 —— 原逻辑只清理不重建，
            // 导致连接永久死亡，必须换用户名（重新触发 user-connected）才能恢复声音。
            scheduleRebuild(remoteUserName, 2000 + Math.random() * 1000);
        }
    };

    return pc;
}

// BUGFIX: M14 连接失败后自动重建
// 原逻辑 failed 后只清理不重建，导致 WebRTC 链路永久死亡，
// 必须换用户名重新登录（触发 user-connected 广播）才能恢复声音。
function scheduleRebuild(remoteUserName, delay) {
    setTimeout(() => {
        if (!currentChannel) return;                      // 已离开频道
        if (!participants.has(remoteUserName)) return;    // 对方已离开
        if (peerConnections.has(remoteUserName)) return;  // 已被其他路径重建
        console.log(`[M14] 自动重建与 ${remoteUserName} 的连接`);
        const pc = createPeerConnection(remoteUserName);
        createOfferAndSend(pc, remoteUserName).catch(e =>
            console.warn('[M14] 重建 offer 失败:', e.message || e));
    }, delay);
}

async function createOfferAndSend(pc, remoteUserName) {
    try {
        // BUGFIX: M15 防交叉协商（glare 竞态）— 双方同时主动建连时，
        // createOffer() 异步完成期间可能已收到并处理了对方 offer。
        // 此时若继续 setLocalDescription 本地 offer，会产生两套交叉不匹配的 SDP，
        // 导致 setRemoteDescription(answer) 报 wrong state，连接永远建立不起来。
        // 守卫：已有 remote description（对方 offer 已接管）或非 stable → 放弃主动发 offer。
        if (pc.remoteDescription || pc.signalingState !== 'stable') {
            console.log('[createOfferAndSend] 跳过：remote 已存在或非 stable, state:', pc.signalingState);
            return;
        }
        // BUGFIX: W4 移除废弃的 offerToReceive 选项，由 addTransceiver 管理
        const offer = await pc.createOffer();
        if (pc.remoteDescription || pc.signalingState !== 'stable') {
            console.log('[createOfferAndSend] createOffer 期间状态变化，放弃发送过期 offer');
            return;
        }
        const preset = getActiveScreenSharePreset();
        const targetKbps = screenSharing ? preset.bitrateKbps : Math.max(20000, preset.bitrateKbps);
        const boostedSdp = boostVideoSdpBitrate(offer.sdp, targetKbps);
        try {
            await pc.setLocalDescription({ type: offer.type, sdp: boostedSdp });
        } catch (_) {
            await pc.setLocalDescription(offer);
        }
        
        socket.emit('offer', {
            sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
            from: userName,
            to: remoteUserName
        });
    } catch (err) {
        console.error('创建 offer 失败:', err);
    }
}

// 重新协商：当本端添加了新 track 后，需要创建新 offer 发送给对方
async function renegotiate(pc, remoteUserName) {
    try {
        if (pc.signalingState !== 'stable') {
            // 等待状态变为 stable 后重试（处理 offer collision）
            console.log('[renegotiate] signalingState:', pc.signalingState, '等待 stable 后重试');
            await new Promise(resolve => {
                const check = () => {
                    if (pc.signalingState === 'stable') { resolve(); return; }
                    if (pc.signalingState === 'closed') { resolve(); return; }
                    pc.addEventListener('signalingstatechange', check, { once: true });
                };
                check();
            });
            if (pc.signalingState !== 'stable') {
                console.log('[renegotiate] 放弃，signalingState:', pc.signalingState);
                return;
            }
        }
        const senders = pc.getSenders().map(s => s.track ? s.track.kind + ':' + s.track.id.substring(0,8) : 'null');
        console.log('[renegotiate] peer:', remoteUserName, 'senders:', senders);
        const offer = await pc.createOffer();
        const preset = getActiveScreenSharePreset();
        const targetKbps = screenSharing ? preset.bitrateKbps : Math.max(20000, preset.bitrateKbps);
        const boostedSdp = boostVideoSdpBitrate(offer.sdp, targetKbps);
        try {
            await pc.setLocalDescription({ type: offer.type, sdp: boostedSdp });
        } catch (_) {
            await pc.setLocalDescription(offer);
        }
        socket.emit('offer', {
            sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
            from: userName,
            to: remoteUserName
        });
        console.log('[renegotiate] offer 已发送给:', remoteUserName);
    } catch (err) {
        console.error('[renegotiate] 失败:', err.name, err.message);
    }
}

function toggleScreenFullscreen() {
    const container = document.getElementById('screenShareVideo');
    const video = document.getElementById('remoteScreenVideo');
    const iOS = isIOS();
    if (isAnyScreenPipActive()) {
        exitScreenPip();
    }
    
    if (iOS) {
        if (video && document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(() => {});
        }
        if (video && video.webkitPresentationMode !== 'fullscreen') {
            if (video.webkitEnterFullscreen) {
                video.webkitEnterFullscreen();
            } else if (video.requestFullscreen) {
                video.requestFullscreen();
            }
        } else if (video) {
            if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            }
        }
    } else {
        if (!document.fullscreenElement) {
            if (container.requestFullscreen) {
                container.requestFullscreen();
            } else if (container.webkitRequestFullscreen) {
                container.webkitRequestFullscreen();
            } else if (container.msRequestFullscreen) {
                container.msRequestFullscreen();
            }
        } else {
            if (document.exitFullscreen) {
                document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            } else if (document.msExitFullscreen) {
                document.msExitFullscreen();
            }
        }
    }
}

// ====== 横竖屏切换（Screen Orientation API） ======
// BUGFIX: M34 横竖屏切换按钮不可用（v2.28）
// 根因: 1) iOS Safari 不支持 screen.orientation.lock()（lock 不是函数）→ 静默 return → 按钮无反应;
//       2) 桌面 Chrome 非全屏时 lock() 抛 SecurityError → 仅 console.warn → 用户看不到效果;
//       3) 失败时无任何用户可见反馈。
// 修复: iOS → toast 引导手动旋转; 桌面 Chrome → 先进入全屏再锁定（Chrome 要求全屏才能 lock）;
//       其他失败 → showAlert 可见提示。
function toggleOrientation() {
    const isLandscape = window.innerWidth > window.innerHeight;
    const targetOrientation = isLandscape ? 'portrait' : 'landscape';

    // iOS Safari: screen.orientation.lock 不存在 → 无法自动旋转，引导手动
    if (!screen.orientation || typeof screen.orientation.lock !== 'function') {
        if (isIOS()) {
            showAlert('iOS 不支持自动横竖屏切换，请手动旋转设备', '提示');
        } else {
            showAlert('当前浏览器不支持自动切换横竖屏，请手动旋转设备', '提示');
        }
        return;
    }

    screen.orientation.lock(targetOrientation).catch(err => {
        console.warn('[Orientation] 锁定失败:', err.name, err.message);
        // Chrome 桌面/部分浏览器要求全屏才能 lock → 先进入全屏再锁定
        if (err && (err.name === 'SecurityError' || err.name === 'NotSupportedError')) {
            const el = document.documentElement;
            const req = el.requestFullscreen || el.webkitRequestFullscreen;
            if (req) {
                req.call(el).then(() => {
                    screen.orientation.lock(targetOrientation).catch(e2 => {
                        console.warn('[Orientation] 全屏后锁定仍失败:', e2.name, e2.message);
                        showAlert('横竖屏切换失败: ' + (e2.message || e2.name), '提示');
                    });
                }).catch(() => {
                    showAlert('进入全屏失败，请手动旋转设备', '提示');
                });
            } else {
                showAlert('当前浏览器不支持自动切换横竖屏，请手动旋转设备', '提示');
            }
        } else {
            showAlert('横竖屏切换失败: ' + (err.message || err.name), '提示');
        }
    });
}

// 更新 orientation 按钮图标
function updateOrientationBtnIcon() {
    const isLandscape = window.innerWidth > window.innerHeight;
    const isMobile = window.innerWidth <= 768;
    const btns = [screenOrientationBtn, toggleOrientationBtn].filter(Boolean);

    btns.forEach(btn => {
        if (!btn) return;
        btn.classList.remove('portrait', 'landscape');
        btn.classList.add(isLandscape ? 'landscape' : 'portrait');

        // 更新 title
        btn.title = isLandscape ? '锁定竖屏' : '锁定横屏';

        // 更新 SVG 图标方向
        const rect = btn.querySelector('svg rect');
        if (rect) {
            rect.setAttribute('transform',
                isLandscape ? 'rotate(90 12 12)' : 'rotate(0 12 12)');
        }
    });
}

if (screenOrientationBtn) {
    screenOrientationBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOrientation();
    });
}

if (toggleOrientationBtn) {
    toggleOrientationBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOrientation();
    });
}

// 监听 orientation / resize 事件更新图标
window.addEventListener('orientationchange', () => {
    setTimeout(updateOrientationBtnIcon, 200);
});
window.addEventListener('resize', () => {
    if (isDrawerOrMobile()) updateOrientationBtnIcon();
    // M44 + v3.3.1: 旋转时同步竖屏全屏 / Duo 展开竖屏分屏 / 横屏右抽屉状态（软键盘激活期间不误切）
    if (chatPanel && chatPanel.classList.contains('mobile-expanded')) {
        const portrait = isTruePortrait();
        if (isDuoInnerPortrait()) {
            syncDuoPortraitChatMode();
        } else {
            room.classList.remove('duo-portrait-chat-split');
            if (chatFullscreenToggleBtn) chatFullscreenToggleBtn.classList.add('hidden');
            chatPanel.classList.toggle('mobile-fullscreen', portrait);
        }
        if (isDrawerOrMobile()) {
            onlineUsersSection.classList.add('hidden');
            if (mobileMembersBtn) mobileMembersBtn.classList.remove('hidden');
            buildMobileMembersList();
        } else {
            onlineUsersSection.classList.remove('hidden');
            if (mobileMembersBtn) mobileMembersBtn.classList.add('hidden');
            closeMobileMembersPanel();
        }
    } else {
        room.classList.remove('duo-portrait-chat-split');
    }
    // M47: 旋转/窗口变化时重新计算键盘避让，清理残留内联高度（v2.42）
    if (typeof syncChatKeyboardViewport === 'function') syncChatKeyboardViewport();
});
// 初始更新
setTimeout(updateOrientationBtnIcon, 500);

// BUGFIX: H3 刷新 ICE 候选队列
async function flushPendingCandidates(peerName) {
    if (pendingCandidates.has(peerName)) {
        const pc = peerConnections.get(peerName);
        if (!pc) { pendingCandidates.delete(peerName); return; }
        const candidates = pendingCandidates.get(peerName);
        pendingCandidates.delete(peerName);
        for (const candidate of candidates) {
            try {
                await pc.addIceCandidate(new RTCIceCandidate(candidate));
            } catch (err) {
                console.error('[H3] 添加队列ICE候选失败:', err);
            }
        }
    }
}

socket.on('join-error', async (msg) => {
    // BUGFIX: L5/C5 密码错误时用模态框重试替代 prompt()
    if (msg === '密码错误' && currentChannel) {
        const retryPwd = await showPasswordModal(currentChannel.name);
        if (retryPwd) {
            socket.emit('join-channel', { channelId: currentChannel.id, password: retryPwd });
            return;
        }
    }
    // 清理未确认的频道状态（密码错误取消、或频道不存在等）
    currentChannel = null;
    joiningChannel = false; // BUGFIX: R7
    document.body.style.cursor = '';
    updateParticipantsDisplay();
    updateChannelList();
    showAlert('加入频道失败: ' + msg);
});

socket.on('channel-list', (list) => {
    console.log('收到频道列表:', list);
    channelList.length = 0;
    channelList.push(...list);
    updateChannelList();
    updateOnlineUserList();
});

// 全局在线用户列表事件
socket.on('online-users', (users) => {
    console.log('收到在线用户列表:', users);
    globalOnlineUsers.clear();
    users.forEach(u => {
        globalOnlineUsers.set(u.name, { ip: u.ip || '' });
    });
    updateOnlineUserList();
});

socket.on('user-online', (data) => {
    console.log('用户上线:', data.name, data.ip);
    globalOnlineUsers.set(data.name, { ip: data.ip || '' });
    updateOnlineUserList();
});

socket.on('user-offline', (data) => {
    console.log('用户离线:', data.name);
    globalOnlineUsers.delete(data.name);
    updateOnlineUserList();
});

socket.on('channel-created', (channel) => {
    console.log('频道创建:', channel);
    channelList.push(channel);
    updateChannelList();
    // BUGFIX: C2/B6 通过名称和令牌双重确认是自己创建的频道
    if (pendingJoinChannel && createToken && channel.name === pendingJoinChannel) {
        pendingJoinChannel = null;
        createToken = null;
        joinChannel(channel);
    }
});

socket.on('rename-channel-ok', (data) => {
    if (data && data.name && typeof showChatToast === 'function') {
        showChatToast(`频道已重命名为「${data.name}」`, 'ok', 2000);
    }
});

socket.on('rename-channel-error', (msg) => {
    showAlert(typeof msg === 'string' && msg ? msg : '重命名频道失败');
});

socket.on('channel-updated', (channel) => {
    const idx = channelList.findIndex(ch => ch.id === channel.id);
    if (idx >= 0) {
        const wasPending = channelList[idx].pendingDelete;
        channelList[idx] = channel;
        if (currentChannel && currentChannel.id === channel.id) {
            currentChannel.name = channel.name;
            currentChannelName.textContent = channel.name;
        }
        updateChannelList();
        updateOnlineUserList();
        // M40: 删除计时器取消时清理倒计时
        if (wasPending && !channel.pendingDelete) {
            const t = deleteCountdownTimers.get(channel.id);
            if (t) { clearInterval(t.interval); deleteCountdownTimers.delete(channel.id); }
        }
    }
});

socket.on('channel-deleted', (channelId) => {
    const idx = channelList.findIndex(ch => ch.id === channelId);
    if (idx >= 0) {
        channelList.splice(idx, 1);
        if (currentChannel && currentChannel.id === channelId) {
            leaveChannel();
        }
        updateChannelList();
        updateOnlineUserList();
    }
    // M40: 频道删除后清理倒计时定时器
    const t = deleteCountdownTimers.get(channelId);
    if (t) { clearInterval(t.interval); deleteCountdownTimers.delete(channelId); }
});

socket.on('channel-delete-cancelled', (channelId) => {
    // M40: 频道自动删除已取消（有人加入或房主主动取消）— 刷新列表状态
    const idx = channelList.findIndex(ch => ch.id === channelId);
    if (idx >= 0) {
        channelList[idx].pendingDelete = false;
        channelList[idx].deleteAt = undefined;
        updateChannelList();
    }
    // 清理倒计时定时器
    const t = deleteCountdownTimers.get(channelId);
    if (t) { clearInterval(t.interval); deleteCountdownTimers.delete(channelId); }
});

socket.on('invite-valid', (data) => {
    // M42: 邀请链接验证通过 → 自动加入该频道（v2.37）
    if (!data || !data.channelId) return;
    // 清掉 URL 中的 invite 参数，避免刷新后重复加入
    const url = new URL(location.href);
    if (url.searchParams.has('invite')) {
        url.searchParams.delete('invite');
        history.replaceState({}, '', url);
    }
    const inviteChannel = channelList.find(ch => ch.id === data.channelId);
    if (inviteChannel) {
        joinChannel(inviteChannel);
    } else {
        // 列表里没有（可能刚创建/未刷新），手动构造加入
        joinChannel({ id: data.channelId, name: data.channelName || '频道', owner: '', users: [], hasPassword: data.hasPassword });
    }
});

socket.on('message-deleted', (msgId) => {
    // M41: 撤回广播 — 从 DOM 与本地列表移除该消息（v2.37）
    chatMessagesList = chatMessagesList.filter(m => m.id !== msgId);
    const msgEl = chatMessages.querySelector(`[data-msg-id="${msgId}"]`);
    if (msgEl) msgEl.remove();
    // 撤回后如果列表空了，恢复空态占位
    if (chatMessages.children.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'chat-empty';
        empty.textContent = '开始聊天吧...';
        chatMessages.appendChild(empty);
    }
});

socket.on('user-connected', async (data) => {
    // 支持旧格式 (string) 和新格式 { name, ip }
    const remoteUserName = typeof data === 'string' ? data : data.name;
    const remoteIp = typeof data === 'object' ? data.ip : '';
    console.log('用户加入:', remoteUserName, remoteIp ? `(${remoteIp})` : '');
    participants.set(remoteUserName, { audioEnabled: true, screenSharing: false, ip: remoteIp });
    updateParticipantsDisplay();
    updateOnlineUserList();
    
    // BUGFIX: M14 若 room-users 兜底已建连，不再重复建 PC（避免覆盖正在协商的 PC）
    let pc = peerConnections.get(remoteUserName);
    if (!pc) {
        pc = createPeerConnection(remoteUserName);
        await createOfferAndSend(pc, remoteUserName);
    }
});

socket.on('user-disconnected', (remoteUserName) => {
    console.log('用户离开:', remoteUserName);
    if (peerConnections.has(remoteUserName)) {
        peerConnections.get(remoteUserName).close();
        peerConnections.delete(remoteUserName);
    }
    participants.delete(remoteUserName);
    
    // Clean up remote audio elements
    remoteAudioElements.forEach(audio => {
        if (audio.id.startsWith('remote-audio-' + remoteUserName)) {
            audio.srcObject = null;
            audio.pause();
            remoteAudioElements.delete(audio);
        }
    });
    remoteAudioByUser.delete(remoteUserName); // BUGFIX: C6 同步清理按用户名索引的 Map
    detachRemoteUserAudioGraph(remoteUserName);

    // 清理待处理的 ICE 候选
    pendingCandidates.delete(remoteUserName);
    
    // 清理屏幕共享流
    screenStreams.delete(remoteUserName);
    updateScreenShareBar();
    
    // 如果正在观看离开者的屏幕，切换到其他人或隐藏
    if (viewingScreenOf === remoteUserName) {
        const otherSharers = Array.from(screenStreams.keys());
        if (otherSharers.length > 0) {
            switchScreenView(otherSharers[0]);
        } else {
            viewingScreenOf = null;
            currentScreenSharer = null;
            showScreenShare(null);
        }
    }
    
    updateParticipantsDisplay();
    updateOnlineUserList();
});

socket.on('speaking-status', (data) => {
    // M39: 服务端广播谁在说话（user = socket.userId = 用户名）
    if (!data || !data.user) return;
    const name = data.user;
    if (data.speaking) {
        speakingUsers.add(name);
    } else {
        speakingUsers.delete(name);
    }
    updateSpeakingIndicators();
});

socket.on('offer', async (data) => {
    if (data.to !== userName) return;
    const audioLines = data.sdp.sdp ? data.sdp.sdp.split('\r\n').filter(l => l.startsWith('m=audio')) : [];
    console.log('[收到offer] from:', data.from, 'audio:', audioLines);

    let pc = peerConnections.get(data.from);
    if (!pc) {
        pc = createPeerConnection(data.from);
    }
    console.log('[收到offer] signalingState:', pc.signalingState);
    try {
        // BUGFIX: H2 处理 offer 冲突（glare）
        // polite端（字典序较小的用户名）执行 rollback，避免比较不同类型数据
        if (pc.signalingState !== 'stable') {
            if (userName < data.from) {
                console.log('[H2] polite端 rollback,', userName, '<', data.from);
                await pc.setLocalDescription({ type: 'rollback' });
            } else {
                console.log('[H2] impolite端忽略冲突 offer from:', data.from);
                return;
            }
        }
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        // BUGFIX: H3 remoteDescription 就绪后刷新 ICE 候选队列
        await flushPendingCandidates(data.from);
        const answer = await pc.createAnswer();
        // v3.14.0: 观看端 Answer 同样在 m=video 段注入高码率（>=20M），防止接收端压低共享者画质
        const ansMaxKbps = screenSharing ? getActiveScreenSharePreset().bitrateKbps : Math.max(20000, getActiveScreenSharePreset().bitrateKbps);
        const boostedAnsSdp = boostVideoSdpBitrate(answer.sdp, ansMaxKbps);
        try {
            await pc.setLocalDescription({ type: answer.type, sdp: boostedAnsSdp });
        } catch (_) {
            await pc.setLocalDescription(answer);
        }

        socket.emit('answer', {
            sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp },
            from: userName,
            to: data.from
        });
        console.log('[收到offer] answer 已发送给:', data.from);
    } catch (err) {
        console.error('[收到offer] 处理失败:', err.name, err.message);
    }
});

socket.on('answer', async (data) => {
    if (data.to !== userName) return;
    console.log('收到 answer 从:', data.from);

    const pc = peerConnections.get(data.from);
    if (pc) {
        try {
            await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
            // BUGFIX: H3 remoteDescription 就绪后刷新 ICE 候选队列
            await flushPendingCandidates(data.from);
        } catch (err) {
            console.error('处理 answer 失败:', err);
        }
    }
});

socket.on('ice-candidate', async (data) => {
    if (data.to !== userName) return;
    try {
        const pc = peerConnections.get(data.from);
        if (!pc || !data.candidate) return;
        // BUGFIX: H3 remoteDescription 未就绪时队列化 ICE 候选
        if (pc.currentRemoteDescription && pc.currentRemoteDescription.type) {
            await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
        } else {
            if (!pendingCandidates.has(data.from)) {
                pendingCandidates.set(data.from, []);
            }
            pendingCandidates.get(data.from).push(data.candidate);
        }
    } catch (err) {
        console.error('添加 ICE 候选失败:', err);
    }
});

socket.on('room-users', (users) => {
    console.log('频道用户列表:', users);
    users.forEach(u => {
        // 支持新格式 { name, screenSharing, muted, ip } 和旧格式 (string)
        const name = typeof u === 'string' ? u : u.name;
        const isSharing = typeof u === 'object' ? u.screenSharing : false;
        const isMuted = typeof u === 'object' && u.muted;
        const ip = typeof u === 'object' ? (u.ip || '') : '';
        if (typeof u === 'object' && u.screenOrientationMeta && name !== userName) {
            screenShareMetaByUser.set(name, u.screenOrientationMeta);
        }
        
        if (name !== userName && !participants.has(name)) {
            participants.set(name, { audioEnabled: !isMuted, screenSharing: isSharing || false, muted: isMuted || false, ip });
        } else if (name !== userName && participants.has(name)) {
            // BUGFIX: C5 保持已有的 audioEnabled 不变，muted 是服务端静音标识
            const p = participants.get(name);
            p.muted = isMuted || false;
            p.screenSharing = isSharing || false;
            if (ip) p.ip = ip;
        }
        // BUGFIX: M14 兜底——room-users 也主动建连，不再完全依赖 user-connected 事件。
        // user-connected 可能因 socket 抖动丢失，导致加入者永远收不到 offer 而无声；
        // 只有换用户名重新加入（重新触发广播）才能恢复。
        // BUGFIX: M15 延迟 800ms 再兜底，给 user-connected 触发的 offer 优先到达的机会，
        // 避免双方同时主动建连导致交叉协商（glare 竞态）。
        if (name !== userName && !peerConnections.has(name)) {
            const fallbackName = name;
            setTimeout(() => {
                if (!currentChannel) return;
                if (peerConnections.has(fallbackName)) return; // user-connected 已建连
                console.log('[M14] room-users 兜底建连:', fallbackName);
                const pc = createPeerConnection(fallbackName);
                createOfferAndSend(pc, fallbackName).catch(e =>
                    console.warn('[M14] room-users 建连 offer 失败:', e.message || e));
            }, 800);
        }
    });
    updateParticipantsDisplay();
    updateOnlineUserList();
});

socket.on('audio-status', (data) => {
    if (participants.has(data.user)) {
        participants.get(data.user).audioEnabled = data.enabled;
        updateParticipantsDisplay();
    }
});

socket.on('screen-share-status', (data) => {
    console.log('收到屏幕共享状态:', data);
    
    if (participants.has(data.user)) {
        participants.get(data.user).screenSharing = data.sharing;
        updateParticipantsDisplay();
        updateChannelList();
        updateScreenShareBar(); // 刷新侧边栏屏幕共享标记
    }
    
    if (data.user !== userName) {
        if (data.sharing) {
            console.log(`${data.user} 开始共享屏幕`);
            if (data.orientationMeta) {
                screenShareMetaByUser.set(data.user, data.orientationMeta);
                if (viewingScreenOf === data.user) applyScreenVideoRotation();
            }
        } else {
            // 对方停止共享，清理其屏幕流与方向状态
            screenStreams.delete(data.user);
            screenShareMetaByUser.delete(data.user);
            manualScreenRotationByUser.delete(data.user);
            autoRotateNotifiedUsers.delete(data.user);
            // RC (v2.67): 若正控制/申请该共享者 → 本地兜底重置（服务端也会发 ended）
            if (rcState !== 'idle' && rcSharer === data.user) rcResetAll();
            updateScreenShareBar();
            if (viewingScreenOf === data.user) {
                const otherSharers = Array.from(screenStreams.keys());
                if (otherSharers.length > 0) {
                    switchScreenView(otherSharers[0]);
                } else {
                    viewingScreenOf = null;
                    currentScreenSharer = null;
                    showScreenShare(null);
                }
            }
        }
    }
});

// v3.12.0: 接收共享者方向/尺寸动态变化并自动刷新画面旋转
socket.on('screen-share-orientation', (data) => {
    if (!data || !data.user || !data.orientationMeta) return;
    screenShareMetaByUser.set(data.user, data.orientationMeta);
    if (viewingScreenOf === data.user) {
        applyScreenVideoRotation();
    }
});

// =====================================================================
// RC (v2.67): 远程控制 — 观看者申请 → 共享者同意 → 鼠标/键盘事件经
// 服务端中继回共享者页面执行（仅当共享的是本应用标签页时坐标才映射得准）。
// 控制端：rcState idle/requesting/controlling；共享端：rcControlledBy。
// =====================================================================
let rcState = 'idle';          // idle | requesting | controlling
let rcSharer = null;           // 控制端/申请端：目标共享者
let rcControlledBy = null;     // 共享端：正在控制我的用户
let rcLastMoveSent = 0;
let rcLastMove = { x: -1, y: -1 };
let rcEls = null;
let rcConsentFrom = null;      // 共享端待处理的申请者
let rcConsentTimer = null;

function rcShareSurfaceNow() {
    try {
        if (!screenStream) return '';
        const track = screenStream.getVideoTracks()[0];
        if (!track) return '';
        const s = track.getSettings();
        return (s && s.displaySurface) || '';
    } catch (e) { return ''; }
}

function rcIsEditable(el) {
    if (!el || !el.tagName) return false;
    if (el.isContentEditable) return true;
    if (el.tagName === 'TEXTAREA') return true;
    if (el.tagName === 'INPUT') {
        const t = (el.getAttribute('type') || 'text').toLowerCase();
        return ['text', 'password', 'search', 'email', 'tel', 'url', 'number'].includes(t);
    }
    return false;
}

function rcIsLocalTyping() {
    const a = document.activeElement;
    return rcIsEditable(a);
}

// ---- UI 元素（懒创建一次） ----
function rcEnsureUI() {
    if (rcEls) return rcEls;
    const wrapper = document.getElementById('screenShareVideo');
    const els = {};

    // 1) 悬浮在共享画面右上角的控制按钮（仅观看他人共享时显示）
    const btn = document.createElement('button');
    btn.id = 'remoteControlBtn';
    btn.type = 'button';
    btn.className = 'screen-remote-control-btn hidden';
    btn.title = '申请远程控制';
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="14" rx="2"></rect><path d="M8 21h8M12 18v3"></path><path d="M7 9l3 3-3 3M13 15h4"></path></svg>';
    btn.addEventListener('click', (e) => {
        e.stopPropagation();
        rcOnControlBtn();
    });
    els.controlBtn = btn;
    if (wrapper) wrapper.appendChild(btn);

    // 2) 控制端小工具条（申请中/控制中状态提示 + 取消/停止按钮）
    const toolbar = document.createElement('div');
    toolbar.id = 'rcToolbar';
    toolbar.className = 'rc-toolbar hidden';
    const tbText = document.createElement('span');
    tbText.className = 'rc-toolbar-text';
    const tbBtn = document.createElement('button');
    tbBtn.type = 'button';
    tbBtn.className = 'rc-toolbar-btn';
    tbBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (rcState === 'requesting') rcCancelRequest();
        else if (rcState === 'controlling') rcControllerStop();
    });
    toolbar.appendChild(tbText);
    toolbar.appendChild(tbBtn);
    els.toolbar = toolbar;
    if (wrapper) wrapper.appendChild(toolbar);
    els.toolbarText = tbText;
    els.toolbarBtn = tbBtn;

    // 3) 共享端顶部横幅（被控制中 + 收回控制按钮）
    const banner = document.createElement('div');
    banner.id = 'rcBanner';
    banner.className = 'rc-banner hidden';
    const bText = document.createElement('span');
    bText.className = 'rc-banner-text';
    const bBtn = document.createElement('button');
    bBtn.type = 'button';
    bBtn.className = 'rc-banner-btn';
    bBtn.textContent = '收回控制';
    bBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        rcSharerRevoke();
    });
    banner.appendChild(bText);
    banner.appendChild(bBtn);
    document.body.appendChild(banner);
    els.banner = banner;
    els.bannerText = bText;

    // 4) 共享端远端光标（pointer-events:none，不拦截点击）
    const cursor = document.createElement('div');
    cursor.id = 'rcCursor';
    cursor.className = 'rc-cursor hidden';
    cursor.innerHTML = '<svg viewBox="0 0 24 24" width="20" height="20" fill="rgba(255,60,60,0.9)" stroke="white" stroke-width="1"><path d="M4 2l7 18 2.3-7.5L21 10 4 2z"></path></svg><span class="rc-cursor-label">控制中</span>';
    document.body.appendChild(cursor);
    els.cursor = cursor;

    // 5) 共享端同意弹窗
    const consent = document.createElement('div');
    consent.id = 'rcConsentDialog';
    consent.className = 'rc-consent hidden';
    consent.innerHTML =
        '<div class="rc-consent-box">' +
        '  <div class="rc-consent-title">🔧 <span id="rcConsentName"></span> 想远程控制你的屏幕</div>' +
        '  <div class="rc-consent-warn">⚠️ 对方将能看到并移动鼠标点击、输入文字。<br>仅当「共享的是本应用标签页」时操作才会作用于共享画面；若共享了其他窗口/整个屏幕，请点拒绝。</div>' +
        '  <div class="rc-consent-actions">' +
        '    <button type="button" id="rcConsentNo" class="rc-consent-btn rc-consent-no">拒绝</button>' +
        '    <button type="button" id="rcConsentYes" class="rc-consent-btn rc-consent-yes">同意</button>' +
        '  </div>' +
        '</div>';
    document.body.appendChild(consent);
    els.consent = consent;
    els.consentName = consent.querySelector('#rcConsentName');
    consent.querySelector('#rcConsentNo').addEventListener('click', () => rcRespondConsent(false));
    consent.querySelector('#rcConsentYes').addEventListener('click', () => rcRespondConsent(true));

    rcEls = els;
    return els;
}

// ---- 工具：短暂提示 ----
function rcFlash(text, ms) {
    const els = rcEnsureUI();
    let tip = document.getElementById('rcFlashTip');
    if (!tip) {
        tip = document.createElement('div');
        tip.id = 'rcFlashTip';
        tip.className = 'rc-flash hidden';
        document.body.appendChild(tip);
    }
    tip.textContent = text;
    tip.classList.remove('hidden');
    clearTimeout(tip._t);
    tip._t = setTimeout(() => tip.classList.add('hidden'), ms || 2600);
}

// ---- 状态同步 ----
function rcSyncUI() {
    const els = rcEnsureUI();
    const watchingOther = !!(viewingScreenOf && viewingScreenOf !== userName);

    // 控制按钮：仅 idle 观看他人共享时显示（申请/控制中由工具栏承载）
    if (watchingOther && rcState === 'idle') {
        els.controlBtn.classList.remove('hidden');
        els.controlBtn.title = '申请远程控制';
        els.controlBtn.classList.remove('rc-requesting', 'rc-active');
    } else {
        els.controlBtn.classList.add('hidden');
        els.controlBtn.classList.remove('rc-requesting', 'rc-active');
    }

    // 控制端工具栏
    if (rcState === 'requesting' && rcSharer) {
        els.toolbar.classList.remove('hidden');
        els.toolbarText.textContent = `已请求控制 ${rcSharer}，等待同意…`;
        els.toolbarBtn.textContent = '取消';
    } else if (rcState === 'controlling' && rcSharer) {
        els.toolbar.classList.remove('hidden');
        els.toolbarText.textContent = `正在远程控制 ${rcSharer} 的屏幕`;
        els.toolbarBtn.textContent = '停止控制';
    } else {
        els.toolbar.classList.add('hidden');
    }

    // 共享端横幅 + 光标
    if (rcControlledBy) {
        els.banner.classList.remove('hidden');
        els.bannerText.textContent = `🔧 ${rcControlledBy} 正在远程控制你的屏幕`;
    } else {
        els.banner.classList.add('hidden');
        els.cursor.classList.add('hidden');
    }
}

function rcResetAll() {
    rcState = 'idle';
    rcSharer = null;
    rcConsentFrom = null;
    if (rcConsentTimer) { clearTimeout(rcConsentTimer); rcConsentTimer = null; }
    rcHideConsent();
    rcResetSharerLocal();
    rcSyncUI();
}

// 共享端本地状态复位（不碰控制端 rcState）
function rcResetSharerLocal() {
    rcControlledBy = null;
    const els = rcEls;
    if (els) {
        els.banner.classList.add('hidden');
        els.cursor.classList.add('hidden');
    }
    rcSyncUI();
}

// 观看者切换到别的共享者/停止观看 → 若正在申请或控制则释放
function rcStopIfViewingChanged(newTarget) {
    if (rcState === 'idle' || !rcSharer) return;
    if (newTarget && newTarget === rcSharer) return;
    if (rcState === 'requesting') {
        rcCancelRequest();
    } else if (rcState === 'controlling') {
        rcControllerStop();
    }
}

// ---- 控制端操作 ----
function rcOnControlBtn() {
    if (rcState === 'requesting') return rcCancelRequest();
    if (rcState === 'controlling') return rcControllerStop();
    rcRequestControl();
}

function rcRequestControl() {
    if (!currentChannel || !viewingScreenOf || viewingScreenOf === userName) return;
    if (rcState !== 'idle') return;
    const sharer = viewingScreenOf;
    rcState = 'requesting';
    rcSharer = sharer;
    socket.emit('remote-control-request', { to: sharer });
    rcFlash(`已向 ${sharer} 发出远程控制申请…`);
    rcSyncUI();
}

function rcCancelRequest() {
    if (rcState !== 'requesting' || !rcSharer) return;
    socket.emit('remote-control-cancel-request', { to: rcSharer });
    rcState = 'idle';
    rcSharer = null;
    rcFlash('已取消控制申请');
    rcSyncUI();
}

function rcControllerStop() {
    if (rcState !== 'controlling' || !rcSharer) return;
    socket.emit('remote-control-stop', { to: rcSharer });
    rcState = 'idle';
    rcSharer = null;
    rcSyncUI();
    rcFlash('已释放远程控制');
}

function rcSendEv(ev) {
    if (rcState !== 'controlling' || !rcSharer) return;
    socket.emit('remote-control-event', { to: rcSharer, ev });
}

function rcActive() {
    return rcState === 'controlling' && rcSharer && viewingScreenOf === rcSharer;
}

// 控制端坐标 → 视频画面内归一化坐标 (0~1)，剔除黑边
function rcNormFromClient(cx, cy) {
    const v = remoteScreenVideo;
    if (!v || !v.getBoundingClientRect) return null;
    const r = v.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const vw = v.videoWidth || 0;
    const vh = v.videoHeight || 0;
    let cw = r.width, ch = r.height, ox = 0, oy = 0;
    if (vw && vh) {
        const scale = Math.min(r.width / vw, r.height / vh);
        cw = vw * scale;
        ch = vh * scale;
        ox = r.left + (r.width - cw) / 2;
        oy = r.top + (r.height - ch) / 2;
    }
    const nx = (cx - ox) / cw;
    const ny = (cy - oy) / ch;
    if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) return null;
    return { x: Math.min(1, Math.max(0, nx)), y: Math.min(1, Math.max(0, ny)) };
}

function rcOnOverlay(e) {
    if (e && e.target && e.target.closest) {
        return !!(e.target.closest('#remoteControlBtn, #rcToolbar, .rc-toolbar, .screen-fullscreen-btn, .screen-minimize-btn, .screen-stop-view-btn, .screen-orientation-btn'));
    }
    return false;
}

function rcCapturePointerMove(e) {
    if (!rcActive() || rcOnOverlay(e)) return;
    const now = Date.now();
    if (now - rcLastMoveSent < 33) return; // ~30次/秒
    const p = rcNormFromClient(e.clientX, e.clientY);
    if (!p) return;
    if (p.x === rcLastMove.x && p.y === rcLastMove.y) return;
    rcLastMove = p;
    rcLastMoveSent = now;
    rcSendEv({ type: 'move', x: p.x, y: p.y });
}

function rcCapturePointerDown(e) {
    if (!rcActive() || rcOnOverlay(e)) return;
    const p = rcNormFromClient(e.clientX, e.clientY);
    if (!p) return;
    rcSendEv({ type: 'down', x: p.x, y: p.y, button: (typeof e.button === 'number') ? e.button : 0 });
}

function rcCapturePointerUp(e) {
    if (!rcActive() || rcOnOverlay(e)) return;
    const p = rcNormFromClient(e.clientX, e.clientY);
    if (!p) return;
    rcSendEv({ type: 'up', x: p.x, y: p.y, button: (typeof e.button === 'number') ? e.button : 0 });
}

function rcCaptureWheel(e) {
    if (!rcActive() || rcOnOverlay(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const p = rcNormFromClient(e.clientX, e.clientY) || { x: 0.5, y: 0.5 };
    rcSendEv({ type: 'wheel', x: p.x, y: p.y, deltaX: e.deltaX || 0, deltaY: e.deltaY || 0, deltaMode: e.deltaMode || 0, ctrlKey: !!e.ctrlKey });
}

function rcCaptureKeyDown(e) {
    if (!rcActive()) return;
    if (rcIsLocalTyping()) return; // 自己在输入框打字 → 不转发
    e.stopPropagation(); // 控制模式下按键只作用于远端（本地不做 PTT 等）
    rcSendEv({
        type: 'keydown', key: e.key || '', code: e.code || '', keyCode: e.keyCode || 0,
        ctrlKey: !!e.ctrlKey, altKey: !!e.altKey, shiftKey: !!e.shiftKey, metaKey: !!e.metaKey, repeat: !!e.repeat
    });
}

function rcCaptureKeyUp(e) {
    if (!rcActive()) return;
    if (rcIsLocalTyping()) return;
    e.stopPropagation();
    rcSendEv({
        type: 'keyup', key: e.key || '', code: e.code || '', keyCode: e.keyCode || 0,
        ctrlKey: !!e.ctrlKey, altKey: !!e.altKey, shiftKey: !!e.shiftKey, metaKey: !!e.metaKey, repeat: false
    });
}

// ---- 共享端：同意弹窗 ----
function rcShowConsent(from) {
    const els = rcEnsureUI();
    if (rcControlledBy) return; // 已被控制时不重复弹（服务端也会拒绝新请求）
    rcConsentFrom = from;
    els.consentName.textContent = from;
    els.consent.classList.remove('hidden');
    // 20 秒内不响应自动消失（服务端同时间点自动作废）
    if (rcConsentTimer) clearTimeout(rcConsentTimer);
    rcConsentTimer = setTimeout(() => {
        rcConsentFrom = null;
        rcHideConsent();
    }, 20000);
}

function rcHideConsent() {
    if (rcConsentTimer) { clearTimeout(rcConsentTimer); rcConsentTimer = null; }
    const els = rcEls;
    if (els) els.consent.classList.add('hidden');
}

function rcRespondConsent(accepted) {
    const from = rcConsentFrom;
    rcConsentFrom = null;
    rcHideConsent();
    if (!from) return;
    if (!accepted) {
        socket.emit('remote-control-response', { to: from, accepted: false });
        rcFlash(`已拒绝 ${from} 的控制申请`);
        return;
    }
    if (!screenSharing) {
        socket.emit('remote-control-response', { to: from, accepted: false });
        rcFlash('已停止共享，无法授予控制');
        return;
    }
    // 同意：先置本地“被控制”状态，再通知服务端
    socket.emit('remote-control-response', { to: from, accepted: true });
    rcControlledBy = from;
    rcFlash(`${from} 正在控制你的屏幕，可随时点顶部「收回控制」`);
    rcSyncUI();
}

function rcSharerRevoke() {
    if (!rcControlledBy) return;
    const ctl = rcControlledBy;
    socket.emit('remote-control-stop', { to: ctl });
    rcResetSharerLocal();
    rcFlash('已收回远程控制');
}

// ---- 共享端：归一化坐标 → 页面 CSS 像素 ----
function rcTargetPoint(nx, ny) {
    const w = document.documentElement.clientWidth || window.innerWidth;
    const h = document.documentElement.clientHeight || window.innerHeight;
    return { x: Math.round(nx * w), y: Math.round(ny * h) };
}

function rcDispatchMouse(el, type, button) {
    const opts = {
        bubbles: true, cancelable: true, view: window,
        clientX: 0, clientY: 0, screenX: 0, screenY: 0,
        button: button || 0,
        buttons: type === 'mousedown' ? ((button === 2) ? 2 : 1) : 0
    };
    try { el.dispatchEvent(new MouseEvent(type, opts)); } catch (e) {}
}

function rcRemoteClick(type, nx, ny, button) {
    const pt = rcTargetPoint(nx, ny);
    const el0 = document.elementFromPoint(pt.x, pt.y);
    if (!el0) return;
    // 不点中自己的悬浮件（光标 pointer-events:none 不会命中）
    if (el0.closest && el0.closest('#rcToolbar, .rc-toolbar, #rcBanner, #rcConsentDialog, #remoteControlBtn, .screen-fullscreen-btn, .screen-minimize-btn, .screen-stop-view-btn, .screen-orientation-btn')) return;

    if (type === 'down') {
        rcDispatchMouse(el0, 'mousedown', button);
        rcFocusAfterRemoteClick(el0);
    } else if (type === 'up') {
        rcDispatchMouse(el0, 'mouseup', button);
        rcDispatchMouse(el0, 'click', button);
    }
}

// 点击后焦点管理：点到输入类元素 → 聚焦（真实点击默认动作在非可信事件中不生效）
function rcFocusAfterRemoteClick(el0) {
    let n = el0;
    while (n && n !== document.body) {
        if (rcIsEditable(n)) {
            try { n.focus({ preventScroll: true }); } catch (e) { try { n.focus(); } catch (e2) {} }
            return;
        }
        n = n.parentElement;
    }
    const a = document.activeElement;
    if (a && rcIsEditable(a)) { try { a.blur(); } catch (e) {} }
}

function rcFindScrollable(el) {
    let n = el;
    while (n && n !== document.body && n !== document.documentElement) {
        const cs = window.getComputedStyle(n);
        if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'overlay') && n.scrollHeight > n.clientHeight + 1) return n;
        n = n.parentElement;
    }
    return null;
}

function rcRemoteWheel(ev) {
    const pt = (typeof ev.x === 'number' && typeof ev.y === 'number') ? rcTargetPoint(ev.x, ev.y) : null;
    const under = pt ? document.elementFromPoint(pt.x, pt.y) : null;
    const target = rcFindScrollable(under) || document.scrollingElement || document.documentElement;
    if (!target) return;
    const mult = ev.deltaMode === 1 ? 40 : (ev.deltaMode === 2 ? (window.innerHeight || 800) : 1);
    // 非可信 WheelEvent 无默认滚动，手动滚动最接近的可滚动祖先
    target.scrollTop += (ev.deltaY || 0) * mult;
    target.scrollLeft += (ev.deltaX || 0) * mult;
}

function rcActiveEditable() {
    const a = document.activeElement;
    return (a && rcIsEditable(a)) ? a : null;
}

function rcInsertText(el, text) {
    if (el.isContentEditable) {
        try { el.focus(); document.execCommand('insertText', false, text); return; } catch (e) {}
    }
    const start = (el.selectionStart == null) ? (el.value || '').length : el.selectionStart;
    const end = (el.selectionEnd == null) ? start : el.selectionEnd;
    try { el.setRangeText(text, start, end, 'end'); } catch (e) { return; }
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

function rcBackspace(el) {
    if (el.isContentEditable) {
        try { document.execCommand('delete'); return; } catch (e) {}
    }
    const start = (el.selectionStart == null) ? (el.value || '').length : el.selectionStart;
    const end = (el.selectionEnd == null) ? start : el.selectionEnd;
    if (start === end && start > 0) {
        try { el.setRangeText('', start - 1, end, 'end'); el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    } else if (start !== end) {
        try { el.setRangeText('', start, end, 'end'); el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    }
}

function rcDeleteForward(el) {
    if (el.isContentEditable) {
        try { document.execCommand('forwardDelete'); return; } catch (e) {}
    }
    const start = (el.selectionStart == null) ? (el.value || '').length : el.selectionStart;
    const end = (el.selectionEnd == null) ? start : el.selectionEnd;
    if (start === end && start < (el.value || '').length) {
        try { el.setRangeText('', start, end + 1, 'end'); el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    } else if (start !== end) {
        try { el.setRangeText('', start, end, 'end'); el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    }
}

function rcRemoteKey(ev) {
    const editable = rcActiveEditable();
    const isDown = ev.type === 'keydown';
    const key = ev.key || '';
    const mods = { ctrlKey: !!ev.ctrlKey, altKey: !!ev.altKey, shiftKey: !!ev.shiftKey, metaKey: !!ev.metaKey };

    if (editable && isDown) {
        if (!mods.ctrlKey && !mods.metaKey && !mods.altKey) {
            if (key === 'Backspace') { rcBackspace(editable); return; }
            if (key === 'Delete') { rcDeleteForward(editable); return; }
            if (key.length === 1) {
                rcInsertText(editable, key); // 非可信按键无默认输入，手动插入
                return;
            }
        }
    }

    // 其余按键照常派发给焦点元素（Enter/方向键/Escape 等页面监听器可响应）
    const targetEl = editable || document.activeElement || document.body;
    const evType = isDown ? 'keydown' : 'keyup';
    const kOpts = Object.assign({
        bubbles: true, cancelable: true, view: window,
        key: key, code: ev.code || '', keyCode: ev.keyCode || 0, which: ev.keyCode || 0,
        repeat: !!ev.repeat
    }, mods);
    try { targetEl.dispatchEvent(new KeyboardEvent(evType, kOpts)); } catch (e) {}
}

function rcHandleRemoteEvent(ev) {
    if (!ev || !ev.type) return;
    if (!rcControlledBy) return; // 双保险：本地无会话不执行（服务端已校验）
    if (ev.type === 'move') {
        if (typeof ev.x === 'number' && typeof ev.y === 'number') rcMoveCursor(ev.x, ev.y);
        return;
    }
    if (ev.type === 'down' || ev.type === 'up') {
        if (typeof ev.x === 'number' && typeof ev.y === 'number') rcRemoteClick(ev.type, ev.x, ev.y, ev.button);
        return;
    }
    if (ev.type === 'wheel') { rcRemoteWheel(ev); return; }
    if (ev.type === 'keydown' || ev.type === 'keyup') rcRemoteKey(ev);
}

function rcMoveCursor(nx, ny) {
    const els = rcEls;
    if (!els) return;
    if (!rcControlledBy) return;
    const pt = rcTargetPoint(nx, ny);
    els.cursor.style.left = pt.x + 'px';
    els.cursor.style.top = pt.y + 'px';
    els.cursor.classList.remove('hidden');
}

// ---- 事件监听绑定 ----
function rcInitUI() {
    rcEnsureUI();
    const wrapper = document.getElementById('screenShareVideo');
    if (wrapper) {
        wrapper.addEventListener('pointermove', rcCapturePointerMove, { passive: true });
        wrapper.addEventListener('pointerdown', rcCapturePointerDown);
        wrapper.addEventListener('pointerup', rcCapturePointerUp);
        wrapper.addEventListener('wheel', rcCaptureWheel, { passive: false });
    }
    window.addEventListener('keydown', rcCaptureKeyDown, true);
    window.addEventListener('keyup', rcCaptureKeyUp, true);

    // 服务端事件
    socket.on('remote-control-request', (data) => {
        if (!data || !data.from) return;
        console.log('收到远程控制申请:', data.from);
        rcShowConsent(data.from);
    });
    socket.on('remote-control-request-cancelled', (data) => {
        if (data && data.from === rcConsentFrom) {
            rcConsentFrom = null;
            rcHideConsent();
            rcFlash(`${data.from} 取消了控制申请`);
        }
    });
    socket.on('remote-control-denied', (data) => {
        if (!data || !data.sharer) return;
        if (rcState === 'requesting' && rcSharer === data.sharer) {
            rcState = 'idle';
            rcSharer = null;
            rcSyncUI();
            const reasons = {
                declined: '对方拒绝了控制申请',
                busy: '对方正忙或已有控制会话，申请被拒绝',
                'not-sharing': '对方已停止共享，无法控制',
                timeout: '对方未响应，控制申请已超时'
            };
            rcFlash(reasons[data.reason] || ('控制申请被拒绝: ' + data.reason), 3500);
        }
    });
    socket.on('remote-control-started', (data) => {
        if (!data || !data.sharer) return;
        if (rcState !== 'requesting') return;
        if (rcSharer !== data.sharer) {
            // 观看目标变化等边缘情况：本地先复位
            rcState = 'idle';
            rcSharer = null;
            return;
        }
        rcState = 'controlling';
        rcLastMove = { x: -1, y: -1 };
        rcFlash(`🎮 已获得 ${data.sharer} 的屏幕控制权`);
        rcSyncUI();
    });
    socket.on('remote-control-ended', (data) => {
        if (!data) return;
        if (data.controller === userName && rcState !== 'idle' && rcSharer === data.sharer) {
            rcState = 'idle';
            rcSharer = null;
            rcFlash('远程控制已结束', 2200);
            rcSyncUI();
        }
        if (data.sharer === userName && rcControlledBy) {
            rcResetSharerLocal();
            rcFlash('远程控制已结束', 2200);
        }
    });
    socket.on('remote-control-event', (data) => {
        if (!data) return;
        if (data.sharer !== userName) return;
        rcHandleRemoteEvent(data);
    });

    rcSyncUI();
}

rcInitUI();

socket.on('chat-message', (data) => {
    addChatMessage(data, { isHistory: false });
    speakChatMessage(data);
});

function sendChatMessage() {
    const message = chatInput.value.trim();
    if (!currentChannel) {
        showChatToast('请先加入频道', 'error');
        return;
    }
    if (!message && pendingImages.length === 0) return;
    
    if (message) {
        const msgData = {
            user: userName,
            message: message,
            time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
            type: 'text',
            tts: ttsEnabled
        };
        socket.emit('chat-message', msgData);
        chatInput.value = '';
    }
    
    pendingImages.forEach(img => {
        const msgData = {
            user: userName,
            message: img.dataUrl,
            time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
            type: img.type || 'image',
            fileName: img.fileName
        };
        socket.emit('chat-message', msgData);
    });
    
    pendingImages = [];
    clearImagePreview();
    // v3.1.0 + v3.4.0: 复位多行高度/展开态；微信表情态发送后保持表情托盘打开、键盘态保持键盘不收起，并顺滑滚底
    chatInput.classList.remove('expanded');
    if (toolbarExpandBtn) toolbarExpandBtn.classList.remove('active');
    savedChatSelection = { start: 0, end: 0 };
    if (chatInputMode === 'emoji') {
        closeChatPanels('emoji');
    } else {
        closeChatPanels();
    }
    autoResizeChatInput();
    updateSendBtnState();
    if (chatMessages) {
        chatMessages.scrollTo({ top: chatMessages.scrollHeight, behavior: 'smooth' });
    }
    resetChatNewMsgPill();
}

async function handleChatPaste(e) {
    if (!currentChannel) {
        showChatToast('请先加入频道', 'error');
        return;
    }
    
    const clipboardData = e.clipboardData;
    if (!clipboardData || !clipboardData.items) return;
    
    for (let i = 0; i < clipboardData.items.length; i++) {
        const item = clipboardData.items[i];
        
        if (item.type.indexOf('image') !== -1) {
            const file = item.getAsFile();
            e.preventDefault();
            if (file) {
                try {
                    // v3.1.0: 粘贴截图统一走自动压缩管线，不再因超限静默丢弃
                    const dataUrl = await prepareChatImage(file);
                    const imageData = {
                        id: ++imageIdCounter,
                        dataUrl: dataUrl,
                        fileName: file.name || '粘贴图片.png',
                        type: 'image'
                    };
                    pendingImages.push(imageData);
                    addImagePreview(imageData);
                } catch (err) {
                    showChatToast(err.message || '粘贴图片处理失败', 'error', 3200);
                }
            }
            return;
        }
    }
}

function readFileAsDataURL(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (evt) => resolve(evt.target.result);
        reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
        reader.readAsDataURL(file);
    });
}

function loadImageElement(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('图片格式无法预览'));
        img.src = url;
    });
}

function canvasToDataURL(canvas, quality) {
    return canvas.toDataURL('image/jpeg', quality);
}

async function compressImageForChat(file) {
    const objectUrl = URL.createObjectURL(file);
    try {
        const img = await loadImageElement(objectUrl);
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        const maxSide = Math.max(width, height);
        if (maxSide > CHAT_IMAGE_MAX_SIDE) {
            const scale = CHAT_IMAGE_MAX_SIDE / maxSide;
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
        }

        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('浏览器不支持图片压缩');

        for (let sideScale = 1; sideScale >= 0.45; sideScale -= 0.15) {
            canvas.width = Math.max(1, Math.round(width * sideScale));
            canvas.height = Math.max(1, Math.round(height * sideScale));
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            for (let quality = 0.82; quality >= CHAT_IMAGE_MIN_QUALITY; quality -= 0.12) {
                const dataUrl = canvasToDataURL(canvas, quality);
                if (dataUrl.length <= MAX_DATA_MESSAGE_LENGTH) return dataUrl;
            }
        }
        throw new Error('图片压缩后仍超过发送限制');
    } finally {
        URL.revokeObjectURL(objectUrl);
    }
}

async function prepareChatImage(file) {
    const originalDataUrl = await readFileAsDataURL(file);
    if (originalDataUrl.length <= MAX_DATA_MESSAGE_LENGTH) return originalDataUrl;

    // BUGFIX: M10 移动端相册原图通常超过服务端 data URL 限制，发送前压缩到可传输大小
    try {
        return await compressImageForChat(file);
    } catch (err) {
        console.warn('[ChatFile] 图片压缩失败:', err.message || err);
        throw new Error('图片过大或格式不支持，请选择 JPG/PNG 图片，或先截图后发送');
    }
}

async function handleChatFile(e) {
    const input = e.target; // 获取触发事件的 input 元素
    const file = input.files[0];
    if (!file) return;
    
    if (!currentChannel) {
        showAlert('请先加入频道');
        return;
    }

    try {
        if (file.type.startsWith('image/')) {
            const dataUrl = await prepareChatImage(file);
            const imageData = {
                id: ++imageIdCounter, // BUGFIX: L7 自增计数器防碰撞
                dataUrl: dataUrl,
                fileName: file.name,
                type: 'image'
            };
            pendingImages.push(imageData);
            addImagePreview(imageData);
            return;
        }

        const dataUrl = await readFileAsDataURL(file);
        if (dataUrl.length > MAX_DATA_MESSAGE_LENGTH) {
            showChatToast('视频文件过大（限制约 100KB），请压缩后再发送', 'error', 3200);
            return;
        }
        const imageData = {
            id: ++imageIdCounter, // BUGFIX: L7 自增计数器防碰撞
            dataUrl: dataUrl,
            fileName: file.name,
            type: 'video'
        };
        pendingImages.push(imageData);
        addImagePreview(imageData);
    } catch (err) {
        showChatToast(err.message || '读取文件失败，请重试', 'error', 3200);
    }
}

function getUserColor(name) {
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    const colors = [
        '#e74c3c', '#e67e22', '#f1c40f', '#2ecc71', '#1abc9c',
        '#3498db', '#9b59b6', '#e91e63', '#00bcd4', '#8bc34a',
        '#ff9800', '#795548', '#607d8b', '#673ab7', '#4caf50'
    ];
    return colors[Math.abs(hash) % colors.length];
}

// v3.1.0: 安全轻量 Markdown + 链接 + 内联 @提及 渲染（先严格 HTML 转义，零 XSS 风险）
function escapeHtmlForChat(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderFormattedMessage(rawText) {
    const codeTokens = [];
    // 先提取行内代码防止内部符号被二次格式化
    let html = escapeHtmlForChat(rawText || '').replace(/`([^`\n]+?)`/g, (_, code) => {
        const idx = codeTokens.length;
        codeTokens.push(`<code class="chat-md-code">${code}</code>`);
        return `\u0000CODE${idx}\u0000`;
    });
    // 自动链接 https:// / http://
    html = html.replace(/(https?:\/\/[^\s<>"'`]+)/g, (url) => {
        return `<a class="chat-md-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    });
    // 粗体 / 删除线 / 斜体
    html = html
        .replace(/\*\*([^\n*]+?)\*\*/g, '<strong>$1</strong>')
        .replace(/~~([^\n~]+?)~~/g, '<del>$1</del>')
        .replace(/(^|[\s(（【\[])\*([^\s*\n][^*\n]*?)\*(?=[\s).,，。！？；：）】\]]|$)/g, '$1<em>$2</em>');
    // 内联 @提及 高亮
    html = html.replace(/@([^\s@<>,.;:!?，。；：！？]+)/g, (full, target) => {
        const isMe = userName && target.toLowerCase() === userName.toLowerCase();
        return `<span class="chat-md-mention${isMe ? ' me' : ''}">${full}</span>`;
    });
    // 还原行内代码
    html = html.replace(/\u0000CODE(\d+)\u0000/g, (_, idx) => codeTokens[Number(idx)] || '');
    return html;
}

function copyChatText(text, btn) {
    const done = () => {
        if (btn) {
            btn.classList.add('copied');
            setTimeout(() => btn.classList.remove('copied'), 1200);
        }
        showChatToast('已复制消息', 'ok', 1500);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopyText(text, done));
    } else {
        fallbackCopyText(text, done);
    }
}

function fallbackCopyText(text, cb) {
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        if (cb) cb();
    } catch (e) {
        showChatToast('复制失败', 'error', 1800);
    }
}

function addChatMessage(data, options = {}) {
    const isHistory = Boolean(options && options.isHistory);
    const wasNearBottom = isChatNearBottom(80);
    chatMessagesList.push(data);
    if (chatMessagesList.length > 500) chatMessagesList.shift();
    
    const emptyMsg = chatMessages.querySelector('.chat-empty');
    if (emptyMsg) {
        emptyMsg.remove();
    }
    
    const msgEl = document.createElement('div');
    const isSelf = data.user === userName;
    msgEl.className = 'chat-message ' + (isSelf ? 'self' : 'other');
    if (data.id) msgEl.dataset.msgId = data.id;
    
    const headerEl = document.createElement('div');
    headerEl.className = 'chat-message-header';
    const userSpan = document.createElement('span');
    userSpan.className = 'chat-message-user';
    userSpan.textContent = data.user;
    if (!isSelf) {
        userSpan.style.color = getUserColor(data.user);
    }
    const timeSpan = document.createElement('span');
    timeSpan.className = 'chat-message-time';
    timeSpan.textContent = data.time;
    headerEl.appendChild(userSpan);
    headerEl.appendChild(timeSpan);

    // M71: 被@视觉标签（历史与实时消息均保留视觉标记）
    const mentionsMe = !isSelf && data.type !== 'image' && data.type !== 'video' && isMentioningMe(data.message);
    if (mentionsMe) {
        msgEl.classList.add('mention-me');
        const tag = document.createElement('span');
        tag.className = 'chat-message-mention-tag';
        tag.textContent = '提到了我';
        headerEl.appendChild(tag);
    }

    // v3.1.0: 轻量操作区（复制 + 双点内联确认撤回，无原生 confirm、不常驻干扰）
    const actionsEl = document.createElement('div');
    actionsEl.className = 'chat-message-actions';
    if (data.type !== 'image' && data.type !== 'video' && data.message) {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'chat-msg-action-btn';
        copyBtn.type = 'button';
        copyBtn.title = '复制消息';
        copyBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
        copyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            copyChatText(data.message, copyBtn);
        });
        actionsEl.appendChild(copyBtn);
    }
    const canDelete = (isSelf || (currentChannel && currentChannel.owner === userName));
    if (canDelete && data.id) {
        const delBtn = document.createElement('button');
        delBtn.className = 'chat-message-delete';
        delBtn.type = 'button';
        delBtn.title = '撤回消息';
        const trashSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="13" height="13"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>';
        delBtn.innerHTML = trashSvg;
        let armTimer = null;
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (!delBtn.classList.contains('confirm-armed')) {
                delBtn.classList.add('confirm-armed');
                actionsEl.classList.add('confirming');
                delBtn.textContent = '确认撤回';
                clearTimeout(armTimer);
                armTimer = setTimeout(() => {
                    delBtn.classList.remove('confirm-armed');
                    actionsEl.classList.remove('confirming');
                    delBtn.innerHTML = trashSvg;
                }, 3000);
                return;
            }
            clearTimeout(armTimer);
            socket.emit('delete-message', data.id);
        });
        actionsEl.appendChild(delBtn);
    }
    if (actionsEl.children.length > 0) {
        headerEl.appendChild(actionsEl);
    }
    
    // v3.5.1: 微信同款圆角方形头像 + 气泡主体行结构
    const avatarEl = document.createElement('div');
    avatarEl.className = 'wx-msg-avatar';
    avatarEl.textContent = (data.user || '?').charAt(0).toUpperCase();
    if (!isSelf) {
        avatarEl.style.background = getUserColor(data.user);
    }

    const bodyEl = document.createElement('div');
    bodyEl.className = 'wx-msg-body';
    bodyEl.appendChild(headerEl);
    
    const contentEl = document.createElement('div');
    contentEl.className = 'chat-message-content';
    
    if (!isSelf) {
        contentEl.style.borderLeftColor = getUserColor(data.user);
        contentEl.style.borderLeftWidth = '3px';
    }
    
    if (data.type === 'image') {
        const img = document.createElement('img');
        img.src = data.message;
        img.className = 'chat-message-image';
        img.onclick = () => openImageModal(data.message);
        contentEl.appendChild(img);
    } else if (data.type === 'video') {
        const video = document.createElement('video');
        video.src = data.message;
        video.className = 'chat-message-video';
        video.controls = true;
        contentEl.appendChild(video);
    } else {
        contentEl.innerHTML = renderFormattedMessage(data.message);
    }
    
    bodyEl.appendChild(contentEl);
    msgEl.appendChild(avatarEl);
    msgEl.appendChild(bodyEl);

    // v3.1.0: 实时新消息才触发未读角标与被@提醒（历史拉取绝不误炸提醒；聊天窗口打开时也不弹冗余红点）
    if (!isHistory && !isSelf && !isChatCurrentlyVisible()) {
        bumpUnreadBadge(mentionsMe);
        if (mentionsMe) {
            showMentionToast('🔔 ' + data.user + ' 提到了你');
            notifyMentioned(data.user, data.message);
        }
    } else if (!isHistory && !isSelf && mentionsMe && document.hidden) {
        notifyMentioned(data.user, data.message);
    }

    chatMessages.appendChild(msgEl);

    // BUGFIX: R6 限制 DOM 中消息数量，防止内存无限增长
    const MAX_DOM_MESSAGES = 200;
    while (chatMessages.children.length > MAX_DOM_MESSAGES + 1) {
        const first = chatMessages.children[0];
        if (first.classList.contains('chat-empty')) break;
        first.remove();
    }

    // v3.1.0: 智能滚底 — 正在向上翻看历史记录时不强行拽回底部，改为浮出「N 条新消息」胶囊
    if (isHistory || isSelf || wasNearBottom) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
        if (isSelf || wasNearBottom) resetChatNewMsgPill();
    } else {
        pendingNewMsgCount += 1;
        showChatNewMsgPill();
    }
}

function addImagePreview(imageData) {
    chatPreviewArea.classList.remove('hidden');
    
    const previewItem = document.createElement('div');
    previewItem.className = 'chat-preview-item';
    previewItem.dataset.id = imageData.id;
    
    const img = document.createElement('img');
    img.src = imageData.dataUrl;
    
    const removeBtn = document.createElement('div');
    removeBtn.className = 'chat-preview-remove';
    removeBtn.innerHTML = '&times;';
    removeBtn.onclick = () => removeImagePreview(imageData.id);
    
    previewItem.appendChild(img);
    previewItem.appendChild(removeBtn);
    chatPreviewArea.appendChild(previewItem);
    updateSendBtnState();
}

function removeImagePreview(imageId) {
    pendingImages = pendingImages.filter(img => img.id !== imageId);
    const item = chatPreviewArea.querySelector(`[data-id="${imageId}"]`);
    if (item) item.remove();
    if (pendingImages.length === 0) chatPreviewArea.classList.add('hidden');
    updateSendBtnState();
}

function clearImagePreview() {
    chatPreviewArea.innerHTML = '';
    chatPreviewArea.classList.add('hidden');
    updateSendBtnState();
}

// BUGFIX: H4 模块级图片弹窗状态与处理器
let currentImageModalOverlay = null;

function handleModalKeydown(e) {
    if (e.key === 'Escape') {
        closeImageModal();
    }
}

function closeImageModal() {
    if (currentImageModalOverlay) {
        currentImageModalOverlay.remove();
        currentImageModalOverlay = null;
    }
    document.removeEventListener('keydown', handleModalKeydown);
}

function openImageModal(imageUrl) {
    // 关闭已存在的弹窗
    closeImageModal();

    const overlay = document.createElement('div');
    overlay.className = 'image-modal-overlay';
    overlay.onclick = closeImageModal;
    currentImageModalOverlay = overlay;

    const img = document.createElement('img');
    img.src = imageUrl;
    img.className = 'image-modal-content';
    img.onclick = (e) => e.stopPropagation();

    const closeBtn = document.createElement('button');
    closeBtn.className = 'image-modal-close';
    closeBtn.innerHTML = '&times;';
    closeBtn.onclick = closeImageModal;

    overlay.appendChild(img);
    overlay.appendChild(closeBtn);
    document.body.appendChild(overlay);

    document.addEventListener('keydown', handleModalKeydown);
}

// ====== BUGFIX: R2/R3 Socket 重连 & 缺失事件处理 ======

// ====== v3.8.0: 侧边栏底栏实时连接状态指示 ======
function updateConnStatus(state, label) {
    const el = document.getElementById('connStatusIndicator');
    const txt = document.getElementById('connStatusText');
    if (!el || !txt) return;
    el.classList.remove('connected', 'reconnecting', 'disconnected');
    el.classList.add(state);
    txt.textContent = label;
}
updateConnStatus(socket.connected ? 'connected' : 'reconnecting', socket.connected ? '已连接' : '连接中...');

socket.on('disconnect', () => {
    updateConnStatus('disconnected', '已断开');
});
socket.on('connect_error', () => {
    updateConnStatus('reconnecting', '重连中...');
});
if (socket.io) {
    socket.io.on('reconnect_attempt', () => {
        updateConnStatus('reconnecting', '重连中...');
    });
}

// v3.13.0: 接收服务端 Mail 项目自动开通邮箱状态（支持一键免密跳转 @onkn.cn 邮箱）
socket.on('mail-status', (data) => {
    if (!data || typeof data !== 'object') return;
    updateUserMailUI(data);
    if (data.status === 'ready' && data.created && data.email && typeof showChatToast === 'function') {
        showChatToast(`已自动开通邮箱 ${data.email}，点击左上角可直接免密进入`, 'ok', 4200);
    }
});

// R2: 断线重连后自动重新登录和加入频道
socket.on('connect', () => {
    updateConnStatus('connected', '已连接');
    if (userName) {
        console.log('[R2] 重新连接，自动登录:', userName);
        emitSocketLogin(userName);
        if (currentChannel) {
            console.log('[R2] 尝试重新加入频道:', currentChannel.name);
            // BUGFIX: M14 重连带密码（密码频道原逻辑会被服务端拒绝）
            socket.emit('join-channel', { channelId: currentChannel.id, password: currentChannel._password || '' });
        }
    }
});

// R3: 被踢出频道时更新 UI
socket.on('kicked', async (data) => {
    console.log('[R3] 被踢出频道:', data.channel);
    showAlert(`你已被房主请出频道「${data.channel}」`);
    if (currentChannel && currentChannel.name === data.channel) {
        // 清理本地状态（不发送 leave-channel，服务器已处理）
        // BUGFIX: B4 先 await stopScreenShare 再继续清理
        if (screenSharing) {
            try { await stopScreenShare(); } catch(e) { console.warn('[WebRTC] stopScreenShare:', e.message || e); }
        }
        cleanupAllMedia();
        currentChannel = null;
        updateScreenShareBar();
        remoteScreenVideo.srcObject = null;
        showScreenShare(null);
        room.classList.remove('chat-only');
        if (toggleChatExpandBtn) toggleChatExpandBtn.classList.remove('active');
        updateAudioButtons();
        updateVideoButton();
        toggleScreenShareBtn.classList.remove('screen-active');
        currentChannelName.textContent = '选择一个频道';
        updateParticipantsDisplay();
        updateChannelList();
    }
});

// BUGFIX: N1 管理员清空所有频道（nuke），返回首页
socket.on('nuked', (data) => {
    console.log('[Nuke] 管理员已清空所有频道:', data.reason);
    showAlert(data.reason);
    // 静默清理所有本地状态，不发网络请求
    if (screenSharing) {
        stopScreenShare().catch(e => console.warn('[Nuke] stopScreenShare:', e.message || e));
    }
    cleanupAllMedia();
    currentChannel = null;
    updateScreenShareBar();
    remoteScreenVideo.srcObject = null;
    showScreenShare(null);
    room.classList.remove('chat-only');
    if (toggleChatExpandBtn) toggleChatExpandBtn.classList.remove('active');
    room.classList.add('no-channel');
    channelPlaceholder.classList.remove('hidden');
    participantsContainer.classList.add('hidden');
    updateAudioButtons();
    updateVideoButton();
    toggleScreenShareBtn.classList.remove('screen-active');
    currentChannelName.textContent = '选择一个频道';
    updateParticipantsDisplay();
    // 刷新频道列表（服务器已清空）
    updateChannelList();
    // 清空在线列表
    globalOnlineUsers.clear();
    updateOnlineUserList();
});

// R3 + v3.1.0: 聊天历史消息（标记 isHistory:true，不误触发未读角标/弹窗/通知）
socket.on('chat-history', (messages) => {
    if (messages && messages.length > 0) {
        console.log('[R3] 收到聊天历史:', messages.length, '条');
        messages.forEach(msg => addChatMessage(msg, { isHistory: true }));
        if (chatMessages) chatMessages.scrollTop = chatMessages.scrollHeight;
        resetChatNewMsgPill();
    }
});

// R3: 频道被删除（你正在频道中时收到的实时通知）
socket.on('channel-removed', (data) => {
    console.log('[R3] 频道被删除:', data.reason);
    if (currentChannel) {
        showAlert('当前频道已被删除');
        currentChannel = null;
        participants.clear();
        peerConnections.forEach(pc => pc.close());
        peerConnections.clear();
        updateParticipantsDisplay();
        updateChannelList();
    }
});

// ====== BUGFIX: R7 加入频道防重入标志 ======
let joiningChannel = false;

