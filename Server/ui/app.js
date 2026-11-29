/* ==========================================================================
   sEMG Gesture Studio — Real-Time 3-CH Oscilloscope, AI Gesture & Web Serial
   ========================================================================== */

const API_BASE = window.location.protocol === 'file:' ? 'http://127.0.0.1:8080' : '';
const RADIAL_CIRCUMFERENCE = 263.89;

let isConfigSynced = false;
let isServerIpSynced = false;
let simSequence = 100;
let eventSource = null;
let pollingTimer = null;

/* ==========================================================================
   1. REAL-TIME 3-CHANNEL OSCILLOSCOPE BUFFER & RENDERER (60 FPS CANVAS)
   ========================================================================== */
let scopeMaxSamples = 3000;   // 3 seconds @ 1000 Hz
let scopeFixedScale = 0;      // 0 = Auto Scale, >0 = +/- uV
let scopePaused = false;

let chBuf = [
  new Float32Array(3000),
  new Float32Array(3000),
  new Float32Array(3000)
];
let scopeWriteIdx = 0;
let scopeSampleCount = 0;

function pushWaveSamples(samplesArray) {
  if (scopePaused || !Array.isArray(samplesArray)) return;
  const len = chBuf[0].length;
  for (let i = 0; i < samplesArray.length; i++) {
    const s = samplesArray[i];
    if (!s || s.length < 3) continue;
    chBuf[0][scopeWriteIdx] = s[0];
    chBuf[1][scopeWriteIdx] = s[1];
    chBuf[2][scopeWriteIdx] = s[2];
    scopeWriteIdx = (scopeWriteIdx + 1) % len;
    if (scopeSampleCount < len) scopeSampleCount++;
  }
}

function changeScopeWindow(val) {
  const n = parseInt(val, 10) || 3000;
  scopeMaxSamples = n;
  chBuf = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  scopeWriteIdx = 0;
  scopeSampleCount = 0;
}

function changeScopeScale(val) {
  scopeFixedScale = parseFloat(val) || 0;
}

function togglePauseScope() {
  scopePaused = !scopePaused;
  const btn = document.getElementById('btnPauseScope');
  if (btn) {
    btn.textContent = scopePaused ? 'Tiếp tục' : 'Tạm dừng';
    btn.classList.toggle('paused', scopePaused);
  }
}

function clearScopeBuffer() {
  const n = scopeMaxSamples;
  chBuf = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  scopeWriteIdx = 0;
  scopeSampleCount = 0;
}

function drawScopeLoop() {
  const canvas = document.getElementById('semgScopeCanvas');
  if (canvas) {
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.floor(rect.width));
    const h = Math.max(240, Math.floor(rect.height));

    if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);

    // Dark medical oscilloscope background
    ctx.fillStyle = '#0b1120';
    ctx.fillRect(0, 0, w, h);

    const laneH = h / 3;
    const colors = ['#38bdf8', '#34d399', '#c084fc'];
    const labels = ['CH1 (GPIO34)', 'CH2 (GPIO35)', 'CH3 (GPIO32)'];
    const statIds = ['statCh1', 'statCh2', 'statCh3'];
    const N = chBuf[0].length;
    const startIdx = scopeSampleCount < N ? 0 : scopeWriteIdx;

    // Vertical time gridlines (every 0.5s)
    const numSec = N / 1000;
    const steps = numSec * 2;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.1)';
    ctx.lineWidth = 1;
    for (let g = 1; g < steps; g++) {
      const gx = (g / steps) * w;
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }

    for (let ch = 0; ch < 3; ch++) {
      const top = ch * laneH;
      const mid = top + laneH * 0.5;

      // Lane separator & zero baseline
      if (ch > 0) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.22)';
        ctx.beginPath();
        ctx.moveTo(0, top);
        ctx.lineTo(w, top);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(0, mid);
      ctx.lineTo(w, mid);
      ctx.stroke();
      ctx.setLineDash([]);

      // Compute min, max, Vpp for channel
      const buf = chBuf[ch];
      let minV = 1e9;
      let maxV = -1e9;
      for (let i = 0; i < scopeSampleCount; i++) {
        const v = buf[i];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
      if (scopeSampleCount === 0) {
        minV = 0;
        maxV = 0;
      }
      const vpp = maxV - minV;
      const statEl = document.getElementById(statIds[ch]);
      if (statEl) {
        statEl.textContent = `Vpp: ${vpp.toFixed(0)} µV`;
      }

      let halfSpan = scopeFixedScale > 0 ? scopeFixedScale : Math.max(80, Math.max(Math.abs(minV), Math.abs(maxV)) * 1.2);
      const yScale = (laneH * 0.43) / halfSpan;

      // Draw waveform polyline (pixel-column min/max decimation so peaks never alias!)
      if (scopeSampleCount > 1) {
        ctx.strokeStyle = colors[ch];
        ctx.lineWidth = 1.35;
        ctx.beginPath();

        if (N <= w * 1.5) {
          for (let i = 0; i < N; i++) {
            const val = i < scopeSampleCount ? buf[(startIdx + i) % N] : 0;
            const x = (i / (N - 1)) * w;
            const y = Math.max(top + 3, Math.min(top + laneH - 3, mid - val * yScale));
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
        } else {
          const spp = N / w;
          for (let px = 0; px < w; px++) {
            const s0 = Math.floor(px * spp);
            const s1 = Math.min(N, Math.floor((px + 1) * spp) + 1);
            let lo = 1e9;
            let hi = -1e9;
            for (let k = s0; k < s1; k++) {
              const val = k < scopeSampleCount ? buf[(startIdx + k) % N] : 0;
              if (val < lo) lo = val;
              if (val > hi) hi = val;
            }
            const yHi = Math.max(top + 3, Math.min(top + laneH - 3, mid - hi * yScale));
            const yLo = Math.max(top + 3, Math.min(top + laneH - 3, mid - lo * yScale));
            if (px === 0) ctx.moveTo(px, yHi);
            else ctx.lineTo(px, yHi);
            if (yLo !== yHi) ctx.lineTo(px, yLo);
          }
        }
        ctx.stroke();
      }

      // Scale label inside lane corner
      ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
      ctx.font = '600 11px ui-monospace, Consolas, monospace';
      ctx.fillText(`${labels[ch]}  (±${Math.round(halfSpan)} µV)`, 10, top + 16);
    }

    ctx.restore();
  }
  requestAnimationFrame(drawScopeLoop);
}

/* ==========================================================================
   2. AI GESTURE VISUALIZER & TELEMETRY
   ========================================================================== */
const HAND_SVGS = {
  RESTING: `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M18 11V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v5"/>
      <path d="M14 10V4a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v8"/>
      <path d="M10 10.5V6a2 2 0 0 0-2-2v0a2 2 0 0 0-2 2v8"/>
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 13"/>
    </svg>`,
  FIST: `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M7 11V7a2 2 0 0 1 2-2h0a2 2 0 0 1 2 2v4"/>
      <path d="M11 10V6a2 2 0 0 1 2-2h0a2 2 0 0 1 2 2v4"/>
      <path d="M15 11V7a2 2 0 0 1 2-2h0a2 2 0 0 1 2 2v4"/>
      <path d="M5 11a2 2 0 0 1 2-2h11a3 3 0 0 1 3 3v4a6 6 0 0 1-6 6H9a4 4 0 0 1-4-4V11z"/>
      <path d="M5 14h15"/><path d="M5 17h12"/>
    </svg>`,
  OPEN_HAND: `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M18 11V6a2 2 0 0 0-4 0v5"/>
      <path d="M14 10V4a2 2 0 0 0-4 0v7"/>
      <path d="M10 10.5V6a2 2 0 0 0-4 0v8"/>
      <path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>
    </svg>`,
  POINTING: `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="M10 12V3a2 2 0 1 1 4 0v9"/>
      <path d="M14 9a2 2 0 0 1 2 2v1"/>
      <path d="M16 11a2 2 0 0 1 2 2v2"/>
      <path d="M18 12a2 2 0 0 1 2 2v2a6 6 0 0 1-6 6h-2c-2.8 0-4.5-.86-5.99-2.34l-2.6-2.6a2 2 0 0 1 2.83-2.82L10 14"/>
    </svg>`
};

const SIM_PRESETS = {
  RESTING:   [0.001347, 0.002253, 0.265422, 75.0, 133.0, 0.001073, 0.001286, 0.223943, 62.0, 90.0, 0.000911, 0.001153, 0.238625, 92.0, 104.0],
  FIST:      [0.014540, 0.021677, 1.848793, 47.0,  91.0, 0.006135, 0.008134, 0.931958, 41.0, 91.0, 0.004038, 0.005197, 0.674616, 54.0,  94.0],
  OPEN_HAND: [0.006292, 0.009418, 1.004881, 44.0,  60.0, 0.020529, 0.032257, 3.061297, 44.0, 71.0, 0.021754, 0.027332, 3.174976, 49.0,  72.0],
  POINTING:  [0.016521, 0.020724, 2.022189, 41.0,  92.0, 0.027749, 0.036268, 3.174164, 35.0, 65.0, 0.021207, 0.027706, 3.095427, 43.0,  67.0]
};

function renderChannelTelemetry(slotId, feats, offset) {
  const container = document.getElementById(slotId);
  if (!container) return;

  const mav = feats[offset + 0] || 0;
  const rms = feats[offset + 1] || 0;
  const wl  = feats[offset + 2] || 0;
  const zc  = feats[offset + 3] || 0;
  const ssc = feats[offset + 4] || 0;

  const mavPct = Math.min(100, Math.max(0, (mav / 0.025) * 100));
  const rmsPct = Math.min(100, Math.max(0, (rms / 0.035) * 100));
  const wlPct  = Math.min(100, Math.max(0, (wl / 3.0) * 100));

  container.innerHTML = `
    <div class="metric-micro-row">
      <span class="metric-micro-tag">MAV</span>
      <div class="metric-micro-track"><div class="metric-micro-fill" style="width:${mavPct.toFixed(1)}%"></div></div>
      <span class="metric-micro-val">${mav.toFixed(4)}</span>
    </div>
    <div class="metric-micro-row">
      <span class="metric-micro-tag">RMS</span>
      <div class="metric-micro-track"><div class="metric-micro-fill" style="width:${rmsPct.toFixed(1)}%"></div></div>
      <span class="metric-micro-val">${rms.toFixed(4)}</span>
    </div>
    <div class="metric-micro-row">
      <span class="metric-micro-tag">WL</span>
      <div class="metric-micro-track"><div class="metric-micro-fill" style="width:${wlPct.toFixed(1)}%"></div></div>
      <span class="metric-micro-val">${wl.toFixed(2)}</span>
    </div>
    <div class="freq-chips-row">
      <div class="freq-chip"><span>ZC</span><strong>${zc.toFixed(0)}</strong></div>
      <div class="freq-chip"><span>SSC</span><strong>${ssc.toFixed(0)}</strong></div>
    </div>`;
}

function updateRadialConfidence(conf) {
  const pct = Math.max(0, Math.min(1, conf));
  const circle = document.getElementById('radialCircle');
  const text = document.getElementById('radialPercent');
  const offset = RADIAL_CIRCUMFERENCE - pct * RADIAL_CIRCUMFERENCE;
  if (circle) {
    circle.style.strokeDashoffset = offset.toFixed(1);
    circle.style.stroke = pct >= 0.75 ? '#2563eb' : '#f59e0b';
  }
  if (text) text.textContent = `${Math.round(pct * 100)}%`;
}

function updateHeroGesture(stableLabel, rawLabel, conf) {
  const titleEl = document.getElementById('heroGestureText');
  const rawEl = document.getElementById('heroRawSub');
  const svgSlot = document.getElementById('handSvgSlot');
  const avatarBox = document.getElementById('handAvatarBox');

  const cleanLabel = (stableLabel || 'RESTING').toUpperCase();
  if (titleEl) titleEl.textContent = cleanLabel;
  if (rawEl) rawEl.textContent = `Raw tức thời: ${(rawLabel || 'RESTING').toUpperCase()}`;
  if (svgSlot) svgSlot.innerHTML = HAND_SVGS[cleanLabel] || HAND_SVGS.RESTING;
  if (avatarBox) avatarBox.classList.toggle('active-gesture', cleanLabel !== 'RESTING');
  updateRadialConfidence(conf);
}

function renderCalibrationUI(calib) {
  if (!calib) return;
  const calibBadge = document.getElementById('calibBadge');
  const progressBox = document.getElementById('calibProgressBox');
  const stepTitle = document.getElementById('calibStepTitle');
  const progressBar = document.getElementById('calibProgressBar');
  const progressText = document.getElementById('calibProgressText');
  const metricsSummary = document.getElementById('calibMetricsSummary');
  const btnStart = document.getElementById('btnStartCalib');

  const state = calib.state || 'IDLE';
  const isCalibrated = !!calib.is_calibrated;
  const progress = calib.progress || 0;

  if (calibBadge) {
    if (state === 'RESTING') {
      calibBadge.textContent = '1. Đo Baseline...';
      calibBadge.className = 'calib-status-badge resting';
    } else if (state === 'MVC') {
      calibBadge.textContent = '2. Đo MVC Peak...';
      calibBadge.className = 'calib-status-badge mvc';
    } else if (isCalibrated) {
      calibBadge.textContent = 'Đã Hiệu Chuẩn';
      calibBadge.className = 'calib-status-badge calibrated';
    } else {
      calibBadge.textContent = 'Factory Scale';
      calibBadge.className = 'calib-status-badge';
    }
  }

  if (progressBox) {
    if (state === 'RESTING' || state === 'MVC') {
      progressBox.style.display = 'block';
      if (stepTitle) {
        stepTitle.textContent = state === 'RESTING'
          ? 'Bước 1: Giữ tay thả lỏng (3s)...'
          : 'Bước 2: Nắm chặt tay tối đa MVC (3s)...';
      }
      if (progressBar) progressBar.style.width = `${Math.min(100, Math.max(0, progress))}%`;
      if (progressText) progressText.textContent = `${progress}%`;
    } else {
      progressBox.style.display = 'none';
    }
  }

  if (metricsSummary) {
    if (isCalibrated && calib.gains) {
      metricsSummary.style.display = 'grid';
      document.getElementById('gainCh1').textContent = `${calib.gains[0].toFixed(2)}x`;
      document.getElementById('gainCh2').textContent = `${calib.gains[1].toFixed(2)}x`;
      document.getElementById('gainCh3').textContent = `${calib.gains[2].toFixed(2)}x`;
    } else {
      metricsSummary.style.display = 'none';
    }
  }

  if (btnStart) {
    btnStart.disabled = (state === 'RESTING' || state === 'MVC');
    btnStart.querySelector('span').textContent = btnStart.disabled ? 'Đang đo...' : 'Bắt Đầu Hiệu Chuẩn (6s)';
  }
}

function renderAll(data) {
  if (!data) return;

  const engineInfo = document.getElementById('engineInfo');
  if (engineInfo) {
    engineInfo.textContent = `${data.engine} • PC IP: ${data.server_ip || '127.0.0.1'}:${data.udp_port || 5005} • Uptime: ${data.uptime_sec}s`;
  }

  // Auto-populate PC LAN IP in ESP32 setup modal once
  if (!isServerIpSynced && data.server_ip && data.server_ip !== '127.0.0.1') {
    isServerIpSynced = true;
    const ipInput = document.getElementById('provIp');
    if (ipInput) ipInput.value = data.server_ip;
  }

  // ESP32 Live Wi-Fi UDP Status Pill
  const espChip = document.getElementById('espStatusChip');
  const espText = document.getElementById('espStatusText');
  const rateBadge = document.getElementById('scopeRateBadge');
  if (espChip && espText && data.esp) {
    if (data.esp.online) {
      espChip.className = 'status-chip online';
      espText.textContent = `ESP32 Online (${data.esp.ip} • ${data.esp.rate_hz} Hz)`;
      if (rateBadge) rateBadge.textContent = `${data.esp.rate_hz || 1000} Hz Live • Bandpass 20–450 Hz`;
    } else {
      espChip.className = 'status-chip';
      espText.textContent = `ESP32: Chờ gói UDP :${data.udp_port || 5005}`;
    }
  }

  const totalRxBadge = document.getElementById('totalRxBadge');
  if (totalRxBadge) totalRxBadge.textContent = `Đã xử lý: ${data.total_rx || 0} cửa sổ`;

  if (data.latest) {
    updateHeroGesture(data.latest.stable_label, data.latest.raw_label, data.latest.conf);

    const activeSensorLabel = document.getElementById('activeSensorLabel');
    const activeSeqLabel = document.getElementById('activeSeqLabel');
    if (activeSensorLabel) activeSensorLabel.textContent = `Nguồn: ${data.latest.sensor_id || 'chờ dữ liệu'}`;
    if (activeSeqLabel) activeSeqLabel.textContent = `seq #${data.latest.seq || 0}`;

    const probs = data.latest.probs || [0, 0, 0, 0];
    let maxIdx = 0;
    let maxP = -1;
    for (let i = 0; i < 4; i++) {
      if (probs[i] > maxP) {
        maxP = probs[i];
        maxIdx = i;
      }
      const pct = (probs[i] * 100).toFixed(1);
      const pctEl = document.getElementById(`pct${i}`);
      const fillEl = document.getElementById(`fill${i}`);
      const itemEl = document.getElementById(`probItem${i}`);
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (fillEl) fillEl.style.width = `${pct}%`;
      if (itemEl) itemEl.classList.remove('winner');
    }
    const winnerEl = document.getElementById(`probItem${maxIdx}`);
    if (winnerEl) winnerEl.classList.add('winner');

    const feats = data.latest.features || [];
    renderChannelTelemetry('ch1Metrics', feats, 0);
    renderChannelTelemetry('ch2Metrics', feats, 5);
    renderChannelTelemetry('ch3Metrics', feats, 10);
  }

  renderCalibrationUI(data.calib);

  if (!isConfigSynced && data.config) {
    isConfigSynced = true;
    const confInput = document.getElementById('confInput');
    const confDisplay = document.getElementById('confDisplay');
    const voteInput = document.getElementById('voteInput');
    const voteDisplay = document.getElementById('voteDisplay');
    if (confInput) confInput.value = data.config.conf_threshold;
    if (confDisplay) confDisplay.textContent = data.config.conf_threshold.toFixed(2);
    if (voteInput) voteInput.value = data.config.vote_window;
    if (voteDisplay) voteDisplay.textContent = `${data.config.vote_window} gói`;
  }
}

/* ==========================================================================
   3. SSE STREAM (STATE + REAL-TIME 1000 HZ WAVEFORM)
   ========================================================================== */
function setTransportMode(mode) {
  const tag = document.getElementById('sseTransportTag');
  if (!tag) return;
  if (mode === 'sse') {
    tag.textContent = 'SSE Live';
    tag.className = 'version-tag sse-active';
  } else {
    tag.textContent = 'HTTP Poll';
    tag.className = 'version-tag sse-polling';
  }
}

async function fetchServerState() {
  try {
    const res = await fetch(`${API_BASE}/api/state`);
    if (!res.ok) throw new Error('offline');
    renderAll(await res.json());
  } catch (_err) {
    const engineInfo = document.getElementById('engineInfo');
    if (engineInfo) engineInfo.textContent = 'Mất kết nối C Server — Hãy chạy Server\\run_server.bat';
  }
}

function startPolling() {
  if (pollingTimer) return;
  setTransportMode('poll');
  fetchServerState();
  pollingTimer = setInterval(fetchServerState, 400);
}

function stopPolling() {
  if (pollingTimer) {
    clearInterval(pollingTimer);
    pollingTimer = null;
  }
}

function initSSE() {
  if (typeof EventSource === 'undefined') {
    startPolling();
    return;
  }
  try {
    if (eventSource) {
      eventSource.close();
      eventSource = null;
    }
    eventSource = new EventSource(`${API_BASE}/api/stream`);
    eventSource.onopen = () => {
      stopPolling();
      setTransportMode('sse');
    };
    eventSource.onmessage = (ev) => {
      try {
        renderAll(JSON.parse(ev.data));
      } catch (_e) {}
    };
    eventSource.addEventListener('wave', (ev) => {
      try {
        const pkt = JSON.parse(ev.data);
        if (pkt && pkt.w) pushWaveSamples(pkt.w);
      } catch (_e) {}
    });
    eventSource.onerror = () => {
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      startPolling();
      setTimeout(initSSE, 3000);
    };
  } catch (_err) {
    startPolling();
  }
}

/* ==========================================================================
   4. CALIBRATION, CONFIG & SYNTHETIC PREVIEW TEST
   ========================================================================== */
async function startCalibration() {
  try { await fetch(`${API_BASE}/api/calibrate/start`, { method: 'POST' }); } catch (_e) {}
}

async function resetCalibration() {
  try { await fetch(`${API_BASE}/api/calibrate/reset`, { method: 'POST' }); } catch (_e) {}
}

async function saveConfig(e) {
  e.preventDefault();
  const payload = {
    conf_threshold: parseFloat(document.getElementById('confInput').value),
    vote_window: parseInt(document.getElementById('voteInput').value, 10)
  };
  const statusToast = document.getElementById('saveStatus');
  try {
    const res = await fetch(`${API_BASE}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok && statusToast) {
      statusToast.textContent = '✓ Đã lưu tham số!';
      setTimeout(() => { statusToast.textContent = ''; }, 2000);
    }
  } catch (_err) {
    if (statusToast) statusToast.textContent = '✗ Lỗi kết nối Server!';
  }
}

async function sendSimGesture(presetName) {
  const f = SIM_PRESETS[presetName] || SIM_PRESETS.RESTING;

  // Inject synthetic 200ms waveform preview onto scope so user sees immediate wave feedback
  const ampMap = {
    RESTING: [18, 14, 15],
    FIST: [260, 95, 70],
    OPEN_HAND: [85, 340, 310],
    POINTING: [230, 380, 290]
  };
  const amps = ampMap[presetName] || ampMap.RESTING;
  const synth = [];
  for (let n = 0; n < 250; n++) {
    const env = presetName === 'RESTING' ? 1.0 : Math.sin((Math.PI * n) / 250);
    synth.push([
      (Math.random() - 0.5) * 2 * amps[0] * env,
      (Math.random() - 0.5) * 2 * amps[1] * env,
      (Math.random() - 0.5) * 2 * amps[2] * env
    ]);
  }
  pushWaveSamples(synth);

  // Send enough windows to clear vote debounce immediately
  const voteN = parseInt(document.getElementById('voteInput').value, 10) || 5;
  for (let k = 0; k < voteN; k++) {
    simSequence++;
    try {
      await fetch(`${API_BASE}/api/simulate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device_id: 'web_sim_test', seq: simSequence, f })
      });
    } catch (_e) {}
  }
}

/* ==========================================================================
   5. BLINKER-STYLE WEB SERIAL ESP32 PROVISIONING (CHROME / EDGE)
   ========================================================================== */
let serialPort = null;
let serialReader = null;
let serialKeepReading = false;
let serialLineBuf = '';
let scannedSsids = [];

function openEspModal() {
  document.getElementById('espModal').style.display = 'flex';
}

function closeEspModal() {
  document.getElementById('espModal').style.display = 'none';
}

function toggleProvPass() {
  const inp = document.getElementById('provPass');
  const btn = event.currentTarget;
  if (inp.type === 'password') {
    inp.type = 'text';
    btn.textContent = 'Ẩn';
  } else {
    inp.type = 'password';
    btn.textContent = 'Hiện';
  }
}

function provLog(msg) {
  const box = document.getElementById('provConsole');
  if (!box) return;
  const ts = new Date().toLocaleTimeString('vi-VN', { hour12: false });
  box.textContent += `\n[${ts}] ${msg}`;
  box.scrollTop = box.scrollHeight;
}

function setSerialConnectedUI(connected) {
  const btnConn = document.getElementById('btnSerialConnect');
  const btnScan = document.getElementById('btnScanWifi');
  const btnCheck = document.getElementById('btnCheckEsp');
  const btnReset = document.getElementById('btnResetEsp');
  const btnSend = document.getElementById('btnSendProvision');
  const badge = document.getElementById('serialPortBadge');

  btnScan.disabled = !connected;
  btnCheck.disabled = !connected;
  if (btnReset) btnReset.disabled = !connected;
  btnSend.disabled = !connected;

  if (connected) {
    btnConn.textContent = '🔌 Ngắt Cổng USB';
    btnConn.classList.add('connected');
    badge.textContent = 'USB 921600 Ready';
  } else {
    btnConn.textContent = '🔌 1. Chọn Cổng USB ESP32';
    btnConn.classList.remove('connected');
    badge.textContent = 'Chưa mở cổng USB';
  }
}

function handleSerialLine(line) {
  if (!line) return;
  // Ignore high-speed 1kHz CSV numeric lines ("123,-45,67") so console stays clean
  if (/^-?\d+,-?\d+,-?\d+$/.test(line)) return;

  if (line.startsWith('WIFI_AP|')) {
    const parts = line.split('|');
    const ssid = parts[1] || '';
    const rssi = parts[2] || '';
    if (ssid && !scannedSsids.some(x => x.ssid === ssid)) {
      scannedSsids.push({ ssid, rssi });
      renderApChips();
    }
    provLog(`  + Tìm thấy 2.4G: "${ssid}" (${rssi} dBm)`);
  } else if (line === 'WIFI_SCAN_DONE') {
    provLog(`✓ Quét hoàn tất (${scannedSsids.length} mạng 2.4G). Bấm vào tên mạng ở trên để chọn!`);
  } else if (line.startsWith('WIFI_CFG|')) {
    const p = line.split('|');
    const st = p[4] === '1' ? 'ĐÃ KẾT NỐI' : 'CHƯA KẾT NỐI';
    provLog(`📡 ESP32 Config: SSID="${p[1]}" | Đích=${p[2]}:${p[3]} | ${st} | IP=${p[5]}`);
  } else if (line.startsWith('WIFI_ACK|OK')) {
    provLog(`✓ Đã lưu NVS (${line}) -> ESP32 đang khởi động lại để vào Wi-Fi...`);
  } else if (line.startsWith('WIFI_ACK|ERR')) {
    provLog(`✗ Lỗi lưu cấu hình: ${line}`);
  } else {
    const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
    if (clean.length > 0) {
      provLog(`[ESP32] ${clean}`);
      if (clean.includes('Wi-Fi Connected!')) {
        provLog('🎉 KẾT NỐI WI-FI THÀNH CÔNG! Bạn có thể đóng bảng này và rút cáp USB.');
      }
    }
  }
}

function renderApChips() {
  const box = document.getElementById('scannedApBox');
  const container = document.getElementById('apChipsContainer');
  if (!box || !container) return;
  if (scannedSsids.length === 0) {
    box.style.display = 'none';
    return;
  }
  box.style.display = 'block';
  container.innerHTML = '';
  scannedSsids.forEach(item => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ap-chip';
    btn.textContent = `${item.ssid} (${item.rssi} dBm)`;
    btn.onclick = () => {
      document.getElementById('provSsid').value = item.ssid;
      provLog(`Đã chọn mạng: "${item.ssid}"`);
    };
    container.appendChild(btn);
  });
}

async function readSerialLoop() {
  const decoder = new TextDecoder();
  while (serialPort && serialPort.readable && serialKeepReading) {
    serialReader = serialPort.readable.getReader();
    try {
      while (true) {
        const { value, done } = await serialReader.read();
        if (done) break;
        if (value) {
          serialLineBuf += decoder.decode(value, { stream: true });
          let nlIdx;
          while ((nlIdx = serialLineBuf.indexOf('\n')) >= 0) {
            const line = serialLineBuf.slice(0, nlIdx).replace(/\r/g, '').trim();
            serialLineBuf = serialLineBuf.slice(nlIdx + 1);
            handleSerialLine(line);
          }
          if (serialLineBuf.length > 4096) serialLineBuf = '';
        }
      }
    } catch (_err) {
      break;
    } finally {
      try { serialReader.releaseLock(); } catch (_e) {}
      serialReader = null;
    }
  }
}

async function toggleWebSerial() {
  if (!('serial' in navigator)) {
    provLog('✗ Trình duyệt này không hỗ trợ Web Serial! Hãy mở http://localhost:8080 bằng Chrome hoặc Microsoft Edge.');
    return;
  }

  if (serialPort) {
    serialKeepReading = false;
    try { if (serialReader) await serialReader.cancel(); } catch (_e) {}
    try { await serialPort.close(); } catch (_e) {}
    serialPort = null;
    setSerialConnectedUI(false);
    provLog('Đã ngắt cổng USB.');
    return;
  }

  try {
    serialPort = await navigator.serial.requestPort();
    await serialPort.open({ baudRate: 921600 });
    // CRITICAL for ESP32-S DevKit: release DTR & RTS so auto-reset transistor does NOT hold EN low!
    await serialPort.setSignals({ dataTerminalReady: false, requestToSend: false });
    serialKeepReading = true;
    setSerialConnectedUI(true);
    provLog('✓ Đã mở cổng USB ESP32 @ 921600 baud (DTR/RTS released)! Đang đọc trạng thái...');
    readSerialLoop();
    setTimeout(() => { queryEspStatus(); }, 250);
  } catch (err) {
    serialPort = null;
    setSerialConnectedUI(false);
    provLog(`✗ Không mở được cổng COM (hãy đóng Arduino/idf.py monitor nếu đang mở): ${err.message}`);
  }
}

async function resetEspViaUsb() {
  if (!serialPort) return;
  try {
    provLog('🔄 Đang gửi xung Reset (EN) xuống ESP32...');
    await serialPort.setSignals({ dataTerminalReady: false, requestToSend: true });
    await new Promise(r => setTimeout(r, 100));
    await serialPort.setSignals({ dataTerminalReady: false, requestToSend: false });
  } catch (err) {
    provLog(`✗ Lỗi Reset: ${err.message}`);
  }
}

async function writeSerialCmd(cmdStr) {
  if (!serialPort || !serialPort.writable) {
    provLog('✗ Chưa kết nối cổng USB!');
    return;
  }
  const writer = serialPort.writable.getWriter();
  try {
    await writer.write(new TextEncoder().encode(cmdStr + '\n'));
  } finally {
    writer.releaseLock();
  }
}

async function scanEspWifi() {
  scannedSsids = [];
  renderApChips();
  provLog('🔍 Đang yêu cầu ESP32 quét các mạng Wi-Fi 2.4 GHz (~2-3 giây)...');
  await writeSerialCmd('WIFI_SCAN');
}

async function queryEspStatus() {
  provLog('📡 Đang đọc cấu hình hiện tại từ ESP32...');
  await writeSerialCmd('WIFI_GET');
}

async function sendWifiProvision() {
  const ssid = document.getElementById('provSsid').value.trim();
  const pass = document.getElementById('provPass').value;
  const ip = document.getElementById('provIp').value.trim();
  const port = document.getElementById('provPort').value.trim() || '5005';

  if (!ssid || !ip) {
    provLog('✗ Vui lòng điền đầy đủ SSID và IP Máy tính!');
    return;
  }
  provLog(`🚀 Đang gửi cấu hình Wi-Fi "${ssid}" -> ${ip}:${port} xuống NVS ESP32...`);
  await writeSerialCmd(`WIFI_SET|${ssid}|${pass}|${ip}|${port}`);
}

/* Boot studio */
requestAnimationFrame(drawScopeLoop);
initSSE();
