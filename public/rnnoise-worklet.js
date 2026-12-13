/**
 * Meeting Room v3.10.0 — RNNoise Neural Network AudioWorkletProcessor
 * - Zero external dependencies; instantiates @jitsi/rnnoise-wasm (112KB) directly inside AudioWorkletGlobalScope
 * - Native 48kHz 480-sample (10ms) frame processing + transparent linear resampling for non-48kHz devices (e.g. 44.1kHz)
 * - 3 real-time zero-glitch modes: 'off' | 'standard' | 'ai'
 * - 2 AI strength profiles: 'balanced' (natural voice, -14dB silence floor) | 'strong' (aggressive keyboard/fan suppression, -24dB silence floor)
 * - Neural VAD soft gate with 260ms hangover & smooth envelope to prevent word clipping
 */

const RNNOISE_SAMPLE_RATE = 48000;
const RNNOISE_FRAME_SIZE = 480;
const PCM_SCALE = 32768;

class RnnoiseProcessor extends AudioWorkletProcessor {
    constructor(options) {
        super();
        const opts = (options && options.processorOptions) || {};
        this.mode = opts.mode || 'ai';             // 'off' | 'standard' | 'ai'
        this.strength = opts.strength || 'balanced'; // 'balanced' | 'strong'
        this.wasmReady = false;
        this.destroyed = false;

        // WASM handles
        this.memory = null;
        this.statePtr = 0;
        this.inPtr = 0;
        this.outPtr = 0;
        this.fnProcess = null;
        this.fnDestroy = null;
        this.fnFree = null;

        // Ring buffers for exact 480-sample 48kHz framing
        this.inBuf = new Float32Array(RNNOISE_FRAME_SIZE * 4);
        this.inWrite = 0;
        this.outBuf = new Float32Array(RNNOISE_FRAME_SIZE * 6);
        this.outRead = 0;
        this.outWrite = 0;

        // Resampler ratio (host sampleRate <-> 48000)
        this.hostRate = sampleRate || RNNOISE_SAMPLE_RATE;
        this.needsResample = Math.abs(this.hostRate - RNNOISE_SAMPLE_RATE) > 10;

        // Neural VAD soft gate state (prevents syllable clipping while silencing idle noise)
        this.gateGain = 1.0;
        this.hangFrames = 0;
        this.lastVad = 0;
        this.smoothedReductionDb = 0;
        this.telemetryCounter = 0;

        if (opts.wasmBytes) {
            this.initWasm(opts.wasmBytes);
        }

        this.port.onmessage = (event) => {
            const msg = event && event.data;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'config') {
                if (msg.mode === 'off' || msg.mode === 'standard' || msg.mode === 'ai') {
                    this.mode = msg.mode;
                }
                if (msg.strength === 'balanced' || msg.strength === 'strong') {
                    this.strength = msg.strength;
                }
            } else if (msg.type === 'wasm' && msg.wasmBytes && !this.wasmReady) {
                this.initWasm(msg.wasmBytes);
            } else if (msg.type === 'destroy') {
                this.cleanup();
            }
        };
    }

    initWasm(wasmBytes) {
        try {
            let memRef = null;
            const imports = {
                a: {
                    // _emscripten_resize_heap
                    a: (requestedSize) => {
                        try {
                            if (!memRef) return 0;
                            const pages = ((requestedSize - memRef.buffer.byteLength) + 65535) >>> 16;
                            if (pages > 0) memRef.grow(pages);
                            return 1;
                        } catch (_) {
                            return 0;
                        }
                    },
                    // _emscripten_memcpy_big
                    b: (dest, src, num) => {
                        if (!memRef) return;
                        new Uint8Array(memRef.buffer).copyWithin(dest, src, src + num);
                    }
                }
            };

            const mod = new WebAssembly.Module(wasmBytes);
            const instance = new WebAssembly.Instance(mod, imports);
            const exp = instance.exports;
            memRef = exp.c;
            this.memory = exp.c;
            if (typeof exp.d === 'function') exp.d(); // ___wasm_call_ctors
            this.statePtr = exp.f(0);                 // _rnnoise_create(NULL)
            this.inPtr = exp.g(RNNOISE_FRAME_SIZE * 4);  // _malloc(480 * 4)
            this.outPtr = exp.g(RNNOISE_FRAME_SIZE * 4); // _malloc(480 * 4)
            this.fnDestroy = exp.h;                   // _rnnoise_destroy
            this.fnFree = exp.i;                      // _free
            this.fnProcess = exp.j;                   // _rnnoise_process_frame
            this.wasmReady = Boolean(this.statePtr && this.inPtr && this.outPtr && this.fnProcess);
            this.port.postMessage({ type: 'ready', ok: this.wasmReady, sampleRate: this.hostRate });
        } catch (err) {
            this.wasmReady = false;
            this.port.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
        }
    }

    cleanup() {
        this.destroyed = true;
        if (this.wasmReady) {
            try {
                if (this.statePtr && this.fnDestroy) this.fnDestroy(this.statePtr);
                if (this.inPtr && this.fnFree) this.fnFree(this.inPtr);
                if (this.outPtr && this.fnFree) this.fnFree(this.outPtr);
            } catch (_) {}
        }
        this.wasmReady = false;
        this.statePtr = 0;
        this.inPtr = 0;
        this.outPtr = 0;
    }

    resampleLinear(src, srcLen, dstLen) {
        const dst = new Float32Array(dstLen);
        if (dstLen <= 1 || srcLen <= 1) {
            if (srcLen > 0 && dstLen > 0) dst[0] = src[0];
            return dst;
        }
        const ratio = (srcLen - 1) / (dstLen - 1);
        for (let i = 0; i < dstLen; i++) {
            const pos = i * ratio;
            const idx = pos | 0;
            const frac = pos - idx;
            const s0 = src[idx];
            const s1 = idx + 1 < srcLen ? src[idx + 1] : s0;
            dst[i] = s0 + (s1 - s0) * frac;
        }
        return dst;
    }

    processRnnoiseFrame() {
        const inView = new Float32Array(this.memory.buffer, this.inPtr, RNNOISE_FRAME_SIZE);
        let inSumSq = 0;
        for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
            const s = this.inBuf[i];
            inSumSq += s * s;
            inView[i] = s * PCM_SCALE;
        }

        // Shift remaining input samples left
        const remain = this.inWrite - RNNOISE_FRAME_SIZE;
        if (remain > 0) {
            this.inBuf.copyWithin(0, RNNOISE_FRAME_SIZE, this.inWrite);
        }
        this.inWrite = Math.max(0, remain);

        // Execute neural network frame (returns VAD probability 0.0 ~ 1.0)
        const vad = this.fnProcess(this.statePtr, this.outPtr, this.inPtr);
        this.lastVad = vad;

        const outView = new Float32Array(this.memory.buffer, this.outPtr, RNNOISE_FRAME_SIZE);

        // Adaptive Soft VAD Gate:
        // - 'balanced': VAD threshold 0.32, 260ms hangover (26 frames), silence floor 0.20 (-14dB)
        // - 'strong':   VAD threshold 0.50, 220ms hangover (22 frames), silence floor 0.06 (-24dB)
        const isStrong = this.strength === 'strong';
        const vadThresh = isStrong ? 0.50 : 0.32;
        const hangLimit = isStrong ? 22 : 26;
        const floorGain = isStrong ? 0.06 : 0.20;

        if (vad >= vadThresh) {
            this.hangFrames = hangLimit;
        } else if (this.hangFrames > 0) {
            this.hangFrames--;
        }

        const targetGain = this.hangFrames > 0 ? 1.0 : floorGain;
        const coeff = targetGain > this.gateGain ? 0.55 : (isStrong ? 0.14 : 0.10);
        const startGain = this.gateGain;
        this.gateGain += (targetGain - this.gateGain) * coeff;
        const gainStep = (this.gateGain - startGain) / RNNOISE_FRAME_SIZE;

        // Write denoised & softly gated samples to output FIFO
        const availableOut = this.outWrite - this.outRead;
        if (this.outWrite + RNNOISE_FRAME_SIZE > this.outBuf.length) {
            if (availableOut > 0) {
                this.outBuf.copyWithin(0, this.outRead, this.outWrite);
            }
            this.outRead = 0;
            this.outWrite = Math.max(0, availableOut);
        }

        let outSumSq = 0;
        let g = startGain;
        for (let i = 0; i < RNNOISE_FRAME_SIZE; i++) {
            g += gainStep;
            let sample = (outView[i] / PCM_SCALE) * g;
            // Soft safety clamp to prevent clipping
            if (sample > 0.98) sample = 0.98;
            else if (sample < -0.98) sample = -0.98;
            outSumSq += sample * sample;
            this.outBuf[this.outWrite++] = sample;
        }

        const inRms = Math.sqrt(inSumSq / RNNOISE_FRAME_SIZE);
        const outRms = Math.sqrt(outSumSq / RNNOISE_FRAME_SIZE);
        if (inRms > 0.0005) {
            const db = Math.max(-36, Math.min(0, 20 * Math.log10((outRms + 1e-7) / (inRms + 1e-7))));
            this.smoothedReductionDb = this.smoothedReductionDb * 0.8 + db * 0.2;
        } else {
            this.smoothedReductionDb *= 0.85;
        }

        // Send telemetry at ~10Hz (every 10 frames = 100ms)
        this.telemetryCounter++;
        if (this.telemetryCounter >= 10) {
            this.telemetryCounter = 0;
            this.port.postMessage({
                type: 'telemetry',
                vad: Number(this.lastVad.toFixed(3)),
                gateActive: this.hangFrames === 0,
                reductionDb: Number(this.smoothedReductionDb.toFixed(1)),
                mode: this.mode,
                strength: this.strength
            });
        }
    }

    process(inputs, outputs) {
        if (this.destroyed) return false;
        const input = inputs[0];
        const output = outputs[0];
        if (!input || !input[0] || !output || !output[0]) return true;

        const inChan = input[0];
        const outChan = output[0];
        const blockLen = inChan.length;

        // Pass-through when off/standard or WASM not yet ready (zero audio drop!)
        if (this.mode !== 'ai' || !this.wasmReady) {
            for (let i = 0; i < blockLen; i++) {
                outChan[i] = inChan[i];
            }
            for (let c = 1; c < output.length; c++) {
                output[c].set(outChan);
            }
            return true;
        }

        // Push samples into 48kHz input buffer
        if (this.needsResample) {
            const targetLen = Math.max(1, Math.round(blockLen * (RNNOISE_SAMPLE_RATE / this.hostRate)));
            const resampled = this.resampleLinear(inChan, blockLen, targetLen);
            if (this.inWrite + targetLen > this.inBuf.length) {
                this.inWrite = 0;
            }
            this.inBuf.set(resampled, this.inWrite);
            this.inWrite += targetLen;
        } else {
            if (this.inWrite + blockLen > this.inBuf.length) {
                this.inWrite = 0;
            }
            this.inBuf.set(inChan, this.inWrite);
            this.inWrite += blockLen;
        }

        // Run RNNoise on every complete 480-sample (10ms) frame
        while (this.inWrite >= RNNOISE_FRAME_SIZE) {
            this.processRnnoiseFrame();
        }

        // Read samples out at host sample rate
        const need48k = this.needsResample
            ? Math.max(1, Math.round(blockLen * (RNNOISE_SAMPLE_RATE / this.hostRate)))
            : blockLen;
        const avail = this.outWrite - this.outRead;

        if (avail >= need48k) {
            if (this.needsResample) {
                const slice = this.outBuf.subarray(this.outRead, this.outRead + need48k);
                const back = this.resampleLinear(slice, need48k, blockLen);
                outChan.set(back);
            } else {
                for (let i = 0; i < blockLen; i++) {
                    outChan[i] = this.outBuf[this.outRead + i];
                }
            }
            this.outRead += need48k;
            if (this.outRead === this.outWrite) {
                this.outRead = 0;
                this.outWrite = 0;
            }
        } else {
            // Initial ~10ms warm-up fill: output silence instead of clicks
            outChan.fill(0);
        }

        // Mirror mono denoised output to any extra output channels
        for (let c = 1; c < output.length; c++) {
            output[c].set(outChan);
        }
        return true;
    }
}

registerProcessor('rnnoise-processor', RnnoiseProcessor);
