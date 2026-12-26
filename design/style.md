# Inky visual style

Ink on paper, one tide-blue accent, and a rail. Calm on the surface, with the mischief in the mark.

## Logo

**The Lookout.** Inky leans on a rail, eyes sideways, with two curled arms over the edge. The rail carries the accent colour.

| File in `logo/` | Use at |
|---|---|
| `inky-logo` | Symbol with the name. Headers, README. 120 px wide and up |
| `inky-symbol` | Symbol alone, 48 px and up |
| `inky-small` | 24 to 47 px (drawn on a 32 px grid) |
| `inky-small-16` | Under 24 px, best at exactly 16 px (tab favicon) |
| `inky-app-icon` | App icons and avatars, including round ones |

- No suffix is for light backgrounds, `-dark` for dark ones.
- `-mono` uses `currentColor`. Inline it to set the colour; loaded through `<img>` it draws black. The rail breaks around the arms (at 16 px it stays whole).
- `inky-app-icon-mono` is a tile in one colour with the octopus cut out. What is behind it shows through.
- Concepts not chosen are kept in `concepts/`. Do not use them.

**Clear space:** at least a quarter of the symbol's height on every side. The app icon has its own margin.

**Do not:**

- Scale the large symbol below 48 px, or a small drawing up past its range.
- Remove the rail, or colour it with anything but the accent (one-colour files excepted). Never use a state colour.
- Add a nose, mouth, fingers or more arms. A nose or fingers over the rail turn it into another drawing.
- Straighten the curls, or add a wavy hem under the head. Both make it read as a ghost.
- Turn the eyes forward, rotate or mirror the mark, or add effects.
- Retype the name in a font. The lettering is drawn for this logo.

## Colour

| Token | Use | Light | Dark |
|---|---|---|---|
| `bg` | Page background | `#F6F2EA` | `#0E1A20` |
| `surface` | Cards, inputs | `#FFFFFF` | `#17272F` |
| `ink` | Main text | `#13262F` | `#EEF3F2` |
| `muted` | Secondary text | `#4A5D66` | `#A9BCC2` |
| `accent` | Links, primary button, the rail | `#0B6E7F` | `#5CC8D6` |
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
