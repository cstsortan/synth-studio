// Thud: a drum voice.
// A sine wave that starts high and falls to the played pitch in a few
// milliseconds makes the body of the drum. A burst of filtered noise makes
// the stick, the snares or the hiss. Low keys give kicks, the middle of the
// keyboard gives toms, the top gives blips.
declare name "Thud";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 65, 20, 8000, 0.01);
gain = hslider("gain", 0.8, 0, 1, 0.01);
gate = button("gate");

// Controls
drop    = hslider("h:[0]body/[0]pitch drop[style:knob][unit:st]", 26, 0, 60, 0.1);
dropMs  = hslider("h:[0]body/[1]drop time[style:knob][unit:ms][scale:log]", 40, 4, 500, 0.1);
decay   = hslider("h:[0]body/[2]decay[style:knob][unit:s][scale:log]", 0.55, 0.04, 5, 0.001);
drive   = hslider("h:[0]body/[3]drive[style:knob]", 0.3, 0, 1, 0.01);
hiss    = hslider("h:[1]noise/[0]level[style:knob]", 0.3, 0, 1, 0.01);
hissLen = hslider("h:[1]noise/[1]decay[style:knob][unit:s][scale:log]", 0.11, 0.005, 3, 0.001);
colour  = hslider("h:[1]noise/[2]colour[style:knob][unit:Hz][scale:log]", 3400, 150, 14000, 1);

hit = gate > gate';                              // one sample long, when a key goes down
fall = en.are(0, dropMs / 1000, hit);            // 1 at the hit, then down to 0
pitch = freq * pow(2, drop / 12 * fall);

// The sine restarts on every hit, so each one lands the same way
shell = os.hs_oscsin(pitch, hit) * en.are(0.001, decay, hit);
push = 1 + drive * 9;
body = ma.tanh(shell * push) / ma.tanh(push);

snap(n) = n : fi.resonbp(colour, 1.4, 1) : fi.highpass(1, 120) : *(en.are(0.0005, hissLen, hit) * hiss * 1.6);

process = no.multinoise(2) : par(i, 2, snap : +(body) : *(0.9 * gain));

// A small room shared by every voice
room = hslider("h:[2]room/[0]reverb[style:knob]", 0.14, 0, 1, 0.01);
size = hslider("h:[2]room/[1]size[style:knob][unit:s][scale:log]", 0.9, 0.2, 6, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(8, 300, 5000, size, size, 48000) : par(i, 2, *(room))) :> _, _;
