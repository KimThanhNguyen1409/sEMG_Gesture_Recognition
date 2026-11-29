#ifndef SEMG_DSP_H
#define SEMG_DSP_H

/**
 * @file semg_dsp.h
 * @brief Exact double-precision causal IIR filter bank matching SciPy:
 *   1) iirnotch(w0=50.0, Q=30.0, fs=1000.0)
 *   2) butter(4, [20.0, 450.0], btype='band', fs=1000.0, output='sos')
 *
 * Implemented as 5 cascaded Direct-Form II Transposed biquad sections per channel.
 */

#include "semg_features.h"

#define SEMG_DSP_NUM_SECTIONS 5

typedef struct {
    double b0, b1, b2;
    double a1, a2;
} semg_biquad_coeff_t;

typedef struct {
    double z1[SEMG_NUM_CHANNELS][SEMG_DSP_NUM_SECTIONS];
    double z2[SEMG_NUM_CHANNELS][SEMG_DSP_NUM_SECTIONS];
} semg_dsp_bank_t;

static const semg_biquad_coeff_t SEMG_SOS_COEFFS[SEMG_DSP_NUM_SECTIONS] = {
    /* Section 0: 50 Hz IIR Notch (Q = 30, fs = 1000 Hz) */
    { 0.9947912376593769, -1.8922053778585424, 0.9947912376593769, -1.8922053778585424, 0.9895824753187539 },
    /* Sections 1..4: 4th-order Butterworth Bandpass 20-450 Hz (fs = 1000 Hz) */
    { 0.5597939753636623,  1.1195879507273245, 0.5597939753636623,  1.4727072982383067, 0.5512194161882683 },
    { 1.0,                -2.0,                1.0,                -1.775225707139887,  0.7898310129469704 },
    { 1.0,                 2.0,                1.0,                 1.703066904412495,  0.7912205716038404 },
    { 1.0,                -2.0,                1.0,                -1.894566110555583,  0.9097098295426526 }
};

static inline void semg_dsp_init(semg_dsp_bank_t* bank) {
    for (int ch = 0; ch < SEMG_NUM_CHANNELS; ch++) {
        for (int s = 0; s < SEMG_DSP_NUM_SECTIONS; s++) {
            bank->z1[ch][s] = 0.0;
            bank->z2[ch][s] = 0.0;
        }
    }
}

static inline void semg_dsp_step(semg_dsp_bank_t* bank, const double in_3ch[SEMG_NUM_CHANNELS], float out_3ch[SEMG_NUM_CHANNELS]) {
    for (int ch = 0; ch < SEMG_NUM_CHANNELS; ch++) {
        double x = in_3ch[ch];
        for (int s = 0; s < SEMG_DSP_NUM_SECTIONS; s++) {
            const semg_biquad_coeff_t* c = &SEMG_SOS_COEFFS[s];
            double y = c->b0 * x + bank->z1[ch][s];
            bank->z1[ch][s] = c->b1 * x - c->a1 * y + bank->z2[ch][s];
            bank->z2[ch][s] = c->b2 * x - c->a2 * y;
            x = y;
        }
        out_3ch[ch] = (float)x;
    }
}

#endif /* SEMG_DSP_H */
