// The demo's cut (F6, PRD section 13): the recorded clips and title cards, an English voice and Korean subtitles, at 4K.
//
//   node scripts/demo/cut.mjs <recording dir>          (after record.mjs; writes <dir>/daruma-demo-4k.mp4)
//
// `script.json` holds each segment: a recorded clip or a title card, the English narration and its Korean subtitle.
// The voice is Microsoft's neural text-to-speech through edge-tts (the narration text is all that is sent). Each
// segment lasts as long as its clip or its voice, whichever is longer, the clip's last frame held; the 1600x900
// recording is upscaled to 3840x2160 with lanczos, the recipe that keeps text sharp.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const ROOT = join(import.meta.dirname, "..", "..");
const DIR = process.argv[2];
const WORK = join(DIR, "cut");
mkdirSync(WORK, { recursive: true });
const script = JSON.parse(readFileSync(join(import.meta.dirname, "script.json"), "utf8"));
const PYTHON = process.env.DARUMA_TTS_PYTHON ?? "python";
const FPS = 30;
const W = 3840;
const H = 2160;

const run = (cmd, args) =>
  execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).toString();
const duration = (file) =>
  Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).trim());

/** A title card in the brand's charm palette, with the mascot, as the screens draw them. */
async function card(browser, seg, out) {
  const icon = readFileSync(join(ROOT, "app", "src", "app", "icon.svg"), "utf8");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:1600px;height:900px;background:#fff6e6;color:#1f2a44;font-family:"Georgia",serif}
    body{display:grid;place-items:center;background-image:radial-gradient(circle at 50% 100%,transparent 13px,#f4e7cf 13px,#f4e7cf 14.5px,transparent 14.5px);background-size:32px 16px}
    .box{display:flex;gap:56px;align-items:center;max-width:1200px;padding:64px 72px;background:#fffdf8;border:1px solid #e8d9b8;border-radius:28px;box-shadow:0 14px 30px -14px #1f2a4452}
    .icon svg{width:170px;height:170px}
    h1{font-size:72px;margin:0 0 20px;font-weight:800;letter-spacing:-0.5px}
    p{font-family:"Segoe UI",sans-serif;font-size:34px;line-height:1.4;margin:0;color:#4c5670}
    .rule{width:72px;height:6px;background:#b5261e;border-radius:3px;margin-bottom:24px}
  </style></head><body><div class="box"><div class="icon">${icon}</div><div><div class="rule"></div><h1>${seg.card.title}</h1><p>${seg.card.line}</p></div></div></body></html>`;
  const p = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await p.setContent(html);
  await p.screenshot({ path: out });
  await p.close();
}

/** ASS time, h:mm:ss.cc. */
const at = (seconds) => new Date(Math.max(0, seconds) * 1000).toISOString().slice(12, 22);

/**
 * The Korean subtitle as an ASS file, sized for the 4K frame: one sentence at a time, each on screen for its share of
 * the voice by length, so no more than a line or two ever covers the picture.
 */
function subtitle(text, start, spoken, total, out) {
  const sentences = text
    .match(/[^.?!]+[.?!]?/g)
    ?.map((x) => x.trim())
    .filter(Boolean) ?? [text];
  const chars = sentences.reduce((n, x) => n + x.length, 0);
  let t = start;
  const events = sentences.map((x, k) => {
    const share = (spoken * x.length) / chars;
    const end = k === sentences.length - 1 ? total : t + share;
    const line = `Dialogue: 0,${at(t)},${at(end)},Ko,,0,0,0,,${x}`;
    t += share;
    return line;
  });
  writeFileSync(
    out,
    `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 0

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Ko,Malgun Gothic,78,&H00FFFFFF,&H00FFFFFF,&H40221A14,&H99221A14,1,0,0,0,100,100,0,0,3,20,0,2,360,360,110,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`,
    "utf8",
  );
}

const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const parts = [];
try {
  for (const [i, seg] of script.segments.entries()) {
    const voice = join(WORK, `${i}-${seg.id}.mp3`);
    run(PYTHON, ["-m", "edge_tts", "--voice", script.voice, "--text", seg.en, "--write-media", voice]);
    const spoken = duration(voice);
    let source;
    let shown;
    if (seg.clip) {
      source = join(DIR, "clips", `${seg.clip}.webm`);
      if (!existsSync(source)) throw new Error(`no clip for ${seg.id}: record the step "${seg.clip}" first`);
      shown = duration(source);
    } else {
      source = join(WORK, `${i}-${seg.id}.png`);
      await card(browser, seg, source);
      shown = 0;
    }
    // the voice starts after a short breath and the segment ends after another
    const length = Math.max(shown, spoken + 1.2);
    const ass = join(WORK, `${i}-${seg.id}.ass`);
    // the voice starts half a second in (the audio's adelay below), and so do the subtitles
    subtitle(seg.ko, 0.5, spoken, length, ass);
    const out = join(WORK, `${i}-${seg.id}.mp4`);
    const assArg = ass.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1\\:");
    const scale = `scale=${W}:${H}:flags=lanczos,format=yuv420p,subtitles='${assArg}'`;
    // inputs first: an option before an input belongs to that input, so the filters come after both
    const input = seg.clip ? ["-i", source] : ["-loop", "1", "-framerate", String(FPS), "-i", source];
    const vf = seg.clip ? `tpad=stop_mode=clone:stop_duration=${length},fps=${FPS},${scale}` : scale;
    run("ffmpeg", [
      "-y",
      "-loglevel",
      "error",
      ...input,
      "-i",
      voice,
      "-filter_complex",
      `[0:v]${vf}[v];[1:a]adelay=500|500,apad[a]`,
      "-map",
      "[v]",
      "-map",
      "[a]",
      "-t",
      length.toFixed(2),
      "-c:v",
      "libx264",
      "-preset",
      "slow",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(FPS),
      "-c:a",
      "aac",
      "-b:a",
      "192k",
      "-ar",
      "48000",
      out,
    ]);
    parts.push(out);
    console.log(`${seg.id}: ${length.toFixed(1)} s (clip ${shown.toFixed(1)} s, voice ${spoken.toFixed(1)} s)`);
  }
} finally {
  await browser.close();
}
const list = join(WORK, "parts.txt");
writeFileSync(list, parts.map((p) => `file '${p.replace(/\\/g, "/")}'`).join("\n"));
const final = join(DIR, "daruma-demo-4k.mp4");
run("ffmpeg", [
  "-y",
  "-loglevel",
  "error",
  "-f",
  "concat",
  "-safe",
  "0",
  "-i",
  list,
  "-c",
  "copy",
  "-movflags",
  "+faststart",
  final,
]);
console.log(`${final}: ${duration(final).toFixed(1)} s`);
