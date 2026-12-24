// Aurora: a supersaw pad.
// Seven sawtooth waves, six of them pulled slightly off pitch and spread
// across the stereo field, pass through a low-pass filter that opens as the
// note swells. The detuning is what makes it sound wide instead of thin.
declare name "Aurora";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 220, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
detune  = hslider("h:[0]saws/[0]detune[style:knob]", 0.32, 0, 1, 0.01);
width   = hslider("h:[0]saws/[1]width[style:knob]", 0.75, 0, 1, 0.01);
cutoff  = hslider("h:[1]filter/[0]cutoff[style:knob][unit:Hz][scale:log]", 900, 60, 16000, 1) : si.smoo;
reso    = hslider("h:[1]filter/[1]resonance[style:knob]", 0.3, 0, 0.95, 0.01);
sweep   = hslider("h:[1]filter/[2]sweep[style:knob][unit:oct]", 2.2, 0, 6, 0.01);
attack  = hslider("h:[2]shape/[0]attack[style:knob][unit:s][scale:log]", 0.35, 0.005, 5, 0.001);
release = hslider("h:[2]shape/[1]release[style:knob][unit:s][scale:log]", 1.6, 0.05, 10, 0.001);
drift   = hslider("h:[2]shape/[2]drift[style:knob]", 0.35, 0, 1, 0.01);

// How far each saw sits from the played pitch, and where it sits between the ears
offsets = (-0.110, -0.063, -0.020, 0, 0.020, 0.062, 0.107);
places  = (0.08, 0.92, 0.28, 0.5, 0.72, 0.16, 0.84);
level(i) = select2(i == 3, 0.55 * width, 1 - 0.45 * width);

wander = os.osc(0.11) * drift;                     // a slow tide under everything
saw(i) = os.sawtooth(freq * (1 + ba.take(i + 1, offsets) * detune * 0.35) * (1 + wander * 0.0015)) * level(i);
place(i) = _ <: *(sqrt(1 - p)), *(sqrt(p)) with { p = ba.take(i + 1, places); };

swell = en.asr(attack, 1, release, gate);
open = min(cutoff * pow(freq / 261.6, 0.35) * pow(2, sweep * swell + 0.6 * wander), ma.SR * 0.45);
filter = fi.resonlp(open, 0.7 + reso * 9, 1) : fi.lowpass(1, open * 1.5);

process = par(i, 7, saw(i) : place(i)) :> par(i, 2, filter : *(0.13 * gain * swell));

// Chorus, then one reverb, shared by every voice
chorus = hslider("h:[3]space/[0]chorus[style:knob]", 0.4, 0, 1, 0.01);
reverb = hslider("h:[3]space/[1]reverb[style:knob]", 0.35, 0, 1, 0.01);
size   = hslider("h:[3]space/[2]size[style:knob][unit:s][scale:log]", 6, 0.4, 15, 0.01);

voiceOf(rate, phase) = de.fdelay(4096, ma.SR * (0.011 + 0.004 * os.oscp(rate, phase)));
widen = (_ <: _, (voiceOf(0.27, 0) * chorus) :> _), (_ <: _, (voiceOf(0.31, 1.9) * chorus) :> _);

effect = widen <: _, _, (re.zita_rev1_stereo(25, 200, 4500, size * 1.3, size, 48000) : par(i, 2, *(reverb))) :> _, _;
