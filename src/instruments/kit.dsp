// Stomp: a drum kit.
// The note chooses the drum. Every drum is cut from the same three sources:
// a sine that starts high and falls, which is the skin of a kick, a snare or
// a tom; filtered noise, which is the snares, a clap or a shaker; and six
// square waves that share no harmonics, which is the metal of hats and
// cymbals. A drum is how much of each it takes, where its filters sit and how
// long it rings. Once hit it rings by itself, however short the note.
declare name "Stomp";
import("stdfaust.lib");

// Played from the keyboard
freq = hslider("freq", 65, 20, 8000, 0.01);
gain = hslider("gain", 0.8, 0, 1, 0.01);
gate = button("gate");

// Controls
kickTune  = hslider("h:[0]kick/[0]tune[style:knob][unit:Hz]", 50, 35, 90, 0.1);
kickDecay = hslider("h:[0]kick/[1]decay[style:knob][unit:s][scale:log]", 0.5, 0.1, 2, 0.001);
snareTone = hslider("h:[1]snare/[0]tone[style:knob][unit:Hz]", 190, 120, 320, 1);
snareSnap = hslider("h:[1]snare/[1]snap[style:knob]", 0.6, 0, 1, 0.01);
hatDecay  = hslider("h:[2]hats/[0]decay[style:knob]", 0.5, 0, 1, 0.01);
hatTone   = hslider("h:[2]hats/[1]tone[style:knob][unit:Hz][scale:log]", 7000, 4000, 12000, 1);
drive     = hslider("h:[3]kit/[0]drive[style:knob]", 0.25, 0, 1, 0.01);

// Which drum: 36 kick, 37 rim click, 38 snare, 39 clap, 41 45 48 toms,
// 42 closed hat, 46 open hat, 49 crash, 51 ride, 70 shaker. The keys in
// between go to the drum General MIDI puts nearest.
key = rint(ba.hz2midikey(freq));
isKick   = key <= 36;
isRim    = key == 37;
isSnare  = (key == 38) | (key == 40);
isClap   = key == 39;
isTom    = (key == 41) | (key == 43) | (key == 45) | (key == 47) | (key == 48) | (key == 50);
isClosed = (key == 42) | (key == 44);
isOpen   = key == 46;
isCrash  = (key == 49) | (key == 52) | (key == 55) | (key == 57);
isRide   = (key == 51) | (key == 53) | (key == 59);
isShaker = (key == 54) | (key == 56) | (key == 58) | (key >= 60);

// One value for each drum, in that order
by(kick, rim, snare, clap, tom, closed, open, crash, ride, shaker) =
    isKick * kick + isRim * rim + isSnare * snare + isClap * clap + isTom * tom
    + isClosed * closed + isOpen * open + isCrash * crash + isRide * ride + isShaker * shaker;

hit = gate > gate';                              // one sample long, when a key goes down
// 1 at each trigger, 60 dB down t seconds later, whatever the key does
tap(t, trig) = trig : (+ : min(1)) ~ *(pow(0.001, 1 / (max(0.002, t) * ma.SR)));
ring(t) = tap(t, hit);
later(s) = hit : @(int(s * ma.SR));

// Hats and cymbals: a harder hit is brighter, and the hiss under the metal
// rings as long as the metal does
bright     = hatTone * (0.85 + 0.3 * gain);
closedRing = 0.05 + 0.14 * hatDecay;
openRing   = 0.25 + 0.9 * hatDecay;

// The skin: two sines that restart on every hit and fall towards their pitch
tomHz    = 90 * pow(2, (key - 41) * 0.154);      // 90 Hz at the low tom, 190 Hz at the high one
skinHz   = by(kickTune, 480, snareTone, 100, tomHz, 100, 100, 100, 100, 100);
skinFall = pow(2, by(2.3, 0.3, 0.6, 0, 0.75, 0, 0, 0, 0, 0) * ring(by(0.07, 0.02, 0.05, 1, 0.14, 1, 1, 1, 1, 1)));
skinRing = by(kickDecay, 0.05, 0.18, 1, 0.5, 1, 1, 1, 1, 1);
over     = by(0, 3.6, 1.76, 0, 1.5, 0, 0, 0, 0, 0);     // the second sine, as a ratio to the first
skin = os.hs_oscsin(skinHz * skinFall, hit) * ring(skinRing) * by(1, 0.45, 0.42, 0, 0.9, 0, 0, 0, 0, 0)
     + os.hs_oscsin(skinHz * skinFall * over, hit) * ring(skinRing * 0.6) * by(0, 0.5, 0.26, 0, 0.12, 0, 0, 0, 0, 0);

push = 1 + 5 * drive;
body = ma.tanh(skin * push) / ma.tanh(push);

// The noise: the click of the kick, the wires of the snare, a clap, a
// shaker, and the hiss under the hats and cymbals
clapEnv   = 0.8 * tap(0.03, hit + later(0.011) + later(0.023)) + tap(0.3, later(0.034));
shakeEnv  = 1.8 * (ring(0.11) - ring(0.02));     // swells for a few milliseconds before it fades
noiseRing = by(0.012, 0.012, 0.12 + 0.24 * snareSnap, 1, 0.03, closedRing, openRing, 1.9, 1.2, 1);
noiseEnv  = select2(isClap, select2(isShaker, ring(noiseRing), shakeEnv), clapEnv);
noiseHz   = by(3500, 5200, 4600, 1250, 1600, bright * 1.2, bright * 1.15, bright, bright * 1.1, 6500);
noiseQ    = by(0.7, 0.7, 0.6, 2.2, 0.7, 0.9, 0.9, 0.6, 0.9, 1.5);
hiss = no.noise : fi.resonbp(noiseHz, noiseQ, 1) : fi.highpass(1, noiseHz * 0.4)
     : *(noiseEnv * by(0.9 * gain, 0.4, (0.5 + 1.7 * snareSnap) * (0.55 + 0.6 * gain), 1.5, 0.2, 0.7, 0.7, 0.5, 0.25, 0.45));

// The metal: squares at the frequencies of a classic drum machine's cymbal
tune     = by(1, 1, 1, 1, 1, 1, 1, 0.86, 1.31, 1);
squares  = sum(i, 6, os.lf_squarewave(ba.take(i + 1, (205.3, 304.4, 369.6, 522.7, 540, 800)) * tune)) / 6;
metalHz  = bright * by(1, 1, 1, 1, 1, 1.1, 1, 0.6, 0.75, 1);
metalHp  = bright * by(1, 1, 1, 1, 1, 0.9, 0.8, 0.4, 0.6, 1);
metalEnv = by(0, 0, 0, 0, 0, ring(closedRing), ring(openRing),
              0.5 * ring(0.25) + 0.5 * ring(2), 0.55 * ring(0.12) + 0.45 * ring(1.7), 0);
metal = squares : fi.resonbp(metalHz, 1.5, 1) : fi.highpass(2, metalHp) : *(metalEnv * by(0, 0, 0, 0, 0, 1.8, 1.8, 2, 2.7, 0));

// Where each drum sits between the ears, and how loud
place = by(0.5, 0.42, 0.5, 0.56, 0.3 + 0.045 * (key - 41), 0.63, 0.63, 0.34, 0.68, 0.4);
level = by(0.75, 0.6, 0.52, 0.6, 0.65, 0.6, 0.6, 0.6, 0.6, 0.6) * gain * (0.35 + 0.65 * gain);

process = (body + hiss + metal) * level <: *(sqrt(1 - place)), *(sqrt(place));

// A small room shared by every drum
room = hslider("h:[4]room/[0]reverb[style:knob]", 0.12, 0, 1, 0.01);
size = hslider("h:[4]room/[1]size[style:knob][unit:s][scale:log]", 0.8, 0.2, 6, 0.01);

effect = _, _ <: _, _, (re.zita_rev1_stereo(8, 300, 5000, size, size, 48000) : par(i, 2, *(room))) :> _, _;
