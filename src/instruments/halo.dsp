// Halo: an FM bell.
// One sine wave bends the phase of another. When their frequencies are not
// whole-number multiples of each other, the result has the clangorous,
// inharmonic partials of struck metal. The bending fades faster than the
// loudness, so each note starts bright and settles into a pure hum.
declare name "Halo";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
ratio   = hslider("h:[0]bell/[0]ratio[style:knob]", 3.5, 0.5, 12, 0.01);
strike  = hslider("h:[0]bell/[1]strike[style:knob]", 3.2, 0, 12, 0.01);
mellow  = hslider("h:[0]bell/[2]mellowing[style:knob][unit:s][scale:log]", 1.4, 0.05, 10, 0.01);
ring    = hslider("h:[0]bell/[3]ring[style:knob][unit:s][scale:log]", 7, 0.3, 30, 0.01);
shimmer = hslider("h:[0]bell/[4]shimmer[style:knob][unit:Hz]", 0.9, 0, 8, 0.01);

// A sine read from a table. ph is in cycles, so phase modulation is a plain sum.
size = 1 << 16;
sine(ph) = rdtable(size, os.sinwaveform(size), int(ma.frac(ph) * size));
op(f, pm) = sine(os.phasor(1, f) + pm);

loudness = en.adsre(0.003, ring, 0, ring * 0.25, gate);
index = strike * (0.2 + 0.8 * gain) * en.adsre(0.001, mellow, 0.08, mellow, gate);

// Two bells a fraction of a hertz apart, one per ear: their slow beating is the shimmer.
bell(f, r) = op(f, index / (2 * ma.PI) * op(f * r, 0)) + 0.25 * op(f * 2.001, index / (4 * ma.PI) * op(f * r * 1.5, 0));

process = bell(freq - shimmer / 2, ratio), bell(freq + shimmer / 2, ratio * 1.002)
    <: (*(0.85), *(0.15) :> _), (*(0.15), *(0.85) :> _)
    : par(i, 2, *(0.26 * gain * loudness));

// One hall shared by every voice
reverb = hslider("h:[1]hall/[0]reverb[style:knob]", 0.4, 0, 1, 0.01);
size_s = hslider("h:[1]hall/[1]size[style:knob][unit:s][scale:log]", 5, 0.4, 15, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(30, 250, 5000, size_s * 1.3, size_s, 48000) : par(i, 2, *(reverb))) :> _, _;
