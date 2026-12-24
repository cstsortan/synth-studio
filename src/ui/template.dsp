// A place to start: two saws a few cents apart through a low-pass filter
// that opens with each note. Change anything; the sound follows as you type.
declare name "My sound";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
cutoff  = hslider("h:[0]tone/[0]cutoff[style:knob][unit:Hz][scale:log]", 1800, 100, 12000, 1);
detune  = hslider("h:[0]tone/[1]detune[style:knob][unit:cent]", 9, 0, 40, 0.1);
attack  = hslider("h:[1]shape/[0]attack[style:knob][unit:s][scale:log]", 0.01, 0.002, 2, 0.001);
release = hslider("h:[1]shape/[1]release[style:knob][unit:s][scale:log]", 0.4, 0.02, 6, 0.001);

cents(c) = pow(2, c / 1200);
env = en.adsre(attack, 0.3, 0.6, release, gate);
// A harder note opens the filter further
saw(f) = os.sawtooth(f) : fi.resonlp(cutoff * (0.4 + gain) * (0.3 + 0.7 * env), 1.2, 1);

process = saw(freq * cents(-detune / 2)), saw(freq * cents(detune / 2)) : par(i, 2, *(env * gain * 0.22));

// One reverb shared by every voice
reverb = hslider("h:[2]room/[0]reverb[style:knob]", 0.25, 0, 1, 0.01);
size   = hslider("h:[2]room/[1]size[style:knob][unit:s][scale:log]", 2.2, 0.4, 10, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(15, 200, 6000, size * 1.2, size, 48000) : par(i, 2, *(reverb))) :> _, _;
