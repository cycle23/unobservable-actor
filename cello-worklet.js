/*
 * Physical-modeling bowed-string cello ported from symphony-engine/src/physical_backend.cpp.
 * Universal module:
 *   - AudioWorkletProcessor ('ua-cello-processor') inside AudioWorkletGlobalScope
 *   - window.UACelloSynth when loaded via <script>
 *   - module.exports = { CelloString, CelloSynth } under Node.js
 */
(function (root, factory) {
  var api = factory();
  if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
    class UACelloProcessor extends AudioWorkletProcessor {
      constructor() {
        super();
        this.synth = new api.CelloSynth(sampleRate);
        this.port.onmessage = (ev) => {
          var msg = ev.data;
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'control') {
            this.synth.setControl(msg);
          } else if (msg.type === 'pluck') {
            this.synth.pluck(msg.stringIdx, msg.vel, msg.midi, msg.detuneCents);
          } else if (msg.type === 'pluckCurrent') {
            this.synth.pluckCurrent(msg.vel);
          } else if (msg.type === 'stageHit') {
            this.synth.triggerStageHit(msg.stage);
          } else if (msg.type === 'reset') {
            this.synth.reset();
          }
        };
      }

      process(inputs, outputs) {
        var out = outputs[0];
        if (!out || !out[0]) return true;
        var ch0 = out[0];
        var ch1 = out[1] || null;
        for (var i = 0; i < ch0.length; i++) {
          var s = this.synth.renderSample();
          ch0[i] = s;
          if (ch1) ch1[i] = s;
        }
        return true;
      }
    }
    registerProcessor('ua-cello-processor', UACelloProcessor);
  }
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else if (root) {
    root.UACelloSynth = api.CelloSynth;
    root.UACelloString = api.CelloString;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var TWO_PI = Math.PI * 2;
  // 4-corner string quartet converging on a just-intonation D-major chord at the hidden spot:
  //   0 Bottom-Left:  Contrabass (D2, 73.42 Hz)
  //   1 Bottom-Right: Cello      (A2, 110.00 Hz, +2.0c pure fifth)
  //   2 Top-Left:     Viola      (F#3, 185.00 Hz, -13.7c pure major third)
  //   3 Top-Right:    Violin     (D4, 293.66 Hz)
  var OPEN_MIDI = [38, 45, 54, 62];
  var FAMILY_PROFILES = [
    {
      name: 'contrabass', midi: 38,
      bridgeLossPole: 0.200, nutPoleOpen: 0.050, nutPoleStopped: 0.145, dispersionCoeff: -0.042,
      t60IdleSec: 0.82, t60PizzSec: 2.30, vibRateHz: 4.40, vibMaxCents: 6.0,
      nearLpHz: 950.0, quartetWeight: 0.95, justCents: 0.0
    },
    {
      name: 'cello', midi: 45,
      bridgeLossPole: 0.130, nutPoleOpen: 0.040, nutPoleStopped: 0.105, dispersionCoeff: -0.035,
      t60IdleSec: 0.72, t60PizzSec: 1.95, vibRateHz: 5.15, vibMaxCents: 9.5,
      nearLpHz: 1300.0, quartetWeight: 1.00, justCents: 2.0
    },
    {
      name: 'viola', midi: 54,
      bridgeLossPole: 0.078, nutPoleOpen: 0.032, nutPoleStopped: 0.072, dispersionCoeff: -0.030,
      t60IdleSec: 0.60, t60PizzSec: 1.50, vibRateHz: 5.45, vibMaxCents: 10.0,
      nearLpHz: 1650.0, quartetWeight: 0.88, justCents: -13.7
    },
    {
      name: 'violin', midi: 62,
      bridgeLossPole: 0.060, nutPoleOpen: 0.028, nutPoleStopped: 0.062, dispersionCoeff: -0.024,
      t60IdleSec: 0.50, t60PizzSec: 1.30, vibRateHz: 5.75, vibMaxCents: 11.0,
      nearLpHz: 1950.0, quartetWeight: 0.72, justCents: 0.0
    }
  ];

  function midiToHz(midi) {
    return 440.0 * Math.pow(2.0, (midi - 69.0) / 12.0);
  }

  function clamp(x, lo, hi) {
    return x < lo ? lo : (x > hi ? hi : x);
  }

  function fastTanh(x) {
    if (x > 3.5) return 1.0;
    if (x < -3.5) return -1.0;
    var x2 = x * x;
    return x * (27.0 + x2) / (27.0 + 9.0 * x2);
  }

  // Exact Cello constants from stringFamilyPhysicsFor(InstrumentFamily::Cello)
  var CELLO_PHYS = {
    bridgeLossPole: 0.130,
    nutPoleOpen: 0.040,
    nutPoleStopped: 0.105,
    dispersionCoeff: -0.035,
    bowHairLpHz: 18000.0,
    outLpHz: 3200.0,
    muStatic: 0.82,
    muDynamic: 0.26,
    v0: 0.140,
    bodyCoupling: 0.0014,
    gDcHeld: 0.994,
    t60IdleSec: 0.72,
    t60PizzSec: 1.95,
    rosinModDepth: 0.011,
    airNoiseGain: 0.0028,
    vibMaxCents: 9.5
  };

  function CelloString(sampleRate, stringIdx, openMidi, seed, profile) {
    this.sampleRate = sampleRate || 48000;
    this.stringIdx = stringIdx || 0;
    this.openMidi = openMidi;
    this.phys = profile || CELLO_PHYS;
    this.rngState = (seed || (10007 + stringIdx * 313)) >>> 0;

    var maxBuf = Math.ceil(this.sampleRate / 20.0) + 32;
    this.bufLen = maxBuf;
    this.bufB = new Float32Array(maxBuf);
    this.bufN = new Float32Array(maxBuf);

    var omegaHair = TWO_PI * CELLO_PHYS.bowHairLpHz / this.sampleRate;
    this.hairLpCoeff = clamp(omegaHair / (omegaHair + 1.0), 0.05, 0.95);
    var omegaOut = TWO_PI * (this.phys.nearLpHz || CELLO_PHYS.outLpHz) / this.sampleRate;
    this.outLpCoeff = clamp(omegaOut / (omegaOut + 1.0), 0.05, 0.95);
    var wAirLp = TWO_PI * 5200.0 / this.sampleRate;
    this.airLpCoeff = clamp(wAirLp / (wAirLp + 1.0), 0.05, 0.95);
    var wAirHp = TWO_PI * 1300.0 / this.sampleRate;
    this.airHpCoeff = clamp(wAirHp / (wAirHp + 1.0), 0.02, 0.90);
    this.dcCoeff = Math.exp(-TWO_PI * 16.0 / this.sampleRate);

    this.vibRateHz = (this.phys.vibRateHz || 5.15) + 0.07 * this.nextRand();
    this.vibMaxCents = this.phys.vibMaxCents || CELLO_PHYS.vibMaxCents;
    this.vibPhase = (this.nextRand() * 0.5 + 0.5) * TWO_PI;

    this.reset();
  }

  CelloString.prototype.nextRand = function () {
    // Fast xorshift32 in [-1, 1]
    var x = this.rngState || 2463534242;
    x ^= (x << 13) >>> 0;
    x ^= (x >>> 17) >>> 0;
    x ^= (x << 5) >>> 0;
    this.rngState = x >>> 0;
    return (this.rngState / 2147483648.0) - 1.0;
  };

  CelloString.prototype.reset = function () {
    this.bufB.fill(0);
    this.bufN.fill(0);
    this.wB = 0;
    this.wN = 0;
    this.bridgeLpState = 0.0;
    this.nutLpState = 0.0;
    this.dispX1 = 0.0;
    this.dispY1 = 0.0;
    this.hairLpState = 0.0;
    this.outLpState = 0.0;
    this.dcX1 = 0.0;
    this.dcY1 = 0.0;
    this.rosinLpState = 0.0;
    this.airLpState = 0.0;
    this.airHpState = 0.0;
    this.slowDriftState = 0.0;
    this.vibDriftState = 0.0;
    this.activeVibCents = 0.0;

    this.bowActive = false;
    this.isPizz = false;
    this.isOpenString = true;
    this.currentMidi = this.openMidi;
    this.baseMidi = this.openMidi;
    this.targetDetuneCents = 0.0;
    this.smoothDetuneCents = 0.0;
    this.targetVibDepth = 0.0;
    this.smoothVibDepth = 0.0;

    this.targetBowVel = 0.0;
    this.smoothBowVel = 0.0;
    this.targetBowForce = 0.0;
    this.smoothBowForce = 0.0;
    this.targetBeta = 0.12;
    this.smoothBeta = 0.12;
    this.rosinDepth = CELLO_PHYS.rosinModDepth;
    this.airGain = CELLO_PHYS.airNoiseGain;
    this.forceMult = 3.6;

    this.samplesSinceOn = 0;
    this.energyEnv = 0.0;
    this.ctrlCounter = 0;
    this.dB = 20.0;
    this.dN = 180.0;
    this.aLoss = CELLO_PHYS.bridgeLossPole;
    this.aNut = CELLO_PHYS.nutPoleOpen;
    this.gDc = CELLO_PHYS.gDcHeld;
    this.currentFreqHz = midiToHz(this.openMidi);

    this.updatePitchAndFilters();
  };

  CelloString.prototype.readLagrange = function (buf, writeIdx, delaySamples) {
    var sz = this.bufLen;
    var d = clamp(delaySamples, 2.0, sz - 4);
    var m = Math.floor(d);
    var t = d - m;
    var p = writeIdx - m;

    var i0 = p + 1; if (i0 >= sz) i0 -= sz; else if (i0 < 0) i0 += sz;
    var i1 = p;     if (i1 >= sz) i1 -= sz; else if (i1 < 0) i1 += sz;
    var i2 = p - 1; if (i2 >= sz) i2 -= sz; else if (i2 < 0) i2 += sz;
    var i3 = p - 2; if (i3 >= sz) i3 -= sz; else if (i3 < 0) i3 += sz;

    var y0 = buf[i0];
    var y1 = buf[i1];
    var y2 = buf[i2];
    var y3 = buf[i3];

    var c0 = -t * (t - 1.0) * (t - 2.0) * 0.1666666667;
    var c1 = (t + 1.0) * (t - 1.0) * (t - 2.0) * 0.5;
    var c2 = -(t + 1.0) * t * (t - 2.0) * 0.5;
    var c3 = (t + 1.0) * t * (t - 1.0) * 0.1666666667;
    return c0 * y0 + c1 * y1 + c2 * y2 + c3 * y3;
  };

  CelloString.prototype.computeLoopPhaseDelay = function (freqHz, aLoss, aNut, cDisp) {
    var w = TWO_PI * freqHz / this.sampleRate;
    if (w < 1e-6) return 0.0;
    var sw = Math.sin(w);
    var cw = Math.cos(w);
    var tauLoss = Math.atan2(aLoss * sw, 1.0 - aLoss * cw) / w;
    var tauNut = Math.atan2(aNut * sw, 1.0 - aNut * cw) / w;
    var tauDisp = 1.0 - (2.0 * Math.atan2(cDisp * sw, 1.0 + cDisp * cw)) / w;
    return tauLoss + tauNut + tauDisp;
  };

  CelloString.prototype.updatePitchAndFilters = function () {
    var effMidi = clamp(this.baseMidi + (this.smoothDetuneCents + this.activeVibCents) * 0.01, 28.0, 96.0);
    var freq = midiToHz(effMidi);
    this.currentFreqHz = freq;

    var ph = this.phys;
    if (this.isPizz) {
      this.aLoss = 0.140;
      this.gDc = clamp(Math.pow(10.0, -3.0 / (ph.t60PizzSec * Math.max(25.0, freq))), 0.880, 0.9955);
    } else if (!this.bowActive) {
      this.aLoss = ph.bridgeLossPole * 1.35;
      this.gDc = clamp(Math.pow(10.0, -3.0 / (ph.t60IdleSec * Math.max(25.0, freq))), 0.880, 0.9955);
    } else {
      this.aLoss = ph.bridgeLossPole;
      this.gDc = CELLO_PHYS.gDcHeld;
    }
    this.aNut = this.isOpenString ? ph.nutPoleOpen : ph.nutPoleStopped;

    var totalPeriod = this.sampleRate / Math.max(25.0, freq);
    var tauLoop = this.computeLoopPhaseDelay(freq, this.aLoss, this.aNut, ph.dispersionCoeff);
    var dEff = Math.max(4.5, totalPeriod - tauLoop);
    var beta = clamp(this.smoothBeta, 0.04, 0.24);
    var dB = Math.max(2.0, dEff * beta);
    var dN = dEff - dB;
    if (dN < 2.0) {
      dN = 2.0;
      dB = Math.max(2.0, dEff - dN);
    }
    this.dB = dB;
    this.dN = dN;
  };

  CelloString.prototype.seedBowWave = function (dirSign, baseVel, keepOld, seedWt) {
    var sz = this.bufLen;
    var nB = Math.max(2, Math.min(sz - 4, Math.round(this.dB)));
    var nN = Math.max(2, Math.min(sz - 4, Math.round(this.dN)));
    var T = this.sampleRate / Math.max(25.0, this.currentFreqHz);
    var seedScale = seedWt * 0.55 * dirSign * baseVel;
    var twoPiOverT = TWO_PI / T;
    for (var k = 0; k < nB; k++) {
      var idxB = (this.wB + sz - (k + 1)) % sz;
      this.bufB[idxB] = this.bufB[idxB] * keepOld + seedScale * Math.sin(twoPiOverT * k);
    }
    for (var j = 0; j < nN; j++) {
      var idxN = (this.wN + sz - (j + 1)) % sz;
      this.bufN[idxN] = this.bufN[idxN] * keepOld - seedScale * Math.sin(twoPiOverT * (j + this.dB));
    }
  };

  CelloString.prototype.injectPluck = function (velocity, beta, midi, detuneCents) {
    if (typeof midi === 'number' && midi > 0) {
      this.currentMidi = midi;
      this.baseMidi = midi;
      this.isOpenString = (midi === this.openMidi);
    }
    if (typeof detuneCents === 'number') {
      this.targetDetuneCents = detuneCents;
      this.smoothDetuneCents = detuneCents;
    }
    this.isPizz = true;
    this.bowActive = false;
    this.targetBowVel = 0.0;
    this.smoothBowVel = 0.0;
    this.targetBowForce = 0.0;
    this.smoothBowForce = 0.0;
    this.targetBeta = clamp(beta || 0.22, 0.14, 0.28);
    this.smoothBeta = this.targetBeta;
    var omegaPluckOut = TWO_PI * 1400.0 / this.sampleRate;
    this.outLpCoeff = clamp(omegaPluckOut / (omegaPluckOut + 1.0), 0.05, 0.95);
    this.dcCoeff = Math.exp(-TWO_PI * 16.0 / this.sampleRate);
    this.samplesSinceOn = 0;
    this.updatePitchAndFilters();

    var b = clamp(beta || 0.22, 0.14, 0.28);
    var sz = this.bufLen;
    var nB = Math.max(4, Math.min(sz - 4, Math.round(this.dB)));
    var nN = Math.max(4, Math.min(sz - 4, Math.round(this.dN)));
    var amp = clamp(velocity || 0.5, 0.1, 1.0) * 0.38 * (0.85 + 0.25 * (0.20 / b));

    var widthB = Math.max(3, Math.min(nB, Math.floor(nB * 0.90)));
    var widthN = Math.max(3, Math.min(nN, Math.floor(nN * 0.65)));
    for (var i = 0; i < widthB; i++) {
      var u = i / Math.max(1, widthB - 1);
      var w = 0.5 * (1.0 - Math.cos(TWO_PI * u));
      var idxB = (this.wB + sz - (i + 1)) % sz;
      this.bufB[idxB] = this.bufB[idxB] * 0.25 + amp * w;
    }
    for (var j = 0; j < widthN; j++) {
      var u2 = j / Math.max(1, widthN - 1);
      var w2 = 0.5 * (1.0 - Math.cos(TWO_PI * u2));
      var idxN = (this.wN + sz - (j + 1)) % sz;
      this.bufN[idxN] = this.bufN[idxN] * 0.25 - amp * w2 * 0.85;
    }
    this.energyEnv = Math.max(this.energyEnv, 0.32);
  };

  CelloString.prototype.setBowState = function (active, bowVel, bowForce, beta, midi, detuneCents, vibDepth, rosinDepth, airGain, forceMult, outLpHz, hpHz) {
    var prevMidi = this.currentMidi;
    var pitchChanged = (midi !== prevMidi);
    this.currentMidi = midi;
    this.baseMidi = midi;
    this.isOpenString = (midi === this.openMidi);
    this.targetDetuneCents = detuneCents;
    this.targetVibDepth = vibDepth;
    this.targetBeta = clamp(beta, 0.04, 0.22);
    this.rosinDepth = rosinDepth;
    this.airGain = airGain;
    this.forceMult = forceMult;

    var omegaOut = TWO_PI * outLpHz / this.sampleRate;
    this.outLpCoeff = clamp(omegaOut / (omegaOut + 1.0), 0.05, 0.95);
    this.dcCoeff = Math.exp(-TWO_PI * (hpHz || 16.0) / this.sampleRate);

    if (active && Math.abs(bowVel) > 0.005) {
      var wasInactive = !this.bowActive;
      this.bowActive = true;
      this.isPizz = false;
      this.targetBowVel = bowVel;
      this.targetBowForce = bowForce;
      if (wasInactive || this.energyEnv < 0.008) {
        this.samplesSinceOn = 0;
        var dirSign = bowVel >= 0 ? 1.0 : -1.0;
        this.smoothBowVel = bowVel * 0.70;
        this.smoothBowForce = Math.max(this.smoothBowForce, bowForce * 0.82);
        this.smoothDetuneCents = detuneCents;
        this.smoothBeta = this.targetBeta;
        this.updatePitchAndFilters();
        this.seedBowWave(dirSign, Math.abs(bowVel), 0.35, 0.85);
      } else if (pitchChanged) {
        this.smoothDetuneCents = detuneCents;
        this.updatePitchAndFilters();
      }
    } else {
      this.bowActive = false;
      this.targetBowVel = 0.0;
      this.targetBowForce = 0.0;
      if (!this.isPizz) {
        this.targetVibDepth = 0.0;
      }
    }
  };

  CelloString.prototype.tick = function (sympatheticIn) {
    this.samplesSinceOn++;

    // Smooth continuous bow/pitch/vibrato parameters
    this.smoothBeta += 0.004 * (this.targetBeta - this.smoothBeta);
    this.smoothDetuneCents += 0.008 * (this.targetDetuneCents - this.smoothDetuneCents);
    this.smoothVibDepth += 0.0008 * (this.targetVibDepth - this.smoothVibDepth);

    var bowRate = this.bowActive ? 0.0055 : 0.0020;
    this.smoothBowVel += bowRate * (this.targetBowVel - this.smoothBowVel);
    this.smoothBowForce += bowRate * (this.targetBowForce - this.smoothBowForce);

    // Organic vibrato oscillator (zero far from goal)
    this.vibDriftState += 0.0002 * (this.nextRand() - this.vibDriftState);
    this.vibPhase += TWO_PI * (this.vibRateHz * (1.0 + 0.04 * this.vibDriftState)) / this.sampleRate;
    if (this.vibPhase >= TWO_PI) this.vibPhase -= TWO_PI;
    this.activeVibCents = this.smoothVibDepth > 1e-4
      ? Math.sin(this.vibPhase) * this.vibMaxCents * this.smoothVibDepth
      : 0.0;

    // Control-rate filter/delay update every 16 samples (~3 kHz)
    if ((this.ctrlCounter++ & 15) === 0) {
      this.updatePitchAndFilters();
    }

    var vB_in = this.readLagrange(this.bufB, this.wB, this.dB);
    var vN_in = this.readLagrange(this.bufN, this.wN, this.dN);
    var vH = vB_in + vN_in;

    var dvInj = 0.0;
    var airNoiseOut = 0.0;
    var absVb = Math.abs(this.smoothBowVel);
    if (absVb > 1e-4 && this.smoothBowForce > 1e-4) {
      var rawN = this.nextRand();
      this.rosinLpState += 0.04 * (rawN - this.rosinLpState);
      var rosinMod = 1.0 + this.rosinDepth * this.rosinLpState;

      this.slowDriftState += 0.0012 * (rawN - this.slowDriftState);
      var bowVelEff = this.smoothBowVel * (1.0 + 0.008 * this.slowDriftState);
      var absVbEff = Math.abs(bowVelEff);

      var rawAir = this.nextRand();
      this.airLpState += this.airLpCoeff * (rawAir - this.airLpState);
      this.airHpState += this.airHpCoeff * (this.airLpState - this.airHpState);
      var bpAir = this.airLpState - this.airHpState;
      var tSec = this.samplesSinceOn / this.sampleRate;
      var atkChiff = 1.0 + 1.2 * Math.exp(-tSec / 0.016);
      airNoiseOut = bpAir * this.airGain * Math.min(1.0, absVbEff * 2.4) * (0.45 + 0.75 * this.smoothBowForce) * atkChiff;

      var betaScale = Math.pow(0.11 / clamp(this.smoothBeta, 0.04, 0.22), 0.75);
      var fEff = absVbEff * betaScale * (2.15 + this.forceMult * this.smoothBowForce) * rosinMod;

      var delta = bowVelEff - vH;
      var absD = Math.abs(delta);
      var sgnD = delta >= 0.0 ? 1.0 : -1.0;
      var muS = CELLO_PHYS.muStatic;
      var muD = CELLO_PHYS.muDynamic;
      var v0 = CELLO_PHYS.v0;

      var vString = bowVelEff;
      if (absD <= fEff * muS) {
        vString = vH + 0.985 * delta;
      } else {
        var b = v0 + fEff * muD - absD;
        var c = v0 * (fEff * muS - absD);
        var disc = b * b - 4.0 * c;
        if (disc <= 0.0) {
          vString = vH + 0.985 * delta;
        } else {
          var x = 0.5 * (-b + Math.sqrt(disc));
          vString = bowVelEff - sgnD * (x > 0.0 ? x : 0.0);
        }
      }
      dvInj = vString - vH;
      this.hairLpState += this.hairLpCoeff * (dvInj - this.hairLpState);
      dvInj = this.hairLpState;
    } else {
      this.hairLpState *= 0.92;
    }

    var vB_toBridge = vN_in + dvInj;
    var vN_toNut = vB_in + dvInj;

    // Bridge reflection: -H_loss * H_disp (+ strictly unidirectional sympathetic feed)
    var bridgeLossIn = vB_toBridge + sympatheticIn;
    this.bridgeLpState = this.gDc * (1.0 - this.aLoss) * bridgeLossIn + this.aLoss * this.bridgeLpState;
    var cDisp = this.phys.dispersionCoeff;
    var dispOut = cDisp * this.bridgeLpState + this.dispX1 - cDisp * this.dispY1;
    this.dispX1 = this.bridgeLpState;
    this.dispY1 = dispOut;
    var reflB = fastTanh((-dispOut) * 0.05) * 20.0;

    // Nut reflection: -H_nut
    this.nutLpState = (1.0 - this.aNut) * vN_toNut + this.aNut * this.nutLpState;
    var reflN = fastTanh((-this.nutLpState) * 0.05) * 20.0;

    this.bufB[this.wB] = reflB;
    this.bufN[this.wN] = reflN;
    this.wB = (this.wB + 1) % this.bufLen;
    this.wN = (this.wN + 1) % this.bufLen;

    // Post-loop dynamic warmth LPF + 16 Hz DC blocker
    this.outLpState += this.outLpCoeff * (this.bridgeLpState - this.outLpState);
    var rawOut = this.outLpState;
    var dcOut = (rawOut - this.dcX1 + this.dcCoeff * this.dcY1) + airNoiseOut;
    this.dcX1 = rawOut;
    this.dcY1 = dcOut - airNoiseOut;

    if (!Number.isFinite(dcOut)) {
      this.reset();
      return 0.0;
    }

    var absOut = Math.abs(dcOut);
    this.energyEnv += (absOut > this.energyEnv ? 0.015 : 0.00025) * (absOut - this.energyEnv);

    if (!this.bowActive && !this.isOpenString && this.energyEnv < 0.0004) {
      this.isOpenString = true;
      this.isPizz = false;
      this.currentMidi = this.openMidi;
      this.baseMidi = this.openMidi;
      this.targetDetuneCents = 0.0;
      this.smoothDetuneCents = 0.0;
      this.updatePitchAndFilters();
    }

    return dcOut;
  };

  function CelloSynth(sampleRate) {
    this.sampleRate = sampleRate || 48000;
    this.strings = [];
    for (var i = 0; i < 4; i++) {
      this.strings.push(new CelloString(this.sampleRate, i, FAMILY_PROFILES[i].midi, 10101 + i * 97, FAMILY_PROFILES[i]));
    }
    this.lastOut = [0, 0, 0, 0];
    this.active = true;
    this.targetBeauty = 0.0;
    this.smoothBeauty = 0.0;
    this.targetBowSpeed = 0.0;
    this.smoothBowSpeed = 0.0;
    this.bowDir = 1.0;
    this.targetPtrX = 0.5;
    this.smoothPtrX = 0.5;
    this.targetPtrY = 0.5;
    this.smoothPtrY = 0.5;
    this.targetRelX = 0.0;
    this.smoothRelX = 0.0;
    this.targetRelY = 0.0;
    this.smoothRelY = 0.0;
    this.stage = 0;
    this.ctrlCounter = 0;

    // Frame-rate parameter smoothing coefficients
    this.atkBowCoeff = 1.0 - Math.exp(-1.0 / (0.022 * this.sampleRate));
    this.relBowCoeff = 1.0 - Math.exp(-1.0 / (0.140 * this.sampleRate));
    this.beautyCoeff = 1.0 - Math.exp(-1.0 / (0.055 * this.sampleRate));
  }

  CelloSynth.prototype.reset = function () {
    for (var i = 0; i < 4; i++) {
      this.strings[i].reset();
      this.lastOut[i] = 0;
    }
    this.active = true;
    this.targetBeauty = 0.0;
    this.smoothBeauty = 0.0;
    this.targetBowSpeed = 0.0;
    this.smoothBowSpeed = 0.0;
    this.bowDir = 1.0;
    this.targetPtrX = 0.5;
    this.smoothPtrX = 0.5;
    this.targetPtrY = 0.5;
    this.smoothPtrY = 0.5;
    this.targetRelX = 0.0;
    this.smoothRelX = 0.0;
    this.targetRelY = 0.0;
    this.smoothRelY = 0.0;
    this.stage = 0;
  };

  CelloSynth.prototype.setControl = function (msg) {
    if (typeof msg.active === 'boolean') this.active = msg.active;
    if (typeof msg.beauty === 'number') this.targetBeauty = clamp(msg.beauty, 0.0, 1.0);
    if (typeof msg.bowSpeed === 'number') this.targetBowSpeed = clamp(msg.bowSpeed, 0.0, 0.24);
    if (typeof msg.bowDir === 'number') this.bowDir = msg.bowDir >= 0 ? 1.0 : -1.0;
    if (typeof msg.ptrX === 'number') this.targetPtrX = clamp(msg.ptrX, 0.0, 1.0);
    if (typeof msg.ptrY === 'number') this.targetPtrY = clamp(msg.ptrY, 0.0, 1.0);
    if (typeof msg.relX === 'number') this.targetRelX = clamp(msg.relX, -1.0, 1.0);
    if (typeof msg.relY === 'number') this.targetRelY = clamp(msg.relY, -1.0, 1.0);
    if (typeof msg.stage === 'number') this.stage = msg.stage;
  };

  CelloSynth.prototype.pluck = function (stringIdx, vel, midi, detuneCents) {
    var idx = clamp(Math.floor(stringIdx || 0), 0, 3);
    var m = (typeof midi === 'number' && midi > 0) ? midi : FAMILY_PROFILES[idx].midi;
    this.strings[idx].injectPluck(vel || 0.55, 0.22, m, detuneCents || 0);
  };

  CelloSynth.prototype.pluckCurrent = function (vel) {
    var px = this.targetPtrX;
    var py = this.targetPtrY;
    var ry = this.targetRelY;
    var b = this.targetBeauty;
    var invB = 1.0 - b;
    var rawW = [(1.0 - px) * py, px * py, (1.0 - px) * (1.0 - py), px * (1.0 - py)];
    var bestIdx = 0;
    for (var i = 1; i < 4; i++) {
      if (rawW[i] > rawW[bestIdx]) bestIdx = i;
    }
    var pitchPull = clamp(-ry * 2.2, -1.0, 1.0);
    var conv = Math.pow(b, 1.05);
    var prof = FAMILY_PROFILES[bestIdx];
    var detuneCents = pitchPull * (74.0 * invB + 14.0 * Math.abs(ry)) + prof.justCents * conv;
    this.strings[bestIdx].injectPluck(vel || 0.58, 0.22, prof.midi, detuneCents);
  };

  CelloSynth.prototype.triggerStageHit = function (stage) {
    if (stage === 1) {
      this.strings[0].injectPluck(0.58, 0.22, 38, 0.0);    // Contrabass D2
      this.strings[1].injectPluck(0.68, 0.22, 45, 2.0);    // Cello A2
    } else if (stage === 2) {
      this.strings[0].injectPluck(0.52, 0.22, 38, 0.0);    // Contrabass D2
      this.strings[1].injectPluck(0.64, 0.22, 45, 2.0);    // Cello A2
      this.strings[2].injectPluck(0.62, 0.22, 54, -13.7);  // Viola F#3 (just 5:4)
    } else {
      this.strings[0].injectPluck(0.48, 0.22, 38, 0.0);    // Contrabass D2
      this.strings[1].injectPluck(0.60, 0.22, 45, 2.0);    // Cello A2
      this.strings[2].injectPluck(0.60, 0.22, 54, -13.7);  // Viola F#3
      this.strings[3].injectPluck(0.56, 0.22, 62, 0.0);    // Violin D4
    }
  };

  CelloSynth.prototype.updateStringsFromGesture = function () {
    var b = this.smoothBeauty;
    var invB = 1.0 - b;
    var invB2 = invB * invB;
    var conv = Math.pow(b, 1.05);

    var px = clamp(this.smoothPtrX, 0.0, 1.0);
    var py = clamp(this.smoothPtrY, 0.0, 1.0);
    var rawW = [(1.0 - px) * py, px * py, (1.0 - px) * (1.0 - py), px * (1.0 - py)];
    var maxW = Math.max(rawW[0], rawW[1], rawW[2], rawW[3], 0.01);

    // 2D Target-Relative Tuning Compass + 4-corner String Quartet Convergence:
    //   Corners: BL=Contrabass(D2), BR=Cello(A2), TL=Viola(F#3), TR=Violin(D4)
    //   Center:  all 4 converge on a pure just-intonation D-major quartet chord
    var pitchPull = clamp(-this.smoothRelY * 2.2, -1.0, 1.0);
    var rightAmt = clamp(this.smoothRelX * 2.2, 0.0, 1.0);
    var leftAmt = clamp(-this.smoothRelX * 2.2, 0.0, 1.0);

    var beta = clamp(0.145 - 0.072 * rightAmt * invB + 0.045 * leftAmt * invB, 0.068, 0.195);
    var airGain = 0.0020 + (0.08 + 0.24 * leftAmt) * invB2;
    var cleanCap = 0.18 + 0.06 * invB;
    var speedRatio = clamp(this.smoothBowSpeed / 0.22, 0.0, 1.0);
    var farOver = invB2 * speedRatio;
    var rosinDepth = 0.009 + (0.14 + 0.16 * rightAmt + 0.18 * farOver) * invB2;
    var forceMult = 2.65 + (0.55 * rightAmt + 0.65 * farOver) * invB2;
    var hpHz = 16.0 + (75.0 + 55.0 * rightAmt) * invB2;
    var vibDepth = b > 0.30 ? (b - 0.30) / 0.70 : 0.0;
    var bowForce = 0.26 + 0.24 * speedRatio + 0.07 * b;

    var activeNow = this.active && this.smoothBowSpeed > 0.012;
    var effBowVel = this.bowDir * Math.min(this.smoothBowSpeed, cleanCap);

    for (var s = 0; s < 4; s++) {
      var prof = FAMILY_PROFILES[s];
      var cornerW = Math.pow(rawW[s] / maxW, 2.4);
      var voiceW = cornerW * (1.0 - conv) + prof.quartetWeight * conv;
      var sActive = activeNow && voiceW > 0.14;
      var sVel = effBowVel * clamp(voiceW, 0.15, 1.0);
      var sDetune = pitchPull * (74.0 * invB + 14.0 * Math.abs(this.smoothRelY)) + prof.justCents * conv;
      var outLpHz = clamp(prof.nearLpHz + 950.0 * rightAmt * invB - 420.0 * leftAmt * invB, 520.0, 2900.0);

      if (this.strings[s].isPizz && (!sActive || (this.strings[s].samplesSinceOn < this.sampleRate * 0.45 && this.smoothBowSpeed < 0.14))) continue;
      this.strings[s].setBowState(
        sActive,
        sVel,
        bowForce,
        beta,
        prof.midi,
        sDetune,
        vibDepth,
        rosinDepth,
        airGain,
        forceMult,
        outLpHz,
        hpHz
      );
    }
  };

  CelloSynth.prototype.renderSample = function () {
    this.smoothBeauty += this.beautyCoeff * (this.targetBeauty - this.smoothBeauty);
    var targetSpd = this.active ? this.targetBowSpeed : 0.0;
    var spdCoeff = targetSpd > this.smoothBowSpeed ? this.atkBowCoeff : this.relBowCoeff;
    this.smoothBowSpeed += spdCoeff * (targetSpd - this.smoothBowSpeed);
    this.smoothPtrX += 0.0025 * (this.targetPtrX - this.smoothPtrX);
    this.smoothPtrY += 0.0025 * (this.targetPtrY - this.smoothPtrY);
    this.smoothRelX += 0.0025 * (this.targetRelX - this.smoothRelX);
    this.smoothRelY += 0.0025 * (this.targetRelY - this.smoothRelY);

    if ((this.ctrlCounter++ & 63) === 0) {
      this.updateStringsFromGesture();
    }

    var drivenSum = 0.0;
    for (var d = 0; d < 4; d++) {
      if (this.strings[d].bowActive) {
        drivenSum += this.lastOut[d];
      }
    }
    var bowSum = 0.0;
    var pizzSum = 0.0;
    for (var s = 0; s < 4; s++) {
      var sympIn = this.strings[s].bowActive ? 0.0 : CELLO_PHYS.bodyCoupling * drivenSum;
      var y = this.strings[s].tick(sympIn);
      this.lastOut[s] = y;
      if (this.strings[s].isPizz) pizzSum += y;
      else bowSum += y;
    }

    // Prominent quartet chord bloom at center while keeping single corners hushed and clean
    var bowGain = 0.036 + 0.072 * Math.pow(this.smoothBeauty, 1.05);
    var out = bowSum * bowGain + pizzSum * 0.14;
    return fastTanh(out * 0.85);
  };

  return { CelloString: CelloString, CelloSynth: CelloSynth, OPEN_MIDI: OPEN_MIDI, FAMILY_PROFILES: FAMILY_PROFILES };
});
