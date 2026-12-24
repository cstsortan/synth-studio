// Anchor: a synth bass.
// A sawtooth, with a square mixed in for a hollower tone, sits on a sine at
// the same pitch that keeps the bottom round. A resonant low-pass filter
// snaps open at the start of every note and closes again, further and
// brighter the harder the note is played. That closing is the "bow" of a
// synth bass.
declare name "Anchor";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 55, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
sub     = hslider("h:[0]tone/[0]sub[style:knob]", 0.5, 0, 1, 0.01);
shape   = hslider("h:[0]tone/[1]shape[style:knob]", 0.25, 0, 1, 0.01);
cutoff  = hslider("h:[1]filter/[0]cutoff[style:knob][unit:Hz][scale:log]", 240, 40, 8000, 1) : si.smoo;
reso    = hslider("h:[1]filter/[1]resonance[style:knob]", 0.3, 0, 0.95, 0.01);
amount  = hslider("h:[1]filter/[2]envelope[style:knob][unit:oct]", 3.2, 0, 6, 0.01);
decay   = hslider("h:[1]filter/[3]decay[style:knob][unit:s][scale:log]", 0.35, 0.03, 4, 0.001);
release = hslider("h:[2]amp/[0]release[style:knob][unit:s][scale:log]", 0.12, 0.02, 3, 0.001);
drive   = hslider("h:[2]amp/[1]drive[style:knob]", 0.2, 0, 1, 0.01);

// shape 0 is all sawtooth, 1 all square
buzz = os.sawtooth(freq) * (1 - shape) + os.square(freq) * shape * 0.8;

// The filter: it follows the keys a little, so high notes are not duller than low ones
snap = en.adsre(0.002, decay, 0.12, release, gate);
open = min(cutoff * pow(freq / 55, 0.4) * pow(2, amount * snap * (0.35 + 0.65 * gain)), ma.SR * 0.42);
filter = fi.resonlp(open, 0.7 + reso * 7, 1) : fi.lowpass(1, open * 2);

// Loudness holds while the key is down, with a slow fall, and stops short
loud = en.adsre(0.003, 4, 0.6, release, gate);
push = 1 + 4 * drive;

// The sawtooth's own fundamental points downwards where the sine's points up,
// so the sine is taken away from it: that way the two add
voice = (buzz : filter) * 0.7 - os.osc(freq) * sub * 0.75 : *(loud)
      : *(push) : ma.tanh : /(ma.tanh(push)) : *(0.33 * gain);

process = voice <: _, _;

// A touch of room on what is above the bass register only, so the bottom stays in one piece
room = hslider("h:[3]room/[0]reverb[style:knob]", 0.06, 0, 1, 0.01);
size = hslider("h:[3]room/[1]size[style:knob][unit:s][scale:log]", 0.7, 0.2, 6, 0.01);

effect = _, _ <: _, _, (par(i, 2, fi.highpass(1, 300)) : re.zita_rev1_stereo(6, 300, 5000, size, size, 48000) : par(i, 2, *(room))) :> _, _;
