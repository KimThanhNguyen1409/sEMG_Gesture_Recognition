#!/usr/bin/env python3
"""
Hardware-to-Firmware Co-Simulation for EMG_Armband_3CH (KiCad Schematic -> ESP32-S -> Web AI).

Models the exact continuous-time analog AFE from hardware/EMG_Armband_3CH.kicad_sch:
  - Stage 0: Input Protection (R21=R22=150k, R23=R24=10M) + MCP6004 Unity Buffers (U4A/B)
  - Stage 1: CCIA Differential Amp (U4C): C21=C22=100nF, C23=C24=2.2nF, R25=R26=22M
             -> G1 = 45.4545x, fc_low = 3.29 Hz
  - Stage 2: Active HPF + Gain (U4D): C25=100nF, R27=82k (fc = 19.41 Hz), R28=10k, R29=15k
             -> G2 = 2.5x  (Total Midband Gain = 113.636x = 41.11 dB)
  - Stage 3: 2nd-Order Sallen-Key LPF (U7A): R30=R50=22k, C26=22nF, C27=10nF
             -> f0 = 487.55 Hz, Q = 0.7416
  - Supply:  VDD = 3.3V, VREF = 1.65V, MCP6004 Rail Clamping [0.025V, 3.275V]
  - Noise:   Electrode DC offset (+80 mV) + 50 Hz common-mode interference (CMRR = 86 dB)
             + AFE input-referred thermal noise (2.0 uV RMS)

Outputs:
  1. Hardware_Sim/output/bode_plot.png              (AC Frequency & Phase Response)
  2. Hardware_Sim/output/transient_hardware_sim.png (Input uV + Noise -> AFE 0..3.3V Out)
  3. Firmware/main/semg_mock_data.h                 (12-bit ADC codes from simulated hardware!)
"""

import glob
import os
import sys
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from scipy import signal
from sklearn.model_selection import train_test_split

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DATASET_DIR = os.path.join(ROOT_DIR, "ML_Model", "datasets", "train")
OUT_DIR = os.path.join(ROOT_DIR, "Hardware_Sim", "output")
MOCK_HEADER_PATH = os.path.join(ROOT_DIR, "Firmware", "main", "semg_mock_data.h")

# Exact KiCad Schematic Component Values (hardware/EMG_Armband_3CH.kicad_sch)
C21 = 100e-9      # CCIA input coupling cap
C23 = 2.2e-9      # CCIA feedback cap
R25 = 22e6        # CCIA feedback bias resistor
C25 = 100e-9      # Stage 2 HPF cap
R27 = 82e3        # Stage 2 HPF resistor
R28 = 10e3        # Stage 2 gain R1
R29 = 15e3        # Stage 2 gain R2
R30 = 22e3        # Sallen-Key R1
R50 = 22e3        # Sallen-Key R2
C26 = 22e-9       # Sallen-Key feedback cap
C27 = 10e-9       # Sallen-Key shunt cap

VDD = 3.3
VREF = 1.65
RAIL_MIN = 0.025
RAIL_MAX = 3.275
AFE_GAIN_NOMINAL = (C21 / C23) * (1.0 + R29 / R28)  # 113.636x
FS_SIM = 1000.0


def build_analog_afe_transfer_function():
    """Build exact continuous-time s-domain transfer function H(s) = H1(s) * H2(s) * H3(s)."""
    # Stage 1 (CCIA): H1(s) = (s * C21 * R25) / (1 + s * C23 * R25)
    num1 = [C21 * R25, 0.0]
    den1 = [C23 * R25, 1.0]

    # Stage 2 (HPF + Non-inverting Gain G2 = 2.5): H2(s) = G2 * (s * C25 * R27) / (1 + s * C25 * R27)
    g2 = 1.0 + (R29 / R28)
    num2 = [g2 * C25 * R27, 0.0]
    den2 = [C25 * R27, 1.0]

    # Stage 3 (Unity-Gain Sallen-Key LPF): H3(s) = 1 / (R30*R50*C26*C27*s^2 + (R30+R50)*C27*s + 1)
    num3 = [1.0]
    den3 = [R30 * R50 * C26 * C27, (R30 + R50) * C27, 1.0]

    num_tot = np.polymul(np.polymul(num1, num2), num3)
    den_tot = np.polymul(np.polymul(den1, den2), den3)
    return num_tot, den_tot


def simulate_afe_channel(emg_input_volts: np.ndarray, fs: float = FS_SIM,
                         add_50hz_cm_v: float = 0.050, cmrr_db: float = 86.0,
                         dc_offset_v: float = 0.080, thermal_noise_uv: float = 2.0,
                         rng: np.random.Generator = None) -> tuple:
    """
    Simulate 1 full analog AFE channel from raw electrode voltage (Volts) to ESP32 ADC pin voltage (0..3.3V).
    Returns: (v_in_corrupted_v, v_adc_pin_v)
    """
    if rng is None:
        rng = np.random.default_rng(42)
    n = len(emg_input_volts)
    t = np.arange(n) / fs

    # 1. Realistic electrode input: differential sEMG + electrode DC drift + 50 Hz common-mode leakage + thermal noise
    cmrr_lin = 10.0 ** (cmrr_db / 20.0)
    v_cm_50hz = add_50hz_cm_v * np.sin(2.0 * np.pi * 50.0 * t)
    v_cm_leak = v_cm_50hz / cmrr_lin
    v_thermal = rng.normal(0.0, thermal_noise_uv * 1e-6, size=n)

    # Raw corrupted electrode signal (for visualization) vs differential signal seen by CCIA after CMRR
    v_in_corrupted = emg_input_volts + dc_offset_v + v_cm_50hz + v_thermal
    v_in_diff = emg_input_volts + dc_offset_v + v_cm_leak + v_thermal

    # 2. Exact continuous-time AFE response via bilinear transform (fs = 1000 Hz)
    num_s, den_s = build_analog_afe_transfer_function()
    b_z, a_z = signal.bilinear(num_s, den_s, fs=fs)

    # Run through analog filter (use steady-state DC=0 initial condition since CCIA+HPF blocks DC)
    v_ac_out = signal.lfilter(b_z, a_z, v_in_diff)

    # 3. Shift to VREF = 1.65V and clamp to MCP6004 3.3V output rails
    v_adc_pin = np.clip(VREF + v_ac_out, RAIL_MIN, RAIL_MAX)
    return v_in_corrupted, v_adc_pin


def plot_bode(num_s, den_s, out_path: str):
    freqs = np.logspace(np.log10(0.5), np.log10(5000.0), 1000)
    w = 2.0 * np.pi * freqs
    _, h = signal.freqs(num_s, den_s, worN=w)
    mag_db = 20.0 * np.log10(np.maximum(np.abs(h), 1e-12))
    phase_deg = np.unwrap(np.angle(h)) * (180.0 / np.pi)

    peak_db = float(np.max(mag_db))
    peak_idx = int(np.argmax(mag_db))
    # Find -3 dB cutoff frequencies
    low_mask = (freqs < freqs[peak_idx]) & (mag_db >= peak_db - 3.0)
    high_mask = (freqs > freqs[peak_idx]) & (mag_db >= peak_db - 3.0)
    f_low = float(freqs[low_mask][0]) if np.any(low_mask) else 20.0
    f_high = float(freqs[high_mask][-1]) if np.any(high_mask) else 490.0

    fig, (ax1, ax2) = plt.subplots(2, 1, sharex=True, figsize=(10, 6.5), dpi=130)
    fig.suptitle(
        f"EMG_Armband_3CH Hardware AFE Bode Plot (MCP6004)\n"
        f"Midband Gain = {peak_db:.2f} dB ({10**(peak_db/20):.1f}x) | -3 dB Passband = {f_low:.1f} Hz – {f_high:.1f} Hz",
        fontsize=11, fontweight="bold"
    )

    ax1.semilogx(freqs, mag_db, color="#2563eb", lw=2.0, label="Magnitude |H(jω)|")
    ax1.axhline(peak_db - 3.0, color="#ef4444", ls="--", lw=1.0, label=f"-3 dB ({peak_db - 3.0:.1f} dB)")
    ax1.axvline(f_low, color="#10b981", ls=":", lw=1.2, label=f"f_L = {f_low:.1f} Hz")
    ax1.axvline(f_high, color="#7c3aed", ls=":", lw=1.2, label=f"f_H = {f_high:.1f} Hz")
    ax1.set_ylabel("Magnitude (dB)")
    ax1.set_ylim(peak_db - 45, peak_db + 5)
    ax1.grid(True, which="both", alpha=0.3)
    ax1.legend(loc="lower center", ncol=2, fontsize=8.5)

    ax2.semilogx(freqs, phase_deg, color="#0d9488", lw=1.8)
    ax2.set_ylabel("Phase (degrees)")
    ax2.set_xlabel("Frequency (Hz)")
    ax2.grid(True, which="both", alpha=0.3)

    plt.tight_layout()
    plt.savefig(out_path)
    plt.close(fig)
    print(f"[HW-SIM] Saved Bode Plot -> {out_path} (Gain={peak_db:.2f} dB, BW={f_low:.1f}..{f_high:.1f} Hz)")


def load_unseen_test_trials():
    """Exact same 45-trial unseen Test split (random_state=42) as gen_test_samples.py."""
    gesture_map = [
        ("1st_Gesture_Resting", 0, "RESTING"),
        ("2nd_Gesture_Fist", 1, "FIST"),
        ("4th_Gesture_Open_Hand", 2, "OPEN_HAND"),
        ("7th_Gesture_Pointing", 3, "POINTING"),
    ]
    trials = []
    for folder, cls_idx, label in gesture_map:
        for fpath in sorted(glob.glob(os.path.join(DATASET_DIR, folder, "*.csv"))):
            trials.append({"file": fpath, "name": os.path.basename(fpath), "class": cls_idx, "label": label})

    _, temp_trials = train_test_split(trials, test_size=0.3, random_state=42, stratify=[t["class"] for t in trials])
    _, test_trials = train_test_split(temp_trials, test_size=0.5, random_state=42, stratify=[t["class"] for t in temp_trials])

    selected = []
    for _, cls_idx, label in gesture_map:
        cls_items = [t for t in test_trials if t["class"] == cls_idx]
        # Prefer Person-1 unseen test trial when available for consistent subject physiology
        item = next((t for t in cls_items if t["name"].startswith("P1_")), cls_items[0])
        data = np.loadtxt(item["file"], delimiter=",", skiprows=1)
        # Dataset units -> physical RTI Volts (1 unit = 1/113.6 V)
        emg_rti_v = data[:, 1:4] * (1.0 / 113.6)
        selected.append({"label": label, "name": item["name"], "rti_v": emg_rti_v})
    return selected


def plot_transient_4_gestures(sim_results: list, out_path: str):
    fig, axes = plt.subplots(4, 2, figsize=(13, 8.5), dpi=130, sharex=True)
    fig.suptitle(
        "Hardware Co-Simulation: Corrupted Electrode Input (DC + 50Hz)  -->  EMG_Armband_3CH Output (0..3.3V at ESP32 ADC)",
        fontsize=11, fontweight="bold"
    )
    colors = ["#2563eb", "#0d9488", "#7c3aed"]
    t = np.arange(1000) / 1000.0

    for row_idx, item in enumerate(sim_results):
        ax_in = axes[row_idx, 0]
        ax_out = axes[row_idx, 1]

        # Left: corrupted electrode input CH1 (mV) showing 80mV DC + 50mV 50Hz mains drowning the uV EMG
        ax_in.plot(t, item["in_corrupted"][:, 0] * 1e3, color="#64748b", lw=0.8)
        ax_in.set_ylabel(f"{item['label']}\nIn CH1 (mV)", fontsize=8.5, fontweight="bold")
        ax_in.grid(True, alpha=0.3)
        if row_idx == 0:
            ax_in.set_title("Electrode Input (uV sEMG + 80mV DC + 50mV 50Hz Hum)", fontsize=9.5)

        # Right: clean 3-channel hardware output at ESP32 ADC pins (Volts, centered at VREF=1.65V)
        for ch in range(3):
            ax_out.plot(t, item["adc_v"][:, ch], color=colors[ch], lw=0.85, alpha=0.88, label=f"CH{ch+1}")
        ax_out.axhline(VREF, color="#94a3b8", ls="--", lw=0.8)
        ax_out.set_ylabel("ADC Pin (V)", fontsize=8.5)
        ax_out.set_ylim(0.0, 3.3)
        ax_out.grid(True, alpha=0.3)
        if row_idx == 0:
            ax_out.set_title("Hardware AFE Output at ESP32 ADC Pins (VREF=1.65V, 0..3.3V)", fontsize=9.5)
            ax_out.legend(loc="upper right", ncol=3, fontsize=7.5)

    axes[-1, 0].set_xlabel("Time (s)")
    axes[-1, 1].set_xlabel("Time (s)")
    plt.tight_layout()
    plt.savefig(out_path)
    plt.close(fig)
    print(f"[HW-SIM] Saved Transient Plot -> {out_path}")


def write_firmware_mock_header(sim_results: list, out_path: str):
    lines = [
        "/**",
        " * @file semg_mock_data.h",
        " * @brief Hardware-Simulated 12-bit ADC Waveforms from EMG_Armband_3CH.kicad_sch AFE.",
        " *",
        " * Generated by Hardware_Sim/run_hardware_sim.py:",
        " *   Unseen Test-Split sEMG (+80mV DC + 50mV 50Hz CM) -> Analog AFE (MCP6004 CCIA + HPF 19.4Hz + Sallen-Key 488Hz)",
        " *   -> 0..3.3V VREF=1.65V -> 12-bit ESP32 ADC Codes (0..4095).",
        " */",
        "#pragma once",
        "#include <stdint.h>",
        "",
        "#define SEMG_MOCK_NUM_GESTURES (4)",
        "#define SEMG_MOCK_SEQ_LEN      (1000)",
        "",
        "static const char * const SEMG_MOCK_SOURCE_FILES[SEMG_MOCK_NUM_GESTURES] = {",
    ]
    for item in sim_results:
        lines.append(f'    "HW_SIM:{item["name"]}",')
    lines.append("};")
    lines.append("")
    lines.append("static const int16_t SEMG_MOCK_WAVE[SEMG_MOCK_NUM_GESTURES][SEMG_MOCK_SEQ_LEN][3] = {")

    for item in sim_results:
        lines.append(f'    /* {item["label"]} (Simulated Hardware AFE Output -> 12-bit ADC) */')
        lines.append("    {")
        codes = item["adc_codes"]
        for i in range(1000):
            lines.append(f"        {{{codes[i, 0]:4d}, {codes[i, 1]:4d}, {codes[i, 2]:4d}}},")
        lines.append("    },")

    lines.append("};")
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    print(f"[HW-SIM] Updated Firmware Mock Header -> {out_path}")


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    num_s, den_s = build_analog_afe_transfer_function()
    plot_bode(num_s, den_s, os.path.join(OUT_DIR, "bode_plot.png"))

    trials = load_unseen_test_trials()
    rng = np.random.default_rng(1409)
    sim_results = []

    for item in trials:
        rti_v = item["rti_v"]
        n_total = len(rti_v)
        in_corr = np.zeros_like(rti_v)
        adc_v = np.zeros_like(rti_v)
        for ch in range(3):
            in_corr[:, ch], adc_v[:, ch] = simulate_afe_channel(rti_v[:, ch], fs=FS_SIM, rng=rng)

        # Pick 1000 ms window: steady mid-trial for RESTING, peak-energy active 1s window for active gestures
        if item["label"] == "RESTING" or n_total <= 1200:
            start = 1500 if n_total >= 2600 else max(0, n_total - 1000)
        else:
            # Skip first 300 ms filter settle, find highest-energy 1000 ms contraction window
            best_e = -1.0
            start = 500
            for s in range(300, max(301, n_total - 1000), 100):
                ac = adc_v[s:s + 1000] - VREF
                e = float(np.sum(ac * ac))
                if e > best_e:
                    best_e = e
                    start = s
        seg_in = in_corr[start:start + 1000]
        seg_v = adc_v[start:start + 1000]
        adc_codes = np.clip(np.rint((seg_v / VDD) * 4095.0), 0, 4095).astype(np.int16)

        vpp_mv = (np.max(seg_v, axis=0) - np.min(seg_v, axis=0)) * 1e3
        print(f"  [{item['label']:9s}] {item['name']:24s} -> HW Out Vpp(mV) = [{vpp_mv[0]:6.1f}, {vpp_mv[1]:6.1f}, {vpp_mv[2]:6.1f}]")
        sim_results.append({
            "label": item["label"],
            "name": item["name"],
            "in_corrupted": seg_in,
            "adc_v": seg_v,
            "adc_codes": adc_codes,
        })

    plot_transient_4_gestures(sim_results, os.path.join(OUT_DIR, "transient_hardware_sim.png"))
    write_firmware_mock_header(sim_results, MOCK_HEADER_PATH)
    print("[HW-SIM] Co-Simulation pipeline complete! Ready for Firmware SIMULATE -> ESP32 -> Web -> AI.")


if __name__ == "__main__":
    main()
