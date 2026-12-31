# Snatch design system

Kami pairs warm paper and system serif reading with quiet sans-serif controls. Follow Apple HIG for grouping and touch targets, Material Design 3 for pane changes and Fluent 2 for the 4px grid. Load no external fonts.

## Color

Kami is the default. Apply the theme class to the workspace so dialogs inherit it. Use paper for reading and selected rows, panel for lists and toolbars, soft for navigation and AI surrounds. Pair accent fills with on-accent text.

| Token | theme-kami | theme-kami-dark | theme-light | theme-dark | theme-sepia |
|---|---|---|---|---|---|
| --paper | #f5f4ed | #2b2723 | #f8f7f2 | #202722 | #f5e8d3 |
| --panel | #efeee5 | #221f1c | #f0f0e9 | #29332c | #efe1cb |
| --soft | #e8e6dc | #191715 | #e4ebe0 | #354137 | #ecdcc3 |
| --ink | #302d29 | #ede4d5 | #252e29 | #e8eae1 | #3a2e22 |
| --muted | #686158 | #bdb09e | #58635a | #b1bfb2 | #71553b |
| --line | #d3cfc2 | #7b7064 | #d9dcd3 | #49564b | #d4c3a9 |
| --accent | #1b365d | #f4c58e | #2b4338 | #d3e7b6 | #644427 |
| --on-accent | #f5f4ed | #302014 | #f4f6ed | #243121 | #f5e8d3 |
| --error | #8d362d | #ffa99a | #8d362d | #ffb4a7 | #8d362d |
| --scrim | #302d2966 | #100c09ad | #302d2966 | #070907a6 | #302d2966 |

## Spacing and controls

| Grid | Values in px, in order |
|---|---|
| --space-1, --space-2, --space-3, --space-4 | 4, 8, 12, 16 |
| --space-5, --space-6, --space-7, --space-8 | 20, 24, 28, 32 |
| --space-9, --space-10, --space-11, --space-12 | 36, 40, 44, 48 |
| --space-13, --space-14, --space-15, --space-16 | 52, 56, 60, 64 |

| Role | Tokens and rules |
|---|---|
| Targets | --compact 32px for secondary controls, --control 36px for buttons and fields. Both 44px on compact screens. Icon buttons reserve the full target. |
| Toolbars | --toolbar 60px for the main list and reader bars. Add a second row when controls need more room. |
| Icons | Small, normal, large and hero use --space-4, --space-5, --space-6 and --space-8. |
| Corners | --radius-sm 4px fields, --radius 8px rows and buttons, --radius-lg 16px cards and dialogs, --pill 100vmax tags and dots. |
| Edges | --stroke 1px line. Keyboard focus uses --ring 2px accent with the same offset, inset inside scroll clips. Mark selection with a 4px accent edge. |
| Elevation | Panes and dialogs stay flat. Use --scrim behind overlays and --shadow (0 8px 32px black at 16%) on the drawer, entry card and notices. |
| Layers | --layer-notice 1, --layer-scrim 2, --layer-nav 3, --layer-drop 4. Native dialogs occupy the top layer. |

## Type and measure

| Role | Tokens (rem sizes shown at a 16px base) |
|---|---|
| --sans | Avenir Next, Segoe UI, system-ui, sans-serif. --caption 12px, --small 13px, --ui 14px (16px compact), --input 16px. |
| --mono | ui-monospace, SFMono-Regular, Menlo, Consolas, monospace. Article code uses --code-size .875em and --soft. |
| --serif | Source Han Serif TC, Noto Serif CJK TC, Songti TC, PMingLiU, Charter, Georgia, serif. --story 18px, --row 20px, --section 24px, --heading 32px, --title by viewport. |
| Rhythm | --leading 1.5 UI, --tight 1.2 headings and controls. --caps .12em, --display -.025em, --underline .2em offset. |
| Reading | 19px default, adjustable 15-27px. --reading-leading 1.55, --reading-weight 500, --reading-tracking .02em. Preserve user settings in articles and EPUB. |
| --reading-width | --narrow 592px, --comfortable 752px, --wide 976px including gutters. Default to comfortable for about 60-75 Latin characters per line on desktop. |

## Adaptive layout

| Viewport | Visible panes | --gutter / --title |
|---|---|---|
| Expanded, 1200px and up | --nav-width 280px, --list-width 420px, fluid reader | 48px / 40px |
| Medium, 840-1199px | --list-width 328px and reader, navigation in drawer | 24px / 36px |
| Compact, below 840px | List or reader, navigation in drawer | 20px / 32px |

Cap the drawer at --drawer 320px and leave a tappable scrim. Disable background interaction while open and return focus on Escape. Use --card 432px for login and small dialogs, --narrow for settings and sources. Let long AI results scroll independently.

Place search in the expanded sidebar. On narrower screens, open search from the list toolbar. The slash shortcut focuses search in either layout. Group chronological rows by local date when metadata is available. Use the displayed row order for previous and next, including when the Unread filter is active.

## Change checklist

- Define values in `apps/web/src/tokens.css` and keep these tables in sync. No raw px, rem, hex or arbitrary spacing, sizing, radius or font values in component styles. Keep breakpoint queries in sync with Workspace. Runtime reading preferences and measured PDF geometry remain dynamic.
- For every UI change, render populated desktop (1440x900) and mobile (390x844) screenshots in headless Chromium. Inspect alignment, spacing, hierarchy, contrast and horizontal overflow. Include CJK and English content, check keyboard focus, and recapture after fixes. Keep PNGs outside Git.
