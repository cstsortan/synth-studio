// Velvet: an electric piano.
// One sine wave has its phase bent by a second sine at the same pitch: hard
// at the start of a note and less as it rings on, which is the bark of a
// metal tine struck by a hammer. A much higher sine rings for an instant on
// top, the "tink" of the tine itself. As on the real instrument a held note
// fades by itself, low notes more slowly than high ones, and a harder touch
// is brighter, not just louder.
declare name "Velvet";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 220, 20, 8000, 0.01);
gain = hslider("gain", 0.7, 0, 1, 0.01);
gate = button("gate");

// Controls
tone   = hslider("h:[0]tine/[0]tone[style:knob]", 0.5, 0, 1, 0.01);
bell   = hslider("h:[0]tine/[1]bell[style:knob]", 0.4, 0, 1, 0.01);
decay  = hslider("h:[0]tine/[2]decay[style:knob][unit:s][scale:log]", 4, 0.5, 15, 0.01);
warmth = hslider("h:[1]body/[0]warmth[style:knob]", 0.5, 0, 1, 0.01);

// A sine read from a table. ph is in cycles, so phase modulation is a plain sum.
size = 1 << 16;
sine(ph) = rdtable(size, os.sinwaveform(size), int(ma.frac(ph) * size));
op(f, pm) = sine(os.phasor(1, f) + pm);

lower = 261.6 / freq;                            // above 1 below middle C
loud = en.adsre(0.002, decay * pow(lower, 0.45), 0, 0.14, gate);

// How far the phase is bent: more for a harder touch, less at the top of
// the keyboard, and most of it gone half a second into the note
strike = en.adsre(0.001, 0.5 * pow(lower, 0.3), 0, 0.14, gate);
bark = tone * (0.3 + 3.4 * gain * gain) * min(1, sqrt(700 / freq)) * (0.25 + 0.75 * strike);
tine = op(freq, bark / (2 * ma.PI) * op(freq, 0)) * loud;

// The tink: a whole multiple of the pitch, the highest that stays under 6 kHz
partial = max(2, min(14, floor(6000 / freq)));
tink = op(freq * partial, 0) * en.adsre(0.001, 0.1, 0, 0.05, gate) * bell * (0.2 + 0.8 * gain) * 0.45;

// The pickup bends the wave a little to one side, which adds the octave, and
// the body takes the edge off the top
pickup = _ <: _, (_ <: * : *(0.5 * warmth)) :> fi.dcblocker;
body = fi.lowpass(1, 1500 + 9000 * (1 - warmth));

process = tine + tink : pickup : body : *(0.36 * gain) <: _, _;

// The sound moves from ear to ear, then one room for every voice
depth  = hslider("h:[2]tremolo/[0]depth[style:knob]", 0.3, 0, 1, 0.01);
rate   = hslider("h:[2]tremolo/[1]rate[style:knob][unit:Hz]", 4.5, 0.2, 12, 0.01);
reverb = hslider("h:[3]room/[0]reverb[style:knob]", 0.2, 0, 1, 0.01);
room   = hslider("h:[3]room/[1]size[style:knob][unit:s][scale:log]", 1.8, 0.4, 10, 0.01);

sway = os.osc(rate) * 0.5 * depth;
tremolo = *(1 - 0.5 * depth + sway), *(1 - 0.5 * depth - sway);

effect = tremolo <: _, _, (re.zita_rev1_stereo(15, 200, 5000, room * 1.2, room, 48000) : par(i, 2, *(reverb))) :> _, _;
