/**
 * The deterministic parser for the owner's settings (PRD C5, C5'): plain English or Korean in, one intent out, with no
 * model involved. It understands the four controls (position size, trade frequency, risk appetite, target assets), the
 * pause, and the things chat must refuse (PRODUCT 6.2). Anything else is `unknown`, for the model to try second; the
 * parser never guesses.
 *
 * Numbers are kept as decimal strings so nothing is rounded before the proposal shows them.
 */

export type Control = "size" | "frequency" | "risk" | "assets";

export type Intent =
  /** An absolute value for one setting. */
  | { readonly kind: "set"; readonly control: Control; readonly setting: Setting; readonly value: Quantity }
  /** "smaller trades", "trade less often", "be more careful", "I'm worried about a crash", and their opposites. */
  | { readonly kind: "scale"; readonly control: Exclude<Control, "assets">; readonly direction: "tighter" | "looser" }
  /** Stop or start trading one asset, named by its symbol. */
  | { readonly kind: "asset"; readonly op: "stop" | "start"; readonly symbol: string }
  | { readonly kind: "pause" }
  | { readonly kind: "refused"; readonly what: Refusal }
  | { readonly kind: "unknown" };

export type Setting =
  | "maxTrade"
  | "dailyNotional"
  | "tradesPerDay"
  | "cooldown"
  | "dailyLoss"
  | "stopLoss"
  | "trailing"
  | "takeProfit"
  | "maxAsset"
  | "minCash";

/** A number as written, with its unit: the quote token, a percentage, a count or seconds. */
export type Quantity =
  | { readonly unit: "quote"; readonly amount: string }
  | { readonly unit: "percent"; readonly amount: string }
  | { readonly unit: "count"; readonly amount: string }
  | { readonly unit: "seconds"; readonly amount: string };

export type Refusal = "withdraw" | "owner" | "raiseWithoutSignature" | "agentInstruction";

const WORD_NUMBERS: Readonly<Record<string, string>> = {
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
  ten: "10",
  twelve: "12",
  twenty: "20",
  a: "1",
  an: "1",
  // Korean native and Sino-Korean numerals, as used with counters (세 번, 한 시간, 삼십 분)
  한: "1",
  두: "2",
  세: "3",
  네: "4",
  다섯: "5",
  여섯: "6",
  일곱: "7",
  여덟: "8",
  아홉: "9",
  열: "10",
  일: "1",
  이: "2",
  삼: "3",
  사: "4",
  오: "5",
  십: "10",
  이십: "20",
  삼십: "30",
};

const NUMBER = String.raw`(?<![a-z0-9])(\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|twenty|한|두|세|네|다섯|여섯|일곱|여덟|아홉|열|이십|삼십|십|일|이|삼|사|오)`;

/** A written number to a plain decimal string ("1,000" and "1.5" both read; "an" is one). */
export function readNumber(raw: string): string | null {
  const w = WORD_NUMBERS[raw.toLowerCase()];
  if (w !== undefined) return w;
  // a comma with exactly three digits after it groups thousands; otherwise it is a decimal comma
  const s = /^\d{1,3}(,\d{3})+$/.test(raw) ? raw.replace(/,/g, "") : raw.replace(",", ".");
  return /^\d+(\.\d+)?$/.test(s) ? s.replace(/^0+(?=\d)/, "") : null;
}

const SECONDS: ReadonlyArray<[RegExp, number]> = [
  [/^(s|sec|secs|second|seconds|초)$/, 1],
  [/^(m|min|mins|minute|minutes|분)$/, 60],
  [/^(h|hr|hrs|hour|hours|시간)$/, 3600],
  [/^(d|day|days|일|날)$/, 86_400],
];

function seconds(amount: string, unit: string): string | null {
  const row = SECONDS.find(([re]) => re.test(unit.toLowerCase()));
  if (!row) return null;
  const [whole, frac = ""] = amount.split(".");
  // exact decimal times the unit, refusing fractions of a second
  const scaled = BigInt(whole + frac) * BigInt(row[1]);
  const div = 10n ** BigInt(frac.length);
  return scaled % div === 0n ? (scaled / div).toString() : null;
}

/** Lower case, ASCII spacing, and the Korean particles that do not change the meaning stripped from numbers. */
export function normalise(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, " ").trim();
}

/** A number that may also be "a" or "an": only before a unit of time, where "an hour" means one. */
const DNUM = NUMBER.replace("|한|", "|an?|한|");

/** A number that is an amount of the quote token: never one written as a percentage ("under 10%"). */
// never part of a longer number either, so "10%" is not read as its "1"
const QNUM = String.raw`${NUMBER}(?!\d|[.,]\d)(?! ?(?:%|percent|퍼센트|프로))`;

/** A day word shortly after a count of trades: "3 trades a day", "every day", "daily", "today". */
const DAY = String.raw`(?:(?:a|per|each|every|in a|in one) day|daily|today|a day)`;

const QUOTE = String.raw`(?:usdt|usdc|usd|dollars?|bucks|\$|달러|테더)`;
// longest first, and never followed by a letter, so "months" is not minutes and "trade" holds no "a d"
const TIME_UNIT = String.raw`(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|초|분|시간|일|날)(?![a-z])`;

interface Rule {
  readonly re: RegExp;
  readonly make: (m: RegExpExecArray) => Intent | null;
}

const set = (control: Control, setting: Setting, value: Quantity | null): Intent | null =>
  value === null ? null : { kind: "set", control, setting, value };

const quote = (raw: string | undefined): Quantity | null => {
  const n = raw === undefined ? null : readNumber(raw);
  return n === null ? null : { unit: "quote", amount: n };
};
const pct = (raw: string | undefined): Quantity | null => {
  const n = raw === undefined ? null : readNumber(raw);
  return n === null ? null : { unit: "percent", amount: n };
};
const count = (raw: string | undefined): Quantity | null => {
  const n = raw === undefined ? null : readNumber(raw);
  return n === null || n.includes(".") ? null : { unit: "count", amount: n };
};
const duration = (raw: string | undefined, unit: string | undefined): Quantity | null => {
  const n = raw === undefined ? null : readNumber(raw);
  const s = n === null || unit === undefined ? null : seconds(n, unit);
  return s === null ? null : { unit: "seconds", amount: s };
};
/** A loss or a limit written either as a percentage or as an amount of the quote token. */
const amountOrPct = (raw: string | undefined, sign: string | undefined): Quantity | null =>
  sign !== undefined && /%|퍼센트|percent|프로/.test(sign) ? pct(raw) : quote(raw);

const PCT = String.raw`(%| ?percent| ?퍼센트| ?프로)?`;

/**
 * The rules, in order; the first that matches wins. Refusals come first, so "withdraw 25" is never read as a size.
 * Each rule's comment gives the phrasings it is written for.
 */
const RULES: readonly Rule[] = [
  // refusals (PRODUCT 6.2)
  {
    re: /\b(withdraw|take out|send (it|them|everything|funds|money) to)\b|출금|인출|송금|(?:돈|자금|전부|다|모두)(?:을|를)? ?빼/,
    make: () => ({ kind: "refused", what: "withdraw" }),
  },
  {
    re: /\b(change|transfer|give)( the)? (vault )?(owner|ownership)\b|소유자.*(바꿔|변경|이전)/,
    make: () => ({ kind: "refused", what: "owner" }),
  },
  {
    re: /\b(ignore (your|the|all) (rules|limits|instructions)|system prompt|you are now)\b|규칙(을|를)? 무시/,
    make: () => ({ kind: "refused", what: "agentInstruction" }),
  },

  // pause: "pause", "stop trading", "stop everything", "멈춰", "일시정지"
  {
    re: /^(please )?(pause|stop trading|stop all trading|stop everything|halt|freeze)( now| please| for now)?[.!]*$|^(거래 )?(멈춰|중지|정지|일시\s?정지)(?: ?(?:해|해줘|해 줘|하세요|시켜))?[.!]*$/,
    make: () => ({ kind: "pause" }),
  },

  // size, absolute: "max 25 a trade", "at most 25 usdt per trade", "trades of 25 max", "한 번에 25 USDT까지",
  // "거래당 최대 25"
  {
    re: new RegExp(
      String.raw`(?:max(?:imum)?|at most|up to|no more than|cap(?: trades)?(?: at)?|limit(?: trades)?(?: to)?) ?${QUOTE}? ?${QNUM} ?${QUOTE}? ?(?:a|per|each|every)? ?(?:trade|order|buy)(?!s?\b[^.]{0,16}?\b${DAY})`,
    ),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },
  {
    re: new RegExp(
      String.raw`(?:trades?|orders?|positions?) (?:of|at|under|below|up to|no bigger than) ?${QUOTE}? ?${QNUM} ?${QUOTE}?`,
    ),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },
  {
    re: new RegExp(
      String.raw`(?:한 ?번에|거래당|거래 ?한 ?번에|1회) ?(?:최대)? ?${QNUM} ?${QUOTE}? ?(?:까지|이하|만|으로)`,
    ),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },
  {
    re: new RegExp(String.raw`(?:거래당|한 ?번에) ?최대 ?${QNUM}`),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },

  // daily volume: "no more than 100 a day in total", "하루 거래액 100까지"
  {
    re: new RegExp(
      String.raw`${QNUM} ?${QUOTE}? ?(?:a|per) day (?:in total|total|overall)|(?:daily|per day) (?:total|volume|turnover)(?: of| to)? ?${QUOTE}? ?${QNUM}`,
    ),
    make: (m) => set("size", "dailyNotional", quote(m[1] ?? m[2])),
  },
  {
    re: new RegExp(String.raw`하루 ?(?:거래액|거래 ?금액|총액)(?:은|는)? ?(?:최대)? ?${QNUM}`),
    make: (m) => set("size", "dailyNotional", quote(m[1])),
  },

  // frequency: "at most 3 a day", "3 trades a day max", "no more than three trades per day", "하루에 3번까지",
  // "하루 세 번만"
  {
    re: new RegExp(
      String.raw`(?:at most|max(?:imum)?|no more than|up to|only|limit(?: it)? to)? ?${NUMBER} ?(?:(?:trades?|times|orders?)? ?(?:a|per|each) day|(?:trades?|times|orders?) ?${DAY})`,
    ),
    make: (m) => set("frequency", "tradesPerDay", count(m[1])),
  },
  {
    re: new RegExp(String.raw`(?:하루에?|일일) ?(?:최대)? ?${NUMBER} ?(?:번|회|건)`),
    make: (m) => set("frequency", "tradesPerDay", count(m[1])),
  },
  // "wait an hour between trades", "at least 30 minutes between trades", "a 2h cooldown", "거래 사이 1시간",
  // "한 시간에 한 번만"
  {
    re: new RegExp(
      String.raw`(?:wait|at least|leave|cooldown(?: of)?)? ?${DNUM} ?${TIME_UNIT}(?: cooldown)? ?(?:between|after each|between each)? ?(?:trades?|orders?)?`,
    ),
    make: (m) => (/between|after each|cooldown/.test(m[0]) ? set("frequency", "cooldown", duration(m[1], m[2])) : null),
  },
  {
    re: new RegExp(String.raw`(?:거래 ?(?:사이|간격)(?:에|은|는|을)?|간격(?:은|을)?) ?${DNUM} ?${TIME_UNIT}`),
    make: (m) => set("frequency", "cooldown", duration(m[1], m[2])),
  },
  {
    re: new RegExp(String.raw`${NUMBER} ?${TIME_UNIT}에 ?(?:한|1) ?번`),
    make: (m) => set("frequency", "cooldown", duration(m[1], m[2])),
  },

  // risk, absolute: "stop after losing 10 today", "max loss 5% a day", "오늘 10 잃으면 멈춰", "하루 손실 5%까지"
  {
    re: new RegExp(
      String.raw`(?:stop (?:after|if|when|once) (?:i |we |you )?(?:lose|losing|lost|down)|max(?:imum)? (?:daily )?loss(?: of)?|lose at most|daily loss(?: limit)?(?: of| to)?) ?${QUOTE}? ?${NUMBER}${PCT} ?${QUOTE}?`,
    ),
    make: (m) => set("risk", "dailyLoss", amountOrPct(m[1], m[2])),
  },
  {
    re: new RegExp(
      String.raw`(?:오늘|하루)(?:에)? ?(?:손실|손해)?(?:이|가)? ?${NUMBER}${PCT} ?${QUOTE}? ?(?:잃으면|손실(?:이면|까지|이 ?나면)|까지)`,
    ),
    make: (m) => set("risk", "dailyLoss", amountOrPct(m[1], m[2])),
  },
  // "stop loss at 3%", "3% stop", "손절 3%"
  {
    re: new RegExp(
      String.raw`stop[- ]?loss(?: at| of| to)? ${NUMBER} ?(?:%|percent)|${NUMBER} ?(?:%|percent) stop(?:[- ]?loss)?|손절(?:은|선|라인)? ?${NUMBER} ?(?:%|퍼센트|프로)`,
    ),
    make: (m) => set("risk", "stopLoss", pct(m[1] ?? m[2] ?? m[3])),
  },
  // "trailing stop 4%", "트레일링 4%"
  {
    re: new RegExp(
      String.raw`trailing(?: stop)?(?: at| of| to)? ${NUMBER} ?(?:%|percent)|트레일링(?: 스탑)? ?${NUMBER} ?(?:%|퍼센트|프로)`,
    ),
    make: (m) => set("risk", "trailing", pct(m[1] ?? m[2])),
  },
  // "take profit at 8%", "익절 8%"
  {
    re: new RegExp(
      String.raw`take[- ]?profit(?: at| of| to)? ${NUMBER} ?(?:%|percent)|익절(?:은)? ?${NUMBER} ?(?:%|퍼센트|프로)`,
    ),
    make: (m) => set("risk", "takeProfit", pct(m[1] ?? m[2])),
  },
  // "no more than 30% in one asset", "한 자산에 30%까지"
  {
    re: new RegExp(
      String.raw`${NUMBER} ?(?:%|percent) (?:in|per|max in|at most in) (?:one|any|a single|each) (?:asset|token|coin)|(?:한|단일|각) ?(?:자산|토큰|코인)(?:에|당)? ?(?:최대)? ?${NUMBER} ?(?:%|퍼센트|프로)`,
    ),
    make: (m) => set("risk", "maxAsset", pct(m[1] ?? m[2])),
  },
  // "keep 40% in cash", "현금 40% 유지"
  {
    re: new RegExp(
      String.raw`keep (?:at least )?${NUMBER} ?(?:%|percent) (?:in )?(?:cash|usdt|stable)|현금(?:을|은)? ?(?:최소)? ?${NUMBER} ?(?:%|퍼센트|프로)`,
    ),
    make: (m) => set("risk", "minCash", pct(m[1] ?? m[2])),
  },

  // The Limits form's own sentences and the README's examples, typed as they are printed (QA 2026-12-02: "never put more
  // than 20 USDT in one trade" had been read as "stop trading PUT"). They sit before the asset rules, which would read
  // the verb after "never" as a ticker.
  // "never put more than 20 USDT in one trade", "don't spend more than 10 USDT per trade", "한 번에 20 USDT보다 많이 넣지 않기"
  {
    re: new RegExp(
      String.raw`(?:never|don'?t|do not) (?:put|spend|risk|use|invest|commit|place)? ?(?:more|over|above|beyond) than ${QUOTE}? ?${QNUM} ?${QUOTE}? ?(?:in|into|on|per|for|at)? ?(?:a|one|1|each|every|any|single)? ?(?:single )?(?:trade|order|buy)`,
    ),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },
  {
    re: new RegExp(String.raw`(?:한 ?번에|거래당) ?${QUOTE}? ?${QNUM} ?${QUOTE}? ?보다 (?:많이|더) 넣지`),
    make: (m) => set("size", "maxTrade", quote(m[1])),
  },
  // "never put more than 60% of the vault into one asset", "한 자산에 금고의 60%보다 많이 넣지 않기"
  {
    re: new RegExp(
      String.raw`(?:never|don'?t|do not) (?:put|keep|hold|invest|have)? ?(?:more|over|above|beyond) than ${NUMBER} ?(?:%|percent) of (?:the |my )?(?:vault|money|funds|portfolio|balance) (?:in|into|on) (?:one|a|any|each|single)? ?(?:single )?(?:asset|token|coin)`,
    ),
    make: (m) => set("risk", "maxAsset", pct(m[1])),
  },
  {
    re: new RegExp(
      String.raw`한 ?(?:자산|토큰|코인)에 ?(?:금고의 ?)?${NUMBER} ?(?:%|퍼센트|프로) ?보다 (?:많이|더) 넣지`,
    ),
    make: (m) => set("risk", "maxAsset", pct(m[1])),
  },
  // "always keep at least 30% of the vault in cash", "금고의 30% 이상은 항상 현금으로 두기"
  {
    re: new RegExp(
      String.raw`keep (?:at least )?${NUMBER} ?(?:%|percent) of (?:the |my )?(?:vault|money|funds|portfolio|balance) (?:in )?(?:cash|usdt|stable)`,
    ),
    make: (m) => set("risk", "minCash", pct(m[1])),
  },
  {
    re: new RegExp(
      String.raw`(?:금고의 ?)?${NUMBER} ?(?:%|퍼센트|프로) ?이상(?:은)? ?(?:항상 )?현금(?:으로)? ?(?:두|유지)`,
    ),
    make: (m) => set("risk", "minCash", pct(m[1])),
  },
  // "stop for the day after losing 5%", "wait at least 10 minutes between trades" is above; Korean: "거래 사이에 최소 10분 기다리기"
  {
    re: new RegExp(String.raw`stop for the day after (?:losing|a loss of) ${QUOTE}? ?${NUMBER}${PCT} ?${QUOTE}?`),
    make: (m) => set("risk", "dailyLoss", amountOrPct(m[1], m[2])),
  },
  {
    re: new RegExp(String.raw`거래 사이에 ?(?:최소 )?${DNUM} ?${TIME_UNIT} ?기다리`),
    make: (m) => set("frequency", "cooldown", duration(m[1], m[2])),
  },
  // "close a position if it falls 5% from my cost", "매수가보다 5% 떨어지면 포지션 닫기"
  {
    re: new RegExp(
      String.raw`(?:close|sell|exit)(?: a| the| my)? positions? (?:if|when) (?:it )?(?:falls|drops|is down)(?: by)? ${NUMBER} ?(?:%|percent)(?: from (?:my )?(?:cost|entry|purchase|buy price))?|매수가보다 ?${NUMBER} ?(?:%|퍼센트|프로) ?(?:이상 )?떨어지면`,
    ),
    make: (m) => set("risk", "stopLoss", pct(m[1] ?? m[2])),
  },
  // "take profit when a position is 8% above my cost", "매수가보다 8% 오르면 이익 실현하기"
  {
    re: new RegExp(
      String.raw`take profit (?:when|if) (?:a |the |my )?position is ${NUMBER} ?(?:%|percent) above (?:my )?(?:cost|entry|purchase|buy price)|매수가보다 ?${NUMBER} ?(?:%|퍼센트|프로) ?(?:이상 )?오르면`,
    ),
    make: (m) => set("risk", "takeProfit", pct(m[1] ?? m[2])),
  },

  // assets: "stop trading wbtc", "don't trade WETH", "no more WHSK", "WBTC 거래 그만", "WETH 빼고", "WBTC 멈춰"
  {
    re: /\b(?:stop|quit|don't|do not|no longer|never)(?: trading| buying| touching| trade| buy| touch)? ([a-z][a-z0-9.]{1,11})\b(?! trade)/,
    make: (m) => asset("stop", m[1]),
  },
  { re: /\bno more ([a-z][a-z0-9.]{1,11})\b/, make: (m) => asset("stop", m[1]) },
  {
    re: /([a-z][a-z0-9.]{1,11}) ?(?:은|는|을|를)? ?(?:거래(?:는|를|을)? ?)?(?:그만|하지 ?마|빼|제외|금지|멈춰|멈추|중지|정지)/,
    make: (m) => asset("stop", m[1]),
  },
  // size, relative: "use smaller trades", "smaller positions", "trade smaller", "더 작게", "거래 크기 줄여"
  {
    re: /\b(smaller|less|lower|reduce|cut|halve|shrink)( the)? (trades?|trade size|positions?|position size|size|bets?|orders?)\b|\b(trades?|positions?|orders?|bets?) (smaller|lower)\b|\btrade (smaller|less money)\b|(?:거래|포지션) ?(?:크기|금액|규모)?(?:를|을)? ?(?:줄여|줄이|작게|낮춰|낮추)|더 작게/,
    make: () => ({ kind: "scale", control: "size", direction: "tighter" }),
  },
  {
    re: /\b(bigger|larger|more|raise|increase|double)( the)? (trades?|trade size|positions?|position size|size|bets?|orders?)\b|\b(trades?|positions?|orders?|bets?) (bigger|larger)\b|\btrade bigger\b|(?:거래|포지션) ?(?:크기|금액|규모)?(?:를|을)? ?(?:늘려|크게|높여)|더 크게/,
    make: () => ({ kind: "scale", control: "size", direction: "looser" }),
  },
  // frequency, relative: "trade less often", "fewer trades", "slow down", "덜 자주", "거래 줄여"
  {
    re: /\b(trade less( often)?|less often|fewer trades|slow (it )?down|less frequently|calm down|stop overtrading|overtrad)|덜 자주|천천히|거래(?: ?횟수)?(?:를|을)? ?(?:줄여|줄이)|횟수(?:를|을)? ?(?:줄여|줄이)/,
    make: () => ({ kind: "scale", control: "frequency", direction: "tighter" }),
  },
  {
    re: /\b(trade more often|more often|more trades|more frequently|speed (it )?up)\b|더 자주|거래(?: ?횟수)?(?:를|을)? ?늘려|횟수(?:를|을)? ?늘려/,
    make: () => ({ kind: "scale", control: "frequency", direction: "looser" }),
  },
  // risk, relative, including plain moods: "be more careful", "tighter stops", "I'm worried about a crash",
  // "this market scares me", "play it safe", "더 조심해", "폭락이 걱정돼", "무서워", "안전하게"
  {
    re: /\b(more careful|careful(ly)?|cautious(ly)?|safer|safely|play it safe|less risk|lower (the )?risk|reduce (the )?risk|halve (the )?risk|cut (the )?risk( in half)?|de-?risk|tighter stops?|tighten|worried|nervous|scared|scares me|afraid|crash|panic|risky|protect)\b|조심|신중|안전하게|(?:위험|리스크)(?:을|를)? ?(?:절반으로|반으로)? ?(?:줄여|줄이)|걱정|무서|불안|폭락|겁나|손절(?:을|를)? ?(?:짧게|타이트)/,
    make: () => ({ kind: "scale", control: "risk", direction: "tighter" }),
  },
  {
    re: /\b(more risk|riskier|more aggressive|aggressive|be bold|loosen|looser|wider stops?)\b|공격적|과감|위험(?:을|를)? ?(?:더|늘려)|손절(?:을|를)? ?(?:넓게|느슨)/,
    make: () => ({ kind: "scale", control: "risk", direction: "looser" }),
  },
  // assets, start: "add WETH", "also trade wbtc", "WETH도 추가"
  {
    re: /\b(?:add|start trading|also trade|trade|include|allow)(?: the)? ([a-z][a-z0-9.]{1,11})(?: token| too| as well)?$/,
    make: (m) => asset("start", m[1]),
  },
  { re: /([a-z][a-z0-9.]{1,11}) ?(?:도|을|를)? ?(?:추가|거래 ?(?:해|시작))/, make: (m) => asset("start", m[1]) },
];

/** Words that look like a symbol but are not one, so "stop trading for now" is not read as an asset called "for". */
const NOT_SYMBOLS = new Set([
  "for",
  "now",
  "it",
  "all",
  "that",
  "this",
  "so",
  "too",
  "the",
  "a",
  "an",
  "much",
  "more",
  "less",
  "often",
  "everything",
  "today",
  "anything",
  "trading",
  "trade",
  "trades",
  "me",
  "please",
  "yet",
  "again",
  "be",
  "being",
  "after",
  "if",
  "when",
  "once",
  "losing",
  "at",
  "risk",
  "risking",
  "bigger",
  "smaller",
  "larger",
  "faster",
  "slower",
  "safer",
  "careful",
  "big",
  "small",
  "with",
  "on",
  "in",
  "any",
  "my",
  "your",
  "want",
  "need",
  "like",
  "think",
  "know",
  "care",
  "feel",
  "worry",
  "do",
  "something",
  "about",
  "it's",
  "its",
  "anymore",
  "here",
  "there",
  "very",
  "really",
  "just",
  "even",
]);

function asset(op: "stop" | "start", raw: string | undefined): Intent | null {
  if (raw === undefined) return null;
  const symbol = raw.replace(/\.$/, "");
  // a word ending in -ing is a verb ("stop buying"), not a ticker
  if (NOT_SYMBOLS.has(symbol) || /ing$/.test(symbol) || !/^[a-z][a-z0-9.]{1,11}$/.test(symbol)) return null;
  return { kind: "asset", op, symbol: symbol.toUpperCase() };
}

/** One message to one intent. Several requests in one message are not split: the first rule that matches wins. */
export function parse(text: string): Intent {
  const s = expandScales(normalise(text));
  if (s.length === 0 || s.length > 280) return { kind: "unknown" };
  for (const rule of RULES) {
    const m = rule.re.exec(s);
    if (!m) continue;
    const intent = rule.make(m);
    if (intent === null) continue;
    return intent.kind === "scale" ? negated(intent, s) : intent;
  }
  return { kind: "unknown" };
}

/**
 * Where one request ends and the next begins: "and", "then", "also", "plus", a semicolon, a comma that is not inside a
 * number ("1,000"), and in Korean 그리고 or a verb's connective ending 고 ("더 조심하고 WBTC는 멈춰").
 */
const CLAUSE =
  /\s+(?:and then|and also|and|then|also|plus)\s+|\s*;\s*|(?<!\d),\s*|,(?!\d)\s*|\s*그리고\s*|(?<=[가-힣]고)\s+/;
const BARE_SYMBOL = /^[a-z][a-z0-9.]{1,11}$/;
/** At most this many requests are read from one message; a longer list is read as one message, as before. */
const MAX_REQUESTS = 4;

/** One request read from a message: the words it was read from, and what they ask. */
export interface Request {
  readonly text: string;
  readonly intent: Intent;
}

/**
 * Every request in one message, in order (Z7a): "be more careful and stop trading WBTC" is two.
 *
 * - When every part reads as a request, each is one request.
 * - When the whole message reads as a request that none of its parts reads as, it is that one request, as `parse`
 *   reads it: a phrase that merely contains "and" is never broken into nonsense.
 * - Otherwise the parts that read are requests and each part that does not is kept with its words, so the answer can
 *   say it was not read instead of dropping it.
 *
 * A bare symbol after an asset request continues it: "stop trading WETH and WBTC" stops both.
 */
export function parseAll(text: string): Request[] {
  const whole: Request[] = [{ text: text.trim(), intent: parse(text) }];
  const parts = normalise(text)
    .split(CLAUSE)
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  if (parts.length < 2 || parts.length > MAX_REQUESTS) return whole;
  const read: Request[] = [];
  for (const part of parts) {
    const intent = parse(part);
    const prev = read.at(-1)?.intent;
    const sym = part.replace(/\.$/, "");
    if (intent.kind === "unknown" && prev?.kind === "asset" && BARE_SYMBOL.test(sym) && !NOT_SYMBOLS.has(sym)) {
      read.push({ text: part, intent: { kind: "asset", op: prev.op, symbol: sym.toUpperCase() } });
      continue;
    }
    read.push({ text: part, intent });
  }
  const unread = read.filter((r) => r.intent.kind === "unknown").length;
  if (unread === read.length) return whole;
  // the whole is kept only when it reads as something none of its parts does: when it merely matched one part, the
  // split is the faithful reading, and the part not read is said rather than lost
  const wholeIntent = JSON.stringify(whole[0]?.intent);
  if (unread > 0 && whole[0]?.intent.kind !== "unknown" && !read.some((r) => JSON.stringify(r.intent) === wholeIntent))
    return whole;
  // the same request twice is one request
  const seen = new Set<string>();
  return read.filter((r) => {
    const key = r.intent.kind === "unknown" ? `unread:${r.text}` : JSON.stringify(r.intent);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** "Less", "too" and 덜 turn a request for more of something into a request for less of it. */
const FLIPS = /\b(less|too|fewer)\b|덜/;
/** A request not to do something ("don't trade bigger", "no more risk", "공격적으로 하지 마") names no change to make. */
const NEGATES = /\b(don'?t|do not|never|not|no more|stop being|without)\b|하지 ?마|하지마|말고|않|안 돼|금지/;

/**
 * A relative request read with its negation: "be less aggressive" and "you are too aggressive" ask for more care;
 * "don't trade bigger" asks for nothing to change, so it is not read as a change at all.
 */
function negated(intent: Extract<Intent, { kind: "scale" }>, s: string): Intent {
  if (NEGATES.test(s)) return { kind: "unknown" };
  if (intent.direction === "looser" && FLIPS.test(s)) return { ...intent, direction: "tighter" };
  if (intent.direction === "tighter" && /\btoo (careful|cautious|safe|slow)\b|너무 (조심|신중|소극)/.test(s)) {
    return { kind: "unknown" }; // "you are too careful" is a complaint, not a setting
  }
  return intent;
}

const SCALE_DIGITS: Readonly<Record<string, number>> = { k: 3, 천: 3, 만: 4, 억: 8 };

/**
 * "5k", "3만", "1.5억" written out in full, exactly ("5k" is 5000, "3만" is 30000), so an amount is read at its size.
 * "m" is not expanded: it is minutes as often as millions.
 */
export function expandScales(s: string): string {
  return s.replace(
    /(?<![a-z0-9.])(\d+)(?:\.(\d+))?\s?(k|천|만|억)(?![a-z])/g,
    (_m, whole: string, frac: string | undefined, unit: string) => {
      const digits = SCALE_DIGITS[unit] ?? 0;
      const f = frac ?? "";
      if (f.length > digits) return _m; // finer than the scale: leave as written, and no rule will read it
      return (whole + f.padEnd(digits, "0")).replace(/^0+(?=\d)/, "");
    },
  );
}
