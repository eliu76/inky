# Inky visual style

Ink on paper, one tide-blue accent, and a gate. Calm on the surface, with the mischief in the mark.

## Logo

Recommended: **1, The Gate**. It shows the whole product in one picture (an arm, one opening, a gate in it), where the other two show only the character or the name. It also holds up in one colour and at 16 pixels.

Files in `logo/` are named `<concept>-<form>[-dark|-mono].svg`.

| Form | Use |
|---|---|
| `logo` | Symbol with the name. Headers, README |
| `symbol` | Symbol alone, 48 px and up |
| `small` | Simplified drawing, under 48 px (favicon, avatar) |

- No suffix is for light backgrounds, `-dark` for dark ones.
- `-mono` uses `currentColor`. Inline it to set the colour; loaded through `<img>` it draws black.
- Keep clear space around the logo of at least a quarter of the symbol's height.
- Smallest sizes: symbol 48 px, small 16 px, logo with name 96 px wide.
- Do not recolour the gate to a state colour, rotate the mark or add effects.
- The lettering is drawn for this logo. Do not retype the name in a font to replace it.

## Colour

| Token | Use | Light | Dark |
|---|---|---|---|
| `bg` | Page background | `#F6F2EA` | `#0E1A20` |
| `surface` | Cards, inputs | `#FFFFFF` | `#17272F` |
| `ink` | Main text | `#13262F` | `#EEF3F2` |
| `muted` | Secondary text | `#4A5D66` | `#A9BCC2` |
| `accent` | Links, primary button, the gate | `#0B6E7F` | `#5CC8D6` |
| `on-accent` | Text on accent | `#FFFFFF` | `#0E1A20` |
| `line` | Control borders (not text) | `#6E828B` | `#6F8791` |
| `allow` | Allow | `#1F6B3B` | `#6FD394` |
| `ask` | Ask | `#835000` | `#F2B84B` |
| `refuse` | Refuse | `#A82A2A` | `#FF8F85` |

`line` is for control borders only, never text.

### Contrast

Calculated with the WCAG 2.x relative luminance formula, rounded down. Text needs 4.5:1, control borders 3:1.

| Foreground on background | Light | Dark | Needs |
|---|---|---|---|
| `ink` on `bg` | 13.97:1 | 15.78:1 | 4.5:1 |
| `ink` on `surface` | 15.60:1 | 13.70:1 | 4.5:1 |
| `muted` on `bg` | 6.16:1 | 8.97:1 | 4.5:1 |
| `muted` on `surface` | 6.88:1 | 7.79:1 | 4.5:1 |
| `accent` on `bg` | 5.29:1 | 9.00:1 | 4.5:1 |
| `accent` on `surface` | 5.91:1 | 7.81:1 | 4.5:1 |
| `on-accent` on `accent` | 5.91:1 | 9.00:1 | 4.5:1 |
| `allow` on `bg` | 5.83:1 | 9.61:1 | 4.5:1 |
| `allow` on `surface` | 6.51:1 | 8.35:1 | 4.5:1 |
| `ask` on `bg` | 6.04:1 | 9.88:1 | 4.5:1 |
| `ask` on `surface` | 6.74:1 | 8.57:1 | 4.5:1 |
| `refuse` on `bg` | 6.20:1 | 8.01:1 | 4.5:1 |
| `refuse` on `surface` | 6.93:1 | 6.96:1 | 4.5:1 |
| `line` on `bg` | 3.59:1 | 4.67:1 | 3:1 |
| `line` on `surface` | 4.01:1 | 4.05:1 | 3:1 |

Only the pairs above are checked. Check any new pair before using it.

## Type

Both fonts are under the SIL Open Font License 1.1. No font files are in this repository; the fallbacks work without them.

| Use | Font stack |
|---|---|
| Text and headings | `'Atkinson Hyperlegible Next', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif` |
| Times, amounts, log entries | `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` |

- Sizes: 14, 16 (body), 20, 25, 31 px, set in `rem`. Nothing under 12 px.
- Weights: 400 and 700. Line height 1.5 for text, 1.2 for headings.
- Lines no longer than about 70 characters.

## Shape and spacing

- Spacing steps: 4, 8, 12, 16, 24, 40 px.
- Corner radius: 8 px for controls, 16 px for cards, full for pills and the gate bar.
- Borders 1 px, except the state borders below. No shadows or gradients; separate with space and borders.
- Round line ends and joins, as in the logo. Icons on a 24 px grid with a 2 px stroke.
- Touch targets at least 44 by 44 px.
- Focus: a 3 px `accent` outline, 2 px outside the element.

## Gate states

Each state differs in icon shape, words and border style, so colour is never the only signal. Keep all three together wherever a state is shown.

| State | Colour | Icon | Words | Border |
|---|---|---|---|---|
| Allow | `allow` | Check in a **circle** | "Allowed" | 2 px solid |
| Ask | `ask` | Question mark in a **diamond** | "Needs your OK" | 2 px dashed |
| Refuse | `refuse` | Bar in an **octagon** | "Refused" | 6 px double |

- Icon paths (24 by 24, stroke only) are in `preview.html`.
- Give icons `aria-hidden="true"` when the words are next to them.
- An "Ask" item shows the exact action, when the request expires and two buttons with words on them. Neither is preselected.
