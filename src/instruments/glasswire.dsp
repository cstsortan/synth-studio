// Glasswire: a plucked string.
// A burst of noise is dropped into a tuned delay line. Every trip round the
// loop passes a gentle low-pass, so the high partials die first, as they do
// on a real string. Two strings a few cents apart give the stereo shimmer.
declare name "Glasswire";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 220, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
bright  = hslider("h:[0]string/[0]brightness[style:knob]", 0.62, 0, 1, 0.01);
sustain = hslider("h:[0]string/[1]sustain[style:knob][unit:s][scale:log]", 5, 0.3, 20, 0.01);
pick    = hslider("h:[0]string/[2]pick position[style:knob]", 0.17, 0.03, 0.5, 0.01);
detune  = hslider("h:[0]string/[3]detune[style:knob][unit:cent]", 7, 0, 40, 0.1);
wood    = hslider("h:[1]body/[0]resonance[style:knob]", 0.35, 0, 1, 0.01);

cents(c) = pow(2, c / 1200);

string(f) = pluck : loop
with {
    period = ma.SR / f;
    s = 0.5 * (1 - 0.97 * bright);            // loop filter blend: 0 bright, 0.5 dull
    t60 = select2(gate, 0.3, sustain);        // lifting the key damps the string
    loss = pow(0.001, 1 / (f * t60));         // gain per round trip
    damp = _ <: *(1 - s), (mem : *(s)) :> _;  // two-point average, s samples late
    loop = (+ : de.fdelay4(8192, max(2, period - 1 - s))) ~ (damp : *(loss));
    // The pluck: one period of noise, brighter when played harder, with a
    // notch where the pick sits on the string.
    burst = no.noise * en.ar(0.0005, 1 / f, gate) : fi.lowpass(2, 500 + 9000 * gain * (0.3 + bright));
    pluck = burst <: _, de.fdelay(8192, pick * period) : -;
};

body = _ <: _, (_ <: fi.resonbp(118, 5, 0.5), fi.resonbp(204, 7, 0.4), fi.resonbp(392, 4, 0.25) :> *(wood)) :> _;

process = string(freq * cents(-detune / 2)), string(freq * cents(detune / 2))
    <: (*(0.8), *(0.2) :> _), (*(0.2), *(0.8) :> _)
    : par(i, 2, body : fi.dcblocker : *(0.5 * gain));

// One reverb shared by every voice
reverb = hslider("h:[2]room/[0]reverb[style:knob]", 0.28, 0, 1, 0.01);
size   = hslider("h:[2]room/[1]size[style:knob][unit:s][scale:log]", 2.6, 0.4, 10, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(18, 200, 6000, size * 1.2, size, 48000) : par(i, 2, *(reverb))) :> _, _;
