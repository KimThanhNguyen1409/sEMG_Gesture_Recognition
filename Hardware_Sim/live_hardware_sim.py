#!/usr/bin/env python3
"""
Real-Time 1000 Hz Live Hardware AFE Simulator (EMG_Armband_3CH.kicad_sch -> UDP :5005 -> Web Studio + AI).

Runs in parallel with Server/semg_server.exe (http://localhost:8080):
  - Simulates the exact continuous-time analog AFE (MCP6004 CCIA G=45.45x -> HPF 19.4Hz G=2.5x -> Sallen-Key LPF 488Hz)
    sample-by-sample at 1000 Hz with persistent analog filter state.
  - Lets you interactively switch gestures, adjust 50 Hz mains interference, CMRR, electrode DC offset,
    thermal noise, or inject electrode open-lead faults in real time!
  - Quantizes AFE output (0..3.3V, VREF=1.65V) to 12-bit ESP32 ADC codes, converts via exact Firmware v3 scaling
    (0.1 uV RTI), and streams #M1 UDP packets (25 samples / 25 ms) directly to semg_server.exe -> Web UI + AI.
"""

import argparse
import os
import socket
import sys
import threading
import time
import tkinter as tk
from tkinter import ttk

import numpy as np
from scipy import signal

# Reuse exact schematic parameters & unseen Person-1 test trials from run_hardware_sim.py
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import run_hardware_sim as hw  # noqa: E402

GESTURE_LABELS = ["RESTING", "FIST", "OPEN_HAND", "POINTING"]
BATCH_SAMPLES = 25  # 25 ms @ 1000 Hz = 40 UDP packets/sec


class LiveAnalogEngine:
    def __init__(self, dest_ip: str = "127.0.0.1", dest_port: int = 5005):
        self.dest_ip = dest_ip
        self.dest_port = dest_port
        self.running = False
        self.lock = threading.Lock()

        # Live interactive parameters
        self.gesture_idx = 0
        self.hum_50hz_mv = 50.0     # Common-mode 50 Hz interference (mV)
        self.cmrr_db = 86.0         # AFE + DRL CMRR (dB)
        self.dc_offset_mv = 80.0    # Electrode half-cell DC offset (mV)
        self.thermal_uv = 2.0       # Input-referred thermal noise (uV RMS)
        self.fault_open_ch1 = False # Open lead fault on CH1 -> rail saturation

        # Telemetry snapshots for GUI
        self.packets_sent = 0
        self.last_vin_ch1_mv = 0.0
        self.last_vadc = [hw.VREF, hw.VREF, hw.VREF]
        self.last_codes = [2048, 2048, 2048]
        self.clipped = False

        # Load unseen Person-1 trials (active 1s windows in RTI Volts)
        trials = hw.load_unseen_test_trials()
        self.waves = []
        for item in trials:
            rti = item["rti_v"]
            n_tot = len(rti)
            if item["label"] == "RESTING" or n_tot <= 1200:
                start = 1500 if n_tot >= 2600 else max(0, n_tot - 1000)
            else:
                best_e, start = -1.0, 500
                for s in range(300, max(301, n_tot - 1000), 100):
                    seg = rti[s:s + 1000]
                    e = float(np.sum(seg * seg))
                    if e > best_e:
                        best_e, start = e, s
            self.waves.append(rti[start:start + 1000].copy())

        # Exact bilinear discrete model of EMG_Armband_3CH analog AFE @ 1000 Hz
        num_s, den_s = hw.build_analog_afe_transfer_function()
        self.b_z, self.a_z = signal.bilinear(num_s, den_s, fs=hw.FS_SIM)
        # Pre-charge coupling/HPF capacitors to steady-state initial DC offset (80 mV)
        zi0 = np.zeros(max(len(self.b_z), len(self.a_z)) - 1, dtype=np.float64)
        _, zi_settled = signal.lfilter(self.b_z, self.a_z, np.full(800, self.dc_offset_mv * 1e-3), zi=zi0)
        self.zi = [zi_settled.copy() for _ in range(3)]

        # Smooth cross-fade state on gesture change
        self.phase_idx = 0
        self.sample_clock = 0
        self.prev_sample = np.zeros(3, dtype=np.float64)
        self.fade_from = np.zeros(3, dtype=np.float64)
        self.fade_step = 64
        self.rng = np.random.default_rng(1409)

    def set_gesture(self, idx: int):
        with self.lock:
            if idx != self.gesture_idx:
                self.gesture_idx = idx
                self.fade_from = self.prev_sample.copy()
                self.fade_step = 0
                self.phase_idx = 0

    def _run_loop(self):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        period = 2 * (1000 - 1)
        next_tick = time.perf_counter()

        try:
            while self.running:
                with self.lock:
                    g_idx = self.gesture_idx
                    hum_v = self.hum_50hz_mv * 1e-3
                    cmrr_lin = 10.0 ** (self.cmrr_db / 20.0)
                    dc_v = self.dc_offset_mv * 1e-3
                    therm_v = self.thermal_uv * 1e-6
                    open_ch1 = self.fault_open_ch1
                    dest = (self.dest_ip, self.dest_port)

                wave = self.waves[g_idx]
                t_vec = (self.sample_clock + np.arange(BATCH_SAMPLES)) / hw.FS_SIM
                self.sample_clock += BATCH_SAMPLES

                # 1. Generate 25 samples of raw differential electrode signal (Ping-Pong + 64ms cross-fade)
                emg_batch = np.zeros((BATCH_SAMPLES, 3), dtype=np.float64)
                for i in range(BATCH_SAMPLES):
                    pos = self.phase_idx if self.phase_idx < 1000 else (period - self.phase_idx)
                    self.phase_idx = (self.phase_idx + 1) % period
                    s = wave[pos]
                    if self.fade_step < 64:
                        alpha = self.fade_step / 64.0
                        s = (1.0 - alpha) * self.fade_from + alpha * s
                        self.fade_step += 1
                    self.prev_sample = s
                    emg_batch[i] = s

                # 2. Inject realistic physical electrode environment (DC offset + 50Hz CM + thermal noise)
                v_cm_50hz = hum_v * np.sin(2.0 * np.pi * 50.0 * t_vec)
                v_cm_leak = v_cm_50hz / cmrr_lin
                v_noise = self.rng.normal(0.0, therm_v, size=(BATCH_SAMPLES, 3))

                v_in_corrupted_ch1 = emg_batch[:, 0] + dc_v + v_cm_50hz + v_noise[:, 0]
                v_adc_batch = np.zeros((BATCH_SAMPLES, 3), dtype=np.float64)

                # 3. Pass each channel continuously through MCP6004 AFE transfer function H(s)
                for ch in range(3):
                    x_diff = emg_batch[:, ch] + dc_v + v_cm_leak + v_noise[:, ch]
                    if ch == 0 and open_ch1:
                        # Loose electrode picks up huge mains hum -> rails saturate!
                        x_diff = x_diff + 0.05 * np.sin(2.0 * np.pi * 50.0 * t_vec)
                    y_ac, self.zi[ch] = signal.lfilter(self.b_z, self.a_z, x_diff, zi=self.zi[ch])
                    v_adc_batch[:, ch] = np.clip(hw.VREF + y_ac, hw.RAIL_MIN, hw.RAIL_MAX)

                # 4. Quantize to 12-bit ESP32 ADC codes & convert to Firmware v3 0.1 uV RTI
                codes = np.clip(np.rint((v_adc_batch / hw.VDD) * 4095.0), 0, 4095).astype(np.int32)
                mv_x100 = (codes.astype(np.float64) * 330000.0) / 4095.0
                rti_tenth_uv = np.rint(((mv_x100 - 165000.0) * 1000.0) / 1136.0).astype(np.int32)

                lines = ["#M1"]
                for i in range(BATCH_SAMPLES):
                    lines.append(f"{rti_tenth_uv[i, 0]},{rti_tenth_uv[i, 1]},{rti_tenth_uv[i, 2]}")
                payload = ("\n".join(lines) + "\n").encode("utf-8")

                try:
                    sock.sendto(payload, dest)
                except OSError:
                    pass

                with self.lock:
                    self.packets_sent += 1
                    self.last_vin_ch1_mv = float(np.max(np.abs(v_in_corrupted_ch1))) * 1e3
                    self.last_vadc = [float(v_adc_batch[-1, c]) for c in range(3)]
                    self.last_codes = [int(codes[-1, c]) for c in range(3)]
                    self.clipped = bool(np.any(v_adc_batch <= hw.RAIL_MIN + 0.005) or np.any(v_adc_batch >= hw.RAIL_MAX - 0.005))

                # Pace cleanly at 25 ms per batch (1000 Hz real-time)
                next_tick += BATCH_SAMPLES / hw.FS_SIM
                sleep_s = next_tick - time.perf_counter()
                if sleep_s > 0:
                    time.sleep(sleep_s)
                else:
                    next_tick = time.perf_counter()
        finally:
            sock.close()

    def start(self):
        if self.running:
            return
        self.running = True
        self.thread = threading.Thread(target=self._run_loop, daemon=True)
        self.thread.start()

    def stop(self):
        self.running = False


class LiveHardwareGUI(tk.Tk):
    def __init__(self, engine: LiveAnalogEngine):
        super().__init__()
        self.engine = engine
        self.title("Live Hardware AFE Simulator — EMG_Armband_3CH (1000 Hz Real-Time)")
        self.geometry("560x500")
        self.resizable(False, False)

        self.hum_var = tk.DoubleVar(value=50.0)
        self.cmrr_var = tk.DoubleVar(value=86.0)
        self.dc_var = tk.DoubleVar(value=80.0)
        self.noise_var = tk.DoubleVar(value=2.0)
        self.open_ch1_var = tk.BooleanVar(value=False)

        self._build_ui()
        self.engine.start()
        self._update_telemetry()
        self.protocol("WM_DELETE_WINDOW", self._on_close)

    def _build_ui(self):
        pad = {"padx": 10, "pady": 5}

        # Header
        hdr = ttk.Frame(self)
        hdr.pack(fill="x", padx=12, pady=(10, 4))
        ttk.Label(hdr, text="EMG_Armband_3CH — Live Analog Circuit Simulator", font=("Segoe UI", 12, "bold")).pack(anchor="w")
        ttk.Label(hdr, text=f"MCP6004 (CCIA 45.5x -> HPF 19.4Hz 2.5x -> Sallen-Key 488Hz) -> UDP {self.engine.dest_ip}:{self.engine.dest_port}",
                  foreground="#475569", font=("Segoe UI", 9)).pack(anchor="w")

        # 1. Gesture Selector
        frm_g = ttk.LabelFrame(self, text="1. Chon Cu Chi Dau Vao (Co Bap Tay -> Dien Cuc)")
        frm_g.pack(fill="x", padx=12, pady=6)
        self.gesture_btns = []
        row_g = ttk.Frame(frm_g)
        row_g.pack(fill="x", padx=8, pady=8)
        for idx, name in enumerate(GESTURE_LABELS):
            btn = tk.Button(row_g, text=name, font=("Segoe UI", 9, "bold"), relief="groove",
                            command=lambda i=idx: self._select_gesture(i), pady=6)
            btn.pack(side="left", expand=True, fill="x", padx=4)
            self.gesture_btns.append(btn)
        self._highlight_gesture(0)

        # 2. Live Analog Environment & Noise Controls
        frm_env = ttk.LabelFrame(self, text="2. Thong So Moi Truong & Nhieu Phan Cung (Chinh Live 1000 Hz)")
        frm_env.pack(fill="x", padx=12, pady=6)

        self._add_slider(frm_env, 0, "Nhieu luoi 50 Hz (Common-Mode):", self.hum_var, 0, 150, "mV", self._sync_params)
        self._add_slider(frm_env, 1, "CMRR mach vi sai + DRL:", self.cmrr_var, 40, 100, "dB", self._sync_params)
        self._add_slider(frm_env, 2, "Troi DC dien cuc (Half-cell):", self.dc_var, 0, 200, "mV", self._sync_params)
        self._add_slider(frm_env, 3, "Nhieu nhiet Op-Amp (RTI):", self.noise_var, 0, 25, "uV", self._sync_params)

        ttk.Checkbutton(
            frm_env,
            text="Gia lap loi: Tuot / Ho dien cuc CH1 (Open-Lead -> Bao hoa Rail 3.3V!)",
            variable=self.open_ch1_var,
            command=self._sync_params,
        ).grid(row=4, column=0, columnspan=3, sticky="w", padx=10, pady=(4, 8))

        # 3. Live Circuit Node Telemetry
        frm_tel = ttk.LabelFrame(self, text="3. Dien Ap Nut Mach Phan Cung Real-Time (0..3.3V tai chan ADC)")
        frm_tel.pack(fill="both", expand=True, padx=12, pady=(6, 10))

        self.tel_lbl = tk.Label(frm_tel, text="Dang khoi dong...", font=("Consolas", 10),
                                justify="left", anchor="nw", bg="#0f172a", fg="#38bdf8", padx=10, pady=8)
        self.tel_lbl.pack(fill="both", expand=True, padx=8, pady=8)

    def _add_slider(self, parent, row, label, var, lo, hi, unit, cmd):
        ttk.Label(parent, text=label, width=28).grid(row=row, column=0, sticky="w", padx=(10, 4), pady=4)
        val_lbl = ttk.Label(parent, text=f"{var.get():.0f} {unit}", width=9, font=("Consolas", 9, "bold"))
        val_lbl.grid(row=row, column=2, sticky="e", padx=(4, 10))

        def on_slide(_v):
            val_lbl.config(text=f"{var.get():.0f} {unit}")
            cmd()

        ttk.Scale(parent, from_=lo, to=hi, variable=var, command=on_slide).grid(row=row, column=1, sticky="ew", padx=4)
        parent.columnconfigure(1, weight=1)

    def _select_gesture(self, idx: int):
        self.engine.set_gesture(idx)
        self._highlight_gesture(idx)

    def _highlight_gesture(self, active_idx: int):
        for i, btn in enumerate(self.gesture_btns):
            if i == active_idx:
                btn.config(bg="#2563eb", fg="#ffffff")
            else:
                btn.config(bg="#f1f5f9", fg="#0f172a")

    def _sync_params(self):
        with self.engine.lock:
            self.engine.hum_50hz_mv = float(self.hum_var.get())
            self.engine.cmrr_db = float(self.cmrr_var.get())
            self.engine.dc_offset_mv = float(self.dc_var.get())
            self.engine.thermal_uv = float(self.noise_var.get())
            self.engine.fault_open_ch1 = bool(self.open_ch1_var.get())

    def _update_telemetry(self):
        with self.engine.lock:
            pkts = self.engine.packets_sent
            vin = self.engine.last_vin_ch1_mv
            va = list(self.engine.last_vadc)
            cd = list(self.engine.last_codes)
            clip = self.engine.clipped
            g_name = GESTURE_LABELS[self.engine.gesture_idx]

        rail_txt = "WARNING: RAIL CLIPPING (0..3.3V)!" if clip else "OK (Linear Operating Region, VREF=1.65V)"
        txt = (
            f"Cu chi dang phat  : {g_name}  |  UDP Packets: {pkts} (40 pkt/s = 1000 Hz)\n"
            f"Dau vao Dien cuc  : Peak CH1 = {vin:6.1f} mV (gom DC + 50Hz CM)\n"
            f"Sau mach MCP6004  : CH1={va[0]:.3f}V ({cd[0]:4d})  CH2={va[1]:.3f}V ({cd[1]:4d})  CH3={va[2]:.3f}V ({cd[2]:4d})\n"
            f"Trang thai Op-Amp : {rail_txt}"
        )
        self.tel_lbl.config(text=txt, fg="#f87171" if clip else "#38bdf8")
        self.after(120, self._update_telemetry)

    def _on_close(self):
        self.engine.stop()
        self.destroy()


def main():
    parser = argparse.ArgumentParser(description="Live 1000 Hz EMG_Armband_3CH Hardware AFE Simulator")
    parser.add_argument("--ip", default="127.0.0.1", help="Target C Server IP (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=5005, help="Target UDP Port (default: 5005)")
    args = parser.parse_args()

    engine = LiveAnalogEngine(dest_ip=args.ip, dest_port=args.port)
    app = LiveHardwareGUI(engine)
    app.mainloop()


if __name__ == "__main__":
    main()
