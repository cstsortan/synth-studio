// Breath: a flute made of delay lines.
// Nothing here is an oscillator. Air pressure from the player meets the wave
// coming back up the tube, crosses the mouth hole as a jet, and is bent by a
// curve that stands in for the sharp edge. The tube is a delay line: its
// length sets the note, and a puff from the tongue starts it speaking.
declare name "Breath";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 440, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
pressure = hslider("h:[0]player/[0]breath[style:knob]", 0.5, 0, 1, 0.01) : si.smoo;
air      = hslider("h:[0]player/[1]air noise[style:knob]", 0.12, 0, 0.6, 0.01);
onset    = hslider("h:[0]player/[2]attack[style:knob][unit:s][scale:log]", 0.06, 0.005, 1, 0.001);
vibDepth = hslider("h:[1]vibrato/[0]depth[style:knob]", 0.25, 0, 1, 0.01);
vibRate  = hslider("h:[1]vibrato/[1]rate[style:knob][unit:Hz]", 5.2, 0.5, 10, 0.01);
tone     = hslider("h:[2]tube/[0]tone[style:knob]", 0.5, 0, 1, 0.01);
edge     = hslider("h:[2]tube/[1]edge[style:knob]", 0.5, 0.25, 0.7, 0.01);

blow = en.asr(onset, 1, 0.12, gate);
vibrato = os.osc(vibRate) * vibDepth * 0.06 * en.asr(0.5, 1, 0.1, gate);   // vibrato arrives late
tongue = en.ar(0.002, 0.05, gate);                                      // the "t" that starts a note
breath = (blow + 0.5 * tongue) * (0.9 + 0.3 * pressure + 0.1 * gain) * (1 + (air + tongue) * no.noise + vibrato);

dull = 0.8 - 0.35 * tone;                       // pole of the filter at the open end
tubeLen = ma.SR / (freq * 0.6632) - 0.14 - dull / (1 - dull);   // samples, less the delay of that filter
sharpEdge(x) = max(-1, min(1, x * (x * x - 1)));

// b is the wave arriving back at the mouth after a trip down the tube
tube(b, wind) = wind - edge * back : de.fdelay(4096, tubeLen * 0.32) : sharpEdge : +((0.98 - edge) * back) : de.fdelay(4096, tubeLen)
with {
    back = b : fi.pole(dull) : *(dull - 1) : fi.dcblockerat(6);  // the open end reflects, inverts and dulls the wave
};

flute = breath : (tube ~ _) : fi.highpass(1, 60) : *(0.14);

process = flute <: _, _;

// One hall shared by every voice
reverb = hslider("h:[3]hall/[0]reverb[style:knob]", 0.3, 0, 1, 0.01);
size   = hslider("h:[3]hall/[1]size[style:knob][unit:s][scale:log]", 3.2, 0.4, 12, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(22, 200, 5500, size * 1.2, size, 48000) : par(i, 2, *(reverb))) :> _, _;
