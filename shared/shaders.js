'use strict';
/**
 * The HUD's GLSL ES 1.00 fragment shaders for cluster-render "effect" layers, drawn on the
 * car's GPU. Kept as JS strings because the kit's build ships an app's top-level .js files
 * as they are (a data folder becomes a JSON-only pack). hud.js sends the uniforms.
 */
const SHIFTBAR = `// Segmented shift bar for a cluster-render "effect" layer (GLSL ES 1.00).
// v_uv is 0..1 across the layer, (0,0) at the top-left as on the car. Uniforms come from hud.js:
//   u_value   0..1, how much of the bar is lit (rpm / bar max)
//   u_size    layer size in px (w, h), for round corners and gaps in pixels
//   u_segs    segment count
//   u_low, u_mid, u_high   zone colours (rgb 0..1)
//   u_midAt, u_highAt      where the mid and high zones start (0..1 of the bar)
//   u_track   unlit segment colour (rgba, straight alpha)
//   u_flash   1 = at the redline: every lit segment shows the high colour
// Output is straight alpha. Whether cluster-render blends effect layers as
// straight or premultiplied alpha is not confirmed yet: check the edges on the car.
precision mediump float;
varying vec2 v_uv;
uniform float u_value;
uniform vec2 u_size;
uniform float u_segs;
uniform vec3 u_low;
uniform vec3 u_mid;
uniform vec3 u_high;
uniform float u_midAt;
uniform float u_highAt;
uniform vec4 u_track;
uniform float u_flash;

void main() {
    float gapPx = 3.0;
    float slot = u_size.x / u_segs;                 // px per segment incl. gap
    float px = v_uv.x * u_size.x;
    float idx = floor(px / slot);
    float inSeg = px - idx * slot;                  // px into this slot
    float segW = slot - gapPx;
    float py = v_uv.y * u_size.y;           // px from the top

    // rounded-rect coverage for this segment, radius 2px, 1px soft edge
    vec2 hs = vec2(segW, u_size.y) * 0.5;
    vec2 p = vec2(inSeg, py) - hs;
    vec2 q = abs(p) - (hs - vec2(2.0));
    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - 2.0;
    float cover = clamp(0.5 - d, 0.0, 1.0);
    if (inSeg > segW) cover = 0.0;
    if (cover <= 0.0) { gl_FragColor = vec4(0.0); return; }

    float pos = (idx + 0.5) / u_segs;               // segment centre, 0..1
    bool lit = pos <= u_value;
    vec3 c = pos >= u_highAt ? u_high : (pos >= u_midAt ? u_mid : u_low);
    if (u_flash > 0.5) c = u_high;
    gl_FragColor = lit ? vec4(c, cover) : vec4(u_track.rgb, u_track.a * cover);
}
`;

const ARC = `// Thin open arc gauge for a cluster-render "effect" layer (GLSL ES 1.00).
// u_start / u_sweep (radians, clockwise from 12 o'clock; a negative sweep runs anticlockwise), round
// ends, filled from the start. hud.js default: 270 degrees from the lower left, the gap at the bottom.
// Uniforms from hud.js:
//   u_value  0..1 of the sweep
//   u_size   layer size in px (w, h)
//   u_color  lit arc (rgb 0..1)
//   u_track  unlit arc (rgba, straight alpha)
//   u_width  stroke width in px
// Output is straight alpha (same open question as the shift bar shader above).
precision mediump float;
varying vec2 v_uv;
uniform float u_value;
uniform vec2 u_size;
uniform vec3 u_color;
uniform vec4 u_track;
uniform float u_width;
uniform float u_start;
uniform float u_sweep;

const float PI = 3.14159265359;

// distance from point p (centred, px) to the arc from angle a0 sweeping s, radius r
float arcDist(vec2 p, float r, float a0, float s) {
    float a = atan(p.x, p.y);           // clockwise from 12 o'clock, -PI..PI
    float rel = mod(a - a0 + 4.0 * PI, 2.0 * PI);
    if (rel <= s) return abs(length(p) - r);
    vec2 e0 = r * vec2(sin(a0), cos(a0));
    vec2 e1 = r * vec2(sin(a0 + s), cos(a0 + s));
    return min(length(p - e0), length(p - e1));   // round end caps
}

void main() {
    vec2 p = vec2(v_uv.x - 0.5, 0.5 - v_uv.y) * u_size;   // px from centre, +y up (v_uv is top-left)
    float start = u_start, sweep = u_sweep;
    if (sweep < 0.0) { p.x = -p.x; start = -start; sweep = -sweep; }   // anticlockwise = mirrored clockwise
    float r = min(u_size.x, u_size.y) * 0.5 - u_width * 0.5 - 1.0;
    float hw = u_width * 0.5;
    float dTrack = arcDist(p, r, start, sweep) - hw;
    float lit = clamp(u_value, 0.0, 1.0) * sweep;
    float dLit = lit > 0.001 ? arcDist(p, r, start, lit) - hw : 1e5;
    float cLit = clamp(0.5 - dLit, 0.0, 1.0);
    float cTrack = clamp(0.5 - dTrack, 0.0, 1.0);
    if (cLit > 0.0) gl_FragColor = vec4(u_color, cLit);
    else gl_FragColor = vec4(u_track.rgb, u_track.a * cTrack);
}
`;

const REVBAR = `// G20 Live Cockpit style rev bar for a cluster-render "effect" layer (GLSL ES 1.00), after
// cauliflowermossgrape's Redline app (MIT). From the top of the layer: u_top px for the shift-point and
// redline marks, then the bar (u_barH px, slanted: its top edge is u_slant px right of its bottom
// edge), then the scale ticks. The bar fills left to right in 500 rpm segments; each lit segment
// takes the ramp colour of its position up to the shift point (u_from -> u_to), all u_hot from the
// shift point on. Unlit: u_track, and u_hot faint past the redline. A white needle leads the fill;
// a thin slanted line holds the peak. Uniforms (rpm values are rpm, not 0..1):
//   u_size, u_top, u_barH, u_slant   px
//   u_max, u_value, u_shift, u_red, u_peak   rpm
//   u_from, u_to, u_hot   rgb 0..1;  u_track, u_tick, u_fg   rgba (straight alpha)
//   u_shiftNow   1 = at or past the shift point
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_top;
uniform float u_barH;
uniform float u_slant;
uniform float u_max;
uniform float u_value;
uniform float u_shift;
uniform float u_red;
uniform float u_peak;
uniform vec3 u_from;
uniform vec3 u_to;
uniform vec3 u_hot;
uniform vec4 u_track;
uniform vec4 u_tick;
uniform vec4 u_fg;
uniform float u_shiftNow;

vec4 over(vec4 top, vec4 under) {           // straight-alpha "top over under"
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}

void main() {
    float px = v_uv.x * u_size.x;
    float py = v_uv.y * u_size.y;   // px from the top
    float bw = u_size.x - u_slant;            // bar length along the bottom edge
    float perRpm = bw / u_max;
    vec4 c = vec4(0.0);

    // marks above the bar: shift point (amber) and redline (red), at the bar's top edge
    if (py < u_top - 2.0) {
        float ds = abs(px - (u_shift * perRpm + u_slant));
        float dr = abs(px - (u_red * perRpm + u_slant));
        if (ds < 2.0) c = vec4(1.0, 0.76, 0.1, clamp(2.0 - ds, 0.0, 1.0));
        if (dr < 2.0) c = vec4(u_hot, clamp(2.0 - dr, 0.0, 1.0));
        gl_FragColor = c; return;
    }

    float by = py - u_top;                    // px down from the bar's top edge
    if (by <= u_barH) {
        float off = u_slant * (u_barH - by) / u_barH;
        float s = px - off;                   // px along the bar at this height
        float rpm = s / perRpm;
        float inside = clamp(s + 0.5, 0.0, 1.0) * clamp(bw - s + 0.5, 0.0, 1.0)
            * clamp(by + 0.5, 0.0, 1.0) * clamp(u_barH - by + 0.5, 0.0, 1.0);
        // slanted 3 px gap every 500 rpm
        float seg = floor(rpm / 500.0);
        float dGap = abs(s - floor(rpm / 500.0 + 0.5) * 500.0 * perRpm);
        float gap = rpm > 250.0 && rpm < u_max - 250.0 ? clamp(dGap - 1.0, 0.0, 1.0) : 1.0;
        vec4 bar;
        if (rpm <= u_value) {
            float f = clamp((seg * 500.0 + 250.0) / u_shift, 0.0, 1.0);
            vec3 col = u_shiftNow > 0.5 ? u_hot : mix(u_from, u_to, f);
            bar = vec4(col, 1.0);
        } else if (rpm >= u_red) bar = vec4(u_hot, 0.3);
        else bar = u_track;
        c = vec4(bar.rgb, bar.a * inside * gap);
        // peak: a thin slanted line where the rpm last peaked (only above the current rpm)
        if (u_peak > u_value + 60.0) {
            float dp = abs(s - u_peak * perRpm);
            vec3 pc = u_peak >= u_shift ? u_hot : mix(u_from, u_to, clamp(u_peak / u_shift, 0.0, 1.0));
            c = over(vec4(pc, clamp(1.5 - dp, 0.0, 1.0) * inside), c);
        }
        // needle: the bright leading edge of the fill
        if (u_value > 50.0) {
            float dn = abs(s - min(u_value, u_max) * perRpm);
            c = over(vec4(1.0, 1.0, 1.0, clamp(2.5 - dn, 0.0, 1.0) * clamp(by + 2.5, 0.0, 1.0) * clamp(u_barH - by + 2.5, 0.0, 1.0)), c);
        }
        gl_FragColor = c; return;
    }

    // scale ticks under the bar: every 500 rpm, longer every 1000, red from the redline
    float ty = by - u_barH - 4.0;
    if (ty >= 0.0) {
        float rpm = px / perRpm;
        float k = floor(rpm / 500.0 + 0.5);
        float d = abs(px - k * 500.0 * perRpm);
        bool major = mod(k, 2.0) < 0.5;
        float len = major ? 10.0 : 5.0;
        float hw = major ? 1.25 : 0.75;
        float a = clamp(hw + 0.5 - d, 0.0, 1.0) * (ty <= len ? 1.0 : 0.0);
        vec4 tc = k * 500.0 >= u_red ? vec4(u_hot, 1.0) : (major ? u_fg : u_tick);
        c = vec4(tc.rgb, tc.a * a);
    }
    gl_FragColor = c;
}
`;

const LIGHTS = `// Shift lights for a cluster-render "effect" layer (GLSL ES 1.00), after cauliflowermossgrape's Redline
// app (MIT): u_n rounded lights in a row, green -> yellow -> red from left to right. u_lit of them are
// on (they fill from a start rpm up to the shift point); u_strobe 1 = at the shift point: all red.
// The last u_tail lights are blue instead (the GT3 dash look; 0 = none). u_round 1 = round lights.
//   u_size px, u_n count, u_lit count (0..u_n), u_tail count, u_strobe 0/1, u_green/u_yellow/u_red/u_blue rgb,
//   u_off (alpha when off)
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_n;
uniform float u_lit;
uniform float u_tail;
uniform float u_round;
uniform float u_strobe;
uniform vec3 u_green;
uniform vec3 u_yellow;
uniform vec3 u_red;
uniform vec3 u_blue;
uniform float u_off;

void main() {
    float gapPx = 6.0;
    float slot = (u_size.x + gapPx) / u_n;
    float px = v_uv.x * u_size.x;
    float py = v_uv.y * u_size.y;
    float idx = floor(px / slot);
    float inSeg = px - idx * slot;
    float segW = slot - gapPx;
    if (inSeg > segW || idx >= u_n) { gl_FragColor = vec4(0.0); return; }
    vec2 hs = vec2(segW, u_size.y) * 0.5;
    vec2 p = vec2(inSeg, py) - hs;
    float r = u_round > 0.5 ? min(hs.x, hs.y) : min(4.0, hs.y);
    if (u_round > 0.5) hs = vec2(r);
    p = vec2(inSeg, py) - vec2(segW, u_size.y) * 0.5;
    vec2 q = abs(p) - (hs - vec2(r));
    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
    float cover = clamp(0.5 - d, 0.0, 1.0);
    float nMain = max(1.0, u_n - u_tail);
    float f = idx / max(1.0, nMain - 1.0);
    vec3 col = idx >= nMain ? u_blue : (f < 0.42 ? u_green : (f < 0.75 ? u_yellow : u_red));
    bool on = idx < u_lit;
    if (u_strobe > 0.5) { col = u_red; on = true; }
    gl_FragColor = vec4(col, cover * (on ? 1.0 : u_off));
}
`;

const FILL = `// Solid fill for a cluster-render "effect" layer (GLSL ES 1.00): u_color everywhere, except a
// see-through rounded hole u_hole (x, y, w, h px from the layer's top left; w = 0: no hole), radius u_holeR.
// On the cluster, an opaque fill hides BMW's own gauges under it; the hole lets the map window show.
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform vec4 u_color;
uniform vec4 u_hole;
uniform float u_holeR;

void main() {
    vec2 p = vec2(v_uv.x * u_size.x, v_uv.y * u_size.y);
    float a = u_color.a;
    if (u_hole.z > 0.0) {
        vec2 hs = u_hole.zw * 0.5;
        vec2 q = abs(p - (u_hole.xy + hs)) - (hs - vec2(u_holeR));
        float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_holeR;
        a *= clamp(d + 0.5, 0.0, 1.0);
    }
    gl_FragColor = vec4(u_color.rgb, a);
}
`;

const BOX = `// Framed box for a cluster-render "effect" layer (GLSL ES 1.00), the race-dash readout box: a rounded
// frame u_border px wide in u_line, filled u_fill, with a header strip u_headH px tall in u_head across the
// top (0 = none). Colours rgba, straight alpha. u_size, u_border, u_headH, u_radius in px.
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform vec4 u_fill;
uniform vec4 u_line;
uniform vec4 u_head;
uniform float u_headH;
uniform float u_border;
uniform float u_radius;

void main() {
    vec2 p = vec2(v_uv.x * u_size.x, v_uv.y * u_size.y);
    vec2 hs = u_size * 0.5;
    vec2 q = abs(p - hs) - (hs - vec2(u_radius));
    float d = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_radius;   // < 0 inside
    float outer = clamp(0.5 - d, 0.0, 1.0);
    if (outer <= 0.0) { gl_FragColor = vec4(0.0); return; }
    vec4 c = p.y < u_headH ? u_head : u_fill;
    float edge = clamp(d + u_border + 0.5, 0.0, 1.0);                       // 1 within the frame
    vec4 col = mix(c, u_line, edge);
    gl_FragColor = vec4(col.rgb, col.a * outer);
}
`;

const BOXES = `// The GT3 race dash's frame in one cluster-render "effect" layer (GLSL ES 1.00): the background u_bg over the
// whole layer, a see-through rounded hole for BMW's map (u_hole x, y, w, h in layer px, already inset; w 0 = none;
// corner radius u_holeR) and up to 12 framed readout boxes from the layout: each a rounded frame in u_line, filled
// u_fill, with a header strip across its top in u_head (or u_accent). Array uniforms (sent with type vec4):
//   u_box[i]       x, y, w, h in layer px
//   u_boxStyle[i]  header height px, border px, corner radius px, header kind (0 u_head, 1 u_accent)
//   u_n            boxes in use (the rest are skipped). Boxes must not overlap each other or the hole.
// Colours rgba, straight alpha. The loop bound is constant and the arrays are indexed by the loop counter only,
// as GLSL ES 1.00 requires.
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform vec4 u_bg;
uniform vec4 u_hole;
uniform float u_holeR;
uniform float u_n;
uniform vec4 u_box[12];
uniform vec4 u_boxStyle[12];
uniform vec4 u_fill;
uniform vec4 u_line;
uniform vec4 u_head;
uniform vec4 u_accent;

// signed distance to the rounded rect r (x, y, w, h), radius rad; < 0 inside
float sdBox(vec2 p, vec4 r, float rad) {
    vec2 hs = r.zw * 0.5;
    vec2 q = abs(p - (r.xy + hs)) - (hs - vec2(rad));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad;
}
vec4 over(vec4 top, vec4 under) {           // straight-alpha "top over under"
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}

void main() {
    vec2 p = v_uv * u_size;
    vec4 c = u_bg;
    if (u_hole.z > 0.0) c.a *= clamp(sdBox(p, u_hole, u_holeR) + 0.5, 0.0, 1.0);
    for (int i = 0; i < 12; i++) {
        if (float(i) >= u_n) break;
        vec4 b = u_box[i];
        vec4 s = u_boxStyle[i];
        if (p.x < b.x - 1.0 || p.x > b.x + b.z + 1.0 || p.y < b.y - 1.0 || p.y > b.y + b.w + 1.0) continue;
        float d = sdBox(p, b, s.z);
        float outer = clamp(0.5 - d, 0.0, 1.0);
        if (outer <= 0.0) continue;
        vec4 inner = p.y < b.y + s.x ? (s.w > 0.5 ? u_accent : u_head) : u_fill;
        float edge = clamp(d + s.y + 0.5, 0.0, 1.0);               // 1 within the frame
        vec4 col = mix(inner, u_line, edge);
        c = over(vec4(col.rgb, col.a * outer), c);
    }
    gl_FragColor = c;
}
`;

const GRID = `// Calibration grid for a cluster-render "effect" layer (GLSL ES 1.00): a line every u_step px, a brighter
// one every u_major steps, a frame round the edge. v_uv (0,0) is the top-left.
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_step;
uniform float u_major;
uniform vec4 u_minor;
uniform vec4 u_majorC;

void main() {
    vec2 p = v_uv * u_size;
    vec2 m = mod(p, u_step);
    vec2 big = mod(p, u_step * u_major);
    bool edge = p.x < 2.0 || p.y < 2.0 || p.x > u_size.x - 2.0 || p.y > u_size.y - 2.0;
    if (edge || big.x < 2.0 || big.y < 2.0) gl_FragColor = u_majorC;
    else if (m.x < 1.0 || m.y < 1.0) gl_FragColor = u_minor;
    else gl_FragColor = vec4(0.0);
}
`;

const SEGBAR = `// Segmented level bar for a cluster-render "effect" layer (GLSL ES 1.00): u_segs segments, the first
// u_lit of them lit (brightening left to right), each slanted u_slant px. v_uv (0,0) is the top-left.
precision mediump float;
varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_segs;
uniform float u_lit;
uniform vec4 u_on;
uniform vec4 u_offC;
uniform float u_slant;

void main() {
    vec2 p = v_uv * u_size;
    float x = p.x - u_slant * (1.0 - v_uv.y);
    float gap = 8.0;
    float slot = (u_size.x - u_slant + gap) / u_segs;
    float i = floor(x / slot);
    float fx = x - i * slot;
    float a = clamp(fx + 0.5, 0.0, 1.0) * clamp(slot - gap - fx + 0.5, 0.0, 1.0);
    if (i < 0.0 || i >= u_segs || a <= 0.0) { gl_FragColor = vec4(0.0); return; }
    vec4 col = i < u_lit ? vec4(u_on.rgb * mix(0.72, 1.0, fx / (slot - gap)), u_on.a) : u_offC;
    gl_FragColor = vec4(col.rgb, col.a * a);
}
`;

const MDASH = `// The M theme's whole backdrop in one cluster-render "effect" layer (GLSL ES 1.00), traced off a photo of a current
// M8's cluster (design/photos/ref-m8-cluster.png, warped to 1920x720): black, with a near-black card either side whose
// inner edge follows the rev blade, whose top edge is the photo's curve and whose bottom outer corner is a big round;
// the centre line with its bright end caps, the tyre block's car glyph and dividers (the eight values are text widgets),
// the two side dials over the cards (the photo's thin glass bracket, hatched bezel, red streaks), the tricolour mark
// and the four setup level bars (slanted segments, the one at the level red, the rest grey, as the M8 draws them).
// Positions in target px from the layout (hud.js). v_uv (0,0) is the top-left.
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform vec2 u_size;
uniform vec4 u_card;      // left card: outer edge x, bottom y, bottom-outer corner radius, top-outer corner rounding (the right card is its mirror)
uniform vec3 u_cardCutR;  // the right card's lower outer corner, cut back on a circle (mirrored frame: cx, cy, r; r 0 = none): the M8's
                          // right card is cut further than its left one, so the oil dial's numbers sit on black
uniform vec3 u_cardTop;   // the left card's top edge, y = a x^2 + b x + c (traced off the M8 photo)
uniform float u_cardFill; // the card's grey level 0..1 (0 = black, outline only)
uniform vec4 u_blade;     // the left rev blade's outer edge: x at the bend, y of the bend, x per y px above / below it
uniform vec2 u_bladeB;    // the bend's roundness px, the card's gap from the blade px
uniform vec4 u_line;      // centre line x0, y, x1, cap length
uniform vec3 u_tyre;      // the tyre block's car glyph: centre x, y, scale (0 = none)
uniform vec4 u_gaugeL;    // left gauge centre x, y, radius, value 0..1
uniform vec4 u_gaugeR;    // right gauge
uniform vec3 u_mark;      // tricolour mark x, y, scale (0 = none)
uniform vec3 u_red;
uniform vec4 u_seg0;      // setup level bars x, y, w, h (a height of 0: none)
uniform vec4 u_seg1;
uniform vec4 u_seg2;
uniform vec4 u_seg3;
uniform vec4 u_segLit;    // the level per bar (1-based; 0 = none lit)
uniform vec4 u_segMax;    // segments per bar
uniform float u_segSlant; // px each segment leans

const float PI = 3.14159265;

float cov(float d) { return clamp(0.5 - d, 0.0, 1.0); }
vec4 over(vec4 top, vec4 under) {
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}
float segD(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }

float sdRoundBox(vec2 p, vec4 r, float rad) {
    vec2 c = r.xy + r.zw * 0.5;
    vec2 q = abs(p - c) - r.zw * 0.5 + rad;
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad;
}
float angOf(vec2 d) { float a = atan(d.x, -d.y); return a < 0.0 ? a + 2.0 * PI : a; }
// the left blade's outer edge x at y (mtach's curve)
float bladeX(float y) {
    float dy = y - u_blade.y;
    float k = dy < 0.0 ? u_blade.z : u_blade.w;
    return u_blade.x + k * (sqrt(dy * dy + u_bladeB.x * u_bladeB.x) - u_bladeB.x);
}
// smooth intersection of two signed distances (rounds the corner where they meet)
float smax(float a, float b, float k) { float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0); return mix(b, a, h) + k * h * (1.0 - h); }
// the left card as the M8 draws it: a wedge whose top edge is the traced curve, outer edge at u_card.x, bottom at
// u_card.y, inner side along the blade; the bottom-outer corner is a big round (the fuel dial sits over it); < 0 inside
float cardD(vec2 p, float right) {
    float fx = u_cardTop.x * p.x * p.x + u_cardTop.y * p.x + u_cardTop.z;
    float slope = 2.0 * u_cardTop.x * p.x + u_cardTop.y;
    float dTop = (fx - p.y) / sqrt(1.0 + slope * slope);
    float dLeft = u_card.x - p.x;
    float dBot = p.y - u_card.y;
    float d = smax(dTop, dLeft, u_card.w);
    d = max(d, dBot);
    vec2 cc = vec2(u_card.x + u_card.z, u_card.y - u_card.z);
    if (p.x < cc.x && p.y > cc.y) d = max(d, length(p - cc) - u_card.z);
    d = max(d, p.x - (bladeX(p.y) - u_bladeB.y));
    if (right > 0.5 && u_cardCutR.z > 0.0) d = max(d, length(p - u_cardCutR.xy) - u_cardCutR.z);
    return d;
}
// the card: near-black (the panel brightens every dark tint, so the fill stays tiny), a shade lighter and bluer at
// the top, with a faint lighter rim
vec4 card(vec2 p, vec2 dial, float right, vec4 c) {
    float d = cardD(p, right);
    if (d > 2.0) return c;
    float top = u_cardTop.z - u_cardTop.y * u_cardTop.y / (4.0 * u_cardTop.x);   // the curve's lowest y (its vertex)
    float fy = clamp((p.y - top) / max(u_card.y - top, 1.0), 0.0, 1.0);
    float grey = u_cardFill * mix(1.3, 0.75, fy);
    c = over(vec4(vec3(grey, grey, grey * 1.18), cov(d)), c);
    // the rim stops inside the dial's area (as on the M8, where the dial covers the card's edge), so no label sits on it;
    // 118..130 px at the photo's dial size (r 120), scaled with the layout's
    float kd = u_gaugeL.z / 120.0;
    float hide = 1.0 - smoothstep(118.0 * kd, 130.0 * kd, length(p - dial));
    c = over(vec4(0.5, 0.53, 0.58, 0.3 * cov(abs(d + 1.2) - 0.9) * (1.0 - hide)), c);
    return c;
}
// the tyre block: the car seen from above (outline body, four wheels) between the four readouts,
// a divider under each front pair, a tick above and below the car
vec4 tyreBlock(vec2 p, vec4 c) {
    if (u_tyre.z <= 0.0) return c;
    vec2 q = (p - u_tyre.xy) / u_tyre.z;
    if (abs(q.x) > 80.0 || abs(q.y) > 70.0) return c;
    float body = abs(sdRoundBox(q, vec4(-11.0, -20.0, 22.0, 40.0), 7.0)) - 1.1;
    vec2 a = vec2(abs(q.x) - 13.5, abs(q.y) - 11.0);
    float wheel = max(abs(a.x) - 2.2, abs(a.y) - 4.5);
    float hl = min(segD(q, vec2(-68.0, 0.0), vec2(-28.0, 0.0)), segD(q, vec2(28.0, 0.0), vec2(68.0, 0.0))) - 0.9;
    float vt = min(segD(q, vec2(0.0, -62.0), vec2(0.0, -42.0)), segD(q, vec2(0.0, 42.0), vec2(0.0, 62.0))) - 0.9;
    c = over(vec4(0.72, 0.76, 0.82, cov(min(body, min(hl, vt)) * u_tyre.z)), c);
    c = over(vec4(0.36, 0.78, 0.42, cov(wheel * u_tyre.z)), c);
    return c;
}
// a setup level bar: s.y segments slanted, number lit (1-based) red, the rest grey
vec4 segbar(vec2 p, vec4 b, vec2 s, vec4 c) {
    if (b.w <= 0.0 || p.y < b.y - 1.0 || p.y > b.y + b.w + 1.0 || p.x < b.x - 1.0 || p.x > b.x + b.z + 1.0) return c;
    float fy = (p.y - b.y) / b.w;
    float x = p.x - b.x - u_segSlant * (1.0 - fy);
    float gap = 10.0;
    float slot = (b.z - u_segSlant + gap) / s.y;
    float i = floor(x / slot);
    float fx = x - i * slot;
    float a = clamp(fx + 0.5, 0.0, 1.0) * clamp(slot - gap - fx + 0.5, 0.0, 1.0) * clamp(p.y - b.y + 0.5, 0.0, 1.0) * clamp(b.y + b.w - p.y + 0.5, 0.0, 1.0);
    if (i < 0.0 || i >= s.y || a <= 0.0) return c;
    bool on = abs(i + 1.0 - s.x) < 0.5;
    vec3 col = on ? u_red * mix(0.85, 1.0, fx / (slot - gap)) : vec3(0.5, 0.53, 0.58);
    return over(vec4(col, (on ? 1.0 : 0.8) * a), c);
}

// a side dial as the M8 draws it, traced off the photo: not a round gauge but a tall thin bracket cut from big
// circles. The glass lies inside a circle of radius 120 round the anchor g.xy and outside one of radius 180 round
// (57, -68), so it is ~20 px wide at the top and widens to ~50 at the bottom; a hatched chrome bezel (an arc between
// radii 113 and 124 round (-13, 11)) runs down its outer side. The level reads by height: the glass is lit from the
// bottom up to the level, dark above it (a thin bright line along its outer edge), and a horizontal red streak runs in
// from the outer edge at the level. Fixed streaks mark the end zones (zones 0, fuel: the reserve at the bottom; 1, oil:
// blue at the cold bottom end, red at the hot top end). Units are the photo's px with g.z = 120 there.
// Drawn in the left frame; the right dial comes through the mirror.
vec4 streak(vec2 q, float py, float len, vec3 col, float k, vec4 c) {
    float xo = -sqrt(max(14400.0 - py * py, 0.0)) - 3.0;                         // the glass's outer edge at that height
    float dx = q.x - (xo + len * 0.5), dy = abs(q.y - py);
    float taper = 1.0 - clamp(abs(dx) / (len * 0.5), 0.0, 1.0);
    float sd = (max(abs(dx) - len * 0.5, dy - (1.2 + 2.3 * taper))) * k;
    c = over(vec4(col, 0.3 * exp(-max(sd, 0.0) / (5.0 * k))), c);
    return over(vec4(mix(col, vec3(1.0, 0.55, 0.5), 0.25 * taper), cov(sd)), c);
}
vec4 gauge(vec2 p, vec4 g, float zones, vec4 c) {
    float k = g.z / 120.0;
    vec2 q = (p - g.xy) / k;
    if (q.x < -140.0 || q.x > 70.0 || q.y < -22.0 || q.y > 140.0) return c;
    float v = clamp(g.w, 0.0, 1.0);
    // the bezel: double-edged and hatched, from its top end down round to its bottom end
    vec2 qb = q - vec2(-13.0, 11.0);
    float rb = length(qb);
    if (q.y > -16.0 && q.x < -30.0 && rb > 111.0 && rb < 126.0) {
        float ab = atan(qb.y, qb.x);
        float hatch = step(0.5, fract(ab * 30.0));
        float edge = max(cov((abs(rb - 112.5)) * k - 0.8), cov((abs(rb - 124.0)) * k - 0.8));
        float body = (rb > 112.5 && rb < 124.0) ? 0.4 + 0.35 * hatch : 0.0;
        c = over(vec4(0.8, 0.82, 0.88, min(1.0, body + 0.7 * edge)), c);
    }
    // the glass
    float dOut = 120.0 - length(q);
    float dIn = length(q - vec2(57.0, -68.0)) - 180.0;
    float inside = min(min(dOut, dIn), min(q.y + 10.0, 14.0 - q.x));
    if (zones > 0.5) inside = min(min(inside, 104.0 - q.y), -30.0 - q.x);       // the oil glass ends higher and shorter (photo: y 564, x 1686)
    if (inside > -1.5) {
        float f = clamp(dOut / max(dOut + max(dIn, 0.0), 1.0), 0.0, 1.0);        // 0 at the outer edge, 1 at the inner
        float yv = zones > 0.5 ? mix(97.0, 7.0, v) : mix(100.0, 2.0, v);
        float lit = smoothstep(yv - 2.0, yv + 4.0, q.y);
        vec4 dark = vec4(0.85, 0.87, 0.92, 0.75 * (1.0 - smoothstep(0.0, 6.0, dOut)));
        vec4 bright = vec4(mix(vec3(0.96, 0.97, 0.99), vec3(0.55, 0.57, 0.63), f), mix(1.0, 0.55, f));
        vec4 glass = mix(dark, bright, lit);
        c = over(vec4(glass.rgb, glass.a * cov(-inside * k)), c);
        c = over(vec4(1.0, 1.0, 1.0, 0.7 * cov(abs(inside * k) - 0.6) * (1.0 - lit) * step(dOut, 3.0)), c);
    }
    float yv = zones > 0.5 ? mix(97.0, 7.0, v) : mix(100.0, 2.0, v);
    if (zones > 0.5) {
        c = streak(q, -8.0, 44.0, u_red, k, c);                                    // hot end, above the top label as the photo
        c = streak(q, 101.0, 34.0, vec3(0.3, 0.55, 1.0), k, c);                    // cold end, along the glass's bottom
    } else {
        c = streak(q, 112.0, 50.0, u_red, k, c);                                   // reserve
    }
    c = streak(q, yv, 38.0, u_red, k, c);                                          // the level, across the glass only
    return c;
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 pm = vec2(u_size.x - p.x, p.y);        // the right half, mirrored into the left frame
    vec4 c = vec4(0.0, 0.0, 0.0, 1.0);           // black, as the M8

    // the two cards: the left one as laid out, the right one its mirror
    c = card(p, u_gaugeL.xy, 0.0, c);
    c = card(pm, vec2(u_size.x - u_gaugeR.x, u_gaugeR.y), 1.0, c);

    // centre line, bright caps at both ends
    if (abs(p.y - u_line.y) < 6.0) {
        c = over(vec4(0.62, 0.66, 0.73, 0.8 * cov(segD(p, u_line.xy, u_line.zy) - 1.6)), c);
        float l = segD(p, u_line.xy + vec2(6.0, 0.0), u_line.xy + vec2(u_line.w, 0.0)) - 2.0 - 1.2 * clamp((p.x - u_line.x) / u_line.w, 0.0, 1.0);
        float r = segD(p, u_line.zy - vec2(u_line.w, 0.0), u_line.zy - vec2(6.0, 0.0)) - 2.0 - 1.2 * clamp((u_line.z - p.x) / u_line.w, 0.0, 1.0);
        c = over(vec4(0.95, 0.96, 0.98, cov(min(l, r))), c);
    }

    c = tyreBlock(p, c);

    // the side dials, traced off the M8 photo: the glass crescent, the fuel one as laid out, the oil one its mirror
    c = gauge(p, u_gaugeL, 0.0, c);
    c = gauge(pm, vec4(u_size.x - u_gaugeR.x, u_gaugeR.yzw), 1.0, c);

    c = segbar(p, u_seg0, vec2(u_segLit.x, u_segMax.x), c);
    c = segbar(p, u_seg1, vec2(u_segLit.y, u_segMax.y), c);
    c = segbar(p, u_seg2, vec2(u_segLit.z, u_segMax.z), c);
    c = segbar(p, u_seg3, vec2(u_segLit.w, u_segMax.w), c);

    // tricolour mark: three slanted bars
    if (u_mark.z > 0.0) {
        vec2 m = (p - u_mark.xy) / u_mark.z;
        if (m.y > -1.0 && m.y < 21.0 && m.x > -2.0 && m.x < 60.0) {
            float lx = m.x - 7.0 * (1.0 - m.y / 20.0);
            float i = floor(lx / 16.0);
            float fx = lx - i * 16.0;
            float inside = cov((max(abs(fx - 6.5) - 6.5, abs(m.y - 10.0) - 10.0)) * u_mark.z);
            vec3 mc = i < 0.5 ? vec3(0.31, 0.71, 1.0) : (i < 1.5 ? vec3(0.17, 0.29, 0.78) : vec3(0.9, 0.13, 0.17));
            if (i >= 0.0 && i <= 2.0) c = over(vec4(mc, inside), c);
        }
    }
    gl_FragColor = c;
}
`;
const MTACH = `// The M theme's rev bar (GLSL ES 1.00), after the M8's: a bowed glass blade (the curve bends at u_geoA.z with a
// large roundness, so it reads as one arc), wide at 0 rpm and narrow at the top, with a bright silver outer
// edge and bright ticks running in from it every 1000 rpm. The part below the rpm is lit dim grey, a glowing red
// block rides the blade at the rpm (the M8's marker), an outlined grey foot block fills the bottom 20 px, orange dashes sit before
// the redline and a solid red line past it. Drawn as the left bar; u_side 1 mirrors it. v_uv (0,0) is the top-left.
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_side;
uniform vec4 u_geoA;      // y at 0 rpm, y at max, y of the bend, outer-edge x at the bend (layer px, left frame)
uniform vec3 u_geoB;      // slope above the bend, slope below it, bend roundness px
uniform vec3 u_wid;       // blade width at 0 rpm, at max, extra at the bend
uniform float u_ticks;    // max / 1000
uniform float u_value;    // 0..1
uniform float u_orange;   // 0..1, orange dashes from here
uniform float u_redFrom;  // 0..1, red dashes from here (the redline)
uniform float u_shiftNow;
uniform vec3 u_red;

float cov(float d) { return clamp(0.5 - d, 0.0, 1.0); }
vec4 over(vec4 top, vec4 under) {
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}
float segD(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
float sdRoundRect(vec2 p, vec2 halfSize, float radius) {
    vec2 q = abs(p) - (halfSize - vec2(radius));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}

void main() {
    vec2 p = v_uv * u_size;
    if (u_side > 0.0) p.x = u_size.x - p.x;
    float y0 = u_geoA.x, y8 = u_geoA.y, ym = u_geoA.z, xm = u_geoA.w;
    float dy = p.y - ym;
    float k = dy < 0.0 ? u_geoB.x : u_geoB.y;
    float sq = sqrt(dy * dy + u_geoB.z * u_geoB.z);
    float xo = xm + k * (sq - u_geoB.z);
    float slope = k * dy / sq;
    float d = (p.x - xo) / sqrt(1.0 + slope * slope);      // + = into the blade, towards the middle
    float t = (y0 - p.y) / (y0 - y8);
    float w = mix(u_wid.x, u_wid.y, clamp(t, 0.0, 1.0)) + u_wid.z * exp(-dy * dy / 22000.0);
    vec4 c = vec4(0.0);
    if (t >= 0.0 && t <= 1.0) {
        float inBand = clamp(d + 0.5, 0.0, 1.0) * clamp(w - d + 0.5, 0.0, 1.0);
        float across = clamp(d / w, 0.0, 1.0);
        float yn = y0 - u_value * (y0 - y8);
        vec4 g = vec4(0.62, 0.67, 0.74, mix(0.42, 0.06, across));          // empty glass (bright at the outer edge, as the M8's)
        if (p.y > yn) g = u_shiftNow > 0.5 ? vec4(u_red * 0.8, 0.6) : vec4(mix(vec3(0.86, 0.88, 0.92), vec3(0.6, 0.63, 0.68), across), mix(0.34, 0.22, across));
        // the foot: the bottom 20 px as an outlined grey block, as the M8 draws it
        if (p.y > y0 - 20.0) g = over(vec4(0.7, 0.72, 0.78, 0.22), g);
        g = over(vec4(0.9, 0.92, 0.95, 0.7 * cov(min(abs(p.y - (y0 - 19.0)), abs(p.y - (y0 - 1.5))) - 0.8)), g);
        // the marker: a red block at the rpm with a glow either side of it
        float dm = abs(p.y - yn);
        g = over(vec4(u_red, 0.5 * exp(-dm / 26.0)), g);
        g = over(vec4(mix(u_red, vec3(1.0, 0.45, 0.4), 0.35 * cov(dm - 5.0)), cov(dm - 14.0)), g);
        c = vec4(g.rgb, g.a * inBand);
        c = over(vec4(0.93, 0.95, 0.98, cov(abs(d) - 1.6)), c);               // outer edge
        c = over(vec4(1.0, 1.0, 1.0, 0.3 * cov(abs(d - 4.0) - 0.6)), c);       // its bevel
        c = over(vec4(0.66, 0.7, 0.76, 0.75 * cov(abs(d - w) - 0.8)), c);      // inner edge
        // BMW's warning marks: redline and amber dashes with 2 px rounded ends on every corner.
        float redY = y0 - u_redFrom * (y0 - y8);
        float redD = sdRoundRect(vec2(d - 8.5, p.y - 0.5 * (y8 + redY)),
                                 vec2(2.5, 0.5 * (redY - y8)), 2.0);
        float amberD = sdRoundRect(vec2(d - 8.5, mod(p.y, 20.0) - 3.5),
                                   vec2(2.5, 3.5), 2.0);
        if (t >= u_redFrom) {
            c = over(vec4(u_red, 0.95 * cov(redD)), c);
        } else if (t >= u_orange + 10.0 / (y0 - y8) && t < u_redFrom - 0.01) {
            c = over(vec4(1.0, 0.6, 0.1, 0.95 * cov(amberD)), c);
        }
    }
    // ticks every 1000 rpm: bright, from the outer edge 24 px into the glass, as the M8 draws them
    float kk = floor(t * u_ticks + 0.5);
    float yk = y0 - kk / u_ticks * (y0 - y8);
    if (kk >= 0.0 && kk <= u_ticks && d > -2.0 && d < 24.0) {
        float ty = abs(p.y - yk) - 1.5;
        c = over(vec4(0.93, 0.95, 0.98, cov(ty)), c);
    }
    gl_FragColor = c;
}
`;
const SDASH = `// The Sport theme in one cluster-render "effect" layer (GLSL ES 1.00), after BMW's Live Cockpit Sport view:
// a blue speed bracket left and a red rev bracket right (the left one mirrored). Each is a thin bright outer
// line, a band that fills from the bottom (white marker at the value), a dark gap and a thin inner line round a
// black middle: plain black, or BMW's map through a see-through rounded hole (u_hole; only the fuel and oil bars
// and the bottom strip draw over it). Two-tone fuel and oil bars inside the brackets, a blue / red strip at the bottom. v_uv (0,0) is
// the top-left. The backdrop is pure black: the car brightens dark tints (seen Nov 5 2026), so no dark panels.
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform vec2 u_size;
uniform vec4 u_geo;       // outer line: y at the top, y at the bend, y at the bottom, x at the bend (left side)
uniform vec3 u_k;         // x per y px above the bend, below it, bend roundness px
uniform float u_w;        // band width
uniform float u_inner;    // the inner line's distance from the outer line
uniform vec2 u_scale;     // y of the scale's 0 and of its top mark
uniform vec2 u_ticks;     // marks left (speed), right (rpm)
uniform float u_speed;    // 0..1 along the scale
uniform float u_rpm;      // 0..1
uniform float u_redFrom;  // 0..1 (the redline)
uniform float u_orange;   // 0..1, yellow marks from here to the redline
uniform float u_fuel;     // 0..1
uniform float u_oil;      // 0..1
uniform vec4 u_fuelSeg;   // full end x, y, empty end x, y
uniform vec4 u_oilSeg;
uniform vec4 u_hole;      // map window x, y, w, h, already inset (w 0 = none)
uniform float u_holeR;    // the hole's corner radius px
uniform vec4 u_strip;     // bottom strip: left end x, top y, height, slant px
uniform float u_topEnd;   // the top lines run from the bracket to this x (left; mirrored on the right)

const vec3 BLUE_LINE = vec3(0.36, 0.62, 1.0);
const vec3 BLUE_BAND = vec3(0.13, 0.3, 0.78);
const vec3 BLUE_LIT = vec3(0.62, 0.86, 1.0);
const vec3 BLUE_IN = vec3(0.2, 0.45, 0.98);
const vec3 RED_LINE = vec3(0.95, 0.12, 0.16);
const vec3 RED_BAND = vec3(0.33, 0.06, 0.1);
const vec3 RED_LIT = vec3(0.93, 0.1, 0.15);
const vec3 RED_IN = vec3(0.86, 0.08, 0.13);

float cov(float d) { return clamp(0.5 - d, 0.0, 1.0); }
vec4 over(vec4 top, vec4 under) {
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}
float segD(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0); return length(pa - ba * h); }
float segH(vec2 p, vec2 a, vec2 b) { vec2 ba = b - a; return clamp(dot(p - a, ba) / dot(ba, ba), 0.0, 1.0); }
float sdRoundRect(vec2 p, vec2 halfSize, float radius) {
    vec2 q = abs(p) - (halfSize - vec2(radius));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;
}

float outerX(float y) {
    float dy = y - u_geo.y;
    float k = dy < 0.0 ? u_k.x : u_k.y;
    return u_geo.w + k * (sqrt(dy * dy + u_k.z * u_k.z) - u_k.z);
}
float outerSlope(float y) {
    float dy = y - u_geo.y;
    float k = dy < 0.0 ? u_k.x : u_k.y;
    return k * dy / sqrt(dy * dy + u_k.z * u_k.z);
}
// px from the outer line, inwards (perpendicular)
float dIn(vec2 q) { return (q.x - outerX(q.y)) / sqrt(1.0 + outerSlope(q.y) * outerSlope(q.y)); }

// one bracket in the left frame (q mirrored for the right one)
vec4 bracket(vec2 q, float val, float redFrom, float orange, float ticks, vec3 line, vec3 band, vec3 lit, vec3 inner, vec4 c) {
    float d = dIn(q);
    float yTopI = u_geo.x + 8.0;                              // the inner line's top run
    float t = (u_scale.x - q.y) / (u_scale.x - u_scale.y);    // 0 at the scale's 0
    bool inY = q.y > u_geo.x + 5.0 && q.y < u_geo.z - 4.0;
    // the band: lit up to the value, white marker on top
    float inB = (inY ? 1.0 : 0.0) * cov(-(d - 5.0)) * cov(d - 5.0 - u_w);
    if (inB > 0.0) {
        vec3 col = band;
        float a = 0.96;
        if (t <= val) col = mix(lit, mix(lit, vec3(1.0), 0.25), clamp((d - 5.0) / u_w, 0.0, 1.0)) * mix(0.8, 1.0, clamp(t / max(val, 0.01), 0.0, 1.0));
        c = over(vec4(col, a * inB), c);
        float yv = u_scale.x - val * (u_scale.x - u_scale.y);
        if (val > 0.002) c = over(vec4(1.0, 1.0, 1.0, inB * cov(abs(q.y - yv) - 2.0)), c);
        // marks at every label, on the band's outer half
        float kk = floor(t * ticks + 0.5);
        float yk = u_scale.x - kk / ticks * (u_scale.x - u_scale.y);
        if (kk >= 0.0 && kk <= ticks && d > 7.0 && d < 19.0) c = over(vec4(line, 0.9 * cov(abs(q.y - yk) - 1.2)), c);
        // Redline and amber pre-warning marks: rounded 2 px corners, matching the analog E39 dial.
        if (redFrom < 1.5) {
            float redY = u_scale.x - redFrom * (u_scale.x - u_scale.y);
            float redD = sdRoundRect(vec2(d - 10.5, q.y - 0.5 * (u_scale.y + redY)),
                                     vec2(2.5, 0.5 * (redY - u_scale.y)), 2.0);
            float amberD = sdRoundRect(vec2(d - 10.5, mod(q.y, 16.0) - 3.5),
                                       vec2(2.5, 3.5), 2.0);
            if (t >= redFrom && t <= 1.02) c = over(vec4(1.0, 0.2, 0.2, cov(redD)), c);
            else if (t >= orange + 10.0 / (u_scale.x - u_scale.y) && t < redFrom) c = over(vec4(1.0, 0.85, 0.1, cov(amberD)), c);
        }
    }
    // the outer line, its top run and its bottom run
    float o = inY || abs(q.y - u_geo.x) < 6.0 || abs(q.y - u_geo.z) < 6.0 ? cov(abs(d - 1.0) - 1.8) : 0.0;
    vec2 tl = vec2(outerX(u_geo.x), u_geo.x), bl = vec2(outerX(u_geo.z), u_geo.z);
    o = max(o, cov(segD(q, tl, vec2(u_topEnd, u_geo.x)) - 2.2));
    o = max(o, cov(segD(q, bl, bl + vec2(u_inner + 40.0, 0.0)) - 2.2));
    c = over(vec4(line, 0.35 * exp(-abs(d) / 5.0) * (inY ? 1.0 : 0.0) * step(d, 0.0)), c);
    c = over(vec4(line, o), c);
    // the inner line: down the bracket from its top run to the bottom
    float il = (q.y > yTopI && q.y < u_geo.z - 6.0) ? cov(abs(d - u_inner) - 1.6) : 0.0;
    float xi = outerX(yTopI) + u_inner * sqrt(1.0 + outerSlope(yTopI) * outerSlope(yTopI));
    il = max(il, cov(segD(q, vec2(xi, yTopI), vec2(u_topEnd - 14.0, yTopI)) - 1.6));
    c = over(vec4(inner, 0.95 * il), c);
    return c;
}

// a two-tone slanted bar from the empty end b to the full end a, with a thin rail beside it
vec4 bar(vec2 p, vec4 s, float val, float zones, vec4 c) {
    vec2 a = s.xy, b = s.zw;
    float h = 1.0 - segH(p, a, b);
    vec2 dir = normalize(a - b), nrm = vec2(-dir.y, dir.x);
    float side = dot(p - b, nrm);
    float along = segD(p, a, b);
    if (along > 26.0) return c;
    float body = cov(abs(side) - 7.0) * cov(segD(p, a, b) - 7.5);
    vec3 col = vec3(0.92, 0.94, 0.97);
    if (zones > 0.5 && h > 0.88) col = vec3(1.0, 0.2, 0.22);
    if (zones > 0.5 && h < 0.1) col = vec3(0.25, 0.5, 1.0);
    c = over(vec4(0.36, 0.38, 0.44, 0.9 * body), c);
    c = over(vec4(col, body * step(h, val) * step(0.001, val)), c);
    c = over(vec4(0.5, 0.52, 0.58, 0.8 * cov(abs(side + 12.0) - 1.0) * cov(segD(p, a, b) - 13.0)), c);
    return c;
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 pm = vec2(u_size.x - p.x, p.y);
    vec4 c = vec4(0.0, 0.0, 0.0, 1.0);

    c = bracket(p, u_speed, 2.0, 2.0, u_ticks.x, BLUE_LINE, BLUE_BAND, BLUE_LIT, BLUE_IN, c);
    c = bracket(pm, u_rpm, u_redFrom, u_orange, u_ticks.y, RED_LINE, RED_BAND, RED_LIT, RED_IN, c);
    // the map window: a rounded hole cut out of the backdrop and brackets, so BMW's map shows clean; the fuel and
    // oil bars and the bottom strip draw over it, as BMW's own Sport view lays them beside the map
    if (u_hole.z > 0.0) {
        vec2 hs = u_hole.zw * 0.5;
        vec2 q = abs(p - (u_hole.xy + hs)) - (hs - vec2(u_holeR));
        float hd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - u_holeR;
        c.a *= clamp(hd + 0.5, 0.0, 1.0);
    }
    c = bar(p, u_fuelSeg, u_fuel, 0.0, c);
    c = bar(p, u_oilSeg, u_oil, 1.0, c);
    // the bottom line between the brackets
    if (abs(p.y - u_geo.z) < 3.0 && abs(p.x - u_size.x * 0.5) < u_size.x * 0.5 - outerX(u_geo.z))
        c = over(vec4(mix(BLUE_LINE, RED_LINE, step(u_size.x * 0.5, p.x)) * 0.8, cov(abs(p.y - u_geo.z) - 1.2)), c);

    // bottom strip: slanted ends, blue left of the middle, red right, thin dividers
    float sy = p.y - u_strip.y;
    if (sy > -2.0 && sy < u_strip.z + 2.0) {
        float xl = u_strip.x + (u_strip.z - sy) / u_strip.z * u_strip.w;     // left end leans in at the top
        float dx = abs(p.x - u_size.x * 0.5), xe = u_size.x * 0.5 - xl;
        float inside = cov(dx - xe) * cov(-sy) * cov(sy - u_strip.z);
        float f = dx / xe;
        vec3 sc = p.x < u_size.x * 0.5 ? mix(vec3(0.06, 0.2, 0.62), vec3(0.15, 0.36, 0.92), f) : mix(vec3(0.4, 0.05, 0.1), vec3(0.85, 0.1, 0.16), f);
        c = over(vec4(sc, 0.95 * inside), c);
        float div = cov(abs(mod(p.x - (u_strip.z - sy) * 0.45, 150.0) - 75.0) - 73.8);
        c = over(vec4(0.02, 0.03, 0.08, 0.5 * inside * div), c);
        c = over(vec4(1.0, 1.0, 1.0, 0.25 * inside * cov(abs(sy) - 1.0)), c);
    }
    gl_FragColor = c;
}
`;


const ATEXT = `// Atlas text for a cluster-render "effect" layer (GLSL ES 1.00): u_cells equal cells across the layer, each
// showing one glyph of the R8 glyph atlas bound to u_font (u_grid.x columns by u_grid.y rows of cells), picked
// by the codes in u_text (32 codes, 4 to a vec4; below 0 = empty). A new value is one uniform message, no
// pixels. After robertnisipeanu/idrive-apps js/showcase.js (TEXT_FS). v_uv (0,0) is the top-left.
precision highp float;
varying vec2 v_uv;
uniform sampler2D u_font;
uniform vec4 u_text[8];
uniform float u_cells;
uniform vec2 u_grid;
uniform vec4 u_color;

float code(float cell) {
    float slot = floor(cell / 4.0), lane = cell - slot * 4.0;
    vec4 v = u_text[0];
    for (int i = 1; i < 8; i++) if (float(i) == slot) v = u_text[i];
    return lane < 0.5 ? v.x : lane < 1.5 ? v.y : lane < 2.5 ? v.z : v.w;
}

void main() {
    float x = v_uv.x * u_cells;
    float c = code(floor(x));
    float col = mod(c, u_grid.x), row = floor(c / u_grid.x);
    vec2 uv = vec2((col + fract(x)) / u_grid.x, (row + v_uv.y) / u_grid.y);
    float ink = c < 0.0 ? 0.0 : texture2D(u_font, uv).r;
    gl_FragColor = vec4(u_color.rgb, u_color.a * ink);
}
`;

// ============================================================================
// Modular BMW E39 M5 V2 (Day & Night) GLSL ES 1.00 shaders for iDrive 7 KOMBI.
//
// Each element lives in its own compact bounding-box layer with:
//   - zero `for` loops (prevents RAMSES 19 / KOMBI GPU compiler & watchdog hangs)
//   - zero `pow()` calls (avoids GLSL ES 1.00 `pow(0.0, y)` NaN / UB)
//   - safe normalization (avoids `normalize(vec2(0.0))` NaN)
//   - small per-shader source size (2–6 KB vs 54 KB monolithic uber-shader)
// ============================================================================

const E39_PREC = `#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
`;

const E39_COMMON = `const float PI = 3.14159265359;
const float D2R = 3.14159265359 / 180.0;
#define MARK_COL mix(vec3(0.937, 0.863, 0.761), vec3(1.0, 0.749, 0.388), u_night)
#define GLOW_COL vec3(1.0, 0.478, 0.063)

float cov(float d) { return clamp(0.5 - d, 0.0, 1.0); }
vec4 over(vec4 top, vec4 under) {
    float a = top.a + under.a * (1.0 - top.a);
    if (a <= 0.0) return vec4(0.0);
    return vec4((top.rgb * top.a + under.rgb * under.a * (1.0 - top.a)) / a, a);
}
float segD(vec2 p, vec2 a, vec2 b) {
    vec2 pa = p - a, ba = b - a;
    float denom = max(dot(ba, ba), 0.0001);
    float h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
    return length(pa - ba * h);
}
float sdRoundBox(vec2 p, vec4 b, float r) {
    vec2 hs = b.zw * 0.5;
    vec2 q = abs(p - (b.xy + hs)) - (hs - vec2(r));
    return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
`;

const E39_HASH = `float hash12(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}
`;

const E39_MARKS = `float cwAngleDeg(vec2 q) {
    return atan(q.x, -q.y) * 180.0 / PI;
}
vec4 addMark(float d, vec4 c) {
    if (d > 6.5) return c;
    if (u_night > 0.5) {
        c = over(vec4(GLOW_COL, 0.42 * exp(-max(d, 0.0) / 2.6)), c);
        c = over(vec4(MARK_COL, cov(d)), c);
    } else {
        c = over(vec4(0.0, 0.0, 0.0, 0.35 * exp(-max(d - 0.4, 0.0) / 1.4)), c);
        c = over(vec4(MARK_COL, cov(d)), c);
    }
    return c;
}
vec4 addScaleMark(float d, float effectScale, vec4 c) {
    if (d > 14.0 * effectScale) return c;
    if (u_night > 0.5) {
        float glowD = max(d, 0.0);
        float glowA = 0.22 * exp(-glowD / (4.8 * effectScale))
                    * (1.0 - smoothstep(8.0 * effectScale, 14.0 * effectScale, glowD));
        c = over(vec4(1.0, 0.478, 0.094, glowA), c);
        float outlineA = (1.0 - smoothstep(0.0, 3.0 * effectScale, d)) * step(0.0, d) * 0.62;
        c = over(vec4(vec3(0.30, 0.105, 0.045), outlineA), c);
        c = over(vec4(MARK_COL, cov(d)), c);
    } else {
        c = over(vec4(0.0, 0.0, 0.0, 0.35 * exp(-max(d - 0.4, 0.0) / 1.4)), c);
        c = over(vec4(MARK_COL, cov(d)), c);
    }
    return c;
}
float tickDist(vec2 q, float angDeg, float r0, float r1, float hw) {
    float a = angDeg * D2R;
    vec2 dir = vec2(sin(a), -cos(a));
    vec2 nrm = vec2(-dir.y, dir.x);
    float al = dot(q, dir);
    float sd = abs(dot(q, nrm));
    return max(sd - hw, max(r0 - al, al - r1));
}
float tickDistInnerRound(vec2 q, float angDeg, float r0, float r1, float hw) {
    float a = angDeg * D2R;
    vec2 dir = vec2(sin(a), -cos(a));
    vec2 nrm = vec2(-dir.y, dir.x);
    float al = dot(q, dir);
    float sd = abs(dot(q, nrm));
    float innerCap = length(vec2(max(r0 + hw - al, 0.0), dot(q, nrm))) - hw;
    float sideAndOuter = max(sd - hw, al - r1);
    return max(innerCap, sideAndOuter);
}
float dotDist(vec2 q, float angDeg, float r, float rad) {
    float a = angDeg * D2R;
    vec2 pt = vec2(sin(a), -cos(a)) * r;
    return length(q - pt) - rad;
}
`;

const E39_RING_SMALL = `vec4 drawSmallRingAndFace(vec2 p, vec2 center, float R, vec4 c) {
    vec2 q = p - center;
    float r = length(q);
    if (r > R + 18.0) return c;
    float ringIn = 0.925;
    float rf = R * (ringIn - 0.012);
    if (r >= rf - 0.5) {
        float rs = length(q - vec2(0.0, 5.0));
        if (rs < R * 1.012 + 14.0) {
            c = over(vec4(0.0, 0.0, 0.0, 0.82 * exp(-max(rs - R * 1.005, 0.0) / 5.5)), c);
        }
        if (r > R + 1.0) return c;
    }
    if (r <= rf + 1.0) {
        float t = clamp(length(q - vec2(-R * 0.05, R * 0.15)) / rf, 0.0, 1.0);
        vec3 f0 = mix(vec3(0.337, 0.376, 0.439), vec3(0.165, 0.082, 0.035), u_night);
        vec3 f1 = mix(vec3(0.282, 0.318, 0.373), vec3(0.082, 0.043, 0.024), u_night);
        vec3 f2 = mix(vec3(0.200, 0.227, 0.271), vec3(0.031, 0.020, 0.016), u_night);
        vec3 fCol = t < 0.62 ? mix(f0, f1, t / 0.62) : mix(f1, f2, (t - 0.62) / 0.38);
        float gr = (hash12(floor(p)) - 0.5) * mix(0.055, 0.025, u_night);
        fCol = clamp(fCol + vec3(gr), 0.0, 1.0);
        float rSh = length(q - vec2(0.0, R * 0.035));
        float sh = smoothstep(rf * 0.86, rf * 1.02, rSh);
        fCol = mix(fCol, vec3(0.0), sh * mix(0.62, 0.80, u_night));
        if (u_night > 0.5) {
            float nh1 = clamp(1.0 - (r - R * 0.10) / (R * 0.42), 0.0, 1.0);
            fCol += vec3(1.0, 0.47, 0.12) * (0.28 * nh1 * nh1);
            float nh2 = 1.0 - abs(r - R * 0.75) / (R * 0.20);
            if (nh2 > 0.0) fCol += vec3(1.0, 0.43, 0.08) * (0.10 * nh2);
        }
        c = over(vec4(fCol, cov(r - rf)), c);
    }
    if (r >= rf - 1.0 && r <= R * ringIn + 1.0) {
        vec3 colCollar = mix(vec3(0.055, 0.059, 0.071), vec3(0.020, 0.012, 0.012), u_night);
        c = over(vec4(colCollar, cov(max(rf - r, r - R * ringIn))), c);
    }
    if (r >= R * ringIn - 1.0) {
        float ang = atan(q.y, q.x) + PI * 0.75;
        float w = 0.5 + 0.32 * cos(ang * 2.0) + 0.18 * sin(ang * 3.0 - 0.7);
        vec3 rLight = mix(vec3(0.933, 0.945, 0.961), vec3(0.227, 0.165, 0.118), u_night);
        vec3 rDark  = mix(vec3(0.549, 0.569, 0.612), vec3(0.078, 0.055, 0.039), u_night);
        vec3 rCol = mix(rDark, rLight, clamp(w, 0.0, 1.0));
        float u = clamp((r - R * ringIn) / (R * (1.0 - ringIn)), 0.0, 1.0);
        float inSh = clamp(1.0 - u / 0.22, 0.0, 1.0) * 0.55;
        float outSh = clamp((u - 0.80) / 0.20, 0.0, 1.0) * 0.60;
        float ridge = max(0.0, 1.0 - abs(u - 0.55) / 0.25) * 0.20;
        rCol = mix(rCol + vec3(ridge), vec3(0.0), max(inSh, outSh));
        c = over(vec4(rCol, cov(max(R * ringIn - r, r - R))), c);
        if (u_night > 0.5) {
            float dRef = abs(r - R * (ringIn + 0.012)) - R * 0.006;
            if (dRef < 3.5) {
                float dash = smoothstep(-0.2, 0.3, sin(atan(q.y, q.x) * 36.0));
                c = over(vec4(1.0, 0.588, 0.196, 0.48 * dash * exp(-max(dRef, 0.0) / 1.5)), c);
            }
        }
    }
    return c;
}
`;

const E39_RING_BIG = `vec4 drawBigRingAndFace(vec2 p, vec2 center, float R, vec4 c) {
    vec2 q = p - center;
    float r = length(q);
    if (r > R + 18.0) return c;
    float ringIn = 0.953;
    float rf = R * (ringIn - 0.012);
    if (r >= rf - 0.5) {
        float rs = length(q - vec2(0.0, 5.0));
        if (rs < R * 1.012 + 14.0) {
            c = over(vec4(0.0, 0.0, 0.0, 0.82 * exp(-max(rs - R * 1.005, 0.0) / 5.5)), c);
        }
        if (r > R + 1.0) return c;
    }
    if (r <= rf + 1.0) {
        float t = clamp(length(q - vec2(-R * 0.05, R * 0.15)) / rf, 0.0, 1.0);
        vec3 f0 = mix(vec3(0.337, 0.376, 0.439), vec3(0.165, 0.082, 0.035), u_night);
        vec3 f1 = mix(vec3(0.282, 0.318, 0.373), vec3(0.082, 0.043, 0.024), u_night);
        vec3 f2 = mix(vec3(0.200, 0.227, 0.271), vec3(0.031, 0.020, 0.016), u_night);
        vec3 fCol = t < 0.62 ? mix(f0, f1, t / 0.62) : mix(f1, f2, (t - 0.62) / 0.38);
        float gr = (hash12(floor(p)) - 0.5) * mix(0.055, 0.025, u_night);
        fCol = clamp(fCol + vec3(gr), 0.0, 1.0);
        float rSh = length(q - vec2(0.0, R * 0.035));
        float sh = smoothstep(rf * 0.86, rf * 1.02, rSh);
        fCol = mix(fCol, vec3(0.0), sh * mix(0.62, 0.80, u_night));
        if (u_night > 0.5) {
            float nh1 = clamp(1.0 - (r - R * 0.10) / (R * 0.42), 0.0, 1.0);
            fCol += vec3(1.0, 0.47, 0.12) * (0.28 * nh1 * nh1);
            float nh2 = 1.0 - abs(r - R * 0.75) / (R * 0.20);
            if (nh2 > 0.0) fCol += vec3(1.0, 0.43, 0.08) * (0.10 * nh2);
        }
        c = over(vec4(fCol, cov(r - rf)), c);
    }
    if (r >= rf - 1.0 && r <= R * ringIn + 1.0) {
        vec3 colCollar = mix(vec3(0.055, 0.059, 0.071), vec3(0.020, 0.012, 0.012), u_night);
        c = over(vec4(colCollar, cov(max(rf - r, r - R * ringIn))), c);
    }
    if (r >= R * ringIn - 1.0) {
        float ang = atan(q.y, q.x) + PI * 0.75;
        float w = 0.5 + 0.32 * cos(ang * 2.0) + 0.18 * sin(ang * 3.0 - 0.7);
        vec3 rLight = vec3(0.227, 0.165, 0.118);
        vec3 rDark  = vec3(0.078, 0.055, 0.039);
        if (u_night < 0.5) {
            w = 0.5 + 0.29 * cos(ang * 2.0) + 0.17 * sin(ang * 3.0 - 0.7) + 0.12 * cos(ang * 5.0 + 0.35);
            rLight = vec3(0.805, 0.825, 0.855);
            rDark  = vec3(0.285, 0.315, 0.365);
        }
        vec3 rCol = mix(rDark, rLight, clamp(w, 0.0, 1.0));
        float u = clamp((r - R * ringIn) / (R * (1.0 - ringIn)), 0.0, 1.0);
        float inSh = clamp(1.0 - u / 0.22, 0.0, 1.0) * 0.55;
        float outSh = clamp((u - 0.80) / 0.20, 0.0, 1.0) * 0.60;
        float ridge = max(0.0, 1.0 - abs(u - 0.55) / 0.25) * 0.20;
        if (u_night < 0.5) {
            inSh = clamp(1.0 - u / 0.21, 0.0, 1.0) * 0.58;
            outSh = clamp((u - 0.83) / 0.17, 0.0, 1.0) * 0.62;
            ridge = max(0.0, 1.0 - abs(u - 0.52) / 0.23) * 0.23;
            float grain = (hash12(floor(p * 1.35)) - 0.5) * 0.105;
            vec2 tang = vec2(-q.y, q.x) / max(r, 0.001);
            float brush = sin(dot(p, tang) * 0.72 + ang * 2.0) * 0.018;
            float texMask = smoothstep(0.02, 0.12, u) * (1.0 - smoothstep(0.88, 0.99, u));
            rCol += vec3(grain + brush) * texMask;
            float ugc = max(0.0, cos(ang - 0.42));
            float ug2 = ugc * ugc, ug4 = ug2 * ug2, ug8 = ug4 * ug4;
            float upperGlint = ug8 * ug4 * ug2 * ugc;
            float lgc = max(0.0, cos(ang - 3.05));
            float lg2 = lgc * lgc, lg4 = lg2 * lg2, lg8 = lg4 * lg4;
            float lowerGlint = lg8 * lgc;
            float ridgeMask = smoothstep(0.22, 0.39, u) * (1.0 - smoothstep(0.65, 0.79, u));
            rCol += vec3(0.075, 0.080, 0.090) * upperGlint * ridgeMask;
            rCol += vec3(0.035, 0.040, 0.048) * lowerGlint * ridgeMask;
            float innerLip = 1.0 - smoothstep(0.035, 0.085, u);
            float outerLip = smoothstep(0.88, 0.96, u) * (1.0 - smoothstep(0.975, 1.0, u));
            rCol += vec3(0.055, 0.060, 0.070) * innerLip + vec3(0.070, 0.075, 0.085) * outerLip;
        }
        rCol = mix(rCol + vec3(ridge), vec3(0.0), max(inSh, outSh));
        c = over(vec4(rCol, cov(max(R * ringIn - r, r - R))), c);
        if (u_night > 0.5) {
            float dRef = abs(r - R * (ringIn + 0.012)) - R * 0.006;
            if (dRef < 3.5) {
                float dash = smoothstep(-0.2, 0.3, sin(atan(q.y, q.x) * 36.0));
                c = over(vec4(1.0, 0.588, 0.196, 0.48 * dash * exp(-max(dRef, 0.0) / 1.5)), c);
            }
        }
    }
    return c;
}
`;

const E39_THERMO = `float sdThermo(vec2 p, vec2 ctr, float h, bool waves) {
    float u = h / 10.0;
    vec2 q = (p - ctr) / u;
    if (abs(q.x) > 9.0 || abs(q.y) > 8.0) return 10.0;
    float d = segD(q, vec2(0.0, -5.2), vec2(0.0, 2.6)) - 0.75;
    d = min(d, length(q - vec2(0.0, 3.6)) - 1.55);
    d = min(d, segD(q, vec2(0.4, -4.5), vec2(3.6, -4.5)) - 0.58);
    d = min(d, segD(q, vec2(0.4, -2.5), vec2(3.6, -2.5)) - 0.58);
    d = min(d, segD(q, vec2(0.4, -0.5), vec2(3.6, -0.5)) - 0.58);
    if (waves) {
        if (abs(q.x) >= 2.2 && abs(q.x) <= 7.2) {
            float wy1 = 3.1 + 0.45 * sin((abs(q.x) - 2.2) * 1.3);
            d = min(d, abs(q.y - wy1) - 0.52);
        }
        if (abs(q.x) <= 5.4) {
            float wy2 = 5.9 + 0.45 * sin(q.x * 1.2);
            d = min(d, abs(q.y - wy2) - 0.52);
        }
    }
    return d * u;
}
`;

// 1. Static full-width matte panel backdrop (1920x646, y <= STRIP_Y, 0 Hz updates, 0 loops).
const E39PANEL = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
` + E39_COMMON + `
vec4 drawTurnArrow(vec2 p, vec2 ctr, float dirSign, vec3 slotCol, float ghostA, vec4 c) {
    vec2 ap = p - ctr;
    ap.x *= dirSign;
    if (abs(ap.x) >= 38.0 || abs(ap.y) >= 34.0) return c;
    float dStem = sdRoundBox(ap, vec4(-19.0, -12.0, 23.0, 24.0), 1.2);
    float dHead = max(max(4.0 - ap.x, (ap.x - ap.y - 29.0) * 0.70710678), (ap.x + ap.y - 29.0) * 0.70710678);
    float backingD = min(dStem, dHead) - 8.0;
    c = over(vec4(slotCol, cov(backingD)), c);
    float innerShadow = 0.42 * exp(-max(-backingD, 0.0) / 3.5) * cov(backingD);
    c = over(vec4(vec3(0.075, 0.078, 0.085), innerShadow), c);
    float dArrow = min(
        min(segD(ap, vec2(-19.0, -12.0), vec2(4.0, -12.0)),
            segD(ap, vec2(4.0, -12.0), vec2(4.0, -25.0))),
        min(segD(ap, vec2(4.0, -25.0), vec2(29.0, 0.0)),
            min(segD(ap, vec2(29.0, 0.0), vec2(4.0, 25.0)),
                min(segD(ap, vec2(4.0, 25.0), vec2(4.0, 12.0)),
                    min(segD(ap, vec2(4.0, 12.0), vec2(-19.0, 12.0)),
                        segD(ap, vec2(-19.0, 12.0), vec2(-19.0, -12.0))))))
    ) - 2.2;
    float arrowBackingD = dArrow - 2.0;
    c = over(vec4(slotCol, cov(arrowBackingD)), c);
    float arrowInnerShadow = 0.42 * exp(-max(-arrowBackingD, 0.0) / 3.5) * cov(arrowBackingD);
    c = over(vec4(vec3(0.075, 0.078, 0.085), arrowInnerShadow), c);
    return over(vec4(1.0, 1.0, 1.0, ghostA * cov(dArrow)), c);
}

void main() {
    vec2 p = v_uv * u_size;
    float gy = clamp((p.y - 43.0) / 603.0, 0.0, 1.0);
    vec3 p0 = mix(vec3(0.086, 0.094, 0.110), vec3(0.035, 0.027, 0.024), u_night);
    vec3 p1 = mix(vec3(0.059, 0.063, 0.075), vec3(0.020, 0.016, 0.016), u_night);
    vec4 c = vec4(mix(p1, p0, 1.0 - abs(gy - 0.55) * 1.8), 1.0);

    // Horizontal display strip divider line (y = 538)
    if (p.x >= 110.0 && p.x <= 1810.0 && abs(p.y - 538.0) < 1.5) {
        c = over(vec4(mix(vec3(0.051, 0.055, 0.067), vec3(0.020, 0.016, 0.016), u_night), cov(abs(p.y - 538.0) - 0.8)), c);
    }

    // Recessed center indicator slots & circular reset pads
    vec3 slotCol = mix(vec3(0.055, 0.059, 0.071), vec3(0.020, 0.016, 0.016), u_night);
    if (p.x >= 796.0 && p.x <= 984.0) {
        if (p.y >= 106.0 && p.y <= 166.0) c = over(vec4(slotCol, cov(sdRoundBox(p, vec4(852.0, 110.0, 76.0, 52.0), 10.0))), c);
        if (p.y >= 452.0 && p.y <= 512.0) c = over(vec4(slotCol, cov(sdRoundBox(p, vec4(800.0, 456.0, 180.0, 52.0), 8.0))), c);
    }
    if (p.y >= 462.0 && p.y <= 510.0) {
        if (abs(p.x - 392.0) < 24.0) c = over(vec4(slotCol, cov(length(p - vec2(392.0, 486.0)) - 21.0)), c);
        if (abs(p.x - 1388.0) < 24.0) c = over(vec4(slotCol, cov(length(p - vec2(1388.0, 486.0)) - 21.0)), c);
    }

    // Recessed inactive turn-arrow lenses
    if (p.y >= 188.0 && p.y <= 260.0) {
        float ghostA = mix(0.05, 0.02, u_night);
        c = drawTurnArrow(p, vec2(358.0, 224.0), -1.0, slotCol, ghostA, c);
        c = drawTurnArrow(p, vec2(1436.0, 224.0), 1.0, slotCol, ghostA, c);
    }

    // Subtle cover glass diagonal sheen
    float gLine = (p.x - 250.0) * 0.65 + (p.y - 80.0);
    if (gLine > 0.0 && gLine < 420.0) {
        float gAl = sin(gLine / 420.0 * PI) * mix(0.032, 0.010, u_night);
        c = over(vec4(mix(vec3(0.78, 0.84, 1.0), vec3(1.0, 0.78, 0.62), u_night), gAl), c);
    }
    gl_FragColor = c;
}
`;

// 2. Fuel dial face, metallic ring, scale marks, fuel-pump icon & reserve lamp (280x284 at 105,258).
const E39DIAL_FUEL = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform float u_fuelLow;
` + E39_COMMON + E39_HASH + E39_MARKS + E39_RING_SMALL + `
float sdPump(vec2 p, vec2 ctr, float h) {
    float u = h / 12.0;
    vec2 q = (p - ctr) / u;
    if (abs(q.x) > 8.5 || abs(q.y) > 8.0) return 10.0;
    float body = max(sdRoundBox(q, vec4(-4.6, -6.0, 7.4, 11.0), 0.8),
                     -sdRoundBox(q, vec4(-3.3, -4.7, 4.8, 3.6), 0.2));
    float base = sdRoundBox(q, vec4(-5.6, 5.0, 9.4, 1.2), 0.1);
    float hose = min(
        min(segD(q, vec2(2.8, -0.6), vec2(4.4, -0.6)), segD(q, vec2(4.4, -0.6), vec2(4.4, 3.8))),
        min(segD(q, vec2(4.4, 3.8), vec2(6.8, 3.8)),
            min(segD(q, vec2(6.8, 3.8), vec2(6.8, -2.6)), segD(q, vec2(6.8, -2.6), vec2(4.6, -5.0))))
    ) - 0.55;
    return min(min(body, base), hose) * u;
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 center = vec2(140.0, 140.0);
    float R = 118.0;
    vec2 q = p - center;
    if (dot(q, q) > (R + 18.0) * (R + 18.0)) { gl_FragColor = vec4(0.0); return; }
    vec4 c = drawSmallRingAndFace(p, center, R, vec4(0.0));
    vec2 pq = p - (center + vec2(0.0, R * 0.44));
    float dTicks = min(
        min(tickDist(pq, -54.0, R * 0.74, R * 0.88, R * 0.015),
            tickDist(pq,  54.0, R * 0.74, R * 0.88, R * 0.015)),
        tickDist(pq, 0.0, R * 0.80, R * 0.95, R * 0.015)
    );
    float dDots = min(dotDist(pq, -27.0, R * 0.88, R * 0.033),
                      dotDist(pq,  27.0, R * 0.88, R * 0.033));
    float dPump = sdPump(p, center + vec2(R * 0.02, -R * 0.16), R * 0.26);
    c = addScaleMark(dTicks, R * 0.030 / 8.56, c);
    c = addScaleMark(dDots, R * 0.030 / 8.56, c);
    c = addMark(dPump, c);

    vec2 resQ = q - vec2(-R * 0.63, R * 0.17);
    float resLen = length(resQ);
    float dRes = resLen - R * 0.095;
    if (dRes < 6.0) {
        if (u_fuelLow > 0.5) {
            vec3 rCol = vec3(1.0, 0.831, 0.0);
            c = over(vec4(rCol, 0.45 * exp(-max(dRes, 0.0) / 3.0)), c);
            c = over(vec4(rCol, cov(dRes)), c);
        } else {
            vec3 rOff = mix(vec3(0.105, 0.12, 0.145), vec3(0.008, 0.009, 0.011), u_night);
            c = over(vec4(rOff, mix(0.95, 0.85, u_night) * cov(dRes)), c);
            float rimFade = exp(-max(-dRes, 0.0) / 3.2) * (1.0 - smoothstep(0.0, 1.0, dRes));
            vec2 resDir = resQ / max(resLen, 0.001);
            float shadowSide = smoothstep(-0.35, 0.65, dot(resDir, vec2(0.5692, 0.8222)));
            c = over(vec4(vec3(0.0), rimFade * shadowSide * mix(0.34, 0.42, u_night)), c);
        }
    }
    gl_FragColor = c;
}
`;

// 3. Coolant dial face, metallic ring, blue/red zone arcs & thermo icon (278x284 at 1597,258; static 0 Hz).
const E39DIAL_COOLANT = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
` + E39_COMMON + E39_HASH + E39_MARKS + E39_RING_SMALL + E39_THERMO + `
float coolantZoneArc(float radius, float angle, float R, float aMin, float aMax) {
    float radialDist = abs(radius - (R * 0.80 + 1.5)) - (R * 0.070 + 0.5);
    float edgeDist = radius * sin((angle - aMax) * D2R);
    float startDist = radius * sin((aMin - angle) * D2R);
    float cornerRadius = 2.0;
    vec2 arcCorner = vec2(radialDist, max(edgeDist, startDist)) + vec2(cornerRadius);
    float dArc = min(max(arcCorner.x, arcCorner.y), 0.0) + length(max(arcCorner, vec2(0.0))) - cornerRadius;
    return max(dArc, radius - R * 0.90);
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 center = vec2(138.0, 140.0);
    float R = 118.0;
    vec2 q = p - center;
    if (dot(q, q) > (R + 18.0) * (R + 18.0)) { gl_FragColor = vec4(0.0); return; }
    vec4 c = drawSmallRingAndFace(p, center, R, vec4(0.0));
    vec2 pq = p - (center + vec2(0.0, R * 0.44));
    float radius = length(pq);
    float angle = atan(pq.x, -pq.y) / D2R;
    float dBlue = coolantZoneArc(radius, angle, R, -52.5, -40.5);
    if (dBlue < 1.0) c = over(vec4(0.145098, 0.588235, 0.854902, cov(dBlue)), c);
    float dRed = coolantZoneArc(radius, angle, R, 32.5, 52.5);
    if (dRed < 1.0) c = over(vec4(0.812, 0.239, 0.200, cov(dRed)), c);

    float dTicks = min(tickDist(pq, -54.5, R * 0.74, R * 0.88, R * 0.014),
                       tickDist(pq,  54.5, R * 0.74, R * 0.88, R * 0.014));
    float dDots = min(dotDist(pq, -18.0, R * 0.895, R * 0.033),
                      dotDist(pq,  18.0, R * 0.895, R * 0.033));
    float dThermo = sdThermo(p, center + vec2(-R * 0.02, -R * 0.065), R * 0.20, true);
    c = addScaleMark(dTicks, R * 0.028 / 8.56, c);
    c = addScaleMark(dDots, R * 0.028 / 8.56, c);
    c = addMark(dThermo, c);
    gl_FragColor = c;
}
`;

// 4. Speedometer dial face, machined bezel, 0..240 km/h scale & loop-free ///M emblem (468x472 at 391,61; static 0 Hz).
const E39DIAL_SPEED = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
` + E39_COMMON + E39_HASH + E39_MARKS + E39_RING_BIG + `
float edgeSD(vec2 p, vec2 a, vec2 b) {
    vec2 e = b - a;
    return ((p.x - a.x) * e.y - (p.y - a.y) * e.x) / max(length(e), 0.0001);
}
float sdQuad(vec2 p, vec2 a, vec2 b, vec2 c, vec2 d) {
    return max(max(edgeSD(p, a, b), edgeSD(p, b, c)), max(edgeSD(p, c, d), edgeSD(p, d, a)));
}
float sdTri(vec2 p, vec2 a, vec2 b, vec2 c) {
    return max(max(edgeSD(p, a, b), edgeSD(p, b, c)), edgeSD(p, c, a));
}
vec4 drawMStripe(vec2 p, float x0, float w, float y0, float y1, vec3 col, vec4 c) {
    float d = max(max(x0 - p.x, p.x - (x0 + w)), max(y0 - p.y, p.y - y1));
    return d < 1.0 ? over(vec4(col, cov(d)), c) : c;
}
vec4 drawMLogo(vec2 p, vec2 ctr, float h, vec4 c) {
    float sk = 0.42, w = h * 0.36, gap = h * 0.02;
    float y0 = ctr.y - h * 0.5, y1 = ctr.y + h * 0.5;
    if (p.y < y0 - 1.5 || p.y > y1 + 1.5) return c;
    float xStart = ctr.x - h * 1.42;
    if (p.x < xStart - 4.0 || p.x > xStart + h * 2.86) return c;
    float shift = sk * (y1 - p.y);
    c = drawMStripe(p, xStart + shift, w, y0, y1, vec3(0.055, 0.635, 0.808), c);
    c = drawMStripe(p, xStart + (w + gap) + shift, w, y0, y1, vec3(0.204, 0.157, 0.494), c);
    c = drawMStripe(p, xStart + 2.0 * (w + gap) + shift, w, y0, y1, vec3(0.890, 0.102, 0.157), c);
    vec2 mp = vec2((p.x - (xStart + h * 1.28)) / h, (p.y - y0) / h);
    if (mp.x >= -0.05 && mp.x <= 1.53 && mp.y >= -0.05 && mp.y <= 1.05) {
        float d1 = sdQuad(mp, vec2(0.00, 1.00), vec2(0.30, 0.00), vec2(0.49, 0.50), vec2(0.36, 1.00));
        float d2 = sdQuad(mp, vec2(0.30, 0.00), vec2(0.62, 0.00), vec2(0.68, 0.47), vec2(0.49, 0.50));
        float d3 = sdQuad(mp, vec2(0.49, 0.50), vec2(0.68, 0.47), vec2(0.84, 1.00), vec2(0.54, 1.00));
        float d4 = sdQuad(mp, vec2(0.68, 0.47), vec2(0.96, 0.00), vec2(1.25, 0.00), vec2(1.08, 0.50));
        float d5 = sdTri(mp, vec2(0.68, 0.47), vec2(1.08, 0.50), vec2(0.84, 1.00));
        float d6 = sdQuad(mp, vec2(1.25, 0.00), vec2(1.48, 1.00), vec2(1.12, 1.00), vec2(1.08, 0.50));
        float dM = min(min(min(d1, d2), min(d3, d4)), min(d5, d6)) * h;
        c = over(vec4(0.718, 0.729, 0.741, cov(dM)), c);
    }
    return c;
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 center = vec2(234.0, 234.0);
    float R = 214.0;
    vec2 q = p - center;
    float r = length(q);
    if (r > R + 18.0) { gl_FragColor = vec4(0.0); return; }
    vec4 c = drawBigRingAndFace(p, center, R, vec4(0.0));
    if (r > R * 0.715 && r < R * 0.90) {
        float ang = cwAngleDeg(q);
        float idx = clamp(floor(((ang + 128.0) * (240.0 / 261.0)) / 10.0 + 0.5), 0.0, 24.0);
        if (idx > 0.5) {
            float aTick = -128.0 + idx * 10.0 * (261.0 / 240.0);
            float dM = mod(idx, 2.0) < 0.5
                ? tickDistInnerRound(q, aTick, R * 0.77, R * 0.875, R * 0.0155)
                : dotDist(q, aTick, R * 0.77, R * 0.0185);
            c = addScaleMark(dM, R * 0.031 / 8.56, c);
        }
    }
    c = drawMLogo(p, center + vec2(0.0, R * 0.43), R * 0.092, c);
    gl_FragColor = c;
}
`;

// 5. Tachometer dial face, machined bezel, 0..5000 RPM scale, warning bands, 11 shift LEDs & oil sub-dial (468x472 at 921,61).
const E39DIAL_TACH = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform float u_ledCount;
` + E39_COMMON + E39_HASH + E39_MARKS + E39_RING_BIG + E39_THERMO + `
float rpmAngle(float rpm) {
    return -124.6 + (clamp(rpm, 0.0, 6000.0) / 5000.0) * 246.0;
}
float rpmFromAngle(float degrees) {
    return clamp((degrees + 124.6) / 246.0, 0.0, 1.0) * 5000.0;
}
float sdOilCan(vec2 p, vec2 ctr, float w) {
    float u = w / 20.0;
    vec2 q = (p - (ctr - vec2(10.0 * u, 4.0 * u))) / u;
    if (q.x < -1.0 || q.x > 22.0 || q.y < -1.5 || q.y > 9.5) return 10.0;
    float dBody = max(max(3.0 - q.y, q.y - 7.6), max(4.6 - q.x, q.x - 13.4));
    float dSpout = segD(q, vec2(12.5, 5.2), vec2(18.1, 1.4)) - 1.1;
    float dH1 = segD(q, vec2(4.6, 4.6), vec2(1.6, 3.2)) - 0.75;
    float dH2 = segD(q, vec2(1.6, 3.2), vec2(0.6, 4.6)) - 0.75;
    float dDrop = length(q - vec2(19.6, 4.6)) - 0.9;
    float dCap = segD(q, vec2(7.2, 0.4), vec2(11.8, 0.4)) - 0.75;
    return min(min(min(dBody, dSpout), min(dH1, dH2)), min(dDrop, dCap)) * u;
}
vec4 drawWarnBand(float r, float ang, float R, float a0, float a1, bool redZone, vec4 c) {
    float ro = R * 0.875;
    float th = R * 0.088;
    float aStart = a0 + (redZone ? 6.75 : 13.5) / (ro * D2R);
    float aEnd = a1 - (redZone ? 13.5 : 6.75) / (ro * D2R);
    float aMid = 0.5 * (aStart + aEnd);
    float halfArc = 0.5 * (aEnd - aStart) * D2R * ro;
    vec2 bandP = vec2((ang - aMid) * D2R * ro, r - (ro - th * 0.5 - 2.0));
    vec2 bandQ = abs(bandP) - (vec2(halfArc, th * 0.5) - vec2(2.0));
    float dZone = length(max(bandQ, 0.0)) + min(max(bandQ.x, bandQ.y), 0.0) - 2.0;
    vec2 coreQ = abs(bandP) - (vec2(max(halfArc - 5.0, 2.0), th * 0.24) - vec2(1.0));
    float dCore = length(max(coreQ, 0.0)) + min(max(coreQ.x, coreQ.y), 0.0) - 1.0;
    vec3 zoneCol = redZone ? vec3(1.0, 0.20, 0.17) : vec3(1.0, 0.64, 0.12);
    vec3 coreCol = redZone ? vec3(1.0, 0.48, 0.40) : mix(zoneCol, vec3(1.0, 0.86, 0.43), 0.28);
    if (u_night > 0.5) {
        if (dZone < 14.0) c = over(vec4(zoneCol, 0.40 * exp(-max(dZone, 0.0) / 3.4)), c);
        if (redZone && dCore < 14.0) c = over(vec4(coreCol, 0.33 * exp(-max(dCore, 0.0) / 3.8)), c);
    }
    if (dZone < 8.5) {
        c = over(vec4(zoneCol, 0.88 * cov(dZone)), c);
        if (redZone) c = over(vec4(coreCol, 0.29 * (1.0 - smoothstep(-5.0, 3.0, dCore))), c);
    }
    return c;
}

void main() {
    vec2 p = v_uv * u_size;
    vec2 center = vec2(234.0, 234.0);
    float R = 214.0;
    vec2 q = p - center;
    float r = length(q);
    if (r > R + 18.0) { gl_FragColor = vec4(0.0); return; }
    vec4 c = drawBigRingAndFace(p, center, R, vec4(0.0));
    float ang = cwAngleDeg(q);

    if (r > R * 0.70 && r < R * 0.90) {
        float k = clamp(floor(rpmFromAngle(ang) / 500.0 + 0.5), 0.0, 10.0);
        float rpmTick = k * 500.0;
        if (rpmTick < 4000.0) {
            float aTick = rpmAngle(rpmTick);
            float dM = mod(k, 2.0) < 0.5
                ? tickDistInnerRound(q, aTick, R * 0.77, R * 0.875, R * 0.0155)
                : dotDist(q, aTick, R * 0.768, R * 0.018);
            c = addScaleMark(dM, R * 0.031 / 8.56, c);
        }
    }

    float a4 = rpmAngle(4000.0), a45 = rpmAngle(4500.0), a5 = rpmAngle(5000.0);
    if (r > R * 0.72 && r < R * 0.94 && ang > a4 - 12.0) {
        c = drawWarnBand(r, ang, R, a4, a45, false, c);
        c = drawWarnBand(r, ang, R, a45, a5, true, c);
        float sc = R * 0.031 / 8.56;
        c = addScaleMark(tickDistInnerRound(q, a4, R * 0.768, R * 0.875, R * 0.0155), sc, c);
        c = addScaleMark(dotDist(q, a45, R * 0.768, R * 0.018), sc, c);
        c = addScaleMark(tickDistInnerRound(q, a5, R * 0.768, R * 0.875, R * 0.0155), sc, c);
    }

    // 11 shift LEDs (4100..5200 rpm), controlled by discrete integer u_ledCount (0..11)
    float ledR = R * 0.934 + 2.0;
    float ledTh = R * 0.026;
    if (r > ledR - ledTh - 15.0 && r < ledR + ledTh + R * 0.004 && ang > a4) {
        float tickSideAngle = asin(clamp((R * 0.0155) / ledR, 0.0, 0.999)) / D2R;
        float ledArcStart = rpmAngle(4100.0) - tickSideAngle;
        float ledArcEnd = a5 + tickSideAngle;
        float ledGapAngle = 3.0 / (ledR * D2R);
        float ledWidth = ((ledArcEnd - ledArcStart) - ledGapAngle * 8.0) / 9.0;
        float ledStep = ledWidth + ledGapAngle;
        float ledExtendedEnd = ledArcEnd + ledStep * 2.0;
        float ledMaskPad = 12.0 / (ledR * D2R);
        if (ang >= ledArcStart - ledMaskPad && ang <= ledExtendedEnd + ledMaskPad) {
            float ledIdx = floor(clamp((ang - ledArcStart) / ledStep, 0.0, 10.9999));
            float ledStart = ledArcStart + ledIdx * ledStep;
            float ledD = max(max(ledStart - ang, ang - (ledStart + ledWidth)) * D2R * ledR,
                             max(ledR - ledTh - r, r - ledR));
            bool ledGlowOn = ledIdx + 0.5 < u_ledCount;
            bool ledOn = ang >= ledArcStart && ang <= ledExtendedEnd && ledGlowOn;
            vec3 ledCol = ledIdx >= 5.5 ? vec3(1.0, 0.16, 0.10) : vec3(1.0, 0.72, 0.12);
            if (ledGlowOn) c = over(vec4(ledCol, 0.42 * exp(-max(ledD, 0.0) / 2.6)), c);
            c = over(vec4(ledCol, (ledOn ? 0.98 : 0.12) * cov(ledD)), c);
        }
    }

    // Oil temp sub-dial ticks, icons & stop pin
    vec2 oilC = center + vec2(0.0, R * 0.40);
    vec2 oq = p - oilC;
    if (dot(oq, oq) < (R * 0.62) * (R * 0.62)) {
        float dOilTicks = min(
            min(tickDist(oq, 237.0, R * 0.455, R * 0.555, R * 0.013),
                tickDist(oq, 123.0, R * 0.455, R * 0.555, R * 0.013)),
            tickDist(oq, 180.0, R * 0.405, R * 0.500, R * 0.013)
        );
        float dOilDots = min(dotDist(oq, 208.5, R * 0.425, R * 0.0185),
                             dotDist(oq, 151.5, R * 0.425, R * 0.0185));
        float dOilIcons = min(sdOilCan(p, oilC + vec2(-R * 0.085, R * 0.205), R * 0.17),
                              sdThermo(p, oilC + vec2(R * 0.118, R * 0.205), R * 0.085, false));
        float scOil = R * 0.026 / 8.56;
        c = addScaleMark(dOilTicks, scOil, c);
        c = addScaleMark(dOilDots, scOil, c);
        c = addMark(dOilIcons, c);
        vec2 pOPin = vec2(sin(244.0 * D2R), -cos(244.0 * D2R)) * (R * 0.36);
        c = over(vec4(0.027, 0.031, 0.039, cov(length(oq - pOPin) - R * 0.020)), c);
    }

    vec2 pTPin = vec2(sin(-131.1 * D2R), -cos(-131.1 * D2R)) * (R * 0.60);
    c = over(vec4(0.027, 0.031, 0.039, cov(length(q - pTPin) - R * 0.022)), c);
    gl_FragColor = c;
}
`;

// 6. Center dynamic indicator icons (180x402 at 800,108; transparent outside active bays).
const E39INDICATORS = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform vec4 u_ind;
uniform float u_flash;
` + E39_COMMON + E39_THERMO + `
void main() {
    vec2 gp = v_uv * u_size + vec2(800.0, 108.0);
    vec4 c = vec4(0.0);
    vec3 slotCol = mix(vec3(0.055, 0.059, 0.071), vec3(0.020, 0.016, 0.016), u_night);
    float ghostA = mix(0.05, 0.02, u_night);

    // Upper center slot (890, 132): shift-up chevron + M-Sport status bar
    vec2 sp = gp - vec2(890.0, 132.0);
    if (abs(sp.x) < 34.0 && abs(sp.y) < 24.0) {
        float dChv = min(segD(sp, vec2(-13.0, 3.0), vec2(0.0, -9.0)),
                         segD(sp, vec2(0.0, -9.0), vec2(13.0, 3.0))) - 2.2;
        float dBar = sdRoundBox(sp, vec4(-18.0, 9.0, 36.0, 5.0), 1.5);
        float shSt = u_ind.z;
        bool shOn = shSt >= 0.5 && (shSt < 1.5 || u_flash < 0.5);
        if (shOn) {
            vec3 shCol = shSt >= 1.5 ? vec3(1.0, 0.22, 0.16) : vec3(1.0, 0.78, 0.14);
            c = over(vec4(shCol, 0.50 * exp(-max(dChv, 0.0) / 3.0)), c);
            c = over(vec4(shCol, cov(dChv)), c);
        } else {
            float chvBackingD = dChv - 2.0;
            c = over(vec4(slotCol, cov(chvBackingD)), c);
            c = over(vec4(vec3(0.075, 0.078, 0.085), 0.42 * exp(-max(-chvBackingD, 0.0) / 3.5) * cov(chvBackingD)), c);
            c = over(vec4(1.0, 1.0, 1.0, ghostA * cov(dChv)), c);
        }
        if (u_ind.y >= 0.5) {
            vec3 spCol = vec3(0.45, 0.88, 0.28);
            c = over(vec4(spCol, 0.42 * exp(-max(dBar, 0.0) / 2.5)), c);
            c = over(vec4(spCol, cov(dBar)), c);
        } else {
            c = over(vec4(1.0, 1.0, 1.0, ghostA * cov(dBar)), c);
        }
        gl_FragColor = c;
        return;
    }

    if (gp.y < 458.0) { gl_FragColor = c; return; }

    // Lower center bay: Brake/G-Load (834, 482), DSC (890, 482), Oil/Temp (946, 482)
    vec2 bp = gp - vec2(834.0, 482.0);
    if (dot(bp, bp) < 400.0) {
        float dEx = min(segD(bp, vec2(0.0, -5.5), vec2(0.0, 1.5)) - 1.2, length(bp - vec2(0.0, 5.2)) - 1.3);
        float dBrk = min(abs(length(bp) - 11.5) - 1.2, dEx);
        if (u_ind.w >= 1.5) {
            vec3 bCol = vec3(1.0, 0.24, 0.18);
            c = over(vec4(bCol, 0.45 * exp(-max(dBrk, 0.0) / 2.6)), c);
            c = over(vec4(bCol, cov(dBrk)), c);
        } else {
            c = over(vec4(1.0, 1.0, 1.0, ghostA * cov(dBrk)), c);
        }
    }
    vec2 dp = gp - vec2(890.0, 482.0);
    if (dot(dp, dp) < 484.0) {
        float dC = abs(length(dp) - 16.5) - 1.3;
        float dT = min(min(segD(dp, vec2(0.0, -10.0), vec2(10.0, 7.0)),
                           segD(dp, vec2(10.0, 7.0), vec2(-10.0, 7.0))),
                       segD(dp, vec2(-10.0, 7.0), vec2(0.0, -10.0))) - 1.3;
        float dEx = min(segD(dp, vec2(0.0, -4.0), vec2(0.0, 1.5)) - 1.1, length(dp - vec2(0.0, 4.5)) - 1.1);
        float dDsc = min(dC, min(dT, dEx));
        if (u_ind.x >= 0.5) {
            vec3 dCol = vec3(1.0, 0.78, 0.12);
            c = over(vec4(dCol, 0.48 * exp(-max(dDsc, 0.0) / 2.8)), c);
            c = over(vec4(dCol, cov(dDsc)), c);
        } else {
            c = over(vec4(1.0, 1.0, 1.0, ghostA * cov(dDsc)), c);
        }
    }
    vec2 tp = gp - vec2(946.0, 482.0);
    if (dot(tp, tp) < 400.0) {
        float dTh = sdThermo(gp, vec2(946.0, 482.0), 16.0, true);
        if (u_ind.w >= 0.5 && u_ind.w < 1.5) {
            vec3 tCol = vec3(1.0, 0.62, 0.14);
            c = over(vec4(tCol, 0.44 * exp(-max(dTh, 0.0) / 2.5)), c);
            c = over(vec4(tCol, cov(dTh)), c);
        } else {
            c = over(vec4(1.0, 1.0, 1.0, ghostA * cov(dTh)), c);
        }
    }
    gl_FragColor = c;
}
`;

// 7. Bottom display strip: 4 squircle LCD windows, analytical 7-bar Service Interval, cell backdrops & gear highlight (1314x110 at 326,536; y <= 646).
const E39STRIP = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform vec2 u_svc;
uniform vec2 u_sel;
` + E39_COMMON + `
float sdSquircleBox(vec2 p, vec4 b, float r) {
    vec2 hs = b.zw * 0.5;
    vec2 q = abs(p - (b.xy + hs)) - (hs - vec2(r));
    vec2 outside = max(q, 0.0);
    vec2 o2 = outside * outside;
    float s4 = o2.x * o2.x + o2.y * o2.y;
    float corner = s4 > 0.0 ? sqrt(sqrt(s4)) : 0.0;
    return corner + min(max(q.x, q.y), 0.0) - r;
}
vec4 drawWin(vec2 p, vec4 rect, vec4 c) {
    if (p.x < rect.x - 14.0 || p.x > rect.x + rect.z + 14.0) return c;
    float d = sdSquircleBox(p, rect, 15.0);
    if (u_night > 0.5 && d < 28.0) {
        float glowA = exp(-max(d, 0.0) / 14.0) * (1.0 - smoothstep(0.0, 28.0, d)) * 0.055;
        c = over(vec4(1.0, 0.34, 0.16, glowA), c);
    }
    if (d > 2.0) return c;
    vec3 bg = mix(vec3(0.039, 0.031, 0.031), vec3(0.031, 0.016, 0.012), u_night);
    float cv = cov(d);
    c = over(vec4(bg, cv), c);
    if (u_night > 0.5) c = over(vec4(1.0, 0.29, 0.12, 0.0225 * cv), c);
    c = over(vec4(1.0, 1.0, 1.0, mix(0.05, 0.018, u_night) * cov(abs(d) - 0.6)), c);
    return c;
}

void main() {
    vec2 gp = v_uv * u_size + vec2(326.0, 536.0);
    vec4 c = vec4(0.0);
    c = drawWin(gp, vec4(338.0, 548.0, 226.0, 86.0), c);
    c = drawWin(gp, vec4(574.0, 548.0, 626.0, 86.0), c);
    c = drawWin(gp, vec4(1210.0, 548.0, 168.0, 86.0), c);
    c = drawWin(gp, vec4(1388.0, 548.0, 240.0, 86.0), c);

    // Service interval window (analytical 7-segment bar, 0 loops)
    if (gp.x >= 344.0 && gp.x <= 558.0 && gp.y >= 552.0 && gp.y <= 630.0) {
        float greenBars = floor(u_svc.x + 0.5);
        float dueState = floor(u_svc.y + 0.5);
        vec3 cellBg = vec3(0.88, 0.24, 0.14);
        float cellAl = dueState >= 0.5 ? mix(0.28, 0.34, u_night) : mix(0.08, 0.14, u_night);
        float dBgCells = min(
            min(sdRoundBox(gp, vec4(351.0, 556.0, 112.0, 13.0), 0.5),
                sdRoundBox(gp, vec4(351.0, 579.0, 34.0, 46.0), 0.5)),
            min(sdRoundBox(gp, vec4(389.0, 579.0, 164.0, 21.0), 0.5),
                sdRoundBox(gp, vec4(389.0, 604.0, 164.0, 21.0), 0.5))
        );
        c = over(vec4(cellBg, cellAl * cov(dBgCells)), c);

        if (gp.y <= 576.0 && gp.x >= 347.0 && gp.x <= 518.0) {
            float si = clamp(floor((gp.x - 349.0) / 23.5), 0.0, 6.0);
            float sx = 352.0 + si * 23.5;
            float dB = sdRoundBox(gp, vec4(sx, 557.0, 17.5, 11.5), 0.8);
            if (si < 4.5) {
                float dTop = segD(gp, vec2(sx, 554.5), vec2(sx + 17.5, 554.5)) - 0.95;
                if (si < 0.5) dTop = min(dTop, segD(gp, vec2(sx, 554.5), vec2(sx, 568.5)) - 0.95);
                c = over(vec4(1.0, 0.58, 0.25, 0.85 * cov(dTop)), c);
                if (si < greenBars - 0.1) {
                    vec3 gCol = vec3(0.498, 0.878, 0.290);
                    c = over(vec4(gCol, 0.38 * exp(-max(dB, 0.0) / 2.2)), c);
                    c = over(vec4(gCol, cov(dB)), c);
                }
            } else if (si < 5.5) {
                float dY = segD(gp, vec2(sx, 554.5), vec2(sx + 18.0, 554.5)) - 1.0;
                c = over(vec4(1.0, 0.824, 0.118, 0.88 * cov(dY)), c);
                if (dueState >= 0.5) {
                    vec3 yCol = vec3(1.0, 0.86, 0.28);
                    c = over(vec4(yCol, 0.52 * exp(-max(dB, 0.0) / 2.8)), c);
                    c = over(vec4(yCol, cov(dB)), c);
                } else {
                    c = over(vec4(0.24, 0.18, 0.05, 0.45 * cov(dB)), c);
                }
            } else {
                float dP = min(segD(gp, vec2(sx - 1.5, 554.5), vec2(sx + 17.5, 554.5)),
                               segD(gp, vec2(sx + 17.5, 554.5), vec2(sx + 17.5, 568.5))) - 1.0;
                c = over(vec4(1.0, 0.353, 0.627, 0.90 * cov(dP)), c);
                if (dueState >= 1.5) {
                    vec3 rCol = vec3(1.0, 0.38, 0.28);
                    c = over(vec4(rCol, 0.55 * exp(-max(dB, 0.0) / 2.8)), c);
                    c = over(vec4(rCol, cov(dB)), c);
                } else {
                    c = over(vec4(0.24, 0.07, 0.09, 0.45 * cov(dB)), c);
                }
            }
        }
        bool clkLit = dueState >= 0.5;
        vec3 gAmb = clkLit ? vec3(1.0, 0.58, 0.26) : vec3(1.0, 0.33, 0.14);
        float gAl = clkLit ? 0.95 : mix(0.16, 0.22, u_night);
        float lw = clkLit ? 1.15 : 0.9;
        float dBox = abs(sdRoundBox(gp, vec4(351.0, 579.0, 34.0, 46.0), 0.5)) - lw;
        vec2 clk = gp - vec2(368.0, 602.0);
        float dClk = min(abs(length(clk) - 10.0) - lw,
                         min(segD(clk, vec2(0.0, -6.5), vec2(0.0, 0.0)), segD(clk, vec2(0.0, 0.0), vec2(5.5, 0.0))) - lw);
        float dSym = min(dBox, dClk);
        if (clkLit && dSym < 4.5) c = over(vec4(1.0, 0.38, 0.10, 0.42 * exp(-max(dSym, 0.0) / 2.4)), c);
        c = over(vec4(gAmb, gAl * cov(dSym)), c);
    } else if (gp.x >= 580.0 && gp.x <= 1196.0 && gp.y >= 550.0 && gp.y <= 632.0) {
        float dCells = min(
            min(sdRoundBox(gp, vec4(602.0, 553.0, 108.0, 28.0), 1.0),
                sdRoundBox(gp, vec4(808.0, 553.0, 130.0, 28.0), 1.0)),
            min(sdRoundBox(gp, vec4(1042.0, 553.0, 126.0, 28.0), 1.0),
                sdRoundBox(gp, vec4(662.0, 591.0, 450.0, 38.0), 1.0))
        );
        c = over(vec4(1.0, 0.25, 0.10, mix(0.045, 0.15, u_night) * cov(dCells)), c);
    } else if (gp.x >= 1214.0 && gp.x <= 1374.0 && gp.y >= 550.0 && gp.y <= 632.0) {
        vec3 onCol = mix(vec3(1.0, 0.455, 0.282), vec3(1.0, 0.604, 0.353), u_night);
        float stg = floor(u_sel.x + 0.5);
        if (stg >= 0.0 && stg <= 6.0 && abs(stg - 4.0) > 0.2) {
            float dSel = sdRoundBox(gp, vec4(1232.0 + stg * 17.0, 555.0, 18.0, 26.0), 2.0);
            c = over(vec4(onCol, 0.45 * exp(-max(dSel, 0.0) / 3.2)), c);
            c = over(vec4(onCol, cov(dSel)), c);
        }
        float gr = floor(u_sel.y + 0.5);
        if (gr >= 1.0 && gr <= 8.0) {
            float dGr = sdRoundBox(gp, vec4(1224.0 + (gr - 1.0) * 17.0, 595.0, 18.0, 26.0), 2.0);
            c = over(vec4(onCol, 0.45 * exp(-max(dGr, 0.0) / 3.2)), c);
            c = over(vec4(onCol, cov(dGr)), c);
        }
    } else if (gp.x >= 1392.0 && gp.x <= 1624.0 && gp.y >= 550.0 && gp.y <= 632.0) {
        float dTCells = min(
            sdRoundBox(gp, vec4(1396.0, 554.0, 224.0, 27.0), 1.0),
            sdRoundBox(gp, vec4(1396.0, 592.0, 224.0, 34.0), 1.0)
        );
        c = over(vec4(1.0, 0.25, 0.10, mix(0.055, 0.16, u_night) * cov(dTCells)), c);
    }
    gl_FragColor = c;
}
`;

// Shared compact hub & needle helper for the 3 dial-bounded needle shaders (0 loops, 0 pow).
const E39_NEEDLE_CORE = E39_COMMON + E39_HASH + `
vec4 drawHub(vec2 q, float capR, vec4 c) {
    float r = length(q);
    if (r > capR + 7.0) return c;
    float shadowD = length(q - vec2(0.0, 3.8)) - capR;
    c = over(vec4(0.0, 0.0, 0.0, 0.48 * exp(-max(shadowD, 0.0) / 3.2)), c);
    float sideD = length(q - vec2(0.0, 3.2)) - capR * 0.985;
    float sideA = cov(sideD);
    if (sideA > 0.0) {
        float sideLight = clamp((q.y / max(capR, 1.0) + 0.25) * 0.5, 0.0, 1.0);
        c = over(vec4(mix(vec3(0.006, 0.007, 0.009), vec3(0.035, 0.038, 0.043), sideLight), sideA), c);
        c = over(vec4(vec3(0.10, 0.11, 0.12), cov(abs(sideD + 1.0) - 0.65) * 0.16), c);
    }
    float faceR = capR * 0.91;
    float bevelA = cov(abs((r - capR) + capR * 0.045) - max(0.65, capR * 0.035));
    float bevelLight = clamp(0.5 - q.x / max(capR, 1.0) * 0.62 - q.y / max(capR, 1.0) * 0.50, 0.0, 1.0);
    c = over(vec4(mix(vec3(0.018, 0.020, 0.024), vec3(0.105, 0.112, 0.122), bevelLight), bevelA * 0.82), c);
    float faceA = cov(r - faceR);
    if (faceA > 0.0) {
        float light = clamp(0.5 - q.y / max(capR, 1.0) * 0.28, 0.0, 1.0);
        vec3 faceCol = mix(vec3(0.068, 0.074, 0.082), vec3(0.126, 0.135, 0.147), light);
        float grain = (hash12(floor(q * 0.72)) - 0.5) * mix(0.038, 0.018, u_night);
        c = over(vec4(clamp(faceCol + vec3(grain), 0.0, 1.0), faceA), c);
        float rimA = cov(abs(r - (faceR - 0.45)) - 0.55) * 0.12;
        c = over(vec4(mix(vec3(0.32, 0.34, 0.37), vec3(0.62, 0.64, 0.67), 1.0 - u_night), rimA), c);
    }
    return c;
}
vec4 drawE39Needle(vec2 q, float deg, float len, float tail, float w0, float w1, float stem, vec4 c) {
    float rad = deg * D2R;
    vec2 dir = vec2(sin(rad), -cos(rad));
    vec2 nrm = vec2(-dir.y, dir.x);
    vec2 qs = q - vec2(2.5, 5.0);
    float alS = dot(qs, dir), sdS = abs(dot(qs, nrm));
    if (alS >= -tail - 4.0 && alS <= len + 4.0) {
        float ts = clamp((alS + tail) / (len + tail), 0.0, 1.0);
        float ds = max(sdS - mix(w0, w1, ts) * 0.5, max(-alS - tail, alS - len));
        float hubMask = smoothstep(w0 * 3.15, w0 * 3.85, length(q));
        c = over(vec4(0.0, 0.0, 0.0, 0.42 * exp(-max(ds, 0.0) / 2.5) * hubMask), c);
    }
    float al = dot(q, dir), sgnSd = dot(q, nrm), sd = abs(sgnSd);
    if (al >= -tail - 16.0 && al <= len + 16.0) {
        float t = clamp((al + tail) / (len + tail), 0.0, 1.0);
        float hw = mix(w0, w1, t) * 0.5;
        float d = max(sd - hw, max(-al - tail, al - len));
        float effectScale = max(w0, 1.0) / 8.56;
        if (u_night > 0.5 && (stem <= 0.0 || al >= stem)) {
            float glowAlong = clamp(al, -tail, len);
            float glowHw = mix(w0, w1, clamp((glowAlong + tail) / (len + tail), 0.0, 1.0)) * 0.5;
            float glowD = length(vec2(max(sd - glowHw, 0.0), al - glowAlong));
            float glowA = 0.42 * exp(-glowD / (4.8 * effectScale))
                        * (1.0 - smoothstep(8.0 * effectScale, 14.0 * effectScale, glowD));
            c = over(vec4(1.0, 0.478, 0.094, glowA), c);
        }
        float outlineD = stem > 0.0 ? max(sd - hw, max(stem - al, al - len)) : d;
        float outlineA = (1.0 - smoothstep(0.0, 3.0 * effectScale, outlineD)) * step(0.0, outlineD) * 0.62;
        c = over(vec4(mix(vec3(0.24, 0.075, 0.035), vec3(0.30, 0.105, 0.045), u_night), outlineA), c);
        if (d < 1.0) {
            vec3 c0 = mix(vec3(1.0, 0.541, 0.259), vec3(1.0, 0.886, 0.659), u_night);
            vec3 c1 = mix(vec3(1.0, 0.478, 0.235), vec3(1.0, 0.816, 0.541), u_night);
            vec3 c2 = mix(vec3(0.847, 0.263, 0.165), vec3(1.0, 0.541, 0.227), u_night);
            vec3 nCol = t < 0.33 ? mix(c0, c1, t / 0.33) : mix(c1, c2, (t - 0.33) / 0.67);
            float u = (sgnSd / max(hw, 0.5)) * 0.5 + 0.5;
            float spec = max(0.0, 1.0 - abs(u - 0.35) / 0.22) * 0.22;
            float edgeDark = max(clamp((0.25 - u) / 0.25, 0.0, 1.0), clamp((u - 0.70) / 0.30, 0.0, 1.0)) * 0.28;
            nCol = mix(nCol + vec3(spec), vec3(0.0), edgeDark);
            if (stem > 0.0 && al <= stem) {
                float stemLight = clamp(0.5 - q.y / max(stem, 1.0) * 0.28, 0.0, 1.0);
                vec3 stemCol = mix(vec3(0.068, 0.074, 0.082), vec3(0.126, 0.135, 0.147), stemLight);
                float stemGrain = (hash12(floor(q * 0.72)) - 0.5) * mix(0.038, 0.018, u_night);
                nCol = mix(nCol, clamp(stemCol + vec3(stemGrain), 0.0, 1.0), cov(al - stem));
            }
            c = over(vec4(nCol, cov(d)), c);
        }
    }
    return c;
}
`;

// 8. Speedometer needle + hub + stop pin (400x400 at 425,95).
const E39NEEDLE_SPEED = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform float u_val;
` + E39_NEEDLE_CORE + `
void main() {
    vec2 sq = v_uv * u_size - vec2(200.0, 200.0);
    float mR = 214.0;
    if (dot(sq, sq) > (mR * 0.92) * (mR * 0.92)) { gl_FragColor = vec4(0.0); return; }
    vec4 c = drawHub(sq, mR * 0.162, vec4(0.0));
    float sAng = -128.0 + clamp(u_val, 0.0, 1.0) * 261.0;
    c = drawE39Needle(sq, sAng, mR * 0.865, mR * 0.205, mR * 0.04, mR * 0.021, 0.0, c);
    vec2 pPin = vec2(sin(-131.0 * D2R), -cos(-131.0 * D2R)) * (mR * 0.62);
    vec2 pinShadowV = vec2(2.5, 5.0);
    vec2 pinShadowQ = sq - pPin - pinShadowV * 0.5;
    float pinShadowT = clamp(dot(pinShadowQ, pinShadowV) / dot(pinShadowV, pinShadowV) + 0.5, 0.0, 1.0);
    float pinShadowD = length(pinShadowQ - pinShadowV * (pinShadowT - 0.5)) - mR * 0.018;
    float pinShadowA = 0.38 * mix(1.4, 1.0, smoothstep(0.0, 1.0, pinShadowT)) * exp(-max(pinShadowD, 0.0) / 2.5);
    c = over(vec4(0.0, 0.0, 0.0, pinShadowA), c);
    vec2 pinQ = sq - pPin;
    float pinD = length(pinQ) - mR * 0.022;
    if (pinD < 2.0) {
        float pinLight = clamp(0.5 - pinQ.y / max(mR * 0.022, 1.0) * 0.28, 0.0, 1.0);
        vec3 pinCol = mix(vec3(0.068, 0.074, 0.082), vec3(0.126, 0.135, 0.147), pinLight);
        float pinGrain = (hash12(floor(pinQ * 1.65)) - 0.5) * mix(0.070, 0.042, u_night);
        c = over(vec4(clamp(pinCol + vec3(pinGrain), 0.0, 1.0), cov(pinD)), c);
        float pinInnerShadow = 0.95 * (1.0 - smoothstep(0.0, 1.5, -pinD)) * step(pinD, 0.0) * cov(pinD);
        c = over(vec4(vec3(0.105, 0.109, 0.118), pinInnerShadow), c);
    }
    gl_FragColor = c;
}
`;

// 9. Tachometer + Oil temp sub-dial needles & hubs (400x400 at 955,95).
const E39NEEDLE_TACH = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform float u_val;
uniform float u_sub;
` + E39_NEEDLE_CORE + `
void main() {
    vec2 p = v_uv * u_size;
    vec2 tC = vec2(200.0, 200.0);
    float mR = 214.0;
    vec2 tq = p - tC;
    if (dot(tq, tq) > (mR * 0.92) * (mR * 0.92)) { gl_FragColor = vec4(0.0); return; }
    vec2 oq = p - (tC + vec2(0.0, mR * 0.40));
    vec4 c = drawHub(tq, mR * 0.162, vec4(0.0));
    c = drawHub(oq, mR * 0.122, c);
    float oilAng = 237.0 - clamp(u_sub, 0.0, 1.0) * 114.0;
    c = drawE39Needle(oq, oilAng, mR * 0.555, -mR * 0.105, mR * 0.034, mR * 0.020, mR * 0.19, c);
    float taAng = -124.6 + clamp(u_val, 0.0, 1.2) * 246.0;
    c = drawE39Needle(tq, taAng, mR * 0.865, mR * 0.205, mR * 0.04, mR * 0.021, 0.0, c);
    gl_FragColor = c;
}
`;

// 10. Side dial needle + hub shared by Fuel (224x224 at 133,286) & Coolant (224x224 at 1623,286).
const E39NEEDLE_SIDE = E39_PREC + `varying vec2 v_uv;
uniform vec2 u_size;
uniform float u_night;
uniform float u_val;
` + E39_NEEDLE_CORE + `
void main() {
    vec2 p = v_uv * u_size;
    vec2 dC = vec2(112.0, 112.0);
    float fR = 118.0;
    vec2 dq = p - dC;
    if (dot(dq, dq) > (fR * 0.913 + 0.5) * (fR * 0.913 + 0.5)) { gl_FragColor = vec4(0.0); return; }
    vec2 pq = p - (dC + vec2(0.0, fR * 0.44));
    vec4 c = drawHub(pq, fR * 0.235, vec4(0.0));
    float ang = -54.0 + clamp(u_val, 0.0, 1.0) * 108.0;
    c = drawE39Needle(pq, ang, fR * 0.90, fR * 0.20, fR * 0.068, fR * 0.040, 0.0, c);
    gl_FragColor = c;
}
`;

module.exports = {
    shiftbar: SHIFTBAR,
    arc: ARC,
    revbar: REVBAR,
    lights: LIGHTS,
    fill: FILL,
    box: BOX,
    grid: GRID,
    segbar: SEGBAR,
    mdash: MDASH,
    mtach: MTACH,
    sdash: SDASH,
    boxes: BOXES,
    atext: ATEXT,
    e39panel: E39PANEL,
    e39dial_fuel: E39DIAL_FUEL,
    e39dial_coolant: E39DIAL_COOLANT,
    e39dial_speed: E39DIAL_SPEED,
    e39dial_tach: E39DIAL_TACH,
    e39indicators: E39INDICATORS,
    e39strip: E39STRIP,
    e39needle_speed: E39NEEDLE_SPEED,
    e39needle_tach: E39NEEDLE_TACH,
    e39needle_side: E39NEEDLE_SIDE,
};