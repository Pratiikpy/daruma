# Design: look, feel and motion

How Daruma looks, moves and speaks, and why. The values live in code, in `packages/brand` (`src/tokens.ts`); this guide
explains them and `packages/brand/test/brand.test.ts` checks that its figures match. The brand sheet
(`packages/brand/preview/sheet.html`) shows every token, state and motion in each theme.

## 1. The idea

A daruma is a Japanese wish doll. When you set a goal you paint one eye; when the goal is reached you paint the
other. Knocked over, it rights itself: *nanakorobi yaoki*, fall seven times, rise eight. That is exactly what Daruma's
agent does with money. It commits to a decision before trading (one eye), is graded when the decision settles (two
eyes), and after a stop-loss it stands back up, wearing a bandage, instead of pretending nothing happened.

So the character is not decoration. **Its face is the agent's state**, and everything cute is in the frame around
the numbers, never in the numbers.

## 2. Principles

1. **The answer first.** One line of conclusion, then the detail.
2. **Every figure has a source.** A small tag in the figure face: `live · block 30,783,146`, `computed`, `ledger #412`.
3. **Never colour alone.** Gain, loss, allowed, refused and risk each carry a glyph and a word (section 5).
4. **A refusal is a result.** It appears in the feed at the same size as a trade, with the gate that refused it,
   drawn on one scale (section 8).
5. **Paper and live never look alike.** The mode badge sits at the start of every status strip; paper mode adds a
   dark banner.
6. **Read before connecting.** A visitor sees the record, the rules and the proof with no wallet. Connecting a wallet
   is offered only where a write needs it.
7. **Documents stay calm.** Proof, ruling and approval views use the `doc` radius and keep the mascot small.
8. **Lead with the weak number.** Losses, short records and untested claims are shown; a short record says it cannot
   separate skill from luck.

## 3. Themes

| Theme | Feel | Accent | Ground |
|---|---|---|---|
| Charm and festival (default) | Lucky charm: soft vermilion, cream, gold cord | `#B5261E` | `#FFF6E6` |
| Stationery | Notebook and hanko seal: paper, ink, vermilion | `#B8361C` | `#F7F3EA` |
| Pastel pop | Bubbly and bright; raspberry controls, a soft pink mascot | `#C93D68` | `#FFF7EC` |
| Night | Charm after dark: lantern vermilion and gold cord on a deep indigo night, cream ink | `#CC3A2A` | `#141A2E` |

A theme is chosen with `data-theme` on `<html>`. When none is set the page follows the system: Charm in light, Night
in dark (PRD F69, Q3). At night the mascot keeps its daytime paint, a doll with its own outline, so it never reads as
a ghost of itself. Every colour is a role
(`--dm-ink`, `--dm-refuse`, …); screens use roles, never raw values.

**Contrast** (WCAG 2.2 AA, proven by test in all three themes): every text role on the ground, a card and a well is at
least 4.5:1; coloured text on its own tint at least 4.5:1; text on the accent, the paper badge and the live badge at
least 4.5:1; control edges (`lineStrong`), the focus ring and the accent at least 3:1. Hairlines (`line`) are
decoration and are never the only edge of a control. In Pastel pop the soft pink (`mascotBody`, `#FF7A93`) is kept for
the character; controls use the deeper raspberry so they stand off the page.

**Charts** draw their two series in fixed order with `series1` (the theme's accent: the vault's own line) and `series2`
(#3468B4: the reference beside it), each pair checked with the dataviz validator against its theme's surface.

**Focus** is a two-tone ring, a light band inside the focus colour, so it shows on light grounds, the dark paper banner
and the vermilion strip alike.

## 4. Type

| Use | Face | Why |
|---|---|---|
| Display (titles, the mascot's sayings) | Shippori Mincho; Noto Serif KR for Korean | The brush-and-print feel of a temple charm |
| Interface | Zen Kaku Gothic New; Noto Sans KR | Rounded and friendly, with a matching Korean face |
| Every figure and source tag | DM Mono, tabular | Numbers stay serious and line up |

Scale: a 1.2 ratio from 16 px (`xs` 0.75 rem to `3xl` 2.488 rem). Body line height 1.55; titles 1.2.

## 5. Verdicts

| Verdict | Glyph | Word (English, Korean) | Role |
|---|---|---|---|
| Value up | ▲ | up, 상승 | `gain` |
| Value down | ▼ | down, 하락 | `loss` |
| Traded, allowed | ✓ | Traded, 거래함; Allowed, 허용 | `allow` |
| Refused | ✕ | Refused, 거부 | `refuse` (plum, not a second red) |
| Held | ◇ | Held, 보유 | `muted` |
| Skipped | ○ | Skipped, 건너뜀 | `muted` |
| Near a limit | ! | Near the limit, 한도 근접 | `risk` (ochre, distinct from red and green) |

## 6. The mascot

| State | Face | Shown when |
|---|---|---|
| `watching` | Both eyes unpainted | Watching the pools; no decision open |
| `committed` | One eye painted (its right, the viewer's left) | A decision is committed on chain and not yet settled |
| `settled` | Both eyes painted | The decision reached its horizon and was graded |
| `paused` | Eyes closed | The owner paused trading |
| `halted` | Turned away: its back, a tied cord, a tassel | Trading is halted |
| any, with a bandage | A cross of tape on the head | A stop-loss fired; it stays until the next settled decision |

There is no happy, cheering or winning face, by rule: it never celebrates a profit.

Where it appears: the live card and the page heading (64 to 72 px), the status strip and chat replies (24 to 32 px),
empty states (96 px). On proof, ruling and approval views it appears once, small, beside the title. Each copy carries
its state as an `aria-label` in English or Korean, or is marked decorative when text beside it already says the state.
The mark (logo and favicon) is the face alone with one eye painted, in a rounded seal.

## 7. Motion

Each motion means one thing. All of them stop when the user asks for reduced motion (state still changes, at once).

| Motion | Duration | Means |
|---|---|---|
| `wobble` | 900 ms | The daruma rocks and rights itself: a new block, or standing up again after a stop |
| `stamp` | 420 ms | A hanko seal pressed down: a proposal approved, a record verified, a refusal recorded |
| `tick` | 260 ms | A figure changed: the new value fades up from the old |
| `enter` | 220 ms | New content: a card arriving in the feed |

Only `transform` and `opacity` move. Nothing loops; nothing moves without a cause on the chain or from the user.

## 8. Layout

- **Desktop:** a left rail of 88 px with five entries (Chat, Desk, Limits, Proof, More); content up to 1,240 px on a
  12-column grid with 24 px gutters.
- **Phone (under 760 px):** one column, held to 360 px wide with no sideways scroll; a bottom bar with the same five
  entries; tables become labelled cards; the live card stays pinned and collapses to one line; Approve is full width.
- **Status strip, every screen:** mode badge, the live header (chain, block, "agent alive, last cycle N s ago"), Pause
  and Halt; the limits line on its own row, never cut off; then at most one banner.
- **Touch targets** at least 44 px.
- **A refusal drawn on one scale:** what the market offers, what cost plus margin needs, what the agent claimed, with
  the shortfall shaded and the three figures written out beneath. It is HTML, so it reads at any width.

## 9. States

Every screen has an empty, a loading and an error state, written in `research/PRODUCT.md` section 9. Loading shows the
shape of what is coming (skeleton rows) and says what it is reading; errors say what is unaffected ("Your funds and
limits are unaffected.") and offer Retry; stale data is labelled with its age.

## 10. Voice

Short, warm sentences in chat; exact facts. Plain words first ("stop after losing", not "max daily drawdown"). Money in
USDT with two decimals; percentages with one decimal; basis points only in trader views. The fixed sentences that
carry safety ("Nothing was sent.", "I could not reach HSK Chain. Nothing was sent.") never vary and live in
`packages/brand/src/voice.ts` in English and Korean, where a test checks every Korean line keeps the numbers of its
English line. No promise of profit anywhere.
