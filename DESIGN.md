# DemoPilot Design System

Extracted from approved landing page mockup (variant C) on 2026-05-03 via /plan-design-review.

## Visual Direction

**Mood:** Modern, tech-focused, minimal, clean. Developer tool aesthetic. Reference points: Vercel, Linear, Cap, Tella.

**Mode:** Dark by default. Light mode is a Phase 2 consideration (TODOS).

## Color Palette

```
Background:        #121416  (deep near-black with subtle warm tone)
Text primary:      #FFFFFF  (pure white)
Text secondary:    #A5A5A5  (light gray, for subheadings, captions, metadata)
Accent primary:    #36AFFF  (blue — primary CTAs, links, brand)
Accent secondary:  #FF7D4D  (orange — click highlights, active step indicator)
Border / divider:  #2A2C30  (subtle separation, sidebar borders)
```

CSS variables (commit these in implementation):

```css
:root {
  --bg: #121416;
  --bg-elevated: #1A1C20;
  --text: #FFFFFF;
  --text-muted: #A5A5A5;
  --accent-primary: #36AFFF;
  --accent-active: #FF7D4D;
  --border: #2A2C30;
  --code-bg: #0B0D0F;
}
```

## Typography

**Body / UI:** Inter (fallback: Helvetica Neue, system-ui). Use Inter loaded from Google Fonts or self-hosted for production.

**Code / monospace:** JetBrains Mono (fallback: SF Mono, Menlo, monospace). For selectors, JSON, CLI commands.

**Type scale:**
```
H1 hero:        48-56px / 1.1 line-height / 700 weight
H2 section:     32px    / 1.2 / 700
H3 subsection:  20px    / 1.3 / 600
Body:           16px    / 1.5 / 400
Body small:     14px    / 1.5 / 400
Code:           14px    / 1.5 / 500 (monospace)
Button:         14px    / 1   / 600
Label/badge:    12px    / 1   / 500 (uppercase, letter-spacing 0.05em)
```

**No system font stack as primary.** Always specify a real typeface. system-ui as fallback only.

## Spacing Scale

8px base unit. Scale: 4, 8, 12, 16, 24, 32, 48, 64, 96, 128px.

```
Tight (within components):     4-8px
Default (between elements):    16px
Section internal:              24-32px
Between sections:              64-96px
Above-the-fold breathing room: 96-128px
```

## Component Patterns

**Buttons:**
- Primary CTA: filled with `--accent-primary`, white text, 14px bold, 12px vertical padding, 24px horizontal padding, 6px radius
- Secondary: 1px border in `--accent-primary`, transparent fill, blue text
- Code-as-button (`npm install demopilot`): monospace, `--code-bg` fill, white text, copy icon on hover

**Cards:** Avoid by default. Only use cards when the card IS the interaction (e.g., a clickable demo sample tile). Never use cards as decorative containers for text.

**Step list (viewer):**
- Numbered circle + selector (monospace) + caption
- Active state: orange (`--accent-active`) ring/badge on number, brighter background
- Hover: subtle background lift
- Click: seek video to step timestamp

**Code blocks:** `--code-bg` background, JetBrains Mono, 14px, syntax highlighting disabled in landing page (raw JSON shown literally for clarity), enabled in docs.

**Comparison table** (DemoPilot vs Loom vs Synthesia): horizontal table with checkmarks, no card decoration, divider lines in `--border`.

## Layout

**Landing page:**
- Max content width: 1200px (hero), 900px (body sections)
- Centered horizontal alignment
- Hero is full-bleed background (`--bg`)
- Sections separated by 96px vertical padding

**Viewer:**
- Two-column: video player (left, ~70%), step list sidebar (right, ~30%)
- Mobile (<768px): single column, step list collapses below video
- Max width: 1024px on desktop

## Iconography

- Use Lucide icons (https://lucide.dev) for consistency
- Sizes: 14px (inline), 20px (UI), 24px (decorative)
- Color: inherit from text, accent for active/highlighted states
- No emoji as design elements anywhere

## Motion

- Hover transitions: 150ms ease-out
- Modal / drawer transitions: 200-300ms ease-in-out
- Active step transition (viewer): 100ms (snappy, follows video)
- No decorative animations, no scroll-linked parallax in v1

## Forbidden Patterns (AI Slop Blacklist)

- Purple/violet gradients
- 3-column feature grid (icon-circle + bold title + 2-line description, repeated 3x)
- Centered everything
- Decorative colored borders on cards
- Emoji in headings/UI
- Generic hero copy ("Welcome to...", "Unlock the power of...", "Your all-in-one solution...")
- system-ui as primary display font
- Stock-photo people imagery (use product screenshots and animated demos instead)

## Accent Color Usage Rules

**Blue (`--accent-primary`):** primary CTAs, links, brand wordmark accents, "Star on GitHub" button, "Made with DemoPilot" link.

**Orange (`--accent-active`):** click highlights in demo videos, active step indicator in viewer, hover states on interactive elements. NOT used in static CTAs.

**Rule:** never use both accents in the same component. Blue is brand/CTA, orange is feedback/state.

## Responsive Breakpoints

```
Mobile:    < 768px
Tablet:    768px - 1023px
Desktop:   >= 1024px
```

Mobile-specific behaviors:
- Landing page: hero stacks (text first, demo below), comparison table scrolls horizontally
- Viewer: single column, step list under video
- All touch targets: 44px minimum

## Accessibility Floor (v1 minimum)

- All text contrast ratio >= 4.5:1 (verify with current palette: WCAG passes)
- Keyboard navigation: tab order matches visual order, focus rings visible
- Video player: keyboard shortcuts (space=play/pause, left/right arrows=seek 5s, M=mute)
- Step list: arrow keys navigate, enter seeks
- All interactive elements: visible focus state in `--accent-primary`
- Alt text on images: "DemoPilot logo", "Animated demo of recording workflow", etc.
- ARIA landmarks: `<main>`, `<nav>`, `<aside>` for step list

## Approved Mockups Reference

- Landing page: `~/.gstack/projects/DemoPilot/designs/launch-artifacts-20260503/variant-C.png`
- HTML viewer: `~/.gstack/projects/DemoPilot/designs/launch-artifacts-20260503/viewer-/variant-A.png`
- Chrome Extension popup (3 states): `~/.gstack/projects/DemoPilot/designs/launch-artifacts-20260503/popup-/variant-C.png`

These are the source of truth. When implementation deviates, update this DESIGN.md or the mockups, never both silently.

## Popup-Specific Spec (from approved variant C)

**Three states, distinct visual signals:**

- **Idle**: Wordmark + "Start recording" headline + full-width blue primary button + helper text below ("Click 'Start recording' to capture a step-by-step workflow"). Settings/gear icon optional in top-right.
- **Recording**: Wordmark header with X close icon (right) + pulsing orange dot + "Recording..." text + elapsed timer (MM:SS format). Scrollable selector list below shows each captured action in monospace with optional inline metadata (e.g., "en" badge for input language). Bottom: full-width blue "Stop recording" button.
- **Complete**: Wordmark + green checkmark + "{N} steps captured" headline. Editable step list (click caption to edit inline) with X delete button per step. Action row: "Export JSON" (primary blue), "Re-record" (secondary), "Discard" (tertiary, distinct visual weight). Footer row: "docs" + "GitHub" links in muted text.

**State transitions:**
- Idle → Recording: instant, button morphs into recording indicator
- Recording → Complete: 200ms fade as the step list freezes and action buttons appear
- Complete → Idle: explicit "Discard" or "Re-record" → back to Idle (with confirm dialog if steps not exported)
- Recording → Idle: only via X close icon → confirm dialog "Discard {N} captured steps?"

**Popup dimensions:** 380px wide, 520px tall (default). Scrollable if step list exceeds viewport.
