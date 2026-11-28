// mouaif web — the Live voice microphone tap (docs/features/live-voice.md)
//
// An AudioWorklet that hands each render quantum of the first input channel
// to the page, which downsamples it to 16 kHz PCM16 and sends it upstream
// (frontend/src/liveVoice.js). It runs on the audio thread, so a busy main
// thread delays frames instead of dropping them. Served as a plain file from
// frontend/public/ (the CSP's script-src 'self' governs worklet modules, and
// an import would have Vite inline it as a refused data: URL).
/* global AudioWorkletProcessor, registerProcessor */
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
