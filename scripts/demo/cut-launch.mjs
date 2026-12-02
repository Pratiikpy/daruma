// The launch film's cut: the recorded scenes (`record-launch.mjs`), trimmed and sped to the narration, Night-theme title
// and closing cards, chapter labels, an English voice with Korean subtitles, a synthesized music bed, at 4K.
//
//   node scripts/demo/cut-launch.mjs <recording dir> [--only <segment id>]      (writes <dir>/daruma-launch-4k.mp4)
//
// `launch.json` holds each segment. Every number the voice or a card says is read from `report.json`, which the recorder
// wrote from the live system (the verify count, the refusals, the decisions), so a figure on screen is never typed here.
// The voice is Microsoft's neural text-to-speech through edge-tts (only the narration text is sent).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require(join(process.env.APPDATA, "npm", "node_modules", "@playwright", "test"));
const ROOT = join(import.meta.dirname, "..", "..");
const DIR = process.argv[2];
const ONLY = process.argv.includes("--only") ? process.argv[process.argv.indexOf("--only") + 1] : null;
const WORK = join(DIR, "cut-launch");
mkdirSync(WORK, { recursive: true });
const plan = JSON.parse(readFileSync(join(import.meta.dirname, "launch.json"), "utf8"));
const report = JSON.parse(readFileSync(join(DIR, "report.json"), "utf8")).steps;
const PYTHON = process.env.DARUMA_TTS_PYTHON ?? "python";
const FPS = 30;
const W = 3840;
const H = 2160;
const FADE = 0.22;

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 }).toString();
const duration = (file) =>
  Number(run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).trim());

// ---------------------------------------------------------------------------------------- the facts the film states
const refused = (report.attack.verdicts ?? []).filter((v) => v === "refused").length;
if (report.attack.verdicts?.[0] !== "allowed" || refused !== report.attack.attacks - 1)
  throw new Error(`the attack recording is not "one honest trade passes, the rest refused": ${report.attack.verdicts}`);
const FACTS = {
  attacks: String(report.attack.attacks),
  refused: String(refused),
  allowed: String(report.attack.attacks - refused),
  entries: /(\d[\d,]*) entries/.exec(report.verify.verified ?? "")?.[1] ?? "",
  decisions: /Decisions made (\d+)/.exec(report.decisions.stats ?? "")?.[1] ?? "",
  decisionsRefused: /(\d+) refusals/.exec(report.decisions.stats ?? "")?.[1] ?? "",
  anchors: /(\d+) anchors? read/.exec(report.verify.verified ?? "")?.[1] ?? "",
  odds: report.decisions.odds ?? "",
  costbp: String(Math.round(Number(/\((\d+(?:\.\d+)?) bp\)/.exec(report.rule.cost ?? "")?.[1] ?? "NaN"))),
};
for (const [k, v] of Object.entries(FACTS)) if (v === "") throw new Error(`the film states ${k}, which report.json does not hold`);
const say = (t) => t.replace(/\{(\w+)\}/g, (_m, k) => (k in FACTS ? FACTS[k] : `{${k}}`));

// ---------------------------------------------------------------------------------------------------------- the cards
const NIGHT = `
  :root{--bg:#0a0f21;--bg2:#141b3a;--ink:#f1ecdf;--mute:#9aa3c2;--gold:#e8c26a;--red:#d63a30;--line:#2a3566}
  html,body{margin:0;width:1920px;height:1080px;background:radial-gradient(1200px 700px at 70% 10%,#1b2550 0%,var(--bg) 62%);color:var(--ink);
    font-family:"Georgia","Times New Roman",serif;overflow:hidden}
  .sans{font-family:"Segoe UI","Malgun Gothic",sans-serif}
  .grain{position:absolute;inset:0;background-image:radial-gradient(circle at 50% 100%,transparent 13px,#ffffff08 13px,#ffffff08 14.5px,transparent 14.5px);background-size:32px 16px}`;

const cardHtml = (c, icon) => {
  if (c.type === "open")
    return `<!doctype html><html><head><meta charset="utf-8"><style>${NIGHT}
    .wrap{position:absolute;inset:0;display:grid;place-items:center;text-align:center}
    h1{font-size:112px;line-height:1.08;margin:0;font-weight:800;letter-spacing:-1.5px;max-width:1500px}
    h1 em{font-style:normal;color:var(--gold)}
    .tag{margin-top:46px;font-size:30px;letter-spacing:6px;color:var(--mute);text-transform:uppercase}
    .icon svg{width:140px;height:140px;margin-bottom:34px;filter:drop-shadow(0 10px 30px #d63a3066)}
  </style></head><body><div class="grain"></div><div class="wrap"><div><div class="icon">${icon}</div><h1>${c.title}</h1>
  <div class="tag sans">${c.tag}</div></div></div></body></html>`;
  const tiles = c.tiles
    .map((t) => `<div class="t"><div class="n">${t.n}</div><div class="l sans">${t.l}</div></div>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><style>${NIGHT}
    .wrap{position:absolute;inset:0;display:grid;place-items:center;text-align:center}
    h1{font-size:84px;margin:0 0 54px;font-weight:800;letter-spacing:-1px}
    .grid{display:grid;grid-template-columns:repeat(${c.tiles.length},1fr);gap:28px;margin:0 auto 62px;width:1560px}
    .t{border:1px solid var(--line);background:#ffffff08;border-radius:22px;padding:38px 20px}
    .n{font-size:92px;font-weight:800;color:var(--gold);letter-spacing:-1px}
    .l{font-size:26px;color:var(--mute);margin-top:10px;line-height:1.35}
    .url{display:inline-block;font-size:48px;padding:20px 46px;border-radius:999px;background:var(--red);color:#fff;font-weight:700}
    .fine{margin-top:34px;font-size:24px;color:var(--mute);letter-spacing:1px}
    .icon svg{width:96px;height:96px;margin-bottom:22px}
  </style></head><body><div class="grain"></div><div class="wrap"><div><div class="icon">${icon}</div><h1>${c.title}</h1>
  <div class="grid">${tiles}</div><div class="url sans">${c.url}</div><div class="fine sans">${c.fine}</div></div></div></body></html>`;
};

/** The chapter label and the "recorded live" badge, as a transparent overlay at 4K. */
const overlayHtml = (label, badge) => `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:1920px;height:1080px;background:transparent;overflow:hidden;font-family:"Segoe UI","Malgun Gothic",sans-serif}
  .l{position:absolute;left:44px;bottom:138px;display:flex;align-items:center;gap:14px;padding:12px 22px 12px 14px;border-radius:999px;
     background:#0a0f21e6;border:1px solid #e8c26a88;color:#f1ecdf;font-size:25px;letter-spacing:1.5px;font-weight:600}
  .l b{display:grid;place-items:center;width:38px;height:38px;border-radius:50%;background:#e8c26a;color:#0a0f21;font-size:22px}
  .b{position:absolute;right:44px;bottom:138px;display:flex;align-items:center;gap:10px;padding:12px 20px;border-radius:999px;
     background:#0a0f21e6;border:1px solid #2a3566;color:#9aa3c2;font-size:22px;letter-spacing:1px}
  .b i{width:12px;height:12px;border-radius:50%;background:#3ddc97;box-shadow:0 0 10px #3ddc97}
</style></head><body>${
  label ? `<div class="l"><b>${label.n}</b>${label.t}</div>` : ""
}${badge ? `<div class="b"><i></i>${badge}</div>` : ""}</body></html>`;

async function shot(browser, html, out, transparent = false) {
  const p = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 2 });
  await p.setContent(html);
  await p.screenshot({ path: out, omitBackground: transparent });
  await p.close();
}

// --------------------------------------------------------------------------------------------------------- subtitles
const at = (seconds) => new Date(Math.max(0, seconds) * 1000).toISOString().slice(12, 22);
function subtitle(text, start, spoken, total, out) {
  // a sentence ends at . ? ! or 。 followed by a space or the end, never inside "1.99" or "daruma.knole.me"
  const sentences = text.split(/(?<=[.?!。])\s+/).map((x) => x.trim()).filter(Boolean);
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
Style: Ko,Malgun Gothic,74,&H00FFFFFF,&H00FFFFFF,&H40140F0A,&H99140F0A,1,0,0,0,100,100,0,0,3,18,0,2,360,360,100,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join("\n")}
`,
    "utf8",
  );
}

// ------------------------------------------------------------------------------------------------------------- build
const browser = await chromium.launch({
  executablePath: join(process.env.LOCALAPPDATA, "ms-playwright", "chromium-1248", "chrome-win64", "chrome.exe"),
});
const icon = readFileSync(join(ROOT, "app", "src", "app", "icon.svg"), "utf8");
const made = [];
try {
  for (const [i, seg] of plan.segments.entries()) {
    if (ONLY && seg.id !== ONLY) continue;
    const en = say(seg.en);
    const ko = say(seg.ko);
    const voice = join(WORK, `${i}-${seg.id}.mp3`);
    run(PYTHON, ["-m", "edge_tts", "--voice", plan.voice, "--rate", plan.rate, "--text", en, "--write-media", voice]);
    const spoken = duration(voice);
    const length = Math.max(seg.min ?? 0, spoken + 1.1);
    const ass = join(WORK, `${i}-${seg.id}.ass`);
    subtitle(ko, 0.5, spoken, length, ass);
    const assArg = ass.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1\\:");
    const out = join(WORK, `${i}-${seg.id}.mp4`);
    const fades = `fade=t=in:st=0:d=${FADE},fade=t=out:st=${(length - FADE).toFixed(2)}:d=${FADE}`;
    let overlay = null;
    if (seg.label || seg.badge) {
      overlay = join(WORK, `${i}-${seg.id}-overlay.png`);
      await shot(browser, overlayHtml(seg.label ? { n: seg.label.n, t: seg.label.t } : null, seg.badge ?? null), overlay, true);
    }
    const inputs = [];
    let chain;
    if (seg.card) {
      const png = join(WORK, `${i}-${seg.id}.png`);
      const c = { ...seg.card };
      for (const key of ["title", "tag", "url", "fine"]) if (c[key]) c[key] = say(c[key]);
      if (c.tiles) c.tiles = c.tiles.map((t) => ({ n: say(t.n), l: say(t.l) }));
      await shot(browser, cardHtml(c, icon), png);
      inputs.push("-loop", "1", "-framerate", String(FPS), "-i", png);
      chain = `[0:v]scale=${W}:${H}:flags=lanczos,format=yuv420p,zoompan=z='min(1+0.0007*on,1.06)':d=1:s=${W}x${H}:fps=${FPS}`;
    } else {
      const clips = [...new Set(seg.ranges.map((r) => r[0]))];
      for (const c of clips) {
        const src = join(DIR, "clips", `${c}.webm`);
        if (!existsSync(src)) throw new Error(`no clip for ${seg.id}: record "${c}" first`);
        inputs.push("-i", src);
      }
      // each range [clip, from, to, speed]; the whole is then fitted to the voice by one more factor (never slower than
      // the recording; a recording shorter than the voice holds its last frame)
      const natural = seg.ranges.reduce((n, [, a, b, sp]) => n + (b - a) / sp, 0);
      const fit = Math.max(1, natural / (length - 0.2));
      const parts = seg.ranges.map(
        ([c, a, b, sp], k) =>
          `[${clips.indexOf(c)}:v]trim=start=${a}:end=${b},setpts=(PTS-STARTPTS)/${(sp * fit).toFixed(4)},fps=${FPS}[r${k}]`,
      );
      const cat = seg.ranges.map((_, k) => `[r${k}]`).join("") + `concat=n=${seg.ranges.length}:v=1[c]`;
      chain = `${parts.join(";")};${cat};[c]tpad=stop_mode=clone:stop_duration=${length},scale=${W}:${H}:flags=lanczos,format=yuv420p`;
    }
    let filter = `${chain}[v0]`;
    let vlabel = "v0";
    if (overlay) {
      inputs.push("-i", overlay);
      const idx = inputs.filter((x) => x === "-i").length - 1;
      filter += `;[${vlabel}][${idx}:v]overlay=0:0:format=auto[v1]`;
      vlabel = "v1";
    }
    // the voice input is last
    inputs.push("-i", voice);
    const aIdx = inputs.filter((x) => x === "-i").length - 1;
    filter += `;[${vlabel}]${fades},subtitles='${assArg}'[vout];[${aIdx}:a]adelay=500|500,apad,atrim=0:${length.toFixed(2)}[aout]`;
    run("ffmpeg", [
      "-y", "-loglevel", "error", ...inputs, "-filter_complex", filter, "-map", "[vout]", "-map", "[aout]",
      "-t", length.toFixed(2), "-r", String(FPS), "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-b:a", "192k", out,
    ]);
    made.push({ id: seg.id, out, length, spoken });
    console.log(`${seg.id}: ${length.toFixed(1)} s (voice ${spoken.toFixed(1)} s)`);
  }
} finally {
  await browser.close();
}

if (!ONLY) {
  const list = join(WORK, "list.txt");
  writeFileSync(list, made.map((m) => `file '${m.out.replace(/\\/g, "/")}'`).join("\n"));
  const speech = join(WORK, "speech.mp4");
  run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list, "-c", "copy", speech]);
  const total = duration(speech);
  // the music bed, then mixed under the voice
  const bed = join(WORK, "bed.wav");
  run(process.env.DARUMA_MUSIC_PYTHON ?? PYTHON, [join(import.meta.dirname, "music.py"), bed, total.toFixed(2), JSON.stringify(
    made.reduce((acc, m) => [...acc, (acc.at(-1) ?? 0) + m.length], []).slice(0, -1),
  )]);
  const final = join(DIR, "daruma-launch-4k.mp4");
  run("ffmpeg", [
    "-y", "-loglevel", "error", "-i", speech, "-i", bed, "-filter_complex",
    "[1:a]volume=0.55[m];[0:a][m]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95[a]",
    "-map", "0:v", "-map", "[a]", "-c:v", "copy", "-c:a", "aac", "-b:a", "224k", "-movflags", "+faststart", final,
  ]);
  console.log(`film: ${duration(final).toFixed(1)} s -> ${final}`);
}
